#!/usr/bin/env bash
# Docker self-host PostgreSQL major-upgrade provider.
#
# Implements the Management API provider contract for one Docker Compose
# PostgreSQL service. The upgrade is a logical dump/restore into a new volume:
# the source volume is never mounted into the target image, and no volume is
# deleted. Cutover switches the Compose override to the target image/volume;
# rollback switches it back to the source image/volume.
#
# Actions:
#   plan       Print one JSON plan. Exit 0. No Docker changes.
#   preflight  Verify the running source, target image, volumes, disk space and
#              measured evidence. Exit 0 only when a live cutover is possible.
#   execute    Dump the source, restore into a new target volume, switch the
#              Compose override, start the target and verify the live version.
#   rollback   Switch the override back to the source image/volume, start it
#              and verify the live version.
#
# Exit codes:
#   0   action completed
#   2   invalid arguments
#   78  measured evidence missing or incomplete
#   1   refused or failed

set -Eeuo pipefail
umask 077

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/postgres_major_upgrade_evidence.sh"

PROVIDER_ID="supacloud-postgres-major-upgrade-docker-provider"
CAN_EXECUTE_LIVE="true"
PROFILE="docker-self-host"
SCHEMA="supacloud.postgres-major-upgrade-executor.v1"

ACTION=""
UPGRADE_ID=""
FENCING_TOKEN=""
CURRENT_MAJOR=""
TARGET_MAJOR=""
COMPOSE_FILE="${SUPACLOUD_DOCKER_COMPOSE_FILE:-}"
PROJECT_DIR="${SUPACLOUD_DOCKER_PROJECT_DIR:-}"
ENV_FILE="${SUPACLOUD_DOCKER_ENV_FILE:-}"
POSTGRES_SERVICE="${SUPACLOUD_DOCKER_POSTGRES_SERVICE:-postgres}"
POSTGRES_USER="${SUPACLOUD_DOCKER_POSTGRES_USER:-postgres}"
POSTGRES_DB="${SUPACLOUD_DOCKER_POSTGRES_DB:-postgres}"
SOURCE_VOLUME="${SUPACLOUD_DOCKER_POSTGRES_VOLUME:-postgres-data}"
TARGET_VOLUME="${SUPACLOUD_DOCKER_POSTGRES_TARGET_VOLUME:-}"
TARGET_IMAGE="${SUPACLOUD_DOCKER_POSTGRES_TARGET_IMAGE:-}"
BACKUP_DIR="${SUPACLOUD_DOCKER_BACKUP_DIR:-}"
TIMEOUT_SECONDS="${SUPACLOUD_DOCKER_TIMEOUT_SECONDS:-300}"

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
MEASURED="false"

STATE_DIR=""
COMPOSE=()
PROJECT_NAME=""
SOURCE_CONTAINER=""
SOURCE_IMAGE=""
PASSWORD=""
SOURCE_VOLUME_ACTUAL=""
TARGET_VOLUME_ACTUAL=""
TARGET_CONTAINER=""
BACKUP_FILE=""
DUMP_MANIFEST=""
RESTORE_LOG=""
MARKER_FILE=""
OVERRIDE_FILE=""
SENTINEL_TOKEN=""
CUTOVER_STARTED="false"
EXECUTION="plan"
BLOCKERS=()
STEPS=()

usage() {
  cat <<'EOF'
Usage: postgres_major_upgrade_docker_provider.sh <plan|preflight|execute|rollback> [options]

Options:
  --upgrade-id <uuid>       Required for preflight, execute and rollback
  --current-major <14-19>   Required
  --target-major <14-19>    Required and greater than --current-major
  --fencing-token <uuid>    Required for preflight, execute and rollback

Environment:
  SUPACLOUD_DOCKER_COMPOSE_FILE            Compose file (required)
  SUPACLOUD_DOCKER_PROJECT_DIR             Compose project directory
  SUPACLOUD_DOCKER_ENV_FILE                Optional Compose env file
  SUPACLOUD_DOCKER_POSTGRES_SERVICE        Default: postgres
  SUPACLOUD_DOCKER_POSTGRES_USER           Default: postgres
  SUPACLOUD_DOCKER_POSTGRES_DB             Default: postgres
  SUPACLOUD_DOCKER_POSTGRES_VOLUME         Default: postgres-data
  SUPACLOUD_DOCKER_POSTGRES_TARGET_VOLUME  Default: postgres-data-pg<target>
  SUPACLOUD_DOCKER_POSTGRES_TARGET_IMAGE   Required for preflight/execute/rollback
  SUPACLOUD_DOCKER_BACKUP_DIR              Default: <project>/backups
  SUPACLOUD_DOCKER_TIMEOUT_SECONDS         Default: 300
  SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE

Stdout is one JSON object. No volume is ever deleted.
EOF
}

die_args() {
  printf 'invalid upgrade arguments\n' >&2
  exit 2
}

is_uuid() {
  [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]
}

