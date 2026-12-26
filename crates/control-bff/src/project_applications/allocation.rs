//! Native Rust PostgreSQL port allocation & retirement for Application Runtime
//! (`application_runtime_allocations` + `application_runtime_ports`, range `20000-29999`).

use super::*;
use std::net::TcpListener;

const PORT_ALLOCATION_LOCK_NAMESPACE: &str = "supacloud-application-runtime-ports-v1";
const DEFAULT_PORT_RANGE_START: u16 = 20_000;
const DEFAULT_PORT_RANGE_END: u16 = 29_999;

#[derive(Debug, Clone)]
pub(super) struct RuntimeAllocationRecord {
    pub(super) configuration_id: String,
    pub(super) request_fingerprint: String,
    pub(super) runtime: Value,
    pub(super) retired_at: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub(super) enum AllocationErrorKind {
    Conflict,
    Invalid,
    Unavailable,
}

#[derive(Debug, Clone)]
pub(super) struct AllocationError {
    pub(super) kind: AllocationErrorKind,
    pub(super) code: &'static str,
    pub(super) message: String,
}

impl AllocationError {
    fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind: AllocationErrorKind::Conflict,
            code,
            message: message.into(),
        }
    }

    fn invalid(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind: AllocationErrorKind::Invalid,
            code,
            message: message.into(),
        }
    }

    fn unavailable(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind: AllocationErrorKind::Unavailable,
            code,
            message: message.into(),
        }
    }

    pub(super) fn into_response(self) -> Response {
        let status = match self.kind {
            AllocationErrorKind::Conflict => StatusCode::CONFLICT,
            AllocationErrorKind::Invalid => StatusCode::BAD_REQUEST,
            AllocationErrorKind::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        };
        app_error(status, self.code, self.message)
    }
}

