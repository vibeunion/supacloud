//! Pure-Rust `.xlsx` workbook writer replacing C# SpreadCheetah.

use crate::openxml::opc::OpcPackage;
use crate::openxml::xml_dom::{XmlDoc, XmlElement};
use crate::openxml::{col_index_to_letters, ExportXlsxOutput, ExportXlsxSpec};
use std::collections::BTreeSet;
use std::path::Path;

const INVALID_SHEET_CHARS: &[char] = &[':', '\\', '/', '?', '*', '[', ']'];

fn validate_sheet_name(name: &str, seen: &mut BTreeSet<String>) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("sheet name must not be empty".to_owned());
    }
    if name.chars().count() > 31 {
        return Err(format!("sheet name '{name}' exceeds 31 characters"));
    }
    if name.chars().any(|c| INVALID_SHEET_CHARS.contains(&c)) {
        return Err(format!("sheet name '{name}' contains forbidden characters"));
    }
    if !seen.insert(name.to_ascii_lowercase()) {
        return Err(format!("duplicate sheet name '{name}'"));
    }
    Ok(())
}

fn build_styles_xml() -> XmlDoc {
    let fonts = XmlElement::new("fonts")
        .with_attr("count", "2")
        .with_child(XmlElement::new("font"))
        .with_child(XmlElement::new("font").with_child(XmlElement::new("b")));
    let fills = XmlElement::new("fills")
        .with_attr("count", "2")
        .with_child(
            XmlElement::new("fill")
                .with_child(XmlElement::new("patternFill").with_attr("patternType", "none")),
        )
        .with_child(
            XmlElement::new("fill")
                .with_child(XmlElement::new("patternFill").with_attr("patternType", "gray125")),
        );
    let borders = XmlElement::new("borders")
        .with_attr("count", "1")
        .with_child(XmlElement::new("border"));
    let cell_style_xfs = XmlElement::new("cellStyleXfs")
        .with_attr("count", "1")
        .with_child(
            XmlElement::new("xf")
                .with_attr("numFmtId", "0")
                .with_attr("fontId", "0")
                .with_attr("fillId", "0")
                .with_attr("borderId", "0"),
        );
    let cell_xfs = XmlElement::new("cellXfs")
        .with_attr("count", "2")
        .with_child(
            XmlElement::new("xf")
                .with_attr("numFmtId", "0")
                .with_attr("fontId", "0")
                .with_attr("fillId", "0")
                .with_attr("borderId", "0")
                .with_attr("xfId", "0"),
        )
        .with_child(
            XmlElement::new("xf")
                .with_attr("numFmtId", "0")
                .with_attr("fontId", "1")
                .with_attr("fillId", "0")
                .with_attr("borderId", "0")
                .with_attr("xfId", "0")
                .with_attr("applyFont", "1"),
        );
    let root = XmlElement::new("styleSheet")
        .with_attr(
            "xmlns",
            "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
        )
        .with_child(fonts)
        .with_child(fills)
        .with_child(borders)
        .with_child(cell_style_xfs)
        .with_child(cell_xfs);
    XmlDoc { decl: None, root }
}

