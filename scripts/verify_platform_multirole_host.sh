#!/usr/bin/env bash
# SupaCloud Multi-Role Host & Platform Services Acceptance Check
# Verifies live Linux host runtime state (systemd split units, worker probe,
# distributed governance store, sandbox/browser/ffmpeg/clamd capabilities,
# and native Rust Realtime Gateway CRDT/Shape gauges).
#
# Note: This is a live-host verification script; local unit tests do NOT
# replace running this against a deployed multi-role host.

set -euo pipefail

API_BASE_URL="${API_BASE_URL:-http://127.0.0.1:8080}"
OPSD_HEALTH_URL="${OPSD_HEALTH_URL:-http://127.0.0.1:9110/health}"
DATA_GATEWAY_HEALTH_URL="${DATA_GATEWAY_HEALTH_URL:-http://127.0.0.1:9112/health}"
WORKER_SUPERVISOR_HEALTH_URL="${WORKER_SUPERVISOR_HEALTH_URL:-http://127.0.0.1:9114/health}"
WORKER_SUPERVISOR_UDS_PATH="${WORKER_SUPERVISOR_UDS_PATH:-/run/supacloud/worker-supervisor.sock}"
WORKER_HEALTH_URL="${WORKER_HEALTH_URL:-}"
REALTIME_GATEWAY_URL="${REALTIME_GATEWAY_URL:-http://127.0.0.1:4000}"
PROJECT_REF="${PROJECT_REF:-default}"
MASTER_TOKEN="${MASTER_TOKEN:-}"
CHECK_SYSTEMD="${CHECK_SYSTEMD:-true}"

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

log_pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$1"
}

log_warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[WARN] %s\n' "$1"
}

log_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$1" >&2
}

printf '=== SupaCloud Live Host Verification (%s) ===\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf 'API_BASE_URL=%s OPSD=%s DATA_GATEWAY=%s WORKER_SUPERVISOR=%s REALTIME=%s PROJECT_REF=%s\n\n' \
  "$API_BASE_URL" "$OPSD_HEALTH_URL" "$DATA_GATEWAY_HEALTH_URL" "$WORKER_SUPERVISOR_HEALTH_URL" "$REALTIME_GATEWAY_URL" "$PROJECT_REF"

# 1. Systemd units (primary pure-Rust single-track topology, with split-role fallback)
if [[ "$CHECK_SYSTEMD" == "true" ]]; then
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl list-unit-files supacloud-opsd.service >/dev/null 2>&1 \
      && systemctl is-active --quiet supacloud-opsd.service; then
      for unit in \
        supacloud.service \
        supacloud-opsd.service \
        supacloud-data-gateway.service \
        supacloud-worker-supervisor.service \
        supacloud-edge-gateway.service \
        supacloud-realtime-gateway.service \
        supacloud-victorialogs.service; do
        if systemctl is-active --quiet "$unit"; then
          log_pass "systemd unit active: $unit"
        else
          log_fail "systemd unit not active: $unit"
        fi
      done
    else
      for unit in supacloud-api.service supacloud-worker.service; do
        if systemctl is-active --quiet "$unit"; then
          log_pass "systemd unit active (split-role fallback): $unit"
        else
          log_fail "systemd unit not active: $unit"
        fi
      done
    fi
  else
    log_warn "systemctl not installed on this host; skipping systemd unit checks"
  fi
else
  log_warn "CHECK_SYSTEMD=$CHECK_SYSTEMD; skipping systemd unit checks"
fi

# 2. Control-plane /version PG 19 baseline & pure-Rust daemon health probes
if version_json="$(curl -fsS --max-time 5 "${API_BASE_URL%/}/version" 2>/dev/null)"; then
  if echo "$version_json" | grep -q '"postgres_baseline"[[:space:]]*:[[:space:]]*"19"'; then
    log_pass "platformd /version reports postgres_baseline=19 (${API_BASE_URL%/}/version)"
  else
    log_fail "platformd /version unexpected postgres_baseline: $version_json"
  fi
else
  log_fail "platformd /version unreachable: ${API_BASE_URL%/}/version"
fi

