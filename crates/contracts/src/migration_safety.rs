use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct DestructiveDdlFinding {
    pub statement_index: usize,
    pub rule_code: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct MigrationSafetyClassification {
    pub auto_rollback_eligible: bool,
    pub destructive_findings: Vec<DestructiveDdlFinding>,
}

/// Strips SQL comments (`--`, `/* ... */`), single-quoted literals (`'...'`),
/// double-quoted identifiers (`"..."` kept as normalized tokens), and PL/pgSQL
/// dollar-quoted bodies (`$$...$$` / `$tag$...$tag$`), splitting top-level
/// semicolon-delimited statements into uppercase word sequences.
pub fn tokenize_top_level_sql_statements(sql: &str) -> Vec<Vec<String>> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut statements: Vec<Vec<String>> = Vec::new();
    let mut current_stmt: Vec<String> = Vec::new();
    let mut current_word = String::new();

    let flush_word = |word: &mut String, stmt: &mut Vec<String>| {
        if !word.is_empty() {
            stmt.push(std::mem::take(word));
        }
    };

    while i < len {
        let b = bytes[i];

        // Line comment `-- ...`
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            flush_word(&mut current_word, &mut current_stmt);
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Nested block comment `/* ... */`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            flush_word(&mut current_word, &mut current_stmt);
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }

        // Single-quoted string `'...'` (with `''` escape)
        if b == b'\'' {
            flush_word(&mut current_word, &mut current_stmt);
            current_stmt.push("<LITERAL>".to_owned());
            i += 1;
            while i < len {
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            continue;
        }

        // Double-quoted identifier `"..."`
        if b == b'"' {
            flush_word(&mut current_word, &mut current_stmt);
            i += 1;
            let start = i;
            while i < len {
                if bytes[i] == b'"' {
                    if i + 1 < len && bytes[i + 1] == b'"' {
                        i += 2;
                    } else {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            let ident = String::from_utf8_lossy(&bytes[start..i]).to_ascii_uppercase();
            if !ident.is_empty() {
                current_stmt.push(ident);
            }
            if i < len && bytes[i] == b'"' {
                i += 1;
            }
            continue;
        }

        // Dollar-quoted body `$$...$$` or `$tag$...$tag$`
        if b == b'$' {
            if let Some(tag_len) = parse_dollar_tag(&bytes[i..]) {
                flush_word(&mut current_word, &mut current_stmt);
                let tag = &bytes[i..i + tag_len];
                i += tag_len;
                while i + tag_len <= len {
                    if &bytes[i..i + tag_len] == tag {
                        i += tag_len;
                        break;
                    }
                    i += 1;
                }
                current_stmt.push("<DOLLAR_BODY>".to_owned());
                continue;
            }
        }

        if b == b';' {
            flush_word(&mut current_word, &mut current_stmt);
            if !current_stmt.is_empty() {
                statements.push(std::mem::take(&mut current_stmt));
            }
            i += 1;
            continue;
        }

        if b.is_ascii_alphanumeric() || b == b'_' {
            current_word.push((b as char).to_ascii_uppercase());
        } else {
            flush_word(&mut current_word, &mut current_stmt);
        }
        i += 1;
    }

    flush_word(&mut current_word, &mut current_stmt);
    if !current_stmt.is_empty() {
        statements.push(current_stmt);
    }
    statements
}

fn parse_dollar_tag(slice: &[u8]) -> Option<usize> {
    if slice.first().copied() != Some(b'$') {
        return None;
    }
    if slice.get(1).copied() == Some(b'$') {
        return Some(2);
    }
    let first = *slice.get(1)?;
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    let mut idx = 2;
    while idx < slice.len() {
        let ch = slice[idx];
        if ch == b'$' {
            return Some(idx + 1);
        }
        if !(ch.is_ascii_alphanumeric() || ch == b'_') {
            return None;
        }
        idx += 1;
    }
    None
}

fn has_subsequence(tokens: &[String], pattern: &[&str]) -> bool {
    if pattern.is_empty() || tokens.len() < pattern.len() {
        return false;
    }
    tokens.windows(pattern.len()).any(|window| {
        window
            .iter()
            .zip(pattern.iter())
            .all(|(left, right)| left == right)
    })
}

/// Classifies SQL migration batches into Expand-safe (`auto_rollback_eligible: true`)
/// versus Destructive/Contract DDL requiring explicit operator approval and disabling
/// automatic code-only rollback after DB commit.
pub fn classify_migration_rollback_safety(sql_batches: &[String]) -> MigrationSafetyClassification {
    let mut findings = Vec::new();
    let mut statement_index = 0usize;

    for batch in sql_batches {
        for tokens in tokenize_top_level_sql_statements(batch) {
            let first = tokens.first().map(String::as_str).unwrap_or("");
            let second = tokens.get(1).map(String::as_str).unwrap_or("");

            if first == "TRUNCATE" {
                findings.push(DestructiveDdlFinding {
                    statement_index,
                    rule_code: "DESTRUCTIVE_TRUNCATE".to_owned(),
                    summary: "TRUNCATE mutates existing table rows irreversibly".to_owned(),
                });
            } else if first == "DROP"
                && matches!(
                    second,
                    "TABLE" | "SCHEMA" | "COLUMN" | "TYPE" | "DOMAIN" | "SEQUENCE" | "MATERIALIZED"
                )
            {
                findings.push(DestructiveDdlFinding {
                    statement_index,
                    rule_code: format!("DESTRUCTIVE_DROP_{second}"),
                    summary: format!("DROP {second} breaks backward compatibility for active code"),
                });
            } else if first == "ALTER" && second == "TABLE" {
                if has_subsequence(&tokens, &["DROP", "COLUMN"])
                    || (tokens.iter().any(|t| t == "DROP")
                        && !has_subsequence(&tokens, &["DROP", "CONSTRAINT"])
                        && !has_subsequence(&tokens, &["DROP", "DEFAULT"])
                        && !has_subsequence(&tokens, &["DROP", "NOT", "NULL"]))
                {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_ALTER_DROP_COLUMN".to_owned(),
                        summary: "ALTER TABLE ... DROP removes columns still read by previous code"
                            .to_owned(),
                    });
                }
                if tokens.iter().any(|t| t == "RENAME") {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_ALTER_RENAME".to_owned(),
                        summary:
                            "ALTER TABLE ... RENAME breaks previous release queries immediately"
                                .to_owned(),
                    });
                }
                if has_subsequence(&tokens, &["ALTER", "COLUMN"])
                    && tokens.iter().any(|t| t == "TYPE")
                {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_ALTER_COLUMN_TYPE".to_owned(),
                        summary: "ALTER COLUMN ... TYPE mutates wire/storage representation"
                            .to_owned(),
                    });
                }
                if has_subsequence(&tokens, &["SET", "NOT", "NULL"]) {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_SET_NOT_NULL".to_owned(),
                        summary:
                            "ALTER COLUMN ... SET NOT NULL rejects inserts from rolled-back code"
                                .to_owned(),
                    });
                }
                if has_subsequence(&tokens, &["ADD", "COLUMN"])
                    && has_subsequence(&tokens, &["NOT", "NULL"])
                    && !tokens.iter().any(|t| t == "DEFAULT")
                    && !tokens.iter().any(|t| t == "GENERATED")
                {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_ADD_NOT_NULL_WITHOUT_DEFAULT".to_owned(),
                        summary: "ADD COLUMN ... NOT NULL without DEFAULT breaks previous inserts"
                            .to_owned(),
                    });
                }
            }
            statement_index += 1;
        }
    }

    MigrationSafetyClassification {
        auto_rollback_eligible: findings.is_empty(),
        destructive_findings: findings,
    }
}