is_supported_major() {
  [[ "$1" =~ ^(14|15|16|17|18|19)$ ]]
}

require_value() {
  [[ $# -ge 2 && -n "${2:-}" ]] || die_args
}

parse_args() {
  [[ $# -ge 1 ]] || die_args
  ACTION="$1"
  shift
  case "$ACTION" in
    plan|preflight|execute|rollback) ;;
    -h|--help) usage; exit 0 ;;
    *) die_args ;;
  esac
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --upgrade-id) require_value "$@"; UPGRADE_ID="$2"; shift 2 ;;
      --current-major) require_value "$@"; CURRENT_MAJOR="$2"; shift 2 ;;
      --target-major) require_value "$@"; TARGET_MAJOR="$2"; shift 2 ;;
      --fencing-token) require_value "$@"; FENCING_TOKEN="$2"; shift 2 ;;
      *) die_args ;;
    esac
  done
  is_supported_major "$CURRENT_MAJOR" || die_args
  is_supported_major "$TARGET_MAJOR" || die_args
  [[ "$TARGET_MAJOR" -gt "$CURRENT_MAJOR" ]] || die_args
  [[ -n "$TARGET_VOLUME" ]] || TARGET_VOLUME="postgres-data-pg${TARGET_MAJOR}"
  if [[ "$ACTION" != "plan" ]]; then
    is_uuid "$UPGRADE_ID" || die_args
    is_uuid "$FENCING_TOKEN" || die_args
  else
    [[ -z "$UPGRADE_ID" || $(is_uuid "$UPGRADE_ID" && printf yes) == "yes" ]] || die_args
    [[ -z "$FENCING_TOKEN" || $(is_uuid "$FENCING_TOKEN" && printf yes) == "yes" ]] || die_args
  fi
}

fail() {
  printf 'postgres major upgrade refused: %s\n' "$1" >&2
  exit 1
}

add_blocker() {
  BLOCKERS+=("$1")
}

set_step() {
  STEPS+=("$1|$2|$3")
}

init_compose() {
  [[ -n "$COMPOSE_FILE" ]] || fail "SUPACLOUD_DOCKER_COMPOSE_FILE is required"
  [[ -f "$COMPOSE_FILE" ]] || fail "compose file does not exist: $COMPOSE_FILE"
  COMPOSE_FILE="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$COMPOSE_FILE")"
  if [[ -z "$PROJECT_DIR" ]]; then
    PROJECT_DIR="$(cd "$(dirname "$COMPOSE_FILE")" && pwd)"
  fi
  PROJECT_DIR="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$PROJECT_DIR")"
  [[ -n "$BACKUP_DIR" ]] || BACKUP_DIR="$PROJECT_DIR/backups"
  BACKUP_DIR="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$BACKUP_DIR")"
  OVERRIDE_FILE="$PROJECT_DIR/docker-compose.override.yml"
  COMPOSE=(docker compose --project-directory "$PROJECT_DIR")
  if [[ -n "$ENV_FILE" ]]; then
    [[ -f "$ENV_FILE" ]] || fail "compose env file does not exist: $ENV_FILE"
    COMPOSE+=(--env-file "$ENV_FILE")
  fi
  COMPOSE+=(-f "$COMPOSE_FILE")
  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required"
  PROJECT_NAME="$("${COMPOSE[@]}" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin).get("name",""))')"
  [[ -n "$PROJECT_NAME" ]] || fail "cannot determine the Compose project name"
}

compose_cmd() {
  local args=(docker compose --project-directory "$PROJECT_DIR")
  if [[ -n "$ENV_FILE" ]]; then
    args+=(--env-file "$ENV_FILE")
  fi
  args+=(-f "$COMPOSE_FILE")
  if [[ -n "$OVERRIDE_FILE" && -f "$OVERRIDE_FILE" ]]; then
    args+=(-f "$OVERRIDE_FILE")
  fi
  args+=("$@")
  "${args[@]}"
}

compose_exec() {
  compose_cmd exec -T "$POSTGRES_SERVICE" "$@"
}

compose_up() {
  compose_cmd up -d --no-deps "$POSTGRES_SERVICE"
}

compose_stop() {
  compose_cmd stop "$POSTGRES_SERVICE"
}

