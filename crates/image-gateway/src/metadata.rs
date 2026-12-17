use std::io::{Cursor, Write};

use flate2::write::ZlibEncoder;
use flate2::Compression;
use jpeg_encoder::{Encoder as JpegEncoderExt, QuantizationTableType, SamplingFactor};
use moxcms::ColorProfile;
use supacloud_image_core::icc::extract_icc_profile;

use crate::animation::looks_like_webp;
use crate::error::GatewayError;
use crate::types::{JpegOptions, TargetFormat, TransformOptions, WebpOptions};
use crate::watermark::RgbaBuffer;

const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
const MAX_JPEG_ICC_CHUNK_PAYLOAD: usize = 65519;

#[derive(Debug, Default, Clone)]
pub struct OutputMetadata {
    pub icc: Option<Vec<u8>>,
    pub exif: Option<Vec<u8>>,
    pub copyright_text: Option<String>,
    pub artist_text: Option<String>,
    pub dpi: Option<u32>,
    pub xmp: Option<Vec<u8>>,
    pub iptc: Option<Vec<u8>>,
}

impl OutputMetadata {
    pub fn is_empty(&self) -> bool {
        self.icc.is_none()
            && self.exif.is_none()
            && self.copyright_text.is_none()
            && self.artist_text.is_none()
            && self.dpi.is_none()
            && self.xmp.is_none()
            && self.iptc.is_none()
    }
}

pub fn encode_named_icc_profile(target: &str) -> Option<Vec<u8>> {
    let normalized = target.trim().to_ascii_lowercase();
    let profile = match normalized.as_str() {
        "p3" | "display-p3" | "display_p3" => ColorProfile::new_display_p3(),
        "adobe-rgb" | "adobe_rgb" | "adobergb" => ColorProfile::new_adobe_rgb(),
        "bt2020" | "bt.2020" | "rec2020" => ColorProfile::new_bt2020(),
        "srgb" => ColorProfile::new_srgb(),
        "cmyk" => {
            return Some(include_bytes!("../assets/CMYK-to-XYZ.icc").to_vec());
        }
        _ => return None,
    };
    profile.encode().ok()
}

pub fn resolve_output_icc_profile(
    source_bytes: &[u8],
    options: &TransformOptions,
) -> Option<Vec<u8>> {
    if let Some(ref target) = options.color_profile {
        return encode_named_icc_profile(target);
    }
    if options.strip_color_profile == Some(false) {
        return extract_icc_profile(source_bytes);
    }
    None
}

fn has_tiff_header(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && (bytes.starts_with(b"II\x2A\x00") || bytes.starts_with(b"MM\x00\x2A"))
}

pub fn extract_raw_exif(input: &[u8]) -> Option<Vec<u8>> {
    if input.len() >= 4 && input[0] == 0xFF && input[1] == 0xD8 {
        let mut pos = 2usize;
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
            if marker == 0xE1 && payload.starts_with(b"Exif\0\0") {
                let raw = &payload[6..];
                if has_tiff_header(raw) {
                    return Some(raw.to_vec());
                }
            }
            pos += seg_len;
        }
        return None;
    }

    if input.starts_with(&PNG_SIG) {
        let mut pos = 8usize;
        while pos + 12 <= input.len() {
            let len =
                u32::from_be_bytes([input[pos], input[pos + 1], input[pos + 2], input[pos + 3]])
                    as usize;
            let chunk_type = &input[pos + 4..pos + 8];
            let data_start = pos + 8;
            let Some(data_end) = data_start.checked_add(len) else {
                break;
            };
            if data_end + 4 > input.len() {
                break;
            }
            if chunk_type == b"eXIf" {
                let raw = &input[data_start..data_end];
                if has_tiff_header(raw) {
                    return Some(raw.to_vec());
                }
            }
            if chunk_type == b"IEND" {
                break;
            }
            pos = data_end + 4;
        }
        return None;
    }

    if looks_like_webp(input) {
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
            if tag == b"EXIF" {
                let mut raw = &input[data_start..data_end];
                if raw.starts_with(b"Exif\0\0") {
                    raw = &raw[6..];
                }
                if has_tiff_header(raw) {
                    return Some(raw.to_vec());
                }
            }
            pos = data_end.saturating_add(size & 1);
        }
    }

    None
}

pub fn normalize_exif_orientation(exif_bytes: &mut [u8]) {
    if !has_tiff_header(exif_bytes) {
        return;
    }
    let little = &exif_bytes[..2] == b"II";
    let read_u16 = |b: &[u8]| {
        if little {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        }
    };
    let read_u32 = |b: &[u8]| {
        if little {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        }
    };

    let ifd0_offset = read_u32(&exif_bytes[4..8]) as usize;
    if ifd0_offset + 2 > exif_bytes.len() {
        return;
    }
    let count = read_u16(&exif_bytes[ifd0_offset..ifd0_offset + 2]) as usize;
    for i in 0..count {
        let entry_off = ifd0_offset + 2 + i * 12;
        if entry_off + 12 > exif_bytes.len() {
            break;
        }
        let tag = read_u16(&exif_bytes[entry_off..entry_off + 2]);
        let field_type = read_u16(&exif_bytes[entry_off + 2..entry_off + 4]);
        let val_count = read_u32(&exif_bytes[entry_off + 4..entry_off + 8]);
        if tag == 0x0112 && field_type == 3 && val_count == 1 {
            let val = if little {
                1u16.to_le_bytes()
            } else {
                1u16.to_be_bytes()
            };
            exif_bytes[entry_off + 8] = val[0];
            exif_bytes[entry_off + 9] = val[1];
            exif_bytes[entry_off + 10] = 0;
            exif_bytes[entry_off + 11] = 0;
            break;
        }
    }
}

