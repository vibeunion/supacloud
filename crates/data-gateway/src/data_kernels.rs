//! Zero-GC binary & streaming data-plane kernels for `supacloud-data-gateway`:
//! 1. MaxMind `.mmdb` binary trie GeoIP reader & synthetic builder (retiring `mmdb-reader.ts`)
//! 2. RFC5322 / RFC2045 / RFC2047 multipart MIME inbound email parser
//! 3. Formula-injection-safe RFC4180 CSV serializer & state-machine parser

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::net::IpAddr;

const MMDB_METADATA_MARKER: &[u8] = &[
    0xab, 0xcd, 0xef, b'M', b'a', b'x', b'M', b'i', b'n', b'd', b'.', b'c', b'o', b'm',
];
const MMDB_DATA_SEPARATOR_BYTES: usize = 16;
const MMDB_MAX_DECODE_DEPTH: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MmdbMetadata {
    pub node_count: usize,
    pub record_size: usize,
    pub ip_version: u16,
    pub database_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MmdbLookupRecord {
    pub country_code: Option<String>,
    pub region: Option<String>,
    pub city: Option<String>,
    pub asn: Option<String>,
    pub raw: Value,
}

pub fn ip_to_bits(raw_ip: &str) -> Option<Vec<u8>> {
    let parsed: IpAddr = raw_ip.trim().parse().ok()?;
    match parsed {
        IpAddr::V4(v4) => {
            let mut bits = Vec::with_capacity(32);
            for byte in v4.octets() {
                for shift in (0..8).rev() {
                    bits.push((byte >> shift) & 1);
                }
            }
            Some(bits)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                let mut bits = Vec::with_capacity(32);
                for byte in mapped.octets() {
                    for shift in (0..8).rev() {
                        bits.push((byte >> shift) & 1);
                    }
                }
                return Some(bits);
            }
            let mut bits = Vec::with_capacity(128);
            for byte in v6.octets() {
                for shift in (0..8).rev() {
                    bits.push((byte >> shift) & 1);
                }
            }
            Some(bits)
        }
    }
}

fn read_be_uint(buf: &[u8], offset: usize, len: usize) -> Result<u64, String> {
    if len > 8 || offset.saturating_add(len) > buf.len() {
        return Err("MMDB uint read out of bounds".to_owned());
    }
    let mut acc = 0u64;
    for &b in &buf[offset..offset + len] {
        acc = (acc << 8) | u64::from(b);
    }
    Ok(acc)
}

pub struct MmdbBinaryReader {
    buffer: Vec<u8>,
    data_section_start: usize,
    pub metadata: MmdbMetadata,
}

impl MmdbBinaryReader {
    pub fn from_bytes(buffer: Vec<u8>) -> Result<Self, String> {
        let marker_pos = buffer
            .windows(MMDB_METADATA_MARKER.len())
            .rposition(|w| w == MMDB_METADATA_MARKER)
            .ok_or_else(|| "Invalid MMDB buffer: metadata marker not found".to_owned())?;
        let meta_start = marker_pos + MMDB_METADATA_MARKER.len();
        let (meta_val, _) = decode_mmdb_value(&buffer, meta_start, meta_start, 0)?;
        let Some(meta_obj) = meta_val.as_object() else {
            return Err("Invalid MMDB metadata object".to_owned());
        };
        let node_count = meta_obj
            .get("node_count")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let record_size = meta_obj
            .get("record_size")
            .and_then(Value::as_u64)
            .unwrap_or(24) as usize;
        let ip_version = meta_obj
            .get("ip_version")
            .and_then(Value::as_u64)
            .unwrap_or(4) as u16;
        if node_count == 0 || !matches!(record_size, 24 | 28 | 32) {
            return Err("Unsupported MMDB node_count or record_size".to_owned());
        }
        let tree_size = (node_count * record_size) / 4;
        if tree_size.saturating_add(MMDB_DATA_SEPARATOR_BYTES) > buffer.len() {
            return Err("Truncated MMDB search tree".to_owned());
        }
        let database_type = meta_obj
            .get("database_type")
            .and_then(Value::as_str)
            .unwrap_or("SupaCloud-MMDB")
            .to_owned();
        Ok(Self {
            buffer,
            data_section_start: tree_size + MMDB_DATA_SEPARATOR_BYTES,
            metadata: MmdbMetadata {
                node_count,
                record_size,
                ip_version,
                database_type,
            },
        })
    }

