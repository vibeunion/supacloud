pub mod pool;
pub mod server;

#[cfg(test)]
mod tests {
    use crate::pool::{
        BoxFuture, SupervisorError, WorkerInstanceState, WorkerLifecycleDriver,
        WorkerPoolSupervisor,
    };
    use crate::server::WORKER_SUPERVISOR_ROUTES;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn manifest_routes_cover_every_registered_route() {
        let source = include_str!("server.rs");
        let mut registered = Vec::new();
        for chunk in source.split(".route(").skip(1) {
            let Some(rest) = chunk.trim_start().strip_prefix('"') else {
                continue;
            };
            if let Some(end) = rest.find('"') {
                let raw = &rest[..end];
                if raw.starts_with('/') {
                    let normalized = raw
                        .replace("{project_ref}", ":project_ref")
                        .replace("{slug}", ":slug")
                        .replace("{*rest}", "*rest");
                    registered.push(normalized);
                }
            }
        }
        assert!(!registered.is_empty());
        for path in registered {
            assert!(
                WORKER_SUPERVISOR_ROUTES
                    .iter()
                    .any(|r| r.ends_with(&format!(" {path}"))),
                "missing route {path} in WORKER_SUPERVISOR_ROUTES"
            );
        }
    }

    struct MockDriver {
        hang_destroy: AtomicBool,
        kills: AtomicUsize,
    }

    impl WorkerLifecycleDriver for MockDriver {
        fn invoke_destroy_hook(&self, _worker_id: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                if self.hang_destroy.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                Ok(())
            })
        }

        fn force_kill_os_process(&self, _worker_id: String, _os_pid: Option<u32>) {
            self.kills.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn noisy_neighbor_backpressure_compat_epoch_and_quarantine_replacement_work() {
        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let sup = WorkerPoolSupervisor::new(
            2,
            2, // max 2 concurrent per tenant
            128 * 1024 * 1024,
            Duration::from_millis(20),
            driver.clone(),
        );

        // Compat epoch > max_supported_epoch fails closed
        assert_eq!(
            sup.admit_execution("tenant-a", 3).err(),
            Some(SupervisorError::CompatEpochTooNew {
                requested: 3,
                max_supported: 2
            })
        );

        // Epoch 1 admitted with deprecation warning; Epoch 2 clean
        let (p1, warn1) = sup.admit_execution("tenant-a", 1).expect("admit 1");
        assert!(warn1.is_some());
        let (_p2, warn2) = sup.admit_execution("tenant-a", 2).expect("admit 2");
        assert!(warn2.is_none());

        // Third concurrent request from noisy-neighbor tenant-a is rejected (429),
        // while tenant-b can still admit!
        assert_eq!(
            sup.admit_execution("tenant-a", 2).err(),
            Some(SupervisorError::TenantConcurrencyExceeded {
                project_ref: "tenant-a".to_owned(),
                limit: 2
            })
        );

        let broken_worker = p1.worker_id.clone();
        drop(p1);
        let (_pb, _) = sup
            .admit_execution("tenant-b", 2)
            .expect("tenant-b isolated from tenant-a cap");

        // Hung destroy hook triggers Quarantine + OS kill + clean replacement slot!
        driver.hang_destroy.store(true, Ordering::SeqCst);
        let state = sup.retire_worker_and_replace(&broken_worker).await;
        assert_eq!(state, WorkerInstanceState::Quarantined);
        assert_eq!(driver.kills.load(Ordering::SeqCst), 1);

        let metrics = sup.metrics();
        assert_eq!(metrics.quarantined_workers, 1);
        assert_eq!(
            metrics.ready_workers, 2,
            "replacement worker restored full capacity"
        );
    }
}
