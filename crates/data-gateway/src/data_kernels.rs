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
use std::fmt::Write as _;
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

/// Stack-only bit-register representation eliminating per-query `Vec<u8>` heap allocations.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum IpBits {
    V4(u32),
    V6(u128),
}

impl IpBits {
    #[inline]
    fn from_ip_for_tree(ip: IpAddr, tree_ip_version: u16) -> Option<Self> {
        match ip {
            IpAddr::V4(v4) => {
                let word = u32::from(v4);
                if tree_ip_version == 4 {
                    Some(Self::V4(word))
                } else {
                    // MaxMind IPv6 trees map IPv4 addresses beneath 96 leading zero bits.
                    Some(Self::V6(u128::from(word)))
                }
            }
            IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    let word = u32::from(mapped);
                    return if tree_ip_version == 4 {
                        Some(Self::V4(word))
                    } else {
                        Some(Self::V6(u128::from(word)))
                    };
                }
                if tree_ip_version == 4 {
                    None
                } else {
                    Some(Self::V6(u128::from(v6)))
                }
            }
        }
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum MmdbRecordSize {
    Bits24,
    Bits28,
    Bits32,
}

impl MmdbRecordSize {
    #[inline]
    const fn from_bits(bits: usize) -> Option<Self> {
        match bits {
            24 => Some(Self::Bits24),
            28 => Some(Self::Bits28),
            32 => Some(Self::Bits32),
            _ => None,
        }
    }

    #[inline]
    const fn node_byte_width(self) -> usize {
        match self {
            Self::Bits24 => 6,
            Self::Bits28 => 7,
            Self::Bits32 => 8,
        }
    }
}

