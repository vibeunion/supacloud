//! WordprocessingML (`.docx`) fill pipeline: table expansion, split-run text replacement,
//! `docxCells` mutation, and inline `<w:drawing>` image insertion.

use crate::openxml::opc::{resolve_rel_target, OpcPackage};
use crate::openxml::text_replace::replace_in_text_elements;
use crate::openxml::xml_dom::{XmlElement, XmlNode};
use crate::openxml::{
    DocxCellSpec, TableSpec, ValidatedImage, REL_ENDNOTES, REL_FOOTER, REL_FOOTNOTES, REL_HEADER,
    REL_IMAGE,
};
use std::collections::BTreeMap;

fn replace_paragraphs(el: &mut XmlElement, replacements: &BTreeMap<String, String>) {
    if el.local() == "p" {
        replace_in_text_elements(el, "t", replacements, true);
        return;
    }
    for child in &mut el.children {
        if let XmlNode::Element(c) = child {
            replace_paragraphs(c, replacements);
        }
    }
}

fn expand_tables_in_element(
    el: &mut XmlElement,
    globals: &BTreeMap<String, String>,
    tables: &[TableSpec],
) {
    if tables.is_empty() {
        return;
    }
    if el.local() == "tbl" {
        for table_spec in tables {
            let mut next_children = Vec::with_capacity(el.children.len());
            for child in el.children.drain(..) {
                match child {
                    XmlNode::Element(row) if row.local() == "tr" => {
                        let row_text = row.collect_text_by_tag("t");
                        if row_text.contains(&table_spec.anchor) {
                            for row_data in &table_spec.rows {
                                let mut cloned = row.clone();
                                let mut merged = globals.clone();
                                merged.insert(table_spec.anchor.clone(), String::new());
                                for (k, v) in row_data {
                                    if !k.is_empty() {
                                        if let Some(val) = v {
                                            merged.insert(k.clone(), val.clone());
                                        }
                                    }
                                }
                                replace_paragraphs(&mut cloned, &merged);
                                next_children.push(XmlNode::Element(cloned));
                            }
                        } else {
                            let mut row = row;
                            expand_tables_in_element(&mut row, globals, tables);
                            next_children.push(XmlNode::Element(row));
                        }
                    }
                    other => next_children.push(other),
                }
            }
            el.children = next_children;
        }
        return;
    }
    for child in &mut el.children {
        if let XmlNode::Element(c) = child {
            expand_tables_in_element(c, globals, tables);
        }
    }
}

fn collect_tables_mut<'a>(el: &'a mut XmlElement, out: &mut Vec<&'a mut XmlElement>) {
    for child in &mut el.children {
        if let XmlNode::Element(c) = child {
            if c.local() == "tbl" {
                out.push(c);
            } else {
                collect_tables_mut(c, out);
            }
        }
    }
}

fn locate_docx_cell(
    body: &mut XmlElement,
    table_index: usize,
    row_index: usize,
    cell_index: usize,
) -> Result<&mut XmlElement, String> {
    let mut tbls = Vec::new();
    collect_tables_mut(body, &mut tbls);
    let tbl = tbls
        .into_iter()
        .nth(table_index)
        .ok_or_else(|| format!("docx tableIndex {table_index} out of range"))?;
    let row = tbl
        .children_els_mut("tr")
        .nth(row_index)
        .ok_or_else(|| format!("docx rowIndex {row_index} out of range"))?;
    row.children_els_mut("tc")
        .nth(cell_index)
        .ok_or_else(|| format!("docx cellIndex {cell_index} out of range"))
}

fn apply_docx_cells(body: &mut XmlElement, cells: &[DocxCellSpec]) -> Result<(), String> {
    for spec in cells {
        let t_idx = spec.table_index.unwrap_or(0) as usize;
        let r_idx = spec.row_index as usize;
        let c_idx = spec.cell_index as usize;
        let cell = locate_docx_cell(body, t_idx, r_idx, c_idx)?;

        let existing_text = cell.collect_text_by_tag("t");
        let first_p = cell.child_el("p");
        let cloned_p_pr = first_p.and_then(|p| p.child_el("pPr").cloned());
        let cloned_r_pr = first_p
            .and_then(|p| p.child_el("r"))
            .and_then(|r| r.child_el("rPr").cloned());

        let content = if spec.mode.as_deref() == Some("append") {
            format!("{existing_text}{}", spec.value)
        } else {
            spec.value.clone()
        };
        let normalized = content.replace("\r\n", "\n").replace('\r', "\n");

        cell.children
            .retain(|c| !matches!(c, XmlNode::Element(e) if e.local() == "p"));

        let mut new_p = XmlElement::new("w:p");
        if let Some(ppr) = cloned_p_pr {
            new_p.push_el(ppr);
        }
        let mut run = XmlElement::new("w:r");
        if let Some(rpr) = cloned_r_pr {
            run.push_el(rpr);
        }
        let lines: Vec<&str> = normalized.split('\n').collect();
        for (i, line) in lines.iter().enumerate() {
            if i > 0 {
                run.push_el(XmlElement::new("w:br"));
            }
            let mut t = XmlElement::new("w:t");
            t.set_text_with_space(*line);
            run.push_el(t);
        }
        new_p.push_el(run);
        cell.push_el(new_p);
    }
    Ok(())
}

