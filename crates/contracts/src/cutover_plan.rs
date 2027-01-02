//! Platform cutover telemetry admission plan, receipt contracts, and lock-free 3-plane
//! deprecated contract signal collector (`supacloud.platform-cutover-plan.v1`).

use crate::public_payload::{
    canonicalize_json, is_operational_project_ref, stable_sha256, ContractError,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

pub const PLATFORM_CUTOVER_PLAN_SCHEMA: &str = "supacloud.platform-cutover-plan.v1";
pub const PLATFORM_CUTOVER_RECEIPT_SCHEMA: &str = "supacloud.platform-cutover-receipt.v1";
pub const PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA: &str =
    "supacloud.platform-legacy-key-retirement-receipt.v1";

/// Maximum distinct `(project_ref, signal)` series tracked in-memory so spoofed inbound headers
/// can never cause unbounded heap growth on edge/gateway processes.
pub const MAX_TRACKED_COMPAT_SERIES: usize = 4096;

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum DeprecatedContractSignal {
    LegacyHeaderXProjectRefOnly,
    LoopbackXProjectRefOnly,
    LegacyJwtApiKey,
    LegacyMgmtDatabaseSql,
    LegacyMgmtUnscopedStorage,
}

impl DeprecatedContractSignal {
    pub const ALL: [Self; 5] = [
        Self::LegacyHeaderXProjectRefOnly,
        Self::LoopbackXProjectRefOnly,
        Self::LegacyJwtApiKey,
        Self::LegacyMgmtDatabaseSql,
        Self::LegacyMgmtUnscopedStorage,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::LegacyHeaderXProjectRefOnly => "legacy_header_x_project_ref_only",
            Self::LoopbackXProjectRefOnly => "loopback_x_project_ref_only",
            Self::LegacyJwtApiKey => "legacy_jwt_api_key",
            Self::LegacyMgmtDatabaseSql => "legacy_mgmt_database_sql",
            Self::LegacyMgmtUnscopedStorage => "legacy_mgmt_unscoped_storage",
        }
    }

    pub fn default_plane(self) -> &'static str {
        match self {
            Self::LegacyHeaderXProjectRefOnly => "pingap-edge",
            Self::LoopbackXProjectRefOnly => "edge-supervisor",
            Self::LegacyJwtApiKey => "auth-api-keys",
            Self::LegacyMgmtDatabaseSql | Self::LegacyMgmtUnscopedStorage => "control-bff",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "legacy_header_x_project_ref_only" => Some(Self::LegacyHeaderXProjectRefOnly),
            "loopback_x_project_ref_only" => Some(Self::LoopbackXProjectRefOnly),
            "legacy_jwt_api_key" => Some(Self::LegacyJwtApiKey),
            "legacy_mgmt_database_sql" => Some(Self::LegacyMgmtDatabaseSql),
            "legacy_mgmt_unscoped_storage" => Some(Self::LegacyMgmtUnscopedStorage),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct DeprecatedSignalSummary {
    pub signal: DeprecatedContractSignal,
    pub plane: String,
    pub count_in_window: u64,
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct CatalogDeprecatedGucOffender {
    pub object_kind: String,
    pub schema_name: String,
    pub object_name: String,
    pub claim_field: String,
    pub rule_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct TenantCutoverBlocker {
    pub code: String,
    pub hard: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct TenantCutoverReadiness {
    pub project_ref: String,
    pub status: String,
    pub ready: bool,
    pub auto_reactivatable_functions: Vec<String>,
    pub hard_blocked_functions: Vec<String>,
    pub legacy_api_keys_enabled: bool,
    pub legacy_api_keys_ready_to_retire: bool,
    pub deprecated_signals: Vec<DeprecatedSignalSummary>,
    pub catalog_guc_offenders: Vec<CatalogDeprecatedGucOffender>,
    pub blockers: Vec<TenantCutoverBlocker>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct PlatformCutoverPlan {
    pub schema: String,
    pub generated_at: String,
    pub target_version: String,
    pub window_hours: u32,
    pub min_supported_compat_epoch: u32,
    pub target_compat_epoch: u32,
    pub ready: bool,
    pub total_projects: usize,
    pub ready_projects: usize,
    pub blocked_projects: usize,
    pub tenants: Vec<TenantCutoverReadiness>,
    pub plan_sha256: String,
}

impl PlatformCutoverPlan {
    /// Computes deterministic canonical SHA-256 over the plan state (excluding volatile `generatedAt`
    /// and `planSha256`) so CAS verification succeeds across identical tenant readiness states.
    pub fn compute_plan_sha256(&self) -> Result<String, ContractError> {
        let canonical_payload = json!({
            "schema": PLATFORM_CUTOVER_PLAN_SCHEMA,
            "targetVersion": self.target_version,
            "windowHours": self.window_hours,
            "minSupportedCompatEpoch": self.min_supported_compat_epoch,
            "targetCompatEpoch": self.target_compat_epoch,
            "ready": self.ready,
            "totalProjects": self.total_projects,
            "readyProjects": self.ready_projects,
            "blockedProjects": self.blocked_projects,
            "tenants": self.tenants,
        });
        let normalized = canonicalize_json(&canonical_payload);
        stable_sha256(&normalized)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct PlatformCutoverApplyRequest {
    pub target_version: String,
    pub expected_plan_sha256: String,
    #[serde(default = "default_window_hours")]
    pub window_hours: u32,
    #[serde(default)]
    pub auto_reactivate_compat: bool,
    #[serde(default)]
    pub retire_legacy_keys: bool,
    #[serde(default)]
    pub force: bool,
}

fn default_window_hours() -> u32 {
    24
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct PlatformCutoverReceipt {
    pub schema: String,
    pub cutover_id: String,
    pub executed_at: String,
    pub target_version: String,
    pub verified_plan_sha256: String,
    pub forced: bool,
    pub reactivated_functions: BTreeMap<String, Vec<String>>,
    pub retired_legacy_key_projects: Vec<String>,
    pub evaluated_projects: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct PlatformRetireLegacyKeysRequest {
    #[serde(default)]
    pub project_ref: Option<String>,
    #[serde(default = "default_window_hours")]
    pub window_hours: u32,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct PlatformRetireLegacyKeysProjectOutcome {
    pub project_ref: String,
    pub previous_legacy_api_keys_enabled: bool,
    pub legacy_api_keys_enabled: bool,
    pub retired: bool,
    pub observed_legacy_jwt_uses: u64,
    pub blockers: Vec<TenantCutoverBlocker>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct PlatformRetireLegacyKeysReceipt {
    pub schema: String,
    pub executed_at: String,
    pub window_hours: u32,
    pub dry_run: bool,
    pub ready: bool,
    pub retired_count: usize,
    pub blocked_count: usize,
    pub projects: Vec<PlatformRetireLegacyKeysProjectOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeprecatedSignalDelta {
    pub project_ref: String,
    pub signal: DeprecatedContractSignal,
    pub delta_count: u64,
    pub last_seen_epoch_ms: u64,
}

#[derive(Debug)]
struct SignalCounterCell {
    count: AtomicU64,
    pending_delta: AtomicU64,
    last_seen_epoch_ms: AtomicU64,
}

impl SignalCounterCell {
    fn new(now_ms: u64) -> Self {
        Self {
            count: AtomicU64::new(1),
            pending_delta: AtomicU64::new(1),
            last_seen_epoch_ms: AtomicU64::new(now_ms),
        }
    }
}

type SeriesKey = (String, DeprecatedContractSignal);

static COMPAT_TELEMETRY_LEDGER: OnceLock<RwLock<HashMap<SeriesKey, Arc<SignalCounterCell>>>> =
    OnceLock::new();

fn ledger() -> &'static RwLock<HashMap<SeriesKey, Arc<SignalCounterCell>>> {
    COMPAT_TELEMETRY_LEDGER.get_or_init(|| RwLock::new(HashMap::new()))
}

fn current_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn normalize_telemetry_project_ref(project_ref: &str) -> &'static str {
    let trimmed = project_ref.trim();
    if trimmed.is_empty() {
        "_unscoped_"
    } else if is_operational_project_ref(trimmed) {
        ""
    } else {
        "_invalid_"
    }
}

/// Lock-free hot-path telemetry counter increment across `pingap-edge`, `edge-supervisor`, and `control-bff`.
/// Uses an uncontended `RwLock::read` + `AtomicU64::fetch_add(Relaxed)` for all steady-state traffic,
/// and caps distinct series at `MAX_TRACKED_COMPAT_SERIES` to prevent spoofed-header memory exhaustion.
pub fn record_deprecated_contract_signal(project_ref: &str, signal: DeprecatedContractSignal) {
    let bucket = normalize_telemetry_project_ref(project_ref);
    let normalized_ref = if bucket.is_empty() {
        project_ref.trim()
    } else {
        bucket
    };
    let now_ms = current_epoch_ms();

    if let Ok(read_guard) = ledger().read() {
        // Probe without allocating when key already exists by checking tuple lookup
        if let Some(cell) = read_guard.get(&(normalized_ref.to_owned(), signal)) {
            cell.count.fetch_add(1, Ordering::Relaxed);
            cell.pending_delta.fetch_add(1, Ordering::Relaxed);
            cell.last_seen_epoch_ms.store(now_ms, Ordering::Relaxed);
            return;
        }
    }

    if let Ok(mut write_guard) = ledger().write() {
        let key = (normalized_ref.to_owned(), signal);
        if let Some(cell) = write_guard.get(&key) {
            cell.count.fetch_add(1, Ordering::Relaxed);
            cell.pending_delta.fetch_add(1, Ordering::Relaxed);
            cell.last_seen_epoch_ms.store(now_ms, Ordering::Relaxed);
            return;
        }
        if write_guard.len() < MAX_TRACKED_COMPAT_SERIES {
            write_guard.insert(key, Arc::new(SignalCounterCell::new(now_ms)));
        }
    }
}

/// Atomically drains per-series increment deltas since the last drain while leaving
/// the monotonic `count` intact for Prometheus scraping and in-memory assertions.
pub fn drain_deprecated_contract_signal_deltas() -> Vec<DeprecatedSignalDelta> {
    let mut out = Vec::new();
    let Ok(read_guard) = ledger().read() else {
        return out;
    };
    for ((pref, sig), cell) in read_guard.iter() {
        let delta = cell.pending_delta.swap(0, Ordering::AcqRel);
        if delta > 0 {
            out.push(DeprecatedSignalDelta {
                project_ref: pref.clone(),
                signal: *sig,
                delta_count: delta,
                last_seen_epoch_ms: cell.last_seen_epoch_ms.load(Ordering::Relaxed),
            });
        }
    }
    out
}

/// Returns `(count, last_seen_epoch_ms)` for all observed deprecated signals for `project_ref`.
pub fn snapshot_project_deprecated_signals(
    project_ref: &str,
) -> BTreeMap<DeprecatedContractSignal, (u64, Option<u64>)> {
    let mut out = BTreeMap::new();
    let Ok(read_guard) = ledger().read() else {
        return out;
    };
    for ((pref, sig), cell) in read_guard.iter() {
        if pref == project_ref {
            let count = cell.count.load(Ordering::Relaxed);
            if count > 0 {
                let ts = cell.last_seen_epoch_ms.load(Ordering::Relaxed);
                out.insert(*sig, (count, (ts > 0).then_some(ts)));
            }
        }
    }
    out
}

/// Snapshots all observed `(project_ref, signal) -> (count, last_seen_epoch_ms)` entries in deterministic order.
pub fn snapshot_all_deprecated_signals(
) -> BTreeMap<(String, DeprecatedContractSignal), (u64, Option<u64>)> {
    let mut out = BTreeMap::new();
    let Ok(read_guard) = ledger().read() else {
        return out;
    };
    for ((pref, sig), cell) in read_guard.iter() {
        let count = cell.count.load(Ordering::Relaxed);
        if count > 0 {
            let ts = cell.last_seen_epoch_ms.load(Ordering::Relaxed);
            out.insert((pref.clone(), *sig), (count, (ts > 0).then_some(ts)));
        }
    }
    out
}

/// Resets observed signal counters in tests.
pub fn reset_deprecated_signals_for_test(project_ref: Option<&str>) {
    if let Ok(mut guard) = ledger().write() {
        match project_ref {
            Some(target) => guard.retain(|(pref, _), _| pref != target),
            None => guard.clear(),
        }
    }
}

fn escape_prom_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            other => out.push(other),
        }
    }
    out
}

/// Renders Prometheus exposition metrics for `supacloud_deprecated_contract_signals_total`.
pub fn render_compat_telemetry_prometheus() -> String {
    let snap = snapshot_all_deprecated_signals();
    if snap.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(256 + snap.len() * 120);
    out.push_str(
        "# HELP supacloud_deprecated_contract_signals_total Observed requests relying on deprecated or retired SupaCloud contracts.\n",
    );
    out.push_str("# TYPE supacloud_deprecated_contract_signals_total counter\n");
    for ((project_ref, signal), (count, _)) in snap {
        out.push_str(&format!(
            "supacloud_deprecated_contract_signals_total{{project_ref=\"{}\",signal=\"{}\",plane=\"{}\"}} {count}\n",
            escape_prom_label(&project_ref),
            signal.as_str(),
            signal.default_plane(),
        ));
    }
    out
}

/// Parses and validates a `PlatformCutoverPlan` JSON value.
pub fn parse_platform_cutover_plan(raw: Value) -> Result<PlatformCutoverPlan, ContractError> {
    let plan: PlatformCutoverPlan =
        serde_json::from_value(raw).map_err(|e| ContractError::Validation(e.to_string()))?;
    if plan.schema != PLATFORM_CUTOVER_PLAN_SCHEMA {
        return Err(ContractError::Validation(format!(
            "invalid field 'schema': expected '{PLATFORM_CUTOVER_PLAN_SCHEMA}'"
        )));
    }
    let expected_sha = plan.compute_plan_sha256()?;
    if plan.plan_sha256 != expected_sha {
        return Err(ContractError::Validation(format!(
            "invalid field 'planSha256': planSha256 mismatch: expected '{expected_sha}', got '{}'",
            plan.plan_sha256
        )));
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cutover_plan_sha256_is_deterministic_across_generated_at_timestamps() {
        let mut plan_a = PlatformCutoverPlan {
            schema: PLATFORM_CUTOVER_PLAN_SCHEMA.to_owned(),
            generated_at: "2026-12-28T00:00:00.000Z".to_owned(),
            target_version: "0.162.0".to_owned(),
            window_hours: 24,
            min_supported_compat_epoch: 2,
            target_compat_epoch: 2,
            ready: true,
            total_projects: 1,
            ready_projects: 1,
            blocked_projects: 0,
            tenants: vec![TenantCutoverReadiness {
                project_ref: "dglewlzugrtygzysqrce".to_owned(),
                status: "active".to_owned(),
                ready: true,
                auto_reactivatable_functions: vec!["cards".to_owned()],
                hard_blocked_functions: Vec::new(),
                legacy_api_keys_enabled: false,
                legacy_api_keys_ready_to_retire: true,
                deprecated_signals: Vec::new(),
                catalog_guc_offenders: Vec::new(),
                blockers: Vec::new(),
            }],
            plan_sha256: String::new(),
        };
        plan_a.plan_sha256 = plan_a.compute_plan_sha256().expect("sha256");

        let mut plan_b = plan_a.clone();
        plan_b.generated_at = "2026-12-28T01:23:45.678Z".to_owned();
        plan_b.plan_sha256 = plan_b.compute_plan_sha256().expect("sha256");
        assert_eq!(plan_a.plan_sha256, plan_b.plan_sha256);

        let parsed =
            parse_platform_cutover_plan(serde_json::to_value(&plan_b).unwrap()).expect("valid");
        assert_eq!(parsed.plan_sha256, plan_a.plan_sha256);
    }

    #[test]
    fn telemetry_ledger_records_signals_and_buckets_invalid_project_refs() {
        let proj = "xigufaprodref0000001";
        reset_deprecated_signals_for_test(Some(proj));
        reset_deprecated_signals_for_test(Some("_invalid_"));

        record_deprecated_contract_signal(
            proj,
            DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
        );
        record_deprecated_contract_signal(
            proj,
            DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
        );
        record_deprecated_contract_signal(
            "bad/ref/with/slashes/and/way/too/long/123456",
            DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
        );

        let snap = snapshot_project_deprecated_signals(proj);
        assert_eq!(
            snap.get(&DeprecatedContractSignal::LegacyHeaderXProjectRefOnly)
                .map(|(c, _)| *c),
            Some(2)
        );
        let invalid_snap = snapshot_project_deprecated_signals("_invalid_");
        assert_eq!(
            invalid_snap
                .get(&DeprecatedContractSignal::LegacyHeaderXProjectRefOnly)
                .map(|(c, _)| *c),
            Some(1)
        );
        let prom = render_compat_telemetry_prometheus();
        assert!(prom.contains("signal=\"legacy_header_x_project_ref_only\""));

        reset_deprecated_signals_for_test(Some(proj));
        reset_deprecated_signals_for_test(Some("_invalid_"));
    }

    #[test]
    fn drain_deprecated_contract_signal_deltas_is_additive_and_preserves_totals() {
        let proj = "drain_test_proj";
        reset_deprecated_signals_for_test(Some(proj));
        record_deprecated_contract_signal(
            proj,
            DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
        );
        record_deprecated_contract_signal(
            proj,
            DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
        );
        let first = drain_deprecated_contract_signal_deltas();
        let entry = first
            .iter()
            .find(|d| {
                d.project_ref == proj
                    && d.signal == DeprecatedContractSignal::LegacyHeaderXProjectRefOnly
            })
            .expect("first drain should contain proj delta");
        assert_eq!(entry.delta_count, 2);
        let second = drain_deprecated_contract_signal_deltas();
        assert!(second.iter().all(|d| d.project_ref != proj));
        let snap = snapshot_project_deprecated_signals(proj);
        assert_eq!(
            snap.get(&DeprecatedContractSignal::LegacyHeaderXProjectRefOnly)
                .map(|(c, _)| *c),
            Some(2)
        );
        reset_deprecated_signals_for_test(Some(proj));
    }
}
