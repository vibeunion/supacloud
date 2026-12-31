//! Compile-time embedded tenant bootstrap SQL (`supabase.sql`), modular SQL capabilities
//! (`sql-modules/*.sql`), and task-output journal/governance SQL.
//!
//! Eliminates runtime filesystem dependency on `packages/management-api/src/db/schemas/*.sql`.

use crate::crypto::sha256_hex;

pub const TENANT_SUPABASE_SCHEMA_SQL: &str = include_str!("../sql/schemas/supabase.sql");
pub const TASK_OUTPUT_JOURNAL_SQL: &str = include_str!("../sql/task-output-journal.sql");
pub const TASK_OUTPUT_GOVERNANCE_SQL: &str = include_str!("../sql/task-output-governance.sql");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EmbeddedSqlModule {
    pub name: &'static str,
    pub sql: &'static str,
}

pub const EMBEDDED_SQL_MODULES: &[EmbeddedSqlModule] = &[
    EmbeddedSqlModule {
        name: "artifacts-public",
        sql: include_str!("../sql/sql-modules/artifacts-public.sql"),
    },
    EmbeddedSqlModule {
        name: "auth-jwt-helpers",
        sql: include_str!("../sql/sql-modules/auth-jwt-helpers.sql"),
    },
    EmbeddedSqlModule {
        name: "background-task-mirror-down",
        sql: include_str!("../sql/sql-modules/background-task-mirror-down.sql"),
    },
    EmbeddedSqlModule {
        name: "background-task-mirror-up",
        sql: include_str!("../sql/sql-modules/background-task-mirror-up.sql"),
    },
    EmbeddedSqlModule {
        name: "commands-public",
        sql: include_str!("../sql/sql-modules/commands-public.sql"),
    },
    EmbeddedSqlModule {
        name: "pgmq-public",
        sql: include_str!("../sql/sql-modules/pgmq-public.sql"),
    },
    EmbeddedSqlModule {
        name: "postrust-request-context",
        sql: include_str!("../sql/sql-modules/postrust-request-context.sql"),
    },
    EmbeddedSqlModule {
        name: "realtime-auto-attach-trigger",
        sql: include_str!("../sql/sql-modules/realtime-auto-attach-trigger.sql"),
    },
    EmbeddedSqlModule {
        name: "search-public",
        sql: include_str!("../sql/sql-modules/search-public.sql"),
    },
    EmbeddedSqlModule {
        name: "storage-path-helpers",
        sql: include_str!("../sql/sql-modules/storage-path-helpers.sql"),
    },
    EmbeddedSqlModule {
        name: "workflows-public",
        sql: include_str!("../sql/sql-modules/workflows-public.sql"),
    },
];

pub fn embedded_sql_module(name: &str) -> Option<&'static str> {
    let trimmed = name.trim_end_matches(".sql");
    EMBEDDED_SQL_MODULES
        .iter()
        .find(|m| m.name == trimmed)
        .map(|m| m.sql)
}

pub fn tenant_supabase_schema_sha256() -> String {
    sha256_hex(TENANT_SUPABASE_SCHEMA_SQL)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeds_non_empty_supabase_schema_and_all_11_sql_modules() {
        assert!(TENANT_SUPABASE_SCHEMA_SQL.len() > 80_000);
        assert!(TENANT_SUPABASE_SCHEMA_SQL.contains("CREATE EXTENSION IF NOT EXISTS vector"));
        assert!(TASK_OUTPUT_JOURNAL_SQL.contains("CREATE"));
        assert!(TASK_OUTPUT_GOVERNANCE_SQL.contains("CREATE"));
        assert_eq!(EMBEDDED_SQL_MODULES.len(), 11);
        for module in EMBEDDED_SQL_MODULES {
            assert!(
                !module.sql.trim().is_empty(),
                "{} must not be empty",
                module.name
            );
            assert_eq!(
                embedded_sql_module(&format!("{}.sql", module.name)),
                Some(module.sql)
            );
        }
        assert_eq!(tenant_supabase_schema_sha256().len(), 64);
    }
}
