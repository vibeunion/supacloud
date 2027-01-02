use super::Job;
use deadpool_postgres::Pool;
use serde::Deserialize;
use std::collections::BTreeSet;
use supacloud_contracts::is_operational_project_ref;
use supacloud_runtime_core::pg_pool::{build_pg_pool, validate_tenant_role_dsn};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    project_ref: String,
    queues: BTreeSet<String>,
    cells: Vec<CellConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CellConfig {
    id: String,
    database_url: String,
}

pub struct Project {
    pub id: String,
    pub queues: BTreeSet<String>,
    pub cells: Vec<Cell>,
}

pub struct Cell {
    pub id: String,
    pool: Pool,
}

impl Project {
    // Match the ASCII jobKey hash and stable cell ordering of @supacloud/db/bun.
    pub fn cell_index(&self, key: &str) -> usize {
        key.bytes().fold(0x811c9dc5u32, |h, b| {
            (h ^ u32::from(b)).wrapping_mul(0x01000193)
        }) as usize
            % self.cells.len()
    }
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn projects(bindings: Vec<Binding>) -> Result<Vec<Project>, &'static str> {
    if bindings.is_empty() || bindings.len() > 32 {
        return Err("configure 1..32 projects per ingress process");
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut pool_count = 0;
    for binding in bindings {
        let id = binding.project_ref;
        if !is_operational_project_ref(&id) || !seen.insert(id.clone()) {
            return Err("invalid or duplicate project");
        }
        if binding.queues.is_empty()
            || binding.queues.iter().any(|q| {
                !identifier(q)
                    || q.len() > 48
                    || q != &q.to_ascii_lowercase()
                    || q.starts_with("supacloud_internal_")
            })
        {
            return Err("invalid queue allowlist");
        }
        pool_count += binding.cells.len();
        if binding.cells.is_empty() || pool_count > 64 {
            return Err("configure at least one cell per project and at most 64 total");
        }
        let mut cells = Vec::<Cell>::new();
        for cfg in binding.cells {
            if !identifier(&cfg.id) || cells.iter().any(|cell| cell.id == cfg.id) {
                return Err("invalid or duplicate cell");
            }
            let dsn = validate_tenant_role_dsn(&id, &cfg.database_url)
                .map_err(|_| "invalid tenant role")?;
            let pg = dsn
                .parse::<tokio_postgres::Config>()
                .map_err(|_| "invalid tenant DSN")?;
            if pg.get_dbname() != Some(format!("supa_{id}").as_str())
                || pg.get_user() != Some(format!("role_{id}").as_str())
            {
                return Err("tenant database mismatch");
            }
            cells.push(Cell {
                id: cfg.id,
                pool: build_pg_pool(&dsn, 1).map_err(|_| "invalid pool")?,
            });
        }
        cells.sort_by(|a, b| a.id.cmp(&b.id));
        out.push(Project {
            id,
            queues: binding.queues,
            cells,
        });
    }
    Ok(out)
}

pub async fn enqueue(cell: &Cell, jobs: &[Job]) -> Result<Vec<Option<String>>, &'static str> {
    let core_jobs: Vec<supacloud_data_gateway::mqtt_ingress_core::MqttIngressJob> = jobs
        .iter()
        .map(|j| supacloud_data_gateway::mqtt_ingress_core::MqttIngressJob {
            queue: j.queue.clone(),
            key: j.key.clone(),
            body: j.body.clone(),
        })
        .collect();
    supacloud_data_gateway::mqtt_ingress_core::enqueue_mqtt_jobs_on_pool(
        &cell.pool,
        false,
        &core_jobs,
    )
    .await
}
