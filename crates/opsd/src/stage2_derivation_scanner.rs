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
#[allow(dead_code)]
pub(crate) fn strip_js_comments_preserving_strings(source: &str) -> String {
    scan_js_lexically(source, false)
}

/// Masks comments, regex literal bodies, and non-interpolated string characters with spaces
/// while keeping `${...}` template expression payloads unmasked.
pub(crate) fn strip_js_comments_and_string_payloads(source: &str) -> String {
    scan_js_lexically(source, true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum JsLexToken {
    Ident(String),
    StringLit(String),
    Punct(char),
}

fn unescape_simple_js_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(next) = chars.next() {
                match next {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    '\\' | '\'' | '"' | '`' => out.push(next),
                    other => out.push(other),
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Tokenizes JS/TS source into identifiers, string literals, and single-char punctuators while
/// skipping comments and regex literals and descending into `${...}` template interpolations.
pub(crate) fn tokenize_js_lexically(source: &str) -> Vec<JsLexToken> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut tokens = Vec::new();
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

    let consume_template_chunk = |idx: &mut usize,
                                  toks: &mut Vec<JsLexToken>,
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
                    *idx += escaped.len_utf8();
                }
                continue;
            }
            if c == b'`' {
                toks.push(JsLexToken::Punct('`'));
                *prev_tok = "`".to_owned();
                prev_w.clear();
                *idx += 1;
                return;
            }
            if c == b'$' && bytes.get(*idx + 1) == Some(&b'{') {
                toks.push(JsLexToken::Punct('{'));
                *prev_tok = "{".to_owned();
                prev_w.clear();
                *idx += 2;
                depths.push(*b_depth);
                *b_depth += 1;
                return;
            }
            let ch = source[*idx..].chars().next().unwrap_or(' ');
            *idx += ch.len_utf8();
        }
    };

    while i < len {
        let ch_b = bytes[i];
        let next_b = bytes.get(i + 1).copied();

        if ch_b == b'/' && next_b == Some(b'/') {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if ch_b == b'/' && next_b == Some(b'*') {
            i += 2;
            while i < len && !(bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/')) {
                i += 1;
            }
            if i < len {
                i += 2;
            }
            continue;
        }
        if ch_b == b'/'
            && next_b != Some(b'/')
            && next_b != Some(b'*')
            && can_start_regex(&prev_token, &prev_word)
        {
            if let Some((next_idx, _)) = try_mask_regex_literal(source, i, true) {
                tokens.push(JsLexToken::Punct('/'));
                prev_token = "/".to_owned();
                prev_word.clear();
                i = next_idx;
                continue;
            }
        }
        if ch_b == b'"' || ch_b == b'\'' {
            let quote = ch_b;
            i += 1;
            let start = i;
            let mut end = i;
            while i < len {
                let cur = bytes[i];
                if cur == b'\\' {
                    i += 1;
                    if i < len {
                        let escaped = source[i..].chars().next().unwrap_or(' ');
                        i += escaped.len_utf8();
                    }
                    end = i;
                    continue;
                }
                if cur == quote {
                    end = i;
                    i += 1;
                    break;
                }
                let c = source[i..].chars().next().unwrap_or(' ');
                i += c.len_utf8();
                end = i;
            }
            tokens.push(JsLexToken::StringLit(unescape_simple_js_string(
                &source[start..end],
            )));
            prev_token = (quote as char).to_string();
            prev_word.clear();
            continue;
        }
        if ch_b == b'`' {
            tokens.push(JsLexToken::Punct('`'));
            i += 1;
            consume_template_chunk(
                &mut i,
                &mut tokens,
                &mut prev_token,
                &mut prev_word,
                &mut template_brace_depths,
                &mut brace_depth,
            );
            continue;
        }
        if ch_b == b'{' {
            brace_depth += 1;
            tokens.push(JsLexToken::Punct('{'));
            prev_token = "{".to_owned();
            prev_word.clear();
            i += 1;
            continue;
        }
        if ch_b == b'}' {
            brace_depth = brace_depth.saturating_sub(1);
            tokens.push(JsLexToken::Punct('}'));
            if template_brace_depths.last().copied() == Some(brace_depth) {
                template_brace_depths.pop();
                i += 1;
                consume_template_chunk(
                    &mut i,
                    &mut tokens,
                    &mut prev_token,
                    &mut prev_word,
                    &mut template_brace_depths,
                    &mut brace_depth,
                );
                continue;
            }
            prev_token = "}".to_owned();
            prev_word.clear();
            i += 1;
            continue;
        }
        if ch_b.is_ascii_whitespace() {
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
            tokens.push(JsLexToken::Ident(word.to_owned()));
            prev_token = "id".to_owned();
            prev_word = word.to_owned();
            continue;
        }
        if (ch_b == b'+' && next_b == Some(b'+')) || (ch_b == b'-' && next_b == Some(b'-')) {
            let op = &source[i..i + 2];
            tokens.push(JsLexToken::Punct(ch_b as char));
            tokens.push(JsLexToken::Punct(ch_b as char));
            prev_token = op.to_owned();
            prev_word.clear();
            i += 2;
            continue;
        }
        let ch = source[i..].chars().next().unwrap_or(' ');
        tokens.push(JsLexToken::Punct(ch));
        prev_token = ch.to_string();
        prev_word.clear();
        i += ch.len_utf8();
    }
    tokens
}

