# supacloud-worker-supervisor (`crates/worker-supervisor`)

Pure-Rust Edge Worker lifecycle supervisor, fair-share concurrency controller, Async Background Function executor (`project_tasks` + DLQ), Cron/One-Shot scheduler, and `v1=` HMAC-SHA256 Webhook Outbox dispatcher (`127.0.0.1:9114`).

## Responsibilities & Invariants

- Manages worker state transitions (`Loading -> Initializing -> Ready -> Draining -> Destroying -> Closed | Quarantined`), `compat_epoch` sliding-window admission, fair-share `429` backpressure, and `SIGKILL` quarantine on runaway timeouts or memory breaches (`pool.rs`, `hotpath_admission.rs`).
- Decrypts AES-256-GCM task payloads just-in-time for background execution (`async_scheduler/`), evaluates `@Schedule` cron/one-shot jobs (`cron.rs`), and dispatches SSRF-guarded signed outbound webhooks (`outbox_relay.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-worker-supervisor`
- **Targets**: Library (`supacloud_worker_supervisor`) + Binary (`supacloud-worker-supervisor`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-runtime-core`
- **Source Modules**: `src/async_scheduler`, `src/cron.rs`, `src/crypto.rs`, `src/egress_policy.rs`, `src/hotpath_admission.rs`, `src/lib.rs`, `src/log_pipeline.rs`, `src/main.rs`, `src/notification_batch.rs`, `src/outbox_relay.rs`, `src/platform_workers.rs`, `src/poller_wakeup.rs`, `src/pool.rs`, `src/server.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-worker-supervisor --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-worker-supervisor --locked
```

## Related Specifications

[Edge Runtime, Background Functions, Schedules & Realtime Guide](../../docs/edge-runtime-guide.md) · [Rust Autonomous Operations](../../docs/rust-ops-cutover.md) · [Rust Workspace Inventory](../README.md)
