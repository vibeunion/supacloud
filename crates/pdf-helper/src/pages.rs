use std::collections::HashSet;

use lopdf::{Dictionary, Document, Error, Object, ObjectId};

pub fn parse_page_ranges(spec: &str, total_pages: u32) -> Result<Vec<u32>, String> {
    if total_pages == 0 {
        return Err("PDF has 0 pages".to_string());
    }
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("page range must not be empty".to_string());
    }

    let mut pages = Vec::new();
    for segment in trimmed.split(',') {
        let part = segment.trim();
        if part.is_empty() {
            return Err(format!("invalid empty page range segment in '{spec}'"));
        }
        if let Some((start_raw, end_raw)) = part.split_once('-') {
            let start = start_raw
                .trim()
                .parse::<u32>()
                .map_err(|_| format!("invalid page number '{start_raw}'"))?;
            let end = end_raw
                .trim()
                .parse::<u32>()
                .map_err(|_| format!("invalid page number '{end_raw}'"))?;
            if start == 0 || end == 0 || start > end || end > total_pages {
                return Err(format!(
                    "page range '{part}' is out of bounds (1..={total_pages})"
                ));
            }
            if pages.len() + (end - start + 1) as usize > 10_000 {
                return Err("selected page count exceeds 10000 limit".to_string());
            }
            pages.extend(start..=end);
        } else {
            let page = part
                .parse::<u32>()
                .map_err(|_| format!("invalid page number '{part}'"))?;
            if page == 0 || page > total_pages {
                return Err(format!("page {page} is out of bounds (1..={total_pages})"));
            }
            if pages.len() >= 10_000 {
                return Err("selected page count exceeds 10000 limit".to_string());
            }
            pages.push(page);
        }
    }
    if pages.is_empty() {
        return Err("page range selected no pages".to_string());
    }
    Ok(pages)
}

pub fn inherited_page_attribute(
    doc: &Document,
    page_id: ObjectId,
    key: &[u8],
) -> lopdf::Result<Option<Object>> {
    let mut current = page_id;
    let mut visited = HashSet::new();
    loop {
        if !visited.insert(current) {
            return Err(Error::ReferenceCycle(current));
        }
        let node = doc.get_dictionary(current)?;
        if let Ok(value) = node.get(key) {
            match doc.dereference(value) {
                Ok((_, Object::Null)) | Err(Error::ObjectNotFound(_)) => {}
                Ok(_) => return Ok(Some(value.clone())),
                Err(error) => return Err(error),
            }
        }
        match node.get(b"Parent") {
            Err(_) | Ok(Object::Null) => return Ok(None),
            Ok(parent) => current = parent.as_reference()?,
        }
    }
}

pub fn materialize_page_attributes(doc: &Document, page_id: ObjectId) -> lopdf::Result<Dictionary> {
    let mut page = doc.get_dictionary(page_id)?.clone();
    let media_box = inherited_page_attribute(doc, page_id, b"MediaBox")?
        .ok_or_else(|| Error::DictKey("MediaBox".to_string()))?;
    let crop_box =
        inherited_page_attribute(doc, page_id, b"CropBox")?.unwrap_or_else(|| media_box.clone());
    let resources = inherited_page_attribute(doc, page_id, b"Resources")?
        .unwrap_or_else(|| Object::Dictionary(Dictionary::new()));
    let rotation = inherited_page_attribute(doc, page_id, b"Rotate")?.unwrap_or(Object::Integer(0));
    page.set("MediaBox", media_box);
    page.set("CropBox", crop_box);
    page.set("Resources", resources);
    page.set("Rotate", rotation);
    Ok(page)
}

pub fn page_media_box(doc: &Document, page_id: ObjectId) -> Result<[f32; 4], String> {
    let attr = inherited_page_attribute(doc, page_id, b"MediaBox")
        .map_err(|e| format!("failed to read MediaBox: {e}"))?
        .ok_or_else(|| "page is missing MediaBox".to_string())?;
    let (_, resolved) = doc
        .dereference(&attr)
        .map_err(|e| format!("failed to dereference MediaBox: {e}"))?;
    let arr = resolved
        .as_array()
        .map_err(|_| "MediaBox is not an array".to_string())?;
    if arr.len() != 4 {
        return Err("MediaBox must have 4 elements".to_string());
    }
    let mut rect = [0.0f32; 4];
    for (idx, item) in arr.iter().enumerate() {
        rect[idx] = object_as_f32(item)?;
    }
    Ok(rect)
}

fn object_as_f32(obj: &Object) -> Result<f32, String> {
    match obj {
        Object::Integer(v) => Ok(*v as f32),
        Object::Real(v) => Ok(*v as f32),
        _ => Err("MediaBox coordinate is not numeric".to_string()),
    }
}