fn read_exif_ascii_field(exif_data: &exif::Exif, tag: exif::Tag) -> Option<String> {
    let field = exif_data.get_field(tag, exif::In::PRIMARY)?;
    match &field.value {
        exif::Value::Ascii(vecs) => {
            let parts: Vec<String> = vecs
                .iter()
                .map(|raw| {
                    let trimmed = raw.split(|&b| b == 0).next().unwrap_or(raw);
                    String::from_utf8_lossy(trimmed).trim().to_string()
                })
                .filter(|s| !s.is_empty())
                .collect();
            (!parts.is_empty()).then(|| parts.join(" "))
        }
        _ => {
            let s = field.display_value().to_string();
            let trimmed = s.trim().trim_matches('"').trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
    }
}

fn extract_png_text_metadata(input: &[u8]) -> (Option<String>, Option<String>) {
    if !input.starts_with(&PNG_SIG) {
        return (None, None);
    }
    let mut copyright = None;
    let mut artist = None;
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
        if chunk_type == b"tEXt" {
            let data = &input[data_start..data_end];
            if let Some(nul) = data.iter().position(|&b| b == 0) {
                let key = String::from_utf8_lossy(&data[..nul]);
                let val = String::from_utf8_lossy(&data[nul + 1..]).trim().to_string();
                if !val.is_empty() {
                    if key.eq_ignore_ascii_case("copyright") && copyright.is_none() {
                        copyright = Some(val);
                    } else if (key.eq_ignore_ascii_case("author")
                        || key.eq_ignore_ascii_case("artist"))
                        && artist.is_none()
                    {
                        artist = Some(val);
                    }
                }
            }
        }
        if chunk_type == b"IEND" {
            break;
        }
        pos = data_end + 4;
    }
    (copyright, artist)
}

pub fn extract_copyright_and_artist(input: &[u8]) -> (Option<String>, Option<String>) {
    let (mut copyright, mut artist) =
        match exif::Reader::new().read_from_container(&mut Cursor::new(input)) {
            Ok(exif_data) => (
                read_exif_ascii_field(&exif_data, exif::Tag::Copyright),
                read_exif_ascii_field(&exif_data, exif::Tag::Artist),
            ),
            Err(_) => (None, None),
        };

    if copyright.is_none() || artist.is_none() {
        let (png_cr, png_ar) = extract_png_text_metadata(input);
        if copyright.is_none() {
            copyright = png_cr;
        }
        if artist.is_none() {
            artist = png_ar;
        }
    }
    (copyright, artist)
}

pub fn build_copyright_exif(copyright: Option<&str>, artist: Option<&str>) -> Option<Vec<u8>> {
    let mut entries: Vec<(u16, Vec<u8>)> = Vec::new();
    if let Some(a) = artist.map(str::trim).filter(|s| !s.is_empty()) {
        let mut raw: Vec<u8> = a.as_bytes().iter().copied().filter(|&b| b != 0).collect();
        raw.push(0);
        entries.push((0x013B, raw));
    }
    if let Some(c) = copyright.map(str::trim).filter(|s| !s.is_empty()) {
        let mut raw: Vec<u8> = c.as_bytes().iter().copied().filter(|&b| b != 0).collect();
        raw.push(0);
        entries.push((0x8298, raw));
    }
    if entries.is_empty() {
        return None;
    }
    entries.sort_by_key(|(tag, _)| *tag);

    let entry_count = entries.len();
    let ifd0_offset = 8usize;
    let mut next_data_offset = ifd0_offset + 2 + entry_count * 12 + 4;

    let mut out = Vec::with_capacity(next_data_offset + 64);
    out.extend_from_slice(b"II\x2A\x00");
    out.extend_from_slice(&(ifd0_offset as u32).to_le_bytes());
    out.extend_from_slice(&(entry_count as u16).to_le_bytes());

    let mut data_area = Vec::new();
    for (tag, raw) in &entries {
        out.extend_from_slice(&tag.to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes()); // ASCII
        out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        if raw.len() <= 4 {
            let mut inline = [0u8; 4];
            inline[..raw.len()].copy_from_slice(raw);
            out.extend_from_slice(&inline);
        } else {
            out.extend_from_slice(&(next_data_offset as u32).to_le_bytes());
            data_area.extend_from_slice(raw);
            if !raw.len().is_multiple_of(2) {
                data_area.push(0);
            }
            next_data_offset = ifd0_offset + 2 + entry_count * 12 + 4 + data_area.len();
        }
    }
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&data_area);
    Some(out)
}