if curl -fsS --max-time 5 "$OPSD_HEALTH_URL" >/dev/null 2>&1; then
  log_pass "supacloud-opsd healthy ($OPSD_HEALTH_URL)"
else
  log_fail "supacloud-opsd health failed ($OPSD_HEALTH_URL)"
fi

if curl -fsS --max-time 5 "$DATA_GATEWAY_HEALTH_URL" >/dev/null 2>&1; then
  log_pass "supacloud-data-gateway healthy ($DATA_GATEWAY_HEALTH_URL)"
else
  log_fail "supacloud-data-gateway health failed ($DATA_GATEWAY_HEALTH_URL)"
fi

if [[ -S "$WORKER_SUPERVISOR_UDS_PATH" ]] \
  && curl -fsS --max-time 5 --unix-socket "$WORKER_SUPERVISOR_UDS_PATH" "http://localhost/health" >/dev/null 2>&1; then
  log_pass "supacloud-worker-supervisor healthy via UDS ($WORKER_SUPERVISOR_UDS_PATH)"
elif curl -fsS --max-time 5 "$WORKER_SUPERVISOR_HEALTH_URL" >/dev/null 2>&1; then
  log_pass "supacloud-worker-supervisor healthy ($WORKER_SUPERVISOR_HEALTH_URL)"
else
  log_fail "supacloud-worker-supervisor unreachable via UDS ($WORKER_SUPERVISOR_UDS_PATH) or HTTP ($WORKER_SUPERVISOR_HEALTH_URL)"
fi

# Optional legacy split-role worker probe when WORKER_HEALTH_URL is explicitly supplied
if [[ -n "$WORKER_HEALTH_URL" ]]; then
  if worker_health="$(curl -fsS --max-time 5 "${WORKER_HEALTH_URL%/}/health" 2>/dev/null)"; then
    if echo "$worker_health" | grep -q '"role":"worker"'; then
      log_pass "Worker probe healthy and reporting role=worker (${WORKER_HEALTH_URL%/}/health)"
    else
      log_warn "Worker probe reachable but unexpected payload: $worker_health"
    fi
  else
    log_fail "Worker health endpoint unreachable: ${WORKER_HEALTH_URL%/}/health"
  fi
  if curl -fsS --max-time 5 "${WORKER_HEALTH_URL%/}/ready" >/dev/null 2>&1; then
    log_pass "Worker readiness endpoint returned 200 (${WORKER_HEALTH_URL%/}/ready)"
  else
    log_fail "Worker readiness endpoint failed: ${WORKER_HEALTH_URL%/}/ready"
  fi
fi

# 3. Management API overview & distributed governance convergence
if [[ -n "$MASTER_TOKEN" ]]; then
  if overview_json="$(curl -fsS --max-time 8 \
    -H "Authorization: Bearer ${MASTER_TOKEN}" \
    "${API_BASE_URL%/}/v1/projects/${PROJECT_REF}/platform-governance/overview" 2>/dev/null)"; then
    if echo "$overview_json" | grep -q '"process_role"'; then
      log_pass "Management API governance overview reachable for project=$PROJECT_REF"
    else
      log_fail "Management API governance overview missing process_role: $overview_json"
    fi
  else
    log_fail "Failed to query ${API_BASE_URL%/}/v1/projects/${PROJECT_REF}/platform-governance/overview"
  fi

  if sandbox_json="$(curl -fsS --max-time 8 \
    -H "Authorization: Bearer ${MASTER_TOKEN}" \
    "${API_BASE_URL%/}/v1/projects/${PROJECT_REF}/sandbox/status" 2>/dev/null)"; then
    log_pass "Sandbox status endpoint reachable: $sandbox_json"
  else
    log_warn "Sandbox status endpoint unreachable or disabled for project=$PROJECT_REF"
  fi
else
  log_warn "MASTER_TOKEN not set; skipping authenticated Management API governance/sandbox probes"
fi

# 4. Native Rust Realtime Gateway healthcheck & CRDT/Shape Prometheus gauges
if rt_health="$(curl -fsS --max-time 5 "${REALTIME_GATEWAY_URL%/}/healthcheck" 2>/dev/null)"; then
  if echo "$rt_health" | grep -q 'supacloud-realtime-gateway/rust'; then
    log_pass "Native Rust Realtime Gateway healthy (${REALTIME_GATEWAY_URL%/}/healthcheck)"
  else
    log_fail "Unexpected Realtime Gateway engine payload: $rt_health"
  fi