fn configured_port_range() -> Result<(u16, u16), AllocationError> {
    let raw = std::env::var("SUPACLOUD_APPLICATION_RUNTIME_PORT_RANGE")
        .or_else(|_| std::env::var("APPLICATION_RUNTIME_PORT_RANGE"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let Some(raw) = raw else {
        return Ok((DEFAULT_PORT_RANGE_START, DEFAULT_PORT_RANGE_END));
    };
    let Some((start_s, end_s)) = raw.split_once('-') else {
        return Err(AllocationError::invalid(
            "APPLICATION_PORT_RANGE_INVALID",
            "Invalid application runtime port range",
        ));
    };
    let start = start_s.parse::<u16>().map_err(|_| {
        AllocationError::invalid(
            "APPLICATION_PORT_RANGE_INVALID",
            "Invalid application runtime port range start",
        )
    })?;
    let end = end_s.parse::<u16>().map_err(|_| {
        AllocationError::invalid(
            "APPLICATION_PORT_RANGE_INVALID",
            "Invalid application runtime port range end",
        )
    })?;
    if start < 1024 || end < start {
        return Err(AllocationError::invalid(
            "APPLICATION_PORT_RANGE_INVALID",
            "Application runtime port range must be >= 1024 and start <= end",
        ));
    }
    Ok((start, end))
}

fn is_loopback_port_available(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

pub(super) fn allocation_request_fingerprint(
    configuration_id: &str,
    activation_id: &str,
    environment_id: &str,
    bun_version: &str,
    release: &Value,
    delivery_tiers: &BTreeMap<String, String>,
) -> String {
    let mut runtime = Map::new();
    runtime.insert("activationId".to_owned(), json!(activation_id));
    runtime.insert("bunVersion".to_owned(), json!(bun_version));
    if !delivery_tiers.is_empty() {
        runtime.insert(
            "deliveryTiers".to_owned(),
            serde_json::to_value(delivery_tiers).unwrap_or_else(|_| json!({})),
        );
    }
    runtime.insert("environmentId".to_owned(), json!(environment_id));
    runtime.insert("release".to_owned(), release.clone());
    stable_sha256(&json!({
        "configurationId": configuration_id,
        "runtime": Value::Object(runtime),
    }))
}

async fn read_allocation_row_tx(
    tx: &tokio_postgres::Transaction<'_>,
    project_ref: &str,
    activation_uuid: Uuid,
) -> Result<Option<(RuntimeAllocationRecord, Value, Option<String>)>, AllocationError> {
    let row = tx
        .query_opt(
            "SELECT allocation.configuration_id::text,
                    allocation.request_fingerprint,
                    allocation.runtime,
                    CASE WHEN allocation.retired_at IS NULL THEN NULL
                         ELSE to_char(allocation.retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
                    END,
                    allocation.retirement_fingerprint,
                    COALESCE((
                      SELECT jsonb_object_agg(port.target, port.port)
                      FROM application_runtime_ports port
                      WHERE port.project_ref = allocation.project_ref
                        AND port.activation_id = allocation.activation_id
                    ), '{}'::jsonb) AS owned_ports
             FROM application_runtime_allocations allocation
             WHERE allocation.project_ref = $1 AND allocation.activation_id = $2",
            &[&project_ref, &activation_uuid],
        )
        .await
        .map_err(|err| {
            AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
                format!("Port allocation query failed: {err}"),
            )
        })?;
    let Some(row) = row else {
        return Ok(None);
    };
    let rec = RuntimeAllocationRecord {
        configuration_id: row.get(0),
        request_fingerprint: row.get(1),
        runtime: row.get(2),
        retired_at: row.get(3),
    };
    let ret_fp: Option<String> = row.get(4);
    let owned_ports: Value = row.get(5);
    Ok(Some((rec, owned_ports, ret_fp)))
}

fn validate_stored_allocation(
    project_ref: &str,
    activation_id: &str,
    rec: &RuntimeAllocationRecord,
    owned_ports: &Value,
) -> Result<(), AllocationError> {
    let release = rec.runtime.get("release").ok_or_else(|| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_CORRUPT",
            "Missing release in allocation",
        )
    })?;
    let rt_act = rec
        .runtime
        .get("activationId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let rt_env = rec
        .runtime
        .get("environmentId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let rt_bun = rec
        .runtime
        .get("bunVersion")
        .and_then(Value::as_str)
        .unwrap_or("1.5.0");
    let rt_proj = release
        .get("project_ref")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let rt_delivery_tiers: BTreeMap<String, String> = match rec.runtime.get("deliveryTiers") {
        None => BTreeMap::new(),
        Some(Value::Object(map)) if !map.is_empty() => {
            let mut parsed = BTreeMap::new();
            for (k, v) in map {
                let Some(tier_s) = v.as_str() else {
                    return Err(AllocationError::unavailable(
                        "APPLICATION_PORT_ALLOCATION_CORRUPT",
                        "Invalid deliveryTiers entry in stored allocation",
                    ));
                };
                if !valid_target_name(k) || !valid_non_default_delivery_tier(tier_s) {
                    return Err(AllocationError::unavailable(
                        "APPLICATION_PORT_ALLOCATION_CORRUPT",
                        "Invalid deliveryTiers target or tier in stored allocation",
                    ));
                }
                parsed.insert(k.clone(), tier_s.to_owned());
            }
            parsed
        }
        Some(_) => {
            return Err(AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_CORRUPT",
                "Non-canonical deliveryTiers in stored allocation",
            ));
        }
    };
    let expected_fp = allocation_request_fingerprint(
        &rec.configuration_id,
        rt_act,
        rt_env,
        rt_bun,
        release,
        &rt_delivery_tiers,
    );
    let rt_ports = rec.runtime.get("ports").unwrap_or(&Value::Null);
    if rt_proj != project_ref
        || rt_act != activation_id
        || expected_fp != rec.request_fingerprint
        || (rec.retired_at.is_none() && canonical_json(owned_ports) != canonical_json(rt_ports))
        || (rec.retired_at.is_some() && canonical_json(owned_ports) != "{}")
    {
        return Err(AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_CORRUPT",
            "Stored port allocation failed integrity verification",
        ));
    }
    Ok(())
}

async fn load_persisted_tenant_ports(
    tx: &tokio_postgres::Transaction<'_>,
) -> Result<BTreeSet<u16>, AllocationError> {
    let rows = tx
        .query(
            "SELECT COALESCE(config, '{}'::jsonb), dataplane_port, postrust_port
             FROM projects WHERE deleted_at IS NULL",
            &[],
        )
        .await
        .map_err(|err| {
            AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
                format!("Tenant port query failed: {err}"),
            )
        })?;
    let mut ports = BTreeSet::new();
    for row in rows {
        let cfg: Value = row.get(0);
        let dp_col: Option<i32> = row.get(1);
        let pr_col: Option<i32> = row.get(2);
        for col in [dp_col, pr_col].into_iter().flatten() {
            if let Ok(p) = u16::try_from(col) {
                if p > 0 {
                    ports.insert(p);
                }
            }
        }
        for key in [
            "postrust_port",
            "postgrest_port",
            "dataplane_port",
            "gotrue_port",
        ] {
            if let Some(val) = cfg.get(key) {
                if let Some(n) = val.as_u64().and_then(|n| u16::try_from(n).ok()) {
                    if n > 0 {
                        ports.insert(n);
                    }
                } else if let Some(n) = val.as_str().and_then(|s| s.trim().parse::<u16>().ok()) {
                    if n > 0 {
                        ports.insert(n);
                    }
                }
            }
        }
    }
    Ok(ports)
}

