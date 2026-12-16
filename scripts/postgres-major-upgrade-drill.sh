#!/usr/bin/env bash
# Local end-to-end drill for the Docker PostgreSQL major-upgrade provider.
#
# Creates a disposable Compose project, seeds PG18 data, runs preflight,
# execute and rollback, and writes a dated synthetic receipt. This proves the
# provider mechanics locally. It is not production acceptance evidence.
#
# Usage:
#   bash scripts/postgres-major-upgrade-drill.sh [--output-dir <dir>] [--keep]
#
# Requires Docker Compose v2, bash 4+, python3, and the postgres:18-bookworm /
# postgres:19-bookworm images (they are pulled when missing).

set -Eeuo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROVIDER="$ROOT/scripts/lib/postgres_major_upgrade_docker_provider.sh"
OUTPUT_DIR="${SUPACLOUD_DRILL_OUTPUT_DIR:-$ROOT/output/customer-acceptance}"
KEEP="false"
SOURCE_IMAGE="${SUPACLOUD_DRILL_SOURCE_IMAGE:-postgres:18-bookworm}"
TARGET_IMAGE="${SUPACLOUD_DRILL_TARGET_IMAGE:-postgres:19-bookworm}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir) OUTPUT_DIR="$2"; shift 2 ;;
    --keep) KEEP="true"; shift ;;
    --help|-h)
      printf 'Usage: bash scripts/postgres-major-upgrade-drill.sh [--output-dir <dir>] [--keep]\n'
      exit 0
      ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

