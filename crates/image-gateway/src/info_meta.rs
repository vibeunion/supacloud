use std::f64::consts::PI;
use std::io::Read;

use flate2::read::ZlibDecoder;

use crate::animation::looks_like_webp;

const BASE83_ALPHABET: &[u8; 83] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

fn encode_base83(value: u64, length: usize, out: &mut String) {
    let mut chars = [b'0'; 8];
    let len = length.min(chars.len());
    for i in (0..len).rev() {
        let pow = 83u64.pow((len - 1 - i) as u32);
        let digit = ((value / pow) % 83) as usize;
        chars[i] = BASE83_ALPHABET[digit];
    }
    for &b in &chars[..len] {
        out.push(b as char);
    }
}

fn srgb_to_linear_lut() -> [f64; 256] {
    let mut lut = [0.0f64; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        let v = i as f64 / 255.0;
        *slot = if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        };
    }
    lut
}

fn linear_to_srgb_u8(val: f64) -> u8 {
    let v = val.clamp(0.0, 1.0);
    if v <= 0.0031308 {
        (v * 12.92 * 255.0 + 0.5).clamp(0.0, 255.0) as u8
    } else {
        ((1.055 * v.powf(1.0 / 2.4) - 0.055) * 255.0 + 0.5).clamp(0.0, 255.0) as u8
    }
}

fn sign_pow(val: f64, exp: f64) -> f64 {
    val.abs().powf(exp).copysign(val)
}

pub fn encode_blurhash(
    rgba: &[u8],
    width: u32,
    height: u32,
    x_components: u32,
    y_components: u32,
) -> String {
    let cx = x_components.clamp(1, 9) as usize;
    let cy = y_components.clamp(1, 9) as usize;
    if width == 0 || height == 0 || rgba.len() < (width as usize) * (height as usize) * 4 {
        return "L00000fQfQfQfQfQfQfQfQfQfQfQ".to_string();
    }

    let sample_w = (width as usize).min(64);
    let sample_h = (height as usize).min(64);
    let lut = srgb_to_linear_lut();

    let mut linear = Vec::with_capacity(sample_w * sample_h);
    for sy in 0..sample_h {
        let src_y = ((sy as f64 + 0.5) * height as f64 / sample_h as f64)
            .floor()
            .clamp(0.0, (height - 1) as f64) as usize;
        for sx in 0..sample_w {
            let src_x = ((sx as f64 + 0.5) * width as f64 / sample_w as f64)
                .floor()
                .clamp(0.0, (width - 1) as f64) as usize;
            let idx = (src_y * (width as usize) + src_x) * 4;
            linear.push([
                lut[rgba[idx] as usize],
                lut[rgba[idx + 1] as usize],
                lut[rgba[idx + 2] as usize],
            ]);
        }
    }

    let cos_x: Vec<Vec<f64>> = (0..cx)
        .map(|i| {
            (0..sample_w)
                .map(|x| (PI * (i as f64) * (x as f64) / sample_w as f64).cos())
                .collect()
        })
        .collect();
    let cos_y: Vec<Vec<f64>> = (0..cy)
        .map(|j| {
            (0..sample_h)
                .map(|y| (PI * (j as f64) * (y as f64) / sample_h as f64).cos())
                .collect()
        })
        .collect();

    let norm_base = 1.0 / (sample_w * sample_h) as f64;
    let mut factors = Vec::with_capacity(cx * cy);
    for (j, cy_row) in cos_y.iter().enumerate() {
        for (i, cx_row) in cos_x.iter().enumerate() {
            let scale = if i == 0 && j == 0 {
                norm_base
            } else {
                2.0 * norm_base
            };
            let mut sum = [0.0f64; 3];
            for (y, &cy_val) in cy_row.iter().enumerate() {
                let row = y * sample_w;
                for (x, &cx_val) in cx_row.iter().enumerate() {
                    let basis = cx_val * cy_val;
                    let px = linear[row + x];
                    sum[0] += basis * px[0];
                    sum[1] += basis * px[1];
                    sum[2] += basis * px[2];
                }
            }
            factors.push([sum[0] * scale, sum[1] * scale, sum[2] * scale]);
        }
    }

    let dc = factors[0];
    let ac = &factors[1..];
    let mut out = String::with_capacity(4 + 2 * cx * cy);

    let size_flag = ((cx - 1) + (cy - 1) * 9) as u64;
    encode_base83(size_flag, 1, &mut out);

    let (quant_max, real_max) = if ac.is_empty() {
        (0u64, 1.0f64)
    } else {
        let max_val = ac
            .iter()
            .flat_map(|c| c.iter())
            .fold(0.0f64, |acc, &v| acc.max(v.abs()));
        let q = ((max_val * 166.0 - 0.5).floor() as i64).clamp(0, 82) as u64;
        (q, (q as f64 + 1.0) / 166.0)
    };
    encode_base83(quant_max, 1, &mut out);

    let dc_val = ((linear_to_srgb_u8(dc[0]) as u64) << 16)
        | ((linear_to_srgb_u8(dc[1]) as u64) << 8)
        | (linear_to_srgb_u8(dc[2]) as u64);
    encode_base83(dc_val, 4, &mut out);

    for comp in ac {
        let qr =
            ((sign_pow(comp[0] / real_max, 0.5) * 9.0 + 9.5).floor() as i64).clamp(0, 18) as u64;
        let qg =
            ((sign_pow(comp[1] / real_max, 0.5) * 9.0 + 9.5).floor() as i64).clamp(0, 18) as u64;
        let qb =
            ((sign_pow(comp[2] / real_max, 0.5) * 9.0 + 9.5).floor() as i64).clamp(0, 18) as u64;
        encode_base83(qr * 19 * 19 + qg * 19 + qb, 2, &mut out);
    }

    out
}

