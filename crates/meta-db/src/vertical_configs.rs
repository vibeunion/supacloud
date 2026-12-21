//! Wave 16: 38 standardized project vertical resource domains backed by
//! `project_vertical_configs` (JSONB payload per domain resource).

use deadpool_postgres::Pool;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The 38 standardized project vertical resource domains served by `supacloud-control-bff`.
pub const STANDARD_VERTICAL_DOMAINS: [&str; 38] = [
    "applications",
    "frontend",
    "releases",
    "deployments",
    "mutations",
    "tasks",
    "scheduled-functions",
    "webhooks",
    "audit",
    "diagnostics",
    "notebooks",
    "collaborators",
    "egress",
    "errors",
    "usage",
    "capacity",
    "health",
    "rbac",
    "organizations",
    "config",
    "services",
    "storage-config",
    "logs",
    "advisors",
    "events",
    "ai",
    "search",
    "documents",
    "media-pipeline",
    "kms",
    "notifications",
    "ratelimit",
    "locks",
    "flags",
    "tabular",
    "content",
    "links",
    "compliance",
];

/// Additional Wave-2/Wave-3 vertical resource domains served directly under `/v1/projects/{ref}/{domain}`.
pub const EXTENDED_VERTICAL_DOMAINS: &[&str] = &[
    "audit-sinks",
    "auth-hook-runtime",
    "auto-branching",
    "browser",
    "capabilities",
    "connections",
    "crdt",
    "dashboard",
    "endpoints",
    "inbound-email",
    "inbound-webhooks",
    "log-drains",
    "mcp",
    "metering",
    "moderation",
    "network-restrictions",
    "pipelines",
    "platform-governance",
    "rtc",
    "sandbox",
    "scaling",
    "sync",
    "task-events",
    "usage-meter",
    "workbench",
];

pub fn is_standard_vertical_domain(candidate: &str) -> bool {
    STANDARD_VERTICAL_DOMAINS.contains(&candidate) || EXTENDED_VERTICAL_DOMAINS.contains(&candidate)
}

pub fn normalize_standard_vertical_domain(candidate: &str) -> Option<&'static str> {
    STANDARD_VERTICAL_DOMAINS
        .iter()
        .copied()
        .chain(EXTENDED_VERTICAL_DOMAINS.iter().copied())
        .find(|domain| *domain == candidate)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VerticalResource {
    pub id: String,
    pub project_ref: String,
    pub domain: String,
    pub name: String,
    pub payload: Value,
    pub created_at: String,
    pub updated_at: String,
}

pub async fn list_vertical_resources(
    pool: &Pool,
    project_ref: &str,
    domain: &str,
) -> Result<Vec<VerticalResource>, String> {
    let client = pool
        .get()
        .await
        .map_err(|e| format!("pool checkout failed: {e}"))?;
    let rows = client
        .query(
            "SELECT id::text, project_ref, domain, name, payload,
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
             FROM project_vertical_configs
             WHERE project_ref = $1 AND domain = $2
             ORDER BY created_at ASC",
            &[&project_ref, &domain],
        )
        .await
        .map_err(|e| format!("list_vertical_resources failed: {e}"))?;
    Ok(rows.iter().map(row_to_resource).collect())
}

pub async fn get_vertical_resource(
    pool: &Pool,
    project_ref: &str,
    domain: &str,
    id: &str,
) -> Result<Option<VerticalResource>, String> {
    let client = pool
        .get()
        .await
        .map_err(|e| format!("pool checkout failed: {e}"))?;
    let row = client
        .query_opt(
            "SELECT id::text, project_ref, domain, name, payload,
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
             FROM project_vertical_configs
             WHERE project_ref = $1 AND domain = $2 AND id::text = $3",
            &[&project_ref, &domain, &id],
        )
        .await
        .map_err(|e| format!("get_vertical_resource failed: {e}"))?;
    Ok(row.as_ref().map(row_to_resource))
}

pub async fn create_vertical_resource(
    pool: &Pool,
    project_ref: &str,
    domain: &str,
    name: &str,
    payload: &Value,
) -> Result<VerticalResource, String> {
    let client = pool
        .get()
        .await
        .map_err(|e| format!("pool checkout failed: {e}"))?;
    let row = client
        .query_one(
            "INSERT INTO project_vertical_configs (project_ref, domain, name, payload)
             VALUES ($1, $2, $3, $4)
             RETURNING id::text, project_ref, domain, name, payload,
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
            &[&project_ref, &domain, &name, payload],
        )
        .await
        .map_err(|e| format!("create_vertical_resource failed: {e}"))?;
    Ok(row_to_resource(&row))
}

pub async fn update_vertical_resource(
    pool: &Pool,
    project_ref: &str,
    domain: &str,
    id: &str,
    name: Option<&str>,
    payload: Option<&Value>,
) -> Result<Option<VerticalResource>, String> {
    let client = pool
        .get()
        .await
        .map_err(|e| format!("pool checkout failed: {e}"))?;
    let row = client
        .query_opt(
            "UPDATE project_vertical_configs
             SET name = COALESCE($4, name),
                 payload = COALESCE($5, payload),
                 updated_at = NOW()
             WHERE project_ref = $1 AND domain = $2 AND id::text = $3
             RETURNING id::text, project_ref, domain, name, payload,
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
            &[&project_ref, &domain, &id, &name, &payload],
        )
        .await
        .map_err(|e| format!("update_vertical_resource failed: {e}"))?;
    Ok(row.as_ref().map(row_to_resource))
}

pub async fn delete_vertical_resource(
    pool: &Pool,
    project_ref: &str,
    domain: &str,
    id: &str,
) -> Result<bool, String> {
    let client = pool
        .get()
        .await
        .map_err(|e| format!("pool checkout failed: {e}"))?;
    let affected = client
        .execute(
            "DELETE FROM project_vertical_configs
             WHERE project_ref = $1 AND domain = $2 AND id::text = $3",
            &[&project_ref, &domain, &id],
        )
        .await
        .map_err(|e| format!("delete_vertical_resource failed: {e}"))?;
    Ok(affected > 0)
}

fn row_to_resource(row: &tokio_postgres::Row) -> VerticalResource {
    VerticalResource {
        id: row.get(0),
        project_ref: row.get(1),
        domain: row.get(2),
        name: row.get(3),
        payload: row.get(4),
        created_at: row.get(5),
        updated_at: row.get(6),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn exposes_exactly_38_unique_standard_domains() {
        assert_eq!(STANDARD_VERTICAL_DOMAINS.len(), 38);
        let unique: BTreeSet<&str> = STANDARD_VERTICAL_DOMAINS.iter().copied().collect();
        assert_eq!(unique.len(), 38);
        assert!(is_standard_vertical_domain("applications"));
        assert!(is_standard_vertical_domain("compliance"));
        assert!(!is_standard_vertical_domain("not-a-domain"));
        assert_eq!(normalize_standard_vertical_domain("ai"), Some("ai"));
    }
}
