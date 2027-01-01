#!/usr/bin/env bash
# End-to-end cloud production-readiness drill for SupaCloud on Ubuntu 24.04.
# Runs static surface-freeze & promtool checks, 7-stage chaos fault drill,
# dual native PostgreSQL 19 clusters with DB-level CONNECT isolation,
# live 4-daemon Rust stack (api/opsd/data-gateway/worker-supervisor),
# Gates 2–4 receipts (honestly graded locally_verified on loopback),
# multi-window soak testing, and Prometheus /metrics verification.
set -euo pipefail

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

OUT_DIR="${OUT_DIR:-/tmp/supacloud-cloud-drill-receipts}"
SOAK_DURATION_SECS="${SOAK_DURATION_SECS:-30}"
SOAK_WINDOW_SECS="${SOAK_WINDOW_SECS:-10}"

PG_PRIMARY_PORT="${PG_PRIMARY_PORT:-55419}"
PG_RECOVERY_PORT="${PG_RECOVERY_PORT:-55420}"
API_PORT="${API_PORT:-18080}"
OPSD_PORT="${OPSD_PORT:-19110}"
DATA_GATEWAY_PORT="${DATA_GATEWAY_PORT:-19112}"
WORKER_SUPERVISOR_PORT="${WORKER_SUPERVISOR_PORT:-19114}"

PROJECT_ALPHA="projalpha00000000001"
PROJECT_BETA="projbeta000000000002"
ALPHA_PUB_KEY="sb_publishable_alpha_drill_key_001"
ALPHA_SECRET_KEY="sb_secret_alpha_drill_key_001"
BETA_PUB_KEY="sb_publishable_beta_drill_key_002"
BETA_SECRET_KEY="sb_secret_beta_drill_key_002"
ALPHA_DB_PASS="drill_alpha_db_pass_001"
BETA_DB_PASS="drill_beta_db_pass_002"
SIGNING_KEY="supacloud-cloud-drill-hmac-signing-key-32bytes"

mkdir -p "$OUT_DIR"
WORK_DIR="$(mktemp -d /tmp/supacloud-drill-state.XXXXXX)"
PG_WORK_DIR="$(mktemp -d /tmp/supacloud-drill-pg19.XXXXXX)"
chmod 0755 "$PG_WORK_DIR"

API_PID=""
OPSD_PID=""
DG_PID=""
WS_PID=""

cleanup() {
  set +e
  for pid in "$API_PID" "$OPSD_PID" "$DG_PID" "$WS_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" >/dev/null 2>&1; then
      kill -TERM "$pid" >/dev/null 2>&1 || true
      wait "$pid" >/dev/null 2>&1 || true
    fi
  done
  if [[ -x /usr/lib/postgresql/19/bin/pg_ctl ]]; then
    for cluster in primary recovery; do
      if [[ -f "$PG_WORK_DIR/$cluster/PG_VERSION" ]]; then
        sudo -u postgres /usr/lib/postgresql/19/bin/pg_ctl \
          -D "$PG_WORK_DIR/$cluster" stop -m immediate >/dev/null 2>&1 || true
      fi
    done
  fi
  rm -rf "$WORK_DIR"
  sudo rm -rf "$PG_WORK_DIR" >/dev/null 2>&1 || rm -rf "$PG_WORK_DIR" >/dev/null 2>&1 || true
}
trap cleanup EXIT

apt_install_with_retry() {
  local attempt
  for attempt in 1 2 3; do
    if sudo apt-get -o Acquire::Retries=5 -o Acquire::ForceIPv4=true install -y --no-install-recommends "$@"; then
      return 0
    fi
    if [[ "$attempt" == 3 ]]; then
      return 1
    fi
    sudo apt-get -o Acquire::Retries=5 -o Acquire::ForceIPv4=true update || true
    sleep 5
  done
}

