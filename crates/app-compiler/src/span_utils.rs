//! Shared Oxc AST span/line lookup, `.svelte`/`.vue` `<script>` line-preserving extraction,
//! effective LOC counting, and static expression helpers.

use oxc_ast::ast::{BinaryOperator, ChainElement, Expression, PropertyKey};
use oxc_span::SourceType;
use sha2::{Digest, Sha256};
use std::borrow::Cow;

/// Fast UTF-8 byte-offset to 1-indexed `(line, utf16_column)` index.
#[derive(Debug, Clone)]
pub struct LineIndex<'a> {
    source: &'a str,
    line_starts: Vec<u32>,
}

impl<'a> LineIndex<'a> {
    pub fn new(source: &'a str) -> Self {
        let mut line_starts = Vec::with_capacity(source.len() / 32 + 2);
        line_starts.push(0);
        for (idx, b) in source.bytes().enumerate() {
            if b == b'\n' {
                let next = (idx + 1).min(source.len()) as u32;
                line_starts.push(next);
            }
        }
        Self {
            source,
            line_starts,
        }
    }

    /// Returns 1-indexed line number for a UTF-8 byte offset.
    pub fn line_at(&self, byte_offset: u32) -> u32 {
        let clamped = byte_offset.min(self.source.len() as u32);
        match self.line_starts.binary_search(&clamped) {
            Ok(idx) => (idx + 1) as u32,
            Err(ins) => ins.max(1) as u32,
        }
    }

    /// Returns 1-indexed `(line, utf16_column)` matching JS `charCodeAt` offsets.
    pub fn line_col_at(&self, byte_offset: u32) -> (u32, u32) {
        let clamped = (byte_offset as usize).min(self.source.len());
        let line = self.line_at(clamped as u32);
        let line_start = self.line_starts[(line - 1) as usize] as usize;
        let slice_end = self.clamp_char_boundary(clamped);
        let slice_start = self.clamp_char_boundary(line_start).min(slice_end);
        let utf16_units: usize = self.source[slice_start..slice_end]
            .chars()
            .map(char::len_utf16)
            .sum();
        (line, (utf16_units + 1) as u32)
    }

    pub fn slice_span(&self, start: u32, end: u32) -> &'a str {
        let s = self.clamp_char_boundary((start as usize).min(self.source.len()));
        let e = self
            .clamp_char_boundary((end as usize).min(self.source.len()))
            .max(s);
        &self.source[s..e]
    }

    fn clamp_char_boundary(&self, mut idx: usize) -> usize {
        idx = idx.min(self.source.len());
        while idx > 0 && !self.source.is_char_boundary(idx) {
            idx -= 1;
        }
        idx
    }
}

/// Determines the preferred `SourceType` for a source filename.
pub fn source_type_for_file(file: &str) -> SourceType {
    let clean = file
        .split(&['?', '#'][..])
        .next()
        .unwrap_or(file)
        .to_ascii_lowercase();
    if clean.ends_with(".tsx") {
        SourceType::tsx().with_module(true)
    } else if clean.ends_with(".jsx") {
        SourceType::jsx().with_module(true)
    } else if clean.ends_with(".js") || clean.ends_with(".mjs") || clean.ends_with(".cjs") {
        SourceType::mjs()
    } else {
        SourceType::ts().with_module(true)
    }
}

/// Extracts `<script>` bodies from `.svelte` and `.vue` Single-File Components while preserving
/// exact 1:1 line numbers by replacing template/style bytes with spaces (keeping `\n` and `\r`).
pub fn extract_sfc_script_preserving_lines<'a>(file: &str, content: &'a str) -> Cow<'a, str> {
    let lower_file = file.to_ascii_lowercase();
    if !lower_file.ends_with(".svelte") && !lower_file.ends_with(".vue") {
        return Cow::Borrowed(content);
    }

    let bytes = content.as_bytes();
    let mut out: Vec<u8> = bytes
        .iter()
        .map(|&b| if b == b'\n' || b == b'\r' { b } else { b' ' })
        .collect();

    let lower = content.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut pos = 0usize;
    while pos < lower_bytes.len() {
        let Some(rel_open) = lower[pos..].find("<script") else {
            break;
        };
        let open_start = pos + rel_open;
        let after_tag = open_start + "<script".len();
        if let Some(&next_b) = lower_bytes.get(after_tag) {
            if next_b != b'>' && !next_b.is_ascii_whitespace() {
                pos = after_tag;
                continue;
            }
        }
        let Some(rel_gt) = lower[after_tag..].find('>') else {
            break;
        };
        let body_start = after_tag + rel_gt + 1;
        let Some(rel_close) = lower[body_start..].find("</script>") else {
            break;
        };
        let body_end = body_start + rel_close;
        out[body_start..body_end].copy_from_slice(&bytes[body_start..body_end]);
        if let Some(slot) = out.get_mut(body_end) {
            if *slot == b' ' {
                *slot = b';';
            }
        }
        pos = body_end + "</script>".len();
    }

    match String::from_utf8(out) {
        Ok(s) => Cow::Owned(s),
        Err(_) => Cow::Borrowed(content),
    }
}