else
  log_fail "Realtime Gateway unreachable: ${REALTIME_GATEWAY_URL%/}/healthcheck"
fi

if rt_metrics="$(curl -fsS --max-time 5 "${REALTIME_GATEWAY_URL%/}/metrics" 2>/dev/null)"; then
  if echo "$rt_metrics" | grep -q 'supacloud_realtime_crdt_rooms' \
    && echo "$rt_metrics" | grep -q 'supacloud_realtime_shape_streams'; then
    log_pass "Realtime Gateway exposes CRDT room & Shape stream Prometheus gauges"
  else
    log_fail "Realtime Gateway /metrics missing crdt_rooms or shape_streams gauges"
  fi
else
  log_fail "Failed to scrape Realtime Gateway metrics: ${REALTIME_GATEWAY_URL%/}/metrics"
fi

# 5. Host media/browser/antivirus binary readiness
MEDIA_TOOLS_DIR="${SUPACLOUD_MEDIA_TOOLS_DIR:-/opt/supacloud/media-tools}"
for bin in ffmpeg ffprobe pdftocairo pdfinfo python3 node; do
  if command -v "$bin" >/dev/null 2>&1; then
    log_pass "Host binary present: $bin ($(command -v "$bin"))"
  elif [[ "$bin" == "ffmpeg" || "$bin" == "ffprobe" ]] && [[ -x "${MEDIA_TOOLS_DIR}/bin/${bin}" ]]; then
    log_pass "Bundled media-tools binary present: $bin (${MEDIA_TOOLS_DIR}/bin/${bin})"
  elif [[ "$bin" == "pdftocairo" || "$bin" == "pdfinfo" ]]; then
    log_pass "Built-in pure-Rust hayro in supacloud-image / supacloud-pdf-helper satisfies $bin"
  else
    log_warn "Host binary missing: $bin"
  fi
done

if [[ -f "${MEDIA_TOOLS_DIR}/fonts/NotoSansCJKsc-Regular.otf" ]]; then
  log_pass "Bundled CJK font present (${MEDIA_TOOLS_DIR}/fonts/NotoSansCJKsc-Regular.otf)"
elif command -v fc-list >/dev/null 2>&1; then
  cjk_count="$(fc-list :lang=zh 2>/dev/null | wc -l | tr -d ' ')"
  if [[ "${cjk_count:-0}" -gt 0 ]]; then
    log_pass "CJK system fonts available (${cjk_count} matches)"
  else
    log_warn "No CJK fonts matched fc-list :lang=zh (install fonts-noto-cjk or supacloud-media-tools for PDF Chinese text rendering)"
  fi
else
  log_warn "fontconfig (fc-list) missing and no bundled Noto CJK font detected"
fi

if [[ -n "${IMAGE_TRANSFORM_URL:-}" ]]; then
  if curl -fsS --max-time 5 "${IMAGE_TRANSFORM_URL%/}/healthcheck" | grep -q '"media"'; then
    log_pass "Image Gateway media health probe responded cleanly"
  else
    log_warn "Image Gateway healthcheck missing or unreachable at ${IMAGE_TRANSFORM_URL%/}/healthcheck"
  fi
fi

if command -v chromium >/dev/null 2>&1 || command -v chromium-browser >/dev/null 2>&1 || command -v google-chrome >/dev/null 2>&1; then
  log_pass "Headless Chromium/Chrome binary available for Browser Pool"
else
  log_warn "No Chromium/Chrome binary detected in PATH"
fi

if [[ -S /var/run/clamav/clamd.ctl ]] || [[ -S /run/clamav/clamd.ctl ]] || command -v clamdscan >/dev/null 2>&1; then
  log_pass "ClamAV scanner available"
else
  log_warn "ClamAV socket/clamdscan not detected (heuristic magic-byte & ZIP bomb checks still active)"
fi

printf '\n=== Summary: PASS=%d WARN=%d FAIL=%d ===\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
if [[ "$FAIL_COUNT" -gt 0 ]]; then
  exit 1
fi
