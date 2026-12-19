use std::future::Future;
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

/// Structured daemon background task lifecycle backed by `tokio-util`'s
/// `CancellationToken` and `TaskTracker` so every periodic sweeper, queue loop,
/// and `LISTEN/NOTIFY` listener drains cleanly on shutdown.
#[derive(Clone)]
pub struct DaemonLifecycle {
    cancel: CancellationToken,
    tracker: TaskTracker,
}

impl Default for DaemonLifecycle {
    fn default() -> Self {
        Self::new()
    }
}

impl DaemonLifecycle {
    pub fn new() -> Self {
        Self {
            cancel: CancellationToken::new(),
            tracker: TaskTracker::new(),
        }
    }

    pub fn token(&self) -> CancellationToken {
        self.cancel.clone()
    }

    pub fn child_token(&self) -> CancellationToken {
        self.cancel.child_token()
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    pub fn spawn<F>(&self, task: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.tracker.spawn(task)
    }

    pub fn cancel(&self) {
        self.cancel.cancel();
        self.tracker.close();
    }

    pub async fn shutdown_and_drain(&self, timeout: Duration) -> bool {
        self.cancel();
        tokio::time::timeout(timeout, self.tracker.wait())
            .await
            .is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    #[tokio::test]
    async fn lifecycle_cancels_and_drains_spawned_tasks() {
        let lifecycle = DaemonLifecycle::new();
        let exited = Arc::new(AtomicBool::new(false));
        let exited_clone = exited.clone();
        let token = lifecycle.child_token();

        lifecycle.spawn(async move {
            token.cancelled().await;
            exited_clone.store(true, Ordering::SeqCst);
        });

        assert!(!exited.load(Ordering::SeqCst));
        let drained = lifecycle.shutdown_and_drain(Duration::from_secs(2)).await;
        assert!(drained);
        assert!(exited.load(Ordering::SeqCst));
    }
}