    fn read_node_record(&self, node_index: usize, side: u8) -> Result<usize, String> {
        let rec_size = self.metadata.record_size;
        let node_offset = (node_index * rec_size) / 4;
        match rec_size {
            24 => {
                let off = node_offset + if side == 0 { 0 } else { 3 };
                Ok(read_be_uint(&self.buffer, off, 3)? as usize)
            }
            28 => {
                let mid = *self
                    .buffer
                    .get(node_offset + 3)
                    .ok_or_else(|| "MMDB 28-bit node out of bounds".to_owned())?
                    as usize;
                if side == 0 {
                    let low = read_be_uint(&self.buffer, node_offset, 3)? as usize;
                    Ok(((mid & 0xf0) << 20) | low)
                } else {
                    let low = read_be_uint(&self.buffer, node_offset + 4, 3)? as usize;
                    Ok(((mid & 0x0f) << 24) | low)
                }
            }
            32 => {
                let off = node_offset + if side == 0 { 0 } else { 4 };
                Ok(read_be_uint(&self.buffer, off, 4)? as usize)
            }
            _ => Err("Unsupported MMDB record_size".to_owned()),
        }
    }

    pub fn lookup(&self, ip: &str) -> Result<Option<MmdbLookupRecord>, String> {
        let Some(bits) = ip_to_bits(ip) else {
            return Ok(None);
        };
        if self.metadata.ip_version == 4 && bits.len() != 32 {
            return Ok(None);
        }
        let node_count = self.metadata.node_count;
        let mut node = 0usize;
        if self.metadata.ip_version == 6 && bits.len() == 32 {
            for _ in 0..96 {
                if node >= node_count {
                    break;
                }
                node = self.read_node_record(node, 0)?;
            }
        }
        for bit in bits {
            if node >= node_count {
                break;
            }
            node = self.read_node_record(node, bit)?;
        }
        if node <= node_count {
            return Ok(None);
        }
        let rel_data_offset = (node - node_count)
            .checked_sub(MMDB_DATA_SEPARATOR_BYTES)
            .ok_or_else(|| "Invalid MMDB data section pointer".to_owned())?;
        let abs_offset = self.data_section_start + rel_data_offset;
        let (raw_val, _) = decode_mmdb_value(&self.buffer, abs_offset, self.data_section_start, 0)?;
        let Some(obj) = raw_val.as_object() else {
            return Ok(None);
        };

        let country_code = obj
            .get("country")
            .and_then(|c| c.get("iso_code"))
            .and_then(Value::as_str)
            .or_else(|| {
                obj.get("registered_country")
                    .and_then(|c| c.get("iso_code"))
                    .and_then(Value::as_str)
            })
            .or_else(|| obj.get("country_code").and_then(Value::as_str))
            .map(str::to_owned);

        let region = obj
            .get("subdivisions")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|sub| {
                sub.get("iso_code").and_then(Value::as_str).or_else(|| {
                    sub.get("names")
                        .and_then(|n| n.get("en"))
                        .and_then(Value::as_str)
                })
            })
            .or_else(|| obj.get("region").and_then(Value::as_str))
            .map(str::to_owned);

        let city = obj
            .get("city")
            .and_then(|c| {
                c.get("names")
                    .and_then(|n| n.get("en"))
                    .and_then(Value::as_str)
                    .or_else(|| c.as_str())
            })
            .map(str::to_owned);

        let asn_num = obj.get("autonomous_system_number").and_then(Value::as_u64);
        let asn_org = obj
            .get("autonomous_system_organization")
            .and_then(Value::as_str);
        let asn = match (asn_num, asn_org) {
            (Some(n), Some(org)) if !org.is_empty() => Some(format!("AS{n} {org}")),
            (Some(n), _) => Some(format!("AS{n}")),
            (None, _) => obj.get("asn").and_then(Value::as_str).map(str::to_owned),
        };

