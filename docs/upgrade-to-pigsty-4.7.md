# Upgrade to Pigsty 4.7

SupaCloud pins **Pigsty v4.7.0** for fresh installations and for the default native-infrastructure upgrade path, and moves the default native PostgreSQL major for fresh deployments to **PostgreSQL 19** (`PG_VERSION=19`). The pin is exact and does not follow a moving `latest` reference.

Upstream reference: [Pigsty v4.7.0 tag](https://github.com/pgsty/pigsty/tree/v4.7.0).

Upstream Pigsty v4.7.0 (tagged 2026-12-16) promotes **PostgreSQL 19.0** to its stable `pgsql` repositories alongside its PostgreSQL **18.7** default baseline, expands the extension catalog to **632** entries (+7 over `v4.6.0`), and ships `pg19-*` package aliases (`pg19-main`, `pg19-time`, `pg19-gis`, `pg19-rag`, `pg19-fts`, `pg19-olap`, `pg19-feat`, `pg19-lang`, `pg19-type`, `pg19-util`, `pg19-func`, `pg19-admin`, `pg19-stat`, `pg19-sec`, `pg19-fdw`, `pg19-sim`, `pg19-etl`) on EL9/10, Debian 12/13, and Ubuntu 22.04/24.04/26.04 (`x86_64` and `aarch64`).

## Scope of this upgrade

- Changes every SupaCloud installer default from `v4.6.0` to `v4.7.0`.
- Changes the fresh-installation native PostgreSQL default (`PG_VERSION`) from `18` to `19` and passes `-v "${PG_VERSION}"` to Pigsty `./configure -c supabase`, injecting `pg_version: 19`, `C.UTF-8` locale defaults, and `pg19-*` extension bundles.
- **Preserves existing PostgreSQL major versions during in-place host upgrades:** `scripts/upgrade_pigsty.sh` detects an existing cluster's active major (`/pg/data/PG_VERSION`, live `psql`, or backed-up `pigsty.yml`) when `PG_VERSION` is not overridden, and refuses to apply a mismatched `PG_VERSION` against an existing `PGDATA` directory. Pigsty `./configure -v 19` configures new deployments only and does **not** migrate an existing PostgreSQL 18 data directory; cross-major cluster upgrades remain separate backup/restore or `pg_upgrade` operations per [PostgreSQL Major Upgrade](./postgres-major-upgrade.md).
- Fixes `scripts/upgrade_pigsty.sh` playbook dispatch to prefer `deploy.yml` (Pigsty 4.x) before legacy `install.yml`.
- Keeps SupaCloud-owned Pingap, VictoriaLogs, tenant runtimes, and storage behavior unchanged.
- Continues to run the historical `upgrade_pigsty_4_4_compat.sh` migration idempotently. Its file name and migration identifiers intentionally remain unchanged because they describe the release that introduced those database changes.
- Does not enable the legacy Pigsty Supabase Compose application stack unless an operator explicitly opts into that historical path.

## OS and PostgreSQL 19 boundary

- **Supported for native PostgreSQL 19 (`PG_VERSION=19`):** Ubuntu 22.04 / 24.04 / 26.04, Debian 12 / 13, and EL9 / EL10 (`x86_64` and `aarch64`). Primary SupaCloud baseline acceptance remains Ubuntu 24.04 LTS on `amd64`.
- **EL8 limit:** Upstream Pigsty `v4.7.0` supports PostgreSQL 15–18 on EL8 and does not publish native PostgreSQL 19 packages for EL8 (`./configure -c supabase -v 19` exits with status `2`). `install.sh` fails closed on EL8 unless `PG_VERSION=18` is explicitly configured.
- **PostgreSQL 14 retired:** Upstream Pigsty `v4.7.0` retires native PostgreSQL 14 packages across EL and Debian/Ubuntu (`15–19` supported; `15–18` on EL8).

## Upstream changes to review

Comparing `conf/supabase.yml` and core roles between `v4.6.0` and `v4.7.0` (template baseline `self-hosted/v0.8.6`, `2026-12-12`), the following changes affect a SupaCloud host:

| Upstream change | Why it matters |
| --- | --- |
| Stable `pg19-*` repositories and 632-extension catalog (`postgresql-19-vault` **0.3.2**, `pgsodium` **3.1.11**, `pgmq` **1.13.2**, `pg_net` **0.20.5**, `pg_tle` **1.5.3**, `pg_jsonschema` **0.3.4**, `wrappers` **0.6.4**, `supautils` **4.0.1**, `pg_plan_filter` **1.0.0**, `pg_durable` **0.2.9**, `documentdb` **1.2**, PostGIS **3.7.0**, pgvector **1.0.0** / PGDG, pgaudit **19.0**; PIG **1.13.0**, Grafana **13.4.0**, VictoriaMetrics **1.158.0**, VictoriaLogs **1.55.0**, Vector **0.63.0**, etcd **3.7.4**) | Fresh native installs now provision PostgreSQL 19 with `pg19-*` packages. Existing tenant databases on upgraded hosts keep their installed extension versions until an explicit `ALTER EXTENSION ... UPDATE`. Read back `extversion` for `postgis`, `vector`, `pgmq`, `pg_net`, `supautils`, `supabase_vault`, and `wrappers` after the playbook run. |
| `pg_libs` replaces `pgsodium` with `supabase_vault`, adds `pg_secret_key` / `/pg/bin/pg-getkey` (`/pg/conf/pg.key` `0600`), drops `pgsodium` from `postgres` database extensions, and revokes default Pigsty role privileges on schema `vault` in `files/supabase.sql` | Aligns with upstream Supabase Vault (`0.3.2+`) fixed-schema (`vault`) root-key preloading without requiring `pgsodium` in `shared_preload_libraries`. Existing hosts that explicitly use `pgsodium` in tenant databases should verify `pgsodium` objects before removing any custom preload entry. |
| `timescaledb` remains in stock `conf/supabase.yml` (`pg_libs` and `pg_databases[0].extensions`) | SupaCloud does not use `timescaledb`. `patch_pigsty_tenant_hba.sh` and `packages/management-api/src/infra/pigsty.ts` now strip `timescaledb` from **both** `pg_libs` and `pg_databases` so `CREATE EXTENSION timescaledb` cannot fail without `shared_preload_libraries`. |
| `supabase_etl_admin` keeps `bypassrls: true` and Docker-network `pg_hba` rules keep `172.16.0.0/12` for `postgres` and `_supabase` | As in `v4.6.0`, the native installer and upgrade reset `supabase_etl_admin` to `bypassrls: false` and narrow both stock Docker HBA rules to `172.17.0.0/16` before Pigsty renders `pg_hba.conf`. Tenant HBA pairing (`ensure_pigsty_tenant_hba_rule`) continues to enforce `samerole` + reject rules on loopback. |
| Certbot replaced by `lego` (`acme_sign: false`), `infra_portal.supa` binds `127.0.0.1:8000`, and `node_admin_ssh_exchange` defaults to `false` | SupaCloud disables Pigsty Nginx (`nginx_enabled: false`) and manages public HTTP(S) and ACME through SupaCloud Pingap/Lego. `node_admin_ssh_exchange: false` avoids mutating admin SSH trust on single-node `--connection=local` installs; multi-node Pigsty operators who rely on mutual admin SSH key distribution must opt in explicitly (`node_admin_ssh_exchange: true`). |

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

The upgrade script writes a timestamped `pigsty.yml.supabackup.*` file before re-running Pigsty configuration.

## Recommended upgrade

From a current SupaCloud checkout:

```bash
cd /path/to/supacloud
bash scripts/upgrade_pigsty.sh
```

The default is now `v4.7.0`. To make the target explicit in automation on an existing PostgreSQL 18 host (in-place infrastructure upgrade without changing the live `PGDATA` major):

```bash
PIGSTY_VERSION=v4.7.0 PG_VERSION=18 bash scripts/upgrade_pigsty.sh
```

The script downloads the exact Pigsty tag, preserves the active PostgreSQL major of the existing cluster, regenerates the `supabase` template with `-v`, restores SupaCloud-specific settings (including `timescaledb` removal, `172.17.0.0/16` HBA narrowing, `supabase_etl_admin` `NOBYPASSRLS`, and any previously configured tenant `samerole` HBA pairing), runs `deploy.yml`, and then executes the idempotent Supabase compatibility checks.

To move an existing PostgreSQL 18 cluster's data directory to PostgreSQL 19 after upgrading Pigsty to `v4.7.0`, follow the separate backup/dump-restore or `pg_upgrade` workflow and evidence contract in [PostgreSQL Major Upgrade](./postgres-major-upgrade.md). Never point `./configure -v 19` at an unmigrated PostgreSQL 18 `/pg/data` directory.

A persisted `/etc/supabase/install.env` from an older installation may still contain `PIGSTY_VERSION=v4.6.0` and `PG_VERSION=18`. That file remains operator-owned and is not silently rewritten during an infrastructure upgrade. Update the persisted values only after validating the host (and only update `PG_VERSION=19` after completing a major PostgreSQL cluster migration).

## Verification

```bash
# Repository defaults
rg -n 'PIGSTY_VERSION.*v4\.7\.0|PG_VERSION.*19' config.env install.sh scripts packages/management-api/src

# Shell syntax
bash -n install.sh scripts/upgrade_pigsty.sh scripts/upgrade_pigsty_4_4_compat.sh scripts/lib/install_config.sh

# Compatibility state
sudo bash scripts/upgrade_pigsty_4_4_compat.sh --check

# Fail-closed host upgrade gate (defaults to Pigsty v4.7.0 + PostgreSQL 19)
sudo bash scripts/verify-pigsty-upgrade-acceptance.sh

# For an existing PostgreSQL 18 host upgraded in place to Pigsty v4.7.0 before PG 18->19 data migration:
sudo EXPECTED_PG_MAJOR=18 bash scripts/verify-pigsty-upgrade-acceptance.sh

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
using an approved snapshot. Repository configuration updates and local tests are
not production deployment acceptance (`合码≠上线`); Gates 2–4 require dated
evidence on a real host.

## Rollback

If Pigsty application fails before the upgrade completes, restore the timestamped `pigsty.yml.supabackup.*` file and the host backup before reapplying the previous infrastructure version. To intentionally return a PostgreSQL 18 host's Pigsty source baseline to `v4.6.0`:

```bash
PIGSTY_VERSION=v4.6.0 PG_VERSION=18 bash scripts/upgrade_pigsty.sh
```

Note that `Pigsty v4.6.0` does not provide `pg19-*` package aliases, so a host initialized on PostgreSQL 19 cannot roll back to Pigsty `v4.6.0` without restoring a PostgreSQL 18 cluster backup. Do not drop the historical compatibility tables, opaque-key columns, or Analytics destination during a source rollback. Extension version changes are forward-only for each tenant database: rolling back the Pigsty package set does not downgrade an extension that was already updated.
