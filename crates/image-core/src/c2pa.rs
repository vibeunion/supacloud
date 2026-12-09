use crc32fast::Hasher;
use serde::Serialize;

pub const C2PA_JUMBF_UUID: [u8; 16] = [
    0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c, 0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81,
];

#[derive(Debug, thiserror::Error)]
pub enum C2paError {
    #[error("invalid target container for C2PA embedding: {0}")]
    InvalidContainer(String),
    #[error("C2PA embedding is not supported for format: {0}")]
    UnsupportedFormat(String),
    #[error("C2PA payload is empty")]
    EmptyPayload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct C2paSummary {
    pub present: bool,
    pub container: String,
    pub byte_length: usize,
    pub has_signature: bool,
    pub label: Option<String>,
}

pub fn extract_c2pa_payload(input: &[u8]) -> Option<(String, Vec<u8>)> {
    if input.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return extract_png_cabx(input).map(|data| ("png".to_string(), data));
    }
    if input.len() >= 4 && input[0] == 0xFF && input[1] == 0xD8 {
        return extract_jpeg_app11(input).map(|data| ("jpeg".to_string(), data));
    }
    if input.len() >= 12 && &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP" {
        return extract_webp_c2pa(input).map(|data| ("webp".to_string(), data));
    }
    if input.len() >= 12 && &input[4..8] == b"ftyp" {
        return extract_isobmff_c2pa(input).map(|data| ("isobmff".to_string(), data));
    }
    None
}

pub fn inspect_c2pa(input: &[u8]) -> Option<C2paSummary> {
    let (container, payload) = extract_c2pa_payload(input)?;
    let has_c2pa_markers = contains_subslice(&payload, &C2PA_JUMBF_UUID)
        || contains_subslice(&payload, b"c2pa")
        || contains_subslice(&payload, b"jumb");
    if !has_c2pa_markers {
        return None;
    }
    let has_signature = contains_subslice(&payload, b"c2cs");
    let label = extract_jumbf_label(&payload);
    Some(C2paSummary {
        present: true,
        container,
        byte_length: payload.len(),
        has_signature,
        label,
    })
}

pub fn embed_c2pa_payload(
    output: &[u8],
    format: &str,
    payload: &[u8],
) -> Result<Vec<u8>, C2paError> {
    if payload.is_empty() {
        return Err(C2paError::EmptyPayload);
    }
    match format.trim().to_ascii_lowercase().as_str() {
        "png" => embed_png_cabx(output, payload),
        "jpeg" | "jpg" => embed_jpeg_app11(output, payload),
        "webp" => embed_webp_c2pa(output, payload),
        other => Err(C2paError::UnsupportedFormat(other.to_string())),
    }
}

fn extract_png_cabx(input: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 8usize;
    while pos + 12 <= input.len() {
        let len = u32::from_be_bytes([input[pos], input[pos + 1], input[pos + 2], input[pos + 3]])
            as usize;
        let chunk_type = &input[pos + 4..pos + 8];
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            break;
        };
        if data_end + 4 > input.len() {
            break;
        }
        if chunk_type == b"caBX" {
            return (!input[data_start..data_end].is_empty())
                .then(|| input[data_start..data_end].to_vec());
        }
        if chunk_type == b"IEND" {
            break;
        }
        pos = data_end + 4;
    }
    None
}