fn unescape_xml(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
}

fn strip_xml_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    unescape_xml(out.trim())
}

pub(crate) fn extract_raw_xmp_xml(input: &[u8]) -> Option<String> {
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
            const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
            if marker == 0xE1 && payload.starts_with(XMP_PREFIX) {
                return Some(String::from_utf8_lossy(&payload[XMP_PREFIX.len()..]).into_owned());
            }
            pos += seg_len;
        }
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
            if chunk_type == b"iTXt" {
                let data = &input[data_start..data_end];
                if let Some(nul) = data.iter().position(|&b| b == 0) {
                    if &data[..nul] == b"XML:com.adobe.xmp" && nul + 3 < data.len() {
                        let comp_flag = data[nul + 1];
                        let rest = &data[nul + 3..];
                        if let Some(lang_nul) = rest.iter().position(|&b| b == 0) {
                            let rest = &rest[lang_nul + 1..];
                            if let Some(trans_nul) = rest.iter().position(|&b| b == 0) {
                                let text_bytes = &rest[trans_nul + 1..];
                                if comp_flag == 1 {
                                    let decoder = ZlibDecoder::new(text_bytes);
                                    let mut decompressed = Vec::new();
                                    if decoder
                                        .take(4 * 1024 * 1024)
                                        .read_to_end(&mut decompressed)
                                        .is_ok()
                                    {
                                        return Some(
                                            String::from_utf8_lossy(&decompressed).into_owned(),
                                        );
                                    }
                                } else {
                                    return Some(String::from_utf8_lossy(text_bytes).into_owned());
                                }
                            }
                        }
                    }
                }
            }
            if chunk_type == b"IEND" {
                break;
            }
            pos = data_end + 4;
        }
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
            if tag == b"XMP " {
                return Some(String::from_utf8_lossy(&input[data_start..data_end]).into_owned());
            }
            pos = data_end.saturating_add(size & 1);
        }
    }

    let head = &input[..input.len().min(2 * 1024 * 1024)];
    let text = String::from_utf8_lossy(head);
    for (start_pat, end_pat) in [("<x:xmpmeta", "</x:xmpmeta>"), ("<rdf:RDF", "</rdf:RDF>")] {
        if let Some(s) = text.find(start_pat) {
            if let Some(rel_e) = text[s..].find(end_pat) {
                return Some(text[s..s + rel_e + end_pat.len()].to_string());
            }
        }
    }
    None
}

fn parse_xml_attributes(attrs_str: &str, out: &mut serde_json::Map<String, serde_json::Value>) {
    let bytes = attrs_str.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let name = attrs_str[name_start..i].trim();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            i += 1;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'"' && bytes[i] != b'\'') {
            continue;
        }
        let quote = bytes[i];
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = unescape_xml(attrs_str[val_start..i].trim());
        if i < bytes.len() {
            i += 1;
        }
        if !name.is_empty()
            && !name.starts_with("xmlns")
            && name != "rdf:about"
            && name != "rdf:parseType"
            && !val.is_empty()
        {
            out.insert(name.to_string(), serde_json::Value::String(val));
        }
    }
}

