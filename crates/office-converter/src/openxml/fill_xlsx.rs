//! SpreadsheetML (`.xlsx`) fill pipeline: table expansion with formula/merge/Print_Area shifting,
//! shared string cloning, explicit typed cell updates, and `<xdr:wsDr>` image anchors.

use crate::openxml::opc::{relative_target_between, resolve_rel_target, OpcPackage};
use crate::openxml::text_replace::replace_in_text_elements;
use crate::openxml::xml_dom::{XmlDoc, XmlElement, XmlNode};
use crate::openxml::{
    col_index_to_letters, col_letters_to_index, parse_range_ref, shift_formula_rows,
    shift_print_area_formula, validate_cell_ref, CellSpec, TableSpec, ValidatedImage, REL_DRAWING,
    REL_IMAGE, REL_SHARED_STRINGS, REL_WORKSHEET,
};
use std::collections::BTreeMap;

const WORKSHEET_AFTER_DRAWING: &[&str] = &[
    "drawingHF",
    "picture",
    "oleObjects",
    "controls",
    "webPublishItems",
    "tableParts",
    "extLst",
];

const WORKSHEET_AFTER_MERGE_CELLS: &[&str] = &[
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

struct SheetEntry {
    name: String,
    local_sheet_id: usize,
    part: String,
}

fn load_sheets(
    pkg: &OpcPackage,
    wb_part: &str,
    wb_doc: &XmlDoc,
) -> Result<Vec<SheetEntry>, String> {
    let wb_rels = pkg.relationships(wb_part)?;
    let mut sheets = Vec::new();
    let Some(sheets_el) = wb_doc.root.child_el("sheets") else {
        return Ok(sheets);
    };
    for (idx, sh) in sheets_el.children_els("sheet").enumerate() {
        let name = sh.attr("name").unwrap_or("").to_owned();
        let rid = sh.attr_local("id").unwrap_or("");
        if let Some(rel) = wb_rels.iter().find(|r| r.id == rid && !r.external) {
            if let Some(part) = resolve_rel_target(wb_part, &rel.target) {
                sheets.push(SheetEntry {
                    name,
                    local_sheet_id: idx,
                    part,
                });
            }
        }
    }
    Ok(sheets)
}

fn cell_display_text(cell: &XmlElement, sst: Option<&XmlDoc>) -> String {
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
        _ => cell
            .child_el("v")
            .map(XmlElement::text_content)
            .unwrap_or_default(),
    }
}

fn rewrite_row_coords_and_formulas(
    row: &mut XmlElement,
    new_row_num: u32,
    formula_threshold: u32,
    formula_delta: i64,
    include_eq: bool,
) {
    row.set_attr("r", new_row_num.to_string());
    for cell in row.children_els_mut("c") {
        if let Some(old_ref) = cell.attr("r").map(str::to_owned) {
            if let Some((col_letters, _, _)) = validate_cell_ref(&old_ref) {
                cell.set_attr("r", format!("{col_letters}{new_row_num}"));
            }
        }
        if formula_delta != 0 {
            let mut changed = false;
            if let Some(f_el) = cell.child_el_mut("f") {
                let old_f = f_el.text_content();
                let new_f =
                    shift_formula_rows(&old_f, formula_threshold, formula_delta, include_eq);
                if new_f != old_f {
                    f_el.set_text(new_f);
                    changed = true;
                }
            }
            if changed {
                cell.children
                    .retain(|c| !matches!(c, XmlNode::Element(e) if e.local() == "v"));
            }
        }
    }
}

