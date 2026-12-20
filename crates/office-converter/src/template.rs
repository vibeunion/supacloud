//! Unified OpenXML (`docx` / `xlsx` / `pptx`) XML template rendering core.
//!
//! Provides a single source of truth for placeholder discovery, XML escaping,
//! and split-run (`<w:t>`) coalescing previously duplicated between
//! `packages/worker/src/openxml-template.ts` and
//! `packages/supacloud-js/src/office/openxml-template.ts`.

use std::collections::BTreeMap;

/// Escapes special characters for safe insertion inside XML text nodes.
pub fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c == '\t' || c == '\n' || c == '\r' || c >= ' ' => out.push(c),
            _ => {}
        }
    }
    out
}

/// Flattens XML tags out of a text slice to inspect logical text content.
fn strip_xml_tags(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut in_tag = false;
    for ch in xml.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

/// Extracts unique `{{placeholder}}` token names from an OOXML XML fragment,
/// including placeholders split across adjacent `<w:t>` / `<a:t>` runs.
pub fn extract_placeholders(xml: &str) -> Vec<String> {
    let logical = strip_xml_tags(xml);
    let mut tokens = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel_start) = logical[cursor..].find("{{") {
        let start = cursor + rel_start + 2;
        let Some(rel_end) = logical[start..].find("}}") else {
            break;
        };
        let name = logical[start..start + rel_end].trim();
        if !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
            && !tokens.iter().any(|existing: &String| existing == name)
        {
            tokens.push(name.to_owned());
        }
        cursor = start + rel_end + 2;
    }
    tokens
}

/// Behavior when a template placeholder has no matching entry in `values`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MissingPlaceholderPolicy {
    KeepToken,
    ReplaceEmpty,
}

/// Renders `{{key}}` placeholders inside an XML fragment with proper XML escaping.
///
/// Handles both contiguous tokens (`<w:t>{{name}}</w:t>`) and Word/PowerPoint
/// split-run tokens (`<w:t>{{</w:t></w:r><w:r><w:t>name</w:t></w:r><w:r><w:t>}}</w:t>`)
/// by placing the escaped replacement at the start of the token and clearing
/// spanned inner text runs without breaking surrounding XML structure.
pub fn render_xml_template(
    xml: &str,
    values: &BTreeMap<String, String>,
    policy: MissingPlaceholderPolicy,
) -> String {
    let bytes = xml.as_bytes();
    let mut text_spans: Vec<(usize, usize, usize)> = Vec::new(); // (byte_start, byte_end, char_count)
    let mut logical = String::new();

    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            while i < bytes.len() && bytes[i] != b'>' {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i] != b'<' {
            i += 1;
        }
        if start < i {
            let chunk = &xml[start..i];
            text_spans.push((start, i, logical.len()));
            logical.push_str(chunk);
        }
    }

    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel_start) = logical[cursor..].find("{{") {
        let token_start = cursor + rel_start;
        let Some(rel_end) = logical[token_start + 2..].find("}}") else {
            break;
        };
        let token_end = token_start + 2 + rel_end + 2;
        let key = logical[token_start + 2..token_start + 2 + rel_end].trim();

        let replacement = match values.get(key) {
            Some(v) => escape_xml_text(v),
            None => match policy {
                MissingPlaceholderPolicy::KeepToken => {
                    cursor = token_end;
                    continue;
                }
                MissingPlaceholderPolicy::ReplaceEmpty => String::new(),
            },
        };

        let mut first_written = false;
        for &(span_start, span_end, logical_start) in &text_spans {
            let span_len = span_end - span_start;
            let logical_end = logical_start + span_len;
            if logical_end <= token_start || logical_start >= token_end {
                continue;
            }
            let local_start = token_start.saturating_sub(logical_start);
            let local_end = (token_end - logical_start).min(span_len);
            let abs_start = span_start + local_start;
            let abs_end = span_start + local_end;
            if !first_written {
                replacements.push((abs_start, abs_end, replacement.clone()));
                first_written = true;
            } else {
                replacements.push((abs_start, abs_end, String::new()));
            }
        }
        cursor = token_end;
    }

    if replacements.is_empty() {
        return xml.to_owned();
    }

    let mut output = String::with_capacity(xml.len() + 64);
    let mut last = 0usize;
    for (start, end, text) in replacements {
        output.push_str(&xml[last..start]);
        output.push_str(&text);
        last = end;
    }
    output.push_str(&xml[last..]);
    output
}

/// Serializes a slice of strings as a compact JSON array (`["a","b"]`).
pub fn serialize_json_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push('"');
        for ch in item.chars() {
            match ch {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => {
                    out.push_str(&format!("\\u{:04x}", c as u32));
                }
                c => out.push(c),
            }
        }
        out.push('"');
    }
    out.push(']');
    out
}