pub fn extract_embedded_jpeg_thumbnail(input: &[u8]) -> Option<Vec<u8>> {
    if input.len() < 4 || input[0] != 0xFF || input[1] != 0xD8 {
        return None;
    }
    let raw_exif = extract_raw_exif(input)?;
    if raw_exif.len() < 8 {
        return None;
    }
    let little = &raw_exif[..2] == b"II";
    let read_u16 = |b: &[u8]| -> u16 {
        if little {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        }
    };
    let read_u32 = |b: &[u8]| -> u32 {
        if little {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        }
    };
    let ifd0_offset = read_u32(&raw_exif[4..8]) as usize;
    if ifd0_offset + 2 > raw_exif.len() {
        return None;
    }
    let entries0 = read_u16(&raw_exif[ifd0_offset..ifd0_offset + 2]) as usize;
    let next_ifd_pos = ifd0_offset.checked_add(2 + entries0 * 12)?;
    if next_ifd_pos + 4 > raw_exif.len() {
        return None;
    }
    let ifd1_offset = read_u32(&raw_exif[next_ifd_pos..next_ifd_pos + 4]) as usize;
    if ifd1_offset == 0 || ifd1_offset + 2 > raw_exif.len() {
        return None;
    }
    let entries1 = read_u16(&raw_exif[ifd1_offset..ifd1_offset + 2]) as usize;
    let mut thumb_offset: Option<usize> = None;
    let mut thumb_len: Option<usize> = None;
    for i in 0..entries1 {
        let off = ifd1_offset + 2 + i * 12;
        if off + 12 > raw_exif.len() {
            break;
        }
        let tag = read_u16(&raw_exif[off..off + 2]);
        let val = read_u32(&raw_exif[off + 8..off + 12]) as usize;
        match tag {
            0x0201 => thumb_offset = Some(val),
            0x0202 => thumb_len = Some(val),
            _ => {}
        }
    }
    let (offset, length) = (thumb_offset?, thumb_len?);
    if length < 4 || offset.checked_add(length)? > raw_exif.len() {
        return None;
    }
    let thumb = &raw_exif[offset..offset + length];
    if thumb[0] == 0xFF && thumb[1] == 0xD8 {
        Some(thumb.to_vec())
    } else {
        None
    }
}

pub fn resolve_output_metadata(
    source_bytes: &[u8],
    options: &TransformOptions,
    auto_rotated: bool,
) -> OutputMetadata {
    let icc = resolve_output_icc_profile(source_bytes, options);

    if options.strip_metadata == Some(false) {
        let mut exif = extract_raw_exif(source_bytes);
        if auto_rotated {
            if let Some(ref mut raw_exif) = exif {
                normalize_exif_orientation(raw_exif);
            }
        }
        let (copyright_text, artist_text) = extract_copyright_and_artist(source_bytes);
        let xmp = crate::info_meta::extract_raw_xmp_xml(source_bytes).map(String::into_bytes);
        let iptc = crate::info_meta::extract_raw_iptc_iim(source_bytes);
        return OutputMetadata {
            icc,
            exif,
            copyright_text,
            artist_text,
            dpi: options.dpi,
            xmp,
            iptc,
        };
    }

    if options.keep_copyright {
        let (copyright_text, artist_text) = extract_copyright_and_artist(source_bytes);
        let exif = build_copyright_exif(copyright_text.as_deref(), artist_text.as_deref());
        return OutputMetadata {
            icc,
            exif,
            copyright_text,
            artist_text,
            dpi: options.dpi,
            xmp: None,
            iptc: None,
        };
    }

    OutputMetadata {
        icc,
        exif: None,
        copyright_text: None,
        artist_text: None,
        dpi: options.dpi,
        xmp: None,
        iptc: None,
    }
}

fn png_chunk_starts_with(chunk: &[u8], chunk_type: &[u8; 4], prefix: &[u8]) -> bool {
    chunk.len() >= 8 && &chunk[4..8] == chunk_type && chunk[8..].starts_with(prefix)
}

fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(chunk_type);
    hasher.update(data);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
}

