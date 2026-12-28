//! Pure-Rust OOXML structural, relationship, and ECMA-376 ordering validator.

use crate::openxml::opc::{resolve_rel_target, OpcPackage};
use crate::openxml::xml_dom::XmlDoc;
use crate::openxml::{
    file_ext_lower, parse_range_ref, validate_cell_ref, ValidateOutput, ValidationErrorItem,
    MAX_VALIDATE_ERRORS, REL_SHARED_STRINGS,
};
use std::collections::BTreeSet;
use std::path::Path;

const CT_WORKSHEET_ORDER: &[&str] = &[
    "sheetPr",
    "dimension",
    "sheetViews",
    "sheetFormatPr",
    "cols",
    "sheetData",
    "sheetCalcPr",
    "sheetProtection",
    "protectedRanges",
    "scenarios",
    "autoFilter",
    "sortState",
    "dataConsolidate",
    "customSheetViews",
    "mergeCells",
    "phoneticPr",
    "conditionalFormatting",
    "dataValidations",
    "hyperlinks",
    "printOptions",
    "pageMargins",
    "pageSetup",
    "headerFooter",
    "rowBreaks",
    "colBreaks",
    "customProperties",
    "cellWatches",
    "ignoredErrors",
    "smartTags",
    "drawing",
    "drawingHF",
    "picture",
    "oleObjects",
    "controls",
    "webPublishItems",
    "tableParts",
    "extLst",
];

struct ErrorSink {
    total: usize,
    items: Vec<ValidationErrorItem>,
}

impl ErrorSink {
    fn new() -> Self {
        Self {
            total: 0,
            items: Vec::new(),
        }
    }

    fn push(&mut self, part: &str, path: &str, id: &str, description: impl Into<String>) {
        self.total += 1;
        if self.items.len() < MAX_VALIDATE_ERRORS {
            self.items.push(ValidationErrorItem {
                path: path.to_owned(),
                part: part.to_owned(),
                description: description.into(),
                id: id.to_owned(),
            });
        }
    }
}

