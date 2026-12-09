use flate2::read::ZlibDecoder;
use moxcms::{ColorProfile, DataColorSpace, Layout, ProfileText, TransformOptions};
use serde::Serialize;
use std::io::Read;

const MAX_DECOMPRESSED_ICC_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum IccError {
    #[error("invalid ICC profile: {0}")]
    InvalidProfile(String),
    #[error("color conversion failed: {0}")]
    Transform(String),
    #[error("unsupported color profile target: {0}")]
    UnsupportedTarget(String),
    #[error("invalid RGBA buffer length")]
    InvalidBuffer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IccProfileInfo {
    pub colorspace: String,
    pub description: Option<String>,
    pub profile_bytes: usize,
    pub is_srgb: bool,
}

pub fn extract_icc_profile(input: &[u8]) -> Option<Vec<u8>> {
    if input.len() >= 4 && input[0] == 0xFF && input[1] == 0xD8 {
        return extract_jpeg_icc(input);
    }
    if input.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return extract_png_icc(input);
    }
    if input.len() >= 12 && &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP" {
        return extract_webp_icc(input);
    }
    None
}

fn extract_jpeg_icc(input: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 2usize;
    let mut chunks: Vec<(u8, Vec<u8>)> = Vec::new();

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
        // Start of Scan (0xDA) or End of Image (0xD9) ends header metadata.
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
        if marker == 0xE2 && payload.len() > 14 && payload.starts_with(b"ICC_PROFILE\0") {
            let seq = payload[12];
            let total = payload[13];
            if seq >= 1 && total >= 1 {
                chunks.push((seq, payload[14..].to_vec()));
            }
        }
        pos += seg_len;
    }

    if chunks.is_empty() {
        return None;
    }
    chunks.sort_by_key(|(seq, _)| *seq);
    let mut merged = Vec::new();
    for (_, part) in chunks {
        merged.extend_from_slice(&part);
    }
    (!merged.is_empty()).then_some(merged)
}

fn extract_png_icc(input: &[u8]) -> Option<Vec<u8>> {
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
        if chunk_type == b"iCCP" {
            let data = &input[data_start..data_end];
            let null_idx = data.iter().position(|&b| b == 0)?;
            if null_idx + 2 >= data.len() || data[null_idx + 1] != 0 {
                return None;
            }
            let compressed = &data[null_idx + 2..];
            let decoder = ZlibDecoder::new(compressed);
            let mut out = Vec::new();
            decoder
                .take((MAX_DECOMPRESSED_ICC_BYTES + 1) as u64)
                .read_to_end(&mut out)
                .ok()?;
            if out.len() > MAX_DECOMPRESSED_ICC_BYTES || out.is_empty() {
                return None;
            }
            return Some(out);
        }
        if chunk_type == b"IEND" {
            break;
        }
        pos = data_end + 4;
    }
    None
}

fn extract_webp_icc(input: &[u8]) -> Option<Vec<u8>> {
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
        if tag == b"ICCP" {
            return (!input[data_start..data_end].is_empty())
                .then(|| input[data_start..data_end].to_vec());
        }
        pos = data_end + (size & 1);
    }
    None
}

fn profile_text_to_string(text: &ProfileText) -> Option<String> {
    match text {
        ProfileText::PlainString(s) => (!s.trim().is_empty()).then(|| s.trim().to_string()),
        ProfileText::Localizable(list) => list
            .iter()
            .find(|entry| !entry.value.trim().is_empty())
            .map(|entry| entry.value.trim().to_string()),
        ProfileText::Description(desc) => {
            let candidate = if !desc.unicode_string.trim().is_empty() {
                desc.unicode_string.trim()
            } else {
                desc.ascii_string.trim()
            };
            (!candidate.is_empty()).then(|| candidate.to_string())
        }
    }
}

fn classify_colorspace(profile: &ColorProfile, description: Option<&str>) -> String {
    if let Some(desc) = description {
        let lower = desc.to_ascii_lowercase();
        if lower.contains("display p3") || lower.contains("display-p3") || lower == "p3" {
            return "display-p3".to_string();
        }
        if lower.contains("adobe rgb") || lower.contains("adobergb") {
            return "adobe-rgb".to_string();
        }
        if lower.contains("bt.2020") || lower.contains("bt2020") || lower.contains("rec2020") {
            return "bt2020".to_string();
        }
        if lower.contains("srgb") {
            return "srgb".to_string();
        }
    }
    match profile.color_space {
        DataColorSpace::Rgb => "rgb".to_string(),
        DataColorSpace::Cmyk => "cmyk".to_string(),
        DataColorSpace::Gray => "gray".to_string(),
        DataColorSpace::Lab => "lab".to_string(),
        DataColorSpace::Xyz => "xyz".to_string(),
        _ => "icc".to_string(),
    }
}

pub fn inspect_icc_profile(input: &[u8]) -> Option<IccProfileInfo> {
    let icc = extract_icc_profile(input)?;
    let profile = ColorProfile::new_from_slice(&icc).ok()?;
    let description = profile
        .description
        .as_ref()
        .and_then(profile_text_to_string);
    let colorspace = classify_colorspace(&profile, description.as_deref());
    let is_srgb = colorspace == "srgb";
    Some(IccProfileInfo {
        colorspace,
        description,
        profile_bytes: icc.len(),
        is_srgb,
    })
}