fn parse_rdf_li_items(inner: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut rest = inner;
    while let Some(open) = rest.find("<rdf:li") {
        let after = &rest[open + "<rdf:li".len()..];
        let Some(gt) = after.find('>') else {
            break;
        };
        let body_start = open + "<rdf:li".len() + gt + 1;
        let Some(close_rel) = rest[body_start..].find("</rdf:li>") else {
            break;
        };
        let text = strip_xml_tags(&rest[body_start..body_start + close_rel]);
        if !text.is_empty() {
            items.push(text);
        }
        rest = &rest[body_start + close_rel + "</rdf:li>".len()..];
    }
    items
}

pub fn extract_xmp_json(input: &[u8]) -> Option<serde_json::Value> {
    let xml = extract_raw_xmp_xml(input)?;
    let mut map = serde_json::Map::new();

    let mut search = xml.as_str();
    while let Some(desc_idx) = search.find("<rdf:Description") {
        let after = &search[desc_idx + "<rdf:Description".len()..];
        let Some(gt_rel) = after.find('>') else {
            break;
        };
        let tag_header = &after[..gt_rel];
        let self_closing = tag_header.ends_with('/');
        parse_xml_attributes(tag_header.trim_end_matches('/'), &mut map);

        if self_closing {
            search = &after[gt_rel + 1..];
            continue;
        }

        let body_start = desc_idx + "<rdf:Description".len() + gt_rel + 1;
        let Some(close_rel) = search[body_start..].find("</rdf:Description>") else {
            search = &after[gt_rel + 1..];
            continue;
        };
        let mut body = &search[body_start..body_start + close_rel];
        while let Some(lt) = body.find('<') {
            body = &body[lt..];
            if body.starts_with("</") || body.starts_with("<!--") || body.starts_with("<?") {
                if let Some(gt) = body.find('>') {
                    body = &body[gt + 1..];
                    continue;
                }
                break;
            }
            let Some(gt) = body.find('>') else {
                break;
            };
            let open_tag = &body[1..gt];
            let tag_name = open_tag
                .split(|c: char| c.is_ascii_whitespace() || c == '/')
                .next()
                .unwrap_or("");
            if tag_name.is_empty() {
                body = &body[gt + 1..];
                continue;
            }
            if open_tag.ends_with('/') {
                body = &body[gt + 1..];
                continue;
            }
            let close_pat = format!("</{tag_name}>");
            if let Some(close_idx) = body[gt + 1..].find(&close_pat) {
                let inner = &body[gt + 1..gt + 1 + close_idx];
                if inner.contains("<rdf:Alt") {
                    if let Some(first) = parse_rdf_li_items(inner).into_iter().next() {
                        map.insert(tag_name.to_string(), serde_json::Value::String(first));
                    }
                } else if inner.contains("<rdf:Bag") || inner.contains("<rdf:Seq") {
                    let items = parse_rdf_li_items(inner);
                    if !items.is_empty() {
                        map.insert(
                            tag_name.to_string(),
                            serde_json::Value::Array(
                                items.into_iter().map(serde_json::Value::String).collect(),
                            ),
                        );
                    }
                } else {
                    let text = strip_xml_tags(inner);
                    if !text.is_empty() {
                        map.insert(tag_name.to_string(), serde_json::Value::String(text));
                    }
                }
                body = &body[gt + 1 + close_idx + close_pat.len()..];
            } else {
                body = &body[gt + 1..];
            }
        }

        search = &search[body_start + close_rel + "</rdf:Description>".len()..];
    }

    (!map.is_empty()).then_some(serde_json::Value::Object(map))
}

fn iptc_tag_name(dataset: u8) -> Option<(&'static str, bool)> {
    match dataset {
        5 => Some(("ObjectName", false)),
        15 => Some(("Category", false)),
        20 => Some(("SupplementalCategories", true)),
        25 => Some(("Keywords", true)),
        40 => Some(("SpecialInstructions", false)),
        55 => Some(("DateCreated", false)),
        60 => Some(("TimeCreated", false)),
        65 => Some(("OriginatingProgram", false)),
        80 => Some(("Byline", false)),
        85 => Some(("BylineTitle", false)),
        90 => Some(("City", false)),
        92 => Some(("Sublocation", false)),
        95 => Some(("ProvinceState", false)),
        100 => Some(("CountryCode", false)),
        101 => Some(("Country", false)),
        103 => Some(("OriginalTransmissionReference", false)),
        105 => Some(("Headline", false)),
        110 => Some(("Credit", false)),
        115 => Some(("Source", false)),
        116 => Some(("CopyrightNotice", false)),
        120 => Some(("Caption", false)),
        122 => Some(("WriterEditor", false)),
        _ => None,
    }
}