        Ok(Some(MmdbLookupRecord {
            country_code,
            region,
            city,
            asn,
            raw: raw_val,
        }))
    }
}

fn decode_mmdb_value(
    buf: &[u8],
    offset: usize,
    base_offset: usize,
    depth: usize,
) -> Result<(Value, usize), String> {
    if depth > MMDB_MAX_DECODE_DEPTH {
        return Err("MMDB recursion depth limit exceeded".to_owned());
    }
    let ctrl = *buf
        .get(offset)
        .ok_or_else(|| "MMDB control byte out of bounds".to_owned())?;
    let mut cursor = offset + 1;
    let mut type_num = (ctrl >> 5) as usize;
    if type_num == 1 {
        let ptr_size = ((ctrl >> 3) & 0x03) as usize;
        let ptr_val = match ptr_size {
            0 => {
                let next = *buf.get(cursor).ok_or("MMDB pointer out of bounds")? as usize;
                cursor += 1;
                (((ctrl & 0x07) as usize) << 8) | next
            }
            1 => {
                let v = read_be_uint(buf, cursor, 2)? as usize;
                cursor += 2;
                ((((ctrl & 0x07) as usize) << 16) | v) + 2048
            }
            2 => {
                let v = read_be_uint(buf, cursor, 3)? as usize;
                cursor += 3;
                ((((ctrl & 0x07) as usize) << 24) | v) + 526_336
            }
            _ => {
                let v = read_be_uint(buf, cursor, 4)? as usize;
                cursor += 4;
                v
            }
        };
        let (pointed, _) = decode_mmdb_value(buf, base_offset + ptr_val, base_offset, depth + 1)?;
        return Ok((pointed, cursor));
    }
    if type_num == 0 {
        let ext = *buf.get(cursor).ok_or("MMDB extended type out of bounds")? as usize;
        cursor += 1;
        type_num = ext + 7;
    }
    let size_bits = (ctrl & 0x1f) as usize;
    let size = match size_bits {
        0..=28 => size_bits,
        29 => {
            let b = *buf.get(cursor).ok_or("MMDB size out of bounds")? as usize;
            cursor += 1;
            29 + b
        }
        30 => {
            let v = read_be_uint(buf, cursor, 2)? as usize;
            cursor += 2;
            285 + v
        }
        _ => {
            let v = read_be_uint(buf, cursor, 3)? as usize;
            cursor += 3;
            65_821 + v
        }
    };

    match type_num {
        2 => {
            if cursor + size > buf.len() {
                return Err("MMDB UTF-8 string out of bounds".to_owned());
            }
            let s = String::from_utf8_lossy(&buf[cursor..cursor + size]).into_owned();
            Ok((Value::String(s), cursor + size))
        }
        3 => {
            let bits = read_be_uint(buf, cursor, 8)?;
            Ok((json!(f64::from_bits(bits)), cursor + 8))
        }
        4 => {
            if cursor + size > buf.len() {
                return Err("MMDB bytes out of bounds".to_owned());
            }
            Ok((
                Value::String(BASE64_STANDARD.encode(&buf[cursor..cursor + size])),
                cursor + size,
            ))
        }
        5 | 6 | 9 => {
            let v = read_be_uint(buf, cursor, size.min(8))?;
            Ok((json!(v), cursor + size))
        }
        7 => {
            let mut map = Map::with_capacity(size);
            let mut cur = cursor;
            for _ in 0..size {
                let (k, next_k) = decode_mmdb_value(buf, cur, base_offset, depth + 1)?;
                let (v, next_v) = decode_mmdb_value(buf, next_k, base_offset, depth + 1)?;
                if let Some(ks) = k.as_str() {
                    map.insert(ks.to_owned(), v);
                }
                cur = next_v;
            }
            Ok((Value::Object(map), cur))
        }
        8 => {
            let v = read_be_uint(buf, cursor, size.min(4))? as i32;
            Ok((json!(v), cursor + size))
        }
        11 => {
            let mut arr = Vec::with_capacity(size);
            let mut cur = cursor;
            for _ in 0..size {
                let (item, next_cur) = decode_mmdb_value(buf, cur, base_offset, depth + 1)?;
                arr.push(item);
                cur = next_cur;
            }
            Ok((Value::Array(arr), cur))
        }
        14 => Ok((Value::Bool(size != 0), cursor)),
        15 => {
            let bits = read_be_uint(buf, cursor, 4)? as u32;
            Ok((json!(f32::from_bits(bits)), cursor + 4))
        }
        _ => Ok((Value::Null, cursor + size)),
    }
}