pub(super) async fn read_runtime_allocation(
    state: &ControlBffState,
    project_ref: &str,
    activation_id: &str,
) -> Result<Option<RuntimeAllocationRecord>, AllocationError> {
    let activation_uuid = Uuid::parse_str(activation_id).map_err(|_| {
        AllocationError::invalid(
            "APPLICATION_PORT_ALLOCATION_IDENTITY_INVALID",
            "Invalid activation UUID",
        )
    })?;
    let mut client = meta_client(state).await.map_err(|_| {
        AllocationError::unavailable(
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            "Control-plane database unavailable",
        )
    })?;
    let tx = client.transaction().await.map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Transaction failed: {err}"),
        )
    })?;
    let Some((rec, owned_ports, _)) =
        read_allocation_row_tx(&tx, project_ref, activation_uuid).await?
    else {
        return Ok(None);
    };
    validate_stored_allocation(project_ref, activation_id, &rec, &owned_ports)?;
    Ok(Some(rec))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn allocate_runtime_ports(
    state: &ControlBffState,
    project_ref: &str,
    activation_id: &str,
    environment_id: &str,
    configuration_id: &str,
    bun_version: &str,
    release: &Value,
    delivery_tiers: &BTreeMap<String, String>,
) -> Result<RuntimeAllocationRecord, AllocationError> {
    let activation_uuid = Uuid::parse_str(activation_id).map_err(|_| {
        AllocationError::invalid(
            "APPLICATION_PORT_ALLOCATION_IDENTITY_INVALID",
            "Invalid activation_id",
        )
    })?;
    let configuration_uuid = Uuid::parse_str(configuration_id).map_err(|_| {
        AllocationError::invalid(
            "APPLICATION_CONFIGURATION_INVALID_ID",
            "Invalid configuration_id",
        )
    })?;
    let bun = if bun_version.trim().is_empty() {
        "1.5.0"
    } else {
        bun_version.trim()
    };
    let fingerprint = allocation_request_fingerprint(
        configuration_id,
        activation_id,
        environment_id,
        bun,
        release,
        delivery_tiers,
    );

    let mut client = meta_client(state).await.map_err(|_| {
        AllocationError::unavailable(
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            "Control-plane database unavailable",
        )
    })?;
    let tx = client.transaction().await.map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Allocation transaction failed: {err}"),
        )
    })?;
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&PORT_ALLOCATION_LOCK_NAMESPACE],
    )
    .await
    .map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Allocation lock failed: {err}"),
        )
    })?;

    if let Some((existing, owned_ports, _)) =
        read_allocation_row_tx(&tx, project_ref, activation_uuid).await?
    {
        if existing.retired_at.is_some() {
            return Err(AllocationError::conflict(
                "APPLICATION_PORT_ALLOCATION_RETIRED",
                "Activation allocation has already been retired",
            ));
        }
        if existing.request_fingerprint != fingerprint {
            return Err(AllocationError::conflict(
                "APPLICATION_PORT_ALLOCATION_CONFLICT",
                "Activation ID already allocated with different parameters",
            ));
        }
        validate_stored_allocation(project_ref, activation_id, &existing, &owned_ports)?;
        return Ok(existing);
    }

    let (range_start, range_end) = configured_port_range()?;
    let claimed_rows = tx
        .query("SELECT port FROM application_runtime_ports", &[])
        .await
        .map_err(|err| {
            AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
                format!("Claimed ports query failed: {err}"),
            )
        })?;
    let mut unavailable = load_persisted_tenant_ports(&tx).await?;
    for r in claimed_rows {
        let p: i32 = r.get(0);
        if let Ok(port) = u16::try_from(p) {
            unavailable.insert(port);
        }
    }

    let mut http_targets: Vec<String> = release
        .get("targets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|t| t.get("kind").and_then(Value::as_str) == Some("http"))
        .filter_map(|t| t.get("name").and_then(Value::as_str).map(str::to_owned))
        .collect();
    http_targets.sort();

    let size = u32::from(range_end - range_start) + 1;
    let start_offset = u32::from_str_radix(&fingerprint[..8], 16).unwrap_or(0) % size;
    let mut scanned: u32 = 0;
    let mut ports_map = Map::new();
    let mut allocated_vec: Vec<(String, u16)> = Vec::new();

    for target_name in http_targets {
        let mut selected: Option<u16> = None;
        while scanned < size {
            let candidate_offset = (start_offset + scanned) % size;
            scanned += 1;
            let port = range_start + (candidate_offset as u16);
            if !unavailable.contains(&port) && is_loopback_port_available(port) {
                unavailable.insert(port);
                selected = Some(port);
                break;
            }
        }
        let Some(port) = selected else {
            return Err(AllocationError::unavailable(
                "APPLICATION_PORT_RANGE_EXHAUSTED",
                "No free loopback ports remaining in application runtime port range",
            ));
        };
        ports_map.insert(target_name.clone(), json!(port));
        allocated_vec.push((target_name, port));
    }

    let mut runtime_obj = Map::new();
    runtime_obj.insert("release".to_owned(), release.clone());
    runtime_obj.insert("activationId".to_owned(), json!(activation_id));
    runtime_obj.insert("environmentId".to_owned(), json!(environment_id));
    runtime_obj.insert("bunVersion".to_owned(), json!(bun));
    runtime_obj.insert("ports".to_owned(), Value::Object(ports_map));
    if !delivery_tiers.is_empty() {
        runtime_obj.insert(
            "deliveryTiers".to_owned(),
            serde_json::to_value(delivery_tiers).unwrap_or_else(|_| json!({})),
        );
    }
    let runtime_value = Value::Object(runtime_obj);

    tx.execute(
        "INSERT INTO application_runtime_allocations
           (project_ref, activation_id, configuration_id, request_fingerprint, runtime)
         VALUES ($1, $2, $3, $4, $5)",
        &[
            &project_ref,
            &activation_uuid,
            &configuration_uuid,
            &fingerprint,
            &runtime_value,
        ],
    )
    .await
    .map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Allocation insert failed: {err}"),
        )
    })?;

    for (target_name, port) in &allocated_vec {
        let port_i32 = i32::from(*port);
        tx.execute(
            "INSERT INTO application_runtime_ports (project_ref, activation_id, target, port)
             VALUES ($1, $2, $3, $4)",
            &[&project_ref, &activation_uuid, target_name, &port_i32],
        )
        .await
        .map_err(|err| {
            AllocationError::conflict(
                "APPLICATION_PORT_ALLOCATION_CONFLICT",
                format!("Port insert conflict: {err}"),
            )
        })?;
    }

    let (stored, owned_ports, _) = read_allocation_row_tx(&tx, project_ref, activation_uuid)
        .await?
        .ok_or_else(|| {
            AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_MISSING",
                "Inserted port allocation missing on readback",
            )
        })?;
    validate_stored_allocation(project_ref, activation_id, &stored, &owned_ports)?;
    tx.commit().await.map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Allocation commit failed: {err}"),
        )
    })?;
    Ok(stored)
}

