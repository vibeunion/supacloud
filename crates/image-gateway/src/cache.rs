//! Bounded in-memory result cache for processed image responses.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use bytes::Bytes;

#[derive(Clone)]
pub struct CachedResult {
    pub bytes: Bytes,
    pub content_type: String,
    pub vary_accept: bool,
    pub tags: Vec<String>,
}

struct Entry {
    result: CachedResult,
    inserted: Instant,
    last_access: u64,
}

struct Inner {
    entries: HashMap<String, Entry>,
    total_bytes: usize,
    tick: u64,
}

pub struct ResultCache {
    inner: Mutex<Inner>,
    max_bytes: usize,
    max_entry_bytes: usize,
    ttl: Duration,
}

impl ResultCache {
    pub fn new(max_bytes: usize, max_entry_bytes: usize, ttl_secs: u64) -> Self {
        Self {
            inner: Mutex::new(Inner {
                entries: HashMap::new(),
                total_bytes: 0,
                tick: 0,
            }),
            max_bytes,
            max_entry_bytes: max_entry_bytes.min(max_bytes),
            ttl: Duration::from_secs(ttl_secs.max(1)),
        }
    }

    pub fn enabled(&self) -> bool {
        self.max_bytes > 0
    }

    pub fn get(&self, key: &str) -> Option<CachedResult> {
        if !self.enabled() {
            return None;
        }
        let mut inner = self.inner.lock().ok()?;
        let now = Instant::now();
        let ttl = self.ttl;
        let tick = inner.tick.wrapping_add(1);
        if let Some(entry) = inner.entries.get(key) {
            if now.duration_since(entry.inserted) > ttl {
                if let Some(removed) = inner.entries.remove(key) {
                    inner.total_bytes =
                        inner.total_bytes.saturating_sub(removed.result.bytes.len());
                }
                return None;
            }
            let result = entry.result.clone();
            if let Some(entry) = inner.entries.get_mut(key) {
                entry.last_access = tick;
            }
            inner.tick = tick;
            return Some(result);
        }
        inner.tick = tick;
        None
    }

    pub fn insert(
        &self,
        key: String,
        bytes: Bytes,
        content_type: String,
        vary_accept: bool,
        tags: Vec<String>,
    ) {
        if !self.enabled()
            || bytes.is_empty()
            || bytes.len() > self.max_entry_bytes
            || bytes.len() > self.max_bytes
        {
            return;
        }
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        let now = Instant::now();
        let ttl = self.ttl;
        let entry_len = bytes.len();
        if let Some(old) = inner.entries.remove(&key) {
            inner.total_bytes = inner.total_bytes.saturating_sub(old.result.bytes.len());
        }
        let expired: Vec<String> = inner
            .entries
            .iter()
            .filter(|(_, entry)| now.duration_since(entry.inserted) > ttl)
            .map(|(key, _)| key.clone())
            .collect();
        for key in expired {
            if let Some(removed) = inner.entries.remove(&key) {
                inner.total_bytes = inner.total_bytes.saturating_sub(removed.result.bytes.len());
            }
        }
        while inner.total_bytes.saturating_add(entry_len) > self.max_bytes {
            let Some(oldest_key) = inner
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_access)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            if let Some(removed) = inner.entries.remove(&oldest_key) {
                inner.total_bytes = inner.total_bytes.saturating_sub(removed.result.bytes.len());
            }
        }
        inner.tick = inner.tick.wrapping_add(1);
        let tick = inner.tick;
        inner.total_bytes = inner.total_bytes.saturating_add(entry_len);
        inner.entries.insert(
            key,
            Entry {
                result: CachedResult {
                    bytes,
                    content_type,
                    vary_accept,
                    tags,
                },
                inserted: now,
                last_access: tick,
            },
        );
    }

    #[cfg(test)]
    pub fn clear(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.entries.clear();
            inner.total_bytes = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caches_and_evicts_by_byte_budget() {
        let cache = ResultCache::new(10, 8, 60);
        cache.insert(
            "a".into(),
            Bytes::from_static(b"12345"),
            "image/png".into(),
            false,
            vec![],
        );
        assert!(cache.get("a").is_some());
        cache.insert(
            "b".into(),
            Bytes::from_static(b"678901"),
            "image/png".into(),
            false,
            vec![],
        );
        assert!(cache.get("a").is_none());
        assert!(cache.get("b").is_some());
        cache.insert(
            "too-big".into(),
            Bytes::from_static(b"123456789"),
            "image/png".into(),
            false,
            vec![],
        );
        assert!(cache.get("too-big").is_none());
    }

    #[test]
    fn bypasses_cache_when_disabled() {
        let cache = ResultCache::new(0, 100, 60);
        cache.insert(
            "a".into(),
            Bytes::from_static(b"x"),
            "image/png".into(),
            false,
            vec![],
        );
        assert!(cache.get("a").is_none());
    }
}