pub fn inject_png_metadata(png_bytes: &[u8], meta: &OutputMetadata) -> Vec<u8> {
    if meta.is_empty() || !png_bytes.starts_with(&PNG_SIG) {
        return png_bytes.to_vec();
    }

    let mut out = Vec::with_capacity(png_bytes.len() + 2048);
    out.extend_from_slice(&PNG_SIG);

    let mut pos = 8usize;
    let mut injected = false;
    while pos + 12 <= png_bytes.len() {
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let chunk_type = &png_bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            return png_bytes.to_vec();
        };
        if data_end + 4 > png_bytes.len() {
            return png_bytes.to_vec();
        }
        let chunk_end = data_end + 4;

        let skip = (chunk_type == b"iCCP" && meta.icc.is_some())
            || (chunk_type == b"eXIf" && meta.exif.is_some())
            || (chunk_type == b"iTXt"
                && meta.xmp.is_some()
                && png_chunk_starts_with(
                    &png_bytes[pos..chunk_end],
                    b"iTXt",
                    b"XML:com.adobe.xmp\0",
                ))
            || (chunk_type == b"tEXt"
                && meta.iptc.is_some()
                && png_chunk_starts_with(
                    &png_bytes[pos..chunk_end],
                    b"tEXt",
                    b"Raw profile type iptc\0",
                ));
        if !skip {
            out.extend_from_slice(&png_bytes[pos..chunk_end]);
        }

        if chunk_type == b"IHDR" && !injected {
            injected = true;
            if let Some(ref icc) = meta.icc {
                let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
                if encoder.write_all(icc).is_ok() {
                    if let Ok(compressed) = encoder.finish() {
                        let mut iccp = Vec::with_capacity(5 + compressed.len());
                        iccp.extend_from_slice(b"icc\0\0");
                        iccp.extend_from_slice(&compressed);
                        push_png_chunk(&mut out, b"iCCP", &iccp);
                    }
                }
            }
            if let Some(ref exif) = meta.exif {
                push_png_chunk(&mut out, b"eXIf", exif);
            }
            if let Some(ref xmp) = meta.xmp {
                let mut payload = b"XML:com.adobe.xmp\0".to_vec();
                payload.extend_from_slice(&[0, 0, 0, 0]);
                payload.extend_from_slice(xmp);
                push_png_chunk(&mut out, b"iTXt", &payload);
            }
            if let Some(ref iptc) = meta.iptc {
                let hex_str = hex::encode(iptc);
                let payload_text = format!("iptc\n{}\n{hex_str}\n", iptc.len());
                let mut payload = b"Raw profile type iptc\0".to_vec();
                payload.extend_from_slice(payload_text.as_bytes());
                push_png_chunk(&mut out, b"tEXt", &payload);
            }
            if let Some(ref copyright) = meta.copyright_text {
                let mut payload = b"Copyright\0".to_vec();
                payload.extend(copyright.as_bytes().iter().copied().filter(|&b| b != 0));
                push_png_chunk(&mut out, b"tEXt", &payload);
            }
            if let Some(ref artist) = meta.artist_text {
                let mut payload = b"Author\0".to_vec();
                payload.extend(artist.as_bytes().iter().copied().filter(|&b| b != 0));
                push_png_chunk(&mut out, b"tEXt", &payload);
            }
            if let Some(dpi) = meta.dpi {
                let ppm = ((dpi as f64) / 0.0254).round().max(1.0) as u32;
                let mut payload = Vec::with_capacity(9);
                payload.extend_from_slice(&ppm.to_be_bytes());
                payload.extend_from_slice(&ppm.to_be_bytes());
                payload.push(1); // pixels per meter
                push_png_chunk(&mut out, b"pHYs", &payload);
            }
        }

        pos = chunk_end;
        if chunk_type == b"IEND" {
            break;
        }
    }

    if !injected {
        return png_bytes.to_vec();
    }
    out
}

pub fn inject_jpeg_metadata(jpeg_bytes: &[u8], meta: &OutputMetadata) -> Vec<u8> {
    if meta.is_empty() || jpeg_bytes.len() < 4 || jpeg_bytes[0] != 0xFF || jpeg_bytes[1] != 0xD8 {
        return jpeg_bytes.to_vec();
    }

    let mut insert_at = 2usize;
    let mut existing_jfif = false;
    if jpeg_bytes.len() >= 6 && jpeg_bytes[2] == 0xFF && jpeg_bytes[3] == 0xE0 {
        let app0_len = u16::from_be_bytes([jpeg_bytes[4], jpeg_bytes[5]]) as usize;
        if app0_len >= 2 && 4 + app0_len <= jpeg_bytes.len() {
            insert_at = 4 + app0_len;
            if app0_len >= 16 && &jpeg_bytes[6..11] == b"JFIF\0" {
                existing_jfif = true;
            }
        }
    }

    let mut out = Vec::with_capacity(jpeg_bytes.len() + 2048);
    out.extend_from_slice(&jpeg_bytes[..insert_at]);
    if let Some(dpi) = meta.dpi {
        let density = dpi.clamp(1, 65535) as u16;
        if existing_jfif {
            let off = out.len() - insert_at + 13;
            if off + 5 <= out.len() {
                out[off] = 1; // dots per inch
                out[off + 1..off + 3].copy_from_slice(&density.to_be_bytes());
                out[off + 3..off + 5].copy_from_slice(&density.to_be_bytes());
            }
        } else {
            let mut app0 = Vec::with_capacity(16);
            app0.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x10]);
            app0.extend_from_slice(b"JFIF\0");
            app0.extend_from_slice(&[1, 1, 1]);
            app0.extend_from_slice(&density.to_be_bytes());
            app0.extend_from_slice(&density.to_be_bytes());
            app0.extend_from_slice(&[0, 0]);
            out.extend_from_slice(&app0);
        }
    }

    if let Some(ref exif) = meta.exif {
        let payload_len = 6 + exif.len();
        if payload_len + 2 <= u16::MAX as usize {
            out.extend_from_slice(&[0xFF, 0xE1]);
            out.extend_from_slice(&((payload_len + 2) as u16).to_be_bytes());
            out.extend_from_slice(b"Exif\0\0");
            out.extend_from_slice(exif);
        }
    }
    if let Some(ref xmp) = meta.xmp {
        const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
        let payload_len = XMP_PREFIX.len() + xmp.len();
        if payload_len + 2 <= u16::MAX as usize {
            out.extend_from_slice(&[0xFF, 0xE1]);
            out.extend_from_slice(&((payload_len + 2) as u16).to_be_bytes());
            out.extend_from_slice(XMP_PREFIX);
            out.extend_from_slice(xmp);
        }
    }
    if let Some(ref iptc) = meta.iptc {
        const PS_PREFIX: &[u8] = b"Photoshop 3.0\0";
        let mut payload = PS_PREFIX.to_vec();
        payload.extend_from_slice(b"8BIM");
        payload.extend_from_slice(&0x0404_u16.to_be_bytes());
        payload.extend_from_slice(&[0, 0]);
        payload.extend_from_slice(&(iptc.len() as u32).to_be_bytes());
        payload.extend_from_slice(iptc);
        if iptc.len() % 2 == 1 {
            payload.push(0);
        }
        if payload.len() + 2 <= u16::MAX as usize {
            out.extend_from_slice(&[0xFF, 0xED]);
            out.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
            out.extend_from_slice(&payload);
        }
    }

    if let Some(ref icc) = meta.icc {
        let chunks: Vec<&[u8]> = icc.chunks(MAX_JPEG_ICC_CHUNK_PAYLOAD).collect();
        if !chunks.is_empty() && chunks.len() <= 255 {
            let total = chunks.len() as u8;
            for (idx, chunk) in chunks.into_iter().enumerate() {
                let seg_len = (2 + 12 + 2 + chunk.len()) as u16;
                out.extend_from_slice(&[0xFF, 0xE2]);
                out.extend_from_slice(&seg_len.to_be_bytes());
                out.extend_from_slice(b"ICC_PROFILE\0");
                out.push((idx + 1) as u8);
                out.push(total);
                out.extend_from_slice(chunk);
            }
        }
    }

    out.extend_from_slice(&jpeg_bytes[insert_at..]);
    out
}