pub(crate) fn extract_jpeg_iptc_iim(input: &[u8]) -> Option<Vec<u8>> {
    if input.len() < 4 || input[0] != 0xFF || input[1] != 0xD8 {
        return None;
    }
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
        const PS_PREFIX: &[u8] = b"Photoshop 3.0\0";
        if marker == 0xED && payload.starts_with(PS_PREFIX) {
            let mut rpos = PS_PREFIX.len();
            while rpos + 12 <= payload.len() {
                if &payload[rpos..rpos + 4] != b"8BIM" {
                    break;
                }
                let res_id = u16::from_be_bytes([payload[rpos + 4], payload[rpos + 5]]);
                let name_len = payload[rpos + 6] as usize;
                let mut padded_name = 1 + name_len;
                if !padded_name.is_multiple_of(2) {
                    padded_name += 1;
                }
                let size_off = rpos + 6 + padded_name;
                if size_off + 4 > payload.len() {
                    break;
                }
                let data_size = u32::from_be_bytes([
                    payload[size_off],
                    payload[size_off + 1],
                    payload[size_off + 2],
                    payload[size_off + 3],
                ]) as usize;
                let data_start = size_off + 4;
                let Some(data_end) = data_start.checked_add(data_size) else {
                    break;
                };
                if data_end > payload.len() {
                    break;
                }
                if res_id == 0x0404 {
                    return Some(payload[data_start..data_end].to_vec());
                }
                rpos = data_end + (data_size & 1);
            }
        }
        pos += seg_len;
    }
    None
}

pub(crate) fn extract_tiff_iptc_iim(input: &[u8]) -> Option<Vec<u8>> {
    if input.len() < 8 {
        return None;
    }
    let little = if input.starts_with(b"II\x2A\x00") {
        true
    } else if input.starts_with(b"MM\x00\x2A") {
        false
    } else {
        return None;
    };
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

    let ifd0 = read_u32(&input[4..8]) as usize;
    if ifd0 + 2 > input.len() {
        return None;
    }
    let count = read_u16(&input[ifd0..ifd0 + 2]) as usize;
    for i in 0..count {
        let entry = ifd0 + 2 + i * 12;
        if entry + 12 > input.len() {
            break;
        }
        let tag = read_u16(&input[entry..entry + 2]);
        let ftype = read_u16(&input[entry + 2..entry + 4]);
        let vcount = read_u32(&input[entry + 4..entry + 8]) as usize;
        if tag == 0x83BB && vcount > 0 {
            let elem_bytes = match ftype {
                1 | 2 | 7 => 1usize,
                4 => 4usize,
                _ => 1usize,
            };
            let total_bytes = vcount.saturating_mul(elem_bytes);
            if total_bytes <= 4 {
                let start = entry + 8;
                if start + total_bytes <= input.len() {
                    return Some(input[start..start + total_bytes].to_vec());
                }
            } else {
                let off = read_u32(&input[entry + 8..entry + 12]) as usize;
                if off.saturating_add(total_bytes) <= input.len() {
                    return Some(input[off..off + total_bytes].to_vec());
                }
            }
        }
    }
    None
}

pub(crate) fn extract_png_raw_iptc_iim(input: &[u8]) -> Option<Vec<u8>> {
    if !input.starts_with(&PNG_SIG) {
        return None;
    }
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
        if chunk_type == b"tEXt" || chunk_type == b"zTXt" {
            let data = &input[data_start..data_end];
            if let Some(nul) = data.iter().position(|&b| b == 0) {
                if &data[..nul] == b"Raw profile type iptc" {
                    let raw = if chunk_type == b"tEXt" {
                        String::from_utf8_lossy(&data[nul + 1..]).into_owned()
                    } else if nul + 2 < data.len() {
                        let dec = ZlibDecoder::new(&data[nul + 2..]);
                        let mut buf = Vec::new();
                        let _ = dec.take(1024 * 1024).read_to_end(&mut buf);
                        String::from_utf8_lossy(&buf).into_owned()
                    } else {
                        String::new()
                    };
                    let mut lines = raw.lines().filter(|l| !l.trim().is_empty());
                    let _header = lines.next();
                    let _len = lines.next();
                    let hex_str: String = lines
                        .flat_map(|l| l.chars())
                        .filter(|c| c.is_ascii_hexdigit())
                        .collect();
                    if let Ok(decoded) = hex::decode(&hex_str) {
                        return (!decoded.is_empty()).then_some(decoded);
                    }
                }
            }
        }
        if chunk_type == b"IEND" {
            break;
        }
        pos = data_end + 4;
    }
    None
}