fn validate_rels_and_targets(pkg: &OpcPackage, sink: &mut ErrorSink) {
    for (part, bytes) in &pkg.parts {
        if !part.ends_with(".rels") {
            continue;
        }
        let Ok(doc) = XmlDoc::parse(bytes) else {
            continue;
        };
        if doc.root.local() != "Relationships" {
            sink.push(
                &format!("/{part}"),
                "/",
                "OPENXML_INVALID_RELS",
                "rels part root must be <Relationships>",
            );
            continue;
        }
        let owner = if part == "_rels/.rels" {
            String::new()
        } else if let Some((dir, rest)) = part.rsplit_once("/_rels/") {
            rest.strip_suffix(".rels")
                .map(|f| format!("{dir}/{f}"))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let owner_ref = if part == "_rels/.rels" {
            ""
        } else {
            owner.as_str()
        };
        let mut seen_ids = BTreeSet::new();
        for el in doc.root.children_els("Relationship") {
            let id = el.attr("Id").unwrap_or("");
            if id.is_empty() {
                sink.push(
                    &format!("/{part}"),
                    "/Relationships/Relationship",
                    "OPENXML_REL_MISSING_ID",
                    "relationship missing Id attribute",
                );
            } else if !seen_ids.insert(id.to_owned()) {
                sink.push(
                    &format!("/{part}"),
                    "/Relationships/Relationship",
                    "OPENXML_DUPLICATE_REL_ID",
                    format!("duplicate relationship Id '{id}'"),
                );
            }
            let external = el
                .attr("TargetMode")
                .is_some_and(|m| m.eq_ignore_ascii_case("External"));
            if !external {
                let target = el.attr("Target").unwrap_or("");
                match resolve_rel_target(owner_ref, target) {
                    None => sink.push(
                        &format!("/{part}"),
                        "/Relationships/Relationship",
                        "OPENXML_INVALID_REL_TARGET",
                        format!("invalid internal relationship target '{target}'"),
                    ),
                    Some(resolved) => {
                        if !pkg.parts.contains_key(&resolved) {
                            sink.push(
                                &format!("/{part}"),
                                "/Relationships/Relationship",
                                "OPENXML_MISSING_REL_TARGET",
                                format!("relationship '{id}' points to missing part '/{resolved}'"),
                            );
                        }
                    }
                }
            }
        }
    }
}

fn validate_content_types(pkg: &OpcPackage, sink: &mut ErrorSink) {
    let Some(bytes) = pkg.parts.get("[Content_Types].xml") else {
        sink.push(
            "/[Content_Types].xml",
            "/",
            "OPENXML_MISSING_CONTENT_TYPES",
            "missing [Content_Types].xml",
        );
        return;
    };
    let Ok(doc) = XmlDoc::parse(bytes) else {
        return;
    };
    if doc.root.local() != "Types" {
        sink.push(
            "/[Content_Types].xml",
            "/",
            "OPENXML_INVALID_CONTENT_TYPES",
            "[Content_Types].xml root must be <Types>",
        );
        return;
    }
    for ov in doc.root.children_els("Override") {
        let part_name = ov.attr("PartName").unwrap_or("").trim_start_matches('/');
        if part_name.is_empty() || !pkg.parts.contains_key(part_name) {
            sink.push(
                "/[Content_Types].xml",
                "/Types/Override",
                "OPENXML_STALE_CONTENT_TYPE",
                format!("Override PartName '/{part_name}' does not exist in archive"),
            );
        }
    }
}

fn validate_docx(pkg: &OpcPackage, main_part: &str, sink: &mut ErrorSink) {
    let part_slash = format!("/{main_part}");
    let Ok(Some(doc)) = pkg.read_xml(main_part) else {
        sink.push(
            &part_slash,
            "/",
            "OPENXML_READ_ERROR",
            "cannot parse Word main part",
        );
        return;
    };
    if doc.root.local() != "document" {
        sink.push(
            &part_slash,
            "/",
            "DOCX_ROOT_INVALID",
            "main part root must be <w:document>",
        );
        return;
    }
    let Some(body) = doc.root.child_el("body") else {
        sink.push(
            &part_slash,
            "/w:document[1]",
            "DOCX_BODY_MISSING",
            "missing <w:body>",
        );
        return;
    };
    let mut tbls = Vec::new();
    body.collect_descendants("tbl", &mut tbls);
    for (ti, tbl) in tbls.iter().enumerate() {
        for (ri, tr) in tbl.children_els("tr").enumerate() {
            for (ci, tc) in tr.children_els("tc").enumerate() {
                let has_block = tc
                    .children
                    .iter()
                    .any(|c| matches!(c, crate::openxml::xml_dom::XmlNode::Element(e) if matches!(e.local(), "p" | "tbl")));
                if !has_block {
                    sink.push(
                        &part_slash,
                        &format!(
                            "/w:document/w:body/w:tbl[{}]/w:tr[{}]/w:tc[{}]",
                            ti + 1,
                            ri + 1,
                            ci + 1
                        ),
                        "DOCX_TC_EMPTY",
                        "table cell <w:tc> must contain at least one <w:p> or <w:tbl>",
                    );
                }
            }
        }
    }
    let rel_ids: BTreeSet<String> = pkg
        .relationships(main_part)
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.id)
        .collect();
    let mut blips = Vec::new();
    doc.root.collect_descendants("blip", &mut blips);
    for blip in blips {
        if let Some(rid) = blip.attr("r:embed") {
            if !rel_ids.contains(rid) {
                sink.push(
                    &part_slash,
                    "/w:document//a:blip",
                    "DOCX_MISSING_EMBED_REL",
                    format!("image embed r:embed='{rid}' not found in relationships"),
                );
            }
        }
    }
}