fn update_merge_cells(ws_root: &mut XmlElement, template_row: u32, delta: i64) {
    let Some(merges) = ws_root.child_el_mut("mergeCells") else {
        return;
    };
    let mut new_children = Vec::new();
    for child in merges.children.drain(..) {
        let XmlNode::Element(mc) = child else {
            new_children.push(child);
            continue;
        };
        if mc.local() != "mergeCell" {
            new_children.push(XmlNode::Element(mc));
            continue;
        }
        let Some(ref_str) = mc.attr("ref").map(str::to_owned) else {
            new_children.push(XmlNode::Element(mc));
            continue;
        };
        let Some((c1, r1, c2, r2)) = parse_range_ref(&ref_str) else {
            new_children.push(XmlNode::Element(mc));
            continue;
        };
        if delta < 0 {
            if r1 == template_row && r2 == template_row {
                continue;
            }
            let nr1 = if r1 > template_row {
                (r1 as i64 + delta).max(1) as u32
            } else {
                r1
            };
            let nr2 = if r2 >= template_row {
                (r2 as i64 + delta).max(nr1 as i64) as u32
            } else {
                r2
            };
            let mut m = mc;
            m.set_attr("ref", format!("{c1}{nr1}:{c2}{nr2}"));
            new_children.push(XmlNode::Element(m));
        } else if r1 == template_row && r2 == template_row {
            new_children.push(XmlNode::Element(mc.clone()));
            for offset in 1..=(delta as u32) {
                let mut dup = mc.clone();
                let nr = template_row + offset;
                dup.set_attr("ref", format!("{c1}{nr}:{c2}{nr}"));
                new_children.push(XmlNode::Element(dup));
            }
        } else if r1 <= template_row && r2 >= template_row {
            let mut m = mc;
            let nr2 = (r2 as i64 + delta) as u32;
            m.set_attr("ref", format!("{c1}{r1}:{c2}{nr2}"));
            new_children.push(XmlNode::Element(m));
        } else if r1 > template_row {
            let mut m = mc;
            let nr1 = (r1 as i64 + delta) as u32;
            let nr2 = (r2 as i64 + delta) as u32;
            m.set_attr("ref", format!("{c1}{nr1}:{c2}{nr2}"));
            new_children.push(XmlNode::Element(m));
        } else {
            new_children.push(XmlNode::Element(mc));
        }
    }
    let count = new_children
        .iter()
        .filter(|c| matches!(c, XmlNode::Element(e) if e.local() == "mergeCell"))
        .count();
    merges.children = new_children;
    if count == 0 {
        ws_root
            .children
            .retain(|c| !matches!(c, XmlNode::Element(e) if e.local() == "mergeCells"));
    } else {
        merges.set_attr("count", count.to_string());
    }
}

fn update_print_areas(
    wb_doc: &mut XmlDoc,
    sheet_name: &str,
    local_sheet_id: usize,
    template_row: u32,
    delta: i64,
) {
    let Some(defined_names) = wb_doc.root.child_el_mut("definedNames") else {
        return;
    };
    let unquoted = format!("{sheet_name}!");
    let quoted = format!("'{}'!", sheet_name.replace('\'', "''"));
    for dn in defined_names.children_els_mut("definedName") {
        if dn.attr("name") != Some("_xlnm.Print_Area") {
            continue;
        }
        let matches_sheet = match dn
            .attr("localSheetId")
            .and_then(|s| s.parse::<usize>().ok())
        {
            Some(id) => id == local_sheet_id,
            None => {
                let txt = dn.text_content();
                txt.contains(&unquoted) || txt.contains(&quoted)
            }
        };
        if matches_sheet {
            let old = dn.text_content();
            let updated = shift_print_area_formula(&old, template_row, delta);
            if updated != old {
                dn.set_text(updated);
            }
        }
    }
}

