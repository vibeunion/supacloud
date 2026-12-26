# PostgreSQL 19 & Pigsty v4.7 Upgrade Runbook

SupaCloud's primary self-hosted multi-project baseline pins **Pigsty `v4.7.0`** with **PostgreSQL 19 (`PG_VERSION=19`)**. Upgrading Pigsty infrastructure packages and upgrading a PostgreSQL major version (`18 -> 19`) are distinct operational transactions with separate rollback boundaries.

## 1. Current Infrastructure Pins

| Component | Baseline Pin | Scope |
| --- | --- | --- |
| Pigsty substrate | `v4.7.0` | Host database repository, Patroni/pgBackRest orchestration, and `pg_hba_rules` generation |
| PostgreSQL major version | `19` (`PG_VERSION=19`) | Fresh installations default to PostgreSQL 19 with `pgvector`, `pgmq`, `wal2json`, and logical replication |
| Existing PostgreSQL 18 hosts | Explicit major-upgrade path | Upgrade Pigsty to `v4.7.0` in place with `PG_VERSION=18` first, then run the major-version `18 -> 19` upgrade workflow |

## 2. Two-Phase Rule for Hosts Still on PostgreSQL 18

`scripts/upgrade_pigsty.sh` enforces a strict fail-closed guard: never change `PG_VERSION` during an in-place Pigsty repository upgrade.

1. **Phase A — In-place Pigsty `v4.7.0` alignment**: Keep `PG_VERSION=<live_major>` matching the running cluster, verify `pgBackRest` backup freshness, update Pigsty packages, and re-apply tenant HBA `samerole` pairing:

   ```bash
   sudo PG_VERSION=18 bash scripts/upgrade_pigsty.sh --apply
   PIGSTY_PATH="${PIGSTY_PATH:-$HOME/pigsty}" bash -c 'source ./install.sh && ensure_pigsty_tenant_hba_rule'
   ```

2. **Phase B — PostgreSQL `18 -> 19` major upgrade**: Schedule a dedicated maintenance window after Phase A is healthy and backed up.

## 3. PostgreSQL Major Upgrade Preflight & Execution (`18 -> 19`)

The major-version orchestrator (`supacloud-platformd pg-major-upgrade`) and executor providers fail closed on preflight before mutating data directories:

| Provider | Script | Drill | Status |
| --- | --- | --- | --- |
| Docker self-host | `scripts/lib/postgres_major_upgrade_docker_provider.sh` | `scripts/postgres-major-upgrade-drill.sh` | Implemented; `locally_verified` mechanics, real-host production acceptance pending |
| Native host (`pg_upgrade`) | `scripts/lib/postgres_major_upgrade_native_provider.sh` | `scripts/postgres-major-upgrade-native-drill.sh` | Implemented; `locally_verified` Ubuntu 24.04 `18 -> 19` cutover & rollback mechanics; named Pigsty `v4.7.0` host Gate 3/4 acceptance pending |
| In-repo planning provider | `scripts/lib/postgres_major_upgrade_provider.sh` | `scripts/lib/postgres_major_upgrade_provider.test.sh` | Plan/preflight only (`execute_supported=false`) |

### Preflight Checks

- Validates `supacloud.postgres-major-upgrade-evidence.v1` ownership, mode, freshness, and UUID/SHA-256 receipts (`scripts/lib/postgres_major_upgrade_evidence.sh`).
- Confirms target PostgreSQL 19 binaries and all active extensions (`pgvector`, `pgmq`, `pg_stat_statements`, `wal2json`, `uuid-ossp`, `pgcrypto`) are installed for `19`.
- Scans `pg_replication_slots` (active logical slots), prepared transactions (`pg_prepared_xacts`), incompatible `reg*` / data-type columns across control-plane and `supa_<ref>` databases, and free disk watermark headroom.
- Verifies a fresh `pgBackRest` full backup (or Docker self-host snapshot under `docker/self-host/docker-compose.major-upgrade.yml`) exists prior to quiescing traffic.

### Execution & Post-Upgrade Verification

```bash
# Run native Ubuntu 18 -> 19 cutover, isolation, and rollback drill (locally_verified)
bash scripts/postgres-major-upgrade-native-drill.sh

# Run containerized Compose 18 -> 19 drill and emit structured evidence JSON
bash scripts/postgres-major-upgrade-drill.sh
```

On production hosts during a planned maintenance window:

1. Quiesce control-plane mutations (`SUPACLOUD_CUTOVER_QUIESCED=1`) and stop tenant writers (`Postrust`, `GoTrue`, `data-gateway`, `worker-supervisor`).
2. Execute `pg_upgrade --check`, then run the major upgrade (`--link` or copy mode per recovery plan) and run `vacuumdb --all --analyze-in-stages`.
3. Recreate logical replication slots required by `supacloud-realtime-gateway`, re-apply `ensure_pigsty_tenant_hba_rule`, restart data-plane services, and record the dated upgrade evidence receipt.

> Note: Ephemeral Ubuntu 24.04 native drills emit `evidence_state: "locally_verified"` with `production_acceptance: false`. Named Pigsty `v4.7.0` production host Gate 3/4 sign-off remains **pending** until executed against an approved host snapshot.

## 4. Rollback Boundary

Once PostgreSQL 19 opens the upgraded cluster and accepts writes, downgrading back to PostgreSQL 18 requires restoring from the pre-upgrade `pgBackRest` physical backup or logical snapshot; binary-only rollback cannot reverse on-disk PG 19 catalog pages.