/// Compatibility helper used by offline synthetic MMDB builders.
pub fn ip_to_bits(raw_ip: &str) -> Option<Vec<u8>> {
    let parsed: IpAddr = raw_ip.trim().parse().ok()?;
    match parsed {
        IpAddr::V4(v4) => {
            let word = u32::from(v4);
            Some((0..32u32).rev().map(|s| ((word >> s) & 1) as u8).collect())
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                let word = u32::from(mapped);
                return Some((0..32u32).rev().map(|s| ((word >> s) & 1) as u8).collect());
            }
            let word = u128::from(v6);
            Some((0..128u32).rev().map(|s| ((word >> s) & 1) as u8).collect())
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
    tree_byte_len: usize,
    data_section_start: usize,
    record_size_kind: MmdbRecordSize,
    pub metadata: MmdbMetadata,
}

impl MmdbBinaryReader {
    pub fn from_bytes(buffer: Vec<u8>) -> Result<Self, String> {
        let marker_pos = buffer
            .windows(MMDB_METADATA_MARKER.len())
            .rposition(|w| w == MMDB_METADATA_MARKER)
            .ok_or_else(|| "Invalid MMDB buffer: metadata marker not found".to_owned())?;
        let meta_start = marker_pos + MMDB_METADATA_MARKER.len();
        let mut meta_budget = 4_096usize;
        let (meta_val, _) =
            decode_mmdb_value(&buffer, meta_start, meta_start, 0, &mut meta_budget)?;
        let Some(meta_obj) = meta_val.as_object() else {
            return Err("Invalid MMDB metadata object".to_owned());
        };
        let node_count_u64 = meta_obj
            .get("node_count")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let node_count = usize::try_from(node_count_u64)
            .map_err(|_| "MMDB node_count overflows usize".to_owned())?;
        let record_size = meta_obj
            .get("record_size")
            .and_then(Value::as_u64)
            .unwrap_or(24) as usize;
        let ip_version = meta_obj
            .get("ip_version")
            .and_then(Value::as_u64)
            .unwrap_or(4) as u16;
        let Some(record_size_kind) = MmdbRecordSize::from_bits(record_size) else {
            return Err("Unsupported MMDB node_count or record_size".to_owned());
        };
        if node_count == 0 || !matches!(ip_version, 4 | 6) {
            return Err("Unsupported MMDB node_count or ip_version".to_owned());
        }
        // Pre-validate the search tree byte span once so hot-loop chunk indexing has zero bounds overhead.
        let tree_byte_len = node_count
            .checked_mul(record_size_kind.node_byte_width())
            .ok_or_else(|| "MMDB search tree byte size overflow".to_owned())?;
        let data_section_start = tree_byte_len
            .checked_add(MMDB_DATA_SEPARATOR_BYTES)
            .ok_or_else(|| "MMDB data section offset overflow".to_owned())?;
        if data_section_start > marker_pos || data_section_start > buffer.len() {
            return Err("Truncated MMDB search tree".to_owned());
        }
        let database_type = meta_obj
            .get("database_type")
            .and_then(Value::as_str)
            .unwrap_or("SupaCloud-MMDB")
            .to_owned();
        Ok(Self {
            buffer,
            tree_byte_len,
            data_section_start,
            record_size_kind,
            metadata: MmdbMetadata {
                node_count,
                record_size,
                ip_version,
                database_type,
            },
        })
    }

    /// Traverses the pre-sliced MMDB binary trie in registers without per-hop heap allocations
    /// or inner `record_size` match / dynamic buffer bounds checks.
    #[inline]
    fn traverse_to_data_offset(&self, bits: IpBits) -> Result<Option<usize>, String> {
        let tree_slice = &self.buffer[..self.tree_byte_len];
        let node_count = self.metadata.node_count;
        let mut node = 0usize;

        macro_rules! walk_chunks {
            ($chunk_len:literal, $decode_pair:expr) => {{
                let (nodes, _remainder) = tree_slice.as_chunks::<$chunk_len>();
                debug_assert_eq!(nodes.len(), node_count);
                match bits {
                    IpBits::V4(word) => {
                        for shift in (0..32u32).rev() {
                            let Some(rec) = nodes.get(node) else {
                                break;
                            };
                            let (left, right) = $decode_pair(rec);
                            node = if ((word >> shift) & 1) == 0 {
                                left
                            } else {
                                right
                            };
                        }
                    }
                    IpBits::V6(word) => {
                        for shift in (0..128u32).rev() {
                            let Some(rec) = nodes.get(node) else {
                                break;
                            };
                            let (left, right) = $decode_pair(rec);
                            node = if ((word >> shift) & 1) == 0 {
                                left
                            } else {
                                right
                            };
                        }
                    }
                }
            }};
        }

        match self.record_size_kind {
            MmdbRecordSize::Bits24 => {
                walk_chunks!(6, |c: &[u8; 6]| {
                    let left = ((c[0] as usize) << 16) | ((c[1] as usize) << 8) | (c[2] as usize);
                    let right = ((c[3] as usize) << 16) | ((c[4] as usize) << 8) | (c[5] as usize);
                    (left, right)
                });
            }
            MmdbRecordSize::Bits28 => {
                walk_chunks!(7, |c: &[u8; 7]| {
                    let mid = c[3] as usize;
                    let left = ((mid & 0xf0) << 20)
                        | ((c[0] as usize) << 16)
                        | ((c[1] as usize) << 8)
                        | (c[2] as usize);
                    let right = ((mid & 0x0f) << 24)
                        | ((c[4] as usize) << 16)
                        | ((c[5] as usize) << 8)
                        | (c[6] as usize);
                    (left, right)
                });
            }
            MmdbRecordSize::Bits32 => {
                walk_chunks!(8, |c: &[u8; 8]| {
                    let left = u32::from_be_bytes([c[0], c[1], c[2], c[3]]) as usize;
                    let right = u32::from_be_bytes([c[4], c[5], c[6], c[7]]) as usize;
                    (left, right)
                });
            }
        }

        if node <= node_count {
            return Ok(None);
        }
        let rel_data_offset = (node - node_count)
            .checked_sub(MMDB_DATA_SEPARATOR_BYTES)
            .ok_or_else(|| "Invalid MMDB data section pointer".to_owned())?;
        let abs_offset = self
            .data_section_start
            .checked_add(rel_data_offset)
            .ok_or_else(|| "MMDB data pointer overflow".to_owned())?;
        if abs_offset >= self.buffer.len() {
            return Err("MMDB data pointer out of bounds".to_owned());
        }
        Ok(Some(abs_offset))
    }

    pub fn lookup_ip(&self, parsed_ip: IpAddr) -> Result<Option<MmdbLookupRecord>, String> {
        let Some(bits) = IpBits::from_ip_for_tree(parsed_ip, self.metadata.ip_version) else {
            return Ok(None);
        };
        let Some(abs_offset) = self.traverse_to_data_offset(bits)? else {
            return Ok(None);
        };
        let mut node_budget = 4_096usize;
        let (raw_val, _) = decode_mmdb_value(
            &self.buffer,
            abs_offset,
            self.data_section_start,
            0,
            &mut node_budget,
        )?;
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

    pub fn lookup(&self, ip: &str) -> Result<Option<MmdbLookupRecord>, String> {
        let Ok(parsed_ip) = ip.trim().parse::<IpAddr>() else {
            return Ok(None);
        };
        self.lookup_ip(parsed_ip)
    }
}

fn decode_mmdb_value(
    buf: &[u8],
    offset: usize,
    base_offset: usize,
    depth: usize,
    remaining_nodes: &mut usize,
) -> Result<(Value, usize), String> {
    if *remaining_nodes == 0 {
        return Err("MMDB decoded value node budget exceeded".to_owned());
    }
    *remaining_nodes -= 1;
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
        let target = base_offset
            .checked_add(ptr_val)
            .ok_or_else(|| "MMDB pointer target overflow".to_owned())?;
        let (pointed, _) =
            decode_mmdb_value(buf, target, base_offset, depth + 1, remaining_nodes)?;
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
            let end = cursor
                .checked_add(size)
                .ok_or_else(|| "MMDB UTF-8 string length overflow".to_owned())?;
            if end > buf.len() {
                return Err("MMDB UTF-8 string out of bounds".to_owned());
            }
            let s = String::from_utf8_lossy(&buf[cursor..end]).into_owned();
            Ok((Value::String(s), end))
        }
        3 => {
            let bits = read_be_uint(buf, cursor, 8)?;
            Ok((json!(f64::from_bits(bits)), cursor + 8))
        }
        4 => {
            let end = cursor
                .checked_add(size)
                .ok_or_else(|| "MMDB bytes length overflow".to_owned())?;
            if end > buf.len() {
                return Err("MMDB bytes out of bounds".to_owned());
            }
            Ok((
                Value::String(BASE64_STANDARD.encode(&buf[cursor..end])),
                end,
            ))
        }
        5 | 6 | 9 => {
            let v = read_be_uint(buf, cursor, size.min(8))?;
            Ok((json!(v), cursor + size))
        }
        7 => {
            let mut map = Map::with_capacity(size.min(256));
            let mut cur = cursor;
            for _ in 0..size {
                let (k, next_k) =
                    decode_mmdb_value(buf, cur, base_offset, depth + 1, remaining_nodes)?;
                let (v, next_v) =
                    decode_mmdb_value(buf, next_k, base_offset, depth + 1, remaining_nodes)?;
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
            let mut arr = Vec::with_capacity(size.min(256));
            let mut cur = cursor;
            for _ in 0..size {
                let (item, next_cur) =
                    decode_mmdb_value(buf, cur, base_offset, depth + 1, remaining_nodes)?;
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
                let key_bytes = k.as_bytes();
                out.extend_from_slice(&encode_mmdb_ctrl(2, key_bytes.len()));
                out.extend_from_slice(key_bytes);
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
    build_synthetic_mmdb_with_options(entries, 24, 4)
}

pub fn build_synthetic_mmdb_with_options(
    entries: &[SyntheticMmdbEntry],
    record_size: usize,
    ip_version: u16,
) -> Result<Vec<u8>, String> {
    let Some(rec_kind) = MmdbRecordSize::from_bits(record_size) else {
        return Err(format!(
            "Unsupported synthetic MMDB record_size: {record_size}"
        ));
    };
    if !matches!(ip_version, 4 | 6) {
        return Err(format!(
            "Unsupported synthetic MMDB ip_version: {ip_version}"
        ));
    }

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
        let parsed_ip: IpAddr = ip_part
            .trim()
            .parse()
            .map_err(|_| format!("Invalid CIDR IP for synthetic MMDB: {}", entry.cidr))?;
        let raw_prefix: usize = prefix_part
            .parse()
            .map_err(|_| format!("Invalid CIDR prefix: {}", entry.cidr))?;

        let (bits_vec, effective_prefix): (Vec<u8>, usize) = match (parsed_ip, ip_version) {
            (IpAddr::V4(v4), 4) => {
                if raw_prefix == 0 || raw_prefix > 32 {
                    return Err(format!("Out-of-range CIDR prefix: {}", entry.cidr));
                }
                let word = u32::from(v4);
                (
                    (0..32u32).rev().map(|s| ((word >> s) & 1) as u8).collect(),
                    raw_prefix,
                )
            }
            (IpAddr::V4(v4), 6) => {
                if raw_prefix == 0 || raw_prefix > 32 {
                    return Err(format!("Out-of-range CIDR prefix: {}", entry.cidr));
                }
                let word = u128::from(u32::from(v4));
                (
                    (0..128u32).rev().map(|s| ((word >> s) & 1) as u8).collect(),
                    96 + raw_prefix,
                )
            }
            (IpAddr::V6(v6), 6) => {
                if raw_prefix == 0 || raw_prefix > 128 {
                    return Err(format!("Out-of-range CIDR prefix: {}", entry.cidr));
                }
                let word = u128::from(v6);
                (
                    (0..128u32).rev().map(|s| ((word >> s) & 1) as u8).collect(),
                    raw_prefix,
                )
            }
            (IpAddr::V6(_), 4) => {
                return Err(format!(
                    "IPv6 CIDR cannot be inserted into IPv4 MMDB: {}",
                    entry.cidr
                ));
            }
            (_, other) => {
                return Err(format!(
                    "Unsupported MMDB IP version {other} for CIDR: {}",
                    entry.cidr
                ));
            }
        };

        let encoded = encode_mmdb_value(&entry.data);
        let data_idx = data_offsets.len();
        data_offsets.push(data_cursor);
        data_cursor += encoded.len();
        data_chunks.push(encoded);

        let mut cur = 0usize;
        for (i, &bit) in bits_vec.iter().take(effective_prefix).enumerate() {
            let is_leaf = i + 1 == effective_prefix;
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
    let width = rec_kind.node_byte_width();
    let mut out = vec![0u8; node_count * width];
    let encode_ref = |r: &TrieRef| -> usize {
        match r {
            TrieRef::Empty => node_count,
            TrieRef::Node(idx) => *idx,
            TrieRef::Data(d_idx) => node_count + MMDB_DATA_SEPARATOR_BYTES + data_offsets[*d_idx],
        }
    };

    for (idx, n) in nodes.iter().enumerate() {
        let off = idx * width;
        let l = encode_ref(&n.left);
        let r = encode_ref(&n.right);
        match rec_kind {
            MmdbRecordSize::Bits24 => {
                out[off] = ((l >> 16) & 0xff) as u8;
                out[off + 1] = ((l >> 8) & 0xff) as u8;
                out[off + 2] = (l & 0xff) as u8;
                out[off + 3] = ((r >> 16) & 0xff) as u8;
                out[off + 4] = ((r >> 8) & 0xff) as u8;
                out[off + 5] = (r & 0xff) as u8;
            }
            MmdbRecordSize::Bits28 => {
                out[off] = ((l >> 16) & 0xff) as u8;
                out[off + 1] = ((l >> 8) & 0xff) as u8;
                out[off + 2] = (l & 0xff) as u8;
                out[off + 3] = ((((l >> 24) & 0x0f) << 4) | ((r >> 24) & 0x0f)) as u8;
                out[off + 4] = ((r >> 16) & 0xff) as u8;
                out[off + 5] = ((r >> 8) & 0xff) as u8;
                out[off + 6] = (r & 0xff) as u8;
            }
            MmdbRecordSize::Bits32 => {
                out[off..off + 4].copy_from_slice(&(l as u32).to_be_bytes());
                out[off + 4..off + 8].copy_from_slice(&(r as u32).to_be_bytes());
            }
        }
    }

    out.extend_from_slice(&[0u8; MMDB_DATA_SEPARATOR_BYTES]);
    for chunk in data_chunks {
        out.extend_from_slice(&chunk);
    }
    out.extend_from_slice(MMDB_METADATA_MARKER);
    let meta = json!({
        "node_count": node_count,
        "record_size": record_size,
        "ip_version": ip_version,
        "database_type": "SupaCloud-Test-MMDB",
    });
    out.extend_from_slice(&encode_mmdb_value(&meta));
    Ok(out)
}

// ---------------------------------------------------------------------------
// 2. Formula-Injection-Safe RFC4180 CSV Serializer & State-Machine Parser
// ---------------------------------------------------------------------------

#[inline]
fn starts_with_csv_formula_trigger(raw: &str) -> bool {
    raw.starts_with(['=', '+', '-', '@', '\t', '\r'])
}

/// Streams a single RFC4180 cell directly into `out` without per-cell `String` clones or `.replace()`.
fn write_escaped_csv_str(out: &mut String, raw: &str, sanitize_formulas: bool) {
    let prefix_apostrophe = sanitize_formulas && starts_with_csv_formula_trigger(raw);
    let has_csv_special = raw
        .bytes()
        .any(|b| matches!(b, b',' | b'"' | b'\r' | b'\n'));

    if !has_csv_special {
        if prefix_apostrophe {
            out.push('\'');
        }
        out.push_str(raw);
        return;
    }

    out.push('"');
    if prefix_apostrophe {
        out.push('\'');
    }
    let mut rest = raw;
    while let Some(q_pos) = rest.find('"') {
        out.push_str(&rest[..q_pos]);
        out.push_str("\"\"");
        rest = &rest[q_pos + 1..];
    }
    out.push_str(rest);
    out.push('"');
}

fn write_csv_cell_into(
    out: &mut String,
    val: Option<&Value>,
    sanitize_formulas: bool,
    json_scratch: &mut String,
) {
    match val {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) => write_escaped_csv_str(out, s, sanitize_formulas),
        Some(Value::Bool(b)) => out.push_str(if *b { "true" } else { "false" }),
        Some(Value::Number(n)) => {
            json_scratch.clear();
            let _ = write!(json_scratch, "{n}");
            write_escaped_csv_str(out, json_scratch, sanitize_formulas);
        }
        Some(other) => {
            if let Ok(serialized) = serde_json::to_string(other) {
                write_escaped_csv_str(out, &serialized, sanitize_formulas);
            }
        }
    }
}

pub fn serialize_csv_safe(
    headers: &[String],
    rows: &[Map<String, Value>],
    sanitize_formulas: bool,
) -> String {
    let estimated_cap = rows
        .len()
        .saturating_add(1)
        .saturating_mul(headers.len().max(1))
        .saturating_mul(16);
    let mut out = String::with_capacity(estimated_cap);
    let mut num_scratch = String::with_capacity(32);

    for (col_idx, header) in headers.iter().enumerate() {
        if col_idx > 0 {
            out.push(',');
        }
        write_escaped_csv_str(&mut out, header, sanitize_formulas);
    }
    out.push('\n');

    for row in rows {
        for (col_idx, header) in headers.iter().enumerate() {
            if col_idx > 0 {
                out.push(',');
            }
            write_csv_cell_into(
                &mut out,
                row.get(header),
                sanitize_formulas,
                &mut num_scratch,
            );
        }
        out.push('\n');
    }
    out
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
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    let mut active_key: Option<String> = None;

    for raw_line in header_block.lines() {
        let clean = raw_line.trim_end_matches('\r');
        if clean.starts_with([' ', '\t']) {
            if let Some(ref key) = active_key {
                if let Some(existing) = map.get_mut(key) {
                    existing.push(' ');
                    existing.push_str(clean.trim());
                }
            }
        } else if let Some((k, v)) = clean.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            map.entry(key.clone())
                .and_modify(|existing: &mut String| {
                    existing.push_str(", ");
                    existing.push_str(val);
                })
                .or_insert_with(|| val.to_owned());
            active_key = Some(key);
        }
    }
    map
}

fn decode_quoted_printable_into(input: &[u8], out: &mut Vec<u8>) {
    out.clear();
    out.reserve(input.len());
    let mut i = 0usize;
    while i < input.len() {
        if input[i] == b'=' {
            if i + 2 < input.len() && input[i + 1] == b'\r' && input[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < input.len() && input[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < input.len() {
                if let Ok(hex_str) = std::str::from_utf8(&input[i + 1..i + 3]) {
                    if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                        out.push(val);
                        i += 3;
                        continue;
                    }
                }
            }
        }
        out.push(input[i]);
        i += 1;
    }
}

/// Decodes `base64` or `quoted-printable` transfer bodies using reusable byte scratch buffers,
/// avoiding multi-MB `body.chars().filter(...).collect::<String>()` copies.
fn decode_transfer_body_slice<'a>(
    body: &'a str,
    encoding: &str,
    compact_b64_scratch: &mut Vec<u8>,
    decoded_scratch: &'a mut Vec<u8>,
) -> &'a [u8] {
    let enc = encoding.trim();
    if enc.eq_ignore_ascii_case("base64") {
        compact_b64_scratch.clear();
        compact_b64_scratch.reserve(body.len());
        for &b in body.as_bytes() {
            if !b.is_ascii_whitespace() {
                compact_b64_scratch.push(b);
            }
        }
        decoded_scratch.clear();
        if BASE64_STANDARD
            .decode_vec(compact_b64_scratch, decoded_scratch)
            .is_ok()
        {
            return decoded_scratch.as_slice();
        }
        return body.as_bytes();
    }
    if enc.eq_ignore_ascii_case("quoted-printable") {
        decode_quoted_printable_into(body.as_bytes(), decoded_scratch);
        return decoded_scratch.as_slice();
    }
    body.as_bytes()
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

#[inline]
fn has_attachment_disposition_prefix(disposition: &str) -> bool {
    let trimmed = disposition.trim_start();
    trimmed.len() >= 10 && trimmed.as_bytes()[..10].eq_ignore_ascii_case(b"attachment")
}

#[allow(clippy::too_many_arguments)]
fn walk_mime_part_with_parsed_headers(
    headers: &BTreeMap<String, String>,
    body_str: &str,
    depth: usize,
    compact_b64_scratch: &mut Vec<u8>,
    decoded_scratch: &mut Vec<u8>,
    text_body: &mut Option<String>,
    html_body: &mut Option<String>,
    attachments: &mut Vec<ParsedMimeAttachmentWire>,
) {
    if depth > 8 {
        return;
    }
    let content_type_full = headers
        .get("content-type")
        .map(String::as_str)
        .unwrap_or("text/plain; charset=utf-8");
    let mime_type = content_type_full
        .split(';')
        .next()
        .unwrap_or("text/plain")
        .trim()
        .to_ascii_lowercase();
    let disposition = headers
        .get("content-disposition")
        .map(String::as_str)
        .unwrap_or("");
    let transfer_enc = headers
        .get("content-transfer-encoding")
        .map(String::as_str)
        .unwrap_or("");

    if mime_type.starts_with("multipart/") {
        if let Some(boundary) = extract_header_param(content_type_full, "boundary") {
            let delim = format!("--{boundary}");
            for section in body_str.split(&delim).skip(1) {
                if section.starts_with("--") {
                    break;
                }
                let trimmed_start = section
                    .strip_prefix("\r\n")
                    .or_else(|| section.strip_prefix('\n'));
                if let Some(part_payload) = trimmed_start {
                    let clean_end = part_payload
                        .strip_suffix("\r\n")
                        .or_else(|| part_payload.strip_suffix('\n'))
                        .unwrap_or(part_payload);
                    let (sub_hdr_str, sub_body_str) = split_headers_and_body(clean_end);
                    let sub_headers = parse_unfolded_headers(sub_hdr_str);
                    walk_mime_part_with_parsed_headers(
                        &sub_headers,
                        sub_body_str,
                        depth + 1,
                        compact_b64_scratch,
                        decoded_scratch,
                        text_body,
                        html_body,
                        attachments,
                    );
                }
            }
        }
        return;
    }

    let filename = extract_header_param(disposition, "filename")
        .or_else(|| extract_header_param(content_type_full, "name"));
    let is_attachment = has_attachment_disposition_prefix(disposition) || filename.is_some();

    let decoded =
        decode_transfer_body_slice(body_str, transfer_enc, compact_b64_scratch, decoded_scratch);
    if is_attachment {
        let mut hasher = Sha256::new();
        hasher.update(decoded);
        let sha256 = hex::encode(hasher.finalize());
        attachments.push(ParsedMimeAttachmentWire {
            filename: filename.unwrap_or_else(|| "attachment.bin".to_owned()),
            content_type: mime_type,
            content_id: headers
                .get("content-id")
                .map(|s| s.trim_matches(['<', '>']).to_owned()),
            content_base64: BASE64_STANDARD.encode(decoded),
            size_bytes: decoded.len(),
            sha256,
        });
    } else if mime_type == "text/html" {
        if html_body.is_none() {
            *html_body = Some(String::from_utf8_lossy(decoded).into_owned());
        }
    } else if text_body.is_none() {
        *text_body = Some(String::from_utf8_lossy(decoded).into_owned());
    }
}

pub fn parse_rfc5322_inbound_email(raw_mime: &str) -> Result<ParsedInboundEmailWire, String> {
    if raw_mime.trim().is_empty() {
        return Err("Inbound MIME payload is empty".to_owned());
    }
    // Parse root headers once and reuse them directly for top-level MIME traversal.
    let (hdr_block, root_body) = split_headers_and_body(raw_mime);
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
    let mut compact_b64_scratch = Vec::new();
    let mut decoded_scratch = Vec::new();
    walk_mime_part_with_parsed_headers(
        &headers,
        root_body,
        0,
        &mut compact_b64_scratch,
        &mut decoded_scratch,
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
    fn builds_and_queries_synthetic_mmdb_binary_trie_across_24_28_32_bit_and_ipv6_trees() {
        for rec_size in [24usize, 28, 32] {
            let mmdb = build_synthetic_mmdb_with_options(
                &[SyntheticMmdbEntry {
                    cidr: "198.41.0.0/24".to_owned(),
                    data: json!({
                        "country": { "iso_code": "KR" },
                        "city": { "names": { "en": "Seoul" } },
                        "autonomous_system_number": 4766,
                        "autonomous_system_organization": "KT Corp"
                    }),
                }],
                rec_size,
                4,
            )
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
            // IPv6 query against an IPv4-only tree must cleanly return None
            assert!(reader.lookup("2001:4860:4860::8888").unwrap().is_none());
        }

        // Verify IPv6 MMDB tree serving both native IPv6 and IPv4 / IPv4-mapped lookups
        let ipv6_mmdb = build_synthetic_mmdb_with_options(
            &[
                SyntheticMmdbEntry {
                    cidr: "2001:db8:abcd::/48".to_owned(),
                    data: json!({ "country": { "iso_code": "JP" } }),
                },
                SyntheticMmdbEntry {
                    cidr: "203.0.113.0/24".to_owned(),
                    data: json!({ "country": { "iso_code": "SG" } }),
                },
            ],
            28,
            6,
        )
        .expect("IPv6 synthetic MMDB should build");
        let v6_reader = MmdbBinaryReader::from_bytes(ipv6_mmdb).expect("IPv6 reader should open");
        assert_eq!(
            v6_reader
                .lookup("2001:db8:abcd::1")
                .unwrap()
                .and_then(|r| r.country_code)
                .as_deref(),
            Some("JP")
        );
        assert_eq!(
            v6_reader
                .lookup("203.0.113.9")
                .unwrap()
                .and_then(|r| r.country_code)
                .as_deref(),
            Some("SG")
        );
        assert_eq!(
            v6_reader
                .lookup("::ffff:203.0.113.9")
                .unwrap()
                .and_then(|r| r.country_code)
                .as_deref(),
            Some("SG")
        );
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