pub fn export_xlsx(spec: &ExportXlsxSpec, output: &Path) -> Result<ExportXlsxOutput, String> {
    if spec.sheets.is_empty() {
        return Err("export-xlsx requires at least one sheet".to_owned());
    }
    let out_ext = output
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if out_ext != "xlsx" {
        return Err("output extension must be .xlsx".to_owned());
    }

    let mut seen_names = BTreeSet::new();
    let mut pkg = OpcPackage::empty();

    let mut ct_root = XmlElement::new("Types")
        .with_attr(
            "xmlns",
            "http://schemas.openxmlformats.org/package/2006/content-types",
        )
        .with_child(
            XmlElement::new("Default")
                .with_attr("Extension", "rels")
                .with_attr(
                    "ContentType",
                    "application/vnd.openxmlformats-package.relationships+xml",
                ),
        )
        .with_child(
            XmlElement::new("Default")
                .with_attr("Extension", "xml")
                .with_attr("ContentType", "application/xml"),
        )
        .with_child(
            XmlElement::new("Override")
                .with_attr("PartName", "/xl/workbook.xml")
                .with_attr("ContentType", crate::openxml::CT_XLSX_MAIN),
        )
        .with_child(
            XmlElement::new("Override")
                .with_attr("PartName", "/xl/styles.xml")
                .with_attr(
                    "ContentType",
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
                ),
        );

    let mut wb_sheets = XmlElement::new("sheets");
    let mut wb_rels = XmlElement::new("Relationships")
        .with_attr(
            "xmlns",
            "http://schemas.openxmlformats.org/package/2006/relationships",
        )
        .with_child(
            XmlElement::new("Relationship")
                .with_attr("Id", "rIdStyles")
                .with_attr("Type", crate::openxml::REL_STYLES)
                .with_attr("Target", "styles.xml"),
        );

    let mut total_rows = 0usize;
    for (idx, sheet) in spec.sheets.iter().enumerate() {
        validate_sheet_name(&sheet.name, &mut seen_names)?;
        let sheet_num = idx + 1;
        let rid = format!("rId{sheet_num}");
        let part = format!("xl/worksheets/sheet{sheet_num}.xml");

        ct_root.push_el(
            XmlElement::new("Override")
                .with_attr("PartName", format!("/{part}"))
                .with_attr(
                    "ContentType",
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
                ),
        );
        wb_sheets.push_el(
            XmlElement::new("sheet")
                .with_attr("name", &sheet.name)
                .with_attr("sheetId", sheet_num.to_string())
                .with_attr("r:id", &rid),
        );
        wb_rels.push_el(
            XmlElement::new("Relationship")
                .with_attr("Id", &rid)
                .with_attr("Type", crate::openxml::REL_WORKSHEET)
                .with_attr("Target", format!("worksheets/sheet{sheet_num}.xml")),
        );

        let columns = sheet.columns.as_deref().unwrap_or(&[]);
        let has_headers = columns
            .iter()
            .any(|c| c.header.as_deref().is_some_and(|h| !h.is_empty()));

        let mut ws_root = XmlElement::new("worksheet")
            .with_attr(
                "xmlns",
                "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
            )
            .with_attr(
                "xmlns:r",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
            );

        if sheet.freeze_header && has_headers {
            ws_root.push_el(
                XmlElement::new("sheetViews").with_child(
                    XmlElement::new("sheetView")
                        .with_attr("workbookViewId", "0")
                        .with_child(
                            XmlElement::new("pane")
                                .with_attr("ySplit", "1")
                                .with_attr("topLeftCell", "A2")
                                .with_attr("activePane", "bottomLeft")
                                .with_attr("state", "frozen"),
                        ),
                ),
            );
        }

        let mut cols_el = XmlElement::new("cols");
        for (ci, col) in columns.iter().enumerate() {
            if let Some(w) = col.width {
                if !w.is_finite() || w <= 0.0 || w > 255.0 {
                    return Err(format!("column width {w} must be within (0, 255]"));
                }
                let idx_1 = (ci + 1).to_string();
                cols_el.push_el(
                    XmlElement::new("col")
                        .with_attr("min", &idx_1)
                        .with_attr("max", &idx_1)
                        .with_attr("width", format!("{w}"))
                        .with_attr("customWidth", "1"),
                );
            }
        }
        if !cols_el.children.is_empty() {
            ws_root.push_el(cols_el);
        }

        let mut sheet_data = XmlElement::new("sheetData");
        let mut current_row = 0usize;
        if has_headers {
            current_row += 1;
            total_rows += 1;
            let mut row_el = XmlElement::new("row").with_attr("r", current_row.to_string());
            for (ci, col) in columns.iter().enumerate() {
                let col_ref = format!("{}{current_row}", col_index_to_letters((ci + 1) as u32));
                let mut t = XmlElement::new("t");
                t.set_text_with_space(col.header.as_deref().unwrap_or(""));
                row_el.push_el(
                    XmlElement::new("c")
                        .with_attr("r", col_ref)
                        .with_attr("s", "1")
                        .with_attr("t", "inlineStr")
                        .with_child(XmlElement::new("is").with_child(t)),
                );
            }
            sheet_data.push_el(row_el);
        }

        for data_row in sheet.rows.as_deref().unwrap_or(&[]) {
            current_row += 1;
            total_rows += 1;
            let mut row_el = XmlElement::new("row").with_attr("r", current_row.to_string());
            for (ci, cell) in data_row.iter().enumerate() {
                let col_ref = format!("{}{current_row}", col_index_to_letters((ci + 1) as u32));
                let eff_type = match cell.cell_type.as_deref() {
                    Some(t) => t,
                    None if cell.value.is_none() => "null",
                    None => "string",
                };
                match eff_type {
                    "null" => {}
                    "number" => {
                        let raw = cell.value.as_deref().unwrap_or("").trim();
                        let num: f64 = raw
                            .parse()
                            .map_err(|_| format!("invalid number value '{raw}'"))?;
                        if !num.is_finite() {
                            return Err(format!("non-finite number value '{raw}'"));
                        }
                        row_el.push_el(
                            XmlElement::new("c")
                                .with_attr("r", col_ref)
                                .with_attr("t", "n")
                                .with_child(XmlElement::new("v").with_text(raw)),
                        );
                    }
                    "boolean" => {
                        let b = match cell.value.as_deref().unwrap_or("").trim() {
                            "true" => "1",
                            "false" => "0",
                            other => return Err(format!("invalid boolean value '{other}'")),
                        };
                        row_el.push_el(
                            XmlElement::new("c")
                                .with_attr("r", col_ref)
                                .with_attr("t", "b")
                                .with_child(XmlElement::new("v").with_text(b)),
                        );
                    }
                    "string" => {
                        let mut t = XmlElement::new("t");
                        t.set_text_with_space(cell.value.as_deref().unwrap_or(""));
                        row_el.push_el(
                            XmlElement::new("c")
                                .with_attr("r", col_ref)
                                .with_attr("t", "inlineStr")
                                .with_child(XmlElement::new("is").with_child(t)),
                        );
                    }
                    other => return Err(format!("unsupported export-xlsx cell type '{other}'")),
                }
            }
            sheet_data.push_el(row_el);
        }

        ws_root.push_el(sheet_data);
        pkg.write_xml(
            &part,
            &XmlDoc {
                decl: None,
                root: ws_root,
            },
        )?;
    }

    pkg.write_xml(
        "[Content_Types].xml",
        &XmlDoc {
            decl: None,
            root: ct_root,
        },
    )?;
    pkg.write_xml(
        "_rels/.rels",
        &XmlDoc {
            decl: None,
            root: XmlElement::new("Relationships")
                .with_attr(
                    "xmlns",
                    "http://schemas.openxmlformats.org/package/2006/relationships",
                )
                .with_child(
                    XmlElement::new("Relationship")
                        .with_attr("Id", "rId1")
                        .with_attr("Type", crate::openxml::REL_OFFICE_DOC)
                        .with_attr("Target", "xl/workbook.xml"),
                ),
        },
    )?;
    pkg.write_xml(
        "xl/workbook.xml",
        &XmlDoc {
            decl: None,
            root: XmlElement::new("workbook")
                .with_attr(
                    "xmlns",
                    "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
                )
                .with_attr(
                    "xmlns:r",
                    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
                )
                .with_child(wb_sheets),
        },
    )?;
    pkg.write_xml(
        "xl/_rels/workbook.xml.rels",
        &XmlDoc {
            decl: None,
            root: wb_rels,
        },
    )?;
    pkg.write_xml("xl/styles.xml", &build_styles_xml())?;
    pkg.save(output)?;

    Ok(ExportXlsxOutput {
        sheet_count: spec.sheets.len(),
        row_count: total_rows,
    })
}
