#!/bin/bash
# SupaCloud - Health Check Script
# Usage: health_check.sh [service]

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

check_postrust_tenant_runtimes() {
    local tenant_dir="/etc/supabase/tenants"
    local checked=0
    local unhealthy=0

    if [[ ! -d "$tenant_dir" ]]; then
        echo -e "${YELLOW}?${NC} Tenant Postrust (config dir missing: $tenant_dir)"
        return 0
    fi

    shopt -s nullglob
    for conf in "$tenant_dir"/*.conf; do
        [[ "$conf" == *.bak* ]] && continue

        local tenant="${conf##*/}"
        tenant="${tenant%.conf}"

        local port
        port=$(sed -n 's/^server-port = \([0-9][0-9]*\)$/\1/p' "$conf" | head -n 1)
        checked=$((checked + 1))

        if [[ -z "$port" ]]; then
            echo -e "${RED}✗${NC} Tenant Postrust ${tenant} (missing server-port)"
            unhealthy=$((unhealthy + 1))
            continue
        fi

        if curl -fsS --max-time 3 "http://127.0.0.1:${port}/" >/dev/null 2>&1; then
            echo -e "${GREEN}✓${NC} Tenant Postrust ${tenant} (${port})"
            continue
        fi

        unhealthy=$((unhealthy + 1))
        local detail
        detail=$(journalctl -u "supacloud-postrust@${tenant}" -n 20 --no-pager 2>/dev/null \
            | grep -E 'PGRST002|Failed to load the schema cache|schema "pgmq_public" does not exist' \
            | tail -n 1 || true)
        if [[ -n "$detail" ]]; then
            echo -e "${RED}✗${NC} Tenant Postrust ${tenant} (${port}) ${detail}"
        else
            echo -e "${RED}✗${NC} Tenant Postrust ${tenant} (${port})"
        fi
    done
    shopt -u nullglob

    if [[ "$checked" -eq 0 ]]; then
        echo -e "${YELLOW}?${NC} Tenant Postrust (no tenant configs found)"
        return 0
    fi

    if [[ "$unhealthy" -gt 0 ]]; then
        echo -e "${RED}✗${NC} Tenant Postrust summary (${unhealthy}/${checked} unhealthy)"
        return 1
    fi

    echo -e "${GREEN}✓${NC} Tenant Postrust summary (${checked} healthy)"
    return 0
}

check_service() {
    local name="$1"
    local check_cmd="$2"

    if eval "$check_cmd" &>/dev/null; then
        echo -e "${GREEN}✓${NC} $name"
        return 0
    else
        echo -e "${RED}✗${NC} $name"
        return 1
    fi
}

check_postgresql_recovery() {
    local pg_data="${PGDATA:-/pg/data}"
    local pid_file="${pg_data}/postmaster.pid"
    
    if [[ -f "$pid_file" ]]; then
        local pid
        pid=$(head -1 "$pid_file" 2>/dev/null)
        if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null; then
            echo -e "${YELLOW}!${NC} PostgreSQL stale PID file detected, removing..."
            rm -f "$pid_file"
            echo -e "${YELLOW}!${NC} Attempting to restart PostgreSQL via Patroni..."
            systemctl restart patroni 2>/dev/null || true
            return 1
        fi
    fi
    return 0
}