pub fn convert_rgba_to_srgb(
    rgba: &[u8],
    width: u32,
    height: u32,
    icc_bytes: &[u8],
) -> Result<Vec<u8>, IccError> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or(IccError::InvalidBuffer)?;
    if rgba.len() != expected {
        return Err(IccError::InvalidBuffer);
    }
    let src = ColorProfile::new_from_slice(icc_bytes)
        .map_err(|error| IccError::InvalidProfile(error.to_string()))?;
    let dst = ColorProfile::new_srgb();

    let mut out = vec![0u8; rgba.len()];
    if src.color_space == DataColorSpace::Gray {
        let mut gray_alpha = Vec::with_capacity((width as usize) * (height as usize) * 2);
        for px in rgba.chunks_exact(4) {
            gray_alpha.push(px[0]);
            gray_alpha.push(px[3]);
        }
        let transform = src
            .create_transform_8bit(
                Layout::GrayAlpha,
                &dst,
                Layout::Rgba,
                TransformOptions::default(),
            )
            .map_err(|error| IccError::Transform(error.to_string()))?;
        transform
            .transform(&gray_alpha, &mut out)
            .map_err(|error| IccError::Transform(error.to_string()))?;
    } else {
        let transform = src
            .create_transform_8bit(
                Layout::Rgba,
                &dst,
                Layout::Rgba,
                TransformOptions::default(),
            )
            .map_err(|error| IccError::Transform(error.to_string()))?;
        transform
            .transform(rgba, &mut out)
            .map_err(|error| IccError::Transform(error.to_string()))?;
    }

    for (src_px, dst_px) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        dst_px[3] = src_px[3];
    }
    Ok(out)
}

pub fn convert_srgb_to_named_profile(
    rgba: &[u8],
    width: u32,
    height: u32,
    target: &str,
) -> Result<Vec<u8>, IccError> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or(IccError::InvalidBuffer)?;
    if rgba.len() != expected {
        return Err(IccError::InvalidBuffer);
    }

    let normalized = target.trim().to_ascii_lowercase();
    let dst = match normalized.as_str() {
        "srgb" => return Ok(rgba.to_vec()),
        "p3" | "display-p3" | "display_p3" => ColorProfile::new_display_p3(),
        "adobe-rgb" | "adobe_rgb" | "adobergb" => ColorProfile::new_adobe_rgb(),
        "bt2020" | "bt.2020" | "rec2020" => ColorProfile::new_bt2020(),
        _ => return Err(IccError::UnsupportedTarget(target.to_string())),
    };

    let src = ColorProfile::new_srgb();
    let transform = src
        .create_transform_8bit(
            Layout::Rgba,
            &dst,
            Layout::Rgba,
            TransformOptions::default(),
        )
        .map_err(|error| IccError::Transform(error.to_string()))?;
    let mut out = vec![0u8; rgba.len()];
    transform
        .transform(rgba, &mut out)
        .map_err(|error| IccError::Transform(error.to_string()))?;
    for (src_px, dst_px) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        dst_px[3] = src_px[3];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn build_png_with_iccp(icc_bytes: &[u8]) -> Vec<u8> {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let mut payload = b"DisplayP3\0\0".to_vec();
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(icc_bytes).unwrap();
        payload.extend_from_slice(&encoder.finish().unwrap());

        png.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        png.extend_from_slice(b"iCCP");
        png.extend_from_slice(&payload);
        png.extend_from_slice(&[0u8; 4]);
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IEND");
        png.extend_from_slice(&[0u8; 4]);
        png
    }

    fn build_jpeg_with_app2_icc(icc_bytes: &[u8]) -> Vec<u8> {
        let mut jpg = vec![0xFF, 0xD8];
        let mut payload = b"ICC_PROFILE\0".to_vec();
        payload.push(1);
        payload.push(1);
        payload.extend_from_slice(icc_bytes);
        let seg_len = (payload.len() + 2) as u16;
        jpg.push(0xFF);
        jpg.push(0xE2);
        jpg.extend_from_slice(&seg_len.to_be_bytes());
        jpg.extend_from_slice(&payload);
        jpg.extend_from_slice(&[0xFF, 0xD9]);
        jpg
    }

    #[test]
    fn extracts_and_inspects_png_and_jpeg_icc_profiles() {
        let p3 = ColorProfile::new_display_p3();
        let p3_bytes = p3.encode().unwrap();

        let png = build_png_with_iccp(&p3_bytes);
        let info_png = inspect_icc_profile(&png).expect("png icc info");
        assert_eq!(info_png.colorspace, "display-p3");
        assert!(!info_png.is_srgb);

        let jpg = build_jpeg_with_app2_icc(&p3_bytes);
        let info_jpg = inspect_icc_profile(&jpg).expect("jpeg icc info");
        assert_eq!(info_jpg.colorspace, "display-p3");
    }

    #[test]
    fn converts_display_p3_to_srgb_and_preserves_alpha() {
        let p3_bytes = ColorProfile::new_display_p3().encode().unwrap();
        let src = [220, 40, 30, 128];
        let srgb = convert_rgba_to_srgb(&src, 1, 1, &p3_bytes).unwrap();
        assert_eq!(srgb[3], 128);
        assert_ne!(srgb[0..3], src[0..3]);

        let back = convert_srgb_to_named_profile(&srgb, 1, 1, "display-p3").unwrap();
        assert_eq!(back[3], 128);
    }
}
