const REGEX_PRECEDING_KEYWORDS: &[&str] = &[
    "return",
    "throw",
    "case",
    "delete",
    "void",
    "typeof",
    "instanceof",
    "in",
    "of",
    "new",
    "yield",
    "await",
    "else",
    "do",
];

fn try_mask_regex_literal(
    source: &str,
    slash_idx: usize,
    mask_literals: bool,
) -> Option<(usize, String)> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut j = slash_idx + 1;
    let mut in_char_class = false;
    while j < len {
        let b = bytes[j];
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if b == b'\\' {
            j += 1;
            if j >= len || bytes[j] == b'\n' || bytes[j] == b'\r' {
                return None;
            }
            let escaped = source[j..].chars().next()?;
            j += escaped.len_utf8();
            continue;
        }
        if b == b'[' {
            in_char_class = true;
            j += 1;
            continue;
        }
        if b == b']' {
            in_char_class = false;
            j += 1;
            continue;
        }
        if b == b'/' && !in_char_class {
            let mut end = j + 1;
            while end < len && bytes[end].is_ascii_alphabetic() {
                end += 1;
            }
            if !mask_literals {
                return Some((end, source[slash_idx..end].to_owned()));
            }
            let body_len = (j - slash_idx - 1).max(1);
            let flags = std::str::from_utf8(&bytes[j + 1..end]).unwrap_or("");
            return Some((end, format!("/{}/{flags}", " ".repeat(body_len))));
        }
        let ch = source[j..].chars().next()?;
        j += ch.len_utf8();
    }
    None
}

