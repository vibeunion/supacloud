use super::{Job, WRITERS};
use deadpool_postgres::{Object, Pool};
use serde::Deserialize;
use std::{collections::BTreeSet, time::Duration};
use supacloud_contracts::is_operational_project_ref;
use supacloud_runtime_core::pg_pool::{build_pg_pool, validate_tenant_role_dsn};
use tokio::time::timeout;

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

// One implicit transaction per cell batch. Preserve input order even when
// duplicate keys return the same previously committed message ID.
const INSERT: &str = "
    SELECT r.msg_id
    FROM unnest($1::text[], $2::jsonb[], $3::text[]) WITH ORDINALITY AS i(q, body, k, n)
    CROSS JOIN LATERAL pgmq_public.send_idempotent(i.q, i.body, i.k, 0) AS r
    ORDER BY i.n";

pub async fn enqueue(cell: &Cell, jobs: &[Job]) -> Result<Vec<Option<String>>, &'static str> {
    let _permit = WRITERS.acquire().await.map_err(|_| "writer stopped")?;
    let client = cell
        .pool
        .get()
        .await
        .map_err(|_| "tenant database unavailable")?;
    let statement = timeout(Duration::from_secs(5), client.prepare_cached(INSERT))
        .await
        .map_err(|_| "tenant prepare timeout")?
        .map_err(|_| "tenant queue module unavailable")?;
    let queues: Vec<_> = jobs.iter().map(|j| j.queue.as_str()).collect();
    let bodies: Vec<_> = jobs.iter().map(|j| &j.body).collect();
    let keys: Vec<_> = jobs.iter().map(|j| j.key.as_str()).collect();
    let mut results = vec![None; jobs.len()];
    let mut ranges = Vec::new();
    ranges.push(0..jobs.len());
    while let Some(range) = ranges.pop() {
        let result = timeout(
            Duration::from_secs(5),
            client.query(
                &statement,
                &[
                    &&queues[range.clone()],
                    &&bodies[range.clone()],
                    &&keys[range.clone()],
                ],
            ),
        )
        .await;
        match result {
            Ok(Ok(rows)) if rows.len() == range.len() => {
                for (i, row) in range.zip(rows) {
                    let id: String = row.try_get(0).map_err(|_| "missing receipt")?;
                    if !id.parse::<i64>().is_ok_and(|id| id > 0) {
                        return Err("invalid receipt");
                    }
                    results[i] = Some(id);
                }
            }
            Ok(Err(e)) if e.code().is_some_and(|code| code.code().starts_with("22")) => {
                // Only deterministic data exceptions (including key conflicts)
                // are safe to bisect. A singleton receives a negative receipt.
                if range.len() > 1 {
                    let mid = range.start + range.len() / 2;
                    ranges.push(mid..range.end);
                    ranges.push(range.start..mid);
                }
            }
            Err(_) => {
                drop(Object::take(client));
                return Err("tenant write timeout");
            }
            _ => return Err("tenant write unconfirmed"),
        }
    }
    Ok(results)
}
