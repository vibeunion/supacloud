//! Pluggable host service lifecycle supervisor abstraction.
//!
//! Production paths use [`SystemdProcessSupervisor`], which bridges to the
//! existing `systemd_broker` / `systemctl` execution helpers. Tests and drills
//! can inject [`InMemoryProcessSupervisor`] to deterministically exercise unit
//! start/stop/restart, signal delivery, daemon reloads, and fault rollback
//! without touching a real host systemd instance.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

pub type SupervisorFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Host unit lifecycle operation kinds used for fault injection and auditing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SupervisorOperation {
    Start,
    Stop,
    Restart,
    Signal,
    IsActive,
    DaemonReload,
}

/// Contract for host-side service unit lifecycle management.
///
/// Implementations must be safe to share across async tasks and must not use
/// unsafe code. Methods preserve the previous unit state when an operation
/// fails, so callers can perform deterministic rollback.
pub trait ProcessSupervisor: Send + Sync {
    fn start_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>>;
    fn stop_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>>;
    fn restart_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>>;
    fn signal_unit<'a>(
        &'a self,
        unit: &'a str,
        signal: &'a str,
    ) -> SupervisorFuture<'a, Result<(), String>>;
    fn is_unit_active<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<bool, String>>;
    fn daemon_reload(&self) -> SupervisorFuture<'_, Result<(), String>>;
}

/// Default production supervisor backed by `systemctl` via `systemd_broker`.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemdProcessSupervisor;

impl SystemdProcessSupervisor {
    pub fn new() -> Self {
        Self
    }

    /// Runs an arbitrary systemctl action string through the broker helper.
    pub async fn run_action(&self, action: &str, unit: Option<&str>) -> Result<(), String> {
        let mut args = vec![action.to_owned()];
        if let Some(unit) = unit {
            args.push(unit.to_owned());
        }
        crate::systemd_broker::run_systemctl_args_or_throw(action, &args).await
    }
}

impl ProcessSupervisor for SystemdProcessSupervisor {
    fn start_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move { self.run_action("start", Some(unit)).await })
    }

    fn stop_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move { self.run_action("stop", Some(unit)).await })
    }

    fn restart_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move { self.run_action("restart", Some(unit)).await })
    }

    fn signal_unit<'a>(
        &'a self,
        unit: &'a str,
        signal: &'a str,
    ) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let args = vec![
                "kill".to_owned(),
                "--signal".to_owned(),
                signal.to_owned(),
                unit.to_owned(),
            ];
            crate::systemd_broker::run_systemctl_args_or_throw("kill", &args).await
        })
    }

    fn is_unit_active<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let output = crate::systemd_broker::run_systemctl_async(&[
                "is-active".to_owned(),
                unit.to_owned(),
            ])
            .await?;
            let state = output.stdout.trim();
            Ok(output.exit_code == 0 && state == "active")
        })
    }

    fn daemon_reload(&self) -> SupervisorFuture<'_, Result<(), String>> {
        Box::pin(async move { self.run_action("daemon-reload", None).await })
    }
}

/// Deterministic in-memory supervisor for drills and unit tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnitTransition {
    pub unit: String,
    pub operation: SupervisorOperation,
    pub from_active: bool,
    pub to_active: bool,
    pub signal: Option<String>,
    pub success: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InMemoryUnitState {
    pub active: bool,
    pub state: String,
}

#[derive(Debug, Default)]
struct InMemoryState {
    units: BTreeMap<String, InMemoryUnitState>,
    transitions: Vec<UnitTransition>,
    signals: BTreeMap<(String, String), usize>,
    daemon_reloads: usize,
    faults: BTreeMap<SupervisorOperation, VecDeque<String>>,
}

impl InMemoryState {
    fn pop_fault(&mut self, operation: SupervisorOperation) -> Option<String> {
        let queue = self.faults.get_mut(&operation)?;
        let fault = queue.pop_front();
        if queue.is_empty() {
            self.faults.remove(&operation);
        }
        fault
    }

    fn active_of(&self, unit: &str) -> bool {
        self.units.get(unit).is_some_and(|state| state.active)
    }

    fn record(
        &mut self,
        unit: &str,
        operation: SupervisorOperation,
        from_active: bool,
        to_active: bool,
        signal: Option<String>,
        success: bool,
    ) {
        self.transitions.push(UnitTransition {
            unit: unit.to_owned(),
            operation,
            from_active,
            to_active,
            signal,
            success,
        });
    }
}

