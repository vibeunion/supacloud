# Automatic Platform Backup, Retention, and Function Cleanup

[English](platform-auto-backup.md) | [简体中文](platform-auto-backup.zh-CN.md)

SupaCloud `opsd` runs a built-in maintenance loop for platform state. It does
not replace pgBackRest/Pigsty physical backup or add a second restore executor.
Instead it complements them with portable snapshots, rolling retention, and
bounded function-version cleanup.

## What runs automatically

Every `SUPACLOUD_AUTOBACKUP_INTERVAL_SECS` (default six hours), `opsd`:

1. Triggers a pgBackRest backup when a verified manager script and pgBackRest
   config are available. The first run or a full backup older than seven days
   selects `full`; a daily boundary selects `diff`; otherwise `incr`.
2. Creates one platform snapshot directory under
   `/var/lib/supacloud/backups/platform`:
   - `database/control-plane.pgdump` — custom-format control-plane `pg_dump`,
     validated with `pg_restore --list` when `pg_restore` is available;
   - `functions/` — function release/config manifests, activation-generation
     journals, and only the currently active immutable versions (hardlinked when
     possible; old versions and staged-only versions are not copied);
   - `config/` — `/etc/supabase`, runtime snapshot files, tenant config and
     optional `/opt/supacloud/config.env` with private permissions;
   - `manifest.json` — schema `supacloud.platform-backup.v1`, checksums, sizes,
     database endpoint identity (never the password), retention policy, warnings.
3. Removes expired snapshots and stale `.tmp-*` directories.
4. Scans function directories and removes obsolete immutable versions that are
   proven activated and strictly older than the active version, plus stale
   `.pending-*` staging directories older than 24 hours.

The service is idempotent: if the newest snapshot is younger than the configured
interval, a poll tick does not create another snapshot. Failed snapshots are built
in a private temporary directory and are never published. A low-free-space guard
(default 512 MiB) fails closed before creating a snapshot.

## Configuration

Installer-managed deployments write these values to `/etc/supabase/opsd.env`:

```text
SUPACLOUD_AUTOBACKUP_ENABLED=true
SUPACLOUD_AUTOBACKUP_DIR=/var/lib/supacloud/backups/platform
SUPACLOUD_AUTOBACKUP_INTERVAL_SECS=21600
SUPACLOUD_AUTOBACKUP_KEEP_RECENT=4
SUPACLOUD_AUTOBACKUP_HOURLY_HOURS=48
SUPACLOUD_AUTOBACKUP_DAILY_DAYS=14
SUPACLOUD_AUTOBACKUP_WEEKLY_WEEKS=8
SUPACLOUD_AUTOBACKUP_MONTHLY_MONTHS=6
SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION=20
SUPACLOUD_FUNCTION_CLEANUP_INTERVAL_SECS=21600
SUPACLOUD_PGBACKREST_CONFIG=/etc/supabase/pgbackrest.conf
SUPACLOUD_PGBACKREST_STANZA=db-main
SUPACLOUD_PGBACKREST_USER=postgres
SUPACLOUD_PGBACKREST_BIN=pgbackrest
SUPACLOUD_BACKUP_MANAGER=/opt/supacloud/scripts/lib/backup_manager.sh
```

`SUPACLOUD_AUTOBACKUP_ENABLED=false` disables snapshot/pgBackRest creation.
`SUPACLOUD_FUNCTION_CLEANUP_ENABLED=false` disables function cleanup. The
snapshot directory is created mode `0700`; copied config files and the database
dump are mode `0600`. Backups can contain secrets, so protect the directory like
any other database backup.

Custom paths for the database client can be set with `SUPACLOUD_PG_DUMP_BIN` and
`SUPACLOUD_PG_RESTORE_BIN`. `SUPACLOUD_AUTOBACKUP_CONFIG_PATHS` accepts a
comma-separated list of additional absolute file/directory paths to copy.

## Smart retention

Snapshots use the name `platform-YYYYMMDDTHHMMSSZ` and are selected by UTC age:

- always keep the newest `KEEP_RECENT` snapshots;
- within `HOURLY_HOURS`, keep the newest snapshot in each UTC hour bucket;
- within `DAILY_DAYS`, keep the newest snapshot in each UTC day bucket;
- within `WEEKLY_WEEKS`, keep the newest snapshot in each 7-day bucket;
- within `MONTHLY_MONTHS`, keep the newest snapshot in each UTC calendar month.

A snapshot can satisfy several buckets (for example a daily and weekly bucket),
so the effective snapshot count is smaller than the sum of the limits. Pruning is
deterministic and never deletes the newest snapshot.

pgBackRest retains four full backups and fourteen differential backups by default
(`repo1-retention-full=4`, `repo1-retention-diff=14`), with automatic expiry
performed by pgBackRest after each successful backup.

## Function version retention

The legacy TypeScript activation path pruned old versions, but that behavior was
not restored when function deployment moved to Rust and histories grew without
bound. Rust now appends `.activation-generations/<slug>/<activation_id>.json`
for every activation and prunes after successful single-function deployment or
project release publication.

Cleanup only removes a version when all of these hold:

- the version directory is a positive integer and strictly older than the
  active version from `.project-release.json` (or legacy `<slug>.config.json`);
- a `.activation-generations/<slug>` or `_project-release` journal record proves
  the version was activated, and the recorded artifact SHA-256 matches
  `.supacloud-version.json`;
- the version is outside the newest `SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION`
  versions (default 20, including the active version).

Staged/unproven versions and the active version are never deleted. Missing or
malformed provenance fails safe and keeps the directory. Pending staging
directories are removed only after the configured age (default 24 hours).

## Manual run and verification

Run once manually through the installed binary and environment file:

```bash
sudo bash -c 'set -a; . /etc/supabase/opsd.env; set +a; \
  /usr/local/bin/supacloud-opsd maintenance --backup'
```

The command prints a JSON report with backup, pgBackRest, and function-retention
results. Exit status is non-zero only when snapshot creation or an attempted
pgBackRest backup failed. Logs are in `journalctl -u supacloud-opsd`.

Restore guidance:

```bash
# Control-plane metadata (to a separate/restored database, not in place blindly)
pg_restore --clean --if-exists --no-owner --no-privileges \
  -d "$RESTORE_DATABASE_URL" \
  /var/lib/supacloud/backups/platform/platform-YYYYMMDDTHHMMSSZ/database/control-plane.pgdump

# Function/config files are plain files under the snapshot directory.
# Verify manifest.json checksums before copying them back.
```

Full cluster recovery still uses pgBackRest/PITR as documented in
[Pigsty Backup Operations](pigsty-backup-operations.md). This automatic snapshot
only contains control-plane logical metadata, active function artifacts, and
configuration files; it does not copy user object storage, large frontend
release trees, or off-host replicas. Copy the backup directory to an independent
location for disaster recovery.