/// Extracts static module specifiers (`import "x"`, `import ... from "x"`, `export ... from "x"`,
/// `require("x")`, `__require("x")`, `import.meta.require("x")`) strictly from lexical tokens so
/// SQL/prose string literals containing `from 'table'` never false-positive, and type-only
/// `import type ... from "x"` / `export type ... from "x"` in `.aot.ts` are ignored.
pub(crate) fn extract_static_js_specifiers_and_check_indirect_codegen(
    source: &str,
) -> Result<Vec<String>, ()> {
    let tokens = tokenize_js_lexically(source);
    let mut specifiers = Vec::new();
    let len = tokens.len();
    let mut i = 0;

    while i < len {
        // 1. Computed global eval / Function: `(globalThis|global|window|self)["eval"|"Function"]`
        if let JsLexToken::Ident(ref obj) = tokens[i] {
            if matches!(obj.as_str(), "globalThis" | "global" | "window" | "self")
                && tokens.get(i + 1) == Some(&JsLexToken::Punct('['))
            {
                if let Some(JsLexToken::StringLit(ref prop)) = tokens.get(i + 2) {
                    if matches!(prop.as_str(), "eval" | "Function")
                        && tokens.get(i + 3) == Some(&JsLexToken::Punct(']'))
                    {
                        return Err(());
                    }
                }
            }

            // 2. `Reflect.construct(Function, ...)` or `Reflect["construct"](Function, ...)`
            if obj == "Reflect" {
                let args_open_idx = if tokens.get(i + 1) == Some(&JsLexToken::Punct('.'))
                    && matches!(tokens.get(i + 2), Some(JsLexToken::Ident(m)) if m == "construct")
                    && tokens.get(i + 3) == Some(&JsLexToken::Punct('('))
                {
                    Some(i + 3)
                } else if tokens.get(i + 1) == Some(&JsLexToken::Punct('['))
                    && matches!(tokens.get(i + 2), Some(JsLexToken::StringLit(m)) if m == "construct")
                    && tokens.get(i + 3) == Some(&JsLexToken::Punct(']'))
                    && tokens.get(i + 4) == Some(&JsLexToken::Punct('('))
                {
                    Some(i + 4)
                } else {
                    None
                };
                if let Some(open_idx) = args_open_idx {
                    if matches!(tokens.get(open_idx + 1), Some(JsLexToken::Ident(t)) if t == "Function")
                        || (matches!(tokens.get(open_idx + 1), Some(JsLexToken::Ident(g)) if matches!(g.as_str(), "globalThis" | "global" | "window" | "self"))
                            && tokens.get(open_idx + 2) == Some(&JsLexToken::Punct('.'))
                            && matches!(tokens.get(open_idx + 3), Some(JsLexToken::Ident(t)) if t == "Function"))
                    {
                        return Err(());
                    }
                }
            }
        }

        // 3. Static `import` / `export` statements
        if let JsLexToken::Ident(ref kw) = tokens[i] {
            if kw == "import" || kw == "export" {
                // Direct side-effect `import "spec"`
                if kw == "import" {
                    if let Some(JsLexToken::StringLit(ref spec)) = tokens.get(i + 1) {
                        specifiers.push(spec.clone());
                        i += 2;
                        continue;
                    }
                }
                // `import.meta.require("spec")`
                if kw == "import"
                    && tokens.get(i + 1) == Some(&JsLexToken::Punct('.'))
                    && matches!(tokens.get(i + 2), Some(JsLexToken::Ident(m)) if m == "meta")
                    && tokens.get(i + 3) == Some(&JsLexToken::Punct('.'))
                    && matches!(tokens.get(i + 4), Some(JsLexToken::Ident(r)) if r == "require")
                    && tokens.get(i + 5) == Some(&JsLexToken::Punct('('))
                {
                    if let Some(JsLexToken::StringLit(ref spec)) = tokens.get(i + 6) {
                        if tokens.get(i + 7) == Some(&JsLexToken::Punct(')')) {
                            specifiers.push(spec.clone());
                            i += 8;
                            continue;
                        }
                    }
                    return Err(());
                }

                // Type-only `import type ... from "spec"` or `export type { ... } from "spec"` / `export type * from "spec"`
                let is_type_only = matches!(tokens.get(i + 1), Some(JsLexToken::Ident(t)) if t == "type")
                    && !matches!(tokens.get(i + 2), Some(JsLexToken::Ident(f)) if f == "from");

                // Scan clause up to `;` or matching `from "spec"` (bounded within current brace nesting)
                let mut j = i + 1;
                let mut clause_brace_depth = 0usize;
                let mut paren_depth = 0usize;
                while j < len {
                    match tokens[j] {
                        JsLexToken::Punct('(') => {
                            paren_depth += 1;
                        }
                        JsLexToken::Punct(')') => {
                            paren_depth = paren_depth.saturating_sub(1);
                        }
                        JsLexToken::Punct('{') => {
                            clause_brace_depth += 1;
                        }
                        JsLexToken::Punct('}') => {
                            if clause_brace_depth == 0 {
                                break;
                            }
                            clause_brace_depth -= 1;
                        }
                        JsLexToken::Punct(';') if clause_brace_depth == 0 && paren_depth == 0 => {
                            break;
                        }
                        JsLexToken::Ident(ref id)
                            if id == "from" && clause_brace_depth == 0 && paren_depth == 0 =>
                        {
                            if let Some(JsLexToken::StringLit(ref spec)) = tokens.get(j + 1) {
                                if !is_type_only {
                                    specifiers.push(spec.clone());
                                }
                                i = j + 2;
                                break;
                            }
                        }
                        JsLexToken::Ident(ref id)
                            if clause_brace_depth == 0
                                && paren_depth == 0
                                && j > i + 1
                                && matches!(
                                    id.as_str(),
                                    "import"
                                        | "export"
                                        | "const"
                                        | "let"
                                        | "var"
                                        | "function"
                                        | "class"
                                        | "async"
                                        | "interface"
                                ) =>
                        {
                            break;
                        }
                        _ => {}
                    }
                    j += 1;
                }
                if i <= j
                    && j < len
                    && matches!(tokens.get(i), Some(JsLexToken::Ident(k)) if k == kw)
                {
                    i += 1;
                }
                continue;
            }

            // 4. `require("spec")` or `__require("spec")` (not member call `foo.require(...)`)
            if (kw == "require" || kw == "__require")
                && (i == 0 || tokens.get(i - 1) != Some(&JsLexToken::Punct('.')))
                && tokens.get(i + 1) == Some(&JsLexToken::Punct('('))
            {
                if let Some(JsLexToken::StringLit(ref spec)) = tokens.get(i + 2) {
                    if tokens.get(i + 3) == Some(&JsLexToken::Punct(')')) {
                        specifiers.push(spec.clone());
                        i += 4;
                        continue;
                    }
                }
                return Err(());
            }
        }

        i += 1;
    }

    Ok(specifiers)
}

#[cfg(test)]
mod tests {
    use crate::stage2_derivation::verify_zero_eval_and_zero_elysia_js;
    use serde_json::Value;

    #[test]
    fn stage2_zero_eval_verifier_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/zero-eval-bundle.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid zero-eval-bundle.vectors.json");
        for case in doc["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let code = case["code"].as_str().expect("code string");
            let expected = case["expected"].as_str().expect("expected outcome");
            let actual = match verify_zero_eval_and_zero_elysia_js(code) {
                Ok(()) => "ok",
                Err(ref e) if e == "APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN" => "reject_elysia",
                Err(_) => "reject_zero_eval",
            };
            assert_eq!(actual, expected, "zero-eval vector '{name}' mismatch");
        }
    }
}