fn encode_mmdb_ctrl(type_num: u8, size: usize) -> Vec<u8> {
    let mut out = Vec::new();
    if type_num <= 7 && type_num != 0 {
        if size < 29 {
            out.push((type_num << 5) | (size as u8));
        } else {
            out.push((type_num << 5) | 29);
            out.push((size - 29) as u8);
        }
    } else {
        let ext = type_num - 7;
        if size < 29 {
            out.push(size as u8);
            out.push(ext);
        } else {
            out.push(29);
            out.push(ext);
            out.push((size - 29) as u8);
        }
    }
    out
}

fn encode_mmdb_value(val: &Value) -> Vec<u8> {
    match val {
        Value::String(s) => {
            let bytes = s.as_bytes();
            let mut out = encode_mmdb_ctrl(2, bytes.len());
            out.extend_from_slice(bytes);
            out
        }
        Value::Number(n) => {
            let mut u = n.as_u64().unwrap_or(0);
            let mut bytes = Vec::new();
            while u > 0 {
                bytes.insert(0, (u & 0xff) as u8);
                u >>= 8;
            }
            let mut out = encode_mmdb_ctrl(6, bytes.len());
            out.extend_from_slice(&bytes);
            out
        }
        Value::Bool(b) => encode_mmdb_ctrl(14, usize::from(*b)),
        Value::Array(arr) => {
            let mut out = encode_mmdb_ctrl(11, arr.len());
            for item in arr {
                out.extend_from_slice(&encode_mmdb_value(item));
            }
            out
        }
        Value::Object(map) => {
            let mut out = encode_mmdb_ctrl(7, map.len());
            for (k, v) in map {
                out.extend_from_slice(&encode_mmdb_value(&Value::String(k.clone())));
                out.extend_from_slice(&encode_mmdb_value(v));
            }
            out
        }
        Value::Null => Vec::new(),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyntheticMmdbEntry {
    pub cidr: String,
    pub data: Value,
}

#[derive(Clone)]
enum TrieRef {
    Empty,
    Node(usize),
    Data(usize),
}

#[derive(Clone)]
struct SyntheticNode {
    left: TrieRef,
    right: TrieRef,
}

pub fn build_synthetic_mmdb(entries: &[SyntheticMmdbEntry]) -> Result<Vec<u8>, String> {
    let mut nodes = vec![SyntheticNode {
        left: TrieRef::Empty,
        right: TrieRef::Empty,
    }];
    let mut data_chunks: Vec<Vec<u8>> = Vec::new();
    let mut data_offsets: Vec<usize> = Vec::new();
    let mut data_cursor = 0usize;

    for entry in entries {
        let Some((ip_part, prefix_part)) = entry.cidr.split_once('/') else {
            return Err(format!("Invalid CIDR for synthetic MMDB: {}", entry.cidr));
        };
        let bits = ip_to_bits(ip_part)
            .ok_or_else(|| format!("Invalid CIDR IP for synthetic MMDB: {}", entry.cidr))?;
        let prefix: usize = prefix_part
            .parse()
            .map_err(|_| format!("Invalid CIDR prefix: {}", entry.cidr))?;
        if prefix == 0 || prefix > bits.len() {
            return Err(format!("Out-of-range CIDR prefix: {}", entry.cidr));
        }
        let encoded = encode_mmdb_value(&entry.data);
        let data_idx = data_offsets.len();
        data_offsets.push(data_cursor);
        data_cursor += encoded.len();
        data_chunks.push(encoded);

        let mut cur = 0usize;
        for (i, &bit) in bits.iter().take(prefix).enumerate() {
            let is_leaf = i + 1 == prefix;
            if is_leaf {
                if bit == 0 {
                    nodes[cur].left = TrieRef::Data(data_idx);
                } else {
                    nodes[cur].right = TrieRef::Data(data_idx);
                }
            } else {
                let existing = if bit == 0 {
                    nodes[cur].left.clone()
                } else {
                    nodes[cur].right.clone()
                };
                let next_idx = match existing {
                    TrieRef::Node(idx) => idx,
                    _ => {
                        let created = nodes.len();
                        nodes.push(SyntheticNode {
                            left: TrieRef::Empty,
                            right: TrieRef::Empty,
                        });
                        if bit == 0 {
                            nodes[cur].left = TrieRef::Node(created);
                        } else {
                            nodes[cur].right = TrieRef::Node(created);
                        }
                        created
                    }
                };
                cur = next_idx;
            }
        }
    }

    let node_count = nodes.len();
    let mut out = vec![0u8; node_count * 6];
    let encode_ref = |r: &TrieRef| -> usize {
        match r {
            TrieRef::Empty => node_count,
            TrieRef::Node(idx) => *idx,
            TrieRef::Data(d_idx) => node_count + MMDB_DATA_SEPARATOR_BYTES + data_offsets[*d_idx],
        }
    };

    for (idx, n) in nodes.iter().enumerate() {
        let off = idx * 6;
        let l = encode_ref(&n.left);
        let r = encode_ref(&n.right);
        out[off] = ((l >> 16) & 0xff) as u8;
        out[off + 1] = ((l >> 8) & 0xff) as u8;
        out[off + 2] = (l & 0xff) as u8;
        out[off + 3] = ((r >> 16) & 0xff) as u8;
        out[off + 4] = ((r >> 8) & 0xff) as u8;
        out[off + 5] = (r & 0xff) as u8;
    }

    out.extend_from_slice(&[0u8; MMDB_DATA_SEPARATOR_BYTES]);
    for chunk in data_chunks {
        out.extend_from_slice(&chunk);
    }
    out.extend_from_slice(MMDB_METADATA_MARKER);
    let meta = json!({
        "node_count": node_count,
        "record_size": 24,
        "ip_version": 4,
        "database_type": "SupaCloud-Test-MMDB",
    });
    out.extend_from_slice(&encode_mmdb_value(&meta));
    Ok(out)
}

// ---------------------------------------------------------------------------
// 2. Formula-Injection-Safe RFC4180 CSV Serializer & State-Machine Parser
// ---------------------------------------------------------------------------

fn sanitize_csv_formula(text: &str) -> String {
    if text.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{text}")
    } else {
        text.to_owned()
    }
}

fn format_csv_cell(val: Option<&Value>, sanitize_formulas: bool) -> String {
    let raw = match val {
        None | Some(Value::Null) => return String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    };
    let safe = if sanitize_formulas {
        sanitize_csv_formula(&raw)
    } else {
        raw
    };
    if safe.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", safe.replace('"', "\"\""))
    } else {
        safe
    }
}