pub(super) async fn retire_runtime_allocation_record(
    state: &ControlBffState,
    project_ref: &str,
    activation_id: &str,
    expected_fingerprint: &str,
    expected_runtime: &Value,
) -> Result<RuntimeAllocationRecord, AllocationError> {
    let activation_uuid = Uuid::parse_str(activation_id).map_err(|_| {
        AllocationError::invalid(
            "APPLICATION_PORT_ALLOCATION_IDENTITY_INVALID",
            "Invalid activation UUID",
        )
    })?;
    let retirement_fingerprint = stable_sha256(&json!({
        "schema": "supacloud.application-runtime-retirement.v1",
        "projectRef": project_ref,
        "activationId": activation_id,
        "requestFingerprint": expected_fingerprint,
    }));

    let mut client = meta_client(state).await.map_err(|_| {
        AllocationError::unavailable(
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            "Control-plane database unavailable",
        )
    })?;
    let tx = client.transaction().await.map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Retirement transaction failed: {err}"),
        )
    })?;
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&PORT_ALLOCATION_LOCK_NAMESPACE],
    )
    .await
    .map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Retirement lock failed: {err}"),
        )
    })?;

    let (current, owned_ports, _) = read_allocation_row_tx(&tx, project_ref, activation_uuid)
        .await?
        .ok_or_else(|| {
            AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_MISSING",
                "Port allocation does not exist",
            )
        })?;
    validate_stored_allocation(project_ref, activation_id, &current, &owned_ports)?;
    if current.retired_at.is_some() {
        return Ok(current);
    }
    if current.request_fingerprint != expected_fingerprint
        || canonical_json(&current.runtime) != canonical_json(expected_runtime)
    {
        return Err(AllocationError::conflict(
            "APPLICATION_PORT_ALLOCATION_CHANGED",
            "Port allocation changed during retirement verification",
        ));
    }

    tx.execute(
        "DELETE FROM application_runtime_ports WHERE project_ref = $1 AND activation_id = $2",
        &[&project_ref, &activation_uuid],
    )
    .await
    .map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Failed to delete retired runtime ports: {err}"),
        )
    })?;

    tx.execute(
        "UPDATE application_runtime_allocations
         SET retired_at = clock_timestamp(), retirement_fingerprint = $3
         WHERE project_ref = $1 AND activation_id = $2",
        &[&project_ref, &activation_uuid, &retirement_fingerprint],
    )
    .await
    .map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Failed to mark runtime allocation retired: {err}"),
        )
    })?;

    let (retired, retired_ports, stored_ret_fp) =
        read_allocation_row_tx(&tx, project_ref, activation_uuid)
            .await?
            .ok_or_else(|| {
                AllocationError::unavailable(
                    "APPLICATION_PORT_RETIREMENT_UNCONFIRMED",
                    "Retired allocation missing on readback",
                )
            })?;
    validate_stored_allocation(project_ref, activation_id, &retired, &retired_ports)?;
    if retired.retired_at.is_none()
        || stored_ret_fp.as_deref() != Some(retirement_fingerprint.as_str())
    {
        return Err(AllocationError::unavailable(
            "APPLICATION_PORT_RETIREMENT_UNCONFIRMED",
            "Port allocation retirement unconfirmed",
        ));
    }
    tx.commit().await.map_err(|err| {
        AllocationError::unavailable(
            "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
            format!("Retirement commit failed: {err}"),
        )
    })?;
    Ok(retired)
}