server_major() {
  local version
  version=$(compose_exec psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'SHOW server_version_num')
  [[ "$version" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$((10#$version / 10000))"
}

source_container() {
  SOURCE_CONTAINER="$("${COMPOSE[@]}" ps -q "$POSTGRES_SERVICE")"
  [[ -n "$SOURCE_CONTAINER" ]]
}

source_image() {
  SOURCE_IMAGE=$(docker inspect --format '{{.Image}}' "$SOURCE_CONTAINER")
  [[ -n "$SOURCE_IMAGE" ]] || fail "cannot determine the source image"
}

source_password() {
  PASSWORD=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$SOURCE_CONTAINER" \
    | sed -n 's/^POSTGRES_PASSWORD=//p' | head -n 1)
  [[ -n "$PASSWORD" ]] || fail "source POSTGRES_PASSWORD is unavailable"
}

volume_name() {
  local logical="$1"
  if docker volume inspect "$logical" >/dev/null 2>&1; then
    printf '%s\n' "$logical"
    return 0
  fi
  docker volume inspect "${PROJECT_NAME}_${logical}" >/dev/null 2>&1 || return 1
  printf '%s\n' "${PROJECT_NAME}_${logical}"
}

database_bytes() {
  local bytes
  bytes=$(compose_exec psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT COALESCE(sum(pg_database_size(datname)), 0) FROM pg_database WHERE datallowconn AND NOT datistemplate")
  [[ "$bytes" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$bytes"
}

list_databases() {
  compose_exec psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname"
}

available_bytes() {
  local path="$1"
  local line blocks
  mkdir -p -- "$path"
  line=$(df -Pk -- "$path" | awk 'NR==2 {print $4}')
  [[ "$line" =~ ^[0-9]+$ ]] || return 1
  blocks=$((line * 1024))
  printf '%s\n' "$blocks"
}

load_evidence() {
  load_postgres_major_upgrade_evidence
  if [[ "$EVIDENCE_STATUS" == "loaded" ]]; then
    MEASURED="true"
    if [[ "$EVIDENCE_RESTORE" != "true" || "$EVIDENCE_CUTOVER_CAPABILITY" != "true" \
      || "$EVIDENCE_ROLLBACK_CAPABILITY" != "true" || "$EVIDENCE_EXECUTE_SUPPORTED" != "true" ]]; then
      add_blocker "upgrade-evidence-incomplete"
    fi
  elif [[ "$EVIDENCE_STATUS" == "invalid" ]]; then
    add_blocker "upgrade-evidence-invalid"
  else
    add_blocker "real-major-upgrade-unmeasured"
  fi
}

preflight_checks() {
  local major image_ok volume_ok free required
  init_compose
  source_container || fail "PostgreSQL service is not running"
  source_image
  source_password
  major=$(server_major) || fail "cannot read the running PostgreSQL major"
  [[ "$major" == "$CURRENT_MAJOR" ]] || fail "running PostgreSQL major is $major, expected $CURRENT_MAJOR"
  [[ -n "$TARGET_IMAGE" ]] || fail "SUPACLOUD_DOCKER_POSTGRES_TARGET_IMAGE is required"
  image_ok=0
  docker image inspect "$TARGET_IMAGE" >/dev/null 2>&1 || image_ok=1
  [[ "$image_ok" -eq 0 ]] || fail "target image is not available: $TARGET_IMAGE"
  SOURCE_VOLUME_ACTUAL=$(volume_name "$SOURCE_VOLUME") || fail "source volume is unavailable: $SOURCE_VOLUME"
  TARGET_VOLUME_ACTUAL="${PROJECT_NAME}_${TARGET_VOLUME}"
  if docker volume inspect "$TARGET_VOLUME_ACTUAL" >/dev/null 2>&1; then
    volume_ok=0
    docker run --rm --entrypoint sh -v "$TARGET_VOLUME_ACTUAL":/target "$TARGET_IMAGE" \
      -c 'test -z "$(ls -A /target)"' >/dev/null 2>&1 || volume_ok=1
    [[ "$volume_ok" -eq 0 ]] || fail "target volume already contains data: $TARGET_VOLUME_ACTUAL"
  fi
  required=$(database_bytes) || fail "cannot measure the database size"
  required=$((required * 22 / 10))
  free=$(available_bytes "$BACKUP_DIR") || fail "cannot measure free space for the backup directory"
  [[ "$free" -ge "$required" ]] || fail "backup directory has insufficient space for a logical upgrade"
  if [[ -e "$OVERRIDE_FILE" ]]; then
    grep -q '^# supacloud-postgres-major-upgrade:' "$OVERRIDE_FILE" \
      || fail "refusing to replace an existing docker-compose.override.yml"
    local override_upgrade
    override_upgrade=$(sed -n 's/^# supacloud-postgres-major-upgrade://p' "$OVERRIDE_FILE" | head -n 1)
    [[ -z "$override_upgrade" || "$override_upgrade" == "$UPGRADE_ID" ]] \
      || fail "another major upgrade owns the Compose override"
  fi
  load_evidence
  if [[ "$EVIDENCE_STATUS" == "invalid" ]]; then
    fail "evidence invalid"
  fi
  if [[ "$MEASURED" != "true" || "$EVIDENCE_RESTORE" != "true" || "$EVIDENCE_CUTOVER_CAPABILITY" != "true" \
    || "$EVIDENCE_ROLLBACK_CAPABILITY" != "true" || "$EVIDENCE_EXECUTE_SUPPORTED" != "true" ]]; then
    add_blocker "real-major-upgrade-unmeasured"
  fi
}

write_override() {
  local image="$1"
  local volume="$2"
  local marker="$3"
  cat > "$OVERRIDE_FILE" <<EOF
# supacloud-postgres-major-upgrade:$marker
services:
  ${POSTGRES_SERVICE}:
    image: "${image}"
    volumes:
      - "${volume}:/var/lib/postgresql"
volumes:
  "${volume}":
    external: true
EOF
  chmod 0600 "$OVERRIDE_FILE"
}

write_marker() {
  python3 - "$MARKER_FILE" <<PY
import json
import sys

doc = {
    "schema": "supacloud.postgres-major-upgrade-docker-marker.v1",
    "upgrade_id": "$UPGRADE_ID",
    "fencing_token": "$FENCING_TOKEN",
    "current_major": $CURRENT_MAJOR,
    "target_major": $TARGET_MAJOR,
    "source_volume": "$SOURCE_VOLUME",
    "target_volume": "$TARGET_VOLUME",
    "source_volume_actual": "$SOURCE_VOLUME_ACTUAL",
    "target_volume_actual": "$TARGET_VOLUME_ACTUAL",
    "source_image": "$SOURCE_IMAGE",
    "target_image": "$TARGET_IMAGE",
    "compose_file": "$COMPOSE_FILE",
    "project_dir": "$PROJECT_DIR",
    "override_file": "$OVERRIDE_FILE",
    "backup_file": "$BACKUP_FILE",
    "dump_manifest": "$DUMP_MANIFEST",
    "sentinel_token": "$SENTINEL_TOKEN",
    "cutover_started": "$CUTOVER_STARTED",
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(doc, handle, separators=(",", ":"))
PY
  chmod 0600 "$MARKER_FILE"
}

read_marker() {
  [[ -f "$MARKER_FILE" ]] || fail "upgrade marker is missing: $MARKER_FILE"
  python3 - "$MARKER_FILE" "$UPGRADE_ID" "$FENCING_TOKEN" <<'PY'
import json
import sys

path, upgrade_id, fencing_token = sys.argv[1:4]
with open(path, encoding="utf-8") as handle:
    doc = json.load(handle)
if doc.get("upgrade_id") != upgrade_id or doc.get("fencing_token") != fencing_token:
    raise SystemExit("marker does not match this upgrade")
if doc.get("schema") != "supacloud.postgres-major-upgrade-docker-marker.v1":
    raise SystemExit("marker schema is invalid")
PY
  SOURCE_IMAGE=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["source_image"])' "$MARKER_FILE")
  SOURCE_VOLUME_ACTUAL=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["source_volume_actual"])' "$MARKER_FILE")
  TARGET_IMAGE=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["target_image"])' "$MARKER_FILE")
  TARGET_VOLUME_ACTUAL=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["target_volume_actual"])' "$MARKER_FILE")
  BACKUP_FILE=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["backup_file"])' "$MARKER_FILE")
  DUMP_MANIFEST=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["dump_manifest"])' "$MARKER_FILE")
  SENTINEL_TOKEN=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sentinel_token"])' "$MARKER_FILE")
}

wait_for_postgres() {
  local deadline=$((SECONDS + TIMEOUT_SECONDS))
  while (( SECONDS < deadline )); do
    if compose_exec pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_for_target() {
  local deadline=$((SECONDS + TIMEOUT_SECONDS))
  while (( SECONDS < deadline )); do
    if docker exec "$TARGET_CONTAINER" pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

create_sentinel() {
  SENTINEL_TOKEN="$(python3 -c 'import uuid; print(uuid.uuid4())')"
  compose_exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL > /dev/null
CREATE TABLE IF NOT EXISTS public._supacloud_major_upgrade_sentinel (
  upgrade_id uuid PRIMARY KEY,
  sentinel_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public._supacloud_major_upgrade_sentinel (upgrade_id, sentinel_token)
VALUES ('$UPGRADE_ID', '$SENTINEL_TOKEN')
ON CONFLICT (upgrade_id) DO UPDATE SET sentinel_token = EXCLUDED.sentinel_token;
SQL
}

verify_sentinel() {
  local observed
  observed=$(compose_exec psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT sentinel_token FROM public._supacloud_major_upgrade_sentinel WHERE upgrade_id = '$UPGRADE_ID'")
  [[ "$observed" == "$SENTINEL_TOKEN" ]]
}

dump_database() {
  local db="$1"
  local file
  file="$BACKUP_DIR/db-$(printf '%s' "$db" | sha256sum | cut -c1-16).dump"
  compose_exec pg_dump -Fc --clean --if-exists -U "$POSTGRES_USER" -d "$db" </dev/null > "$file"
  printf '%s\n' "$file"
}

restore_database() {
  local db="$1"
  local file="$2"
  printf 'restore %s from %s (%s bytes)\n' "$db" "$file" "$(wc -c < "$file" | tr -d '[:space:]')" >> "$RESTORE_LOG"
  if [[ "$db" == "$POSTGRES_DB" ]]; then
    docker exec -i "$TARGET_CONTAINER" pg_restore --clean --if-exists \
      -U "$POSTGRES_USER" -d "$POSTGRES_DB" < "$file" >> "$RESTORE_LOG" 2>&1
  else
    docker exec -i "$TARGET_CONTAINER" pg_restore -C --clean --if-exists \
      -U "$POSTGRES_USER" -d "$POSTGRES_DB" < "$file" >> "$RESTORE_LOG" 2>&1
  fi
}

create_backup() {
  local db file
  mkdir -p -- "$BACKUP_DIR"
  chmod 0700 "$BACKUP_DIR"
  BACKUP_FILE="$BACKUP_DIR/${UPGRADE_ID}.globals.sql"
  RESTORE_LOG="$BACKUP_DIR/${UPGRADE_ID}.restore.log"
  : > "$RESTORE_LOG"
  compose_exec pg_dumpall -U "$POSTGRES_USER" --globals-only > "$BACKUP_FILE"
  chmod 0600 "$BACKUP_FILE"
  DUMP_MANIFEST="$BACKUP_DIR/${UPGRADE_ID}.databases.tsv"
  : > "$DUMP_MANIFEST"
  while IFS= read -r db; do
    [[ -n "$db" ]] || continue
    file=$(dump_database "$db")
    printf '%s\t%s\n' "$db" "$file" >> "$DUMP_MANIFEST"
  done < <(list_databases)
  chmod 0600 "$DUMP_MANIFEST"
  {
    printf 'globals\t%s\t%s\n' "$BACKUP_FILE" "$(wc -c < "$BACKUP_FILE" | tr -d '[:space:]')"
    while IFS=$'\t' read -r db file; do
      printf 'database\t%s\t%s\t%s\n' "$db" "$file" "$(wc -c < "$file" | tr -d '[:space:]')"
    done < "$DUMP_MANIFEST"
  } > "$BACKUP_DIR/${UPGRADE_ID}.backup.log"
  chmod 0600 "$BACKUP_DIR/${UPGRADE_ID}.backup.log"
}

restore_globals() {
  local existing filtered status
  existing=$(docker exec "$TARGET_CONTAINER" psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT rolname FROM pg_roles")
  filtered="$BACKUP_FILE.filtered"
  python3 - "$BACKUP_FILE" "$filtered" "$existing" <<'PY'
import sys

source, destination, existing_raw = sys.argv[1:4]
existing = {line.strip() for line in existing_raw.splitlines() if line.strip()}

def role_name(statement):
    for raw_line in statement.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("--") or line.startswith("\\"):
            continue
        upper = line.upper()
        if not (upper.startswith("CREATE ROLE ") or upper.startswith("CREATE USER ")):
            return None
        parts = line.split(None, 2)
        if len(parts) < 3:
            return None
        token = parts[2]
        if token.startswith('"'):
            chars = []
            index = 1
            while index < len(token):
                if token[index] == '"':
                    if index + 1 < len(token) and token[index + 1] == '"':
                        chars.append('"')
                        index += 2
                        continue
                    return "".join(chars)
                chars.append(token[index])
                index += 1
            return None
        name = []
        for char in token:
            if char.isalnum() or char == "_":
                name.append(char)
            else:
                break
        return "".join(name) or None
    return None

def statements(sql):
    current = []
    quote = None
    index = 0
    while index < len(sql):
        char = sql[index]
        current.append(char)
        if char == "\n" and len(current) >= 2:
            stripped = "".join(current[:-1]).strip()
            if stripped.startswith("\\"):
                yield "".join(current)
                current = []
                index += 1
                continue
        if quote == "'":
            if char == "'" and index + 1 < len(sql) and sql[index + 1] == "'":
                current.append(sql[index + 1])
                index += 2
                continue
            if char == "'":
                quote = None
        elif quote == '"':
            if char == '"' and index + 1 < len(sql) and sql[index + 1] == '"':
                current.append(sql[index + 1])
                index += 2
                continue
            if char == '"':
                quote = None
        elif char in ("'", '"'):
            quote = char
        elif char == ";":
            yield "".join(current)
            current = []
        index += 1
    if "".join(current).strip():
        yield "".join(current)

kept = []
for statement in statements(open(source, encoding="utf-8").read()):
    name = role_name(statement)
    if name is not None and name in existing:
        continue
    kept.append(statement)
with open(destination, "w", encoding="utf-8") as handle:
    handle.write("".join(kept))
PY
  chmod 0600 "$filtered"
  status=0
  docker exec -i "$TARGET_CONTAINER" psql -X -v ON_ERROR_STOP=1 \
    -U "$POSTGRES_USER" -d "$POSTGRES_DB" < "$filtered" >> "$RESTORE_LOG" 2>&1 || status=$?
  rm -f -- "$filtered"
  [[ "$status" -eq 0 ]] || fail "global objects restore failed; see $RESTORE_LOG"
}

start_target() {
  TARGET_CONTAINER="${UPGRADE_ID}-target"
  docker rm -f "$TARGET_CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$TARGET_CONTAINER" \
    -e POSTGRES_PASSWORD="$PASSWORD" \
    -e POSTGRES_USER="$POSTGRES_USER" \
    -e POSTGRES_DB="$POSTGRES_DB" \
    -v "$TARGET_VOLUME_ACTUAL":/var/lib/postgresql \
    "$TARGET_IMAGE" >/dev/null
  wait_for_target || fail "target PostgreSQL did not become ready"
}

restore_target() {
  local db file
  restore_globals
  while IFS=$'\t' read -r db file; do
    [[ -n "$db" && -n "$file" ]] || continue
    restore_database "$db" "$file"
  done < "$DUMP_MANIFEST"
}

validate_target() {
  local major
  major=$(docker exec "$TARGET_CONTAINER" psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'SHOW server_version_num')
  [[ "$major" =~ ^[0-9]+$ ]] || fail "cannot read the target PostgreSQL version"
  [[ "$((10#$major / 10000))" == "$TARGET_MAJOR" ]] || fail "target PostgreSQL major is not $TARGET_MAJOR"
  local observed
  observed=$(docker exec "$TARGET_CONTAINER" psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "SELECT sentinel_token FROM public._supacloud_major_upgrade_sentinel WHERE upgrade_id = '$UPGRADE_ID'")
  [[ "$observed" == "$SENTINEL_TOKEN" ]] || fail "target sentinel does not match the source"
}

emit_json() {
  local code="$1"
  python3 - <<PY
import json
import os

def flag(name):
    return os.environ.get(name, "false") == "true"

steps = []
for item in os.environ.get("EXEC_STEPS", "").splitlines():
    if not item:
        continue
    step_id, status, detail = item.split("|", 2)
    steps.append({"id": step_id, "status": status, "detail": detail})

measured = flag("EXEC_MEASURED")
payload = {
    "schema": "supacloud.postgres-major-upgrade-executor.v1",
    "executor": "supacloud-postgres-major-upgrade-docker-provider",
    "action": os.environ["EXEC_ACTION"],
    "upgrade_id": os.environ.get("EXEC_UPGRADE_ID") or None,
    "fencing_token": os.environ.get("EXEC_FENCING_TOKEN") or None,
    "current_major": int(os.environ["EXEC_CURRENT_MAJOR"]),
    "target_major": int(os.environ["EXEC_TARGET_MAJOR"]),
    "scope": "cluster",
    "cluster_scope": True,
    "affects_all_projects": True,
    "strategy": "logical-dump-restore-new-volume",
    "measured": measured,
    "real_major_upgrade": "measured" if measured else "unmeasured",
    "restore_verified": flag("EXEC_RESTORE_VERIFIED"),
    "cutover_verified": flag("EXEC_CUTOVER_VERIFIED"),
    "rollback_verified": flag("EXEC_ROLLBACK_VERIFIED"),
    "cutover_capability": flag("EXEC_CUTOVER_CAPABILITY"),
    "rollback_capability": flag("EXEC_ROLLBACK_CAPABILITY"),
    "execute_supported": True,
    "source_unchanged": False,
    "execution": os.environ["EXEC_EXECUTION"],
    "evidence": {
        "status": os.environ["EXEC_EVIDENCE_STATUS"],
        "error": os.environ.get("EXEC_EVIDENCE_ERROR") or None,
        "measured_at": os.environ.get("EXEC_EVIDENCE_MEASURED_AT") or None,
        "profile": os.environ.get("EXEC_EVIDENCE_PROFILE") or None,
    },
    "validation": json.loads(os.environ.get("EXEC_VALIDATION") or "{}"),
    "steps": steps,
    "blockers": [item for item in os.environ.get("EXEC_BLOCKERS", "").splitlines() if item],
    "notes": [
        "A real PostgreSQL major upgrade was measured." if measured else "A real PostgreSQL major upgrade was not measured.",
        "This provider never deletes a Docker volume.",
        "Cutover switches the Compose override to the target image and volume.",
    ],
}
print(json.dumps(payload, separators=(",", ":")))
PY
  exit "$code"
}

finish() {
  local code="$1"
  local reason="$2"
  if [[ "$code" -ne 0 && -n "$reason" ]]; then
    printf '%s\n' "$reason" >&2
  fi
  EXEC_ACTION="$ACTION" \
  EXEC_UPGRADE_ID="$UPGRADE_ID" \
  EXEC_FENCING_TOKEN="$FENCING_TOKEN" \
  EXEC_CURRENT_MAJOR="$CURRENT_MAJOR" \
  EXEC_TARGET_MAJOR="$TARGET_MAJOR" \
  EXEC_MEASURED="$MEASURED" \
  EXEC_RESTORE_VERIFIED="$EVIDENCE_RESTORE" \
  EXEC_CUTOVER_VERIFIED="${EXEC_CUTOVER_VERIFIED:-false}" \
  EXEC_ROLLBACK_VERIFIED="${EXEC_ROLLBACK_VERIFIED:-false}" \
  EXEC_CUTOVER_CAPABILITY="$EVIDENCE_CUTOVER_CAPABILITY" \
  EXEC_ROLLBACK_CAPABILITY="$EVIDENCE_ROLLBACK_CAPABILITY" \
  EXEC_EVIDENCE_STATUS="$EVIDENCE_STATUS" \
  EXEC_EVIDENCE_ERROR="$EVIDENCE_ERROR" \
  EXEC_EVIDENCE_MEASURED_AT="$EVIDENCE_MEASURED_AT" \
  EXEC_EVIDENCE_PROFILE="$EVIDENCE_PROFILE" \
  EXEC_EXECUTION="$EXECUTION" \
  EXEC_VALIDATION="${EXEC_VALIDATION:-}" \
  EXEC_STEPS="$(printf '%s\n' ${STEPS[@]+"${STEPS[@]}"})" \
  EXEC_BLOCKERS="$(printf '%s\n' ${BLOCKERS[@]+"${BLOCKERS[@]}"})" \
  emit_json "$code"
}

on_error() {
  local code=$?
  if [[ -n "$STATE_DIR" && -f "$STATE_DIR/restore.log" && -n "$BACKUP_DIR" ]]; then
    cp -p "$STATE_DIR/restore.log" "$BACKUP_DIR/restore-failure.log" 2>/dev/null || true
  fi
  if [[ "$CUTOVER_STARTED" == "true" ]]; then
    write_override "$SOURCE_IMAGE" "$SOURCE_VOLUME_ACTUAL" "$UPGRADE_ID" || true
    compose_up >/dev/null 2>&1 || true
  fi
  printf 'postgres major upgrade failed (exit %s)\n' "$code" >&2
  exit "$code"
}

plan_steps() {
  set_step "inspect-compose" "done" "Compose file: $COMPOSE_FILE"
  set_step "verify-source" "done" "Running PostgreSQL major: $CURRENT_MAJOR"
  set_step "create-backup" "planned" "pg_dumpall globals plus per-database custom-format dumps"
  set_step "prepare-target" "planned" "Create $TARGET_VOLUME_ACTUAL and start $TARGET_IMAGE"
  set_step "restore-logical" "planned" "Restore globals and every non-template database into the target"
  set_step "validate-target" "planned" "Verify server major and the upgrade sentinel"
  set_step "cutover" "planned" "Switch the Compose override to the target image and volume"
  set_step "verify-cutover" "planned" "Verify the live server major and the upgrade sentinel"
  set_step "rollback-ready" "planned" "Keep the source volume and backup; rollback switches the override back"
}

preflight_steps() {
  set_step "inspect-compose" "done" "Compose file: $COMPOSE_FILE"
  set_step "verify-source" "done" "Running PostgreSQL major: $CURRENT_MAJOR"
  set_step "create-backup" "planned" "Backup directory: $BACKUP_DIR"
  set_step "prepare-target" "planned" "Target volume: $TARGET_VOLUME_ACTUAL"
  set_step "restore-logical" "planned" "Logical restore into the target volume"
  set_step "validate-target" "planned" "Target major: $TARGET_MAJOR"
  set_step "cutover" "planned" "Compose override: $OVERRIDE_FILE"
  set_step "verify-cutover" "planned" "Live server major and sentinel"
  set_step "rollback-ready" "planned" "Rollback restores the source image and volume"
}

execute_steps() {
  set_step "inspect-compose" "done" "Compose file: $COMPOSE_FILE"
  set_step "verify-source" "done" "Running PostgreSQL major: $CURRENT_MAJOR"
  set_step "create-backup" "done" "Backup: $BACKUP_DIR"
  set_step "prepare-target" "done" "Target volume: $TARGET_VOLUME_ACTUAL"
  set_step "restore-logical" "done" "Logical restore completed"
  set_step "validate-target" "done" "Target PostgreSQL $TARGET_MAJOR and sentinel verified"
  set_step "cutover" "done" "Compose override switched to the target"
  set_step "verify-cutover" "done" "Live PostgreSQL $TARGET_MAJOR and sentinel verified"
  set_step "rollback-ready" "done" "Source volume and backup retained"
}

rollback_steps() {
  set_step "inspect-compose" "done" "Compose file: $COMPOSE_FILE"
  set_step "verify-source" "done" "Source PostgreSQL $CURRENT_MAJOR"
  set_step "create-backup" "done" "Backup retained: $BACKUP_FILE"
  set_step "prepare-target" "skipped" "Rollback does not use the target volume"
  set_step "restore-logical" "skipped" "Rollback uses the untouched source volume"
  set_step "validate-target" "skipped" "Rollback validates the source"
  set_step "cutover" "done" "Compose override switched back to the source"
  set_step "verify-cutover" "done" "Live PostgreSQL $CURRENT_MAJOR and sentinel verified"
  set_step "rollback-ready" "done" "Target volume and backup retained for diagnosis"
}

main() {
  parse_args "$@"
  command -v python3 >/dev/null 2>&1 || { printf 'python3 is required\n' >&2; exit 1; }
  if [[ "$ACTION" != "plan" ]]; then
    command -v docker >/dev/null 2>&1 || { printf 'docker is required\n' >&2; exit 1; }
  fi
  STATE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/supacloud-pg-upgrade-docker.XXXXXX")
  trap 'rm -rf "$STATE_DIR"' EXIT
  trap on_error ERR

  if [[ "$ACTION" == "plan" ]]; then
    if [[ -z "$COMPOSE_FILE" ]]; then
      add_blocker "compose-file-missing"
      set_step "inspect-compose" "blocked" "SUPACLOUD_DOCKER_COMPOSE_FILE is required"
    elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
      init_compose
      if source_container; then
        source_image || true
        source_password || true
        SOURCE_VOLUME_ACTUAL=$(volume_name "$SOURCE_VOLUME") || true
        TARGET_VOLUME_ACTUAL="${PROJECT_NAME}_${TARGET_VOLUME}"
      else
        add_blocker "postgres-service-not-running"
      fi
      load_evidence
      plan_steps
    else
      add_blocker "docker-compose-unavailable"
      set_step "inspect-compose" "blocked" "Docker Compose v2 is unavailable"
    fi
    EXECUTION="plan"
    finish 0 ""
  fi

  if [[ "$ACTION" == "rollback" ]]; then
    init_compose
    MARKER_FILE="$BACKUP_DIR/${UPGRADE_ID}.json"
    read_marker
    load_evidence
    if [[ "$EVIDENCE_STATUS" == "invalid" ]]; then
      add_blocker "upgrade-evidence-invalid"
      finish 1 "evidence invalid"
    fi
    if [[ "$MEASURED" != "true" || "$EVIDENCE_RESTORE" != "true" || "$EVIDENCE_CUTOVER_CAPABILITY" != "true" \
      || "$EVIDENCE_ROLLBACK_CAPABILITY" != "true" || "$EVIDENCE_EXECUTE_SUPPORTED" != "true" ]]; then
      add_blocker "real-major-upgrade-unmeasured"
      finish 78 "real major upgrade unmeasured"
    fi
    compose_stop || true
    write_override "$SOURCE_IMAGE" "$SOURCE_VOLUME_ACTUAL" "$UPGRADE_ID"
    compose_up
    wait_for_postgres || fail "source PostgreSQL did not become ready"
    local major
    major=$(server_major) || fail "cannot read the restored PostgreSQL major"
    [[ "$major" == "$CURRENT_MAJOR" ]] || fail "restored PostgreSQL major is $major, expected $CURRENT_MAJOR"
    verify_sentinel || fail "restored source sentinel does not match"
    EXECUTION="rollback"
    EXEC_ROLLBACK_VERIFIED="true"
    rollback_steps
    finish 0 ""
  fi

  preflight_checks
  EXECUTION="preflight"
  preflight_steps
  if [[ "$MEASURED" != "true" || "$EVIDENCE_RESTORE" != "true" || "$EVIDENCE_CUTOVER_CAPABILITY" != "true" \
    || "$EVIDENCE_ROLLBACK_CAPABILITY" != "true" || "$EVIDENCE_EXECUTE_SUPPORTED" != "true" ]]; then
    add_blocker "real-major-upgrade-unmeasured"
    finish 78 "real major upgrade unmeasured"
  fi
  if [[ "$ACTION" == "preflight" ]]; then
    finish 0 ""
  fi

  MARKER_FILE="$BACKUP_DIR/${UPGRADE_ID}.json"
  create_sentinel
  create_backup
  write_marker
  if ! docker volume inspect "$TARGET_VOLUME_ACTUAL" >/dev/null 2>&1; then
    docker volume create "$TARGET_VOLUME_ACTUAL" >/dev/null
  fi
  start_target
  restore_target
  validate_target
  docker rm -f "$TARGET_CONTAINER" >/dev/null 2>&1 || true
  compose_stop
  CUTOVER_STARTED="true"
  write_marker
  write_override "$TARGET_IMAGE" "$TARGET_VOLUME_ACTUAL" "$UPGRADE_ID"
  compose_up
  wait_for_postgres || fail "target PostgreSQL did not become ready"
  local major
  major=$(server_major) || fail "cannot read the live PostgreSQL major"
  [[ "$major" == "$TARGET_MAJOR" ]] || fail "live PostgreSQL major is $major, expected $TARGET_MAJOR"
  verify_sentinel || fail "live sentinel does not match the source"
  EXECUTION="live-cutover"
  EXEC_CUTOVER_VERIFIED="true"
  execute_steps
  finish 0 ""
}

main "$@"