pub(crate) fn extract_webp_iptc_iim(input: &[u8]) -> Option<Vec<u8>> {
    if !looks_like_webp(input) {
        return None;
    }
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
        let data_end = data_start.checked_add(size)?;
        if data_end > input.len() {
            break;
        }
        if tag == b"EXIF" {
            if let Some(iim) = extract_tiff_iptc_iim(&input[data_start..data_end]) {
                return Some(iim);
            }
            if input[data_start..data_end].starts_with(b"Exif\0\0") {
                if let Some(iim) = extract_tiff_iptc_iim(&input[data_start + 6..data_end]) {
                    return Some(iim);
                }
            }
        }
        pos = data_end.saturating_add(size & 1);
    }
    None
}

pub(crate) fn extract_raw_iptc_iim(input: &[u8]) -> Option<Vec<u8>> {
    extract_jpeg_iptc_iim(input)
        .or_else(|| extract_tiff_iptc_iim(input))
        .or_else(|| extract_png_raw_iptc_iim(input))
        .or_else(|| extract_webp_iptc_iim(input))
}

pub fn extract_iptc_json(input: &[u8]) -> Option<serde_json::Value> {
    let iim = extract_jpeg_iptc_iim(input)
        .or_else(|| extract_tiff_iptc_iim(input))
        .or_else(|| extract_png_raw_iptc_iim(input))
        .or_else(|| extract_webp_iptc_iim(input))?;

    let mut map = serde_json::Map::new();
    let mut pos = 0usize;
    while pos + 5 <= iim.len() {
        if iim[pos] != 0x1C {
            pos += 1;
            continue;
        }
        let record = iim[pos + 1];
        let dataset = iim[pos + 2];
        let raw_len = u16::from_be_bytes([iim[pos + 3], iim[pos + 4]]) as usize;
        let (data_start, len) = if (raw_len & 0x8000) == 0 {
            (pos + 5, raw_len)
        } else {
            let ext_bytes = raw_len & 0x7FFF;
            if ext_bytes == 0 || ext_bytes > 4 || pos + 5 + ext_bytes > iim.len() {
                break;
            }
            let mut ext_len = 0usize;
            for &b in &iim[pos + 5..pos + 5 + ext_bytes] {
                ext_len = (ext_len << 8) | (b as usize);
            }
            (pos + 5 + ext_bytes, ext_len)
        };
        let Some(data_end) = data_start.checked_add(len) else {
            break;
        };
        if data_end > iim.len() {
            break;
        }
        if record == 2 {
            if let Some((name, repeatable)) = iptc_tag_name(dataset) {
                let value = String::from_utf8_lossy(&iim[data_start..data_end])
                    .trim_matches('\0')
                    .trim()
                    .to_string();
                if !value.is_empty() {
                    if repeatable {
                        let entry = map
                            .entry(name.to_string())
                            .or_insert_with(|| serde_json::Value::Array(Vec::new()));
                        if let Some(arr) = entry.as_array_mut() {
                            arr.push(serde_json::Value::String(value));
                        }
                    } else if let Some(existing) = map.get_mut(name) {
                        if let Some(arr) = existing.as_array_mut() {
                            arr.push(serde_json::Value::String(value));
                        } else if let Some(prev) = existing.as_str() {
                            let prev_owned = prev.to_string();
                            *existing = serde_json::Value::Array(vec![
                                serde_json::Value::String(prev_owned),
                                serde_json::Value::String(value),
                            ]);
                        }
                    } else {
                        map.insert(name.to_string(), serde_json::Value::String(value));
                    }
                }
            }
        }
        pos = data_end;
    }

    (!map.is_empty()).then_some(serde_json::Value::Object(map))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_blurhash_produces_expected_length_and_black_vector() {
        let black = vec![0u8, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];
        let hash = encode_blurhash(&black, 2, 2, 4, 3);
        assert_eq!(hash.len(), 4 + 2 * 4 * 3);
        assert!(hash.bytes().all(|b| BASE83_ALPHABET.contains(&b)));
        assert_eq!(hash, "L00000fQfQfQfQfQfQfQfQfQfQfQ");

        let hash5 = encode_blurhash(&black, 2, 2, 5, 2);
        assert_eq!(hash5.len(), 4 + 2 * 5 * 2);
    }

    #[test]
    fn extract_xmp_json_parses_jpeg_app1_png_itxt_and_webp_chunk() {
        let xmp_xml = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"><rdf:Description xmp:CreatorTool="SupaCloud" dc:rights="ACME"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Sunset</rdf:li></rdf:Alt></dc:title><dc:subject><rdf:Bag><rdf:li>nature</rdf:li><rdf:li>sky</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>"#;

        let mut jpg = vec![0xFF, 0xD8];
        let mut payload = b"http://ns.adobe.com/xap/1.0/\0".to_vec();
        payload.extend_from_slice(xmp_xml.as_bytes());
        jpg.extend_from_slice(&[0xFF, 0xE1]);
        jpg.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        jpg.extend_from_slice(&payload);
        jpg.extend_from_slice(&[0xFF, 0xD9]);

        let parsed_jpg = extract_xmp_json(&jpg).expect("jpeg xmp");
        assert_eq!(parsed_jpg["xmp:CreatorTool"], "SupaCloud");
        assert_eq!(parsed_jpg["dc:rights"], "ACME");
        assert_eq!(parsed_jpg["dc:title"], "Sunset");
        assert_eq!(
            parsed_jpg["dc:subject"],
            serde_json::json!(["nature", "sky"])
        );

        let mut png = PNG_SIG.to_vec();
        let mut itxt = b"XML:com.adobe.xmp\0\0\0\0\0".to_vec();
        itxt.extend_from_slice(xmp_xml.as_bytes());
        png.extend_from_slice(&(itxt.len() as u32).to_be_bytes());
        png.extend_from_slice(b"iTXt");
        png.extend_from_slice(&itxt);
        png.extend_from_slice(&[0u8; 4]);
        let parsed_png = extract_xmp_json(&png).expect("png xmp");
        assert_eq!(parsed_png["dc:title"], "Sunset");

        let mut webp = b"RIFF\0\0\0\0WEBP".to_vec();
        webp.extend_from_slice(b"XMP ");
        webp.extend_from_slice(&(xmp_xml.len() as u32).to_le_bytes());
        webp.extend_from_slice(xmp_xml.as_bytes());
        if !xmp_xml.len().is_multiple_of(2) {
            webp.push(0);
        }
        let rsz = (webp.len() - 8) as u32;
        webp[4..8].copy_from_slice(&rsz.to_le_bytes());
        let parsed_webp = extract_xmp_json(&webp).expect("webp xmp");
        assert_eq!(parsed_webp["xmp:CreatorTool"], "SupaCloud");
    }

    #[test]
    fn extract_iptc_json_parses_jpeg_app13_8bim() {
        let mut iim = Vec::new();
        for (tag, val) in [
            (105u8, "Hero Title"),
            (80, "Jane Doe"),
            (116, "Copyright 2026"),
            (25, "rust"),
            (25, "cloud"),
        ] {
            iim.push(0x1C);
            iim.push(2);
            iim.push(tag);
            iim.extend_from_slice(&(val.len() as u16).to_be_bytes());
            iim.extend_from_slice(val.as_bytes());
        }

        let mut app13 = b"Photoshop 3.0\0".to_vec();
        app13.extend_from_slice(b"8BIM");
        app13.extend_from_slice(&0x0404u16.to_be_bytes());
        app13.extend_from_slice(&[0, 0]);
        app13.extend_from_slice(&(iim.len() as u32).to_be_bytes());
        app13.extend_from_slice(&iim);
        if !iim.len().is_multiple_of(2) {
            app13.push(0);
        }

        let mut jpg = vec![0xFF, 0xD8, 0xFF, 0xED];
        jpg.extend_from_slice(&((app13.len() + 2) as u16).to_be_bytes());
        jpg.extend_from_slice(&app13);
        jpg.extend_from_slice(&[0xFF, 0xD9]);

        let iptc = extract_iptc_json(&jpg).expect("jpeg iptc");
        assert_eq!(iptc["Headline"], "Hero Title");
        assert_eq!(iptc["Byline"], "Jane Doe");
        assert_eq!(iptc["CopyrightNotice"], "Copyright 2026");
        assert_eq!(iptc["Keywords"], serde_json::json!(["rust", "cloud"]));
    }
}
