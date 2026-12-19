use crate::pgredis::PGREDIS_NAMESPACE;
use bytes::Bytes;
use moka::policy::Expiry;
use moka::sync::Cache;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct TenantL1Options {
    pub max_entries: usize,
    pub ttl_ms: u64,
    pub negative_ttl_ms: u64,
    pub max_bytes: usize,
    pub max_entry_bytes: usize,
}

impl Default for TenantL1Options {
    fn default() -> Self {
        Self {
            max_entries: 2_000,
            ttl_ms: 30_000,
            negative_ttl_ms: 0,
            max_bytes: 16 * 1024 * 1024,
            max_entry_bytes: 256 * 1024,
        }
    }
}

#[derive(Debug, Clone)]
struct L1Entry {
    raw_json: Option<Bytes>,
    expires_at_ms: Option<u64>,
    ttl_duration: Option<Duration>,
    byte_len: usize,
}

struct DynamicL1Expiry;

impl Expiry<String, L1Entry> for DynamicL1Expiry {
    fn expire_after_create(
        &self,
        _key: &String,
        value: &L1Entry,
        _created_at: Instant,
    ) -> Option<Duration> {
        value.ttl_duration
    }

    fn expire_after_update(
        &self,
        _key: &String,
        value: &L1Entry,
        _updated_at: Instant,
        _duration_until_expiry: Option<Duration>,
    ) -> Option<Duration> {
        value.ttl_duration
    }
}

#[derive(Debug, Clone, Default)]
pub struct L1StatsSnapshot {
    pub size: usize,
    pub hits: u64,
    pub misses: u64,
    pub negative_hits: u64,
    pub inflight_reads: usize,
    pub coalesced_reads: u64,
    pub bytes: usize,
    pub paused: bool,
}

pub enum L1Lookup {
    Hit(Option<Bytes>),
    Miss { generation: u64 },
}

pub enum SingleflightAcquire {
    Leader {
        generation: u64,
        tx: broadcast::Sender<Result<Option<Bytes>, String>>,
    },
    Follower(broadcast::Receiver<Result<Option<Bytes>, String>>),
}

/// Concurrent TinyLFU L1 cache powered by `moka::sync::Cache` with per-entry variable TTL,
/// byte-budget eviction, singleflight read coalescing, and `LISTEN/NOTIFY` pause-on-disconnect safety.
type SingleflightSender = broadcast::Sender<Result<Option<Bytes>, String>>;

pub struct TenantL1Cache {
    opts: TenantL1Options,
    instance_id: String,
    entries_cache: Option<Cache<String, L1Entry>>,
    paused: AtomicBool,
    generation: AtomicU64,
    hits: AtomicU64,
    misses: AtomicU64,
    negative_hits: AtomicU64,
    coalesced_reads: AtomicU64,
    inflight: Mutex<HashMap<String, SingleflightSender>>,
}

