#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EDGE_GATEWAY_BINARY="${EDGE_GATEWAY_BINARY:-$ROOT_DIR/packages/management-api/dist/supacloud-edge-gateway-linux-amd64}"
BUN_BINARY="${BUN_BINARY:-bun}"
EDGE_PORT="${EDGE_PORT:-19090}"
GATEWAY_PORT="${GATEWAY_PORT:-18081}"
GATEWAY_ADMIN_PORT="${GATEWAY_ADMIN_PORT:-12019}"
PROJECT_REF="pingapedgecompat"

if [[ ! -x "$EDGE_GATEWAY_BINARY" ]]; then
  echo "Edge gateway smoke binary is not executable: $EDGE_GATEWAY_BINARY" >&2
  exit 1
fi
if ! command -v "$BUN_BINARY" >/dev/null 2>&1; then
  echo "Bun is required for the Edge Runtime proxy smoke" >&2
  exit 1
fi

work_dir="$(mktemp -d "$HOME/.supacloud-edge-gateway.XXXXXX")"
functions_dir="$work_dir/functions"
tenants_dir="$work_dir/tenants"
static_dir="$work_dir/static"
state_dir="$work_dir/state"
frontends_dir="$work_dir/frontends"
apps_dir="$work_dir/apps"
cancel_started_path=""
edge_log="$work_dir/edge-runtime.log"
gateway_log="$work_dir/edge-gateway.log"
edge_pid=""
gateway_pid=""
slow_client_pid=""

terminate_process() {
  local pid="$1"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      if ! kill -0 "$pid" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    wait "$pid" 2>/dev/null || true
  fi
}

cleanup() {
  terminate_process "$slow_client_pid"
  terminate_process "$gateway_pid"
  terminate_process "$edge_pid"
  rm -rf "$work_dir"
}
trap cleanup EXIT

mkdir -p "$functions_dir/$PROJECT_REF" "$tenants_dir" "$static_dir" "$state_dir" "$frontends_dir" "$apps_dir"
printf 'supacloud-static-delivery-smoke\n' >"$static_dir/app.js"
printf 'initialized\n' >"$state_dir/INITIALIZED"
cancel_started_path="$(cd "$functions_dir/$PROJECT_REF" && pwd -P)/slow-request-started"
cat >"$tenants_dir/$PROJECT_REF.env" <<EOF
CANCEL_STARTED_PATH=$cancel_started_path
EOF
cat >"$functions_dir/$PROJECT_REF/supauth.ts" <<'EOF'
export default {
  async fetch(request: Request) {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname.endsWith("/slow")) {
      await Bun.write(process.env.CANCEL_STARTED_PATH, "started");
      await new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      });
    }
    const requestBody = await request.text();
    return new Response([
      requestUrl.pathname,
      request.headers.get("host"),
      request.headers.get("x-project-ref"),
      request.headers.get("x-forwarded-host"),
      request.headers.get("x-forwarded-proto"),
      requestBody,
    ].join("|"));
  },
};
EOF
cat >"$functions_dir/$PROJECT_REF/supauth.config.json" <<'EOF'
{"verify_jwt":false}
EOF

cat >"$work_dir/pingap.toml" <<EOF
[basic]
threads = 2
work_stealing = true
grace_period = "5s"
graceful_shutdown_timeout = "2s"

[upstreams.edge_runtime]
addrs = ["127.0.0.1:$EDGE_PORT"]
connection_timeout = "5s"
read_timeout = "500s"
write_timeout = "500s"

[plugins.static_site]
category = "supacloud_static_release"
root = "$static_dir"
cache_mode = "public"
asset_cache_control = "public, max-age=31536000, immutable"
spa_fallback = false

[plugins.smoke_rate_limit]
category = "limit"
type = "rate"
tag = "ip"
max = 2
interval = "1m"
status = 429

[plugins.rate_probe_ok]
category = "supacloud_compat"
static_status = 200
static_body = "ok"

[plugins.supauth_compat]
category = "supacloud_compat"
rewrite_uri = "/functions/v1/supauth{http.request.uri.path}"

[locations.loc_static]
host = "static.edge.test"
path = "/"
plugins = ["static_site"]
weight = 200

[locations.loc_rate_probe]
host = "auth.edge.test"
path = "/__rate_limit_probe"
plugins = ["smoke_rate_limit", "rate_probe_ok"]
weight = 300

[locations.loc_supauth]
host = "auth.edge.test"
path = "/"
upstream = "edge_runtime"
plugins = ["supauth_compat"]
proxy_set_headers = [
  "Host: auth.edge.test",
  "X-Project-Ref: $PROJECT_REF",
  "X-Forwarded-Host: auth.edge.test",
  "X-Forwarded-Proto: \$scheme",
]
enable_reverse_proxy_headers = true
weight = 100

[servers.supacloud_http]
addr = "127.0.0.1:$GATEWAY_PORT"
locations = ["loc_rate_probe", "loc_static", "loc_supauth"]
EOF

EDGE_RUNTIME_HOST=127.0.0.1 \
EDGE_RUNTIME_PORT="$EDGE_PORT" \
EDGE_FUNCTIONS_DIR="$functions_dir" \
EDGE_FUNCTIONS_BASE_DIR="$functions_dir" \
EDGE_RUNTIME_MASTER_KEY=pingap-edge-smoke \
TENANTS_DIR="$tenants_dir" \
WORKER_POOL_SIZE=1 \
"$BUN_BINARY" "$ROOT_DIR/packages/edge-runtime/server.ts" >"$edge_log" 2>&1 &
edge_pid=$!

edge_ready=false
for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$EDGE_PORT/health" >/dev/null 2>&1; then
    edge_ready=true
    break
  fi
  if ! kill -0 "$edge_pid" 2>/dev/null; then
    break
  fi
  sleep 0.25