fn max_doc_pr_id(body: &XmlElement) -> u64 {
    let mut nodes = Vec::new();
    body.collect_descendants("docPr", &mut nodes);
    nodes
        .into_iter()
        .filter_map(|el| el.attr("id").and_then(|v| v.parse::<u64>().ok()))
        .max()
        .unwrap_or(0)
}

fn build_inline_drawing_run(
    rel_id: &str,
    doc_pr_id: u64,
    img: &ValidatedImage,
    idx: usize,
) -> XmlElement {
    let name = format!("Picture {idx}");
    let descr = &img.alt_text;
    let cx = img.width_emu.to_string();
    let cy = img.height_emu.to_string();
    let id_str = doc_pr_id.to_string();

    let nv_pic_pr = XmlElement::new("pic:nvPicPr")
        .with_child(
            XmlElement::new("pic:cNvPr")
                .with_attr("id", "0")
                .with_attr("name", &name)
                .with_attr("descr", descr),
        )
        .with_child(XmlElement::new("pic:cNvPicPr"));

    let blip_fill = XmlElement::new("pic:blipFill")
        .with_child(
            XmlElement::new("a:blip")
                .with_attr(
                    "xmlns:r",
                    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
                )
                .with_attr("r:embed", rel_id),
        )
        .with_child(XmlElement::new("a:stretch").with_child(XmlElement::new("a:fillRect")));

    let sp_pr = XmlElement::new("pic:spPr")
        .with_child(
            XmlElement::new("a:xfrm")
                .with_child(
                    XmlElement::new("a:off")
                        .with_attr("x", "0")
                        .with_attr("y", "0"),
                )
                .with_child(
                    XmlElement::new("a:ext")
                        .with_attr("cx", &cx)
                        .with_attr("cy", &cy),
                ),
        )
        .with_child(
            XmlElement::new("a:prstGeom")
                .with_attr("prst", "rect")
                .with_child(XmlElement::new("a:avLst")),
        );

    let pic = XmlElement::new("pic:pic")
        .with_attr(
            "xmlns:pic",
            "http://schemas.openxmlformats.org/drawingml/2006/picture",
        )
        .with_child(nv_pic_pr)
        .with_child(blip_fill)
        .with_child(sp_pr);

    let graphic = XmlElement::new("a:graphic")
        .with_attr(
            "xmlns:a",
            "http://schemas.openxmlformats.org/drawingml/2006/main",
        )
        .with_child(
            XmlElement::new("a:graphicData")
                .with_attr(
                    "uri",
                    "http://schemas.openxmlformats.org/drawingml/2006/picture",
                )
                .with_child(pic),
        );

    let inline = XmlElement::new("wp:inline")
        .with_attr(
            "xmlns:wp",
            "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
        )
        .with_attr("distT", "0")
        .with_attr("distB", "0")
        .with_attr("distL", "0")
        .with_attr("distR", "0")
        .with_child(
            XmlElement::new("wp:extent")
                .with_attr("cx", &cx)
                .with_attr("cy", &cy),
        )
        .with_child(
            XmlElement::new("wp:docPr")
                .with_attr("id", id_str)
                .with_attr("name", name)
                .with_attr("descr", descr),
        )
        .with_child(XmlElement::new("wp:cNvGraphicFramePr"))
        .with_child(graphic);

    XmlElement::new("w:r").with_child(XmlElement::new("w:drawing").with_child(inline))
}

fn insert_anchor_images(
    el: &mut XmlElement,
    anchor: &str,
    rel_id: &str,
    next_doc_pr_id: &mut u64,
    img: &ValidatedImage,
    img_idx: usize,
    inserted: &mut usize,
) {
    if el.local() == "p" {
        let mut map = BTreeMap::new();
        map.insert(anchor.to_owned(), String::new());
        if replace_in_text_elements(el, "t", &map, true) {
            *next_doc_pr_id += 1;
            let run = build_inline_drawing_run(rel_id, *next_doc_pr_id, img, img_idx);
            el.push_el(run);
            *inserted += 1;
        }
        return;
    }
    for child in &mut el.children {
        if let XmlNode::Element(c) = child {
            insert_anchor_images(c, anchor, rel_id, next_doc_pr_id, img, img_idx, inserted);
        }
    }
}

