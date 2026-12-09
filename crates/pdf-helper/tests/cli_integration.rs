use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};
use serde_json::Value;

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn create_sample_pdf(path: &Path, page_texts: &[&str], with_metadata: bool) {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! {
            "F1" => font_id,
        },
    });

    let mut kids = Vec::new();
    for (idx, text) in page_texts.iter().enumerate() {
        let content = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 18.into()]),
                Operation::new("Td", vec![72.into(), 720.into()]),
                Operation::new("Tj", vec![Object::string_literal(text.as_bytes().to_vec())]),
                Operation::new("ET", vec![]),
            ],
        };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));

        let mut page_dict = dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
            "Resources" => resources_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        };
        if idx == 0 && with_metadata {
            let annot_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Text",
                "Rect" => vec![72.into(), 700.into(), 92.into(), 720.into()],
                "Contents" => Object::string_literal("Internal review note"),
            });
            page_dict.set("Annots", vec![Object::Reference(annot_id)]);
        }
        let page_id = doc.add_object(page_dict);
        kids.push(Object::Reference(page_id));
    }

    let pages = dictionary! {
        "Type" => "Pages",
        "Kids" => kids,
        "Count" => page_texts.len() as i64,
    };
    doc.objects.insert(pages_id, Object::Dictionary(pages));

    let mut catalog = dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    };
    if with_metadata {
        let xmp = b"<?xpacket begin='' id='W5M0MpCehiHzreSzNTczkc9d'?><x:xmpmeta xmlns:x='adobe:ns:meta/'/>".to_vec();
        let xmp_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "Metadata",
                "Subtype" => "XML",
            },
            xmp,
        ));
        catalog.set("Metadata", xmp_id);
        let info_id = doc.add_object(dictionary! {
            "Author" => Object::string_literal("Confidential Author"),
            "Creator" => Object::string_literal("Internal Tool"),
            "Title" => Object::string_literal("Draft Report"),
        });
        doc.trailer.set("Info", info_id);
    }

    let catalog_id = doc.add_object(catalog);
    doc.trailer.set("Root", catalog_id);
    doc.save(path).unwrap();
}