done
if [[ "$edge_ready" != true ]]; then
  cat "$edge_log" >&2
  exit 1
fi

gw_subcmd=()
if [[ "$(basename "$EDGE_GATEWAY_BINARY")" != supacloud-edge-gateway* ]]; then
  gw_subcmd=(supacloud-edge-gateway)
fi

SUPACLOUD_GATEWAY_CONFIG_PATH="$work_dir/pingap.toml" \
SUPACLOUD_GATEWAY_STATE_DIR="$state_dir" \
SUPACLOUD_FRONTEND_DIR="$frontends_dir" \
SUPACLOUD_APPLICATION_STATE_DIR="$apps_dir" \
PINGAP_DISABLE_ACME=1 \
PINGAP_DISABLE_AUTONOMOUS_RECONCILE=1 \
"$EDGE_GATEWAY_BINARY" "${gw_subcmd[@]}" -c "$work_dir/pingap.toml" --admin "127.0.0.1:$GATEWAY_ADMIN_PORT" >"$gateway_log" 2>&1 &
gateway_pid=$!

gateway_ready=false
for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$GATEWAY_ADMIN_PORT/health" >/dev/null 2>&1 \
    && curl -fsS -H "Host: auth.edge.test" "http://127.0.0.1:$GATEWAY_PORT/api/v1/health" >/dev/null 2>&1; then
    gateway_ready=true
    break
  fi
  if ! kill -0 "$gateway_pid" 2>/dev/null; then
    break
  fi
  sleep 0.25
done
if [[ "$gateway_ready" != true ]]; then
  cat "$gateway_log" >&2
  cat "$edge_log" >&2
  exit 1
fi

curl -fsS --max-time 5 -D "$work_dir/static-first.headers" -o "$work_dir/static-first.body" \
  -H "Host: static.edge.test" "http://127.0.0.1:$GATEWAY_PORT/app.js"
curl -fsS --max-time 5 -D "$work_dir/static-second.headers" -o "$work_dir/static-second.body" \
  -H "Host: static.edge.test" "http://127.0.0.1:$GATEWAY_PORT/app.js"
if ! grep -qi '^cache-control: public, max-age=31536000, immutable' "$work_dir/static-first.headers" \
  || ! grep -qi '^cache-control: public, max-age=31536000, immutable' "$work_dir/static-second.headers" \
  || ! cmp -s "$work_dir/static-first.body" "$work_dir/static-second.body"; then
  echo "Pingap static directory plugin did not produce the expected immutable Cache-Control contract" >&2
  cat "$work_dir/static-first.headers" >&2
  cat "$work_dir/static-second.headers" >&2
  cat "$gateway_log" >&2
  exit 1
fi

for expected_status in 200 200 429; do
  actual_status="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
    -H "Host: auth.edge.test" "http://127.0.0.1:$GATEWAY_PORT/__rate_limit_probe")"
  if [[ "$actual_status" != "$expected_status" ]]; then
    echo "Pingap rate limit: expected $expected_status, got $actual_status" >&2
    cat "$gateway_log" >&2
    exit 1
  fi
done

curl -fsS --max-time 10 -H "Host: auth.edge.test" \
  "http://127.0.0.1:$GATEWAY_PORT/api/v1/slow" >/dev/null 2>&1 &
slow_client_pid=$!

slow_started=false
for _ in $(seq 1 100); do
  if [[ -s "$cancel_started_path" ]]; then
    slow_started=true
    break
  fi
  if ! kill -0 "$slow_client_pid" 2>/dev/null; then
    break
  fi
  sleep 0.05
done
if [[ "$slow_started" != true ]]; then
  echo "Client disconnected before the slow Edge Function started" >&2
  cat "$gateway_log" >&2
  cat "$edge_log" >&2
  exit 1
fi
terminate_process "$slow_client_pid"
slow_client_pid=""

cancel_released_worker=false
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 -H "Host: auth.edge.test" \
    "http://127.0.0.1:$GATEWAY_PORT/api/v1/health" >/dev/null 2>&1; then
    cancel_released_worker=true
    break
  fi
  sleep 0.1
done
if [[ "$cancel_released_worker" != true ]]; then
  echo "Pingap disconnect did not release the Edge Runtime worker" >&2
  cat "$gateway_log" >&2
  cat "$edge_log" >&2
  exit 1
fi

expected_response="/functions/v1/supauth/api/v1/health|auth.edge.test|$PROJECT_REF|auth.edge.test|http|round-trip"
probe_pids=()
for probe_id in $(seq 1 12); do
  curl -fsS \
    -H "Host: auth.edge.test" \
    -H "Content-Type: text/plain" \
    --data 'round-trip' \
    "http://127.0.0.1:$GATEWAY_PORT/api/v1/health" >"$work_dir/response-$probe_id.txt" &
  probe_pids+=("$!")
done

probe_failed=false
for probe_pid in "${probe_pids[@]}"; do
  if ! wait "$probe_pid"; then
    probe_failed=true
  fi
done

for probe_id in $(seq 1 12); do
  actual_response="$(<"$work_dir/response-$probe_id.txt")"
  if [[ "$actual_response" != "$expected_response" ]]; then
    probe_failed=true
    echo "probe $probe_id: $actual_response" >&2
  fi
done

if [[ "$probe_failed" == true ]]; then
  echo "Unexpected Pingap to Edge Runtime response" >&2
  echo "expected: $expected_response" >&2
  cat "$gateway_log" >&2
  cat "$edge_log" >&2
  exit 1
fi

echo "Pingap static file delivery, rate limiting, disconnect cancellation, and 12 concurrent Edge Runtime round-trips passed"