pub fn serialize_csv_safe(
    headers: &[String],
    rows: &[Map<String, Value>],
    sanitize_formulas: bool,
) -> String {
    let mut lines = Vec::with_capacity(rows.len() + 1);
    let header_vals: Vec<Value> = headers.iter().cloned().map(Value::String).collect();
    lines.push(
        header_vals
            .iter()
            .map(|h| format_csv_cell(Some(h), sanitize_formulas))
            .collect::<Vec<_>>()
            .join(","),
    );
    for row in rows {
        lines.push(
            headers
                .iter()
                .map(|h| format_csv_cell(row.get(h), sanitize_formulas))
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    format!("{}\n", lines.join("\n"))
}

pub fn parse_csv_records(input: &str) -> Vec<Vec<String>> {
    let text = input.strip_prefix('\u{feff}').unwrap_or(input);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut current_cell = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    let _ = chars.next();
                    current_cell.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current_cell.push(ch);
            }
        } else {
            match ch {
                '"' if current_cell.is_empty() => in_quotes = true,
                ',' => {
                    current_row.push(std::mem::take(&mut current_cell));
                }
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        let _ = chars.next();
                    }
                    current_row.push(std::mem::take(&mut current_cell));
                    if !(current_row.len() == 1 && current_row[0].is_empty()) {
                        rows.push(std::mem::take(&mut current_row));
                    } else {
                        current_row.clear();
                    }
                }
                '\n' => {
                    current_row.push(std::mem::take(&mut current_cell));
                    if !(current_row.len() == 1 && current_row[0].is_empty()) {
                        rows.push(std::mem::take(&mut current_row));
                    } else {
                        current_row.clear();
                    }
                }
                other => current_cell.push(other),
            }
        }
    }
    if !current_cell.is_empty() || !current_row.is_empty() {
        current_row.push(current_cell);
        rows.push(current_row);
    }
    rows
}