#[derive(Debug, Default)]
pub struct InMemoryProcessSupervisor {
    inner: Mutex<InMemoryState>,
}

impl InMemoryProcessSupervisor {
    pub fn new() -> Self {
        Self::default()
    }

    fn with_state<R>(&self, f: impl FnOnce(&mut InMemoryState) -> R) -> Result<R, String> {
        let mut state = self
            .inner
            .lock()
            .map_err(|_| "in-memory process supervisor lock poisoned".to_owned())?;
        Ok(f(&mut state))
    }

    /// Schedules a deterministic failure for the next invocation of `operation`.
    pub fn inject_fault(&self, operation: SupervisorOperation, message: impl Into<String>) {
        let _ = self.with_state(|state| {
            state
                .faults
                .entry(operation)
                .or_default()
                .push_back(message.into());
        });
    }

    pub fn unit_state(&self, unit: &str) -> Option<InMemoryUnitState> {
        self.with_state(|state| state.units.get(unit).cloned())
            .ok()
            .flatten()
    }

    pub fn transitions(&self) -> Vec<UnitTransition> {
        self.with_state(|state| state.transitions.clone())
            .unwrap_or_default()
    }

    pub fn signal_count(&self, unit: &str, signal: &str) -> usize {
        self.with_state(|state| {
            state
                .signals
                .get(&(unit.to_owned(), signal.to_owned()))
                .copied()
                .unwrap_or(0)
        })
        .unwrap_or(0)
    }

    pub fn daemon_reload_count(&self) -> usize {
        self.with_state(|state| state.daemon_reloads).unwrap_or(0)
    }

    fn apply_active(
        &self,
        unit: &str,
        operation: SupervisorOperation,
        next_active: bool,
        signal: Option<String>,
    ) -> Result<(), String> {
        self.with_state(|state| {
            let from_active = state.active_of(unit);
            if let Some(fault) = state.pop_fault(operation) {
                state.record(
                    unit,
                    operation,
                    from_active,
                    from_active,
                    signal.clone(),
                    false,
                );
                return Err(fault);
            }
            if let Some(signal_name) = &signal {
                let count = state
                    .signals
                    .entry((unit.to_owned(), signal_name.clone()))
                    .or_insert(0);
                *count += 1;
            }
            let next_state = InMemoryUnitState {
                active: next_active,
                state: if next_active {
                    "active".to_owned()
                } else {
                    "inactive".to_owned()
                },
            };
            state.units.insert(unit.to_owned(), next_state);
            state.record(unit, operation, from_active, next_active, signal, true);
            Ok(())
        })?
    }
}

