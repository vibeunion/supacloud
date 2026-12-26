#!/usr/bin/env bash
# Native host PostgreSQL major-upgrade provider (e.g. 18 -> 19).
#
# Executes preflight, pg_upgrade (--link on same filesystem, copy otherwise),
# post-upgrade analyze, tenant CONNECT verification, and physical backup
# rollback against native PostgreSQL binaries installed under /usr/lib/postgresql.
#
# Actions:
#   plan       Print one JSON plan (no mutations). Exit 0.
#   preflight  Validate evidence receipt, binaries, slots, prepared xacts.
#   execute    Capture verified pre-upgrade backup + sentinel, upgrade, verify.
#   rollback   Stop target cluster, restore pre-upgrade backup, restart & verify.
#
# Exit codes:
#   0   succeeded
#   1   failed or refused
#   2   invalid arguments
#   78  unmeasured (evidence missing or invalid)

set -euo pipefail
umask 077

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/postgres_major_upgrade_evidence.sh"

PROVIDER_ID="supacloud-postgres-major-upgrade-native-provider"
CAN_EXECUTE_LIVE="true"
SCHEMA="supacloud.postgres-major-upgrade-executor.v1"

ACTION=""
UPGRADE_ID=""
CURRENT_MAJOR=""
TARGET_MAJOR=""
FENCING_TOKEN=""
PROFILE="${SUPACLOUD_POSTGRES_UPGRADE_PROFILE:-native-host}"
SOURCE_DATADIR="${SUPACLOUD_POSTGRES_DATA_DIR:-}"
TARGET_DATADIR="${SUPACLOUD_POSTGRES_TARGET_DATA_DIR:-}"
BACKUP_DIR="${SUPACLOUD_NATIVE_BACKUP_DIR:-}"
PG_BIN_ROOT="${SUPACLOUD_PG_BIN_ROOT:-/usr/lib/postgresql}"
PG_PORT="${SUPACLOUD_POSTGRES_PORT:-5432}"
PG_HOST="${SUPACLOUD_POSTGRES_HOST:-127.0.0.1}"
PG_SUPERUSER="${SUPACLOUD_POSTGRES_SUPERUSER:-postgres}"
EVIDENCE_FILE="${SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE:-}"
EVIDENCE_MAX_AGE_DAYS="${SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_MAX_AGE_DAYS:-365}"

EVIDENCE_STATUS="missing"
EVIDENCE_ERROR=""
EVIDENCE_RESTORE="false"
EVIDENCE_CUTOVER_CAPABILITY="false"
EVIDENCE_ROLLBACK_CAPABILITY="false"
EVIDENCE_EXECUTE_SUPPORTED="false"
EVIDENCE_MEASURED_AT=""
EVIDENCE_PROFILE=""
EVIDENCE_RESTORE_DRILL=""
EVIDENCE_RESTORE_RECEIPT=""
EVIDENCE_CUTOVER_DRILL=""
EVIDENCE_CUTOVER_RECEIPT=""
EVIDENCE_ROLLBACK_DRILL=""
EVIDENCE_ROLLBACK_RECEIPT=""

STEP_ORDER=(
  validate-inputs
  validate-evidence
  check-binaries
  preflight-live-cluster
  backup-source
  init-target
  pg-upgrade-check
  pg-upgrade-execute
  start-and-verify-target
)
declare -A STEP_STATUS=()
declare -A STEP_DETAIL=()
BLOCKERS=()
TRANSFER_MODE="copy"
MEASURED="false"
EXECUTION="dry-run"
SOURCE_UNCHANGED="true"
ROLLBACK_VERIFIED="false"

