//! `:9005` Edge Runtime Host Plane: scale-to-zero worker pool scheduler, SHA-256 bytecode cache
//! verifier, authenticated per-tenant environment vault, body transfer budget enforcer, and OTLP batcher.
//!
//! Ports `packages/edge-runtime/{worker-pool,trusted-function-files,function-bytecode,tenant-env,body-transfer,otlp-exporter}.ts`.
//! Those TypeScript modules remain authoritative until real-edge-node parity tests exist.

use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use subtle::ConstantTimeEq;

pub const DEFAULT_MAX_REQUEST_BODY_BYTES: usize = 10 * 1024 * 1024; // 10 MiB
pub const DEFAULT_MAX_RESPONSE_BODY_BYTES: usize = 20 * 1024 * 1024; // 20 MiB

const FORBIDDEN_TENANT_ENV_EXACT: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "BUN_INSPECT",
    "BUN_CONFIG_FILE",
    "PATH",
];

const FORBIDDEN_TENANT_ENV_PREFIXES: &[&str] = &[
    "SUPACLOUD_INTERNAL_",
    "SUPACLOUD_MASTER_",
    "EDGE_SUPERVISOR_",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BodyTransferBudget {
    pub max_request_bytes: usize,
    pub max_response_bytes: usize,
}

impl Default for BodyTransferBudget {
    fn default() -> Self {
        Self {
            max_request_bytes: DEFAULT_MAX_REQUEST_BODY_BYTES,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BODY_BYTES,
        }
    }
}

impl BodyTransferBudget {
    pub fn check_request_len(&self, len: usize) -> Result<(), String> {
        if len > self.max_request_bytes {
            return Err(format!(
                "request payload ({len} bytes) exceeds limit ({} bytes)",
                self.max_request_bytes
            ));
        }
        Ok(())
    }

    pub fn check_response_len(&self, len: usize) -> Result<(), String> {
        if len > self.max_response_bytes {
            return Err(format!(
                "worker response payload ({len} bytes) exceeds limit ({} bytes)",
                self.max_response_bytes
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BytecodeCacheManifest {
    pub schema: String,
    pub engine_abi: String,
    pub source_sha256: String,
    pub bytecode_sha256: String,
}

pub fn attest_bytecode_cache_entry(
    cache_root: &Path,
    bytecode_path: &Path,
    manifest: &BytecodeCacheManifest,
    expected_source_sha256: &str,
    expected_engine_abi: &str,
) -> Result<(), String> {
    if manifest.schema != "supacloud.edge-bytecode.v1" {
        return Err(format!("unsupported bytecode schema '{}'", manifest.schema));
    }
    if manifest.engine_abi != expected_engine_abi {
        return Err(format!(
            "bytecode engine ABI mismatch: expected '{expected_engine_abi}', got '{}'",
            manifest.engine_abi
        ));
    }
    if !manifest
        .source_sha256
        .eq_ignore_ascii_case(expected_source_sha256)
    {
        return Err("stale bytecode cache: source SHA-256 changed".to_owned());
    }

    let canon_root =
        fs::canonicalize(cache_root).map_err(|e| format!("cache root invalid: {e}"))?;
    let meta = fs::symlink_metadata(bytecode_path)
        .map_err(|e| format!("bytecode artifact missing: {e}"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("bytecode cache artifact must be a regular non-symlink file".to_owned());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o022) != 0 {
            return Err("bytecode cache artifact is group/world-writable".to_owned());
        }
    }
    let canon_bc = fs::canonicalize(bytecode_path).map_err(|e| e.to_string())?;
    if !canon_bc.starts_with(&canon_root) {
        return Err("bytecode cache artifact escapes trusted cache root".to_owned());
    }
    let bytes = fs::read(&canon_bc).map_err(|e| e.to_string())?;
    let actual_bc_sha = hex::encode(Sha256::digest(&bytes));
    if !actual_bc_sha.eq_ignore_ascii_case(&manifest.bytecode_sha256) {
        return Err("bytecode artifact SHA-256 mismatch".to_owned());
    }
    Ok(())
}

pub fn sanitize_tenant_env_vars(
    raw_vars: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    let mut clean = BTreeMap::new();
    for (key, value) in raw_vars {
        let k = key.trim();
        if k.is_empty()
            || !k
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        {
            return Err(format!("invalid tenant environment key '{key}'"));
        }
        if FORBIDDEN_TENANT_ENV_EXACT.contains(&k)
            || FORBIDDEN_TENANT_ENV_PREFIXES
                .iter()
                .any(|p| k.starts_with(p))
        {
            return Err(format!(
                "forbidden host-privileged environment variable '{k}' rejected"
            ));
        }
        if value.contains('\0') {
            return Err(format!("NUL byte rejected in tenant env '{k}'"));
        }
        clean.insert(k.to_owned(), value.clone());
    }
    Ok(clean)
}

/// Authenticated per-tenant environment secret vault using HMAC-SHA256 derived stream cipher + Encrypt-then-MAC.
pub struct TenantEnvVault {
    master_key: Vec<u8>,
}

impl TenantEnvVault {
    pub fn new(master_secret: &[u8]) -> Result<Self, String> {
        if master_secret.len() < 16 {
            return Err("master secret must be at least 16 bytes".to_owned());
        }
        Ok(Self {
            master_key: master_secret.to_vec(),
        })
    }

    fn derive_subkey(&self, project_ref: &str, purpose: &str) -> hmac::Key {
        let root = hmac::Key::new(hmac::HMAC_SHA256, &self.master_key);
        let info = format!("supacloud-tenant-env:v1:{purpose}:{project_ref}");
        let tag = hmac::sign(&root, info.as_bytes());
        hmac::Key::new(hmac::HMAC_SHA256, tag.as_ref())
    }

    fn keystream_xor(&self, project_ref: &str, nonce: &[u8; 16], input: &[u8]) -> Vec<u8> {
        let enc_key = self.derive_subkey(project_ref, "enc");
        let mut out = Vec::with_capacity(input.len());
        let mut counter: u64 = 0;
        while out.len() < input.len() {
            let mut block_in = [0u8; 24];
            block_in[..16].copy_from_slice(nonce);
            block_in[16..].copy_from_slice(&counter.to_be_bytes());
            let stream_block = hmac::sign(&enc_key, &block_in);
            for &b in stream_block.as_ref() {
                if out.len() == input.len() {
                    break;
                }
                out.push(input[out.len()] ^ b);
            }
            counter += 1;
        }
        out
    }

    pub fn seal_env_bundle(
        &self,
        project_ref: &str,
        nonce: [u8; 16],
        vars: &BTreeMap<String, String>,
    ) -> Result<String, String> {
        let clean = sanitize_tenant_env_vars(vars)?;
        let plaintext = serde_json::to_vec(&clean).map_err(|e| e.to_string())?;
        let ciphertext = self.keystream_xor(project_ref, &nonce, &plaintext);
        let mac_key = self.derive_subkey(project_ref, "mac");
        let mut mac_input = Vec::with_capacity(16 + ciphertext.len());
        mac_input.extend_from_slice(&nonce);
        mac_input.extend_from_slice(&ciphertext);
        let tag = hmac::sign(&mac_key, &mac_input);

        let mut envelope = Vec::with_capacity(16 + 32 + ciphertext.len());
        envelope.extend_from_slice(&nonce);
        envelope.extend_from_slice(tag.as_ref());
        envelope.extend_from_slice(&ciphertext);
        Ok(BASE64_STD.encode(envelope))
    }

    pub fn unseal_env_bundle(
        &self,
        project_ref: &str,
        encoded: &str,
    ) -> Result<BTreeMap<String, String>, String> {
        let raw = BASE64_STD
            .decode(encoded.trim())
            .map_err(|_| "invalid base64 tenant env envelope".to_owned())?;
        if raw.len() < 48 {
            return Err("truncated tenant env envelope".to_owned());
        }
        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(&raw[..16]);
        let expected_tag = &raw[16..48];
        let ciphertext = &raw[48..];

        let mac_key = self.derive_subkey(project_ref, "mac");
        let mut mac_input = Vec::with_capacity(16 + ciphertext.len());
        mac_input.extend_from_slice(&nonce);
        mac_input.extend_from_slice(ciphertext);
        let computed = hmac::sign(&mac_key, &mac_input);
        if !bool::from(computed.as_ref().ct_eq(expected_tag)) {
            return Err("tenant env authentication tag verification failed".to_owned());
        }

        let plaintext = self.keystream_xor(project_ref, &nonce, ciphertext);
        let decoded: BTreeMap<String, String> =
            serde_json::from_slice(&plaintext).map_err(|e| e.to_string())?;
        sanitize_tenant_env_vars(&decoded)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSlotSnapshot {
    pub active_workers: usize,
    pub in_flight_requests: usize,
    pub last_used_ms: u64,
}

#[derive(Debug, Clone)]
pub struct WorkerPoolScheduler {
    pub max_workers_per_function: usize,
    pub max_in_flight_per_worker: usize,
    pub idle_ttl_ms: u64,
    slots: BTreeMap<(String, String), WorkerSlotSnapshot>,
}

impl Default for WorkerPoolScheduler {
    fn default() -> Self {
        Self::new(4, 32, 30_000)
    }
}

impl WorkerPoolScheduler {
    pub fn new(
        max_workers_per_function: usize,
        max_in_flight_per_worker: usize,
        idle_ttl_ms: u64,
    ) -> Self {
        Self {
            max_workers_per_function: max_workers_per_function.max(1),
            max_in_flight_per_worker: max_in_flight_per_worker.max(1),
            idle_ttl_ms,
            slots: BTreeMap::new(),
        }
    }

    pub fn acquire_lease(
        &mut self,
        project_ref: &str,
        slug: &str,
        now_ms: u64,
    ) -> Result<WorkerSlotSnapshot, String> {
        self.evict_idle(now_ms);
        let key = (project_ref.to_owned(), slug.to_owned());
        let entry = self.slots.entry(key).or_insert(WorkerSlotSnapshot {
            active_workers: 0,
            in_flight_requests: 0,
            last_used_ms: now_ms,
        });

        let max_capacity = self.max_workers_per_function * self.max_in_flight_per_worker;
        if entry.in_flight_requests >= max_capacity {
            return Err(format!(
                "worker pool saturated for {project_ref}/{slug} (max concurrency {max_capacity})"
            ));
        }

        entry.in_flight_requests += 1;
        let needed_workers = entry
            .in_flight_requests
            .div_ceil(self.max_in_flight_per_worker)
            .min(self.max_workers_per_function);
        if entry.active_workers < needed_workers {
            entry.active_workers = needed_workers;
        }
        entry.last_used_ms = now_ms;
        Ok(entry.clone())
    }

    pub fn release_lease(&mut self, project_ref: &str, slug: &str, now_ms: u64) {
        let key = (project_ref.to_owned(), slug.to_owned());
        if let Some(entry) = self.slots.get_mut(&key) {
            entry.in_flight_requests = entry.in_flight_requests.saturating_sub(1);
            entry.last_used_ms = now_ms;
        }
    }

    pub fn evict_idle(&mut self, now_ms: u64) -> usize {
        let ttl = self.idle_ttl_ms;
        let before = self.slots.len();
        self.slots.retain(|_, slot| {
            slot.in_flight_requests > 0 || now_ms.saturating_sub(slot.last_used_ms) < ttl
        });
        before.saturating_sub(self.slots.len())
    }

    pub fn total_active_workers(&self) -> usize {
        self.slots.values().map(|s| s.active_workers).sum()
    }

    pub fn snapshot(&self) -> BTreeMap<String, WorkerSlotSnapshot> {
        self.slots
            .iter()
            .map(|((p, f), s)| (format!("{p}/{f}"), s.clone()))
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeInvocationSpan {
    pub trace_id: String,
    pub span_id: String,
    pub project_ref: String,
    pub function_slug: String,
    pub http_status: u16,
    pub start_unix_nano: u64,
    pub end_unix_nano: u64,
}

#[derive(Debug, Clone)]
pub struct OtlpHttpBatchBuffer {
    capacity: usize,
    spans: VecDeque<EdgeInvocationSpan>,
    dropped_spans: u64,
}

impl Default for OtlpHttpBatchBuffer {
    fn default() -> Self {
        Self::new(1024)
    }
}

impl OtlpHttpBatchBuffer {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            spans: VecDeque::new(),
            dropped_spans: 0,
        }
    }

    pub fn record(&mut self, span: EdgeInvocationSpan) {
        if self.spans.len() >= self.capacity {
            self.spans.pop_front();
            self.dropped_spans += 1;
        }
        self.spans.push_back(span);
    }

    pub fn drain_otlp_json(&mut self) -> Value {
        let drained: Vec<Value> = self
            .spans
            .drain(..)
            .map(|s| {
                json!({
                    "traceId": s.trace_id,
                    "spanId": s.span_id,
                    "name": format!("edge.invoke/{}/{}", s.project_ref, s.function_slug),
                    "kind": 2,
                    "startTimeUnixNano": s.start_unix_nano.to_string(),
                    "endTimeUnixNano": s.end_unix_nano.to_string(),
                    "attributes": [
                        { "key": "supacloud.project_ref", "value": { "stringValue": s.project_ref } },
                        { "key": "supacloud.function", "value": { "stringValue": s.function_slug } },
                        { "key": "http.status_code", "value": { "intValue": s.http_status } }
                    ]
                })
            })
            .collect();

        json!({
            "droppedSpans": self.dropped_spans,
            "resourceSpans": [{
                "resource": {
                    "attributes": [
                        { "key": "service.name", "value": { "stringValue": "supacloud-edge-supervisor" } }
                    ]
                },
                "scopeSpans": [{
                    "scope": { "name": "supacloud.edge.host_plane" },
                    "spans": drained
                }]
            }]
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_tenant_env_blocks_privileged_vars_scales_pool_to_zero_and_exports_otlp() {
        let vault = TenantEnvVault::new(b"0123456789abcdef0123456789abcdef").unwrap();
        let mut bad = BTreeMap::new();
        bad.insert("LD_PRELOAD".to_owned(), "/tmp/evil.so".to_owned());
        assert!(sanitize_tenant_env_vars(&bad).is_err());

        let mut ok_env = BTreeMap::new();
        ok_env.insert("STRIPE_API_KEY".to_owned(), "sk_test_123".to_owned());
        let sealed = vault.seal_env_bundle("proj_a", [7u8; 16], &ok_env).unwrap();
        // Cross-tenant unseal must fail constant-time MAC check!
        assert!(vault.unseal_env_bundle("proj_b", &sealed).is_err());
        let unsealed = vault.unseal_env_bundle("proj_a", &sealed).unwrap();
        assert_eq!(unsealed["STRIPE_API_KEY"], "sk_test_123");

        let mut pool = WorkerPoolScheduler::new(2, 2, 5_000);
        assert_eq!(pool.total_active_workers(), 0);
        pool.acquire_lease("proj_a", "fn1", 1_000).unwrap();
        assert_eq!(pool.total_active_workers(), 1);
        pool.release_lease("proj_a", "fn1", 1_500);
        assert_eq!(pool.evict_idle(7_000), 1);
        assert_eq!(pool.total_active_workers(), 0);

        let mut otlp = OtlpHttpBatchBuffer::new(4);
        otlp.record(EdgeInvocationSpan {
            trace_id: "00112233445566778899aabbccddeeff".to_owned(),
            span_id: "0011223344556677".to_owned(),
            project_ref: "proj_a".to_owned(),
            function_slug: "fn1".to_owned(),
            http_status: 200,
            start_unix_nano: 100,
            end_unix_nano: 250,
        });
        let batch = otlp.drain_otlp_json();
        assert_eq!(
            batch["resourceSpans"][0]["scopeSpans"][0]["spans"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}
