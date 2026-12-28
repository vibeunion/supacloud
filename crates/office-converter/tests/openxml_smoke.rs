use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use supacloud_office_converter::openxml::opc::OpcPackage;
use supacloud_office_converter::openxml::xml_dom::{XmlDoc, XmlElement};

const TINY_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

fn helper_bin() -> PathBuf {
    if let Ok(explicit) = std::env::var("SUPACLOUD_OPENXML_SMOKE_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return p;
        }
    }
    PathBuf::from(env!("CARGO_BIN_EXE_supacloud-openxml-helper"))
}

fn build_synthetic_docx(with_macros_and_comments: bool) -> Vec<u8> {
    let mut pkg = OpcPackage::empty();
    let main_ct = if with_macros_and_comments {
        "application/vnd.ms-word.document.macroEnabled.main+xml"
    } else {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
    };
    let mut ct = XmlElement::new("Types")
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
                .with_attr("PartName", "/word/document.xml")
                .with_attr("ContentType", main_ct),
        );
    let mut doc_rels = XmlElement::new("Relationships").with_attr(
        "xmlns",
        "http://schemas.openxmlformats.org/package/2006/relationships",
    );
    if with_macros_and_comments {
        ct.push_el(
            XmlElement::new("Override")
                .with_attr("PartName", "/word/comments.xml")
                .with_attr(
                    "ContentType",
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
                ),
        );
        doc_rels.push_el(
            XmlElement::new("Relationship")
                .with_attr("Id", "rIdComments")
                .with_attr(
                    "Type",
                    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
                )
                .with_attr("Target", "comments.xml"),
        );
        doc_rels.push_el(
            XmlElement::new("Relationship")
                .with_attr("Id", "rIdVba")
                .with_attr(
                    "Type",
                    "http://schemas.microsoft.com/office/2006/relationships/vbaProject",
                )
                .with_attr("Target", "vbaProject.bin"),
        );
        pkg.parts
            .insert("word/vbaProject.bin".to_owned(), b"FAKE_VBA".to_vec());
        pkg.write_xml(
            "word/comments.xml",
            &XmlDoc::parse(
                br#"<?xml version="1.0" encoding="UTF-8"?><w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="1"><w:p><w:r><w:t>secret note</w:t></w:r></w:p></w:comment></w:comments>"#,
            )
            .unwrap(),
        )
        .unwrap();
    }
    doc_rels.push_el(
        XmlElement::new("Relationship")
            .with_attr("Id", "rIdExt")
            .with_attr(
                "Type",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
            )
            .with_attr("Target", "https://example.com/spec")
            .with_attr("TargetMode", "External"),
    );

    let doc_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>{{com</w:t></w:r>
      <w:r><w:t>pany}}</w:t></w:r>
    </w:p>
    <w:p>
      <w:ins w:id="1"><w:r><w:t>Accepted</w:t></w:r></w:ins>
      <w:del w:id="2"><w:r><w:delText>Deleted</w:delText></w:r></w:del>
    </w:p>
    <w:p><w:r><w:t>{{seal}}</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>{{items}}{{name}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{price}}</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>sig:</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>"#;

    pkg.write_xml(
        "[Content_Types].xml",
        &XmlDoc {
            decl: None,
            root: ct,
        },
    )
    .unwrap();
    pkg.write_xml(
        "_rels/.rels",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml("word/document.xml", &XmlDoc::parse(doc_xml).unwrap())
        .unwrap();
    pkg.write_xml(
        "word/_rels/document.xml.rels",
        &XmlDoc {
            decl: None,
            root: doc_rels,
        },
    )
    .unwrap();
    pkg.write_xml(
        "docProps/core.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Alice</dc:creator><dc:title>Contract</dc:title></cp:coreProperties>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.to_bytes().unwrap()
}

fn build_synthetic_xlsx() -> Vec<u8> {
    let mut pkg = OpcPackage::empty();
    pkg.write_xml(
        "[Content_Types].xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "_rels/.rels",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "xl/workbook.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">Report!$A$1:$C$3</definedName></definedNames></workbook>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "xl/_rels/workbook.xml.rels",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "xl/sharedStrings.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2"><si><t>{{items}}{{label}}</t></si><si><t>Total</t></si></sst>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "xl/worksheets/sheet1.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Price</t></is></c></row><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="n"><v>0</v></c><c r="C2"><f>B2*2</f><v>0</v></c></row><row r="3" hidden="1"><c r="A3" t="s"><v>1</v></c><c r="B3"><f>SUM(B2:B2)</f><v>0</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A3:C3"/></mergeCells></worksheet>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "xl/worksheets/sheet2.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>secret</t></is></c></row></sheetData></worksheet>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.to_bytes().unwrap()
}

fn build_synthetic_pptx() -> Vec<u8> {
    let mut pkg = OpcPackage::empty();
    pkg.write_xml(
        "[Content_Types].xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "_rels/.rels",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "ppt/presentation.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "ppt/_rels/presentation.xml.rels",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.write_xml(
        "ppt/slides/slide1.xml",
        &XmlDoc::parse(
            br#"<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello {{company}}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
        )
        .unwrap(),
    )
    .unwrap();
    pkg.to_bytes().unwrap()
}

#[test]
fn openxml_helper_end_to_end_smoke() {
    let bin = helper_bin();
    let dir = tempfile::tempdir().unwrap();

    // --help contract
    let help = Command::new(&bin).arg("--help").output().unwrap();
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("supacloud-openxml-helper"));

    // Invalid args -> exit 2 on stderr
    let bad = Command::new(&bin).args(["unknown"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(2));
    assert!(bad.stdout.is_empty());

    // 1. DOCX fill (split-run + table + docxCells + inline images), validate, extract
    let docx_in = dir.path().join("in.docx");
    let docx_out = dir.path().join("out.docx");
    let docx_spec = dir.path().join("docx-spec.json");
    fs::write(&docx_in, build_synthetic_docx(false)).unwrap();
    fs::write(
        &docx_spec,
        serde_json::json!({
            "textReplacements": { "{{company}}": "SupaCloud" },
            "tables": [{
                "anchor": "{{items}}",
                "rows": [
                    { "{{name}}": "Storage", "{{price}}": "100" },
                    { "{{name}}": "Edge", "{{price}}": "200" }
                ]
            }],
            "docxCells": [{ "tableIndex": 0, "rowIndex": 2, "cellIndex": 0, "value": "line1\nline2", "mode": "append" }],
            "images": [
                { "target": "docx-anchor", "anchor": "{{seal}}", "dataBase64": TINY_PNG_BASE64, "mimeType": "image/png", "widthPx": 32, "heightPx": 32, "altText": "seal" },
                { "target": "docx-cell", "tableIndex": 0, "rowIndex": 2, "cellIndex": 1, "dataBase64": TINY_PNG_BASE64, "mimeType": "image/png", "widthPx": 16, "heightPx": 16, "altText": "sig" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let fill = Command::new(&bin)
        .args([
            "fill",
            "--input",
            docx_in.to_str().unwrap(),
            "--spec",
            docx_spec.to_str().unwrap(),
            "--output",
            docx_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        fill.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&fill.stderr)
    );
    let val = Command::new(&bin)
        .args(["validate", "--input", docx_out.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        val.status.success(),
        "stdout: {}",
        String::from_utf8_lossy(&val.stdout)
    );
    let ext = Command::new(&bin)
        .args(["extract", "--input", docx_out.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(ext.status.success());
    let ext_json: serde_json::Value = serde_json::from_slice(&ext.stdout).unwrap();
    assert!(ext_json["text"].as_str().unwrap().contains("SupaCloud"));
    assert_eq!(ext_json["tables"][0]["rows"].as_array().unwrap().len(), 3);
    assert!(ext_json["tables"][0]["rows"][2][0]
        .as_str()
        .unwrap()
        .contains("sig:line1\nline2"));

    // 2. DOCM sanitize (macros + comments + revisions + metadata)
    let docm_in = dir.path().join("dirty.docm");
    let clean_out = dir.path().join("clean.docx");
    fs::write(&docm_in, build_synthetic_docx(true)).unwrap();
    let san = Command::new(&bin)
        .args([
            "sanitize",
            "--input",
            docm_in.to_str().unwrap(),
            "--output",
            clean_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        san.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&san.stderr)
    );
    let san_json: serde_json::Value = serde_json::from_slice(&san.stdout).unwrap();
    assert_eq!(san_json["macrosFound"], true);
    assert_eq!(san_json["macrosRemoved"], true);
    assert_eq!(san_json["commentsRemoved"], 1);
    assert_eq!(san_json["metadataScrubbed"], true);
    assert!(san_json["revisionsAccepted"].as_u64().unwrap() >= 2);
    let clean_ext = Command::new(&bin)
        .args(["extract", "--input", clean_out.to_str().unwrap()])
        .output()
        .unwrap();
    let ce: serde_json::Value = serde_json::from_slice(&clean_ext.stdout).unwrap();
    assert_eq!(ce["metadata"]["hasMacros"], false);
    assert_eq!(ce["metadata"]["creator"], "");

    // 3. XLSX fill (table expansion + formula/merge/Print_Area shift + typed cell + drawing), sanitize, validate
    let xlsx_in = dir.path().join("in.xlsx");
    let xlsx_out = dir.path().join("out.xlsx");
    let xlsx_spec = dir.path().join("xlsx-spec.json");
    let xlsx_san = dir.path().join("san.xlsx");
    let san_spec = dir.path().join("san-spec.json");
    fs::write(&xlsx_in, build_synthetic_xlsx()).unwrap();
    fs::write(
        &xlsx_spec,
        serde_json::json!({
            "tables": [{
                "anchor": "{{items}}",
                "rows": [
                    { "{{label}}": "RowA" },
                    { "{{label}}": "RowB" }
                ]
            }],
            "cells": [
                { "sheet": "Report", "cell": "D1", "value": "42.5", "type": "number" },
                { "sheet": "Report", "cell": "D2", "value": "true", "type": "boolean" }
            ],
            "images": [
                { "target": "xlsx-cell", "sheet": "Report", "cell": "E1", "toCell": "F3", "dataBase64": TINY_PNG_BASE64, "mimeType": "image/png", "widthPx": 96, "heightPx": 24, "altText": "sig" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let xf = Command::new(&bin)
        .args([
            "fill",
            "--input",
            xlsx_in.to_str().unwrap(),
            "--spec",
            xlsx_spec.to_str().unwrap(),
            "--output",
            xlsx_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        xf.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&xf.stderr)
    );
    let xval = Command::new(&bin)
        .args(["validate", "--input", xlsx_out.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        xval.status.success(),
        "stdout: {}",
        String::from_utf8_lossy(&xval.stdout)
    );
    let out_pkg = OpcPackage::open(&xlsx_out).unwrap();
    let ws1 = out_pkg
        .read_xml("xl/worksheets/sheet1.xml")
        .unwrap()
        .unwrap();
    let ws1_text = String::from_utf8(ws1.to_bytes().unwrap()).unwrap();
    assert!(ws1_text.contains("B3*2"));
    assert!(ws1_text.contains("A4:C4"));
    let wb = out_pkg.read_xml("xl/workbook.xml").unwrap().unwrap();
    assert!(String::from_utf8(wb.to_bytes().unwrap())
        .unwrap()
        .contains("Report!$A$1:$C$4"));

    fs::write(
        &san_spec,
        r#"{"removeHiddenSheets":true,"removeHiddenRowsAndColumns":true}"#,
    )
    .unwrap();
    let xs = Command::new(&bin)
        .args([
            "sanitize",
            "--input",
            xlsx_out.to_str().unwrap(),
            "--output",
            xlsx_san.to_str().unwrap(),
            "--spec",
            san_spec.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        xs.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&xs.stderr)
    );
    let xsj: serde_json::Value = serde_json::from_slice(&xs.stdout).unwrap();
    assert_eq!(xsj["hiddenSheetsRemoved"], serde_json::json!(["Hidden"]));
    assert_eq!(xsj["hiddenRowsRemoved"], 1);

    // 4. PPTX fill + validate
    let pptx_in = dir.path().join("in.pptx");
    let pptx_out = dir.path().join("out.pptx");
    let pptx_spec = dir.path().join("pptx-spec.json");
    fs::write(&pptx_in, build_synthetic_pptx()).unwrap();
    fs::write(
        &pptx_spec,
        r#"{"textReplacements":{"{{company}}":"SupaCloud"}}"#,
    )
    .unwrap();
    let pf = Command::new(&bin)
        .args([
            "fill",
            "--input",
            pptx_in.to_str().unwrap(),
            "--spec",
            pptx_spec.to_str().unwrap(),
            "--output",
            pptx_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        pf.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&pf.stderr)
    );
    let pval = Command::new(&bin)
        .args(["validate", "--input", pptx_out.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        pval.status.success(),
        "stdout: {}",
        String::from_utf8_lossy(&pval.stdout)
    );

    // 5. Corrupt ZIP validation contract
    let corrupt = dir.path().join("corrupt.docx");
    fs::write(&corrupt, b"NOT_A_ZIP").unwrap();
    let cv = Command::new(&bin)
        .args(["validate", "--input", corrupt.to_str().unwrap()])
        .output()
        .unwrap();
    assert_eq!(cv.status.code(), Some(1));
    let cvj: serde_json::Value = serde_json::from_slice(&cv.stdout).unwrap();
    assert_eq!(cvj["valid"], false);
    assert_eq!(cvj["errors"][0]["id"], "OPENXML_READ_ERROR");

    // 6. export-xlsx + validate + extract round-trip
    let exp_spec = dir.path().join("export.json");
    let exp_out = dir.path().join("exported.xlsx");
    fs::write(
        &exp_spec,
        serde_json::json!({
            "sheets": [{
                "name": "Ledger",
                "freezeHeader": true,
                "columns": [
                    { "header": "Account", "width": 24.0 },
                    { "header": "Amount", "width": 16.0 }
                ],
                "rows": [[
                    { "value": "Revenue", "type": "string" },
                    { "value": "12345.67", "type": "number" }
                ]]
            }]
        })
        .to_string(),
    )
    .unwrap();
    let exp = Command::new(&bin)
        .args([
            "export-xlsx",
            "--spec",
            exp_spec.to_str().unwrap(),
            "--output",
            exp_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        exp.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&exp.stderr)
    );
    let exp_json: serde_json::Value = serde_json::from_slice(&exp.stdout).unwrap();
    assert_eq!(exp_json["sheetCount"], 1);
    assert_eq!(exp_json["rowCount"], 2);
    let eval = Command::new(&bin)
        .args(["validate", "--input", exp_out.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        eval.status.success(),
        "stdout: {}",
        String::from_utf8_lossy(&eval.stdout)
    );
    let _ = BASE64.decode(TINY_PNG_BASE64).unwrap();
}
