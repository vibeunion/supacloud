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
    // serde_json 负责全部转义（含控制字符与非 BMP 字符），不再手写。
    serde_json::to_string(items).unwrap_or_else(|_| "[]".to_owned())
}

/// Parses a flat JSON object (`{"key": "str" | 123 | true | null}`) into a `BTreeMap<String, String>`.
///
/// 使用 serde_json 解析：正确处理代理对（surrogate pair）、重复键与严格语法校验。
pub fn parse_flat_json_values(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("invalid values JSON: {e}"))?;
    let serde_json::Value::Object(object) = value else {
        return Err("values JSON must be an object".to_string());
    };
    let mut map = BTreeMap::new();
    for (key, value) in object {
        let text = match value {
            serde_json::Value::String(s) => s,
            serde_json::Value::Null => String::new(),
            serde_json::Value::Bool(b) => b.to_string(),
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
                return Err(
                    "values JSON values must be strings, numbers, booleans, or null".to_string(),
                );
            }
        };
        map.insert(key, text);
    }
    Ok(map)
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
    fn parses_surrogate_pairs_and_rejects_nested_values() {
        let map = parse_flat_json_values(r#"{"emoji":"\ud83d\ude00","n":12,"b":true,"z":null}"#)
            .expect("valid flat json");
        assert_eq!(map["emoji"], "😀");
        assert_eq!(map["n"], "12");
        assert_eq!(map["b"], "true");
        assert_eq!(map["z"], "");
        assert!(parse_flat_json_values(r#"{"a":{"b":1}}"#).is_err());
        assert!(parse_flat_json_values("[1]").is_err());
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