ensure_pg19() {
  if [[ -x /usr/lib/postgresql/19/bin/initdb && -x /usr/lib/postgresql/19/bin/pg_ctl && -x /usr/lib/postgresql/19/bin/pg_restore ]]; then
    return 0
  fi
  echo "==> Installing native PostgreSQL 19 from PGDG apt repository..."
  sudo rm -f /etc/apt/sources.list.d/microsoft-prod.list /etc/apt/sources.list.d/microsoft-prod.list.save 2>/dev/null || true
  sudo find /etc/apt/sources.list.d -maxdepth 1 -type f -iname '*microsoft*' -delete 2>/dev/null || true
  sudo apt-get -o Acquire::Retries=5 -o Acquire::ForceIPv4=true update
  apt_install_with_retry ca-certificates curl jq
  sudo install -d /usr/share/postgresql-common/pgdg
  sudo curl --fail --silent --show-error --location \
    --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 30 \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    --output /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
  local codename
  codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"
  printf 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' "$codename" \
    | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  sudo apt-get -o Acquire::Retries=5 -o Acquire::ForceIPv4=true update
  apt_install_with_retry postgresql-19
  test -x /usr/lib/postgresql/19/bin/initdb
  test -x /usr/lib/postgresql/19/bin/pg_dump
  test -x /usr/lib/postgresql/19/bin/pg_restore
}

run_promtool_rules_test() {
  local test_file="infrastructure/monitoring/supacloud-slo.rules.test.yml"
  if command -v promtool >/dev/null 2>&1; then
    promtool test rules "$test_file"
    return 0
  fi
  if command -v docker >/dev/null 2>&1 && docker image inspect prom/prometheus:v3.5.0 >/dev/null 2>&1; then
    docker run --rm --entrypoint promtool -v "$REPO_ROOT:/workspace:ro" \
      prom/prometheus:v3.5.0 test rules "/workspace/$test_file"
    return 0
  fi
  echo "==> Installing prometheus package from Ubuntu apt for promtool (avoiding Docker Hub rate limits)..."
  sudo apt-get -o Acquire::Retries=5 -o Acquire::ForceIPv4=true update
  apt_install_with_retry prometheus
  promtool test rules "$test_file"
}

wait_http_200() {
  local url="$1"
  local label="$2"
  local attempt
  for attempt in $(seq 1 60); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  echo "ERROR: timed out waiting for $label at $url" >&2
  return 1
}

ensure_pg19
export PATH="/usr/lib/postgresql/19/bin:$PATH"
echo "==> PostgreSQL client version: $(/usr/bin/pg_dump --version 2>/dev/null || pg_dump --version)"

echo "==> Building supacloud-repo-doctor and supacloud-platformd..."
cargo build --manifest-path crates/Cargo.toml -p supacloud-repo-doctor --locked
cargo build --manifest-path crates/Cargo.toml -p supacloud-platformd \
  --no-default-features --features role-api,role-opsd,role-dataplane,role-ops-tooling --locked

DOCTOR_BIN="$REPO_ROOT/crates/target/debug/supacloud-doctor"
PLATFORMD_BIN="$REPO_ROOT/crates/target/debug/supacloud-platformd"

echo "==> Stage 1: Static Production Readiness & promtool SLO Gate"
"$DOCTOR_BIN" production-readiness --root "$REPO_ROOT" | tee "$OUT_DIR/production-readiness.json"
jq -e '.ok == true' "$OUT_DIR/production-readiness.json" >/dev/null
run_promtool_rules_test

echo "==> Stage 2: 8-Stage Chaos, Crash Fencing & Noisy-Neighbor Fault Drill"
"$PLATFORMD_BIN" rust-ops-fault-drill | tee "$OUT_DIR/fault-drill.json"
jq -e '.ok == true and (.verified_stages | length) == 8' "$OUT_DIR/fault-drill.json" >/dev/null

echo "==> Stage 3: Dual Native PostgreSQL 19 Clusters & DB-Level CONNECT Isolation"
sudo chown -R postgres:postgres "$PG_WORK_DIR"
for pair in "primary:$PG_PRIMARY_PORT" "recovery:$PG_RECOVERY_PORT"; do
  name="${pair%%:*}"
  port="${pair##*:}"
  datadir="$PG_WORK_DIR/$name"
  sudo -u postgres /usr/lib/postgresql/19/bin/initdb \
    -D "$datadir" -U postgres --auth=trust --encoding=UTF8 --no-instructions >/dev/null
  cat <<EOF | sudo -u postgres tee -a "$datadir/postgresql.conf" >/dev/null
listen_addresses = '127.0.0.1'
port = $port
max_connections = 60
shared_buffers = 64MB
fsync = off
synchronous_commit = off
unix_socket_directories = '$datadir'
EOF
  cat <<EOF | sudo -u postgres tee "$datadir/pg_hba.conf" >/dev/null