fn write_riff_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(tag);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    if !payload.len().is_multiple_of(2) {
        out.push(0);
    }
}

/// Embed an IPTC-IIM block into a TIFF/EXIF IFD0 as tag 0x83BB (IPTC-NAA),
/// preserving any existing EXIF tags by appending a new IFD0 copy.
fn exif_with_iptc(exif: Option<&[u8]>, iptc: &[u8]) -> Vec<u8> {
    let mut base = exif.unwrap_or(&[]).to_vec();
    if base.starts_with(b"Exif\0\0") {
        base.drain(..6);
    }
    if base.len() < 8 || !(base.starts_with(b"II\x2A\x00") || base.starts_with(b"MM\x00\x2A")) {
        base.clear();
        base.extend_from_slice(b"II\x2A\x00");
        base.extend_from_slice(&8u32.to_le_bytes());
        base.extend_from_slice(&0u16.to_le_bytes());
        base.extend_from_slice(&0u32.to_le_bytes());
    }
    let little = base.starts_with(b"II\x2A\x00");
    let read_u16 = |b: &[u8]| -> usize {
        if little {
            u16::from_le_bytes([b[0], b[1]]) as usize
        } else {
            u16::from_be_bytes([b[0], b[1]]) as usize
        }
    };
    let read_u32 = |b: &[u8]| -> usize {
        if little {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize
        }
    };
    let write_u16 = |out: &mut Vec<u8>, v: u16| {
        out.extend_from_slice(&if little {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        });
    };
    let write_u32 = |out: &mut Vec<u8>, v: u32| {
        out.extend_from_slice(&if little {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        });
    };
    let write_u32_at = |buf: &mut [u8], off: usize, v: u32| {
        let bytes = if little {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        };
        buf[off..off + 4].copy_from_slice(&bytes);
    };

    let ifd0 = read_u32(&base[4..8]);
    let mut entries: Vec<(u16, [u8; 12])> = Vec::new();
    let mut next_ifd = 0u32;
    if ifd0 + 2 <= base.len() {
        let count = read_u16(&base[ifd0..ifd0 + 2]);
        for i in 0..count {
            let off = ifd0 + 2 + i * 12;
            if off + 12 > base.len() {
                break;
            }
            let tag = read_u16(&base[off..off + 2]) as u16;
            if tag == 0x83BB {
                continue;
            }
            let mut entry = [0u8; 12];
            entry.copy_from_slice(&base[off..off + 12]);
            entries.push((tag, entry));
        }
        let next_off = ifd0 + 2 + count * 12;
        if next_off + 4 <= base.len() {
            next_ifd = read_u32(&base[next_off..next_off + 4]) as u32;
        }
    }

    while !base.len().is_multiple_of(2) {
        base.push(0);
    }
    let new_ifd_off = base.len();
    let entry_count = entries.len() + 1;
    let data_off = new_ifd_off + 2 + entry_count * 12 + 4;
    let mut iptc_entry = [0u8; 12];
    let tag_bytes = if little {
        0x83BBu16.to_le_bytes()
    } else {
        0x83BBu16.to_be_bytes()
    };
    iptc_entry[0..2].copy_from_slice(&tag_bytes);
    let type_bytes = if little {
        7u16.to_le_bytes()
    } else {
        7u16.to_be_bytes()
    };
    iptc_entry[2..4].copy_from_slice(&type_bytes);
    let count_bytes = if little {
        (iptc.len() as u32).to_le_bytes()
    } else {
        (iptc.len() as u32).to_be_bytes()
    };
    iptc_entry[4..8].copy_from_slice(&count_bytes);
    if iptc.len() <= 4 {
        iptc_entry[8..8 + iptc.len()].copy_from_slice(iptc);
    } else {
        let off_bytes = if little {
            (data_off as u32).to_le_bytes()
        } else {
            (data_off as u32).to_be_bytes()
        };
        iptc_entry[8..12].copy_from_slice(&off_bytes);
    }
    entries.push((0x83BB, iptc_entry));
    entries.sort_by_key(|(tag, _)| *tag);

    let mut out = base;
    out.extend_from_slice(&[0u8; 2]);
    out.truncate(new_ifd_off);
    write_u16(&mut out, entry_count as u16);
    for (_, entry) in &entries {
        out.extend_from_slice(entry);
    }
    write_u32(&mut out, next_ifd);
    if iptc.len() > 4 {
        out.extend_from_slice(iptc);
        if !iptc.len().is_multiple_of(2) {
            out.push(0);
        }
    }
    write_u32_at(&mut out, 4, new_ifd_off as u32);
    out
}