fn run_cli(args: &[&str]) -> (i32, String, String) {
    let bin = env!("CARGO_BIN_EXE_supacloud-pdf-helper");
    let output = Command::new(bin).args(args).output().unwrap();
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn pdf_helper_end_to_end_pipeline() {
    let dir = temp_dir("supacloud-pdf-helper-test");
    let pdf_a = dir.join("a.pdf");
    let pdf_b = dir.join("b.pdf");
    let merged = dir.join("merged.pdf");
    let split = dir.join("split.pdf");
    let watermarked = dir.join("watermarked.pdf");
    let tiled = dir.join("tiled.pdf");
    let scrubbed = dir.join("scrubbed.pdf");
    let thumb = dir.join("thumb.png");

    create_sample_pdf(&pdf_a, &["Alpha Page One", "Alpha Page Two"], true);
    create_sample_pdf(&pdf_b, &["Beta Page Three"], false);

    // 1. info
    let (code, stdout, stderr) = run_cli(&["info", "--input", pdf_a.to_str().unwrap()]);
    assert_eq!(code, 0, "info failed: {stderr}");
    let info_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(info_json["pageCount"], 2);
    assert_eq!(info_json["hasXmpMetadata"], true);
    assert_eq!(
        info_json["infoKeys"],
        serde_json::json!(["Author", "Creator", "Title"])
    );

    // 2. merge
    let (code, stdout, stderr) = run_cli(&[
        "merge",
        "--input",
        pdf_a.to_str().unwrap(),
        "--input",
        pdf_b.to_str().unwrap(),
        "--output",
        merged.to_str().unwrap(),
    ]);
    assert_eq!(code, 0, "merge failed: {stderr}");
    let merge_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(merge_json["inputCount"], 2);
    assert_eq!(merge_json["pageCount"], 3);

    // 3. split
    let (code, stdout, stderr) = run_cli(&[
        "split",
        "--input",
        merged.to_str().unwrap(),
        "--pages",
        "2-3",
        "--output",
        split.to_str().unwrap(),
    ]);
    assert_eq!(code, 0, "split failed: {stderr}");
    let split_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(split_json["sourcePageCount"], 3);
    assert_eq!(split_json["pageCount"], 2);
    assert_eq!(split_json["pages"], serde_json::json!([2, 3]));

    // 4. extract
    let (code, stdout, stderr) = run_cli(&[
        "extract",
        "--input",
        split.to_str().unwrap(),
        "--max-chars",
        "1000",
    ]);
    assert_eq!(code, 0, "extract failed: {stderr}");
    let extract_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(extract_json["pageCount"], 2);
    assert_eq!(extract_json["truncated"], false);
    let extracted_text = extract_json["text"].as_str().unwrap();
    assert!(
        extracted_text.contains("Alpha Page Two"),
        "expected Alpha Page Two in '{extracted_text}'"
    );
    assert!(
        extracted_text.contains("Beta Page Three"),
        "expected Beta Page Three in '{extracted_text}'"
    );

    // 4b. extract truncation
    let (code, stdout, stderr) = run_cli(&[
        "extract",
        "--input",
        split.to_str().unwrap(),
        "--max-chars",
        "5",
    ]);
    assert_eq!(code, 0, "extract truncated failed: {stderr}");
    let trunc_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(trunc_json["truncated"], true);
    assert!(trunc_json["text"].as_str().unwrap().chars().count() <= 5);

    // 5. watermark (centered ASCII, tiled ASCII, and non-ASCII rejection without --font)
    let (code, stdout, stderr) = run_cli(&[
        "watermark",
        "--input",
        split.to_str().unwrap(),
        "--output",
        watermarked.to_str().unwrap(),
        "--text",
        "CONFIDENTIAL",
        "--opacity",
        "0.2",
        "--angle",
        "-30",
    ]);
    assert_eq!(code, 0, "watermark failed: {stderr}");
    let wm_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(wm_json["pageCount"], 2);
    assert_eq!(wm_json["mode"], "vector-ascii");
    assert_eq!(wm_json["tiled"], false);

    let (code, stdout, stderr) = run_cli(&[
        "watermark",
        "--input",
        split.to_str().unwrap(),
        "--output",
        tiled.to_str().unwrap(),
        "--text",
        "INTERNAL",
        "--tile",
    ]);
    assert_eq!(code, 0, "tiled watermark failed: {stderr}");
    let tiled_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(tiled_json["tiled"], true);

    let (code, _, stderr) = run_cli(&[
        "watermark",
        "--input",
        split.to_str().unwrap(),
        "--output",
        dir.join("bad-cjk.pdf").to_str().unwrap(),
        "--text",
        "内部机密",
    ]);
    assert_eq!(code, 1);
    assert!(stderr.contains("--font"));

    // 6. scrub
    let (code, stdout, stderr) = run_cli(&[
        "scrub",
        "--input",
        pdf_a.to_str().unwrap(),
        "--output",
        scrubbed.to_str().unwrap(),
        "--remove-annotations",
    ]);
    assert_eq!(code, 0, "scrub failed: {stderr}");
    let scrub_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(scrub_json["xmpRemoved"], true);
    assert_eq!(scrub_json["annotationsRemoved"], 1);
    assert_eq!(
        scrub_json["infoKeysRemoved"],
        serde_json::json!(["Author", "Creator", "Title"])
    );

    let (code, stdout, stderr) = run_cli(&["info", "--input", scrubbed.to_str().unwrap()]);
    assert_eq!(code, 0, "info after scrub failed: {stderr}");
    let post_info: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(post_info["hasXmpMetadata"], false);
    assert_eq!(post_info["infoKeys"], serde_json::json!([]));

    // 7. thumbnail
    let (code, stdout, stderr) = run_cli(&[
        "thumbnail",
        "--input",
        watermarked.to_str().unwrap(),
        "--output",
        thumb.to_str().unwrap(),
        "--page",
        "1",
        "--dpi",
        "150",
        "--max-width",
        "400",
    ]);
    assert_eq!(code, 0, "thumbnail failed: {stderr}");
    let thumb_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(thumb_json["engine"], "hayro");
    assert_eq!(thumb_json["page"], 1);
    assert!(thumb_json["width"].as_u64().unwrap() <= 400);
    assert!(thumb_json["width"].as_u64().unwrap() > 0);
    assert!(thumb_json["height"].as_u64().unwrap() > 0);
    let png_bytes = fs::read(&thumb).unwrap();
    assert!(png_bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));

    // Optional font-overlay watermark test if a system TTF font exists.
    let candidate_fonts = [
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ];
    if let Some(font_path) = candidate_fonts.iter().find(|p| Path::new(p).is_file()) {
        let font_wm = dir.join("font-wm.pdf");
        let (code, stdout, stderr) = run_cli(&[
            "watermark",
            "--input",
            split.to_str().unwrap(),
            "--output",
            font_wm.to_str().unwrap(),
            "--text",
            "SupaCloud",
            "--font",
            font_path,
        ]);
        assert_eq!(code, 0, "font watermark failed: {stderr}");
        let fwm_json: Value = serde_json::from_str(&stdout).unwrap();
        assert_eq!(fwm_json["mode"], "font-overlay");
    }

    let _ = fs::remove_dir_all(&dir);
}
