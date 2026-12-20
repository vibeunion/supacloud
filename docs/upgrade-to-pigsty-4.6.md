# Upgrade to Pigsty 4.6

> Historical upgrade guide. SupaCloud now defaults to Pigsty v4.7.0 (with PostgreSQL 19 for fresh native installations); see [Upgrade to Pigsty 4.7](./upgrade-to-pigsty-4.7.md) for the current version pin, upstream change review, and operational checklist. Keep this page for hosts that still run the 4.6 baseline.

SupaCloud pins **Pigsty v4.6.0** for fresh installations and for the default native-infrastructure upgrade path. The pin is exact and does not follow a moving `latest` reference.

Upstream reference: [Pigsty v4.6.0 tag](https://github.com/pgsty/pigsty/tree/v4.6.0).

Upstream Pigsty v4.6.0 (released 2026-11-13) identifies PostgreSQL **18.7** as its current PostgreSQL 18 baseline and publishes a catalog of **625** extensions (52 added, 2 removed). SupaCloud continues to use `PG_VERSION=18` and Pigsty's official `supabase` configuration template.

## Scope of this upgrade

- Changes every SupaCloud installer default from `v4.5.0` to `v4.6.0`.
- Keeps SupaCloud-owned Pingap, VictoriaLogs, tenant runtimes, and storage behavior unchanged.
- Continues to run the historical `upgrade_pigsty_4_4_compat.sh` migration idempotently. Its file name and migration identifiers intentionally remain unchanged because they describe the release that introduced those database changes.
- Does not change `PG_VERSION`. PostgreSQL 19 is **not** part of this upgrade; see [PostgreSQL 19 readiness](#postgresql-19-readiness).
- Does not enable the legacy Pigsty Supabase Compose application stack unless an operator explicitly opts into that historical path.

## Upstream changes to review

Comparing `conf/supabase.yml` at `v4.5.0` and `v4.6.0`, four changes affect a SupaCloud host:

| Upstream change | Why it matters |
| --- | --- |
| `pg_extensions` catalog and package set move to 625 entries, pgrx **0.19.3**, PostGIS **3.7.0**, pgvector **0.8.7**, TimescaleDB **2.31.0**, DocumentDB **1.0** | Existing tenant databases keep their installed extension versions until an explicit `ALTER EXTENSION ... UPDATE`. Read back `extversion` for `postgis`, `vector`, `pgmq`, `pg_net`, `supautils`, `pgsodium`, `vault`, and `wrappers` after the playbook run. |
| `supabase_etl_admin` gains `bypassrls: true` | The native installer and upgrade keep this role at `bypassrls: false` in the stock `supabase` inventory. Operators applying the legacy template separately must review the grant; Postrust/RPC paths must not use this role. |
| The `postgres` database gains `app.settings.jwt_exp: 3600` | Additive GUC used by the legacy Supabase stack. SupaCloud does not read it; keep the Management API's own JWT expiry settings authoritative. |
| Docker-network `pg_hba` rules widen from `172.17.0.0/16` to `172.16.0.0/12` for `postgres` and `_supabase` | The native installer and upgrade keep the two stock rules at `172.17.0.0/16` before Pigsty renders `pg_hba.conf`. Review custom and legacy rules separately. Tenant HBA pairing (`ensure_pigsty_tenant_hba_rule`) still scopes tenant logins independently. |

The template also refreshes its demo JWT material and adds `API_GW_HTTP_PORT: 8000` for the legacy app. Fresh SupaCloud installs replace the demo JWT values with generated credentials. The native infrastructure upgrade does not deploy the legacy Compose app or rotate its credentials. Do not apply the raw legacy app template with its demo keys.

## PostgreSQL 19 readiness

As of 2026-12-07, PostgreSQL 19.0 (`19.0-2.pgdg12+1`) is published in PGDG (including `postgresql-19-pgaudit` 19.0 GA, `pg_cron`, `http`, `pgvector`, `postgis-3`, `hypopg`, `pg_stat_kcache`, `pgtap`, `plpgsql_check`, and `wal2json`), and the Pigsty APT repository now publishes `postgresql-19-*` packages for `pgmq`, `pg_net`, `pg_jsonschema`, `pgsodium`, `supautils`, `supabase_vault`, `wrappers`, `index_advisor`, `pg_plan_filter`, `documentdb` (1.2), and `pg_durable` (0.2.9).

- `pg_graphql` is retired (Postrust owns `/graphql/v1`).
- `timescaledb` is unused by SupaCloud and is stripped from `pg_libs` by `patch_pigsty_tenant_hba.sh` and `packages/management-api/src/infra/pigsty.ts`.
- Docker/Podman self-host, dev, approval, and restore-drill images (`postgres:19-bookworm`) as well as SupaCloud Lite native (`19.0.0`) and PGlite (`0.6.1`) have moved to PostgreSQL 19.
- **Native Pigsty blocker:** Pigsty `v4.6.0` itself still lacks `pg19-*` package aliases in `roles/node_id/vars/*` (those aliases are staged on Pigsty `main` for upcoming `v4.7.0`). Keep `PG_VERSION=18` and `PIGSTY_VERSION=v4.6.0` for native Pigsty hosts until Pigsty `v4.7.0` tags.

## Before upgrading

1. Back up PostgreSQL and verify the backup is readable.
2. Back up `/etc/supabase` and the current `~/pigsty/pigsty.yml`.
3. Confirm there are no failed tenant migrations or unresolved PostgreSQL health alerts.
4. Keep enough disk space for the Pigsty source, package metadata, and a configuration backup.

The backup command and the backup acceptance contract are separate gates. Before
changing the host, run `backup_manager.sh verify` and then:

```bash
bash scripts/lib/platformd_exec.sh verify-pigsty-backup-acceptance --max-age-seconds 86400
```

An `incomplete` result blocks the upgrade. A JSON fixture passed with `--input`
only checks the contract and does not establish that the host repository or PITR
path works.

The upgrade script also writes a timestamped `pigsty.yml.supabackup.*` file before re-running Pigsty configuration.

## Recommended upgrade

From a current SupaCloud checkout:

```bash
cd /path/to/supacloud
bash scripts/upgrade_pigsty.sh
```

The default is now `v4.6.0`. To make the target explicit in automation:

```bash
PIGSTY_VERSION=v4.6.0 bash scripts/upgrade_pigsty.sh
```

The script downloads the exact Pigsty tag, regenerates the `supabase` template, restores SupaCloud-specific settings, applies Pigsty, and then runs the idempotent Supabase compatibility checks. On the default native path it also carries forward previously configured tenant pairing rules from the saved inventory. It does not add pairing without that evidence: verify the role memberships on older hosts before re-applying the tenant rules.

A persisted `/etc/supabase/install.env` from an older installation may still contain `PIGSTY_VERSION=v4.5.0` or older. That file remains operator-owned and is not silently rewritten during an infrastructure upgrade. Use the explicit command above for an existing host, and update the persisted value only after validating the host.

## Verification

```bash
# Repository defaults
rg -n 'PIGSTY_VERSION.*v4\.6\.0' config.env install.sh scripts packages/management-api/src/install.ts

# Shell syntax
bash -n install.sh scripts/upgrade_pigsty.sh scripts/upgrade_pigsty_4_4_compat.sh scripts/lib/install_config.sh

# Compatibility state
sudo bash scripts/upgrade_pigsty_4_4_compat.sh --check

# Fail-closed host upgrade gate (requires the target Pigsty host)
sudo bash scripts/verify-pigsty-upgrade-acceptance.sh

# Host health and catalog state
systemctl --failed
sudo -u postgres psql -Atqc 'select version();'
sudo -u postgres psql -Atqc "select extname, extversion from pg_extension order by 1;"
sudo -u postgres psql -Atqc "select distinct datname from pg_database where datname like 'supa\_%';"

# Backup repository transport and PGDATA ownership
sudo -u postgres pgbackrest info
pgdata="$(sudo -u postgres psql -Atqc 'show data_directory')"
sudo find "$(readlink -f "$pgdata")" ! -user postgres -printf '%u:%g %m %p\n'
```

The upgrade gate fails before certifying the host when PGDATA contains a path
that is not owned by `postgres`, because pgBackRest runs as that user and one
root-owned leftover aborts the full backup with `[041] Permission denied`. See
[Pigsty Backup Operations](./pigsty-backup-operations.md#repository-transport-and-pgdata-prerequisites)
for the repository transport checks that also belong to this step.

Also verify the Management API, project Postrust/GoTrue services, Pingap routes, Grafana, backups, and at least one project SDK request. Re-check `pg_hba.conf` for leftover `172.16.0.0/12` rules and for the re-applied tenant `samerole` + reject pairing.

For a production claim, also retain a signed isolated restore receipt from
[`scripts/test-project-restore-drill.ts`](../scripts/test-project-restore-drill.ts)
using an approved snapshot. The local Docker restore drill and the backup
readiness check are useful gates, but neither is production evidence until the
target host and approved snapshot have been exercised.

## Rollback

If Pigsty application fails before the upgrade completes, restore the timestamped `pigsty.yml.supabackup.*` file and the host backup before reapplying the previous infrastructure version. To intentionally return the source baseline to Pigsty 4.5:

```bash
PIGSTY_VERSION=v4.5.0 bash scripts/upgrade_pigsty.sh
```

Do not drop the historical compatibility tables, opaque-key columns, or Analytics destination during a source rollback. Older SupaCloud binaries ignore additive metadata, while deleting it can make a later retry unsafe. Extension version changes are forward-only for each tenant database: a rollback of the Pigsty package set does not downgrade an extension that was already updated.