fn apply_replacements_to_row(
    row: &mut XmlElement,
    merged: &BTreeMap<String, String>,
    sst: &mut Option<XmlDoc>,
) {
    for cell in row.children_els_mut("c") {
        match cell.attr("t") {
            Some("s") => {
                let Some(idx) = cell
                    .child_el("v")
                    .map(XmlElement::text_content)
                    .and_then(|s| s.trim().parse::<usize>().ok())
                else {
                    continue;
                };
                if let Some(sst_doc) = sst.as_mut() {
                    let orig_si = sst_doc.root.children_els("si").nth(idx).cloned();
                    if let Some(mut cloned_si) = orig_si {
                        if replace_in_text_elements(&mut cloned_si, "t", merged, true) {
                            let new_idx = sst_doc.root.children_els("si").count();
                            sst_doc.root.push_el(cloned_si);
                            cell.ensure_child_mut("v", "v")
                                .set_text(new_idx.to_string());
                        }
                    }
                }
            }
            Some("inlineStr") => {
                if let Some(is_el) = cell.child_el_mut("is") {
                    replace_in_text_elements(is_el, "t", merged, true);
                }
            }
            Some("str") => {
                if let Some(v_el) = cell.child_el_mut("v") {
                    let old = v_el.text_content();
                    let mut tmp = XmlElement::new("t").with_text(old);
                    let mut wrapper = XmlElement::new("w");
                    wrapper.push_el(tmp);
                    if replace_in_text_elements(&mut wrapper, "t", merged, false) {
                        if let Some(t) = wrapper.child_el("t") {
                            tmp = t.clone();
                            v_el.set_text(tmp.text_content());
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn expand_sheet_tables(
    ws_doc: &mut XmlDoc,
    wb_doc: &mut XmlDoc,
    sheet: &SheetEntry,
    globals: &BTreeMap<String, String>,
    tables: &[TableSpec],
    sst: &mut Option<XmlDoc>,
) -> Result<(), String> {
    if tables.is_empty() {
        return Ok(());
    }
    for table_spec in tables {
        loop {
            let found = ws_doc.root.child_el("sheetData").and_then(|sd| {
                sd.children.iter().enumerate().find_map(|(pos, c)| {
                    let XmlNode::Element(row) = c else {
                        return None;
                    };
                    if row.local() != "row" {
                        return None;
                    }
                    let matched = row.children_els("c").any(|cell| {
                        cell_display_text(cell, sst.as_ref()).contains(&table_spec.anchor)
                    });
                    if matched {
                        Some((pos, row.attr("r").and_then(|v| v.parse::<u32>().ok())))
                    } else {
                        None
                    }
                })
            });
            let Some((row_pos, maybe_row_num)) = found else {
                break;
            };
            let template_row_num = maybe_row_num
                .ok_or_else(|| "xlsx template row missing numeric 'r' attribute".to_owned())?;
            let delta = table_spec.rows.len() as i64 - 1;

            let Some(sd) = ws_doc.root.child_el_mut("sheetData") else {
                break;
            };
            let template_row = match sd.children.remove(row_pos) {
                XmlNode::Element(el) => el,
                _ => break,
            };

            if delta != 0 {
                for node in sd.children.iter_mut().skip(row_pos) {
                    if let XmlNode::Element(r) = node {
                        if r.local() == "row" {
                            if let Some(rn) = r.attr("r").and_then(|v| v.parse::<u32>().ok()) {
                                if rn > template_row_num {
                                    let new_rn = (rn as i64 + delta).max(1) as u32;
                                    rewrite_row_coords_and_formulas(
                                        r,
                                        new_rn,
                                        template_row_num,
                                        delta,
                                        false,
                                    );
                                }
                            }
                        }
                    }
                }
            }

            let mut inserted = Vec::with_capacity(table_spec.rows.len());
            for (i, row_data) in table_spec.rows.iter().enumerate() {
                let mut cloned = template_row.clone();
                let target_row = template_row_num + i as u32;
                rewrite_row_coords_and_formulas(
                    &mut cloned,
                    target_row,
                    template_row_num,
                    i as i64,
                    true,
                );
                let mut merged = globals.clone();
                merged.insert(table_spec.anchor.clone(), String::new());
                for (k, v) in row_data {
                    if !k.is_empty() {
                        if let Some(val) = v {
                            merged.insert(k.clone(), val.clone());
                        }
                    }
                }
                apply_replacements_to_row(&mut cloned, &merged, sst);
                inserted.push(XmlNode::Element(cloned));
            }
            if !inserted.is_empty() {
                sd.children.splice(row_pos..row_pos, inserted);
            }
            if delta != 0 {
                update_merge_cells(&mut ws_doc.root, template_row_num, delta);
                update_print_areas(
                    wb_doc,
                    &sheet.name,
                    sheet.local_sheet_id,
                    template_row_num,
                    delta,
                );
            }
        }
    }
    Ok(())
}

fn ensure_sheet_cell<'a>(
    ws_root: &'a mut XmlElement,
    cell_ref: &str,
) -> Result<&'a mut XmlElement, String> {
    let (_col_letters, col_idx, row_num) =
        validate_cell_ref(cell_ref).ok_or_else(|| format!("invalid cell ref '{cell_ref}'"))?;
    let sd = ws_root.ensure_child_mut("sheetData", "sheetData");
    let row_pos = sd.children.iter().position(|c| {
        matches!(c, XmlNode::Element(e) if e.local() == "row" && e.attr("r").and_then(|v| v.parse::<u32>().ok()) == Some(row_num))
    });
    let r_idx = match row_pos {
        Some(p) => p,
        None => {
            let insert_at = sd
                .children
                .iter()
                .position(|c| matches!(c, XmlNode::Element(e) if e.local() == "row" && e.attr("r").and_then(|v| v.parse::<u32>().ok()).is_some_and(|r| r > row_num)))
                .unwrap_or(sd.children.len());
            sd.children.insert(
                insert_at,
                XmlNode::Element(XmlElement::new("row").with_attr("r", row_num.to_string())),
            );
            insert_at
        }
    };
    let row_el = match sd.children.get_mut(r_idx) {
        Some(XmlNode::Element(e)) => e,
        _ => return Err("failed locating sheet row".to_owned()),
    };
    let cell_pos = row_el.children.iter().position(
        |c| matches!(c, XmlNode::Element(e) if e.local() == "c" && e.attr("r") == Some(cell_ref)),
    );
    let c_idx = match cell_pos {
        Some(p) => p,
        None => {
            let insert_at = row_el
                .children
                .iter()
                .position(|c| {
                    matches!(c, XmlNode::Element(e) if e.local() == "c" && e.attr("r").and_then(validate_cell_ref).is_some_and(|(_, col, _)| col > col_idx))
                })
                .unwrap_or(row_el.children.len());
            row_el.children.insert(
                insert_at,
                XmlNode::Element(XmlElement::new("c").with_attr("r", cell_ref)),
            );
            insert_at
        }
    };
    match row_el.children.get_mut(c_idx) {
        Some(XmlNode::Element(e)) => Ok(e),
        _ => Err("failed locating sheet cell".to_owned()),
    }
}

fn apply_explicit_cells(
    pkg: &mut OpcPackage,
    sheets: &[SheetEntry],
    cells: &[CellSpec],
) -> Result<(), String> {
    if cells.is_empty() {
        return Ok(());
    }
    let mut loaded: BTreeMap<String, XmlDoc> = BTreeMap::new();
    for spec in cells {
        let sheet = match spec.sheet.as_deref().filter(|s| !s.is_empty()) {
            None => sheets
                .first()
                .ok_or_else(|| "workbook has no worksheets".to_owned())?,
            Some(name) => sheets
                .iter()
                .find(|s| s.name == name)
                .ok_or_else(|| format!("worksheet '{name}' not found"))?,
        };
        if !loaded.contains_key(&sheet.part) {
            let doc = pkg
                .read_xml(&sheet.part)?
                .ok_or_else(|| format!("missing worksheet XML '{}'", sheet.part))?;
            loaded.insert(sheet.part.clone(), doc);
        }
        let doc = loaded.get_mut(&sheet.part).unwrap();
        let cell = ensure_sheet_cell(&mut doc.root, &spec.cell)?;
        cell.children
            .retain(|c| !matches!(c, XmlNode::Element(e) if matches!(e.local(), "f" | "v" | "is")));
        match spec.cell_type.as_deref().unwrap_or("string") {
            "number" => {
                let parsed: f64 = spec
                    .value
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid number cell value '{}'", spec.value))?;
                if !parsed.is_finite() {
                    return Err(format!("non-finite number cell value '{}'", spec.value));
                }
                cell.set_attr("t", "n");
                cell.push_el(XmlElement::new("v").with_text(spec.value.trim()));
            }
            "boolean" => {
                let b_val = match spec.value.trim().to_ascii_lowercase().as_str() {
                    "true" | "1" => "1",
                    "false" | "0" => "0",
                    other => return Err(format!("invalid boolean cell value '{other}'")),
                };
                cell.set_attr("t", "b");
                cell.push_el(XmlElement::new("v").with_text(b_val));
            }
            _ => {
                cell.set_attr("t", "inlineStr");
                let mut t = XmlElement::new("t");
                t.set_text_with_space(&spec.value);
                cell.push_el(XmlElement::new("is").with_child(t));
            }
        }
    }
    for (part, doc) in loaded {
        pkg.write_xml(&part, &doc)?;
    }
    Ok(())
}

fn build_xlsx_anchor(
    rel_id: &str,
    img_idx: usize,
    img: &ValidatedImage,
    from_ref: &str,
    to_ref: Option<&str>,
) -> Result<XmlElement, String> {
    let (_, fc, fr) = validate_cell_ref(from_ref)
        .ok_or_else(|| format!("invalid image cell ref '{from_ref}'"))?;
    let from_el = XmlElement::new("xdr:from")
        .with_child(XmlElement::new("xdr:col").with_text((fc - 1).to_string()))
        .with_child(XmlElement::new("xdr:colOff").with_text("0"))
        .with_child(XmlElement::new("xdr:row").with_text((fr - 1).to_string()))
        .with_child(XmlElement::new("xdr:rowOff").with_text("0"));

    let pic = XmlElement::new("xdr:pic")
        .with_child(
            XmlElement::new("xdr:nvPicPr")
                .with_child(
                    XmlElement::new("xdr:cNvPr")
                        .with_attr("id", (img_idx + 1).to_string())
                        .with_attr("name", format!("Picture {img_idx}"))
                        .with_attr("descr", &img.alt_text),
                )
                .with_child(XmlElement::new("xdr:cNvPicPr")),
        )
        .with_child(
            XmlElement::new("xdr:blipFill")
                .with_child(XmlElement::new("a:blip").with_attr("r:embed", rel_id))
                .with_child(XmlElement::new("a:stretch").with_child(XmlElement::new("a:fillRect"))),
        )
        .with_child(
            XmlElement::new("xdr:spPr")
                .with_child(
                    XmlElement::new("a:xfrm")
                        .with_child(
                            XmlElement::new("a:off")
                                .with_attr("x", "0")
                                .with_attr("y", "0"),
                        )
                        .with_child(
                            XmlElement::new("a:ext")
                                .with_attr("cx", img.width_emu.to_string())
                                .with_attr("cy", img.height_emu.to_string()),
                        ),
                )
                .with_child(
                    XmlElement::new("a:prstGeom")
                        .with_attr("prst", "rect")
                        .with_child(XmlElement::new("a:avLst")),
                ),
        );

    let mut anchor = if let Some(to) = to_ref.filter(|s| !s.is_empty()) {
        let (_, tc, tr) =
            validate_cell_ref(to).ok_or_else(|| format!("invalid image toCell ref '{to}'"))?;
        let to_el = XmlElement::new("xdr:to")
            .with_child(XmlElement::new("xdr:col").with_text(tc.to_string()))
            .with_child(XmlElement::new("xdr:colOff").with_text("0"))
            .with_child(XmlElement::new("xdr:row").with_text(tr.to_string()))
            .with_child(XmlElement::new("xdr:rowOff").with_text("0"));
        XmlElement::new("xdr:twoCellAnchor")
            .with_attr("editAs", "oneCell")
            .with_child(from_el)
            .with_child(to_el)
    } else {
        XmlElement::new("xdr:oneCellAnchor")
            .with_child(from_el)
            .with_child(
                XmlElement::new("xdr:ext")
                    .with_attr("cx", img.width_emu.to_string())
                    .with_attr("cy", img.height_emu.to_string()),
            )
    };
    anchor.push_el(pic);
    anchor.push_el(XmlElement::new("xdr:clientData"));
    Ok(anchor)
}

fn apply_xlsx_images(
    pkg: &mut OpcPackage,
    sheets: &[SheetEntry],
    images: &[ValidatedImage],
) -> Result<(), String> {
    if images.is_empty() {
        return Ok(());
    }
    let mut img_counter = 0usize;
    let mut drawing_counter = pkg
        .parts
        .keys()
        .filter(|k| k.starts_with("xl/drawings/drawing") && k.ends_with(".xml"))
        .count();

    for img in images {
        let sheet = match img.spec.sheet.as_deref().filter(|s| !s.is_empty()) {
            None => sheets
                .first()
                .ok_or_else(|| "workbook has no worksheets".to_owned())?,
            Some(name) => sheets
                .iter()
                .find(|s| s.name == name)
                .ok_or_else(|| format!("worksheet '{name}' not found"))?,
        };
        let mut ws_doc = pkg
            .read_xml(&sheet.part)?
            .ok_or_else(|| format!("missing worksheet '{}'", sheet.part))?;
        let ws_rels = pkg.relationships(&sheet.part)?;
        let drawing_part = if let Some(existing_dr) = ws_doc.root.child_el("drawing") {
            let rid = existing_dr.attr_local("id").unwrap_or("");
            let rel = ws_rels
                .iter()
                .find(|r| r.id == rid && !r.external)
                .ok_or_else(|| format!("drawing relationship '{rid}' missing"))?;
            resolve_rel_target(&sheet.part, &rel.target)
                .ok_or_else(|| "invalid drawing target".to_owned())?
        } else {
            drawing_counter += 1;
            let mut candidate = format!("xl/drawings/drawing{drawing_counter}.xml");
            while pkg.parts.contains_key(&candidate) {
                drawing_counter += 1;
                candidate = format!("xl/drawings/drawing{drawing_counter}.xml");
            }
            let dr_root = XmlElement::new("xdr:wsDr")
                .with_attr(
                    "xmlns:xdr",
                    "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing",
                )
                .with_attr(
                    "xmlns:a",
                    "http://schemas.openxmlformats.org/drawingml/2006/main",
                )
                .with_attr(
                    "xmlns:r",
                    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
                );
            pkg.write_xml(
                &candidate,
                &XmlDoc {
                    decl: None,
                    root: dr_root,
                },
            )?;
            pkg.set_override_content_type(
                &candidate,
                "application/vnd.openxmlformats-officedocument.drawing+xml",
            )?;
            let target = relative_target_between(&sheet.part, &candidate);
            let rid = pkg.add_relationship(&sheet.part, REL_DRAWING, &target)?;
            let drawing_el = XmlElement::new("drawing").with_attr("r:id", rid);
            ws_doc
                .root
                .insert_before_any(drawing_el, WORKSHEET_AFTER_DRAWING);
            pkg.write_xml(&sheet.part, &ws_doc)?;
            candidate
        };

        img_counter += 1;
        let mut media_part = format!("xl/media/image{img_counter}.{}", img.extension);
        while pkg.parts.contains_key(&media_part) {
            img_counter += 1;
            media_part = format!("xl/media/image{img_counter}.{}", img.extension);
        }
        pkg.parts.insert(media_part.clone(), img.bytes.clone());
        pkg.ensure_default_content_type(img.extension, img.mime_type)?;
        let media_rel_target = relative_target_between(&drawing_part, &media_part);
        let img_rid = pkg.add_relationship(&drawing_part, REL_IMAGE, &media_rel_target)?;

        let mut dr_doc = pkg
            .read_xml(&drawing_part)?
            .ok_or_else(|| format!("missing drawing XML '{drawing_part}'"))?;
        let anchor_el = build_xlsx_anchor(
            &img_rid,
            img_counter,
            img,
            img.spec.cell.as_deref().unwrap_or(""),
            img.spec.to_cell.as_deref(),
        )?;
        dr_doc.root.push_el(anchor_el);
        pkg.write_xml(&drawing_part, &dr_doc)?;
    }
    let _ = (
        col_index_to_letters,
        col_letters_to_index,
        WORKSHEET_AFTER_MERGE_CELLS,
        REL_WORKSHEET,
    );
    Ok(())
}

pub fn fill_xlsx(
    pkg: &mut OpcPackage,
    globals: &BTreeMap<String, String>,
    tables: &[TableSpec],
    cells: &[CellSpec],
    images: &[ValidatedImage],
) -> Result<(), String> {
    let wb_part = pkg
        .main_document_part()?
        .ok_or_else(|| "missing Excel workbook part".to_owned())?;
    let mut wb_doc = pkg
        .read_xml(&wb_part)?
        .ok_or_else(|| format!("missing workbook XML '{wb_part}'"))?;
    let sheets = load_sheets(pkg, &wb_part, &wb_doc)?;

    let sst_part = pkg
        .relationships(&wb_part)?
        .into_iter()
        .find(|r| !r.external && r.rel_type == REL_SHARED_STRINGS)
        .and_then(|r| resolve_rel_target(&wb_part, &r.target));
    let mut sst_doc = match sst_part.as_deref() {
        Some(p) => pkg.read_xml(p)?,
        None => None,
    };

    for sheet in &sheets {
        if let Some(mut ws_doc) = pkg.read_xml(&sheet.part)? {
            expand_sheet_tables(
                &mut ws_doc,
                &mut wb_doc,
                sheet,
                globals,
                tables,
                &mut sst_doc,
            )?;
            if !globals.is_empty() {
                if let Some(sd) = ws_doc.root.child_el_mut("sheetData") {
                    for row in sd.children_els_mut("row") {
                        for cell in row.children_els_mut("c") {
                            if cell.attr("t") == Some("inlineStr") {
                                if let Some(is_el) = cell.child_el_mut("is") {
                                    replace_in_text_elements(is_el, "t", globals, true);
                                }
                            }
                        }
                    }
                }
            }
            pkg.write_xml(&sheet.part, &ws_doc)?;
        }
    }

    if let Some(ref mut sst) = sst_doc {
        if !globals.is_empty() {
            for si in sst.root.children_els_mut("si") {
                replace_in_text_elements(si, "t", globals, true);
            }
        }
        let count = sst.root.children_els("si").count();
        sst.root.set_attr("count", count.to_string());
        sst.root.set_attr("uniqueCount", count.to_string());
        if let Some(p) = sst_part.as_deref() {
            pkg.write_xml(p, sst)?;
        }
    }

    pkg.write_xml(&wb_part, &wb_doc)?;
    apply_explicit_cells(pkg, &sheets, cells)?;
    apply_xlsx_images(pkg, &sheets, images)?;
    Ok(())
}