pub fn inject_webp_metadata(
    webp_bytes: &[u8],
    width: u32,
    height: u32,
    has_alpha: bool,
    meta: &OutputMetadata,
) -> Vec<u8> {
    if meta.is_empty() || !looks_like_webp(webp_bytes) || width == 0 || height == 0 {
        return webp_bytes.to_vec();
    }

    let mut pos = 12usize;
    let mut chunks: Vec<([u8; 4], &[u8])> = Vec::new();
    let mut orig_flags: Option<u8> = None;
    let mut orig_dim_bytes: Option<[u8; 6]> = None;

    while pos + 8 <= webp_bytes.len() {
        let tag: [u8; 4] = match webp_bytes[pos..pos + 4].try_into() {
            Ok(t) => t,
            Err(_) => break,
        };
        let size = u32::from_le_bytes([
            webp_bytes[pos + 4],
            webp_bytes[pos + 5],
            webp_bytes[pos + 6],
            webp_bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(size) else {
            return webp_bytes.to_vec();
        };
        if data_end > webp_bytes.len() {
            return webp_bytes.to_vec();
        }
        let payload = &webp_bytes[data_start..data_end];
        if &tag == b"VP8X" && payload.len() >= 10 {
            orig_flags = Some(payload[0]);
            if let Ok(dims) = payload[4..10].try_into() {
                orig_dim_bytes = Some(dims);
            }
        } else if &tag != b"ICCP" && &tag != b"EXIF" && &tag != b"XMP " {
            chunks.push((tag, payload));
        }
        pos = data_end.saturating_add(size & 1);
    }

    let webp_exif: Option<Vec<u8>> = match (&meta.exif, &meta.iptc) {
        (_, Some(iptc)) => Some(exif_with_iptc(meta.exif.as_deref(), iptc)),
        (Some(exif), None) => Some(exif.clone()),
        (None, None) => None,
    };

    let has_anim_chunk = chunks
        .iter()
        .any(|(tag, _)| tag == b"ANIM" || tag == b"ANMF");
    let has_alph_chunk = has_alpha
        || chunks
            .iter()
            .any(|(tag, _)| tag == b"ALPH" || tag == b"VP8L");

    let mut flags = orig_flags.unwrap_or(0) & (0x02 | 0x04 | 0x10);
    if has_anim_chunk {
        flags |= 0x02;
    }
    if has_alph_chunk {
        flags |= 0x10;
    }
    if meta.icc.is_some() {
        flags |= 0x20;
    }
    if webp_exif.is_some() {
        flags |= 0x08;
    }
    if meta.xmp.is_some() {
        flags |= 0x04;
    }

    let dims = orig_dim_bytes.unwrap_or_else(|| {
        let wm1 = (width - 1).to_le_bytes();
        let hm1 = (height - 1).to_le_bytes();
        [wm1[0], wm1[1], wm1[2], hm1[0], hm1[1], hm1[2]]
    });

    let mut vp8x_payload = [0u8; 10];
    vp8x_payload[0] = flags;
    vp8x_payload[4..10].copy_from_slice(&dims);

    let mut out = Vec::with_capacity(webp_bytes.len() + 2048);
    out.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    write_riff_chunk(&mut out, b"VP8X", &vp8x_payload);

    if let Some(ref icc) = meta.icc {
        write_riff_chunk(&mut out, b"ICCP", icc);
    }
    for (tag, payload) in chunks {
        write_riff_chunk(&mut out, &tag, payload);
    }
    if let Some(ref exif) = webp_exif {
        write_riff_chunk(&mut out, b"EXIF", exif);
    }
    if let Some(ref xmp) = meta.xmp {
        write_riff_chunk(&mut out, b"XMP ", xmp);
    }

    let riff_size = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&riff_size.to_le_bytes());
    out
}

pub fn apply_output_metadata(
    bytes: Vec<u8>,
    format: TargetFormat,
    width: u32,
    height: u32,
    has_alpha: bool,
    meta: &OutputMetadata,
) -> Vec<u8> {
    if meta.is_empty() {
        return bytes;
    }
    match format {
        TargetFormat::Png => inject_png_metadata(&bytes, meta),
        TargetFormat::Jpeg => inject_jpeg_metadata(&bytes, meta),
        TargetFormat::Webp => inject_webp_metadata(&bytes, width, height, has_alpha, meta),
        _ => bytes,
    }
}

#[derive(Debug, Clone, Copy)]
pub struct IndexedPngPalette<'a> {
    pub indices: &'a [u8],
    pub palette_rgb: &'a [u8],
    pub alpha_trns: Option<&'a [u8]>,
}

