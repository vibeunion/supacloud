use lopdf::{dictionary, Document, Object, Stream};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_pdf_helper::ops::{run_info, run_merge, run_split};
use supacloud_pdf_helper::render::run_thumbnail;

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "supacloud-pdf-test-{label}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write_minimal_pdf(path: &std::path::Path) {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let content_id = doc.add_object(Stream::new(dictionary! {}, b"BT /F1 12 Tf ET".to_vec()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 200.into(), 200.into()],
        "Contents" => content_id,
    });
    let pages = dictionary! {
        "Type" => "Pages",
        "Kids" => vec![page_id.into()],
        "Count" => 1,
    };
    doc.objects.insert(pages_id, Object::Dictionary(pages));
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    doc.save(path).unwrap();
}

#[test]
fn pdf_ops_validate_bounds_and_roundtrip_minimal_pdf() {
    let dir = temp_dir("ops");
    let src = dir.join("sample.pdf");
    let merged = dir.join("merged.pdf");
    let split = dir.join("split.pdf");
    let thumb = dir.join("thumb.png");

    write_minimal_pdf(&src);

    let info = run_info(&src).expect("run_info should parse minimal PDF");
    assert_eq!(info.page_count, 1);

    let merge_out = run_merge(&[src.clone(), src.clone()], &merged).expect("merge should work");
    assert_eq!(merge_out.page_count, 2);

    let split_out = run_split(&merged, "1", &split).expect("split page 1 should work");
    assert_eq!(split_out.page_count, 1);
    assert!(run_split(&merged, "99", &split).is_err());

    assert!(run_thumbnail(&src, &thumb, 0, 72, 256).is_err());
    assert!(run_thumbnail(&src, &thumb, 1, 10, 256).is_err());
    assert!(run_thumbnail(&src, &thumb, 1, 72, 8).is_err());
    assert!(run_thumbnail(&dir.join("missing.pdf"), &thumb, 1, 72, 256).is_err());

    let _ = std::fs::remove_dir_all(&dir);
}