pub(super) async fn list_unretired_allocations_for_application(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
) -> Result<Vec<(String, String, String, RuntimeAllocationRecord)>, AllocationError> {
    let client = meta_client(state).await.map_err(|_| {
        AllocationError::unavailable(
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            "Control-plane database unavailable",
        )
    })?;
    let rows = client
        .query(
            "SELECT activation_id::text,
                    configuration_id::text,
                    request_fingerprint,
                    runtime
             FROM application_runtime_allocations
             WHERE project_ref = $1 AND retired_at IS NULL
             ORDER BY created_at DESC",
            &[&project_ref],
        )
        .await
        .map_err(|err| {
            AllocationError::unavailable(
                "APPLICATION_PORT_ALLOCATION_UNAVAILABLE",
                format!("Failed to list active allocations: {err}"),
            )
        })?;
    let mut out = Vec::new();
    for row in rows {
        let act_id: String = row.get(0);
        let cfg_id: String = row.get(1);
        let fp: String = row.get(2);
        let runtime: Value = row.get(3);
        if runtime
            .pointer("/release/application_id")
            .and_then(Value::as_str)
            == Some(application_id)
        {
            let env_id = runtime
                .get("environmentId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let rel_id = runtime
                .pointer("/release/release_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            out.push((
                act_id,
                env_id,
                rel_id,
                RuntimeAllocationRecord {
                    configuration_id: cfg_id,
                    request_fingerprint: fp,
                    runtime,
                    retired_at: None,
                },
            ));
        }
    }
    Ok(out)
}
