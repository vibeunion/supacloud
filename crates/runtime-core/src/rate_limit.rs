use dashmap::DashMap;
use governor::clock::DefaultClock;
use governor::state::{InMemoryState, NotKeyed};
use governor::{Quota, RateLimiter};
use std::num::NonZeroU32;
use std::sync::Arc;

type DirectGcraLimiter = RateLimiter<NotKeyed, InMemoryState, DefaultClock>;

/// Sharded lock-free GCRA rate limiter powered by `governor` + `dashmap`.
/// Supports dynamic per-tenant RPS or RPM quotas loaded from signed snapshots
/// without rebuilding unaffected tenant buckets when one tenant's quota changes.
#[derive(Default)]
pub struct TenantGcraRateLimiter {
    rps_buckets: DashMap<String, (u32, Arc<DirectGcraLimiter>)>,
    rpm_buckets: DashMap<String, (u32, Arc<DirectGcraLimiter>)>,
}

impl TenantGcraRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Checks whether `tenant_id` is allowed under its `quota_rps` (0 means unlimited).
    pub fn check_rps(&self, tenant_id: &str, quota_rps: u32) -> bool {
        let Some(nz) = NonZeroU32::new(quota_rps) else {
            return true;
        };
        if let Some(existing) = self.rps_buckets.get(tenant_id) {
            if existing.0 == quota_rps {
                return existing.1.check().is_ok();
            }
        }
        let burst = NonZeroU32::new(quota_rps.clamp(1, 2_000)).unwrap_or(nz);
        let limiter = Arc::new(RateLimiter::direct(
            Quota::per_second(nz).allow_burst(burst),
        ));
        let allowed = limiter.check().is_ok();
        self.rps_buckets
            .insert(tenant_id.to_owned(), (quota_rps, limiter));
        allowed
    }

    /// Checks whether `tenant_id` is allowed under its `quota_rpm` (0 means unlimited).
    pub fn check_rpm(&self, tenant_id: &str, quota_rpm: u32) -> bool {
        let Some(nz) = NonZeroU32::new(quota_rpm) else {
            return true;
        };
        if let Some(existing) = self.rpm_buckets.get(tenant_id) {
            if existing.0 == quota_rpm {
                return existing.1.check().is_ok();
            }
        }
        let burst = NonZeroU32::new(quota_rpm.clamp(1, 500)).unwrap_or(nz);
        let limiter = Arc::new(RateLimiter::direct(
            Quota::per_minute(nz).allow_burst(burst),
        ));
        let allowed = limiter.check().is_ok();
        self.rpm_buckets
            .insert(tenant_id.to_owned(), (quota_rpm, limiter));
        allowed
    }
}
