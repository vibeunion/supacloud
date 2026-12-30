use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlparser::ast::{
    AlterColumnOperation, AlterTableOperation, ColumnOption, ObjectType, Statement,
};
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;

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

/// Strips SQL comments, single-quoted literals, double-quoted identifiers, and
/// PL/pgSQL dollar-quoted bodies (`$$...$$` / `$tag$...$tag$`), splitting top-level
/// semicolon-delimited statements into raw statement slices plus normalized uppercase tokens.
fn split_top_level_sql_statements(sql: &str) -> Vec<(String, Vec<String>)> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut stmt_start = 0;
    let mut statements: Vec<(String, Vec<String>)> = Vec::new();
    let mut current_stmt: Vec<String> = Vec::new();
    let mut current_word = String::new();

    let flush_word = |word: &mut String, stmt: &mut Vec<String>| {
        if !word.is_empty() {
            stmt.push(std::mem::take(word));
        }
    };

    while i < len {
        let b = bytes[i];
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            flush_word(&mut current_word, &mut current_stmt);
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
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
                let raw_slice = sql[stmt_start..=i].trim().to_owned();
                statements.push((raw_slice, std::mem::take(&mut current_stmt)));
            }
            i += 1;
            stmt_start = i;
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
        let raw_slice = sql[stmt_start..].trim().to_owned();
        statements.push((raw_slice, current_stmt));
    }
    statements
}

