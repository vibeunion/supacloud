//! Bounded concurrent in-memory result cache for processed image responses backed by `moka`.

use bytes::Bytes;
use moka::sync::Cache;
use std::time::Duration;

#[derive(Clone)]
pub struct CachedResult {
    pub bytes: Bytes,
    pub content_type: String,
    pub vary_accept: bool,
    pub tags: Vec<String>,
}

pub struct ResultCache {
    cache: Option<Cache<String, CachedResult>>,
    max_bytes: usize,
    max_entry_bytes: usize,
}

impl ResultCache {
    pub fn new(max_bytes: usize, max_entry_bytes: usize, ttl_secs: u64) -> Self {
        let bounded_entry = max_entry_bytes.min(max_bytes);
        let cache = if max_bytes > 0 {
            Some(
                Cache::builder()
                    .eviction_policy(moka::policy::EvictionPolicy::lru())
                    .max_capacity(max_bytes as u64)
                    .weigher(|_k: &String, v: &CachedResult| -> u32 {
                        v.bytes.len().try_into().unwrap_or(u32::MAX)
                    })
                    .time_to_live(Duration::from_secs(ttl_secs.max(1)))
                    .build(),
            )
        } else {
            None
        };
        Self {
            cache,
            max_bytes,
            max_entry_bytes: bounded_entry,
        }
    }

    pub fn enabled(&self) -> bool {
        self.max_bytes > 0 && self.cache.is_some()
    }

    pub fn get(&self, key: &str) -> Option<CachedResult> {
        self.cache.as_ref()?.get(key)
    }

    pub fn insert(
        &self,
        key: String,
        bytes: Bytes,
        content_type: String,
        vary_accept: bool,
        tags: Vec<String>,
    ) {
        let Some(ref cache) = self.cache else {
            return;
        };
        if bytes.is_empty() || bytes.len() > self.max_entry_bytes || bytes.len() > self.max_bytes {
            return;
        }
        cache.insert(
            key,
            CachedResult {
                bytes,
                content_type,
                vary_accept,
                tags,
            },
        );
        cache.run_pending_tasks();
    }

    #[cfg(test)]
    pub fn clear(&self) {
        if let Some(ref cache) = self.cache {
            cache.invalidate_all();
            cache.run_pending_tasks();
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
