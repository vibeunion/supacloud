use crate::studio_session::BoxFuture;
use deadpool_postgres::Pool;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::SystemTime;
use supacloud_runtime_core::security::{format_iso8601_utc_ms, system_time_to_ms};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectCatalogEntry {
    pub id: String,
    pub project_ref: String,
    pub name: String,
    pub status: String,
    pub region: String,
    pub db_name: String,
    pub db_user: String,
    pub secret_key_hash: Option<String>,
    pub created_at_iso: String,
    pub updated_at_iso: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StudioCompatDatabase {
    pub host: String,
    pub name: String,
    pub user: String,
    pub port: u16,
    pub pool_size: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StudioCompatEndpoint {
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StudioCompatProject {
    pub id: String,
    #[serde(rename = "ref")]
    pub project_ref: String,
    pub name: String,
    pub status: String,
    pub region: String,
    pub organization_id: String,
    pub cloud_provider: String,
    pub inserted_at: String,
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "connectionString")]
    pub connection_string: Option<String>,
    pub database: StudioCompatDatabase,
    pub api: StudioCompatEndpoint,
    pub studio: StudioCompatEndpoint,
    pub services: Vec<serde_json::Value>,
    pub rest: serde_json::Value,
    pub realtime: bool,
}

impl ProjectCatalogEntry {
    pub fn to_studio_compat(&self, include_detail_fields: bool) -> StudioCompatProject {
        let status_upper = if self.status.trim().is_empty() {
            "ACTIVE_HEALTHY".to_owned()
        } else {
            self.status.to_ascii_uppercase()
        };
        StudioCompatProject {
            id: self.id.clone(),
            project_ref: self.project_ref.clone(),
            name: self.name.clone(),
            status: status_upper,
            region: if self.region.is_empty() {
                "local".to_owned()
            } else {
                self.region.clone()
            },
            organization_id: "default".to_owned(),
            cloud_provider: "localhost".to_owned(),
            inserted_at: self.created_at_iso.clone(),
            updated_at: self.updated_at_iso.clone(),
            created_at: include_detail_fields.then(|| self.created_at_iso.clone()),
            connection_string: include_detail_fields.then(String::new),
            database: StudioCompatDatabase {
                host: "localhost".to_owned(),
                name: if self.db_name.is_empty() {
                    format!("supa_{}", self.project_ref)
                } else {
                    self.db_name.clone()
                },
                user: if self.db_user.is_empty() {
                    format!("role_{}", self.project_ref)
                } else {
                    self.db_user.clone()
                },
                port: 5432,
                pool_size: 20,
            },
            api: StudioCompatEndpoint { url: String::new() },
            studio: StudioCompatEndpoint { url: String::new() },
            services: Vec::new(),
            rest: serde_json::json!({}),
            realtime: false,
        }
    }
}

pub trait ProjectCatalogStore: Send + Sync {
    fn list_projects(&self) -> BoxFuture<'_, Vec<ProjectCatalogEntry>>;
    fn get_project<'a>(
        &'a self,
        project_ref: &'a str,
    ) -> BoxFuture<'a, Option<ProjectCatalogEntry>>;
    fn find_active_ref_by_secret_hash<'a>(
        &'a self,
        secret_key_hash: &'a str,
    ) -> BoxFuture<'a, Option<String>>;
}

#[derive(Clone, Default)]
pub struct InMemoryProjectCatalogStore {
    entries: Arc<Mutex<Vec<ProjectCatalogEntry>>>,
}

impl InMemoryProjectCatalogStore {
    pub fn new(initial: Vec<ProjectCatalogEntry>) -> Self {
        Self {
            entries: Arc::new(Mutex::new(initial)),
        }
    }

    pub fn push(&self, entry: ProjectCatalogEntry) {
        self.entries.lock().push(entry);
    }
}