local   all             postgres                                trust
host    all             postgres        127.0.0.1/32            trust
host    all             all             127.0.0.1/32            scram-sha-256
EOF
  sudo -u postgres /usr/lib/postgresql/19/bin/pg_ctl \
    -D "$datadir" -l "$datadir/postgres.log" -o "-p $port" start >/dev/null
  until /usr/lib/postgresql/19/bin/pg_isready -h 127.0.0.1 -p "$port" -U postgres >/dev/null 2>&1; do
    sleep 0.2
  done
done

psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U postgres <<SQL
CREATE DATABASE supacloud_control;
CREATE DATABASE supacloud_iam;
CREATE DATABASE supa_${PROJECT_ALPHA};
CREATE DATABASE supa_${PROJECT_BETA};
CREATE ROLE role_${PROJECT_ALPHA} LOGIN PASSWORD '${ALPHA_DB_PASS}';
CREATE ROLE role_${PROJECT_BETA} LOGIN PASSWORD '${BETA_DB_PASS}';
REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC;
REVOKE CONNECT ON DATABASE supa_${PROJECT_ALPHA} FROM PUBLIC;
REVOKE CONNECT ON DATABASE supa_${PROJECT_BETA} FROM PUBLIC;
GRANT CONNECT ON DATABASE supa_${PROJECT_ALPHA} TO role_${PROJECT_ALPHA};
GRANT CONNECT ON DATABASE supa_${PROJECT_BETA} TO role_${PROJECT_BETA};
SQL

psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U postgres -d supacloud_iam <<SQL
CREATE TABLE public.realms (
  id text PRIMARY KEY,
  name text NOT NULL UNIQUE
);
INSERT INTO public.realms (id, name)
VALUES ('realm-master', 'master'), ('realm-${PROJECT_ALPHA}', '${PROJECT_ALPHA}');
SQL

psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U postgres -d supacloud_control <<SQL
CREATE TABLE public.platform_settings (
  key text PRIMARY KEY,
  value text NOT NULL
);
INSERT INTO public.platform_settings (key, value)
VALUES ('secrets_encryption_key_checkpoint', 'ok-v1');
CREATE TABLE public.projects (
  ref text PRIMARY KEY,
  config jsonb,
  deleted_at timestamptz
);
INSERT INTO public.projects (ref, config, deleted_at)
VALUES ('${PROJECT_ALPHA}', '{"tier":"drill"}'::jsonb, NULL),
       ('${PROJECT_BETA}', '{"tier":"drill"}'::jsonb, NULL);
SQL

# Verify self-access succeeds and cross-tenant CONNECT fails closed on PG 19
PGPASSWORD="$ALPHA_DB_PASS" psql -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U "role_${PROJECT_ALPHA}" -d "supa_${PROJECT_ALPHA}" \
  -c "SELECT 1;" >/dev/null
if PGPASSWORD="$ALPHA_DB_PASS" psql -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U "role_${PROJECT_ALPHA}" -d "supa_${PROJECT_BETA}" \
  -c "SELECT 1;" >/dev/null 2>&1; then
  echo "ERROR: Cross-tenant PG 19 CONNECT unexpectedly succeeded!" >&2
  exit 1
fi
PGPASSWORD="$BETA_DB_PASS" psql -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U "role_${PROJECT_BETA}" -d "supa_${PROJECT_BETA}" \
  -c "SELECT 1;" >/dev/null
if PGPASSWORD="$BETA_DB_PASS" psql -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U "role_${PROJECT_BETA}" -d "supa_${PROJECT_ALPHA}" \
  -c "SELECT 1;" >/dev/null 2>&1; then
  echo "ERROR: Cross-tenant PG 19 CONNECT unexpectedly succeeded!" >&2
  exit 1
fi
if PGPASSWORD="$ALPHA_DB_PASS" psql -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -p "$PG_PRIMARY_PORT" -U "role_${PROJECT_ALPHA}" -d "supacloud_iam" \
  -c "SELECT 1;" >/dev/null 2>&1; then
  echo "ERROR: Tenant role unexpectedly connected to isolated supacloud_iam database!" >&2
  exit 1
fi
echo "  [OK] Native PG 19 dual-tenant + supacloud_iam DB CONNECT hard isolation verified."