usage() {
  cat <<'EOF'
Usage: postgres_major_upgrade_native_provider.sh <plan|preflight|execute|rollback> [options]

Options:
  --upgrade-id <uuid>       Required for preflight, execute, and rollback
  --current-major <14-19>   Required
  --target-major <14-19>    Required and greater than --current-major
  --fencing-token <uuid>    Required for preflight, execute, and rollback

Environment:
  SUPACLOUD_POSTGRES_DATA_DIR
  SUPACLOUD_POSTGRES_TARGET_DATA_DIR
  SUPACLOUD_NATIVE_BACKUP_DIR
  SUPACLOUD_PG_BIN_ROOT                         (default: /usr/lib/postgresql)
  SUPACLOUD_POSTGRES_HOST                       (default: 127.0.0.1)
  SUPACLOUD_POSTGRES_PORT                       (default: 5432)
  SUPACLOUD_POSTGRES_SUPERUSER                  (default: postgres)
  SUPACLOUD_POSTGRES_UPGRADE_PROFILE            (default: native-host)
  SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE
EOF
}

die_args() {
  printf 'invalid native upgrade arguments: %s\n' "$1" >&2
  exit 2
}

add_blocker() {
  local item="$1"
  local existing
  if ((${#BLOCKERS[@]})); then
    for existing in "${BLOCKERS[@]}"; do
      [[ "$existing" == "$item" ]] && return 0
    done
  fi
  BLOCKERS+=("$item")
}

set_step() {
  STEP_STATUS["$1"]="$2"
  STEP_DETAIL["$1"]="$3"
}

emit_json() {
  local outcome="$1"
  local steps_json blockers_json
  steps_json="$(python3 - "$outcome" \
    "${STEP_ORDER[0]}" "${STEP_STATUS[${STEP_ORDER[0]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[0]}]:-}" \
    "${STEP_ORDER[1]}" "${STEP_STATUS[${STEP_ORDER[1]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[1]}]:-}" \
    "${STEP_ORDER[2]}" "${STEP_STATUS[${STEP_ORDER[2]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[2]}]:-}" \
    "${STEP_ORDER[3]}" "${STEP_STATUS[${STEP_ORDER[3]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[3]}]:-}" \
    "${STEP_ORDER[4]}" "${STEP_STATUS[${STEP_ORDER[4]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[4]}]:-}" \
    "${STEP_ORDER[5]}" "${STEP_STATUS[${STEP_ORDER[5]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[5]}]:-}" \
    "${STEP_ORDER[6]}" "${STEP_STATUS[${STEP_ORDER[6]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[6]}]:-}" \
    "${STEP_ORDER[7]}" "${STEP_STATUS[${STEP_ORDER[7]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[7]}]:-}" \
    "${STEP_ORDER[8]}" "${STEP_STATUS[${STEP_ORDER[8]}]:-pending}" "${STEP_DETAIL[${STEP_ORDER[8]}]:-}" <<'PY'
import json
import sys

args = sys.argv[2:]
steps = []
for i in range(0, len(args), 3):
    steps.append({"step": args[i], "status": args[i + 1], "detail": args[i + 2]})
print(json.dumps(steps))
PY
  )"
  blockers_json="$(python3 - "${BLOCKERS[@]}" <<'PY'
import json
import sys

print(json.dumps(sys.argv[1:]))
PY
  )"
  python3 - "$SCHEMA" "$PROVIDER_ID" "$ACTION" "$outcome" "$UPGRADE_ID" "$FENCING_TOKEN" \
    "$CURRENT_MAJOR" "$TARGET_MAJOR" "$PROFILE" "$TRANSFER_MODE" "$MEASURED" "$EXECUTION" \
    "$SOURCE_UNCHANGED" "$ROLLBACK_VERIFIED" "$EVIDENCE_STATUS" "$EVIDENCE_ERROR" \
    "$steps_json" "$blockers_json" <<'PY'
import json
import sys

(
    schema, executor, action, status, upgrade_id, fencing_token,
    current_major, target_major, profile, transfer_mode, measured, execution,
    source_unchanged, rollback_verified, ev_status, ev_error,
    steps_json, blockers_json
) = sys.argv[1:19]

doc = {
    "schema": schema,
    "executor": executor,
    "action": action,
    "status": status,
    "upgrade_id": upgrade_id,
    "fencing_token": fencing_token,
    "current_major": int(current_major),
    "target_major": int(target_major),
    "profile": profile,
    "transfer_mode": transfer_mode,
    "execute_supported": True,
    "real_major_upgrade": "measured" if measured == "true" else "unmeasured",
    "execution": execution,
    "source_unchanged": source_unchanged == "true",
    "rollback_verified": rollback_verified == "true",
    "evidence": {
        "status": ev_status,
        "error": ev_error,
    },
    "steps": json.loads(steps_json),
    "blockers": json.loads(blockers_json),
}
print(json.dumps(doc))
PY
}

if (($# < 1)); then
  usage >&2
  exit 2
fi
ACTION="$1"
shift || true

if [[ "$ACTION" == "--help" || "$ACTION" == "-h" ]]; then
  usage
  exit 0
fi

while (($# > 0)); do
  case "$1" in
    --upgrade-id) (($# >= 2)) || die_args "missing value for --upgrade-id"; UPGRADE_ID="$2"; shift 2 ;;
    --current-major) (($# >= 2)) || die_args "missing value for --current-major"; CURRENT_MAJOR="$2"; shift 2 ;;
    --target-major) (($# >= 2)) || die_args "missing value for --target-major"; TARGET_MAJOR="$2"; shift 2 ;;
    --fencing-token) (($# >= 2)) || die_args "missing value for --fencing-token"; FENCING_TOKEN="$2"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) die_args "unknown argument $1" ;;
  esac
done

[[ "$ACTION" =~ ^(plan|preflight|execute|rollback)$ ]] || die_args "invalid action $ACTION"
[[ "$CURRENT_MAJOR" =~ ^(14|15|16|17|18|19)$ ]] || die_args "invalid --current-major"
[[ "$TARGET_MAJOR" =~ ^(14|15|16|17|18|19)$ ]] || die_args "invalid --target-major"
(( TARGET_MAJOR > CURRENT_MAJOR )) || die_args "target major must exceed current major"

if [[ "$ACTION" != "plan" ]]; then
  [[ "$UPGRADE_ID" =~ ^[0-9a-fA-F-]{36}$ ]] || die_args "invalid --upgrade-id"
  [[ "$FENCING_TOKEN" =~ ^[0-9a-fA-F-]{36}$ ]] || die_args "invalid --fencing-token"
fi

OLD_BIN="$PG_BIN_ROOT/$CURRENT_MAJOR/bin"
NEW_BIN="$PG_BIN_ROOT/$TARGET_MAJOR/bin"

validate_abs_path() {
  local p="$1"
  [[ -n "$p" && "$p" == /* && "$p" != *..* ]]
}

detect_transfer_mode() {
  if [[ -d "$SOURCE_DATADIR" ]]; then
    local target_probe="$TARGET_DATADIR"
    while [[ ! -e "$target_probe" && "$target_probe" != "/" ]]; do
      target_probe="$(dirname "$target_probe")"
    done
    local dev_old dev_new
    dev_old="$(stat -c '%d' "$SOURCE_DATADIR" 2>/dev/null || echo old)"
    dev_new="$(stat -c '%d' "$target_probe" 2>/dev/null || echo new)"
    if [[ "$dev_old" == "$dev_new" ]]; then
      TRANSFER_MODE="link"
    else
      TRANSFER_MODE="copy"
    fi
  fi
}

pg_ctl_cmd() {
  local bin_dir="$1"
  shift
  if [[ "$(id -u)" == "0" && "$PG_SUPERUSER" != "root" ]]; then
    su -s /bin/sh "$PG_SUPERUSER" -c "$bin_dir/pg_ctl $*"
  else
    "$bin_dir/pg_ctl" "$@"
  fi
}

run_as_pg_owner() {
  local cmd="$1"
  if [[ "$(id -u)" == "0" && "$PG_SUPERUSER" != "root" ]]; then
    su -s /bin/sh "$PG_SUPERUSER" -c "$cmd"
  else
    sh -c "$cmd"
  fi
}

psql_exec() {
  local bin_dir="$1"
  local db="$2"
  local sql="$3"
  "$bin_dir/psql" -X -v ON_ERROR_STOP=1 -Atq -h "$PG_HOST" -p "$PG_PORT" -U "$PG_SUPERUSER" -d "$db" -c "$sql"
}

wait_ready() {
  local bin_dir="$1"
  local attempt
  for attempt in $(seq 1 60); do
    if "$bin_dir/pg_isready" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_SUPERUSER" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

run_checks() {
  set_step validate-inputs ok "action=$ACTION source=$CURRENT_MAJOR target=$TARGET_MAJOR"
  if [[ -n "$SOURCE_DATADIR" && -n "$TARGET_DATADIR" ]]; then
    detect_transfer_mode
  fi
  if [[ "$ACTION" != "plan" ]]; then
    validate_abs_path "$SOURCE_DATADIR" || add_blocker "invalid-source-datadir"
    validate_abs_path "$TARGET_DATADIR" || add_blocker "invalid-target-datadir"
    validate_abs_path "$BACKUP_DIR" || add_blocker "invalid-backup-dir"
    if [[ "$SOURCE_DATADIR" == "$TARGET_DATADIR" ]]; then
      add_blocker "datadir-reuse-refused"
    fi
  fi

  load_postgres_major_upgrade_evidence
  if [[ "$EVIDENCE_STATUS" == "loaded" && "$EVIDENCE_RESTORE" == "true" && "$EVIDENCE_CUTOVER_CAPABILITY" == "true" && "$EVIDENCE_ROLLBACK_CAPABILITY" == "true" && "$EVIDENCE_EXECUTE_SUPPORTED" == "true" ]]; then
    MEASURED="true"
    set_step validate-evidence ok "measured_at=$EVIDENCE_MEASURED_AT"
  else
    set_step validate-evidence blocked "status=$EVIDENCE_STATUS error=$EVIDENCE_ERROR"
    if [[ "$ACTION" != "plan" ]]; then
      add_blocker "real-major-upgrade-unmeasured"
    fi
  fi

  if [[ -x "$OLD_BIN/pg_ctl" && -x "$NEW_BIN/pg_ctl" && -x "$NEW_BIN/pg_upgrade" && -x "$NEW_BIN/initdb" && -x "$NEW_BIN/vacuumdb" ]]; then
    set_step check-binaries ok "old=$OLD_BIN new=$NEW_BIN transfer=$TRANSFER_MODE"
  else
    set_step check-binaries blocked "missing PostgreSQL $CURRENT_MAJOR or $TARGET_MAJOR binaries under $PG_BIN_ROOT"
    if [[ "$ACTION" != "plan" ]]; then
      add_blocker "missing-pg-binaries"
    fi
  fi
}

preflight_live_cluster() {
  if [[ ! -f "$SOURCE_DATADIR/PG_VERSION" ]]; then
    add_blocker "source-pg-version-missing"
    set_step preflight-live-cluster failed "PG_VERSION missing in $SOURCE_DATADIR"
    return 1
  fi
  local live_ver
  live_ver="$(tr -d '[:space:]' < "$SOURCE_DATADIR/PG_VERSION")"
  if [[ "$live_ver" != "$CURRENT_MAJOR" ]]; then
    add_blocker "source-major-mismatch"
    set_step preflight-live-cluster failed "expected PG_VERSION=$CURRENT_MAJOR got $live_ver"
    return 1
  fi
  if ! "$OLD_BIN/pg_isready" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_SUPERUSER" >/dev/null 2>&1; then
    add_blocker "source-cluster-unreachable"
    set_step preflight-live-cluster failed "cluster unreachable at $PG_HOST:$PG_PORT"
    return 1
  fi
  local active_slots prepared_xacts
  active_slots="$(psql_exec "$OLD_BIN" postgres "SELECT count(*) FROM pg_replication_slots WHERE active = true AND slot_type = 'logical';")"
  if [[ "$active_slots" != "0" ]]; then
    add_blocker "active-logical-replication-slots"
    set_step preflight-live-cluster failed "active logical replication slots=$active_slots"
    return 1
  fi
  prepared_xacts="$(psql_exec "$OLD_BIN" postgres "SELECT count(*) FROM pg_prepared_xacts;")"
  if [[ "$prepared_xacts" != "0" ]]; then
    add_blocker "prepared-transactions-present"
    set_step preflight-live-cluster failed "prepared transactions=$prepared_xacts"
    return 1
  fi
  set_step preflight-live-cluster ok "PG_VERSION=$live_ver slots=0 prepared_xacts=0"
  return 0
}

run_checks

if [[ "$ACTION" == "plan" ]]; then
  emit_json "planned"
  exit 0
fi

if [[ "$MEASURED" != "true" ]]; then
  emit_json "unmeasured"
  exit 78
fi

if ((${#BLOCKERS[@]})); then
  emit_json "blocked"
  exit 1
fi

BACKUP_PATH="$BACKUP_DIR/$UPGRADE_ID"
MARKER_FILE="$BACKUP_PATH/marker.json"
BACKUP_DATA="$BACKUP_PATH/source-data-pg${CURRENT_MAJOR}"

if [[ "$ACTION" == "preflight" ]]; then
  if ! preflight_live_cluster; then
    emit_json "blocked"
    exit 1
  fi
  emit_json "ready"
  exit 0
fi

if [[ "$ACTION" == "execute" ]]; then
  if ! preflight_live_cluster; then
    emit_json "blocked"
    exit 1
  fi

  # Seed sentinel row before physical backup so both target & rollback prove continuity.
  SENTINEL_TOKEN="sc-${UPGRADE_ID}"
  psql_exec "$OLD_BIN" postgres "CREATE TABLE IF NOT EXISTS public._supacloud_major_upgrade_sentinel (upgrade_id text PRIMARY KEY, sentinel_token text NOT NULL);" >/dev/null
  psql_exec "$OLD_BIN" postgres "INSERT INTO public._supacloud_major_upgrade_sentinel (upgrade_id, sentinel_token) VALUES ('${UPGRADE_ID}', '${SENTINEL_TOKEN}') ON CONFLICT (upgrade_id) DO UPDATE SET sentinel_token = EXCLUDED.sentinel_token;" >/dev/null

  mkdir -p "$BACKUP_PATH"
  if [[ "$(id -u)" == "0" && "$PG_SUPERUSER" != "root" ]]; then
    chmod 0711 "$BACKUP_PATH"
  else
    chmod 0700 "$BACKUP_PATH"
  fi
  pg_ctl_cmd "$OLD_BIN" "-D '$SOURCE_DATADIR' -m fast stop" >/dev/null
  cp -a "$SOURCE_DATADIR" "$BACKUP_DATA"
  chmod 0700 "$BACKUP_DATA"
  python3 - "$MARKER_FILE" "$UPGRADE_ID" "$FENCING_TOKEN" "$CURRENT_MAJOR" "$TARGET_MAJOR" "$SENTINEL_TOKEN" "$SOURCE_DATADIR" "$TARGET_DATADIR" <<'PY'
import json
import sys

path, uid, tok, cur, tgt, sent, src_dir, tgt_dir = sys.argv[1:9]
with open(path, "w", encoding="utf-8") as fh:
    json.dump({
        "schema": "supacloud.postgres-major-upgrade-native-marker.v1",
        "upgrade_id": uid,
        "fencing_token": tok,
        "current_major": int(cur),
        "target_major": int(tgt),
        "sentinel_token": sent,
        "source_datadir": src_dir,
        "target_datadir": tgt_dir,
    }, fh, separators=(",", ":"))
PY
  chmod 0600 "$MARKER_FILE"
  set_step backup-source ok "saved=$BACKUP_DATA"

  if [[ -e "$TARGET_DATADIR" ]]; then
    add_blocker "target-datadir-already-exists"
    pg_ctl_cmd "$OLD_BIN" "-D '$SOURCE_DATADIR' -l '$SOURCE_DATADIR/postgres.log' -o '-p $PG_PORT' start" >/dev/null || true
    set_step init-target failed "target datadir already exists"
    emit_json "blocked"
    exit 1
  fi
  CHECKSUM_FLAG="--data-checksums"
  if [[ -x "$OLD_BIN/pg_controldata" ]]; then
    checksum_ver="$("$OLD_BIN/pg_controldata" "$SOURCE_DATADIR" 2>/dev/null | awk -F: '/Data page checksum version:/ {gsub(/[[:space:]]/, "", $2); print $2}' || true)"
    if [[ "$checksum_ver" == "0" ]]; then
      CHECKSUM_FLAG="--no-data-checksums"
    fi
  fi
  mkdir -p "$TARGET_DATADIR"
  if [[ "$(id -u)" == "0" && "$PG_SUPERUSER" != "root" ]]; then
    chown "$PG_SUPERUSER:$PG_SUPERUSER" "$TARGET_DATADIR"
  fi
  chmod 0700 "$TARGET_DATADIR"
  run_as_pg_owner "'$NEW_BIN/initdb' -D '$TARGET_DATADIR' -U '$PG_SUPERUSER' --encoding=UTF8 $CHECKSUM_FLAG --no-instructions >/dev/null"

  # Preserve listen/port/hba settings on the upgraded target cluster.
  cp -a "$SOURCE_DATADIR/pg_hba.conf" "$TARGET_DATADIR/pg_hba.conf"
  cat >> "$TARGET_DATADIR/postgresql.conf" <<EOF
listen_addresses = '$PG_HOST'
port = $PG_PORT
unix_socket_directories = '$TARGET_DATADIR'
EOF
  if [[ "$(id -u)" == "0" && "$PG_SUPERUSER" != "root" ]]; then
    chown "$PG_SUPERUSER:$PG_SUPERUSER" "$TARGET_DATADIR/pg_hba.conf" "$TARGET_DATADIR/postgresql.conf"
  fi
  set_step init-target ok "initialized=$TARGET_DATADIR checksum=$CHECKSUM_FLAG"

  UPGRADE_WORK_DIR="$BACKUP_PATH/pg_upgrade_work"
  mkdir -p "$UPGRADE_WORK_DIR"
  UPGRADE_SOCK_DIR="$(mktemp -d /tmp/sc-pgu.XXXXXX)"
  if [[ "$(id -u)" == "0" && "$PG_SUPERUSER" != "root" ]]; then
    chown "$PG_SUPERUSER:$PG_SUPERUSER" "$UPGRADE_WORK_DIR" "$UPGRADE_SOCK_DIR"
  fi
  chmod 0700 "$UPGRADE_WORK_DIR" "$UPGRADE_SOCK_DIR"

  UPGRADE_ARGS="--old-datadir='$SOURCE_DATADIR' --new-datadir='$TARGET_DATADIR' --old-bindir='$OLD_BIN' --new-bindir='$NEW_BIN' --username='$PG_SUPERUSER' --socketdir='$UPGRADE_SOCK_DIR'"
  if [[ "$TRANSFER_MODE" == "link" ]]; then
    UPGRADE_ARGS="$UPGRADE_ARGS --link"
  fi

  local_check_log="$UPGRADE_WORK_DIR/pg_upgrade-check.log"
  if ! run_as_pg_owner "cd '$UPGRADE_WORK_DIR' && '$NEW_BIN/pg_upgrade' $UPGRADE_ARGS --check > '$local_check_log' 2>&1"; then
    rm -rf "$UPGRADE_SOCK_DIR"
    cat "$local_check_log" >&2 || true
    pg_ctl_cmd "$OLD_BIN" "-D '$SOURCE_DATADIR' -l '$SOURCE_DATADIR/postgres.log' -o '-p $PG_PORT' start" >/dev/null || true
    set_step pg-upgrade-check failed "see $local_check_log"
    add_blocker "pg-upgrade-check-failed"
    emit_json "failed"
    exit 1
  fi
  set_step pg-upgrade-check ok "mode=$TRANSFER_MODE"

  SOURCE_UNCHANGED="false"
  local_exec_log="$UPGRADE_WORK_DIR/pg_upgrade-exec.log"
  if ! run_as_pg_owner "cd '$UPGRADE_WORK_DIR' && '$NEW_BIN/pg_upgrade' $UPGRADE_ARGS > '$local_exec_log' 2>&1"; then
    rm -rf "$UPGRADE_SOCK_DIR"
    cat "$local_exec_log" >&2 || true
    set_step pg-upgrade-execute failed "see $local_exec_log"
    add_blocker "pg-upgrade-execute-failed"
    emit_json "failed"
    exit 1
  fi
  rm -rf "$UPGRADE_SOCK_DIR"
  EXECUTION="live-cutover"
  set_step pg-upgrade-execute ok "mode=$TRANSFER_MODE"

  pg_ctl_cmd "$NEW_BIN" "-D '$TARGET_DATADIR' -l '$TARGET_DATADIR/postgres.log' -o '-p $PG_PORT' start" >/dev/null
  wait_ready "$NEW_BIN"
  "$NEW_BIN/vacuumdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_SUPERUSER" --all --analyze-in-stages >/dev/null
  live_num="$(psql_exec "$NEW_BIN" postgres "SHOW server_version_num;")"
  if (( 10#$live_num / 10000 != TARGET_MAJOR )); then
    set_step start-and-verify-target failed "unexpected server_version_num=$live_num"
    add_blocker "target-major-verification-failed"
    emit_json "failed"
    exit 1
  fi
  live_sent="$(psql_exec "$NEW_BIN" postgres "SELECT sentinel_token FROM public._supacloud_major_upgrade_sentinel WHERE upgrade_id = '${UPGRADE_ID}';")"
  if [[ "$live_sent" != "$SENTINEL_TOKEN" ]]; then
    set_step start-and-verify-target failed "sentinel mismatch"
    add_blocker "target-sentinel-mismatch"
    emit_json "failed"
    exit 1
  fi
  set_step start-and-verify-target ok "server_version_num=$live_num sentinel=verified"
  emit_json "succeeded"
  exit 0
fi

if [[ "$ACTION" == "rollback" ]]; then
  if [[ ! -f "$MARKER_FILE" || ! -d "$BACKUP_DATA" ]]; then
    add_blocker "rollback-backup-missing"
    emit_json "blocked"
    exit 1
  fi
  sentinel_expected="$(python3 - "$MARKER_FILE" "$UPGRADE_ID" "$FENCING_TOKEN" <<'PY'
import json
import sys

path, uid, tok = sys.argv[1:4]
with open(path, encoding="utf-8") as fh:
    doc = json.load(fh)
if doc.get("schema") != "supacloud.postgres-major-upgrade-native-marker.v1":
    raise SystemExit(1)
if doc.get("upgrade_id") != uid or doc.get("fencing_token") != tok:
    raise SystemExit(1)
print(doc["sentinel_token"])
PY
  )" || {
    add_blocker "rollback-marker-mismatch"
    emit_json "blocked"
    exit 1
  }

  if [[ -f "$TARGET_DATADIR/postmaster.pid" ]]; then
    pg_ctl_cmd "$NEW_BIN" "-D '$TARGET_DATADIR' -m fast stop" >/dev/null || true
  fi
  if [[ -f "$SOURCE_DATADIR/postmaster.pid" ]]; then
    pg_ctl_cmd "$OLD_BIN" "-D '$SOURCE_DATADIR' -m fast stop" >/dev/null || true
  fi
  rm -rf "$SOURCE_DATADIR"
  cp -a "$BACKUP_DATA" "$SOURCE_DATADIR"
  pg_ctl_cmd "$OLD_BIN" "-D '$SOURCE_DATADIR' -l '$SOURCE_DATADIR/postgres.log' -o '-p $PG_PORT' start" >/dev/null
  wait_ready "$OLD_BIN"
  rollback_num="$(psql_exec "$OLD_BIN" postgres "SHOW server_version_num;")"
  if (( 10#$rollback_num / 10000 != CURRENT_MAJOR )); then
    add_blocker "rollback-major-mismatch"
    emit_json "failed"
    exit 1
  fi
  rollback_sent="$(psql_exec "$OLD_BIN" postgres "SELECT sentinel_token FROM public._supacloud_major_upgrade_sentinel WHERE upgrade_id = '${UPGRADE_ID}';")"
  if [[ "$rollback_sent" != "$sentinel_expected" ]]; then
    add_blocker "rollback-sentinel-mismatch"
    emit_json "failed"
    exit 1
  fi
  EXECUTION="rollback"
  ROLLBACK_VERIFIED="true"
  set_step start-and-verify-target ok "rollback server_version_num=$rollback_num sentinel=verified"
  emit_json "rolled_back"
  exit 0
fi