pub fn encode_adam7_png(
    img: &RgbaBuffer,
    indexed: Option<IndexedPngPalette<'_>>,
) -> Result<Vec<u8>, GatewayError> {
    const ADAM7_PASSES: [(u32, u32, usize, usize); 7] = [
        (0, 0, 8, 8),
        (4, 0, 8, 8),
        (0, 4, 4, 8),
        (2, 0, 4, 4),
        (0, 2, 2, 4),
        (1, 0, 2, 2),
        (0, 1, 1, 2),
    ];

    let w = img.width;
    let h = img.height;
    let color_type: u8 = if indexed.is_some() { 3 } else { 6 };

    let mut raw = Vec::with_capacity(
        (w as usize) * (h as usize) * if indexed.is_some() { 1 } else { 4 } + 64,
    );
    for (x0, y0, dx, dy) in ADAM7_PASSES {
        if x0 >= w || y0 >= h {
            continue;
        }
        for y in (y0..h).step_by(dy) {
            raw.push(0); // Filter type None
            for x in (x0..w).step_by(dx) {
                let p_idx = (y as usize) * (w as usize) + (x as usize);
                if let Some(pal) = indexed {
                    raw.push(pal.indices[p_idx]);
                } else {
                    let byte_off = p_idx * 4;
                    raw.extend_from_slice(&img.data[byte_off..byte_off + 4]);
                }
            }
        }
    }

    let mut zlib = ZlibEncoder::new(Vec::new(), Compression::default());
    zlib.write_all(&raw)
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    let idat = zlib
        .finish()
        .map_err(|err| GatewayError::internal(err.to_string()))?;

    let mut out = Vec::with_capacity(idat.len() + 1024);
    out.extend_from_slice(&PNG_SIG);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&w.to_be_bytes());
    ihdr[4..8].copy_from_slice(&h.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = color_type;
    ihdr[10] = 0; // compression method
    ihdr[11] = 0; // filter method
    ihdr[12] = 1; // Adam7 interlace
    push_png_chunk(&mut out, b"IHDR", &ihdr);

    if let Some(pal) = indexed {
        push_png_chunk(&mut out, b"PLTE", pal.palette_rgb);
        if let Some(trns) = pal.alpha_trns {
            push_png_chunk(&mut out, b"tRNS", trns);
        }
    }

    push_png_chunk(&mut out, b"IDAT", &idat);
    push_png_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

pub fn encode_jpeg_with_options(
    rgb: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    opts: &JpegOptions,
) -> Result<Vec<u8>, GatewayError> {
    if width > u16::MAX as u32 || height > u16::MAX as u32 {
        return Err(GatewayError::unprocessable(
            "JPEG dimensions exceed maximum 65535px limit",
        ));
    }
    let mut out = Vec::new();
    let mut encoder = JpegEncoderExt::new(&mut out, quality);
    if opts.progressive {
        if opts.optimize_scans {
            encoder.set_progressive_scans(8);
        } else {
            encoder.set_progressive(true);
        }
    }
    if opts.no_subsample {
        encoder.set_sampling_factor(SamplingFactor::F_1_1);
    }
    if opts.optimize_scans || opts.trellis_quant {
        encoder.set_optimized_huffman_tables(true);
    }
    let qt = match opts.quant_table {
        1 => Some(QuantizationTableType::Flat),
        2 => Some(QuantizationTableType::CustomMsSsim),
        3 => Some(QuantizationTableType::CustomPsnrHvs),
        4 => Some(QuantizationTableType::ImageMagick),
        5 => Some(QuantizationTableType::KleinSilversteinCarney),
        6 => Some(QuantizationTableType::DentalXRays),
        7 => Some(QuantizationTableType::VisualDetectionModel),
        8 => Some(QuantizationTableType::ImprovedDetectionModel),
        _ => None,
    };
    if let Some(table) = qt {
        encoder.set_quantization_tables(table.clone(), table);
    }
    encoder
        .encode(
            rgb,
            width as u16,
            height as u16,
            jpeg_encoder::ColorType::Rgb,
        )
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    Ok(out)
}

pub fn build_webp_config(
    quality: u8,
    opts: Option<&WebpOptions>,
) -> Result<webp::WebPConfig, GatewayError> {
    let mut config = webp::WebPConfig::new()
        .map_err(|_| GatewayError::internal("Failed to initialize WebPConfig"))?;

    if let Some(o) = opts {
        match o.preset.as_deref() {
            Some("picture") => {
                config.sns_strength = 80;
                config.filter_sharpness = 4;
                config.filter_strength = 35;
                config.preprocessing &= !2;
            }
            Some("photo") => {
                config.sns_strength = 80;
                config.filter_sharpness = 3;
                config.filter_strength = 30;
                config.preprocessing |= 2;
            }
            Some("drawing") => {
                config.sns_strength = 25;
                config.filter_sharpness = 6;
                config.filter_strength = 10;
            }
            Some("icon") => {
                config.sns_strength = 0;
                config.filter_strength = 0;
            }
            Some("text") => {
                config.sns_strength = 0;
                config.filter_strength = 0;
                config.segments = 2;
            }
            _ => {}
        }
    }

    config.quality = quality as f32;
    config.alpha_compression = 1;

    if let Some(o) = opts {
        match o.mode.as_deref() {
            Some("lossless") => {
                config.lossless = 1;
                config.alpha_compression = 0;
            }
            Some("near_lossless") => {
                config.lossless = 1;
                config.near_lossless = (quality as i32).clamp(0, 100);
                config.alpha_compression = 0;
            }
            _ => {
                config.lossless = 0;
            }
        }
        if let Some(method) = o.compression {
            config.method = method.clamp(0, 6);
        }
        if o.smart_subsample {
            config.use_sharp_yuv = 1;
        }
    }

    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copyright_exif_roundtrips_through_kamadak_exif() {
        let exif_bytes =
            build_copyright_exif(Some("ACME Studio 2026"), Some("Jane Doe")).expect("exif");
        let parsed = exif::Reader::new()
            .read_raw(exif_bytes)
            .expect("read raw exif");
        assert_eq!(
            read_exif_ascii_field(&parsed, exif::Tag::Copyright).as_deref(),
            Some("ACME Studio 2026")
        );
        assert_eq!(
            read_exif_ascii_field(&parsed, exif::Tag::Artist).as_deref(),
            Some("Jane Doe")
        );
    }

    #[test]
    fn normalize_exif_orientation_patches_ifd0_tag() {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II\x2A\x00");
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&6u16.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());

        normalize_exif_orientation(&mut tiff);
        let parsed = exif::Reader::new().read_raw(tiff).expect("read raw exif");
        let orientation = parsed
            .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
            .and_then(|f| f.value.get_uint(0));
        assert_eq!(orientation, Some(1));
    }
    #[test]
    fn preserves_xmp_and_iptc_on_jpeg_png_and_webp() {
        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        let mut ihdr = [0u8; 13];
        ihdr[0..4].copy_from_slice(&1u32.to_be_bytes());
        ihdr[4..8].copy_from_slice(&1u32.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6;
        push_png_chunk(&mut png, b"IHDR", &ihdr);
        push_png_chunk(&mut png, b"IDAT", &[]);
        push_png_chunk(&mut png, b"IEND", &[]);
        let xmp = b"<x:xmpmeta xmlns:x='adobe:ns:meta/'>hello</x:xmpmeta>";
        let iptc = b"\x1c\x02\x05\x00\x03abc";
        let meta = OutputMetadata {
            xmp: Some(xmp.to_vec()),
            iptc: Some(iptc.to_vec()),
            ..Default::default()
        };
        let out_png = inject_png_metadata(&png, &meta);
        assert_eq!(
            crate::info_meta::extract_raw_xmp_xml(&out_png).as_deref(),
            Some(std::str::from_utf8(xmp).unwrap())
        );
        assert_eq!(
            crate::info_meta::extract_raw_iptc_iim(&out_png).as_deref(),
            Some(iptc.as_slice())
        );

        // Minimal JPEG SOI + SOS + EOI to exercise segment injection.
        let jpeg = vec![0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x02, 0xFF, 0xD9];
        let out_jpg = inject_jpeg_metadata(&jpeg, &meta);
        assert_eq!(
            crate::info_meta::extract_raw_xmp_xml(&out_jpg).as_deref(),
            Some(std::str::from_utf8(xmp).unwrap())
        );
        assert_eq!(
            crate::info_meta::extract_raw_iptc_iim(&out_jpg).as_deref(),
            Some(iptc.as_slice())
        );

        // Minimal WebP RIFF container to exercise IPTC-in-EXIF writeback.
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF\x00\x00\x00\x00WEBP");
        webp.extend_from_slice(b"VP8L\x00\x00\x00\x00");
        let out_webp = inject_webp_metadata(&webp, 1, 1, false, &meta);
        assert_eq!(
            crate::info_meta::extract_raw_xmp_xml(&out_webp).as_deref(),
            Some(std::str::from_utf8(xmp).unwrap())
        );
        assert_eq!(
            crate::info_meta::extract_raw_iptc_iim(&out_webp).as_deref(),
            Some(iptc.as_slice())
        );
    }
}