fn scan_js_lexically(source: &str, mask_literals: bool) -> String {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut template_brace_depths: Vec<usize> = Vec::new();
    let mut brace_depth: usize = 0;
    let mut prev_token = String::new();
    let mut prev_word = String::new();
    let mut i = 0;

    let can_start_regex = |prev_tok: &str, prev_w: &str| -> bool {
        if prev_tok.is_empty() {
            return true;
        }
        if !prev_w.is_empty() {
            return REGEX_PRECEDING_KEYWORDS.contains(&prev_w);
        }
        if prev_tok == "++" || prev_tok == "--" {
            return false;
        }
        prev_tok.len() == 1 && "([{:;,=?!&|^~<>+-*%".contains(prev_tok)
    };

    let consume_template_body = |idx: &mut usize,
                                 out_buf: &mut String,
                                 prev_tok: &mut String,
                                 prev_w: &mut String,
                                 depths: &mut Vec<usize>,
                                 b_depth: &mut usize| {
        while *idx < len {
            let c = bytes[*idx];
            if c == b'\\' {
                *idx += 1;
                if *idx < len {
                    let escaped = source[*idx..].chars().next().unwrap_or(' ');
                    if mask_literals {
                        out_buf.push(' ');
                        out_buf.push(if escaped == '\n' { '\n' } else { ' ' });
                    } else {
                        out_buf.push('\\');
                        out_buf.push(escaped);
                    }
                    *idx += escaped.len_utf8();
                } else if mask_literals {
                    out_buf.push(' ');
                } else {
                    out_buf.push('\\');
                }
                continue;
            }
            if c == b'`' {
                out_buf.push('`');
                *prev_tok = "`".to_owned();
                prev_w.clear();
                *idx += 1;
                return;
            }
            if c == b'$' && bytes.get(*idx + 1) == Some(&b'{') {
                out_buf.push_str("${");
                *prev_tok = "{".to_owned();
                prev_w.clear();
                *idx += 2;
                depths.push(*b_depth);
                *b_depth += 1;
                return;
            }
            let ch = source[*idx..].chars().next().unwrap_or(' ');
            if mask_literals {
                out_buf.push(if ch == '\n' { '\n' } else { ' ' });
            } else {
                out_buf.push(ch);
            }
            *idx += ch.len_utf8();
        }
    };

    while i < len {
        let ch_b = bytes[i];
        let next_b = bytes.get(i + 1).copied();

        if ch_b == b'/' && next_b == Some(b'/') {
            out.push_str("  ");
            i += 2;
            while i < len && bytes[i] != b'\n' {
                let c = source[i..].chars().next().unwrap_or(' ');
                out.push(' ');
                i += c.len_utf8();
            }
            continue;
        }
        if ch_b == b'/' && next_b == Some(b'*') {
            out.push_str("  ");
            i += 2;
            while i < len && !(bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/')) {
                if bytes[i] == b'\n' {
                    out.push('\n');
                    i += 1;
                } else {
                    let c = source[i..].chars().next().unwrap_or(' ');
                    out.push(' ');
                    i += c.len_utf8();
                }
            }
            if i < len {
                out.push_str("  ");
                i += 2;
            }
            continue;
        }
        if ch_b == b'/'
            && next_b != Some(b'/')
            && next_b != Some(b'*')
            && can_start_regex(&prev_token, &prev_word)
        {
            if let Some((next_idx, scanned)) = try_mask_regex_literal(source, i, mask_literals) {
                out.push_str(&scanned);
                prev_token = "/".to_owned();
                prev_word.clear();
                i = next_idx;
                continue;
            }
        }
        if ch_b == b'"' || ch_b == b'\'' {
            let quote = ch_b as char;
            out.push(quote);
            i += 1;
            while i < len {
                let cur = bytes[i];
                if cur == b'\\' {
                    i += 1;
                    if i < len {
                        let escaped = source[i..].chars().next().unwrap_or(' ');
                        if mask_literals {
                            out.push(' ');
                            out.push(if escaped == '\n' { '\n' } else { ' ' });
                        } else {
                            out.push('\\');
                            out.push(escaped);
                        }
                        i += escaped.len_utf8();
                    } else if mask_literals {
                        out.push(' ');
                    } else {
                        out.push('\\');
                    }
                    continue;
                }
                if cur == ch_b {
                    out.push(quote);
                    i += 1;
                    break;
                }
                let c = source[i..].chars().next().unwrap_or(' ');
                if mask_literals {
                    out.push(if c == '\n' { '\n' } else { ' ' });
                } else {
                    out.push(c);
                }
                i += c.len_utf8();
            }
            prev_token = quote.to_string();
            prev_word.clear();
            continue;
        }
        if ch_b == b'`' {
            out.push('`');
            i += 1;
            consume_template_body(
                &mut i,
                &mut out,
                &mut prev_token,
                &mut prev_word,
                &mut template_brace_depths,
                &mut brace_depth,
            );
            continue;
        }
        if ch_b == b'{' {
            brace_depth += 1;
            out.push('{');
            prev_token = "{".to_owned();
            prev_word.clear();
            i += 1;
            continue;
        }
        if ch_b == b'}' {
            brace_depth = brace_depth.saturating_sub(1);
            if template_brace_depths.last().copied() == Some(brace_depth) {
                template_brace_depths.pop();
                out.push('}');
                i += 1;
                consume_template_body(
                    &mut i,
                    &mut out,
                    &mut prev_token,
                    &mut prev_word,
                    &mut template_brace_depths,
                    &mut brace_depth,
                );
                continue;
            }
            out.push('}');
            prev_token = "}".to_owned();
            prev_word.clear();
            i += 1;
            continue;
        }
        if ch_b.is_ascii_whitespace() {
            out.push(ch_b as char);
            i += 1;
            continue;
        }
        if ch_b.is_ascii_alphabetic() || ch_b == b'_' || ch_b == b'$' {
            let start = i;
            i += 1;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            let word = &source[start..i];
            out.push_str(word);
            prev_token = "id".to_owned();
            prev_word = word.to_owned();
            continue;
        }
        if (ch_b == b'+' && next_b == Some(b'+')) || (ch_b == b'-' && next_b == Some(b'-')) {
            let op = &source[i..i + 2];
            out.push_str(op);
            prev_token = op.to_owned();
            prev_word.clear();
            i += 2;
            continue;
        }
        let ch = source[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        prev_token = ch.to_string();
        prev_word.clear();
        i += ch.len_utf8();
    }
    out
}

/// Strips JS comments without masking string literals so static import/require specifiers can be inspected.
pub(crate) fn strip_js_comments_preserving_strings(source: &str) -> String {
    scan_js_lexically(source, false)
}

/// Masks comments, regex literal bodies, and non-interpolated string characters with spaces
/// while keeping `${...}` template expression payloads unmasked.
pub(crate) fn strip_js_comments_and_string_payloads(source: &str) -> String {
    scan_js_lexically(source, true)
}