pub fn fill_docx(
    pkg: &mut OpcPackage,
    globals: &BTreeMap<String, String>,
    tables: &[TableSpec],
    docx_cells: &[DocxCellSpec],
    images: &[ValidatedImage],
) -> Result<(), String> {
    let main_part = pkg
        .main_document_part()?
        .ok_or_else(|| "missing Word main document part".to_owned())?;
    let mut main_doc = pkg
        .read_xml(&main_part)?
        .ok_or_else(|| format!("missing XML part '{main_part}'"))?;

    if let Some(body) = main_doc.root.child_el_mut("body") {
        expand_tables_in_element(body, globals, tables);
        replace_paragraphs(body, globals);
        apply_docx_cells(body, docx_cells)?;

        let mut next_doc_pr_id = max_doc_pr_id(body);
        let mut img_counter = 0usize;
        for img in images {
            img_counter += 1;
            let media_rel = format!("media/image{img_counter}.{}", img.extension);
            let media_part = match main_part.rsplit_once('/') {
                Some((dir, _)) => format!("{dir}/{media_rel}"),
                None => media_rel.clone(),
            };
            let mut actual_part = media_part;
            while pkg.parts.contains_key(&actual_part) {
                img_counter += 1;
                let alt_rel = format!("media/image{img_counter}.{}", img.extension);
                actual_part = match main_part.rsplit_once('/') {
                    Some((dir, _)) => format!("{dir}/{alt_rel}"),
                    None => alt_rel,
                };
            }
            let rel_target = format!("media/image{img_counter}.{}", img.extension);
            pkg.parts.insert(actual_part, img.bytes.clone());
            pkg.ensure_default_content_type(img.extension, img.mime_type)?;
            let rel_id = pkg.add_relationship(&main_part, REL_IMAGE, &rel_target)?;

            match img.spec.target.as_str() {
                "docx-anchor" => {
                    let anchor = img.spec.anchor.as_deref().unwrap_or("");
                    let mut inserted = 0usize;
                    insert_anchor_images(
                        body,
                        anchor,
                        &rel_id,
                        &mut next_doc_pr_id,
                        img,
                        img_counter,
                        &mut inserted,
                    );
                }
                "docx-cell" => {
                    let t_idx = img.spec.table_index.unwrap_or(0) as usize;
                    let r_idx = img.spec.row_index.unwrap_or(0) as usize;
                    let c_idx = img.spec.cell_index.unwrap_or(0) as usize;
                    let cell = locate_docx_cell(body, t_idx, r_idx, c_idx)?;
                    let p_pos = cell
                        .children
                        .iter()
                        .rposition(|c| matches!(c, XmlNode::Element(e) if e.local() == "p"));
                    if p_pos.is_none() {
                        cell.push_el(XmlElement::new("w:p"));
                    }
                    let last_p = cell
                        .children
                        .iter_mut()
                        .rev()
                        .find_map(|c| match c {
                            XmlNode::Element(e) if e.local() == "p" => Some(e),
                            _ => None,
                        })
                        .ok_or_else(|| {
                            "failed creating paragraph for docx-cell image".to_owned()
                        })?;
                    next_doc_pr_id += 1;
                    last_p.push_el(build_inline_drawing_run(
                        &rel_id,
                        next_doc_pr_id,
                        img,
                        img_counter,
                    ));
                }
                _ => {}
            }
        }
    }
    pkg.write_xml(&main_part, &main_doc)?;

    let rels = pkg.relationships(&main_part)?;
    for rel in rels {
        if rel.external {
            continue;
        }
        let Some(target) = resolve_rel_target(&main_part, &rel.target) else {
            continue;
        };
        if rel.rel_type == REL_HEADER || rel.rel_type == REL_FOOTER {
            if let Some(mut doc) = pkg.read_xml(&target)? {
                expand_tables_in_element(&mut doc.root, globals, tables);
                replace_paragraphs(&mut doc.root, globals);
                pkg.write_xml(&target, &doc)?;
            }
        } else if rel.rel_type == REL_FOOTNOTES || rel.rel_type == REL_ENDNOTES {
            if let Some(mut doc) = pkg.read_xml(&target)? {
                replace_paragraphs(&mut doc.root, globals);
                pkg.write_xml(&target, &doc)?;
            }
        }
    }
    Ok(())
}