fn embed_png_cabx(output: &[u8], payload: &[u8]) -> Result<Vec<u8>, C2paError> {
    if !output.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Err(C2paError::InvalidContainer("not a PNG stream".to_string()));
    }
    let mut pos = 8usize;
    let mut iend_pos = None;
    while pos + 12 <= output.len() {
        let len = u32::from_be_bytes([
            output[pos],
            output[pos + 1],
            output[pos + 2],
            output[pos + 3],
        ]) as usize;
        let chunk_type = &output[pos + 4..pos + 8];
        let Some(data_end) = (pos + 8).checked_add(len) else {
            break;
        };
        if data_end + 4 > output.len() {
            break;
        }
        if chunk_type == b"IEND" {
            iend_pos = Some(pos);
            break;
        }
        pos = data_end + 4;
    }
    let insert_at = iend_pos
        .ok_or_else(|| C2paError::InvalidContainer("PNG missing IEND chunk".to_string()))?;

    let mut hasher = Hasher::new();
    hasher.update(b"caBX");
    hasher.update(payload);
    let crc = hasher.finalize();

    let mut merged = Vec::with_capacity(output.len() + payload.len() + 12);
    merged.extend_from_slice(&output[..insert_at]);
    merged.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    merged.extend_from_slice(b"caBX");
    merged.extend_from_slice(payload);
    merged.extend_from_slice(&crc.to_be_bytes());
    merged.extend_from_slice(&output[insert_at..]);
    Ok(merged)
}

