use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use lopdf::{Dictionary, Document, Object, ObjectId};
use pdf_oxide::PdfDocument;
use serde::Serialize;

use crate::pages::{materialize_page_attributes, parse_page_ranges};

const DEFAULT_MAX_EXTRACT_CHARS: usize = 2_000_000;
const HARD_MAX_EXTRACT_CHARS: usize = 20_000_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InfoOutput {
    pub page_count: u32,
    pub version: String,
    pub encrypted: bool,
    pub has_xmp_metadata: bool,
    pub info_keys: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutput {
    pub input_count: usize,
    pub page_count: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitOutput {
    pub source_page_count: u32,
    pub page_count: u32,
    pub pages: Vec<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubOutput {
    pub page_count: u32,
    pub info_keys_removed: Vec<String>,
    pub xmp_removed: bool,
    pub annotations_removed: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedPage {
    pub page: usize,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractOutput {
    pub page_count: usize,
    pub truncated: bool,
    pub pages: Vec<ExtractedPage>,
    pub text: String,
}

pub fn load_pdf(path: &Path) -> Result<Document, String> {
    if !path.is_file() {
        return Err(format!("input file does not exist: {}", path.display()));
    }
    Document::load(path).map_err(|e| format!("failed to open PDF '{}': {e}", path.display()))
}

pub fn save_pdf(doc: &mut Document, path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create output directory: {e}"))?;
        }
    }
    doc.save(path)
        .map(|_| ())
        .map_err(|e| format!("failed to save PDF '{}': {e}", path.display()))
}

pub fn run_info(input: &Path) -> Result<InfoOutput, String> {
    let doc = load_pdf(input)?;
    let page_count = doc.get_pages().len() as u32;
    let encrypted = doc.is_encrypted();
    let has_xmp_metadata = doc
        .catalog()
        .map(|cat| cat.has(b"Metadata"))
        .unwrap_or(false);
    let mut info_keys = Vec::new();
    if let Ok(info_ref) = doc.trailer.get(b"Info") {
        if let Ok((_, Object::Dictionary(dict))) = doc.dereference(info_ref) {
            for (k, _) in dict.iter() {
                info_keys.push(String::from_utf8_lossy(k).into_owned());
            }
            info_keys.sort();
        }
    }

    Ok(InfoOutput {
        page_count,
        version: doc.version,
        encrypted,
        has_xmp_metadata,
        info_keys,
    })
}

pub fn run_merge(inputs: &[PathBuf], output: &Path) -> Result<MergeOutput, String> {
    if inputs.len() < 2 {
        return Err("merge requires at least 2 --input files".to_string());
    }

    let mut max_id = 1u32;
    let mut ordered_pages: Vec<(ObjectId, Dictionary)> = Vec::new();
    let mut document = Document::with_version("1.5");
    let mut catalog_template: Option<(ObjectId, Dictionary)> = None;
    let mut pages_root_id: Option<ObjectId> = None;

    for path in inputs {
        let mut doc = load_pdf(path)?;
        if doc.is_encrypted() {
            return Err(format!(
                "encrypted PDF is not supported: {}",
                path.display()
            ));
        }
        let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
        if page_ids.is_empty() {
            return Err(format!("PDF has no pages: {}", path.display()));
        }
        for page_id in page_ids {
            let materialized = materialize_page_attributes(&doc, page_id)
                .map_err(|e| format!("failed to read page attributes: {e}"))?;
            doc.objects
                .insert(page_id, Object::Dictionary(materialized));
        }

        doc.renumber_objects_with(max_id);
        max_id = doc.max_id.saturating_add(1);

        let renumbered_pages = doc.get_pages();
        for page_id in renumbered_pages.into_values() {
            let page_dict = doc
                .get_dictionary(page_id)
                .map_err(|e| format!("missing page object after renumber: {e}"))?
                .clone();
            ordered_pages.push((page_id, page_dict));
        }

        for (object_id, object) in doc.objects {
            match object.type_name().unwrap_or(b"") {
                b"Catalog" => {
                    if catalog_template.is_none() {
                        if let Ok(dict) = object.as_dict() {
                            catalog_template = Some((object_id, dict.clone()));
                        }
                    }
                }
                b"Pages" => {
                    if pages_root_id.is_none() {
                        pages_root_id = Some(object_id);
                    }
                }
                b"Page" | b"Outlines" | b"Outline" => {}
                _ => {
                    document.objects.insert(object_id, object);
                }
            }
        }
    }

    let pages_id = pages_root_id.unwrap_or_else(|| document.new_object_id());
    let (catalog_id, mut catalog_dict) =
        catalog_template.ok_or_else(|| "no PDF Catalog found in inputs".to_string())?;

    let mut kids = Vec::with_capacity(ordered_pages.len());
    for (page_id, mut page_dict) in ordered_pages {
        page_dict.set("Parent", pages_id);
        document
            .objects
            .insert(page_id, Object::Dictionary(page_dict));
        kids.push(Object::Reference(page_id));
    }

    let total_pages = kids.len() as u32;
    let mut pages_dict = Dictionary::new();
    pages_dict.set("Type", "Pages");
    pages_dict.set("Count", total_pages);
    pages_dict.set("Kids", kids);
    document
        .objects
        .insert(pages_id, Object::Dictionary(pages_dict));

    catalog_dict.set("Type", "Catalog");
    catalog_dict.set("Pages", pages_id);
    catalog_dict.remove(b"Outlines");
    document
        .objects
        .insert(catalog_id, Object::Dictionary(catalog_dict));
    document.trailer.set("Root", catalog_id);
    document.renumber_objects();

    save_pdf(&mut document, output)?;

    Ok(MergeOutput {
        input_count: inputs.len(),
        page_count: total_pages,
    })
}

pub fn run_split(input: &Path, pages_spec: &str, output: &Path) -> Result<SplitOutput, String> {
    let mut doc = load_pdf(input)?;
    if doc.is_encrypted() {
        return Err("encrypted PDF is not supported".to_string());
    }

    let page_map: BTreeMap<u32, ObjectId> = doc.get_pages();
    let source_page_count = page_map.len() as u32;
    let selected_numbers = parse_page_ranges(pages_spec, source_page_count)?;

    let mut selected_ids = Vec::with_capacity(selected_numbers.len());
    for page_num in &selected_numbers {
        let page_id = *page_map
            .get(page_num)
            .ok_or_else(|| format!("page {page_num} missing in page tree"))?;
        let materialized = materialize_page_attributes(&doc, page_id)
            .map_err(|e| format!("failed to materialize page {page_num}: {e}"))?;
        doc.objects
            .insert(page_id, Object::Dictionary(materialized));
        selected_ids.push(page_id);
    }

    // Create a clean Pages root so duplicated pages in `selected_numbers` or nested trees work safely.
    let new_pages_id = doc.new_object_id();
    let mut kids = Vec::with_capacity(selected_ids.len());
    for page_id in selected_ids {
        // Clone each selected page to its own object so repeated page numbers (e.g. "2,1,2") stay valid.
        let mut page_dict = doc
            .get_dictionary(page_id)
            .map_err(|e| format!("missing page object: {e}"))?
            .clone();
        page_dict.set("Parent", new_pages_id);
        let cloned_page_id = doc.add_object(Object::Dictionary(page_dict));
        kids.push(Object::Reference(cloned_page_id));
    }

    let new_page_count = kids.len() as u32;
    let mut new_pages_dict = Dictionary::new();
    new_pages_dict.set("Type", "Pages");
    new_pages_dict.set("Count", new_page_count);
    new_pages_dict.set("Kids", kids);
    doc.objects
        .insert(new_pages_id, Object::Dictionary(new_pages_dict));

    let catalog_dict = doc
        .catalog_mut()
        .map_err(|e| format!("missing PDF catalog: {e}"))?;
    catalog_dict.set("Pages", new_pages_id);
    catalog_dict.remove(b"Outlines");

    doc.prune_objects();
    doc.renumber_objects();
    save_pdf(&mut doc, output)?;

    Ok(SplitOutput {
        source_page_count,
        page_count: new_page_count,
        pages: selected_numbers,
    })
}

pub fn run_scrub(
    input: &Path,
    output: &Path,
    remove_annotations: bool,
) -> Result<ScrubOutput, String> {
    let mut doc = load_pdf(input)?;
    if doc.is_encrypted() {
        return Err("encrypted PDF is not supported".to_string());
    }

    let mut info_keys_removed = Vec::new();
    let info_ref_id = doc
        .trailer
        .get(b"Info")
        .ok()
        .and_then(|obj| obj.as_reference().ok());

    if let Ok(info_obj) = doc.trailer.get(b"Info") {
        if let Ok((_, Object::Dictionary(dict))) = doc.dereference(info_obj) {
            for (k, _) in dict.iter() {
                info_keys_removed.push(String::from_utf8_lossy(k).into_owned());
            }
            info_keys_removed.sort();
        }
    }
    doc.trailer.remove(b"Info");
    if let Some(id) = info_ref_id {
        doc.objects.remove(&id);
    }

    let mut xmp_removed = false;
    let metadata_ref_id = doc
        .catalog()
        .ok()
        .and_then(|cat| cat.get(b"Metadata").ok())
        .and_then(|obj| obj.as_reference().ok());
    if let Ok(catalog) = doc.catalog_mut() {
        if catalog.remove(b"Metadata").is_some() {
            xmp_removed = true;
        }
    }
    if let Some(id) = metadata_ref_id {
        doc.objects.remove(&id);
    }

    let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    let page_count = page_ids.len() as u32;
    let mut annotations_removed = 0usize;

    if remove_annotations {
        for page_id in page_ids {
            let annot_count = doc
                .get_dictionary(page_id)
                .ok()
                .and_then(|dict| dict.get(b"Annots").ok())
                .and_then(|obj| doc.dereference(obj).ok())
                .and_then(|(_, resolved)| resolved.as_array().ok().map(|arr| arr.len()))
                .unwrap_or(0);
            if let Ok(page_dict) = doc.get_dictionary_mut(page_id) {
                if page_dict.remove(b"Annots").is_some() {
                    annotations_removed += annot_count.max(1);
                }
            }
        }
    }

    doc.prune_objects();
    save_pdf(&mut doc, output)?;

    Ok(ScrubOutput {
        page_count,
        info_keys_removed,
        xmp_removed,
        annotations_removed,
    })
}

pub fn run_extract(
    input: &Path,
    pages_spec: Option<&str>,
    max_chars: Option<usize>,
) -> Result<ExtractOutput, String> {
    if !input.is_file() {
        return Err(format!("input file does not exist: {}", input.display()));
    }
    let char_limit = max_chars.unwrap_or(DEFAULT_MAX_EXTRACT_CHARS);
    if char_limit == 0 || char_limit > HARD_MAX_EXTRACT_CHARS {
        return Err(format!(
            "max-chars must be between 1 and {HARD_MAX_EXTRACT_CHARS}"
        ));
    }

    let doc =
        PdfDocument::open(input).map_err(|e| format!("failed to open PDF for extraction: {e}"))?;
    let total_pages = doc
        .page_count()
        .map_err(|e| format!("failed to read PDF page count: {e}"))?;

    let target_pages: Vec<usize> = match pages_spec {
        Some(spec) => {
            let total_u32 =
                u32::try_from(total_pages).map_err(|_| "PDF page count exceeds u32".to_string())?;
            parse_page_ranges(spec, total_u32)?
                .into_iter()
                .map(|p| p as usize)
                .collect()
        }
        None => (1..=total_pages).collect(),
    };

    let mut extracted_pages = Vec::with_capacity(target_pages.len());
    let mut combined = String::new();
    let mut remaining = char_limit;
    let mut truncated = false;

    for page_num in target_pages {
        let raw_text = doc
            .extract_text(page_num - 1)
            .map_err(|e| format!("failed to extract text from page {page_num}: {e}"))?;
        let trimmed = raw_text.trim_end().to_string();

        if remaining == 0 {
            if !trimmed.is_empty() {
                truncated = true;
            }
            extracted_pages.push(ExtractedPage {
                page: page_num,
                text: String::new(),
            });
            continue;
        }

        let mut taken = String::new();
        let mut count = 0usize;
        let mut page_truncated = false;
        for ch in trimmed.chars() {
            if count >= remaining {
                page_truncated = true;
                break;
            }
            taken.push(ch);
            count += 1;
        }
        if page_truncated {
            truncated = true;
        }
        remaining = remaining.saturating_sub(count);

        if !combined.is_empty() && !taken.is_empty() {
            if remaining > 0 {
                combined.push('\n');
                remaining = remaining.saturating_sub(1);
            } else {
                truncated = true;
            }
        }
        combined.push_str(&taken);

        extracted_pages.push(ExtractedPage {
            page: page_num,
            text: taken,
        });
    }

    Ok(ExtractOutput {
        page_count: total_pages,
        truncated,
        pages: extracted_pages,
        text: combined,
    })
}