impl ProcessSupervisor for InMemoryProcessSupervisor {
    fn start_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move { self.apply_active(unit, SupervisorOperation::Start, true, None) })
    }

    fn stop_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move { self.apply_active(unit, SupervisorOperation::Stop, false, None) })
    }

    fn restart_unit<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.with_state(|state| {
                let from_active = state.active_of(unit);
                if let Some(fault) = state.pop_fault(SupervisorOperation::Restart) {
                    state.record(
                        unit,
                        SupervisorOperation::Restart,
                        from_active,
                        from_active,
                        None,
                        false,
                    );
                    return Err(fault);
                }
                let next_state = InMemoryUnitState {
                    active: true,
                    state: "active".to_owned(),
                };
                state.units.insert(unit.to_owned(), next_state);
                state.record(
                    unit,
                    SupervisorOperation::Restart,
                    from_active,
                    true,
                    None,
                    true,
                );
                Ok(())
            })?
        })
    }

    fn signal_unit<'a>(
        &'a self,
        unit: &'a str,
        signal: &'a str,
    ) -> SupervisorFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.with_state(|state| {
                let from_active = state.active_of(unit);
                if let Some(fault) = state.pop_fault(SupervisorOperation::Signal) {
                    state.record(
                        unit,
                        SupervisorOperation::Signal,
                        from_active,
                        from_active,
                        Some(signal.to_owned()),
                        false,
                    );
                    return Err(fault);
                }
                let count = state
                    .signals
                    .entry((unit.to_owned(), signal.to_owned()))
                    .or_insert(0);
                *count += 1;
                state.record(
                    unit,
                    SupervisorOperation::Signal,
                    from_active,
                    from_active,
                    Some(signal.to_owned()),
                    true,
                );
                Ok(())
            })?
        })
    }

    fn is_unit_active<'a>(&'a self, unit: &'a str) -> SupervisorFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            self.with_state(|state| {
                let active = state.active_of(unit);
                if let Some(fault) = state.pop_fault(SupervisorOperation::IsActive) {
                    state.record(
                        unit,
                        SupervisorOperation::IsActive,
                        active,
                        active,
                        None,
                        false,
                    );
                    return Err(fault);
                }
                state.record(
                    unit,
                    SupervisorOperation::IsActive,
                    active,
                    active,
                    None,
                    true,
                );
                Ok(active)
            })?
        })
    }

    fn daemon_reload(&self) -> SupervisorFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.with_state(|state| {
                if let Some(fault) = state.pop_fault(SupervisorOperation::DaemonReload) {
                    return Err(fault);
                }
                state.daemon_reloads += 1;
                Ok(())
            })?
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn in_memory_supervisor_drills_lifecycle_signal_reload_and_rollback() {
        let supervisor = InMemoryProcessSupervisor::new();
        let unit = "supacloud-application-fa-production-api.service";

        assert!(!match supervisor.is_unit_active(unit).await {
            Ok(active) => active,
            Err(err) => panic!("is_unit_active failed unexpectedly: {err}"),
        });

        if let Err(err) = supervisor.start_unit(unit).await {
            panic!("start should succeed: {err}");
        }
        assert!(match supervisor.is_unit_active(unit).await {
            Ok(active) => active,
            Err(err) => panic!("is_unit_active failed unexpectedly: {err}"),
        });
        if let Err(err) = supervisor.restart_unit(unit).await {
            panic!("restart should succeed: {err}");
        }
        if let Err(err) = supervisor.signal_unit(unit, "SIGUSR1").await {
            panic!("signal should succeed: {err}");
        }
        if let Err(err) = supervisor.daemon_reload().await {
            panic!("daemon reload should succeed: {err}");
        }
        assert_eq!(supervisor.signal_count(unit, "SIGUSR1"), 1);
        assert_eq!(supervisor.daemon_reload_count(), 1);

        // Fault injection: stopping fails and leaves the unit active (rollback).
        supervisor.inject_fault(SupervisorOperation::Stop, "simulated stop failure");
        assert!(supervisor.stop_unit(unit).await.is_err());
        assert!(match supervisor.is_unit_active(unit).await {
            Ok(active) => active,
            Err(err) => panic!("is_unit_active failed unexpectedly: {err}"),
        });

        // Fault injection: signal delivery fails without incrementing counters.
        supervisor.inject_fault(SupervisorOperation::Signal, "simulated signal failure");
        assert!(supervisor.signal_unit(unit, "SIGHUP").await.is_err());
        assert_eq!(supervisor.signal_count(unit, "SIGHUP"), 0);

        // Fault injection: restart fails and preserves the previous running state.
        supervisor.inject_fault(SupervisorOperation::Restart, "simulated restart failure");
        assert!(supervisor.restart_unit(unit).await.is_err());
        assert!(match supervisor.is_unit_active(unit).await {
            Ok(active) => active,
            Err(err) => panic!("is_unit_active failed unexpectedly: {err}"),
        });

        if let Err(err) = supervisor.stop_unit(unit).await {
            panic!("stop should succeed: {err}");
        }
        assert!(!match supervisor.is_unit_active(unit).await {
            Ok(active) => active,
            Err(err) => panic!("is_unit_active failed unexpectedly: {err}"),
        });

        // A failed start from stopped state must not flip the unit active.
        supervisor.inject_fault(SupervisorOperation::Start, "simulated start failure");
        assert!(supervisor.start_unit(unit).await.is_err());
        assert!(!match supervisor.is_unit_active(unit).await {
            Ok(active) => active,
            Err(err) => panic!("is_unit_active failed unexpectedly: {err}"),
        });

        let transitions = supervisor.transitions();
        assert!(transitions.iter().any(|t| {
            t.operation == SupervisorOperation::Stop && !t.success && t.from_active && t.to_active
        }));
        assert!(transitions.iter().any(|t| {
            t.operation == SupervisorOperation::Signal
                && t.signal.as_deref() == Some("SIGUSR1")
                && t.success
        }));
        assert!(transitions.iter().any(|t| {
            t.operation == SupervisorOperation::Start && !t.success && !t.from_active
        }));
    }
}