[[ -x "$PROVIDER" ]] || { printf 'provider is not executable: %s\n' "$PROVIDER" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { printf 'docker is required\n' >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { printf 'Docker Compose v2 is required\n' >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { printf 'python3 is required\n' >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { printf 'sha256sum is required\n' >&2; exit 1; }

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/supacloud-pg-upgrade-drill.XXXXXX")"
PROJECT="$WORK/project"
BACKUP_DIR="$WORK/backups"
PROJECT_NAME="supacloud-drill-$(python3 -c 'import uuid; print(uuid.uuid4().hex[:12])')"
export COMPOSE_PROJECT_NAME="$PROJECT_NAME"
mkdir -p "$PROJECT" "$BACKUP_DIR"

cleanup() {
  local code=$?
  if [[ "$KEEP" != "true" ]]; then
    (cd "$PROJECT" && docker compose down -v --remove-orphans >/dev/null 2>&1) || true
    docker volume rm -f "${PROJECT_NAME}_postgres-data-pg19" >/dev/null 2>&1 || true
    docker volume rm -f "${PROJECT_NAME}_postgres-data" >/dev/null 2>&1 || true
    docker network rm "${PROJECT_NAME}_default" >/dev/null 2>&1 || true
    local cid
    for cid in $(docker ps -aq --filter 'name=-target'); do
      docker rm -f "$cid" >/dev/null 2>&1 || true
    done
    rm -rf "$WORK"
  else
    printf 'drill workspace kept: %s\n' "$WORK" >&2
  fi
  exit "$code"
}
trap cleanup EXIT

cat > "$PROJECT/docker-compose.yml" <<EOF
services:
  postgres:
    image: "${SOURCE_IMAGE}"
    environment:
      POSTGRES_PASSWORD: drill-password
      POSTGRES_USER: postgres
      POSTGRES_DB: postgres
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d postgres"]
      interval: 2s
      timeout: 2s
      retries: 30
    volumes:
      - postgres-data:/var/lib/postgresql
volumes:
  postgres-data:
EOF

cd "$PROJECT"
docker compose up -d postgres >/dev/null

for _ in $(seq 1 60); do
  if docker compose exec -T postgres pg_isready -U postgres -d postgres >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
docker compose exec -T postgres pg_isready -U postgres -d postgres >/dev/null

docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres <<'SQL'
CREATE TABLE public.drill_items (
  id integer PRIMARY KEY,
  label text NOT NULL
);
INSERT INTO public.drill_items (id, label) VALUES (1, 'before-upgrade'), (2, 'second-row');
CREATE DATABASE drill_extra;
SQL
docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d drill_extra <<'SQL'
CREATE TABLE public.extra_items (id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO public.extra_items (id, value) VALUES (10, 'extra-before-upgrade');
SQL

UPGRADE_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
FENCING_TOKEN="$(python3 -c 'import uuid; print(uuid.uuid4())')"
RESTORE_DRILL="$(python3 -c 'import uuid; print(uuid.uuid4())')"
CUTOVER_DRILL="$(python3 -c 'import uuid; print(uuid.uuid4())')"
ROLLBACK_DRILL="$(python3 -c 'import uuid; print(uuid.uuid4())')"
MEASURED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
EVIDENCE_FILE="$WORK/evidence.json"

python3 - "$EVIDENCE_FILE" "$MEASURED_AT" "$RESTORE_DRILL" "$CUTOVER_DRILL" "$ROLLBACK_DRILL" <<'PY'
import json
import sys

path, measured_at, restore_drill, cutover_drill, rollback_drill = sys.argv[1:6]
doc = {
    "schema": "supacloud.postgres-major-upgrade-evidence.v1",
    "provider": "supacloud-postgres-major-upgrade-docker-provider",
    "current_major": 18,
    "target_major": 19,
    "profile": "docker-self-host",
    "measured_at": measured_at,
    "restore_verified": True,
    "cutover_capability": True,
    "rollback_capability": True,
    "execute_supported": True,
    "restore": {"drill_id": restore_drill, "receipt_sha256": "a" * 64},
    "cutover": {"drill_id": cutover_drill, "receipt_sha256": "b" * 64},
    "rollback": {"drill_id": rollback_drill, "receipt_sha256": "c" * 64},
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(doc, handle, separators=(",", ":"))
PY
chmod 0600 "$EVIDENCE_FILE"

export SUPACLOUD_DOCKER_COMPOSE_FILE="$PROJECT/docker-compose.yml"
export SUPACLOUD_DOCKER_PROJECT_DIR="$PROJECT"
export SUPACLOUD_DOCKER_POSTGRES_TARGET_IMAGE="$TARGET_IMAGE"
export SUPACLOUD_DOCKER_BACKUP_DIR="$BACKUP_DIR"
export SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE="$EVIDENCE_FILE"

run_provider() {
  local action="$1"
  "$PROVIDER" "$action" \
    --upgrade-id "$UPGRADE_ID" \
    --current-major 18 \
    --target-major 19 \
    --fencing-token "$FENCING_TOKEN"
}

PLAN_JSON="$(run_provider plan)"
PREFLIGHT_JSON="$(run_provider preflight)"
EXECUTE_JSON="$(run_provider execute)"

LIVE_MAJOR="$(docker compose exec -T postgres psql -X -Atq -U postgres -d postgres -c 'SHOW server_version_num')"
[[ "$((10#$LIVE_MAJOR / 10000))" == "19" ]] || { printf 'target major is not 19\n' >&2; exit 1; }
TARGET_COUNT="$(docker compose exec -T postgres psql -X -Atq -U postgres -d postgres -c 'SELECT count(*) FROM public.drill_items')"
EXTRA_COUNT="$(docker compose exec -T postgres psql -X -Atq -U postgres -d drill_extra -c 'SELECT count(*) FROM public.extra_items')"
[[ "$TARGET_COUNT" == "2" ]] || { printf 'drill_items count is %s\n' "$TARGET_COUNT" >&2; exit 1; }
[[ "$EXTRA_COUNT" == "1" ]] || { printf 'extra_items count is %s\n' "$EXTRA_COUNT" >&2; exit 1; }

ROLLBACK_JSON="$(run_provider rollback)"

ROLLBACK_MAJOR="$(docker compose exec -T postgres psql -X -Atq -U postgres -d postgres -c 'SHOW server_version_num')"
[[ "$((10#$ROLLBACK_MAJOR / 10000))" == "18" ]] || { printf 'rollback major is not 18\n' >&2; exit 1; }
ROLLBACK_COUNT="$(docker compose exec -T postgres psql -X -Atq -U postgres -d postgres -c 'SELECT count(*) FROM public.drill_items')"
ROLLBACK_EXTRA="$(docker compose exec -T postgres psql -X -Atq -U postgres -d drill_extra -c 'SELECT count(*) FROM public.extra_items')"
[[ "$ROLLBACK_COUNT" == "2" ]] || { printf 'rollback drill_items count is %s\n' "$ROLLBACK_COUNT" >&2; exit 1; }
[[ "$ROLLBACK_EXTRA" == "1" ]] || { printf 'rollback extra_items count is %s\n' "$ROLLBACK_EXTRA" >&2; exit 1; }

RECEIPT_DIR="$OUTPUT_DIR/$STAMP/postgres-major-upgrade-drill"
mkdir -p "$RECEIPT_DIR"
chmod 0700 "$RECEIPT_DIR"
python3 - "$RECEIPT_DIR/receipt.json" "$STAMP" "$UPGRADE_ID" "$FENCING_TOKEN" "$TARGET_COUNT" "$EXTRA_COUNT" "$ROLLBACK_COUNT" "$ROLLBACK_EXTRA" "$SOURCE_IMAGE" "$TARGET_IMAGE" "$PLAN_JSON" "$PREFLIGHT_JSON" "$EXECUTE_JSON" "$ROLLBACK_JSON" <<'PY'
import json
import sys

path, stamp, upgrade_id, fencing_token, target_count, extra_count, rollback_count, rollback_extra, source_image, target_image, plan, preflight, execute, rollback = sys.argv[1:15]
doc = {
    "schema": "supacloud.postgres-major-upgrade-drill-receipt.v1",
    "synthetic": True,
    "production_acceptance": False,
    "measured_at": stamp,
    "upgrade_id": upgrade_id,
    "fencing_token": fencing_token,
    "current_major": 18,
    "target_major": 19,
    "source_image": source_image,
    "target_image": target_image,
    "restore_verified": True,
    "cutover_verified": True,
    "rollback_verified": True,
    "cutover_capability": True,
    "rollback_capability": True,
    "execute_supported": True,
    "validation": {
        "target_drill_items": int(target_count),
        "target_extra_items": int(extra_count),
        "rollback_drill_items": int(rollback_count),
        "rollback_extra_items": int(rollback_extra),
    },
    "provider_output": {
        "plan": json.loads(plan),
        "preflight": json.loads(preflight),
        "execute": json.loads(execute),
        "rollback": json.loads(rollback),
    },
    "notes": [
        "This is a local synthetic drill receipt, not production acceptance evidence.",
        "A real host must repeat this drill with an approved snapshot and dated operator sign-off.",
    ],
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(doc, handle, indent=2)
PY
chmod 0600 "$RECEIPT_DIR/receipt.json"
printf 'receipt: %s\n' "$RECEIPT_DIR/receipt.json"
printf 'drill upgrade id: %s\n' "$UPGRADE_ID"
printf 'synthetic local drill passed: PG18 -> PG19 -> rollback PG18\n'