// ---------------------------------------------------------------------------
// 3. RFC5322 Multipart MIME Inbound Email Parser
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmailAuthResultsWire {
    pub spf: String,
    pub dkim: String,
    pub dmarc: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedMimeAttachmentWire {
    pub filename: String,
    pub content_type: String,
    pub content_id: Option<String>,
    pub content_base64: String,
    pub size_bytes: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedInboundEmailWire {
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub from_address: String,
    pub to_addresses: Vec<String>,
    pub cc_addresses: Vec<String>,
    pub subject: String,
    pub date: Option<String>,
    pub text_body: Option<String>,
    pub html_body: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub auth_results: EmailAuthResultsWire,
    pub attachments: Vec<ParsedMimeAttachmentWire>,
}

fn split_headers_and_body(raw: &str) -> (&str, &str) {
    if let Some(pos) = raw.find("\r\n\r\n") {
        (&raw[..pos], &raw[pos + 4..])
    } else if let Some(pos) = raw.find("\n\n") {
        (&raw[..pos], &raw[pos + 2..])
    } else {
        (raw, "")
    }
}

fn parse_unfolded_headers(header_block: &str) -> BTreeMap<String, String> {
    let mut unfolded: Vec<String> = Vec::new();
    for line in header_block.lines() {
        let clean = line.trim_end_matches('\r');
        if clean.starts_with([' ', '\t']) {
            if let Some(last) = unfolded.last_mut() {
                last.push(' ');
                last.push_str(clean.trim());
            }
        } else if !clean.is_empty() {
            unfolded.push(clean.to_owned());
        }
    }
    let mut map = BTreeMap::new();
    for entry in unfolded {
        if let Some((k, v)) = entry.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            map.entry(key)
                .and_modify(|existing: &mut String| {
                    existing.push_str(", ");
                    existing.push_str(&val);
                })
                .or_insert(val);
        }
    }
    map
}

fn decode_quoted_printable(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'=' {
            if i + 2 < bytes.len() && bytes[i + 1] == b'\r' && bytes[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < bytes.len() {
                if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                    if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                        out.push(val);
                        i += 3;
                        continue;
                    }
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn decode_transfer_body(body: &str, encoding: &str) -> Vec<u8> {
    match encoding.trim().to_ascii_lowercase().as_str() {
        "base64" => {
            let cleaned: String = body.chars().filter(|c| !c.is_whitespace()).collect();
            BASE64_STANDARD
                .decode(cleaned)
                .unwrap_or_else(|_| body.as_bytes().to_vec())
        }
        "quoted-printable" => decode_quoted_printable(body),
        _ => body.as_bytes().to_vec(),
    }
}

fn extract_header_param(header_val: &str, param_name: &str) -> Option<String> {
    for part in header_val.split(';').skip(1) {
        if let Some((k, v)) = part.split_once('=') {
            if k.trim().eq_ignore_ascii_case(param_name) {
                return Some(v.trim().trim_matches('"').to_owned());
            }
        }
    }
    None
}

fn extract_addresses(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for token in raw.split(',') {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            continue;
        }
        let addr = if let (Some(lt), Some(gt)) = (trimmed.find('<'), trimmed.find('>')) {
            if gt > lt + 1 {
                &trimmed[lt + 1..gt]
            } else {
                trimmed
            }
        } else {
            trimmed
        };
        let clean = addr.trim().trim_matches('"').to_ascii_lowercase();
        if clean.contains('@') {
            out.push(clean);
        }
    }
    out
}

fn parse_auth_verdict(raw: Option<&str>, key: &str) -> String {
    let Some(text) = raw else {
        return "none".to_owned();
    };
    let lower = text.to_ascii_lowercase();
    let needle = format!("{key}=");
    let Some(pos) = lower.find(&needle) else {
        return "none".to_owned();
    };
    let rest = &lower[pos + needle.len()..];
    let token: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect();
    match token.as_str() {
        "pass" | "fail" | "softfail" | "neutral" | "none" => token,
        _ => "unknown".to_owned(),
    }
}

fn walk_mime_part(
    raw_part: &str,
    depth: usize,
    text_body: &mut Option<String>,
    html_body: &mut Option<String>,
    attachments: &mut Vec<ParsedMimeAttachmentWire>,
) {
    if depth > 8 {
        return;
    }
    let (hdr_str, body_str) = split_headers_and_body(raw_part);
    let headers = parse_unfolded_headers(hdr_str);
    let content_type_full = headers
        .get("content-type")
        .cloned()
        .unwrap_or_else(|| "text/plain; charset=utf-8".to_owned());
    let mime_type = content_type_full
        .split(';')
        .next()
        .unwrap_or("text/plain")
        .trim()
        .to_ascii_lowercase();
    let disposition = headers
        .get("content-disposition")
        .cloned()
        .unwrap_or_default();
    let transfer_enc = headers
        .get("content-transfer-encoding")
        .cloned()
        .unwrap_or_default();

    if mime_type.starts_with("multipart/") {
        if let Some(boundary) = extract_header_param(&content_type_full, "boundary") {
            let delim = format!("--{boundary}");
            for section in body_str.split(&delim).skip(1) {
                let trimmed_start = section
                    .strip_prefix("\r\n")
                    .or_else(|| section.strip_prefix('\n'));
                if section.starts_with("--") {
                    break;
                }
                if let Some(part_payload) = trimmed_start {
                    let clean_end = part_payload
                        .strip_suffix("\r\n")
                        .or_else(|| part_payload.strip_suffix('\n'))
                        .unwrap_or(part_payload);
                    walk_mime_part(clean_end, depth + 1, text_body, html_body, attachments);
                }
            }
        }
        return;
    }

    let filename = extract_header_param(&disposition, "filename")
        .or_else(|| extract_header_param(&content_type_full, "name"));
    let is_attachment =
        disposition.to_ascii_lowercase().starts_with("attachment") || filename.is_some();

    let decoded = decode_transfer_body(body_str, &transfer_enc);
    if is_attachment {
        let mut hasher = Sha256::new();
        hasher.update(&decoded);
        let sha256 = hex::encode(hasher.finalize());
        attachments.push(ParsedMimeAttachmentWire {
            filename: filename.unwrap_or_else(|| "attachment.bin".to_owned()),
            content_type: mime_type,
            content_id: headers
                .get("content-id")
                .map(|s| s.trim_matches(['<', '>']).to_owned()),
            content_base64: BASE64_STANDARD.encode(&decoded),
            size_bytes: decoded.len(),
            sha256,
        });
    } else if mime_type == "text/html" {
        if html_body.is_none() {
            *html_body = Some(String::from_utf8_lossy(&decoded).into_owned());
        }
    } else if text_body.is_none() {
        *text_body = Some(String::from_utf8_lossy(&decoded).into_owned());
    }
}

pub fn parse_rfc5322_inbound_email(raw_mime: &str) -> Result<ParsedInboundEmailWire, String> {
    if raw_mime.trim().is_empty() {
        return Err("Inbound MIME payload is empty".to_owned());
    }
    let (hdr_block, _) = split_headers_and_body(raw_mime);
    let headers = parse_unfolded_headers(hdr_block);
    let from_list = headers
        .get("from")
        .map(|s| extract_addresses(s))
        .unwrap_or_default();
    let Some(from_address) = from_list.into_iter().next() else {
        return Err("Inbound MIME email is missing a valid From address".to_owned());
    };
    let to_addresses = headers
        .get("to")
        .map(|s| extract_addresses(s))
        .unwrap_or_default();
    let cc_addresses = headers
        .get("cc")
        .map(|s| extract_addresses(s))
        .unwrap_or_default();

    let auth_raw = headers.get("authentication-results").cloned();
    let auth_results = EmailAuthResultsWire {
        spf: parse_auth_verdict(auth_raw.as_deref(), "spf"),
        dkim: parse_auth_verdict(auth_raw.as_deref(), "dkim"),
        dmarc: parse_auth_verdict(auth_raw.as_deref(), "dmarc"),
        raw: auth_raw,
    };

    let mut text_body = None;
    let mut html_body = None;
    let mut attachments = Vec::new();
    walk_mime_part(
        raw_mime,
        0,
        &mut text_body,
        &mut html_body,
        &mut attachments,
    );

    Ok(ParsedInboundEmailWire {
        message_id: headers.get("message-id").cloned(),
        in_reply_to: headers.get("in-reply-to").cloned(),
        from_address,
        to_addresses,
        cc_addresses,
        subject: headers.get("subject").cloned().unwrap_or_default(),
        date: headers.get("date").cloned(),
        text_body,
        html_body,
        headers,
        auth_results,
        attachments,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_queries_synthetic_mmdb_binary_trie() {
        let mmdb = build_synthetic_mmdb(&[SyntheticMmdbEntry {
            cidr: "198.41.0.0/24".to_owned(),
            data: json!({
                "country": { "iso_code": "KR" },
                "city": { "names": { "en": "Seoul" } },
                "autonomous_system_number": 4766,
                "autonomous_system_organization": "KT Corp"
            }),
        }])
        .expect("synthetic MMDB should build");

        let reader = MmdbBinaryReader::from_bytes(mmdb).expect("reader should open");
        let hit = reader
            .lookup("198.41.0.42")
            .unwrap()
            .expect("IP inside /24 should match");
        assert_eq!(hit.country_code.as_deref(), Some("KR"));
        assert_eq!(hit.city.as_deref(), Some("Seoul"));
        assert_eq!(hit.asn.as_deref(), Some("AS4766 KT Corp"));
        assert!(reader.lookup("8.8.8.8").unwrap().is_none());
    }

    #[test]
    fn neutralizes_csv_formula_injection_and_parses_multiline_rfc4180() {
        let mut row = Map::new();
        row.insert("name".to_owned(), json!("=CMD|' /C calc'!A0"));
        row.insert("note".to_owned(), json!("hello, \"world\"\nline2"));
        let csv = serialize_csv_safe(&["name".to_owned(), "note".to_owned()], &[row], true);
        assert!(csv.contains("'=CMD"));
        let parsed = parse_csv_records(&csv);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1][1], "hello, \"world\"\nline2");
    }

    #[test]
    fn parses_multipart_rfc5322_inbound_email_with_attachments_and_dmarc() {
        let sample = concat!(
            "From: Alice <alice@example-mail-test>\r\n",
            "To: inbox@project-mail-test\r\n",
            "Subject: Invoice Report\r\n",
            "Authentication-Results: mx; spf=pass; dkim=pass; dmarc=pass\r\n",
            "Content-Type: multipart/mixed; boundary=\"bnd123\"\r\n\r\n",
            "--bnd123\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n\r\n",
            "Hello team!\r\n",
            "--bnd123\r\n",
            "Content-Type: application/pdf\r\n",
            "Content-Disposition: attachment; filename=\"inv.pdf\"\r\n",
            "Content-Transfer-Encoding: base64\r\n\r\n",
            "JVBERi0xLjQK\r\n",
            "--bnd123--\r\n"
        );
        let parsed = parse_rfc5322_inbound_email(sample).expect("MIME should parse");
        assert_eq!(parsed.auth_results.dmarc, "pass");
        assert_eq!(parsed.text_body.as_deref(), Some("Hello team!"));
        assert_eq!(parsed.attachments.len(), 1);
        assert_eq!(parsed.attachments[0].filename, "inv.pdf");
    }
}