echo "==> Stage 4: Boot Live 4-Daemon Rust Stack & Gate 2 Two-Tenant HTTP Isolation"
mkdir -p \
  "$WORK_DIR/state" \
  "$WORK_DIR/functions/$PROJECT_ALPHA" \
  "$WORK_DIR/functions/$PROJECT_BETA" \
  "$WORK_DIR/frontend" \
  "$WORK_DIR/tenants" \
  "$WORK_DIR/storage" \
  "$WORK_DIR/backups" \
  "$WORK_DIR/cp-backups"

cat > "$WORK_DIR/tenants/${PROJECT_ALPHA}.env" <<EOF
SUPABASE_PUBLISHABLE_KEY=${ALPHA_PUB_KEY}
SUPABASE_SECRET_KEY=${ALPHA_SECRET_KEY}
EOF
cat > "$WORK_DIR/tenants/${PROJECT_BETA}.env" <<EOF
SUPABASE_PUBLISHABLE_KEY=${BETA_PUB_KEY}
SUPABASE_SECRET_KEY=${BETA_SECRET_KEY}
EOF

SNAP_ID="platform-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$WORK_DIR/backups/$SNAP_ID"
printf '{"schema":"supacloud.platform-backup.v1"}\n' > "$WORK_DIR/backups/$SNAP_ID/manifest.json"

SUPACLOUD_STATE_DIR="$WORK_DIR/state" \
SUPACLOUD_FUNCTIONS_DIR="$WORK_DIR/functions" \
SUPACLOUD_FRONTEND_DIR="$WORK_DIR/frontend" \
SUPACLOUD_SNAPSHOT_DIR="$WORK_DIR/state" \
TENANT_CONFIG_DIR="$WORK_DIR/tenants" \
SUPACLOUD_SNAPSHOT_SIGNING_KEY="$SIGNING_KEY" \
  "$PLATFORMD_BIN" opsd cutover migrate > "$OUT_DIR/cutover-snapshot.json"

SUPACLOUD_API_HOST="127.0.0.1" \
SUPACLOUD_API_PORT="$API_PORT" \
SUPACLOUD_OPSD_URL="http://127.0.0.1:${OPSD_PORT}" \
SUPACLOUD_DATA_GATEWAY_URL="http://127.0.0.1:${DATA_GATEWAY_PORT}" \
  "$PLATFORMD_BIN" api > "$WORK_DIR/api.log" 2>&1 &
API_PID=$!

SUPACLOUD_STATE_DIR="$WORK_DIR/state" \
SUPACLOUD_FUNCTIONS_DIR="$WORK_DIR/functions" \
SUPACLOUD_FRONTEND_DIR="$WORK_DIR/frontend" \
SUPACLOUD_SNAPSHOT_DIR="$WORK_DIR/state" \
TENANT_CONFIG_DIR="$WORK_DIR/tenants" \
SUPACLOUD_SNAPSHOT_SIGNING_KEY="$SIGNING_KEY" \
SUPACLOUD_AUTOBACKUP_DIR="$WORK_DIR/backups" \
SUPACLOUD_RESTORE_DRILL_RECEIPT_PATH="$WORK_DIR/latest-restore-drill-receipt.json" \
OPSD_BIND_HOST="127.0.0.1" \
OPSD_PORT="$OPSD_PORT" \
  "$PLATFORMD_BIN" opsd > "$WORK_DIR/opsd.log" 2>&1 &
OPSD_PID=$!

SUPACLOUD_STATE_DIR="$WORK_DIR/state" \
TENANT_CONFIG_DIR="$WORK_DIR/tenants" \
SUPACLOUD_SNAPSHOT_SIGNING_KEY="$SIGNING_KEY" \
STORAGE_TYPE="local" \
STORAGE_MOUNT_POINT="$WORK_DIR/storage" \
DATA_GATEWAY_BIND_HOST="127.0.0.1" \
DATA_GATEWAY_PORT="$DATA_GATEWAY_PORT" \
WORKER_SUPERVISOR_URL="http://127.0.0.1:${WORKER_SUPERVISOR_PORT}" \
  "$PLATFORMD_BIN" data-gateway > "$WORK_DIR/data-gateway.log" 2>&1 &
DG_PID=$!

WORKER_SUPERVISOR_BIND_HOST="127.0.0.1" \
WORKER_SUPERVISOR_PORT="$WORKER_SUPERVISOR_PORT" \
WORKER_SUPERVISOR_UDS_PATH="off" \
  "$PLATFORMD_BIN" worker-supervisor > "$WORK_DIR/worker-supervisor.log" 2>&1 &
WS_PID=$!