fn validate_xlsx(pkg: &OpcPackage, main_part: &str, sink: &mut ErrorSink) {
    let part_slash = format!("/{main_part}");
    let Ok(Some(wb_doc)) = pkg.read_xml(main_part) else {
        sink.push(
            &part_slash,
            "/",
            "OPENXML_READ_ERROR",
            "cannot parse workbook part",
        );
        return;
    };
    if wb_doc.root.local() != "workbook" {
        sink.push(
            &part_slash,
            "/",
            "XLSX_ROOT_INVALID",
            "main part root must be <workbook>",
        );
        return;
    }
    let Some(sheets_el) = wb_doc.root.child_el("sheets") else {
        sink.push(
            &part_slash,
            "/workbook",
            "XLSX_SHEETS_MISSING",
            "missing <sheets>",
        );
        return;
    };
    let wb_rels = pkg.relationships(main_part).unwrap_or_default();
    let sst_count = wb_rels
        .iter()
        .find(|r| !r.external && r.rel_type == REL_SHARED_STRINGS)
        .and_then(|r| resolve_rel_target(main_part, &r.target))
        .and_then(|p| pkg.read_xml(&p).ok().flatten())
        .map(|d| d.root.children_els("si").count());

    if sheets_el.children_els("sheet").count() == 0 {
        sink.push(
            &part_slash,
            "/workbook/sheets",
            "XLSX_NO_SHEETS",
            "workbook has no <sheet> entries",
        );
    }
    for sh in sheets_el.children_els("sheet") {
        let name = sh.attr("name").unwrap_or("");
        let rid = sh
            .attr("r:id")
            .or_else(|| {
                sh.attrs
                    .iter()
                    .find(|a| a.name.ends_with(":id"))
                    .map(|a| a.value.as_str())
            })
            .unwrap_or("");
        if name.is_empty() || sh.attr("sheetId").is_none() || rid.is_empty() {
            sink.push(
                &part_slash,
                "/workbook/sheets/sheet",
                "XLSX_SHEET_ATTR_MISSING",
                "sheet must define name, sheetId, and r:id",
            );
            continue;
        }
        let Some(rel) = wb_rels.iter().find(|r| r.id == rid && !r.external) else {
            sink.push(
                &part_slash,
                "/workbook/sheets/sheet",
                "XLSX_SHEET_REL_MISSING",
                format!("sheet '{name}' r:id='{rid}' not found"),
            );
            continue;
        };
        let Some(ws_part) = resolve_rel_target(main_part, &rel.target) else {
            continue;
        };
        let ws_slash = format!("/{ws_part}");
        let Ok(Some(ws_doc)) = pkg.read_xml(&ws_part) else {
            continue;
        };
        if ws_doc.root.local() != "worksheet" {
            sink.push(
                &ws_slash,
                "/",
                "XLSX_WS_ROOT_INVALID",
                "worksheet root must be <worksheet>",
            );
            continue;
        }
        let mut last_rank = 0usize;
        for child in &ws_doc.root.children {
            if let crate::openxml::xml_dom::XmlNode::Element(el) = child {
                if let Some(rank) = CT_WORKSHEET_ORDER.iter().position(|t| *t == el.local()) {
                    if rank < last_rank {
                        sink.push(
                            &ws_slash,
                            &format!("/worksheet/{}", el.name),
                            "XLSX_WS_CHILD_ORDER",
                            format!(
                                "element <{}> violates ECMA-376 CT_Worksheet child order",
                                el.name
                            ),
                        );
                    }
                    last_rank = rank;
                }
            }
        }
        if let Some(sd) = ws_doc.root.child_el("sheetData") {
            let mut prev_row = 0u32;
            for row in sd.children_els("row") {
                if let Some(rn) = row.attr("r").and_then(|v| v.parse::<u32>().ok()) {
                    if rn <= prev_row {
                        sink.push(
                            &ws_slash,
                            "/worksheet/sheetData/row",
                            "XLSX_ROW_ORDER",
                            format!("row r={rn} is not strictly ascending (prev {prev_row})"),
                        );
                    }
                    prev_row = rn;
                }
                let mut prev_col = 0u32;
                for c in row.children_els("c") {
                    if let Some(cref) = c.attr("r") {
                        match validate_cell_ref(cref) {
                            None => sink.push(
                                &ws_slash,
                                "/worksheet/sheetData/row/c",
                                "XLSX_CELL_REF_INVALID",
                                format!("invalid cell reference '{cref}'"),
                            ),
                            Some((_, col, _)) => {
                                if col <= prev_col {
                                    sink.push(
                                        &ws_slash,
                                        "/worksheet/sheetData/row/c",
                                        "XLSX_CELL_ORDER",
                                        format!("cell '{cref}' is not strictly ascending in row"),
                                    );
                                }
                                prev_col = col;
                            }
                        }
                    }
                    if c.attr("t") == Some("s") {
                        let idx: Option<usize> = c
                            .child_el("v")
                            .map(|v| v.text_content())
                            .and_then(|s| s.trim().parse().ok());
                        if let (Some(i), Some(total)) = (idx, sst_count) {
                            if i >= total {
                                sink.push(
                                    &ws_slash,
                                    "/worksheet/sheetData/row/c/v",
                                    "XLSX_SST_OUT_OF_BOUNDS",
                                    format!("shared string index {i} >= count {total}"),
                                );
                            }
                        }
                    }
                }
            }
        }
        if let Some(mc) = ws_doc.root.child_el("mergeCells") {
            for m in mc.children_els("mergeCell") {
                if let Some(r) = m.attr("ref") {
                    if parse_range_ref(r).is_none() {
                        sink.push(
                            &ws_slash,
                            "/worksheet/mergeCells/mergeCell",
                            "XLSX_MERGE_INVALID",
                            format!("invalid mergeCell range '{r}'"),
                        );
                    }
                }
            }
        }
    }
}

