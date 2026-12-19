#!/bin/bash
# One development container. Self-host stays a multi-service Compose stack.
set -euo pipefail

pids=()
stopping=0

log() {
  printf '%s %s\n' "[supacloud-dev]" "$*"
}

shutdown() {
  local status="$1"
  if [ "$stopping" -eq 1 ]; then
    return
  fi
  stopping=1
  trap - TERM INT ERR
  for pid in "${pids[@]}"; do
    kill -TERM "$pid" 2>/dev/null || true
  done
  wait || true
  exit "$status"
}

trap 'shutdown 0' TERM INT
trap 'status=$?; shutdown "$status"' ERR

start_detached() {
  local name="$1"
  shift
  (
    unset SUPAOAUTH_BFF_SIGNING_SECRET
    unset LEGACY_SECRETS_ENCRYPTION_KEY
    log "starting ${name}"
    exec "$@"
  ) &
  pids+=("$!")
}

start_in() {
  local name="$1"
  local dir="$2"
  shift 2
  (
    unset SUPAOAUTH_BFF_SIGNING_SECRET
    unset LEGACY_SECRETS_ENCRYPTION_KEY
    cd "$dir"
    log "starting ${name}"
    exec "$@"
  ) &
  pids+=("$!")
}

wait_for_postgres() {
  local attempt
  for attempt in $(seq 1 90); do
    if pg_isready -h postgres -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  log "timed out waiting for postgres"
  return 1
}

wait_for_http() {
  local name="$1"
  local url="$2"
  local attempt
  for attempt in $(seq 1 90); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  log "timed out waiting for ${name}"
  return 1
}

start_detached postgres docker-entrypoint.sh postgres
wait_for_postgres

start_detached victorialogs /usr/local/bin/victoria-logs-prod \
  -storageDataPath=/victoria-logs-data \
  -retentionPeriod="${VICTORIALOGS_RETENTION:-7d}" \
  -httpListenAddr=:9428

start_detached edge-gateway /usr/local/bin/supacloud-edge-gateway -c /etc/supacloud/pingap/pingap.toml --admin 127.0.0.1:2019
wait_for_http edge-gateway "http://127.0.0.1:2019/health"

start_detached data-gateway env \
  DATA_GATEWAY_BIND_HOST="${DATA_GATEWAY_BIND_HOST:-127.0.0.1}" \
  DATA_GATEWAY_PORT="${DATA_GATEWAY_PORT:-9112}" \
  /usr/local/bin/supacloud-data-gateway
wait_for_http data-gateway "127.0.0.1:${DATA_GATEWAY_PORT:-9112}/health"

start_detached gotrue auth
start_detached postrust postrust

(
  cd /opt/supacloud/app/packages/management-api
  log "initializing management-api database"
  bun run src/index.ts --init-db
)

(
  cd /opt/supacloud/app/packages/management-api
  export PORT="${API_PORT:-9090}"
  log "starting management-api"
  exec bun run src/index.ts
) &
pids+=("$!")
wait_for_http management-api "http://127.0.0.1:${API_PORT:-9090}/health"

start_in edge /opt/supacloud/edge-app/packages/edge-runtime \
  env PORT="${EDGE_RUNTIME_PORT:-9005}" bun run server.ts

log "development stack is up"
while true; do
  set +e
  wait -n
  status=$?
  set -e
  log "a process exited (${status})"
  shutdown "$status"
done