impl ProjectCatalogStore for InMemoryProjectCatalogStore {
    fn list_projects(&self) -> BoxFuture<'_, Vec<ProjectCatalogEntry>> {
        Box::pin(async move { self.entries.lock().clone() })
    }

    fn get_project<'a>(
        &'a self,
        project_ref: &'a str,
    ) -> BoxFuture<'a, Option<ProjectCatalogEntry>> {
        Box::pin(async move {
            let guard = self.entries.lock();
            if let Some(exact) = guard.iter().find(|p| p.project_ref == project_ref) {
                return Some(exact.clone());
            }
            if project_ref == "default" {
                return guard.first().cloned();
            }
            None
        })
    }

    fn find_active_ref_by_secret_hash<'a>(
        &'a self,
        secret_key_hash: &'a str,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let guard = self.entries.lock();
            guard
                .iter()
                .find(|p| {
                    p.status.eq_ignore_ascii_case("active")
                        && p.secret_key_hash.as_deref() == Some(secret_key_hash)
                })
                .map(|p| p.project_ref.clone())
        })
    }
}

#[derive(Clone)]
pub struct PostgresProjectCatalogStore {
    pool: Pool,
}

impl PostgresProjectCatalogStore {
    pub fn new(pool: Pool) -> Self {
        Self { pool }
    }
}

fn map_project_row(row: &tokio_postgres::Row) -> ProjectCatalogEntry {
    let created: Option<SystemTime> = row.get("created_at");
    let updated: Option<SystemTime> = row.get("updated_at");
    ProjectCatalogEntry {
        id: row.get("id"),
        project_ref: row.get("ref"),
        name: row.get("name"),
        status: row
            .get::<_, Option<String>>("status")
            .unwrap_or_else(|| "active".to_owned()),
        region: row
            .get::<_, Option<String>>("region")
            .unwrap_or_else(|| "local".to_owned()),
        db_name: row.get("db_name"),
        db_user: row.get("db_user"),
        secret_key_hash: row.get("secret_key_hash"),
        created_at_iso: created
            .map(|t| format_iso8601_utc_ms(system_time_to_ms(t)))
            .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_owned()),
        updated_at_iso: updated.map(|t| format_iso8601_utc_ms(system_time_to_ms(t))),
    }
}

impl ProjectCatalogStore for PostgresProjectCatalogStore {
    fn list_projects(&self) -> BoxFuture<'_, Vec<ProjectCatalogEntry>> {
        Box::pin(async move {
            let Ok(client) = self.pool.get().await else {
                return Vec::new();
            };
            let Ok(rows) = client
                .query(
                    "SELECT id::text AS id, ref, name, status, region, db_name, db_user,
                            secret_key_hash, created_at, updated_at
                     FROM projects
                     WHERE deleted_at IS NULL
                     ORDER BY created_at ASC",
                    &[],
                )
                .await
            else {
                return Vec::new();
            };
            rows.iter().map(map_project_row).collect()
        })
    }

    fn get_project<'a>(
        &'a self,
        project_ref: &'a str,
    ) -> BoxFuture<'a, Option<ProjectCatalogEntry>> {
        Box::pin(async move {
            let client = self.pool.get().await.ok()?;
            if let Some(row) = client
                .query_opt(
                    "SELECT id::text AS id, ref, name, status, region, db_name, db_user,
                            secret_key_hash, created_at, updated_at
                     FROM projects
                     WHERE ref = $1 AND deleted_at IS NULL
                     LIMIT 1",
                    &[&project_ref],
                )
                .await
                .ok()?
            {
                return Some(map_project_row(&row));
            }
            if project_ref == "default" {
                let row = client
                    .query_opt(
                        "SELECT id::text AS id, ref, name, status, region, db_name, db_user,
                                secret_key_hash, created_at, updated_at
                         FROM projects
                         WHERE deleted_at IS NULL
                         ORDER BY created_at ASC
                         LIMIT 1",
                        &[],
                    )
                    .await
                    .ok()??;
                return Some(map_project_row(&row));
            }
            None
        })
    }

    fn find_active_ref_by_secret_hash<'a>(
        &'a self,
        secret_key_hash: &'a str,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let client = self.pool.get().await.ok()?;
            let row = client
                .query_opt(
                    "SELECT ref
                     FROM projects
                     WHERE secret_key_hash = $1
                       AND deleted_at IS NULL
                       AND lower(status) = 'active'
                     LIMIT 1",
                    &[&secret_key_hash],
                )
                .await
                .ok()??;
            Some(row.get("ref"))
        })
    }
}