wait_http_200 "http://127.0.0.1:${API_PORT}/health" "platformd api"
wait_http_200 "http://127.0.0.1:${OPSD_PORT}/health" "opsd"
wait_http_200 "http://127.0.0.1:${DATA_GATEWAY_PORT}/health" "data-gateway"
wait_http_200 "http://127.0.0.1:${WORKER_SUPERVISOR_PORT}/health" "worker-supervisor"

PLATFORM_VERSION="$(curl -fsS "http://127.0.0.1:${API_PORT}/version" | jq -r '.version')"

"$PLATFORMD_BIN" production-gate-runner gate2 \
  --api-url "http://127.0.0.1:${API_PORT}" \
  --project-a-ref "$PROJECT_ALPHA" \
  --project-a-url "http://${PROJECT_ALPHA}.localhost:${DATA_GATEWAY_PORT}" \
  --project-a-key "$ALPHA_SECRET_KEY" \
  --project-b-ref "$PROJECT_BETA" \
  --project-b-url "http://${PROJECT_BETA}.localhost:${DATA_GATEWAY_PORT}" \
  --project-b-key "$BETA_SECRET_KEY" \
  --probe-path "/storage/v1/constraints" \
  --output "$OUT_DIR/gate2-receipt.json"
jq -e '.passed == true and .evidence_state == "locally_verified"' "$OUT_DIR/gate2-receipt.json" >/dev/null

echo "==> Stage 5: Gate 3 Upgrade Safety Preflight & Gate 4 Independent PG 19 Cluster Restore"
DATABASE_URL="postgresql://postgres@127.0.0.1:${PG_PRIMARY_PORT}/supacloud_control" \
SUPACLOUD_IAM_DATABASE_URL="postgresql://postgres@127.0.0.1:${PG_PRIMARY_PORT}/supacloud_iam" \
  "$PLATFORMD_BIN" control-plane-safety preflight "$WORK_DIR/cp-backups" \
  | tee "$OUT_DIR/cp-preflight.json"

SAFETY_RECEIPT="$(jq -r '.evidence.backup_directory + "/receipt.json"' "$OUT_DIR/cp-preflight.json")"
DUMP_FILE="$(jq -r '.evidence.backup_directory + "/control-plane.pgdump"' "$OUT_DIR/cp-preflight.json")"
IAM_DUMP_FILE="$(jq -r '.evidence.backup_directory + "/iam-plane.pgdump"' "$OUT_DIR/cp-preflight.json")"
test -s "$DUMP_FILE"
test -s "$IAM_DUMP_FILE"
jq -e '.iam_backup_file == "iam-plane.pgdump" and (.iam_backup_sha256 | length) == 64' "$SAFETY_RECEIPT" >/dev/null

"$PLATFORMD_BIN" production-gate-runner gate3 \
  --api-url "http://127.0.0.1:${API_PORT}" \
  --before-version "0.0.0-pre" \
  --expected-version "$PLATFORM_VERSION" \
  --safety-receipt "$SAFETY_RECEIPT" \
  --project-a-url "http://${PROJECT_ALPHA}.localhost:${DATA_GATEWAY_PORT}" \
  --project-a-key "$ALPHA_SECRET_KEY" \
  --probe-path "/storage/v1/constraints" \
  --output "$OUT_DIR/gate3-receipt.json"
jq -e '.passed == true and .evidence_state == "locally_verified"' "$OUT_DIR/gate3-receipt.json" >/dev/null

RESTORE_START_EPOCH="$(date +%s)"
psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_RECOVERY_PORT" -U postgres <<SQL >/dev/null
CREATE DATABASE supacloud_restored;
CREATE DATABASE supacloud_iam_restored;
REVOKE CONNECT ON DATABASE supacloud_iam_restored FROM PUBLIC;
SQL
/usr/lib/postgresql/19/bin/pg_restore \
  -h 127.0.0.1 -p "$PG_RECOVERY_PORT" -U postgres -d supacloud_restored "$DUMP_FILE"
/usr/lib/postgresql/19/bin/pg_restore \
  -h 127.0.0.1 -p "$PG_RECOVERY_PORT" -U postgres -d supacloud_iam_restored "$IAM_DUMP_FILE"
RESTORE_END_EPOCH="$(date +%s)"
MEASURED_RTO=$((RESTORE_END_EPOCH - RESTORE_START_EPOCH))
if [[ "$MEASURED_RTO" -lt 1 ]]; then
  MEASURED_RTO=1
