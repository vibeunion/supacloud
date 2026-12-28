//! Bounded OOXML text, table, sheet, slide, and metadata extractor.

use crate::openxml::opc::{resolve_rel_target, OpcPackage};
use crate::openxml::xml_dom::{XmlDoc, XmlElement, XmlNode};
use crate::openxml::{
    clean_format_ext, file_ext_lower, validate_cell_ref, ExtractOutput, ExtractedSheet,
    ExtractedSlide, ExtractedTable, MetadataSummary, MAX_SPREADSHEET_COLS_PER_ROW,
    MAX_SPREADSHEET_ROWS_PER_SHEET, REL_CORE_PROPS, REL_FOOTER, REL_HEADER, REL_NOTES_SLIDE,
    REL_SHARED_STRINGS, REL_SLIDE, REL_WORKSHEET,
};
use std::path::Path;

fn append_bounded_line(buf: &mut String, line: &str, max_chars: usize, truncated: &mut bool) {
    if line.is_empty() || *truncated {
        return;
    }
    let sep_len = if buf.is_empty() { 0 } else { 1 };
    let cur_chars = buf.chars().count();
    if cur_chars + sep_len >= max_chars {
        *truncated = true;
        return;
    }
    if sep_len == 1 {
        buf.push('\n');
    }
    let remaining = max_chars - (cur_chars + sep_len);
    let line_chars = line.chars().count();
    if line_chars <= remaining {
        buf.push_str(line);
    } else {
        buf.extend(line.chars().take(remaining));
        *truncated = true;
    }
}

fn read_metadata(pkg: &OpcPackage) -> MetadataSummary {
    let core_part = pkg
        .relationships("")
        .ok()
        .and_then(|rels| {
            rels.into_iter()
                .find(|r| !r.external && r.rel_type == REL_CORE_PROPS)
                .and_then(|r| resolve_rel_target("", &r.target))
        })
        .unwrap_or_else(|| "docProps/core.xml".to_owned());
    let mut meta = MetadataSummary {
        has_macros: pkg.has_vba_project(),
        external_links: pkg.collect_external_links(),
        ..Default::default()
    };
    if let Ok(Some(doc)) = pkg.read_xml(&core_part) {
        for child in &doc.root.children {
            if let XmlNode::Element(el) = child {
                match el.local() {
                    "creator" => meta.creator = el.text_content(),
                    "lastModifiedBy" => meta.last_modified_by = el.text_content(),
                    "title" => meta.title = el.text_content(),
                    "subject" => meta.subject = el.text_content(),
                    _ => {}
                }
            }
        }
    }
    meta
}

fn word_paragraph_text(p: &XmlElement) -> String {
    fn walk(el: &XmlElement, out: &mut String) {
        for child in &el.children {
            if let XmlNode::Element(c) = child {
                match c.local() {
                    "t" => out.push_str(&c.text_content()),
                    "br" => out.push('\n'),
                    "tab" => out.push('\t'),
                    _ => walk(c, out),
                }
            }
        }
    }
    let mut out = String::new();
    walk(p, &mut out);
    out
}

fn extract_docx(
    pkg: &OpcPackage,
    main_part: &str,
    max_chars: usize,
    out: &mut ExtractOutput,
) -> Result<(), String> {
    let main_doc = pkg
        .read_xml(main_part)?
        .ok_or_else(|| format!("missing Word main part '{main_part}'"))?;
    if let Some(body) = main_doc.root.child_el("body") {
        let mut paras = Vec::new();
        body.collect_descendants("p", &mut paras);
        for p in paras {
            let line = word_paragraph_text(p);
            append_bounded_line(&mut out.text, &line, max_chars, &mut out.truncated);
        }
        let mut tbls = Vec::new();
        body.collect_descendants("tbl", &mut tbls);
        for (ti, tbl) in tbls.iter().enumerate() {
            let mut rows = Vec::new();
            for tr in tbl.children_els("tr") {
                let mut cells = Vec::new();
                for tc in tr.children_els("tc") {
                    let mut p_texts = Vec::new();
                    for p in tc.children_els("p") {
                        p_texts.push(word_paragraph_text(p));
                    }
                    cells.push(p_texts.join("\n"));
                }
                rows.push(cells);
            }
            out.tables.push(ExtractedTable {
                name: format!("table-{ti}"),
                rows,
            });
        }
    }
    let rels = pkg.relationships(main_part)?;
    for rel_type in [REL_HEADER, REL_FOOTER] {
        for rel in rels
            .iter()
            .filter(|r| !r.external && r.rel_type == rel_type)
        {
            if let Some(part) = resolve_rel_target(main_part, &rel.target) {
                if let Some(doc) = pkg.read_xml(&part)? {
                    let mut paras = Vec::new();
                    doc.root.collect_descendants("p", &mut paras);
                    for p in paras {
                        let line = word_paragraph_text(p);
                        append_bounded_line(&mut out.text, &line, max_chars, &mut out.truncated);
                    }
                }
            }
        }
    }
    Ok(())
}

