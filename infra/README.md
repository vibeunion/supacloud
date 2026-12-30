# Host OS & PostgreSQL Baseline Tuning (`infra/`)

Low-level Linux kernel and PostgreSQL tuning helpers invoked by `install.sh` and `crates/installer` on dedicated self-hosted Linux nodes:

- **`infra/postgres/pg_tune.sh`**: Computes deterministic `shared_buffers`, `effective_cache_size`, `maintenance_work_mem`, `wal_buffers`, and connection ceiling defaults scaled to detected host RAM and vCPU count for Pigsty / PostgreSQL 19 hosts.
- **`infra/os/ksm_enable.sh`**: Configures Linux Kernel Samepage Merging (`ksmd`) watermarks safely for multi-tenant hosts running multiple per-project Postrust, GoTrue, and Bun worker processes.

See [docs/self-hosted-stable-baseline.md](../docs/self-hosted-stable-baseline.md) and [docs/platform-operations.md](../docs/platform-operations.md).