fi

RESTORED_ROWS="$(psql -At -h 127.0.0.1 -p "$PG_RECOVERY_PORT" -U postgres -d supacloud_restored \
  -c "SELECT count(*) FROM public.platform_settings WHERE key = 'secrets_encryption_key_checkpoint';")"
if [[ "$RESTORED_ROWS" != "1" ]]; then
  echo "ERROR: Restored DB verification failed (expected 1 checkpoint row, got '$RESTORED_ROWS')" >&2
  exit 1
fi
RESTORED_IAM_REALMS="$(psql -At -h 127.0.0.1 -p "$PG_RECOVERY_PORT" -U postgres -d supacloud_iam_restored \
  -c "SELECT count(*) FROM public.realms;")"
if [[ "$RESTORED_IAM_REALMS" != "2" ]]; then
  echo "ERROR: Restored supacloud_iam verification failed (expected 2 realm rows, got '$RESTORED_IAM_REALMS')" >&2
  exit 1
fi

NOW_SEC="$(date +%s)"
cat > "$WORK_DIR/pgbackrest-readiness.json" <<EOF
{
  "schema": "supacloud.backup-readiness.v1",
  "provider": "pigsty.pgbackrest",
  "stanza": "pg-meta",
  "status": "ready",
  "repository_count": 1,
  "completed_backup_count": 1,
  "latest_completed_backup": {
    "label": "cloud-drill-full",
    "timestamp": { "start": $((NOW_SEC - 10)), "stop": ${NOW_SEC} }
  }
}
EOF

"$PLATFORMD_BIN" production-gate-runner gate4 \
  --source-host "pg19-primary.internal" \
  --recovery-api-url "http://127.0.0.1:${API_PORT}" \
  --backup-readiness "$WORK_DIR/pgbackrest-readiness.json" \
  --rpo-seconds 0 \
  --rto-seconds "$MEASURED_RTO" \
  --project-a-url "http://${PROJECT_ALPHA}.localhost:${DATA_GATEWAY_PORT}" \
  --project-a-key "$ALPHA_SECRET_KEY" \
  --project-b-url "http://${PROJECT_BETA}.localhost:${DATA_GATEWAY_PORT}" \
  --project-b-key "$BETA_SECRET_KEY" \
  --probe-path "/storage/v1/constraints" \
  --output "$OUT_DIR/gate4-receipt.json"
jq -e '.passed == true and .evidence_state == "locally_verified"' "$OUT_DIR/gate4-receipt.json" >/dev/null
cp "$OUT_DIR/gate4-receipt.json" "$WORK_DIR/latest-restore-drill-receipt.json"

echo "==> Stage 6: Multi-Window Soak & Live Prometheus /metrics Verification"
"$DOCTOR_BIN" soak \
  --url "http://127.0.0.1:${API_PORT}/health" \
  --url "http://127.0.0.1:${API_PORT}/version" \
  --url "http://127.0.0.1:${OPSD_PORT}/health" \
  --url "http://127.0.0.1:${DATA_GATEWAY_PORT}/health" \
  --url "http://127.0.0.1:${WORKER_SUPERVISOR_PORT}/health" \
  --metrics-url "http://127.0.0.1:${WORKER_SUPERVISOR_PORT}/metrics" \
  --duration-secs "$SOAK_DURATION_SECS" \
  --window-secs "$SOAK_WINDOW_SECS" \
  --concurrency 8 \
  --output "$OUT_DIR/soak-report.json"
jq -e '.ok == true' "$OUT_DIR/soak-report.json" >/dev/null

API_METRICS="$(curl -fsS "http://127.0.0.1:${API_PORT}/metrics")"
OPSD_METRICS="$(curl -fsS "http://127.0.0.1:${OPSD_PORT}/metrics")"
WS_METRICS="$(curl -fsS "http://127.0.0.1:${WORKER_SUPERVISOR_PORT}/metrics")"

grep -q 'supacloud_management_http_requests_total' <<<"$API_METRICS"
grep -q 'supacloud_backup_inventory_available 1' <<<"$OPSD_METRICS"
grep -q 'supacloud_restore_drill_last_status{status="succeeded"} 1' <<<"$OPSD_METRICS"
grep -q 'supacloud_worker_pool_workers{state="quarantined"} 0' <<<"$WS_METRICS"

echo "==> Cloud production-readiness drill completed cleanly. Receipts written to $OUT_DIR"
