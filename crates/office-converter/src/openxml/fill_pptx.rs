//! PresentationML (`.pptx`) fill pipeline: slide & notesSlide table expansion and text replacement.

use crate::openxml::opc::{resolve_rel_target, OpcPackage};
use crate::openxml::text_replace::replace_in_text_elements;
use crate::openxml::xml_dom::{XmlElement, XmlNode};
use crate::openxml::{TableSpec, REL_NOTES_SLIDE, REL_SLIDE};
use std::collections::BTreeMap;

fn replace_drawing_paragraphs(el: &mut XmlElement, replacements: &BTreeMap<String, String>) {
    if el.local() == "p" {
        replace_in_text_elements(el, "t", replacements, false);
        return;
    }
    for child in &mut el.children {
        if let XmlNode::Element(c) = child {
            replace_drawing_paragraphs(c, replacements);
        }
    }
}

fn expand_tables(el: &mut XmlElement, globals: &BTreeMap<String, String>, tables: &[TableSpec]) {
    if tables.is_empty() {
        return;
    }
    if el.local() == "tbl" {
        for table_spec in tables {
            let mut next_children = Vec::with_capacity(el.children.len());
            for child in el.children.drain(..) {
                match child {
                    XmlNode::Element(row) if row.local() == "tr" => {
                        let text = row.collect_text_by_tag("t");
                        if text.contains(&table_spec.anchor) {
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
                                replace_drawing_paragraphs(&mut cloned, &merged);
                                next_children.push(XmlNode::Element(cloned));
                            }
                        } else {
                            let mut row = row;
                            expand_tables(&mut row, globals, tables);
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
            expand_tables(c, globals, tables);
        }
    }
}

pub fn fill_pptx(
    pkg: &mut OpcPackage,
    globals: &BTreeMap<String, String>,
    tables: &[TableSpec],
) -> Result<(), String> {
    let main_part = pkg
        .main_document_part()?
        .ok_or_else(|| "missing PowerPoint presentation part".to_owned())?;
    let pres_rels = pkg.relationships(&main_part)?;
    for rel in pres_rels {
        if rel.external || rel.rel_type != REL_SLIDE {
            continue;
        }
        let Some(slide_part) = resolve_rel_target(&main_part, &rel.target) else {
            continue;
        };
        if let Some(mut slide_doc) = pkg.read_xml(&slide_part)? {
            expand_tables(&mut slide_doc.root, globals, tables);
            replace_drawing_paragraphs(&mut slide_doc.root, globals);
            pkg.write_xml(&slide_part, &slide_doc)?;
        }
        for srel in pkg.relationships(&slide_part)? {
            if !srel.external && srel.rel_type == REL_NOTES_SLIDE {
                if let Some(notes_part) = resolve_rel_target(&slide_part, &srel.target) {
                    if let Some(mut notes_doc) = pkg.read_xml(&notes_part)? {
                        expand_tables(&mut notes_doc.root, globals, tables);
                        replace_drawing_paragraphs(&mut notes_doc.root, globals);
                        pkg.write_xml(&notes_part, &notes_doc)?;
                    }
                }
            }
        }
    }
    Ok(())
}