impl TenantL1Cache {
    pub fn new(opts: TenantL1Options, paused_initially: bool) -> Self {
        let entries_cache = if opts.max_entries == 0 {
            None
        } else if opts.max_bytes > 0 {
            // Track both byte weight and entry ceiling safely: each entry weighs `max(1, byte_len)`
            // capped at `max_bytes`, while `max_entries` is enforced post-insert when entries are tiny.
            Some(
                Cache::builder()
                    .max_capacity(opts.max_bytes as u64)
                    .weigher(|_k: &String, v: &L1Entry| -> u32 {
                        v.byte_len.max(1).try_into().unwrap_or(u32::MAX)
                    })
                    .expire_after(DynamicL1Expiry)
                    .build(),
            )
        } else {
            Some(
                Cache::builder()
                    .max_capacity(opts.max_entries as u64)
                    .expire_after(DynamicL1Expiry)
                    .build(),
            )
        };

        Self {
            opts,
            instance_id: Uuid::new_v4().to_string(),
            entries_cache,
            paused: AtomicBool::new(paused_initially),
            generation: AtomicU64::new(0),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
            negative_hits: AtomicU64::new(0),
            coalesced_reads: AtomicU64::new(0),
            inflight: Mutex::new(HashMap::new()),
        }
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    pub fn get(&self, key: &str, now_ms: u64) -> L1Lookup {
        let gen = self.generation.load(Ordering::Acquire);
        if self.paused.load(Ordering::Acquire) {
            return L1Lookup::Miss { generation: gen };
        }
        let Some(ref cache) = self.entries_cache else {
            return L1Lookup::Miss { generation: gen };
        };
        let Some(entry) = cache.get(key) else {
            self.misses.fetch_add(1, Ordering::Relaxed);
            return L1Lookup::Miss { generation: gen };
        };
        if entry.expires_at_ms.is_some_and(|exp| exp <= now_ms) {
            cache.invalidate(key);
            self.misses.fetch_add(1, Ordering::Relaxed);
            return L1Lookup::Miss { generation: gen };
        }
        if entry.raw_json.is_some() {
            self.hits.fetch_add(1, Ordering::Relaxed);
        } else {
            self.negative_hits.fetch_add(1, Ordering::Relaxed);
        }
        L1Lookup::Hit(entry.raw_json)
    }

    pub fn begin_singleflight(&self, key: &str) -> SingleflightAcquire {
        let mut guard = self.inflight.lock();
        if let Some(rx) = guard.get(key).map(broadcast::Sender::subscribe) {
            self.coalesced_reads.fetch_add(1, Ordering::Relaxed);
            return SingleflightAcquire::Follower(rx);
        }
        let (tx, _) = broadcast::channel(1);
        guard.insert(key.to_owned(), tx.clone());
        SingleflightAcquire::Leader {
            generation: self.generation.load(Ordering::Acquire),
            tx,
        }
    }

    pub fn finish_singleflight(&self, key: &str) {
        self.inflight.lock().remove(key);
    }

    pub fn put(
        &self,
        key: &str,
        raw_json: Bytes,
        l2_expires_at_ms: Option<u64>,
        now_ms: u64,
        expected_generation: Option<u64>,
    ) {
        if self.paused.load(Ordering::Acquire) {
            return;
        }
        let Some(ref cache) = self.entries_cache else {
            return;
        };
        if expected_generation.is_some_and(|gen| gen != self.generation.load(Ordering::Acquire)) {
            return;
        }
        let local_exp = if self.opts.ttl_ms > 0 {
            Some(now_ms.saturating_add(self.opts.ttl_ms))
        } else {
            None
        };
        let effective_exp = match (local_exp, l2_expires_at_ms) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        if effective_exp.is_some_and(|exp| exp <= now_ms) {
            cache.invalidate(key);
            return;
        }
        let byte_len = raw_json.len();
        if (self.opts.max_entry_bytes > 0 && byte_len > self.opts.max_entry_bytes)
            || (self.opts.max_bytes > 0 && byte_len > self.opts.max_bytes)
        {
            cache.invalidate(key);
            return;
        }
        let ttl_duration =
            effective_exp.map(|exp| Duration::from_millis(exp.saturating_sub(now_ms)));
        cache.insert(
            key.to_owned(),
            L1Entry {
                raw_json: Some(raw_json),
                expires_at_ms: effective_exp,
                ttl_duration,
                byte_len,
            },
        );
        cache.run_pending_tasks();
        self.trim_excess_entries(cache, key);
    }

    pub fn put_negative(&self, key: &str, now_ms: u64, expected_generation: u64) {
        if self.opts.negative_ttl_ms == 0 {
            self.invalidate(key);
            return;
        }
        if self.paused.load(Ordering::Acquire)
            || self.generation.load(Ordering::Acquire) != expected_generation
        {
            return;
        }
        let Some(ref cache) = self.entries_cache else {
            return;
        };
        let exp = now_ms.saturating_add(self.opts.negative_ttl_ms);
        cache.insert(
            key.to_owned(),
            L1Entry {
                raw_json: None,
                expires_at_ms: Some(exp),
                ttl_duration: Some(Duration::from_millis(self.opts.negative_ttl_ms)),
                byte_len: 0,
            },
        );
        cache.run_pending_tasks();
        self.trim_excess_entries(cache, key);
    }

    fn trim_excess_entries(&self, cache: &Cache<String, L1Entry>, newest_key: &str) {
        if self.opts.max_entries == 0 {
            return;
        }
        while (cache.entry_count() as usize) > self.opts.max_entries {
            let victim = cache
                .iter()
                .find_map(|(k, _)| (k.as_str() != newest_key).then(|| (*k).clone()));
            let Some(victim_key) = victim else {
                break;
            };
            cache.invalidate(&victim_key);
            cache.run_pending_tasks();
        }
    }

    pub fn invalidate(&self, key: &str) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        if let Some(ref cache) = self.entries_cache {
            cache.invalidate(key);
            cache.run_pending_tasks();
        }
    }

