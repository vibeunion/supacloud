#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXPECTED_PIGSTY_VERSION="${EXPECTED_PIGSTY_VERSION:-v4.7.0}"
EXPECTED_PG_MAJOR="${EXPECTED_PG_MAJOR:-19}"
MAX_BACKUP_AGE_SECONDS="${SUPACLOUD_BACKUP_MAX_AGE_SECONDS:-86400}"

fail() {
  printf '[FAIL] %s\n' "$1" >&2
  exit 1
}

[[ "$EXPECTED_PIGSTY_VERSION" == "v4.7.0" ]] || fail "This gate only supports the pinned Pigsty v4.7.0 baseline"
[[ "$EXPECTED_PG_MAJOR" == "19" || "$EXPECTED_PG_MAJOR" == "18" ]] || fail "EXPECTED_PG_MAJOR must be 19 (default baseline) or 18 (in-place upgraded PG18 / EL8 host)"
command -v bun >/dev/null 2>&1 || fail "bun is required"
command -v sudo >/dev/null 2>&1 || fail "sudo is required for host checks"
command -v psql >/dev/null 2>&1 || fail "psql is required for PostgreSQL version read-back"

for script in \
  "$ROOT/install.sh" \
  "$ROOT/scripts/upgrade_pigsty.sh" \
  "$ROOT/scripts/upgrade_pigsty_4_4_compat.sh" \
  "$ROOT/scripts/lib/backup_manager.sh"; do
  bash -n "$script"
done

server_version_num="$(sudo -u postgres psql -Atqc 'show server_version_num')"
[[ "$server_version_num" =~ ^${EXPECTED_PG_MAJOR}[0-9]{4}$ ]] || fail "PostgreSQL ${EXPECTED_PG_MAJOR} is required; read back ${server_version_num:-unknown}"

# pgBackRest runs as the PostgreSQL system user. A single root-owned copy,
# journal or backup file inside PGDATA makes the full backup fail with
# [041] Permission denied, so refuse to certify the host first.
pgdata="$(sudo -u postgres psql -Atqc 'show data_directory')"
pgdata_real="$(readlink -f "$pgdata" 2>/dev/null || true)"
[[ -n "$pgdata_real" && -d "$pgdata_real" ]] || fail "Cannot resolve the PostgreSQL data directory (read back '${pgdata:-unknown}')"
foreign_paths="$(sudo find "$pgdata_real" ! -user postgres -printf '%u:%g %p\n' 2>/dev/null | head -20 || true)"
[[ -z "$foreign_paths" ]] || fail "PGDATA contains paths not owned by postgres; pgBackRest cannot read them and backups will fail:\n${foreign_paths}"

if [[ -f "$ROOT/scripts/upgrade_pigsty_4_4_compat.sh" ]]; then
  sudo bash "$ROOT/scripts/upgrade_pigsty_4_4_compat.sh" --check
fi

bash "$ROOT/scripts/lib/platformd_exec.sh" verify-pigsty-backup-acceptance --max-age-seconds "$MAX_BACKUP_AGE_SECONDS"

failed_units="$(systemctl --failed --no-legend --plain 2>/dev/null || true)"
[[ -z "$failed_units" ]] || fail "systemd has failed units:\n${failed_units}"

printf '{"schema":"supacloud.pigsty-upgrade-acceptance.v1","status":"confirmed","pigsty":"%s","postgres_major":%s}\n' "$EXPECTED_PIGSTY_VERSION" "$EXPECTED_PG_MAJOR"