fn cell_extracted_value(cell: &XmlElement, sst: Option<&XmlDoc>) -> String {
    match cell.attr("t") {
        Some("s") => {
            let idx: usize = cell
                .child_el("v")
                .map(XmlElement::text_content)
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(usize::MAX);
            sst.and_then(|d| d.root.children_els("si").nth(idx))
                .map(|si| si.collect_text_by_tag("t"))
                .unwrap_or_default()
        }
        Some("inlineStr") => cell
            .child_el("is")
            .map(|is| is.collect_text_by_tag("t"))
            .unwrap_or_default(),
        Some("b") => {
            if cell
                .child_el("v")
                .map(XmlElement::text_content)
                .is_some_and(|v| v.trim() == "1")
            {
                "true".to_owned()
            } else {
                "false".to_owned()
            }
        }
        _ => cell
            .child_el("v")
            .map(XmlElement::text_content)
            .unwrap_or_default(),
    }
}

fn extract_xlsx(
    pkg: &OpcPackage,
    wb_part: &str,
    max_chars: usize,
    out: &mut ExtractOutput,
) -> Result<(), String> {
    let wb_doc = pkg
        .read_xml(wb_part)?
        .ok_or_else(|| format!("missing workbook part '{wb_part}'"))?;
    let wb_rels = pkg.relationships(wb_part)?;
    let sst = wb_rels
        .iter()
        .find(|r| !r.external && r.rel_type == REL_SHARED_STRINGS)
        .and_then(|r| resolve_rel_target(wb_part, &r.target))
        .and_then(|p| pkg.read_xml(&p).ok().flatten());
    let Some(sheets_el) = wb_doc.root.child_el("sheets") else {
        return Ok(());
    };
    for sh in sheets_el.children_els("sheet") {
        let name = sh.attr("name").unwrap_or("").to_owned();
        let hidden = matches!(sh.attr("state"), Some("hidden") | Some("veryHidden"));
        let rid = sh.attr_local("id").unwrap_or("");
        let Some(ws_part) = wb_rels
            .iter()
            .find(|r| r.id == rid && !r.external && r.rel_type == REL_WORKSHEET)
            .and_then(|r| resolve_rel_target(wb_part, &r.target))
        else {
            continue;
        };
        let mut sheet_rows = Vec::new();
        if let Some(ws_doc) = pkg.read_xml(&ws_part)? {
            if let Some(sd) = ws_doc.root.child_el("sheetData") {
                for (r_idx, row) in sd.children_els("row").enumerate() {
                    if r_idx >= MAX_SPREADSHEET_ROWS_PER_SHEET {
                        out.truncated = true;
                        break;
                    }
                    let mut values: Vec<String> = Vec::new();
                    let mut fallback_col = 1usize;
                    for c in row.children_els("c") {
                        let col_1 = c
                            .attr("r")
                            .and_then(validate_cell_ref)
                            .map(|(_, col, _)| col as usize)
                            .unwrap_or(fallback_col);
                        fallback_col = col_1 + 1;
                        if col_1 > MAX_SPREADSHEET_COLS_PER_ROW {
                            out.truncated = true;
                            continue;
                        }
                        if values.len() < col_1 {
                            values.resize(col_1, String::new());
                        }
                        values[col_1 - 1] = cell_extracted_value(c, sst.as_ref());
                    }
                    let line = values.join("\t");
                    if !line.trim().is_empty() {
                        append_bounded_line(&mut out.text, &line, max_chars, &mut out.truncated);
                    }
                    sheet_rows.push(values);
                }
            }
        }
        out.sheets.push(ExtractedSheet {
            name,
            hidden,
            rows: sheet_rows,
        });
    }
    Ok(())
}