read_ferriskey_env_key() {
    local key="$1"
    local env_file="${SUPACLOUD_FERRISKEY_ENV_FILE:-/etc/supabase/ferriskey.env}"
    [[ -r "$env_file" ]] || return 1
    local raw
    raw=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=[[:space:]]*(.*)$/\2/p" "$env_file" | tail -n 1)
    [[ -n "$raw" ]] || return 1
    raw="${raw#"${raw%%[![:space:]]*}"}"
    raw="${raw%"${raw##*[![:space:]]}"}"
    if [[ "$raw" == \"*\" && "$raw" == *\" ]]; then
        raw="${raw#\"}"
        raw="${raw%\"}"
    elif [[ "$raw" == \'*\' && "$raw" == *\' ]]; then
        raw="${raw#\'}"
        raw="${raw%\'}"
    fi
    [[ -n "$raw" ]] || return 1
    printf '%s\n' "$raw"
}

resolve_ferriskey_base_url() {
    local url=""
    local key
    for key in SUPACLOUD_FERRISKEY_URL FERRISKEY_URL; do
        if [[ -n "${!key:-}" ]]; then
            url="${!key}"
            break
        fi
    done
    if [[ -z "$url" ]]; then
        for key in SUPACLOUD_FERRISKEY_URL FERRISKEY_URL; do
            if url=$(read_ferriskey_env_key "$key"); then
                break
            fi
        done
    fi
    if [[ -n "$url" ]]; then
        printf '%s\n' "${url%/}"
        return 0
    fi

    local port=""
    for key in SUPACLOUD_FERRISKEY_PORT SERVER_PORT PORT; do
        if [[ -n "${!key:-}" ]]; then
            port="${!key}"
            break
        fi
    done
    if [[ -z "$port" ]]; then
        for key in SUPACLOUD_FERRISKEY_PORT SERVER_PORT PORT; do
            if port=$(read_ferriskey_env_key "$key"); then
                break
            fi
        done
    fi
    if [[ -z "$port" || ! "$port" =~ ^[0-9]+$ ]]; then
        port="3333"
    fi
    printf 'http://127.0.0.1:%s\n' "$port"
}

resolve_ferriskey_root_path() {
    local root_path="${SERVER_ROOT_PATH:-}"
    if [[ -z "$root_path" ]]; then
        root_path=$(read_ferriskey_env_key SERVER_ROOT_PATH || true)
    fi
    root_path="${root_path#"${root_path%%[![:space:]]*}"}"
    root_path="${root_path%"${root_path##*[![:space:]]}"}"
    while [[ "$root_path" == */ ]]; do
        root_path="${root_path%/}"
    done
    if [[ -z "$root_path" ]]; then
        return 0
    fi
    if [[ "$root_path" != /* ]]; then
        root_path="/${root_path}"
    fi
    printf '%s\n' "$root_path"
}

probe_ferriskey_http() {
    local base_url="$1"
    local root_path="${2:-}"
    local code
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${base_url}${root_path}/health/ready" 2>/dev/null || true)
    if [[ "$code" =~ ^2[0-9][0-9]$ ]]; then
        return 0
    fi
    # 仅在 /health/ready 未挂载（404）时回退探测 /health，避免掩盖 503 或连接异常。
    if [[ "$code" != "404" ]]; then
        return 1
    fi
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${base_url}${root_path}/health" 2>/dev/null || true)
    [[ "$code" =~ ^2[0-9][0-9]$ ]]
}

failures=0

echo "SupaCloud Health Check"
echo "=================="
echo ""

# Check Patroni (PostgreSQL HA)
if systemctl is-active --quiet patroni 2>/dev/null; then
    check_service "Patroni (HA)" "systemctl is-active patroni" || failures=$((failures + 1))
    check_postgresql_recovery || failures=$((failures + 1))
else
    check_service "PostgreSQL (5432)" "pg_isready -h localhost -p 5432" || failures=$((failures + 1))
fi

# Check Management API
check_service "Management API (9090)" "curl -sf http://localhost:9090/health" || failures=$((failures + 1))

# Check Edge Gateway Gateway
check_service "Edge Gateway Gateway HTTP (80)" "ss -ltn | grep -q ':80 '" || failures=$((failures + 1))
check_service "Edge Gateway Gateway HTTPS/TCP (443)" "ss -ltn | grep -q ':443 '" || failures=$((failures + 1))
check_service "Edge Gateway Gateway HTTP3/QUIC (443)" "ss -lun | grep -q ':443 '" || failures=$((failures + 1))
check_service "Edge Gateway Admin API (2019)" "curl -sf http://127.0.0.1:2019/health >/dev/null" || failures=$((failures + 1))

# Check SupaCloud service runtimes
check_service "Image Service (9010)" "ss -ltn | grep -q ':9010 '" || failures=$((failures + 1))
check_service "Realtime Admin (4000)" "ss -ltn | grep -q ':4000 '" || failures=$((failures + 1))

# Check shared FerrisKey auth runtime
ferriskey_base=$(resolve_ferriskey_base_url)
ferriskey_root=$(resolve_ferriskey_root_path)
ferriskey_detected=false
if command -v systemctl >/dev/null 2>&1 && systemctl cat supacloud-ferriskey.service &>/dev/null; then
    ferriskey_detected=true
    if systemctl is-active --quiet supacloud-ferriskey.service 2>/dev/null \
        && probe_ferriskey_http "$ferriskey_base" "$ferriskey_root"; then
        echo -e "${GREEN}✓${NC} FerrisKey Auth (${ferriskey_base})"
    else
        echo -e "${RED}✗${NC} FerrisKey Auth (${ferriskey_base})"
        failures=$((failures + 1))
    fi
elif probe_ferriskey_http "$ferriskey_base" "$ferriskey_root"; then
    ferriskey_detected=true
    echo -e "${GREEN}✓${NC} FerrisKey Auth (${ferriskey_base})"
else
    echo -e "${YELLOW}?${NC} FerrisKey Auth (supacloud-ferriskey.service not installed)"
fi

# Check legacy per-project GoTrue runtimes (rollback/compat deployments only)
active_tenants=0
if command -v systemctl >/dev/null 2>&1; then
    active_tenants=$(systemctl list-units --type=service --state=running --no-legend --no-pager 'supacloud-gotrue@*.service' 2>/dev/null | grep -c 'supacloud-gotrue@' || true)
fi
if [[ "$active_tenants" -gt 0 ]]; then
    if [[ "$ferriskey_detected" == true ]]; then
        echo -e "${YELLOW}!${NC} Legacy per-project GoTrue runtimes still active alongside FerrisKey: $active_tenants"
    else
        echo -e "${YELLOW}!${NC} Legacy per-project GoTrue runtimes: $active_tenants (rollback/compat mode)"
    fi
elif [[ "$ferriskey_detected" == true ]]; then
    echo -e "${GREEN}✓${NC} Legacy per-project GoTrue runtimes: none (FerrisKey multi-realm mode)"
else
    echo -e "${YELLOW}?${NC} No active auth runtimes detected (neither FerrisKey nor legacy GoTrue)"
fi

check_postrust_tenant_runtimes || failures=$((failures + 1))

# Check S3 Storage
if systemctl is-active --quiet juicefs-s3 2>/dev/null; then
    check_service "JuiceFS S3 Gateway (9000)" "curl -sf http://localhost:9000/minio/health/live" || failures=$((failures + 1))
elif systemctl is-active --quiet rustfs 2>/dev/null; then
    check_service "RustFS (9000)" "curl -sf http://localhost:9000" || failures=$((failures + 1))
elif systemctl is-active --quiet minio 2>/dev/null; then
    check_service "MinIO (9000)" "curl -sf http://localhost:9000" || failures=$((failures + 1))
else
    echo -e "${YELLOW}?${NC} S3 Storage (No service detected)"
fi

echo ""
echo "Check complete"

if (( failures > 0 )); then
    exit 1
fi