fn extract_jpeg_app11(input: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 2usize;
    let mut segments: Vec<(u16, u32, Vec<u8>)> = Vec::new();
    while pos + 1 < input.len() {
        while pos < input.len() && input[pos] != 0xFF {
            pos += 1;
        }
        while pos < input.len() && input[pos] == 0xFF {
            pos += 1;
        }
        if pos >= input.len() {
            break;
        }
        let marker = input[pos];
        pos += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if (0xD0..=0xD8).contains(&marker) || marker == 0x00 || marker == 0x01 {
            continue;
        }
        if pos + 2 > input.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([input[pos], input[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > input.len() {
            break;
        }
        let payload = &input[pos + 2..pos + seg_len];
        if marker == 0xEB && payload.len() > 8 && &payload[0..2] == b"JP" {
            let en = u16::from_be_bytes([payload[2], payload[3]]);
            let z = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
            segments.push((en, z, payload[8..].to_vec()));
        }
        pos += seg_len;
    }

    if segments.is_empty() {
        return None;
    }
    segments.sort_by_key(|(en, z, _)| (*en, *z));
    let mut merged = Vec::new();
    for (_, _, part) in segments {
        merged.extend_from_slice(&part);
    }
    let has_c2pa = contains_subslice(&merged, &C2PA_JUMBF_UUID)
        || contains_subslice(&merged, b"c2pa")
        || contains_subslice(&merged, b"jumb");
    has_c2pa.then_some(merged)
}

fn embed_jpeg_app11(output: &[u8], payload: &[u8]) -> Result<Vec<u8>, C2paError> {
    if output.len() < 4 || output[0] != 0xFF || output[1] != 0xD8 {
        return Err(C2paError::InvalidContainer("not a JPEG stream".to_string()));
    }
    const MAX_CHUNK: usize = 65535 - 2 - 8;
    let mut merged = Vec::with_capacity(output.len() + payload.len() + 32);
    merged.extend_from_slice(&output[..2]);

    for (idx, chunk) in payload.chunks(MAX_CHUNK).enumerate() {
        let seg_len = (chunk.len() + 10) as u16;
        merged.push(0xFF);
        merged.push(0xEB);
        merged.extend_from_slice(&seg_len.to_be_bytes());
        merged.extend_from_slice(b"JP");
        merged.extend_from_slice(&1u16.to_be_bytes());
        merged.extend_from_slice(&((idx as u32) + 1).to_be_bytes());
        merged.extend_from_slice(chunk);
    }

    merged.extend_from_slice(&output[2..]);
    Ok(merged)
}

fn extract_webp_c2pa(input: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 12usize;
    while pos + 8 <= input.len() {
        let tag = &input[pos..pos + 4];
        let size = u32::from_le_bytes([
            input[pos + 4],
            input[pos + 5],
            input[pos + 6],
            input[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(size) else {
            break;
        };
        if data_end > input.len() {
            break;
        }
        if tag == b"C2PA" {
            return (!input[data_start..data_end].is_empty())
                .then(|| input[data_start..data_end].to_vec());
        }
        pos = data_end + (size & 1);
    }
    None
}

fn embed_webp_c2pa(output: &[u8], payload: &[u8]) -> Result<Vec<u8>, C2paError> {
    if output.len() < 12 || &output[0..4] != b"RIFF" || &output[8..12] != b"WEBP" {
        return Err(C2paError::InvalidContainer(
            "not a WebP RIFF stream".to_string(),
        ));
    }
    let pad = payload.len() & 1;
    let mut merged = Vec::with_capacity(output.len() + 8 + payload.len() + pad);
    merged.extend_from_slice(output);
    merged.extend_from_slice(b"C2PA");
    merged.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    merged.extend_from_slice(payload);
    if pad == 1 {
        merged.push(0);
    }
    let riff_size = (merged.len() - 8) as u32;
    merged[4..8].copy_from_slice(&riff_size.to_le_bytes());
    Ok(merged)
}

fn extract_isobmff_c2pa(input: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 0usize;
    while pos + 8 <= input.len() {
        let size = u32::from_be_bytes([input[pos], input[pos + 1], input[pos + 2], input[pos + 3]])
            as usize;
        let box_type = &input[pos + 4..pos + 8];
        if size < 8 || pos + size > input.len() {
            break;
        }
        let data = &input[pos + 8..pos + size];
        if box_type == b"jumb"
            && (contains_subslice(data, &C2PA_JUMBF_UUID) || contains_subslice(data, b"c2pa"))
        {
            return Some(input[pos..pos + size].to_vec());
        }
        if box_type == b"uuid" && data.len() >= 16 && data[..16] == C2PA_JUMBF_UUID {
            return Some(data[16..].to_vec());
        }
        pos += size;
    }
    None
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

fn extract_jumbf_label(payload: &[u8]) -> Option<String> {
    if contains_subslice(payload, b"c2pa.manifest") {
        return Some("c2pa.manifest".to_string());
    }
    if contains_subslice(payload, b"c2pa") {
        return Some("c2pa".to_string());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_jumbf() -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&0u32.to_be_bytes());
        buf.extend_from_slice(b"jumb");
        buf.extend_from_slice(&C2PA_JUMBF_UUID);
        buf.extend_from_slice(b"c2pa.manifest\0c2cs");
        buf
    }

    #[test]
    fn round_trips_c2pa_in_png_jpeg_and_webp() {
        let payload = synthetic_jumbf();

        let minimal_png = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, b'I', b'E', b'N', b'D',
            0xAE, 0x42, 0x60, 0x82,
        ];
        let png_with_c2pa = embed_c2pa_payload(&minimal_png, "png", &payload).unwrap();
        let png_summary = inspect_c2pa(&png_with_c2pa).expect("png c2pa summary");
        assert!(png_summary.present);
        assert!(png_summary.has_signature);
        assert_eq!(png_summary.container, "png");
        assert_eq!(png_summary.label.as_deref(), Some("c2pa.manifest"));
        assert_eq!(extract_c2pa_payload(&png_with_c2pa).unwrap().1, payload);

        let minimal_jpg = vec![0xFF, 0xD8, 0xFF, 0xD9];
        let jpg_with_c2pa = embed_c2pa_payload(&minimal_jpg, "jpeg", &payload).unwrap();
        let jpg_summary = inspect_c2pa(&jpg_with_c2pa).expect("jpeg c2pa summary");
        assert_eq!(jpg_summary.container, "jpeg");
        assert_eq!(extract_c2pa_payload(&jpg_with_c2pa).unwrap().1, payload);

        let minimal_webp = vec![b'R', b'I', b'F', b'F', 4, 0, 0, 0, b'W', b'E', b'B', b'P'];
        let webp_with_c2pa = embed_c2pa_payload(&minimal_webp, "webp", &payload).unwrap();
        let webp_summary = inspect_c2pa(&webp_with_c2pa).expect("webp c2pa summary");
        assert_eq!(webp_summary.container, "webp");
        assert_eq!(extract_c2pa_payload(&webp_with_c2pa).unwrap().1, payload);
    }
}