fn validate_pptx(pkg: &OpcPackage, main_part: &str, sink: &mut ErrorSink) {
    let part_slash = format!("/{main_part}");
    let Ok(Some(doc)) = pkg.read_xml(main_part) else {
        sink.push(
            &part_slash,
            "/",
            "OPENXML_READ_ERROR",
            "cannot parse presentation part",
        );
        return;
    };
    if doc.root.local() != "presentation" {
        sink.push(
            &part_slash,
            "/",
            "PPTX_ROOT_INVALID",
            "main part root must be <p:presentation>",
        );
        return;
    }
    let rels = pkg.relationships(main_part).unwrap_or_default();
    let rel_map: BTreeSet<String> = rels.iter().map(|r| r.id.clone()).collect();
    for list_tag in ["sldMasterIdLst", "sldIdLst"] {
        if let Some(list) = doc.root.child_el(list_tag) {
            for item in &list.children {
                if let crate::openxml::xml_dom::XmlNode::Element(el) = item {
                    if let Some(rid) = el
                        .attr("r:id")
                        .or_else(|| {
                            el.attrs
                                .iter()
                                .find(|a| a.name.ends_with(":id"))
                                .map(|a| a.value.as_str())
                        })
                        .filter(|s| !s.is_empty())
                    {
                        if !rel_map.contains(rid) {
                            sink.push(
                                &part_slash,
                                &format!("/p:presentation/p:{list_tag}"),
                                "PPTX_REL_MISSING",
                                format!("presentation item references missing r:id='{rid}'"),
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Validates an OOXML file. Returns `Err(stderr_msg)` only when file is missing or unsupported extension;
/// otherwise returns `Ok(ValidateOutput)` (which the CLI emits on stdout, exiting `0` if `valid` else `1`).
pub fn validate_document(input: &Path) -> Result<ValidateOutput, String> {
    if !input.is_file() {
        return Err("input file does not exist".to_owned());
    }
    let ext = file_ext_lower(input);
    let format = match ext.as_str() {
        ".docx" => "docx",
        ".xlsx" => "xlsx",
        ".pptx" => "pptx",
        _ => return Err("only .docx, .xlsx and .pptx inputs are supported".to_owned()),
    };
    let pkg = match OpcPackage::open(input) {
        Ok(p) => p,
        Err(msg) => {
            return Ok(ValidateOutput {
                valid: false,
                format: format.to_owned(),
                error_count: 1,
                errors: vec![ValidationErrorItem {
                    path: "/".to_owned(),
                    part: String::new(),
                    description: msg,
                    id: "OPENXML_READ_ERROR".to_owned(),
                }],
            });
        }
    };

    let mut sink = ErrorSink::new();
    for (part, bytes) in &pkg.parts {
        if part.ends_with(".xml") || part.ends_with(".rels") {
            if let Err(err) = XmlDoc::parse(bytes) {
                sink.push(&format!("/{part}"), "/", "OPENXML_XML_INVALID", err);
            }
        }
    }
    validate_content_types(&pkg, &mut sink);
    validate_rels_and_targets(&pkg, &mut sink);

    match pkg.main_document_part() {
        Ok(Some(main_part)) => match format {
            "docx" => validate_docx(&pkg, &main_part, &mut sink),
            "xlsx" => validate_xlsx(&pkg, &main_part, &mut sink),
            "pptx" => validate_pptx(&pkg, &main_part, &mut sink),
            _ => {}
        },
        Ok(None) => sink.push(
            "/_rels/.rels",
            "/Relationships",
            "OPENXML_MAIN_PART_MISSING",
            "missing officeDocument relationship in _rels/.rels",
        ),
        Err(err) => sink.push("/_rels/.rels", "/", "OPENXML_READ_ERROR", err),
    }

    Ok(ValidateOutput {
        valid: sink.total == 0,
        format: format.to_owned(),
        error_count: sink.total,
        errors: sink.items,
    })
}