    pub fn invalidate_all(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        if let Some(ref cache) = self.entries_cache {
            cache.invalidate_all();
            cache.run_pending_tasks();
        }
    }

    pub fn pause(&self) {
        self.paused.store(true, Ordering::Release);
        self.invalidate_all();
    }

    pub fn resume(&self) {
        self.invalidate_all();
        self.paused.store(false, Ordering::Release);
    }

    pub fn handle_notification(&self, payload: &str) -> bool {
        let Ok(val) = serde_json::from_str::<Value>(payload) else {
            return false;
        };
        if val.get("namespace").and_then(Value::as_str) != Some(PGREDIS_NAMESPACE) {
            return false;
        }
        if val.get("senderId").and_then(Value::as_str) == Some(self.instance_id.as_str()) {
            return false;
        }
        match val.get("op").and_then(Value::as_str) {
            Some("set" | "delete") => {
                if let Some(key) = val.get("key").and_then(Value::as_str) {
                    self.invalidate(key);
                    return true;
                }
                false
            }
            Some("clearPrefix") => {
                let Some(prefix) = val.get("prefix").and_then(Value::as_str) else {
                    return false;
                };
                self.generation.fetch_add(1, Ordering::AcqRel);
                if let Some(ref cache) = self.entries_cache {
                    let matching: Vec<String> = cache
                        .iter()
                        .filter_map(|(k, _)| k.starts_with(prefix).then(|| (*k).clone()))
                        .collect();
                    for k in matching {
                        cache.invalidate(&k);
                    }
                    cache.run_pending_tasks();
                }
                true
            }
            Some("clearNamespace") => {
                self.invalidate_all();
                true
            }
            _ => false,
        }
    }

    pub fn stats(&self, now_ms: u64) -> L1StatsSnapshot {
        let mut live_count = 0usize;
        let mut total_bytes = 0usize;
        if let Some(ref cache) = self.entries_cache {
            cache.run_pending_tasks();
            let mut expired = Vec::new();
            for (k, v) in cache.iter() {
                if v.expires_at_ms.is_some_and(|exp| exp <= now_ms) {
                    expired.push((*k).clone());
                } else {
                    live_count += 1;
                    total_bytes += v.byte_len;
                }
            }
            if !expired.is_empty() {
                for k in expired {
                    cache.invalidate(&k);
                }
                cache.run_pending_tasks();
            }
        }
        L1StatsSnapshot {
            size: live_count,
            hits: self.hits.load(Ordering::Relaxed),
            misses: self.misses.load(Ordering::Relaxed),
            negative_hits: self.negative_hits.load(Ordering::Relaxed),
            inflight_reads: self.inflight.lock().len(),
            coalesced_reads: self.coalesced_reads.load(Ordering::Relaxed),
            bytes: total_bytes,
            paused: self.paused.load(Ordering::Acquire),
        }
    }
}