fn drawing_paragraph_text(p: &XmlElement) -> String {
    fn walk(el: &XmlElement, out: &mut String) {
        for child in &el.children {
            if let XmlNode::Element(c) = child {
                match c.local() {
                    "t" => out.push_str(&c.text_content()),
                    "br" => out.push('\n'),
                    _ => walk(c, out),
                }
            }
        }
    }
    let mut out = String::new();
    walk(p, &mut out);
    out
}

fn extract_drawing_text(root: &XmlElement) -> String {
    let mut paras = Vec::new();
    root.collect_descendants("p", &mut paras);
    paras
        .into_iter()
        .map(drawing_paragraph_text)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_pptx(
    pkg: &OpcPackage,
    pres_part: &str,
    max_chars: usize,
    out: &mut ExtractOutput,
) -> Result<(), String> {
    let pres_doc = pkg
        .read_xml(pres_part)?
        .ok_or_else(|| format!("missing presentation part '{pres_part}'"))?;
    let pres_rels = pkg.relationships(pres_part)?;
    let mut ordered_slides = Vec::new();
    if let Some(list) = pres_doc.root.child_el("sldIdLst") {
        for item in list.children_els("sldId") {
            if let Some(rid) = item.attr_local("id") {
                if let Some(part) = pres_rels
                    .iter()
                    .find(|r| r.id == rid && !r.external && r.rel_type == REL_SLIDE)
                    .and_then(|r| resolve_rel_target(pres_part, &r.target))
                {
                    ordered_slides.push(part);
                }
            }
        }
    }
    if ordered_slides.is_empty() {
        for rel in pres_rels
            .iter()
            .filter(|r| !r.external && r.rel_type == REL_SLIDE)
        {
            if let Some(part) = resolve_rel_target(pres_part, &rel.target) {
                ordered_slides.push(part);
            }
        }
    }

    for (idx, slide_part) in ordered_slides.iter().enumerate() {
        let mut slide_text = String::new();
        let mut notes_text = String::new();
        let mut tables = Vec::new();
        if let Some(sdoc) = pkg.read_xml(slide_part)? {
            slide_text = extract_drawing_text(&sdoc.root);
            let mut tbls = Vec::new();
            sdoc.root.collect_descendants("tbl", &mut tbls);
            for (ti, tbl) in tbls.iter().enumerate() {
                let mut rows = Vec::new();
                for tr in tbl.children_els("tr") {
                    let mut cells = Vec::new();
                    for tc in tr.children_els("tc") {
                        cells.push(extract_drawing_text(tc));
                    }
                    rows.push(cells);
                }
                tables.push(ExtractedTable {
                    name: format!("slide-{}-table-{ti}", idx + 1),
                    rows,
                });
            }
        }
        for srel in pkg.relationships(slide_part)? {
            if !srel.external && srel.rel_type == REL_NOTES_SLIDE {
                if let Some(notes_part) = resolve_rel_target(slide_part, &srel.target) {
                    if let Some(ndoc) = pkg.read_xml(&notes_part)? {
                        notes_text = extract_drawing_text(&ndoc.root);
                    }
                }
            }
        }
        append_bounded_line(&mut out.text, &slide_text, max_chars, &mut out.truncated);
        append_bounded_line(&mut out.text, &notes_text, max_chars, &mut out.truncated);
        out.slides.push(ExtractedSlide {
            index: idx + 1,
            text: slide_text,
            notes: notes_text,
            tables,
        });
    }
    Ok(())
}

pub fn extract_document(input: &Path, max_chars: usize) -> Result<ExtractOutput, String> {
    if !input.is_file() {
        return Err("input file does not exist".to_owned());
    }
    let ext = file_ext_lower(input);
    let (_, format) = clean_format_ext(&ext).ok_or_else(|| {
        "only .docx/.docm, .xlsx/.xlsm and .pptx/.pptm inputs are supported".to_owned()
    })?;
    let pkg = OpcPackage::open(input)?;
    let main_part = pkg
        .main_document_part()?
        .ok_or_else(|| "missing main document part".to_owned())?;
    let mut out = ExtractOutput {
        format: format.to_owned(),
        truncated: false,
        text: String::new(),
        tables: Vec::new(),
        sheets: Vec::new(),
        slides: Vec::new(),
        metadata: read_metadata(&pkg),
    };
    match format {
        "docx" => extract_docx(&pkg, &main_part, max_chars, &mut out)?,
        "xlsx" => extract_xlsx(&pkg, &main_part, max_chars, &mut out)?,
        "pptx" => extract_pptx(&pkg, &main_part, max_chars, &mut out)?,
        _ => {}
    }
    Ok(out)
}