pub fn tokenize_top_level_sql_statements(sql: &str) -> Vec<Vec<String>> {
    split_top_level_sql_statements(sql)
        .into_iter()
        .map(|(_, tokens)| tokens)
        .collect()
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

fn classify_ast_statement(
    stmt: &Statement,
    tokens: &[String],
    statement_index: usize,
    findings: &mut Vec<DestructiveDdlFinding>,
) {
    match stmt {
        Statement::Truncate { .. } => {
            findings.push(DestructiveDdlFinding {
                statement_index,
                rule_code: "DESTRUCTIVE_TRUNCATE".to_owned(),
                summary: "TRUNCATE mutates existing table rows irreversibly".to_owned(),
            });
        }
        Statement::Drop { object_type, .. } => match object_type {
            ObjectType::Table => findings.push(DestructiveDdlFinding {
                statement_index,
                rule_code: "DESTRUCTIVE_DROP_TABLE".to_owned(),
                summary: "DROP TABLE breaks backward compatibility for active code".to_owned(),
            }),
            ObjectType::Schema => findings.push(DestructiveDdlFinding {
                statement_index,
                rule_code: "DESTRUCTIVE_DROP_SCHEMA".to_owned(),
                summary: "DROP SCHEMA breaks backward compatibility for active code".to_owned(),
            }),
            ObjectType::Type => findings.push(DestructiveDdlFinding {
                statement_index,
                rule_code: "DESTRUCTIVE_DROP_TYPE".to_owned(),
                summary: "DROP TYPE breaks backward compatibility for active code".to_owned(),
            }),
            ObjectType::Sequence => findings.push(DestructiveDdlFinding {
                statement_index,
                rule_code: "DESTRUCTIVE_DROP_SEQUENCE".to_owned(),
                summary: "DROP SEQUENCE breaks backward compatibility for active code".to_owned(),
            }),
            ObjectType::View => {
                if tokens.get(1).map(String::as_str) == Some("MATERIALIZED") {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_DROP_MATERIALIZED".to_owned(),
                        summary:
                            "DROP MATERIALIZED VIEW breaks backward compatibility for active code"
                                .to_owned(),
                    });
                } else {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_DROP_VIEW".to_owned(),
                        summary: "DROP VIEW breaks backward compatibility for active code"
                            .to_owned(),
                    });
                }
            }
            ObjectType::Index if !tokens.iter().any(|t| t == "CONCURRENTLY") => {
                findings.push(DestructiveDdlFinding {
                    statement_index,
                    rule_code: "DESTRUCTIVE_DROP_INDEX_NON_CONCURRENT".to_owned(),
                    summary: "DROP INDEX without CONCURRENTLY acquires AccessExclusiveLock"
                        .to_owned(),
                });
            }
            _ => {
                if tokens.get(1).map(String::as_str) == Some("MATERIALIZED") {
                    findings.push(DestructiveDdlFinding {
                        statement_index,
                        rule_code: "DESTRUCTIVE_DROP_MATERIALIZED".to_owned(),
                        summary:
                            "DROP MATERIALIZED VIEW breaks backward compatibility for active code"
                                .to_owned(),
                    });
                }
            }
        },
        Statement::AlterTable { operations, .. } => {
            for op in operations {
                match op {
                    AlterTableOperation::DropColumn { .. } => {
                        findings.push(DestructiveDdlFinding {
                            statement_index,
                            rule_code: "DESTRUCTIVE_ALTER_DROP_COLUMN".to_owned(),
                            summary:
                                "ALTER TABLE ... DROP removes columns still read by previous code"
                                    .to_owned(),
                        });
                    }
                    AlterTableOperation::RenameColumn { .. }
                    | AlterTableOperation::RenameTable { .. }
                    | AlterTableOperation::RenameConstraint { .. }
                    | AlterTableOperation::RenamePartitions { .. } => {
                        findings.push(DestructiveDdlFinding {
                            statement_index,
                            rule_code: "DESTRUCTIVE_ALTER_RENAME".to_owned(),
                            summary:
                                "ALTER TABLE ... RENAME breaks previous release queries immediately"
                                    .to_owned(),
                        });
                    }
                    AlterTableOperation::AlterColumn { op: col_op, .. } => match col_op {
                        AlterColumnOperation::SetDataType { .. } => {
                            findings.push(DestructiveDdlFinding {
                                statement_index,
                                rule_code: "DESTRUCTIVE_ALTER_COLUMN_TYPE".to_owned(),
                                summary:
                                    "ALTER COLUMN ... TYPE mutates wire/storage representation"
                                        .to_owned(),
                            });
                        }
                        AlterColumnOperation::SetNotNull => {
                            findings.push(DestructiveDdlFinding {
                                statement_index,
                                rule_code: "DESTRUCTIVE_SET_NOT_NULL".to_owned(),
                                summary:
                                    "ALTER COLUMN ... SET NOT NULL rejects inserts from rolled-back code"
                                        .to_owned(),
                            });
                        }
                        _ => {}
                    },
                    AlterTableOperation::AddColumn { column_def, .. } => {
                        let is_not_null = column_def
                            .options
                            .iter()
                            .any(|o| matches!(o.option, ColumnOption::NotNull));
                        let has_default_or_generated = column_def.options.iter().any(|o| {
                            matches!(
                                o.option,
                                ColumnOption::Default(_) | ColumnOption::Generated { .. }
                            )
                        });
                        if is_not_null && !has_default_or_generated {
                            findings.push(DestructiveDdlFinding {
                                statement_index,
                                rule_code: "DESTRUCTIVE_ADD_NOT_NULL_WITHOUT_DEFAULT".to_owned(),
                                summary:
                                    "ADD COLUMN ... NOT NULL without DEFAULT breaks previous inserts"
                                        .to_owned(),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {
            if tokens.first().map(String::as_str) == Some("DROP")
                && tokens.get(1).map(String::as_str) == Some("MATERIALIZED")
            {
                findings.push(DestructiveDdlFinding {
                    statement_index,
                    rule_code: "DESTRUCTIVE_DROP_MATERIALIZED".to_owned(),
                    summary: "DROP MATERIALIZED VIEW breaks backward compatibility for active code"
                        .to_owned(),
                });
            }
        }
    }
}

fn classify_fallback_tokens(
    tokens: &[String],
    statement_index: usize,
    findings: &mut Vec<DestructiveDdlFinding>,
) {
    let first = tokens.first().map(String::as_str).unwrap_or("");
    let second = tokens.get(1).map(String::as_str).unwrap_or("");
    if first == "DROP" && matches!(second, "DOMAIN" | "COLUMN" | "MATERIALIZED") {
        let summary_label = if second == "MATERIALIZED" {
            "MATERIALIZED VIEW"
        } else {
            second
        };
        findings.push(DestructiveDdlFinding {
            statement_index,
            rule_code: format!("DESTRUCTIVE_DROP_{second}"),
            summary: format!("DROP {summary_label} breaks backward compatibility for active code"),
        });
    } else if first == "TRUNCATE" {
        findings.push(DestructiveDdlFinding {
            statement_index,
            rule_code: "DESTRUCTIVE_TRUNCATE".to_owned(),
            summary: "TRUNCATE mutates existing table rows irreversibly".to_owned(),
        });
    }
}

/// Classifies SQL migration batches via `sqlparser` (`PostgreSqlDialect`) AST inspection
/// into Expand-safe (`auto_rollback_eligible: true`) versus Destructive/Contract DDL.
pub fn classify_migration_rollback_safety(sql_batches: &[String]) -> MigrationSafetyClassification {
    let dialect = PostgreSqlDialect {};
    let mut findings = Vec::new();
    let mut statement_index = 0usize;

    for batch in sql_batches {
        for (raw_stmt, tokens) in split_top_level_sql_statements(batch) {
            match Parser::parse_sql(&dialect, &raw_stmt) {
                Ok(parsed_stmts) if !parsed_stmts.is_empty() => {
                    for ast_stmt in &parsed_stmts {
                        classify_ast_statement(ast_stmt, &tokens, statement_index, &mut findings);
                    }
                }
                _ => {
                    classify_fallback_tokens(&tokens, statement_index, &mut findings);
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

pub const RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD_CODE: &str = "RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct SqlRuntimeCompatFinding {
    pub batch_index: usize,
    pub statement_index: usize,
    pub rule_code: String,
    pub claim_field: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct SqlRuntimeCompatClassification {
    pub compatible: bool,
    pub findings: Vec<SqlRuntimeCompatFinding>,
}

fn strip_sql_comments_preserving_literals_and_dollar_bodies(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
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
            out.push(' ');
            continue;
        }
        if b == b'\'' {
            let start = i;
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
            out.push_str(&sql[start..i]);
            continue;
        }
        if b == b'$' {
            if let Some(tag_len) = parse_dollar_tag(&bytes[i..]) {
                let tag = &bytes[i..i + tag_len];
                out.push_str(&sql[i..i + tag_len]);
                i += tag_len;
                let inner_start = i;
                let mut close_pos = None;
                while i + tag_len <= len {
                    if &bytes[i..i + tag_len] == tag {
                        close_pos = Some(i);
                        break;
                    }
                    i += 1;
                }
                match close_pos {
                    Some(end) => {
                        let inner_clean = strip_sql_comments_preserving_literals_and_dollar_bodies(
                            &sql[inner_start..end],
                        );
                        out.push_str(&inner_clean);
                        out.push_str(&sql[end..end + tag_len]);
                        i = end + tag_len;
                    }
                    None => {
                        let inner_clean = strip_sql_comments_preserving_literals_and_dollar_bodies(
                            &sql[inner_start..],
                        );
                        out.push_str(&inner_clean);
                        i = len;
                    }
                }
                continue;
            }
        }
        let ch = sql[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn scan_retired_jwt_claim_gucs(
    uncommented_sql: &str,
    batch_index: usize,
    statement_index: usize,
    findings: &mut Vec<SqlRuntimeCompatFinding>,
) {
    const NEEDLE: &str = "request.jwt.claim.";
    let lower = uncommented_sql.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut search_from = 0usize;

    while let Some(rel_idx) = lower[search_from..].find(NEEDLE) {
        let match_start = search_from + rel_idx;
        let field_start = match_start + NEEDLE.len();
        let mut field_end = field_start;
        while field_end < bytes.len()
            && (bytes[field_end].is_ascii_alphanumeric()
                || bytes[field_end] == b'_'
                || bytes[field_end] == b'-')
        {
            field_end += 1;
        }
        if field_end > field_start {
            let claim_field = uncommented_sql[field_start..field_end].to_owned();
            findings.push(SqlRuntimeCompatFinding {
                batch_index,
                statement_index,
                rule_code: RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD_CODE.to_owned(),
                summary: format!(
                    "Retired PostgREST v9 GUC 'request.jwt.claim.{claim_field}' detected; replace with (current_setting('request.jwt.claims', true)::jsonb ->> '{claim_field}') or auth.uid() / auth.jwt()"
                ),
                claim_field,
            });
        }
        search_from = field_end.max(field_start + 1);
    }
}

/// Inspects SQL migration batches (including inside PL/pgSQL `$$...$$` / `$tag$...$tag$` bodies
/// and RLS policy expressions) for retired PostgREST/SupaCloud runtime GUCs such as
/// `request.jwt.claim.<field>`, while ignoring SQL line and nested block comments.
pub fn classify_sql_runtime_compat(sql_batches: &[String]) -> SqlRuntimeCompatClassification {
    let mut findings = Vec::new();
    let mut statement_index = 0usize;

    for (batch_index, batch) in sql_batches.iter().enumerate() {
        let raw_stmts = split_top_level_sql_statements(batch);
        if raw_stmts.is_empty() {
            let cleaned = strip_sql_comments_preserving_literals_and_dollar_bodies(batch);
            scan_retired_jwt_claim_gucs(&cleaned, batch_index, statement_index, &mut findings);
            continue;
        }
        for (raw_stmt, _) in raw_stmts {
            let cleaned = strip_sql_comments_preserving_literals_and_dollar_bodies(&raw_stmt);
            scan_retired_jwt_claim_gucs(&cleaned, batch_index, statement_index, &mut findings);
            statement_index += 1;
        }
    }

    SqlRuntimeCompatClassification {
        compatible: findings.is_empty(),
        findings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sql_runtime_compat_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../contracts/sql-runtime-compat.vectors.json");
        let doc: serde_json::Value =
            serde_json::from_str(raw).expect("valid sql-runtime-compat vectors json");
        for case in doc["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let batches: Vec<String> = case["batches"]
                .as_array()
                .expect("batches array")
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_owned)
                .collect();
            let expected_compatible = case["compatible"].as_bool().unwrap();
            let expected_codes: Vec<&str> = case["ruleCodes"]
                .as_array()
                .expect("ruleCodes array")
                .iter()
                .filter_map(serde_json::Value::as_str)
                .collect();
            let expected_claims: Vec<&str> = case["claims"]
                .as_array()
                .expect("claims array")
                .iter()
                .filter_map(serde_json::Value::as_str)
                .collect();

            let actual = classify_sql_runtime_compat(&batches);
            assert_eq!(
                actual.compatible, expected_compatible,
                "vector '{name}' compatible mismatch: {:?}",
                actual.findings
            );
            let actual_codes: Vec<&str> = actual
                .findings
                .iter()
                .map(|f| f.rule_code.as_str())
                .collect();
            let actual_claims: Vec<&str> = actual
                .findings
                .iter()
                .map(|f| f.claim_field.as_str())
                .collect();
            assert_eq!(
                actual_codes, expected_codes,
                "vector '{name}' ruleCodes mismatch"
            );
            assert_eq!(
                actual_claims, expected_claims,
                "vector '{name}' claims mismatch"
            );
        }
    }

    #[test]
    fn sqlparser_ast_eliminates_token_bag_false_positives_and_catches_non_concurrent_drop_index() {
        // Previously, flat token-window matching falsely flagged `ADD COLUMN event_type text, ALTER COLUMN score SET DEFAULT 0`
        // as `DESTRUCTIVE_ALTER_COLUMN_TYPE` if `TYPE` appeared anywhere in the statement!
        let safe_multi_clause = vec![
            "ALTER TABLE public.events ADD COLUMN \"type\" text DEFAULT 'click', ALTER COLUMN score SET DEFAULT 0;".to_owned(),
            "DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_old;".to_owned(),
        ];
        let res = classify_migration_rollback_safety(&safe_multi_clause);
        assert!(res.auto_rollback_eligible, "{:?}", res.destructive_findings);

        let non_concurrent = vec!["DROP INDEX public.idx_events_old;".to_owned()];
        let unsafe_idx = classify_migration_rollback_safety(&non_concurrent);
        assert!(!unsafe_idx.auto_rollback_eligible);
        assert_eq!(
            unsafe_idx.destructive_findings[0].rule_code,
            "DESTRUCTIVE_DROP_INDEX_NON_CONCURRENT"
        );
    }

    #[test]
    fn migration_rollback_safety_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../contracts/migration-rollback-safety.vectors.json");
        let doc: serde_json::Value =
            serde_json::from_str(raw).expect("valid migration-rollback-safety vectors json");
        for case in doc["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let batches: Vec<String> = case["batches"]
                .as_array()
                .expect("batches array")
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_owned)
                .collect();
            let expected_eligible = case["autoRollbackEligible"].as_bool().unwrap();
            let expected_codes: Vec<&str> = case["ruleCodes"]
                .as_array()
                .expect("ruleCodes array")
                .iter()
                .filter_map(serde_json::Value::as_str)
                .collect();

            let actual = classify_migration_rollback_safety(&batches);
            assert_eq!(
                actual.auto_rollback_eligible, expected_eligible,
                "vector '{name}' auto_rollback_eligible mismatch: {:?}",
                actual.destructive_findings
            );
            let actual_codes: Vec<&str> = actual
                .destructive_findings
                .iter()
                .map(|f| f.rule_code.as_str())
                .collect();
            assert_eq!(
                actual_codes, expected_codes,
                "vector '{name}' ruleCodes mismatch"
            );
        }
    }
}