fn parse_json_string(input: &[u8], mut i: usize) -> Result<(String, usize), String> {
    if i >= input.len() || input[i] != b'"' {
        return Err("expected JSON string".to_string());
    }
    i += 1;
    let start_raw = i;
    let mut out = Vec::new();
    let mut has_escape = false;
    while i < input.len() {
        match input[i] {
            b'"' => {
                if !has_escape {
                    let s = std::str::from_utf8(&input[start_raw..i])
                        .map_err(|e| format!("invalid UTF-8 in JSON string: {e}"))?;
                    return Ok((s.to_owned(), i + 1));
                }
                let s = String::from_utf8(out)
                    .map_err(|e| format!("invalid UTF-8 in escaped JSON string: {e}"))?;
                return Ok((s, i + 1));
            }
            b'\\' => {
                if !has_escape {
                    out.extend_from_slice(&input[start_raw..i]);
                    has_escape = true;
                }
                i += 1;
                if i >= input.len() {
                    return Err("unterminated JSON escape".to_string());
                }
                match input[i] {
                    b'"' => out.push(b'"'),
                    b'\\' => out.push(b'\\'),
                    b'/' => out.push(b'/'),
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'b' => out.push(0x08),
                    b'f' => out.push(0x0C),
                    b'u' => {
                        if i + 4 >= input.len() {
                            return Err("incomplete \\uXXXX escape".to_string());
                        }
                        let hex_str = std::str::from_utf8(&input[i + 1..i + 5])
                            .map_err(|_| "invalid unicode escape".to_string())?;
                        let code = u32::from_str_radix(hex_str, 16)
                            .map_err(|_| "invalid unicode hex".to_string())?;
                        let ch = char::from_u32(code)
                            .ok_or_else(|| "invalid unicode scalar".to_string())?;
                        let mut buf = [0u8; 4];
                        out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                        i += 4;
                    }
                    _ => return Err("unsupported JSON escape".to_string()),
                }
                i += 1;
            }
            b => {
                if has_escape {
                    out.push(b);
                }
                i += 1;
            }
        }
    }
    Err("unterminated JSON string".to_string())
}

fn skip_ws(input: &[u8], mut i: usize) -> usize {
    while i < input.len() && matches!(input[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    i
}

/// Parses a flat JSON object (`{"key": "str" | 123 | true | null}`) into a `BTreeMap<String, String>`.
pub fn parse_flat_json_values(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let bytes = raw.as_bytes();
    let mut i = skip_ws(bytes, 0);
    if i >= bytes.len() || bytes[i] != b'{' {
        return Err("values JSON must be an object".to_string());
    }
    i = skip_ws(bytes, i + 1);
    let mut map = BTreeMap::new();
    if i < bytes.len() && bytes[i] == b'}' {
        i = skip_ws(bytes, i + 1);
        if i != bytes.len() {
            return Err("trailing characters after JSON object".to_string());
        }
        return Ok(map);
    }
    loop {
        let (key, next) = parse_json_string(bytes, i)?;
        i = skip_ws(bytes, next);
        if i >= bytes.len() || bytes[i] != b':' {
            return Err("expected ':' after object key".to_string());
        }
        i = skip_ws(bytes, i + 1);
        if i >= bytes.len() {
            return Err("unexpected end of JSON value".to_string());
        }
        let val = if bytes[i] == b'"' {
            let (s, next_val) = parse_json_string(bytes, i)?;
            i = next_val;
            s
        } else if bytes[i..].starts_with(b"null") {
            i += 4;
            String::new()
        } else if bytes[i..].starts_with(b"true") {
            i += 4;
            "true".to_owned()
        } else if bytes[i..].starts_with(b"false") {
            i += 5;
            "false".to_owned()
        } else if bytes[i] == b'-' || bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && !matches!(bytes[i], b',' | b'}' | b' ' | b'\t' | b'\n' | b'\r')
            {
                i += 1;
            }
            let num_str = std::str::from_utf8(&bytes[start..i])
                .map_err(|_| "invalid JSON number".to_string())?;
            let _: f64 = num_str
                .parse()
                .map_err(|_| format!("invalid JSON number: {num_str}"))?;
            num_str.to_owned()
        } else {
            return Err(
                "values JSON values must be strings, numbers, booleans, or null".to_string(),
            );
        };
        map.insert(key, val);
        i = skip_ws(bytes, i);
        if i < bytes.len() && bytes[i] == b',' {
            i = skip_ws(bytes, i + 1);
            continue;
        }
        if i < bytes.len() && bytes[i] == b'}' {
            i = skip_ws(bytes, i + 1);
            if i != bytes.len() {
                return Err("trailing characters after JSON object".to_string());
            }
            return Ok(map);
        }
        return Err("expected ',' or '}' in JSON object".to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_and_renders_split_word_runs_with_xml_escaping() {
        let xml = r#"<w:p><w:r><w:t>{{</w:t></w:r><w:r><w:t>company.name</w:t></w:r><w:r><w:t>}} &amp; {{amount}}</w:t></w:r></w:p>"#;
        let tokens = extract_placeholders(xml);
        assert_eq!(tokens, vec!["company.name", "amount"]);

        let mut values = BTreeMap::new();
        values.insert("company.name".to_owned(), "A & B <Co>".to_owned());
        values.insert("amount".to_owned(), "128.50".to_owned());

        let rendered = render_xml_template(xml, &values, MissingPlaceholderPolicy::KeepToken);
        assert!(rendered.contains("A &amp; B &lt;Co&gt;"));
        assert!(rendered.contains("128.50"));
        assert!(!rendered.contains("{{"));
        assert!(rendered.starts_with("<w:p>") && rendered.ends_with("</w:p>"));
    }

    #[test]
    fn missing_placeholder_policy_is_respected() {
        let xml = "<w:t>Hello {{name}} ({{missing}})</w:t>";
        let mut values = BTreeMap::new();
        values.insert("name".to_owned(), "SupaCloud".to_owned());

        let kept = render_xml_template(xml, &values, MissingPlaceholderPolicy::KeepToken);
        assert_eq!(kept, "<w:t>Hello SupaCloud ({{missing}})</w:t>");

        let stripped = render_xml_template(xml, &values, MissingPlaceholderPolicy::ReplaceEmpty);
        assert_eq!(stripped, "<w:t>Hello SupaCloud ()</w:t>");
    }
}