/// Unwraps parentheses and TypeScript type/non-null assertion wrappers around an expression.
pub fn unwrap_expr<'a>(mut expr: &'a Expression<'a>) -> &'a Expression<'a> {
    loop {
        match expr {
            Expression::ParenthesizedExpression(p) => expr = &p.expression,
            Expression::TSAsExpression(a) => expr = &a.expression,
            Expression::TSSatisfiesExpression(s) => expr = &s.expression,
            Expression::TSTypeAssertion(t) => expr = &t.expression,
            Expression::TSNonNullExpression(n) => expr = &n.expression,
            Expression::TSInstantiationExpression(i) => expr = &i.expression,
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::TSNonNullExpression(n) => expr = &n.expression,
                _ => return expr,
            },
            _ => return expr,
        }
    }
}

/// Reads a static string literal or no-substitution template literal value.
pub fn static_string_value<'a>(expr: &'a Expression<'a>) -> Option<&'a str> {
    match unwrap_expr(expr) {
        Expression::StringLiteral(s) => s.value.as_str(),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => t
            .quasis[0]
            .value
            .cooked
            .as_ref()
            .and_then(|c| c.as_str())
            .or_else(|| Some(t.quasis[0].value.raw.as_str())),
        _ => None,
    }
}

/// Folds constant string literals, template literals with constant substitutions, and `'a' + 'b'`.
pub fn static_folded_string<'a>(expr: &'a Expression<'a>) -> Option<Cow<'a, str>> {
    if let Some(s) = static_string_value(expr) {
        return Some(Cow::Borrowed(s));
    }
    match unwrap_expr(expr) {
        Expression::BinaryExpression(bin) if bin.operator == BinaryOperator::Addition => {
            let left = static_folded_string(&bin.left)?;
            let right = static_folded_string(&bin.right)?;
            let mut out = String::with_capacity(left.len() + right.len());
            out.push_str(&left);
            out.push_str(&right);
            Some(Cow::Owned(out))
        }
        Expression::TemplateLiteral(t) if t.quasis.len() == t.expressions.len() + 1 => {
            let mut out = String::new();
            for (idx, q) in t.quasis.iter().enumerate() {
                let piece = q
                    .value
                    .cooked
                    .as_ref()
                    .and_then(|c| c.as_str())
                    .unwrap_or_else(|| q.value.raw.as_str());
                out.push_str(piece);
                if let Some(sub) = t.expressions.get(idx) {
                    let folded = static_folded_string(sub)?;
                    out.push_str(&folded);
                }
            }
            Some(Cow::Owned(out))
        }
        _ => None,
    }
}

/// Formats an `f64` numeric property key identically to ECMAScript `String(num)`.
pub fn format_js_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        n.to_string()
    }
}

/// Resolves a static object/class property key name (`foo`, `"foo"`, `'foo'`, `` `foo` ``, `123`).
pub fn static_property_key_name(key: &PropertyKey<'_>, computed: bool) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(id) if !computed => Some(id.name.as_str().to_owned()),
        PropertyKey::StringLiteral(s) => s.value.as_str().map(str::to_owned),
        PropertyKey::NumericLiteral(n) => Some(format_js_number(n.value)),
        PropertyKey::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => t
            .quasis[0]
            .value
            .cooked
            .as_ref()
            .and_then(|c| c.as_str())
            .or_else(|| Some(t.quasis[0].value.raw.as_str()))
            .map(str::to_owned),
        _ => key
            .as_expression()
            .and_then(static_folded_string)
            .map(Cow::into_owned),
    }
}

/// Counts non-empty, non-pure-comment lines in a TypeScript text slice (matching `code-metrics.ts`).
pub fn count_effective_lines_of_code(text: &str) -> usize {
    let mut in_block_comment = false;
    let mut count = 0usize;
    for raw_line in text.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if in_block_comment {
            let Some(end_idx) = line.find("*/") else {
                continue;
            };
            in_block_comment = false;
            line = line[end_idx + 2..].trim();
            if line.is_empty() {
                continue;
            }
        }
        while line.starts_with("/*") {
            if let Some(rel_end) = line[2..].find("*/") {
                line = line[2 + rel_end + 2..].trim();
            } else {
                in_block_comment = true;
                line = "";
                break;
            }
        }
        if line.is_empty() || line.starts_with("//") {
            continue;
        }
        count += 1;
    }
    count
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}
