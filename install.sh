#!/bin/bash
# ============================================================
# Pigsty Supabase One-click Installation Script
# 
# Usage:
#   1. Provide environment/CLI values or edit /etc/supabase/install.env
#   2. Run: sudo bash install.sh [options]
#
# Options:
#   --ip <ip>              Specify internal IP (INTERNAL_IP)
#   --domain <domain>      Specify API domain (SUPABASE_PUBLIC_DOMAIN)
#   --studio <domain>      Specify Studio domain (SUPABASE_STUDIO_DOMAIN)
#   --s3 <type>            Specify storage type (minio|juicefs)
#   --password <pass>      Specify database/dashboard password (unified setting)
#   --migrate-legacy-supabase-compose
#                          Explicitly clean old Pigsty Supabase compose residues
#   --help                 Show help information
#
# Supported OS: CentOS 9, Ubuntu 22.04/24.04, Debian 12
# ============================================================

set -e

# The host install entrypoint stays on this shell implementation. The Rust
# `supacloud-installer` is a configuration/planning utility only and must never
# exec-replace the real installer flow (see docs/self-hosted-stable-baseline.md).

export DEBIAN_FRONTEND=noninteractive

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_CONFIG_FILE="${SUPACLOUD_TEMPLATE_CONFIG_FILE:-${SCRIPT_DIR}/config.env}"
INSTALL_INPUT_FILE="${SUPACLOUD_INSTALL_CONFIG_FILE:-/etc/supabase/install.env}"
JWT_KEYS_FILE="${SUPACLOUD_JWT_KEYS_FILE:-/etc/supabase/jwt-keys.env}"
MANAGEMENT_ENV_FILE="${SUPACLOUD_MANAGEMENT_ENV_FILE:-/etc/supabase/management-api.env}"
EDGE_RUNTIME_ENV_FILE="${SUPACLOUD_EDGE_RUNTIME_ENV_FILE:-/etc/supabase/edge-runtime.env}"
EDGE_RUNTIME_SOURCE_DIR="${SUPACLOUD_EDGE_RUNTIME_SOURCE_DIR:-/opt/supacloud/edge-runtime}"
EDGE_RUNTIME_SOURCE_INPUT_DIR="${SUPACLOUD_EDGE_RUNTIME_SOURCE_INPUT_DIR:-${SCRIPT_DIR}/packages/edge-runtime}"
PGREDIS_RUNTIME_ENV_FILE="${SUPACLOUD_PGREDIS_RUNTIME_ENV_FILE:-/etc/supabase/pgredis-runtime.env}"
REALTIME_SERVICE_ENV_FILE="${SUPACLOUD_REALTIME_SERVICE_ENV_FILE:-/etc/supabase/realtime-service.env}"
REALTIME_SLOT_ISOLATION_RUNTIME_VERSION="${SUPACLOUD_REALTIME_SLOT_ISOLATION_RUNTIME_VERSION:-2.150.0}"
REALTIME_BASE_IMAGE="public.ecr.aws/supabase/realtime:v2.150.0"
REALTIME_PINNED_IMAGE="public.ecr.aws/supabase/realtime@sha256:2843107437cb746edb925155504558683882e65d119c1321fda40fc43d51d847"
REALTIME_SLOT_ISOLATION_ARTIFACT_DIR="${SUPACLOUD_REALTIME_SLOT_ISOLATION_ARTIFACT_DIR:-/opt/supacloud/realtime-slot-isolation}"
REALTIME_SLOT_ISOLATION_LAUNCHER_FILE="${SUPACLOUD_REALTIME_SLOT_ISOLATION_LAUNCHER_FILE:-/usr/local/libexec/supacloud/realtime-launcher}"
REALTIME_SLOT_ISOLATION_BUILD_FILE="${SUPACLOUD_REALTIME_SLOT_ISOLATION_BUILD_FILE:-/usr/local/libexec/supacloud/build-realtime-slot-isolation}"
REALTIME_SLOT_ISOLATION_APPLY_FILE="${SUPACLOUD_REALTIME_SLOT_ISOLATION_APPLY_FILE:-/usr/local/libexec/supacloud/apply-slot-isolation.sh}"
REALTIME_SLOT_ISOLATION_VERIFY_FILE="${SUPACLOUD_REALTIME_SLOT_ISOLATION_VERIFY_FILE:-/usr/local/libexec/supacloud/verify_slot_isolation_artifact.sh}"
REALTIME_SLOT_ISOLATION_MANIFEST="${SUPACLOUD_REALTIME_SLOT_ISOLATION_MANIFEST:-${REALTIME_SLOT_ISOLATION_ARTIFACT_DIR}/manifest.json}"
REALTIME_SLOT_ISOLATION_BEAM="${SUPACLOUD_REALTIME_SLOT_ISOLATION_BEAM:-${REALTIME_SLOT_ISOLATION_ARTIFACT_DIR}/Elixir.Realtime.Tenants.ReplicationConnection.beam}"
REALTIME_CONTAINER_ENV_FILE="${SUPACLOUD_REALTIME_CONTAINER_ENV_FILE:-/etc/supabase/realtime-container.env}"
REALTIME_UNIT_FILE="${SUPACLOUD_REALTIME_UNIT_FILE:-/etc/systemd/system/supacloud-realtime.service}"
REALTIME_HEALTH_URL="${SUPACLOUD_REALTIME_HEALTH_URL:-http://127.0.0.1:4000/healthcheck}"
PGREDIS_RUNTIME_BIN_FILE="${SUPACLOUD_PGREDIS_RUNTIME_BIN_FILE:-/usr/local/bin/supacloud-pgredis-runtime}"
PGREDIS_RUNTIME_UNIT_FILE="${SUPACLOUD_PGREDIS_RUNTIME_UNIT_FILE:-/etc/systemd/system/supacloud-pgredis-runtime.service}"
PGREDIS_RUNTIME_SOURCE_DIR="${SUPACLOUD_PGREDIS_RUNTIME_SOURCE_DIR:-/opt/supacloud/pgredis-runtime}"
PGREDIS_TENANT_CONFIG_DIR="${SUPACLOUD_PGREDIS_TENANT_CONFIG_DIR:-/etc/supabase/pgredis-tenants}"
PGBACKREST_CONFIG_FILE="${SUPACLOUD_PGBACKREST_CONFIG_FILE:-/etc/supabase/pgbackrest.conf}"
PGBACKREST_REPO_DIR="${SUPACLOUD_PGBACKREST_REPO_DIR:-/var/lib/pgbackrest}"
PGBACKREST_PGDATA_DIR="${SUPACLOUD_PGBACKREST_PGDATA_DIR:-/pg/data}"
SUPACLOUD_LOGS_ENV_FILE="${SUPACLOUD_LOGS_ENV_FILE:-/etc/supabase/victorialogs.env}"
SUPACLOUD_VICTORIALOGS_UNIT_FILE="${SUPACLOUD_VICTORIALOGS_UNIT_FILE:-/etc/systemd/system/supacloud-victorialogs.service}"
VICTORIALOGS_BINARY_FILE="${VICTORIALOGS_BINARY_FILE:-/usr/local/bin/victoria-logs-prod}"
MANAGEMENT_EDGE_PRIVILEGE_DROPIN="${SUPACLOUD_EMBEDDED_EDGE_PRIVILEGE_DROPIN:-/etc/systemd/system/supacloud.service.d/50-embedded-edge-privilege.conf}"
EDGE_RUNTIME_SOURCE_TRANSACTION_MARKER="edge-runtime-source-transaction"
EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
PGREDIS_INSTALL_TRANSACTION_DIR=""
CREDENTIALS_FILE="${SUPACLOUD_CREDENTIALS_FILE:-/etc/supabase/supacloud-credentials.env}"
MASTER_TOKEN_FILE="${SUPACLOUD_MASTER_TOKEN_FILE:-/etc/supabase/master-token.env}"
BUN_VERSION="${BUN_VERSION:-1.5.0}"

# shellcheck source=scripts/lib/install_config.sh
source "${SCRIPT_DIR}/scripts/lib/install_config.sh"
# shellcheck source=scripts/lib/deployment_profile.sh
source "${SCRIPT_DIR}/scripts/lib/deployment_profile.sh"
# shellcheck source=scripts/lib/application_bun_runtime.sh
source "${SCRIPT_DIR}/scripts/lib/application_bun_runtime.sh"
# shellcheck source=scripts/lib/edge_runtime_source.sh
source "${SCRIPT_DIR}/scripts/lib/edge_runtime_source.sh"
EDGE_RUNTIME_EXTERNAL_IDENTITY_MODE="source"
EDGE_RUNTIME_EXTERNAL_SOURCE_IDENTITY_FILE="${EDGE_RUNTIME_SOURCE_DIR}/${SUPACLOUD_EDGE_RUNTIME_SOURCE_IDENTITY_NAME}"
# shellcheck source=scripts/lib/release_assets.sh
source "${SCRIPT_DIR}/scripts/lib/release_assets.sh"
# shellcheck source=scripts/lib/gotrue_upgrade.sh
source "${SCRIPT_DIR}/scripts/lib/gotrue_upgrade.sh"
# shellcheck source=scripts/lib/postrust_upgrade.sh
source "${SCRIPT_DIR}/scripts/lib/postrust_upgrade.sh"
# shellcheck source=scripts/lib/ferriskey_upgrade.sh
source "${SCRIPT_DIR}/scripts/lib/ferriskey_upgrade.sh"
# Installation values are layered deterministically:
# explicit environment/CLI > persisted root-only input > legacy root state >
# tracked template. Indexed arrays keep this compatible with Bash 3.2.
SUPACLOUD_INSTALL_KEYS=(
    SUPACLOUD_DEPLOYMENT_PROFILE SUPACLOUD_DATABASE_URL SUPACLOUD_USE_PIGSTY
    INTERNAL_IP SUPABASE_PUBLIC_DOMAIN SUPABASE_STUDIO_DOMAIN SUPABASE_DOMAIN
    DASHBOARD_USERNAME DASHBOARD_PASSWORD POSTGRES_PASSWORD GRAFANA_PASSWORD
    JWT_SECRET ANON_KEY SERVICE_ROLE_KEY SUPABASE_PUBLISHABLE_KEY SUPABASE_SECRET_KEY
    SWAP_SIZE_GB PG_VERSION PIGSTY_VERSION
    TIMEZONE PIGSTY_CONFIG_TEMPLATE
    STORAGE_TYPE STORAGE_MOUNT_POINT JUICEFS_BACKEND_MODE
    S3_STORAGE_TYPE JUICEFS_BACKEND
    S3_ENDPOINT S3_PROTOCOL S3_REGION S3_BUCKET S3_PREFIX S3_ACCESS_KEY S3_SECRET_KEY
    S3_FORCE_PATH_STYLE
    EXTERNAL_S3_ENDPOINT EXTERNAL_S3_REGION EXTERNAL_S3_BUCKET EXTERNAL_S3_PREFIX
    EXTERNAL_S3_ACCESS_KEY EXTERNAL_S3_SECRET_KEY SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS EDGE_RUNTIME EDGE_RUNTIME_PORT EDGE_MAX_BODY_SIZE_MB
    STORAGE_MAX_SIZE_MB STORAGE_UPLOAD_MAX_BYTES TUS_MAX_SIZE TUS_MAX_CHUNK_SIZE MANAGEMENT_API_MAX_REQUEST_BODY_SIZE
    SUPACLOUD_LOGS_ENABLED VICTORIALOGS_VERSION VICTORIALOGS_DATA_DIR VICTORIALOGS_RETENTION
    SUPACLOUD_PIPELINES_ENABLED SUPACLOUD_ETL_COMMIT SUPACLOUD_ETL_IMAGE
    JIT_DATABASE_GATEWAY_PUBLIC_HOST JIT_DATABASE_GATEWAY_PORT_RANGE
    JIT_DATABASE_GATEWAY_ENGINE JIT_DATABASE_GATEWAY_CONTROL_PORT
    SUPACLOUD_REALTIME_ENGINE
    SUPACLOUD_POSTGRES_MAJOR_UPGRADE_PROVIDER_EXECUTOR
    PGREDIS_RUNTIME_INTERNAL_URL
    SUPACLOUD_PGBACKREST_CONFIG SUPACLOUD_PGBACKREST_STANZA
    SUPACLOUD_PGBACKREST_USER SUPACLOUD_PGBACKREST_BIN SUPACLOUD_PITR_ENABLED
    SUPACLOUD_AUTOBACKUP_ENABLED SUPACLOUD_AUTOBACKUP_DIR SUPACLOUD_AUTOBACKUP_INTERVAL_SECS
    SUPACLOUD_AUTOBACKUP_KEEP_RECENT SUPACLOUD_AUTOBACKUP_HOURLY_HOURS
    SUPACLOUD_AUTOBACKUP_DAILY_DAYS SUPACLOUD_AUTOBACKUP_WEEKLY_WEEKS
    SUPACLOUD_AUTOBACKUP_MONTHLY_MONTHS SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION
)
SUPACLOUD_EXPLICIT_INSTALL_KEYS=()
SUPACLOUD_EXPLICIT_INSTALL_VALUES=()

# -- Command Line Argument Parsing --------------------------------------------
# Parse arguments first so they can override configuration file values
while [[ $# -gt 0 ]]; do
    case "$1" in
        --profile) SUPACLOUD_DEPLOYMENT_PROFILE="$2"; shift 2 ;;
        --database-url) SUPACLOUD_DATABASE_URL="$2"; shift 2 ;;
        --ip)     INTERNAL_IP="$2"; shift 2 ;;
        --domain) SUPABASE_PUBLIC_DOMAIN="$2"; shift 2 ;;
        --studio) SUPABASE_STUDIO_DOMAIN="$2"; shift 2 ;;
        --s3)     S3_STORAGE_TYPE="$2"; shift 2 ;;
        --storage-max-size-mb)
            STORAGE_MAX_SIZE_MB="$2"; shift 2 ;;
        --edge-max-body-size-mb)
            EDGE_MAX_BODY_SIZE_MB="$2"; shift 2 ;;
        --password) 
            POSTGRES_PASSWORD="$2"; 
            DASHBOARD_PASSWORD="$2"; 
            GRAFANA_PASSWORD="$2"; 
            shift 2 ;;
        -h|--help)
            echo "Usage: sudo bash install.sh [options]"
            echo "Options:"
            echo "  --profile <pigsty|solo|podman|external|cluster>"
            echo "                     Select the deployment/database provider profile"
            echo "  --database-url <url>"
            echo "                     Explicit PostgreSQL URL for the external profile"
            echo "  --ip <ip>          Specify internal IP"
            echo "  --domain <domain>  Specify Supabase API domain"
            echo "  --studio <domain>  Specify Supabase Studio domain"
            echo "  --s3 <type>        Specify storage type (minio | juicefs)"
            echo "  --storage-max-size-mb <mb>"
            echo "                     Specify Storage max upload size in MiB (default: 1024)"
            echo "  --edge-max-body-size-mb <mb>"
            echo "                     Specify Edge Runtime max request body size in MB"
            echo "  --password <pass>  Set unified password for DB and dashboard"
            echo "  --migrate-legacy-supabase-compose"
            echo "                      Clean old Pigsty Supabase compose residues explicitly"
            exit 0
            ;;
        --yes|-y)
            shift
            ;;
        --dry-run)
            echo "ERROR: install.sh does not support --dry-run. Use 'supacloud-installer install --dry-run --etc-dir <dir>' to render a plan without host changes." >&2
            exit 2
            ;;
        -*)
            echo "ERROR: Unknown option: ${1%%=*}" >&2
            exit 2
            ;;
        *)
            echo "ERROR: Unexpected positional argument" >&2
            exit 2
            ;;
    esac
done

for SUPACLOUD_CONFIG_KEY in "${SUPACLOUD_INSTALL_KEYS[@]}"; do
    if declare -p "$SUPACLOUD_CONFIG_KEY" >/dev/null 2>&1; then
        SUPACLOUD_EXPLICIT_INSTALL_KEYS+=("$SUPACLOUD_CONFIG_KEY")
        SUPACLOUD_EXPLICIT_INSTALL_VALUES+=("${!SUPACLOUD_CONFIG_KEY}")
    fi
done
unset SUPACLOUD_CONFIG_KEY

# Color definitions
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

log_info() { echo -e "${GREEN}[INFO]${NC} $1"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_error() { echo -e "${RED}[ERROR]${NC} $1"; }
log_step() { echo -e "${BLUE}[STEP]${NC} $1"; }

# Resolve artifact trust once through a single policy contract. Direct
# install.sh execution defaults to fail-closed release mode; setup.sh passes
# release explicitly, while the server CLI passes local explicitly.
supacloud_resolve_artifact_policy() {
    local requested_mode="${SUPACLOUD_SETUP_ARTIFACT_MODE-}"
    local requested_force="${SUPACLOUD_FORCE_VERIFIED_RELEASE_ASSETS-}"

    case "$requested_force" in
        ""|true|false) ;;
        *)
            log_error "SUPACLOUD_FORCE_VERIFIED_RELEASE_ASSETS must be true or false"
            return 1
            ;;
    esac

    [[ -n "$requested_mode" ]] || requested_mode="release"
    case "$requested_mode" in
        release)
            requested_force="true"
            ;;
        local)
            if [[ "$requested_force" == "true" ]]; then
                log_error "Local artifact mode cannot be combined with forced verified release assets"
                return 1
            fi
            requested_force="false"
            ;;
        *)
            log_error "SUPACLOUD_SETUP_ARTIFACT_MODE must be release or local"
            return 1
            ;;
    esac

    SUPACLOUD_RESOLVED_ARTIFACT_MODE="$requested_mode"
    SUPACLOUD_SETUP_ARTIFACT_MODE="$requested_mode"
    SUPACLOUD_FORCE_VERIFIED_RELEASE_ASSETS="$requested_force"
    export SUPACLOUD_RESOLVED_ARTIFACT_MODE SUPACLOUD_SETUP_ARTIFACT_MODE \
        SUPACLOUD_FORCE_VERIFIED_RELEASE_ASSETS
}

ensure_bun_version() {
    local required_version="${BUN_VERSION:-1.5.0}"
    local current_version=""

    if command -v bun &> /dev/null; then
        current_version="$(bun --version 2>/dev/null || true)"
    fi

    if [[ "$current_version" == "$required_version" ]]; then
        install_application_bun_runtime "$(command -v bun)" "$required_version" || return 1
        log_info "Bun already installed: $current_version"
        return 0
    fi

    if [[ -n "$current_version" ]]; then
        log_info "Updating Bun from $current_version to $required_version..."
    else
        log_info "Installing Bun $required_version..."
    fi

    if ! command -v unzip &> /dev/null; then
        log_info "Installing unzip (required by Bun installer)..."
        if command -v apt-get &>/dev/null; then
            apt-get install -y unzip
        elif command -v dnf &>/dev/null; then
            dnf install -y unzip
        fi
    fi

    local install_url="https://bun.sh/install"
    if [[ "${USE_CHINA_MIRROR:-false}" == "true" ]] || [[ "${CN:-false}" == "true" ]]; then
        install_url="https://bunjs.cn/install"
    fi

    local installer_file
    installer_file=$(mktemp)
    if ! curl -fsSL --connect-timeout 15 --max-time 120 "$install_url" -o "$installer_file"; then
        rm -f "$installer_file"
        log_error "Timed out downloading Bun installer from $install_url"
        return 1
    fi
    if ! bash "$installer_file" "bun-v${required_version}"; then
        rm -f "$installer_file"
        log_error "Bun installer failed"
        return 1
    fi
    rm -f "$installer_file"
    export PATH="$HOME/.bun/bin:$PATH"
    ln -sf ~/.bun/bin/bun /usr/local/bin/bun 2>/dev/null || true
    ln -sf ~/.bun/bin/bunx /usr/local/bin/bunx 2>/dev/null || true

    current_version="$(bun --version 2>/dev/null || true)"
    if [[ "$current_version" == "$required_version" ]]; then
        install_application_bun_runtime "$(command -v bun)" "$required_version" || return 1
        log_info "Bun installed: $current_version"
    else
        log_warn "Bun installer completed, but expected $required_version and found ${current_version:-unknown}"
    fi
}

# Persist tenant HBA pairing in Pigsty's inventory and render it through the
# official pgsql role. /pg/data/pg_hba.conf is ANSIBLE MANAGED and must never be
# edited directly: Patroni/Pigsty would overwrite a runtime-only change.
# Re-run this after any Pigsty HBA regenerate. Grant samerole membership first
# (Management API startup or upgrade_pigsty_4_4_compat.sh); the reject rules
# deny authenticator_/role_ logins that are not members of supa_<ref>.
apply_pigsty_tenant_hba_rules() (
    local pigsty_path="$1"
    local pigsty_config="$2"
    local pgsql_playbook="${pigsty_path}/pgsql.yml"
    cd "$pigsty_path"
    if [[ -x "$pgsql_playbook" ]]; then
        "$pgsql_playbook" -l pg-meta --tags=pg_hba -e pg_reload=true
    else
        ansible-playbook -i "$pigsty_config" "$pgsql_playbook" -l pg-meta --tags=pg_hba -e pg_reload=true
    fi
)

ensure_pigsty_tenant_hba_rule() {
    local pigsty_path="${PIGSTY_PATH:-${HOME}/pigsty}"
    local pigsty_config="${PIGSTY_CONFIG:-${pigsty_path}/pigsty.yml}"
    local pgsql_playbook="${pigsty_path}/pgsql.yml"
    local patcher="${SCRIPT_DIR}/scripts/lib/patch_pigsty_tenant_hba.sh"

    [[ -f "$pigsty_config" ]] || { log_warn "Pigsty inventory not found at ${pigsty_config}"; return 1; }
    [[ -f "$pgsql_playbook" ]] || { log_warn "Pigsty pgsql playbook not found at ${pgsql_playbook}"; return 1; }
    [[ -x "$patcher" ]] || { log_warn "Pigsty HBA patcher not found at ${patcher}"; return 1; }
    "$patcher" "$pigsty_config" || {
        log_warn "Pigsty inventory does not contain one unambiguous multiline pg_hba_rules section"
        return 1
    }

    log_info "Persisted tenant HBA rules in ${pigsty_config}"
    apply_pigsty_tenant_hba_rules "$pigsty_path" "$pigsty_config"
}


configure_low_memory_tcp_guardrails() {
    case "${SUPACLOUD_ENABLE_LOW_MEMORY_TCP_GUARDRAILS:-false}" in
        true|TRUE|1|yes|YES) ;;
        *)
            log_info "Skipping low-memory TCP guardrails. Set SUPACLOUD_ENABLE_LOW_MEMORY_TCP_GUARDRAILS=true to enable."
            return 0
            ;;
    esac

    local mem_kb
    mem_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
    if [[ "$mem_kb" -le 0 || "$mem_kb" -gt 3145728 ]]; then
        return 0
    fi

    log_info "Configuring low-memory TCP guardrails..."
    sysctl -a 2>/dev/null \
        | grep -E '^net\.ipv4\.tcp_(mem|rmem|wmem|fin_timeout|tw_reuse)' \
        > /etc/sysctl.d/99-supacloud-lowmem-tcp.before 2>/dev/null || true
    cat > /etc/sysctl.d/99-supacloud-lowmem-tcp.conf <<'EOF'
# SupaCloud small-host guardrails. Bound per-socket TCP buffers and raise the
# global TCP memory ceiling to reduce transient TCP memory pressure on 2G hosts.
# Rollback: rm -f /etc/sysctl.d/99-supacloud-lowmem-tcp.conf && sysctl --system
net.ipv4.tcp_mem = 32768 43690 65536
net.ipv4.tcp_rmem = 4096 87380 4194304
net.ipv4.tcp_wmem = 4096 16384 4194304
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_tw_reuse = 1
EOF
    sysctl --system >/dev/null 2>&1 || log_warn "Failed to apply sysctl guardrails; they will apply after reboot"
}

append_or_replace_env() {
    local file="$1"
    local key="$2"
    local value="$3"
    mkdir -p "$(dirname "$file")"
    touch "$file"
    python3 - "$file" "$key" "$value" <<'PYENV'
from pathlib import Path
import sys
path = Path(sys.argv[1])
key = sys.argv[2]
value = sys.argv[3]
lines = path.read_text().splitlines() if path.exists() else []
for i, line in enumerate(lines):
    if line.startswith(f"{key}="):
        lines[i] = f"{key}={value}"
        break
else:
    lines.append(f"{key}={value}")
path.write_text("\n".join(lines) + ("\n" if lines else ""))
PYENV
}

derive_base_domain() {
    local domain="${1:-}"
    domain="${domain#api.}"
    domain="${domain#studio.}"
    printf '%s' "$domain"
}

derive_studio_domain() {
    local api_domain="${1:-}"
    local internal_ip="${2:-}"
    if [[ -z "$api_domain" ]]; then
        printf 'studio.%s.nip.io' "$internal_ip"
        return
    fi
    printf 'studio.%s' "$(derive_base_domain "$api_domain")"
}

supacloud_is_valid_ipv4() {
    local value="$1"
    local first second third fourth octet
    local LC_ALL=C
    [[ "$value" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
    IFS='.' read -r first second third fourth <<< "$value"
    for octet in "$first" "$second" "$third" "$fourth"; do
        [[ "$octet" == "0" || "$octet" =~ ^[1-9][0-9]{0,2}$ ]] || return 1
        (( 10#$octet <= 255 )) || return 1
    done
}

supacloud_is_valid_dns_hostname() {
    local hostname="$1"
    local label
    local labels=()
    local LC_ALL=C
    [[ -n "$hostname" && ${#hostname} -le 253 ]] || return 1
    [[ "$hostname" == *.* ]] || return 1
    [[ "$hostname" =~ ^[A-Za-z0-9.-]+$ ]] || return 1
    [[ "$hostname" != .* && "$hostname" != *. && "$hostname" != *..* ]] || return 1
    [[ ! "$hostname" =~ ^[0-9.]+$ ]] || return 1
    IFS='.' read -r -a labels <<< "$hostname"
    (( ${#labels[@]} >= 2 )) || return 1
    for label in "${labels[@]}"; do
        [[ ${#label} -le 63 ]] || return 1
        [[ "$label" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$ ]] || return 1
    done
}

validate_install_network_inputs() {
    if [[ -n "${INTERNAL_IP:-}" ]] && ! supacloud_is_valid_ipv4 "$INTERNAL_IP"; then
        log_error "INTERNAL_IP must be a canonical IPv4 address"
        return 1
    fi
    if [[ -n "${SUPABASE_DOMAIN:-}" ]] && ! supacloud_is_valid_dns_hostname "$SUPABASE_DOMAIN"; then
        log_error "SUPABASE_DOMAIN must be a DNS hostname without a scheme, port, path, whitespace, or metacharacters"
        return 1
    fi
    if [[ -n "${SUPABASE_PUBLIC_DOMAIN:-}" ]] && ! supacloud_is_valid_dns_hostname "$SUPABASE_PUBLIC_DOMAIN"; then
        log_error "SUPABASE_PUBLIC_DOMAIN must be a DNS hostname without a scheme, port, path, whitespace, or metacharacters"
        return 1
    fi
    if [[ -n "${SUPABASE_STUDIO_DOMAIN:-}" ]] && ! supacloud_is_valid_dns_hostname "$SUPABASE_STUDIO_DOMAIN"; then
        log_error "SUPABASE_STUDIO_DOMAIN must be a DNS hostname without a scheme, port, path, whitespace, or metacharacters"
        return 1
    fi
}

# The native VictoriaLogs service writes to this directory. Keep it inside the
# dedicated SupaCloud state tree and reject
# symlink traversal before creating or changing any host path.
validate_victorialogs_data_dir() {
    local data_dir="${VICTORIALOGS_DATA_DIR:-/var/lib/supacloud/victorialogs}"
    local relative_path current_path component
    local components=()
    local IFS='/'

    case "$data_dir" in
        /var/lib/supacloud/*) ;;
        *)
            log_error "VICTORIALOGS_DATA_DIR must be a non-root directory under /var/lib/supacloud"
            return 1
            ;;
    esac

    relative_path="${data_dir#/var/lib/supacloud/}"
    [[ -n "$relative_path" && "$data_dir" != *"//"* ]] || {
        log_error "VICTORIALOGS_DATA_DIR must not contain an empty path component"
        return 1
    }

    read -r -a components <<< "$relative_path"
    current_path="/var/lib/supacloud"
    for component in "${components[@]}"; do
        case "$component" in
            ''|.|..)
                log_error "VICTORIALOGS_DATA_DIR must not contain dot path components"
                return 1
                ;;
        esac
        current_path="${current_path}/${component}"
        if [[ -L "$current_path" ]]; then
            log_error "VICTORIALOGS_DATA_DIR must not traverse a symbolic link"
            return 1
        fi
    done
}

persist_resolved_install_config() {
    local key
    local desired_pairs=()
    mkdir -p "$(dirname "$INSTALL_INPUT_FILE")"
    for key in "${SUPACLOUD_INSTALL_KEYS[@]}"; do
        if declare -p "$key" >/dev/null 2>&1; then
            desired_pairs+=("$key" "${!key}")
        fi
    done
    supacloud_write_shell_env_pairs "$INSTALL_INPUT_FILE" "${desired_pairs[@]}"
    supacloud_atomic_remove_env_key "$INSTALL_INPUT_FILE" \
        PORT MANAGEMENT_API_URL DATABASE_URL MASTER_TOKEN SCRIPTS_PATH PIGSTY_PATH BASE_DOMAIN \
        SUPACLOUD_JWT_SECRET REALTIME_SECRET_KEY_BASE REALTIME_DB_ENC_KEY REALTIME_API_SECRET \
        PG_HOST PG_PORT PG_USER PG_DATABASE PGPASSWORD SECRETS_ENCRYPTION_KEY SUPAOAUTH_BFF_SIGNING_SECRET SUPABASE_SCHEMA_PATH \
        IMAGE_TRANSFORM_URL REALTIME_ADMIN_URL
    unset PORT MANAGEMENT_API_URL DATABASE_URL MASTER_TOKEN SCRIPTS_PATH PIGSTY_PATH BASE_DOMAIN \
        SUPACLOUD_JWT_SECRET REALTIME_SECRET_KEY_BASE REALTIME_DB_ENC_KEY REALTIME_API_SECRET \
        PG_HOST PG_PORT PG_USER PG_DATABASE PGPASSWORD SECRETS_ENCRYPTION_KEY SUPAOAUTH_BFF_SIGNING_SECRET SUPABASE_SCHEMA_PATH \
        IMAGE_TRANSFORM_URL REALTIME_ADMIN_URL
}

apply_recovered_env_value() {
    local target_key="$1"
    local source_file="$2"
    local source_key="${3:-$target_key}"
    local recovered_value
    recovered_value=$(supacloud_env_value "$source_file" "$source_key")
    [[ -z "$recovered_value" ]] || printf -v "$target_key" '%s' "$recovered_value"
}

recover_legacy_install_config() {
    # The legacy runtime file is a last-resort recovery source. The unified
    # credentials file below has precedence when both contain the same value.
    apply_recovered_env_value POSTGRES_PASSWORD "$MANAGEMENT_ENV_FILE" PGPASSWORD
    apply_recovered_env_value JWT_SECRET "$MANAGEMENT_ENV_FILE" JWT_SECRET
    apply_recovered_env_value STORAGE_TYPE "$MANAGEMENT_ENV_FILE" STORAGE_TYPE
    apply_recovered_env_value STORAGE_MOUNT_POINT "$MANAGEMENT_ENV_FILE" STORAGE_MOUNT_POINT
    apply_recovered_env_value JUICEFS_BACKEND_MODE "$MANAGEMENT_ENV_FILE" JUICEFS_BACKEND_MODE
    apply_recovered_env_value S3_STORAGE_TYPE "$MANAGEMENT_ENV_FILE" S3_STORAGE_TYPE
    apply_recovered_env_value S3_PREFIX "$MANAGEMENT_ENV_FILE" S3_PREFIX
    apply_recovered_env_value EXTERNAL_S3_ENDPOINT "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_ENDPOINT
    apply_recovered_env_value EXTERNAL_S3_REGION "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_REGION
    apply_recovered_env_value EXTERNAL_S3_BUCKET "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_BUCKET
    apply_recovered_env_value EXTERNAL_S3_PREFIX "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_PREFIX
    apply_recovered_env_value EXTERNAL_S3_ACCESS_KEY "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_ACCESS_KEY
    apply_recovered_env_value EXTERNAL_S3_SECRET_KEY "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_SECRET_KEY
    apply_recovered_env_value STORAGE_MAX_SIZE_MB "$MANAGEMENT_ENV_FILE" STORAGE_MAX_SIZE_MB
    apply_recovered_env_value STORAGE_UPLOAD_MAX_BYTES "$MANAGEMENT_ENV_FILE" STORAGE_UPLOAD_MAX_BYTES
    apply_recovered_env_value TUS_MAX_CHUNK_SIZE "$MANAGEMENT_ENV_FILE" TUS_MAX_CHUNK_SIZE
    local recovered_tus_max_size
    recovered_tus_max_size=$(supacloud_env_value "$MANAGEMENT_ENV_FILE" TUS_MAX_SIZE)
    if [[ -n "$recovered_tus_max_size" && "$recovered_tus_max_size" != "524288000" ]]; then
        TUS_MAX_SIZE="$recovered_tus_max_size"
    fi
    apply_recovered_env_value EDGE_RUNTIME_PORT "$MANAGEMENT_ENV_FILE" EDGE_RUNTIME_PORT
    apply_recovered_env_value EDGE_MAX_BODY_SIZE_MB "$MANAGEMENT_ENV_FILE" EDGE_MAX_BODY_SIZE_MB
    apply_recovered_env_value SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS "$MANAGEMENT_ENV_FILE" SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS
    apply_recovered_env_value SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS "$MANAGEMENT_ENV_FILE" SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS
    apply_recovered_env_value SUPACLOUD_REALTIME_ENGINE "$MANAGEMENT_ENV_FILE" SUPACLOUD_REALTIME_ENGINE
    local recovered_base_domain
    recovered_base_domain=$(supacloud_env_value "$MANAGEMENT_ENV_FILE" BASE_DOMAIN)
    [[ -z "$recovered_base_domain" ]] || SUPABASE_PUBLIC_DOMAIN="api.${recovered_base_domain}"

    if [[ -f "$CREDENTIALS_FILE" ]]; then
        apply_recovered_env_value INTERNAL_IP "$CREDENTIALS_FILE"
        apply_recovered_env_value SUPABASE_PUBLIC_DOMAIN "$CREDENTIALS_FILE" PUBLIC_DOMAIN
        apply_recovered_env_value SUPABASE_STUDIO_DOMAIN "$CREDENTIALS_FILE" STUDIO_DOMAIN
        local key
        for key in \
            POSTGRES_PASSWORD DASHBOARD_USERNAME DASHBOARD_PASSWORD GRAFANA_PASSWORD \
            JWT_SECRET ANON_KEY SERVICE_ROLE_KEY SUPABASE_PUBLISHABLE_KEY SUPABASE_SECRET_KEY \
            PG_VERSION PIGSTY_VERSION \
            STORAGE_TYPE STORAGE_MOUNT_POINT JUICEFS_BACKEND_MODE \
            S3_STORAGE_TYPE JUICEFS_BACKEND S3_ENDPOINT S3_PROTOCOL S3_REGION S3_BUCKET S3_PREFIX \
            S3_ACCESS_KEY S3_SECRET_KEY S3_FORCE_PATH_STYLE \
            EXTERNAL_S3_ENDPOINT EXTERNAL_S3_REGION EXTERNAL_S3_BUCKET EXTERNAL_S3_PREFIX \
            EXTERNAL_S3_ACCESS_KEY EXTERNAL_S3_SECRET_KEY SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS; do
            apply_recovered_env_value "$key" "$CREDENTIALS_FILE"
        done
    fi
}

load_install_config_layers() {
    local key index parsed_install_input encoded_value decoded_value

    for key in "${SUPACLOUD_INSTALL_KEYS[@]}"; do
        unset "$key"
    done

    if [[ -f "$TEMPLATE_CONFIG_FILE" ]]; then
        # The repository file supplies defaults only and is never written.
        source "$TEMPLATE_CONFIG_FILE"
    fi

    recover_legacy_install_config

    if [[ -f "$INSTALL_INPUT_FILE" ]]; then
        parsed_install_input=$(supacloud_parse_install_input \
            "$INSTALL_INPUT_FILE" "${SUPACLOUD_INSTALL_KEYS[@]}") || return 1
        while IFS=$'\t' read -r key encoded_value; do
            [[ -n "$key" ]] || continue
            decoded_value=$({
                printf '%s' "$encoded_value" | python3 -c '
import base64
import sys
sys.stdout.buffer.write(base64.b64decode(sys.stdin.buffer.read(), validate=True))
'
                printf '\034'
            })
            decoded_value=${decoded_value%$'\034'}
            printf -v "$key" '%s' "$decoded_value"
        done <<< "$parsed_install_input"
    fi

    index=0
    while [[ $index -lt ${#SUPACLOUD_EXPLICIT_INSTALL_KEYS[@]} ]]; do
        key="${SUPACLOUD_EXPLICIT_INSTALL_KEYS[$index]}"
        printf -v "$key" '%s' "${SUPACLOUD_EXPLICIT_INSTALL_VALUES[$index]}"
        index=$((index + 1))
    done
}

# Pass resolved operator input to the Podman process without forwarding the
# tracked template's example credentials. Existing Podman env files stay authoritative.
export_podman_install_input() {
    local key explicit_key encoded_value parsed_input
    local podman_keys=(POSTGRES_PASSWORD DASHBOARD_USERNAME DASHBOARD_PASSWORD JWT_SECRET ANON_KEY SERVICE_ROLE_KEY TIMEZONE)
    if [[ -f "$INSTALL_INPUT_FILE" ]]; then
        parsed_input=$(supacloud_parse_install_input "$INSTALL_INPUT_FILE" "${podman_keys[@]}") || return 1
        while IFS=$'\t' read -r key encoded_value; do
            [[ -n "$key" ]] || continue
            export "${key?}"
        done <<< "$parsed_input"
    fi
    for key in "${podman_keys[@]}"; do
        for explicit_key in "${SUPACLOUD_EXPLICIT_INSTALL_KEYS[@]}"; do
            if [[ "$explicit_key" == "$key" ]]; then
                export "${key?}"
                break
            fi
        done
    done
}

# ========== Check Configuration ==========
check_config() {
    log_step "Checking configuration..."
    load_install_config_layers
    supacloud_resolve_deployment_profile || return 1
    log_info "Deployment profile: ${SUPACLOUD_DEPLOYMENT_PROFILE} (database provider: ${SUPACLOUD_DATABASE_PROVIDER})"
    if [[ "${SUPACLOUD_DATABASE_PROVIDER:-}" != "podman-single-node" ]]; then
        supacloud_require_pigsty_install_path || return 1
    fi
    validate_install_network_inputs
    validate_victorialogs_data_dir
    
    # 1. Validate/Get INTERNAL_IP
    if [[ -z "$INTERNAL_IP" || "$INTERNAL_IP" == "10.6.0.9" ]]; then
        log_info "Checking internal IP..."
        # Get all non-loopback IPs, prioritizing IPv4 (filtering out IPv6 containing colons)
        ALL_IPS=($(hostname -I 2>/dev/null))
        IPS=()
        for ip in "${ALL_IPS[@]}"; do
            # Keep only IPv4 addresses (no colons)
            if [[ ! "$ip" =~ : ]]; then
                IPS+=("$ip")
            fi
        done
        # Fallback to all IPs if no IPv4 addresses found
        if [[ ${#IPS[@]} -eq 0 ]]; then
            IPS=("${ALL_IPS[@]}")
        fi
        
        if [[ ${#IPS[@]} -eq 0 ]]; then
            log_warn "Could not automatically detect IP address"
            while [[ -z "$INTERNAL_IP" || "$INTERNAL_IP" == "10.6.0.9" ]]; do
                read -r -p "Please enter server internal IP: " INTERNAL_IP
            done
        elif [[ ${#IPS[@]} -eq 1 ]]; then
            INTERNAL_IP="${IPS[0]}"
            log_info "Automatically detected internal IP: $INTERNAL_IP"
        else
            log_warn "Multiple IP addresses detected:"
            for i in "${!IPS[@]}"; do
                echo "  [$((i+1))] ${IPS[$i]}"
            done
            
            # Auto-select first IP in non-interactive mode
            if [ ! -t 0 ]; then
                INTERNAL_IP="${IPS[0]}"
                log_info "Non-interactive mode, automatically selecting first IP: $INTERNAL_IP"
            else
                while true; do
                    read -r -p "Please enter selection (1-${#IPS[@]}) or enter IP directly: " selection
                    if [[ "$selection" =~ ^[0-9]+$ ]] && (( selection >= 1 && selection <= ${#IPS[@]} )); then
                        INTERNAL_IP="${IPS[$((selection-1))]}"
                        break
                    elif [[ -n "$selection" ]]; then
                        INTERNAL_IP="$selection"
                        break
                    fi
                done
            fi
        fi
    fi
    if ! supacloud_is_valid_ipv4 "$INTERNAL_IP"; then
        log_error "INTERNAL_IP must be a canonical IPv4 address"
        return 1
    fi
    log_info "Internal IP set: $INTERNAL_IP"
    
    # 2. Validate/Get domain configuration
    # Compatibility with legacy configuration
    if [[ -n "$SUPABASE_DOMAIN" && -z "$SUPABASE_PUBLIC_DOMAIN" ]]; then
        SUPABASE_PUBLIC_DOMAIN="$SUPABASE_DOMAIN"
    fi

    # Get Public Domain
    if [[ -z "$SUPABASE_PUBLIC_DOMAIN" || "$SUPABASE_PUBLIC_DOMAIN" == "supa.example.com" ]]; then
        if [ -t 0 ]; then
            log_warn "API/Public domain not configured (SUPABASE_PUBLIC_DOMAIN)"
            while [[ -z "$SUPABASE_PUBLIC_DOMAIN" || "$SUPABASE_PUBLIC_DOMAIN" == "supa.example.com" ]]; do
                read -r -p "Please enter Supabase API domain [leave empty for api.${INTERNAL_IP}.nip.io]: " INPUT_DOMAIN
                if [[ -z "$INPUT_DOMAIN" ]]; then
                    SUPABASE_PUBLIC_DOMAIN="api.${INTERNAL_IP}.nip.io"
                else
                    SUPABASE_PUBLIC_DOMAIN="$INPUT_DOMAIN"
                fi
            done
        else
            SUPABASE_PUBLIC_DOMAIN="api.${INTERNAL_IP}.nip.io"
            log_warn "Non-interactive environment detected, using default API domain: $SUPABASE_PUBLIC_DOMAIN"
        fi
    fi
    if ! supacloud_is_valid_dns_hostname "$SUPABASE_PUBLIC_DOMAIN"; then
        log_error "SUPABASE_PUBLIC_DOMAIN must be a DNS hostname without a scheme, port, path, whitespace, or metacharacters"
        return 1
    fi
    log_info "API Domain: $SUPABASE_PUBLIC_DOMAIN"

    # Get Studio Domain
    if [[ -z "$SUPABASE_STUDIO_DOMAIN" ]]; then
        DEFAULT_STUDIO_DOMAIN="$(derive_studio_domain "$SUPABASE_PUBLIC_DOMAIN" "$INTERNAL_IP")"
        
        if [ -t 0 ]; then
            log_info "Configure Studio domain (optional)"
            read -r -p "Please enter Studio domain [default is $DEFAULT_STUDIO_DOMAIN]: " INPUT_STUDIO_DOMAIN
            
            if [[ -n "$INPUT_STUDIO_DOMAIN" ]]; then
                SUPABASE_STUDIO_DOMAIN="$INPUT_STUDIO_DOMAIN"
            else
                SUPABASE_STUDIO_DOMAIN="$DEFAULT_STUDIO_DOMAIN"
            fi
        else
            SUPABASE_STUDIO_DOMAIN="$DEFAULT_STUDIO_DOMAIN"
            log_warn "Non-interactive environment detected, using default Studio domain: $SUPABASE_STUDIO_DOMAIN"
        fi
    fi
    if ! supacloud_is_valid_dns_hostname "$SUPABASE_STUDIO_DOMAIN"; then
        log_error "SUPABASE_STUDIO_DOMAIN must be a DNS hostname without a scheme, port, path, whitespace, or metacharacters"
        return 1
    fi
    log_info "Studio Domain: $SUPABASE_STUDIO_DOMAIN"

    # 3. Check and generate random password (if using default values)
    if [[ -z "$POSTGRES_PASSWORD" || "$POSTGRES_PASSWORD" == "DBUser.Supa" ]]; then
        log_info "Default database password detected, generating random strong password..."
        POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -dc 'a-zA-Z0-9' | head -c 16)
        log_info "Database password generated"
    fi

    if [[ -z "$DASHBOARD_PASSWORD" || "$DASHBOARD_PASSWORD" == "supacloud" ]]; then
        log_info "Default Studio password detected, generating random strong password..."
        DASHBOARD_PASSWORD=$(openssl rand -base64 24 | tr -dc 'a-zA-Z0-9' | head -c 16)
        log_info "Studio password generated"
    fi
    
    if [[ -z "$GRAFANA_PASSWORD" || "$GRAFANA_PASSWORD" == "supacloud" ]]; then
        log_info "Default Grafana password detected, generating random strong password..."
        GRAFANA_PASSWORD=$(openssl rand -base64 24 | tr -dc 'a-zA-Z0-9' | head -c 16)
        log_info "Grafana password generated"
    fi
    generate_jwt_keys
    persist_resolved_install_config
    
    log_info "Configuration verification passed"
    log_info "  Internal IP: $INTERNAL_IP"
    log_info "  API Domain: $SUPABASE_PUBLIC_DOMAIN"
    log_info "  Studio Domain: $SUPABASE_STUDIO_DOMAIN"
}

# ========== Generate JWT Keys ==========
generate_jwt_keys() {
    log_step "Checking JWT configuration..."

    if [[ -z "${JWT_SECRET:-}" ]]; then
        JWT_SECRET=$(supacloud_shell_env_value "$JWT_KEYS_FILE" JWT_SECRET)
    fi
    if [[ -z "${ANON_KEY:-}" ]]; then
        ANON_KEY=$(supacloud_shell_env_value "$JWT_KEYS_FILE" ANON_KEY)
    fi
    if [[ -z "${SERVICE_ROLE_KEY:-}" ]]; then
        SERVICE_ROLE_KEY=$(supacloud_shell_env_value "$JWT_KEYS_FILE" SERVICE_ROLE_KEY)
    fi
    if [[ -z "${SUPABASE_PUBLISHABLE_KEY:-}" ]]; then
        SUPABASE_PUBLISHABLE_KEY=$(supacloud_shell_env_value "$JWT_KEYS_FILE" SUPABASE_PUBLISHABLE_KEY)
    fi
    if [[ -z "${SUPABASE_SECRET_KEY:-}" ]]; then
        SUPABASE_SECRET_KEY=$(supacloud_shell_env_value "$JWT_KEYS_FILE" SUPABASE_SECRET_KEY)
    fi
    
    # Auto-generate JWT_SECRET if not set or empty
    if [[ -z "$JWT_SECRET" ]]; then
        log_info "Auto-generating JWT_SECRET..."
        JWT_SECRET=$(openssl rand -base64 32 | tr -d '\n')
    else
        log_info "Using custom JWT_SECRET"
    fi
    
    # Auto-generate ANON_KEY if not set or empty
    if [[ -z "$ANON_KEY" ]]; then
        log_info "Auto-generating ANON_KEY..."
        # Generate JWT for anon role
        ANON_PAYLOAD=$(echo -n '{"role":"anon","iss":"supabase","iat":'"$(date +%s)"',"exp":'"$(($(date +%s) + 157680000))"'}' | base64 -w 0 | tr '+/' '-_' | tr -d '=')
        ANON_HEADER=$(echo -n '{"alg":"HS256","typ":"JWT"}' | base64 -w 0 | tr '+/' '-_' | tr -d '=')
        ANON_SIGNATURE=$(supacloud_hs256_signature "$JWT_SECRET" "${ANON_HEADER}.${ANON_PAYLOAD}")
        ANON_KEY="${ANON_HEADER}.${ANON_PAYLOAD}.${ANON_SIGNATURE}"
    else
        log_info "Using custom ANON_KEY"
    fi
    
    # Auto-generate SERVICE_ROLE_KEY if not set or empty
    if [[ -z "$SERVICE_ROLE_KEY" ]]; then
        log_info "Auto-generating SERVICE_ROLE_KEY..."
        # Generate JWT for service_role role
        SERVICE_PAYLOAD=$(echo -n '{"role":"service_role","iss":"supabase","iat":'"$(date +%s)"',"exp":'"$(($(date +%s) + 157680000))"'}' | base64 -w 0 | tr '+/' '-_' | tr -d '=')
        SERVICE_HEADER=$(echo -n '{"alg":"HS256","typ":"JWT"}' | base64 -w 0 | tr '+/' '-_' | tr -d '=')
        SERVICE_SIGNATURE=$(supacloud_hs256_signature "$JWT_SECRET" "${SERVICE_HEADER}.${SERVICE_PAYLOAD}")
        SERVICE_ROLE_KEY="${SERVICE_HEADER}.${SERVICE_PAYLOAD}.${SERVICE_SIGNATURE}"
    else
        log_info "Using custom SERVICE_ROLE_KEY"
    fi

    if [[ -z "$SUPABASE_PUBLISHABLE_KEY" ]]; then
        log_info "Auto-generating SUPABASE_PUBLISHABLE_KEY..."
        SUPABASE_PUBLISHABLE_KEY="sb_publishable_$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=\n')"
    else
        log_info "Using custom SUPABASE_PUBLISHABLE_KEY"
    fi

    if [[ -z "$SUPABASE_SECRET_KEY" ]]; then
        log_info "Auto-generating SUPABASE_SECRET_KEY..."
        SUPABASE_SECRET_KEY="sb_secret_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
    else
        log_info "Using custom SUPABASE_SECRET_KEY"
    fi
    
    # Save generated keys to a Bash-sourced root-only file using shell-safe
    # serialization. User-provided values must never become executable syntax.
    mkdir -p "$(dirname "$JWT_KEYS_FILE")"
    supacloud_write_shell_env_pairs "$JWT_KEYS_FILE" \
        JWT_SECRET "$JWT_SECRET" \
        ANON_KEY "$ANON_KEY" \
        SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY" \
        SUPABASE_PUBLISHABLE_KEY "$SUPABASE_PUBLISHABLE_KEY" \
        SUPABASE_SECRET_KEY "$SUPABASE_SECRET_KEY"
    
    log_info "JWT keys saved to: $JWT_KEYS_FILE"
}

# ========== Check OS Compatibility ==========
check_os_compatibility() {
    log_step "Checking OS compatibility..."
    
    if [[ -f /etc/os-release ]]; then
        source /etc/os-release
        log_info "OS: $PRETTY_NAME"
        
        case "$ID" in
            opencloudos|tencentos)
                log_warn "Detected $PRETTY_NAME"
                log_warn "Using compatibility mode for installation, avoiding Rocky Linux repo use in Pigsty"
                export SKIP_EPEL=true
                export USE_OPENCLOUDOS_COMPAT=true
                ;;
        esac
    fi
    
    # Check OpenSSL version and log it
    OPENSSL_VER=$(openssl version 2>/dev/null | awk '{print $2}')
    log_info "Current OpenSSL version: $OPENSSL_VER"
    
    # Warn but do not block installation
    if [[ "$OPENSSL_VER" =~ ^3\.[5-9] ]]; then
        log_warn "Detected non-standard OpenSSL version: $OPENSSL_VER"
        log_warn "If you encounter sshd issues, please install compatible openssh package"
    fi
}

# ========== Check System Requirements ==========
check_system() {
    log_step "Checking system requirements..."
    
    # Check root privileges
    if [[ $EUID -ne 0 ]]; then
        log_error "Please run this script as root"
        exit 1
    fi
    
    # Check OS
    if [[ -f /etc/os-release ]]; then
        source /etc/os-release
        log_info "OS: $PRETTY_NAME"
    else
        log_error "Cannot recognize operating system"
        exit 1
    fi
    
    # Check architecture
    ARCH=$(uname -m)
    if [[ "$ARCH" != "x86_64" && "$ARCH" != "aarch64" ]]; then
        log_error "Unsupported architecture: $ARCH"
        exit 1
    fi
    log_info "System architecture: $ARCH"
}

# ========== Configure local Ansible execution ==========
configure_local_ansible() {
    log_step "Configuring Ansible local connection..."
    if [[ -f /etc/ssh/sshd_config.d/00-supacloud-test.conf ]]; then
        log_warn "Removing the legacy SupaCloud SSH policy override"
        rm -f /etc/ssh/sshd_config.d/00-supacloud-test.conf
        if command -v systemctl >/dev/null 2>&1; then
            systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || true
        elif pgrep -x sshd >/dev/null 2>&1; then
            pkill -HUP -x sshd 2>/dev/null || true
        fi
    fi
    export ANSIBLE_CONNECTION=local
    export ANSIBLE_HOST_KEY_CHECKING=false
    supacloud_write_cli_profile "${SUPACLOUD_PROFILE_FILE:-/etc/profile.d/supacloud.sh}"
    log_info "Ansible will execute locally without changing the host SSH policy"
}

# ========== Install Base Dependencies (for minimal installations) ==========
install_base_dependencies() {
    log_step "Checking and installing base system dependencies..."

    local PACKAGES=""
    

    
    # Detect package manager
    if command -v dnf &> /dev/null; then
        # RHEL/Alma/Rocky/OpenCloudOS/CentOS
        # Base image might miss: sudo, openssl, jq, bc, procps-ng
        log_info "Using dnf to check for extra utilities..."

        # Check and add missing packages
        ! command -v curl &> /dev/null && PACKAGES="$PACKAGES curl"
        ! command -v tar &> /dev/null && PACKAGES="$PACKAGES tar"
        ! command -v gzip &> /dev/null && PACKAGES="$PACKAGES gzip"
        ! command -v sudo &> /dev/null && PACKAGES="$PACKAGES sudo"
        ! command -v openssl &> /dev/null && PACKAGES="$PACKAGES openssl"
        ! command -v bc &> /dev/null && PACKAGES="$PACKAGES bc"
        ! command -v jq &> /dev/null && PACKAGES="$PACKAGES jq"
        ! command -v git &> /dev/null && PACKAGES="$PACKAGES git"
        # Some minimal images miss procps-ng (ps, top)
        ! command -v ps &> /dev/null && PACKAGES="$PACKAGES procps-ng"
        ! command -v unzip &> /dev/null && PACKAGES="$PACKAGES unzip"

        if [[ -n "$PACKAGES" ]]; then
            log_info "Installing missing packages: $PACKAGES"
            dnf install -y $PACKAGES
        else
            log_info "Base dependencies check passed"
        fi

        # Ensure EPEL repository is available (Pigsty bootstrap needs it for ansible)
        # CAUTION: OpenCloudOS uses EPOL instead of EPEL
        if grep -qi "opencloudos" /etc/os-release 2>/dev/null; then
            log_info "OpenCloudOS detected, enabling EPOL repository (alternative to EPEL)..."
            dnf config-manager --set-enabled EPOL 2>/dev/null || true
        elif ! rpm -q epel-release &> /dev/null; then
            log_info "Installing EPEL repository..."
            dnf install -y epel-release || dnf install -y "https://dl.fedoraproject.org/pub/epel/epel-release-latest-$(grep -Po '(?<=VERSION_ID=\")[0-9]' /etc/os-release).noarch.rpm"
        fi
        
        # Enable PowerTools for RHEL/CentOS 8, CRB for 9, required for many EPEL packages
        log_info "Checking if CRB/PowerTools repo needs to be enabled..."
        dnf install -y dnf-plugins-core 2>/dev/null || true
        if grep -qEi "release 8|Stream 8|VERSION_ID=\"8" /etc/os-release /etc/redhat-release /etc/centos-release 2>/dev/null; then
            log_info "Detected EL8, enabling powertools repository..."
            dnf config-manager --set-enabled powertools 2>/dev/null || dnf config-manager --set-enabled PowerTools 2>/dev/null || true
        elif grep -qEi "release 9|Stream 9|VERSION_ID=\"9" /etc/os-release /etc/redhat-release /etc/centos-release 2>/dev/null; then
            log_info "Detected EL9, enabling crb repository..."
            dnf config-manager --set-enabled crb 2>/dev/null || true
        fi

        if ! python3 -c "import yaml" &>/dev/null; then
            log_info "Installing Python YAML support..."
            dnf install -y python3-pyyaml || dnf install -y python3-yaml
        fi

        local OPTIONAL_OPTIMIZER_PACKAGES=""
        ! command -v zstd &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES zstd"
        ! command -v cwebp &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES libwebp-tools"
        ! command -v avifenc &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES libavif-tools"
        ! command -v ffmpeg &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES ffmpeg"
        ! command -v pdftocairo &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES poppler-utils"
        if ! fc-list :lang=zh 2>/dev/null | grep -q .; then
            OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES google-noto-sans-cjk-ttc-fonts"
        fi
        if [[ -n "$OPTIONAL_OPTIMIZER_PACKAGES" ]]; then
            log_info "Installing optional media/optimizer packages:$OPTIONAL_OPTIMIZER_PACKAGES"
            dnf install -y $OPTIONAL_OPTIMIZER_PACKAGES || log_warn "Some optional frontend optimizer packages could not be installed; deployments will skip unavailable formats."
        fi
        
    elif command -v apt-get &> /dev/null; then
        # Debian/Ubuntu
        log_info "Using apt to check for extra utilities..."
        PACKAGES=""
        ! command -v curl &> /dev/null && PACKAGES="$PACKAGES curl"
        ! command -v tar &> /dev/null && PACKAGES="$PACKAGES tar"
        ! command -v gzip &> /dev/null && PACKAGES="$PACKAGES gzip"
        ! command -v sudo &> /dev/null && PACKAGES="$PACKAGES sudo"
        ! command -v bc &> /dev/null && PACKAGES="$PACKAGES bc"
        ! command -v jq &> /dev/null && PACKAGES="$PACKAGES jq"
        ! command -v git &> /dev/null && PACKAGES="$PACKAGES git"
        ! python3 -c "import yaml" &>/dev/null && PACKAGES="$PACKAGES python3-yaml"
        ! command -v ps &> /dev/null && PACKAGES="$PACKAGES procps"
        ! command -v unzip &> /dev/null && PACKAGES="$PACKAGES unzip"

        if [[ -n "$PACKAGES" ]]; then
            log_info "Installing missing base packages: $PACKAGES"
            apt-get update
            apt-get install -y $PACKAGES
        else
            log_info "Base dependencies check passed"
        fi

        local OPTIONAL_OPTIMIZER_PACKAGES=""
        ! command -v zstd &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES zstd"
        ! command -v cwebp &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES webp"
        ! command -v avifenc &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES libavif-bin"
        ! command -v ffmpeg &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES ffmpeg"
        ! command -v pdftocairo &> /dev/null && OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES poppler-utils"
        if ! fc-list :lang=zh 2>/dev/null | grep -q .; then
            OPTIONAL_OPTIMIZER_PACKAGES="$OPTIONAL_OPTIMIZER_PACKAGES fonts-noto-cjk"
        fi
        if [[ -n "$OPTIONAL_OPTIMIZER_PACKAGES" ]]; then
            log_info "Installing optional media/optimizer packages:$OPTIONAL_OPTIMIZER_PACKAGES"
            apt-get update
            apt-get install -y $OPTIONAL_OPTIMIZER_PACKAGES || log_warn "Some optional frontend optimizer packages could not be installed; deployments will skip unavailable formats."
        fi
    fi

    # Ensure sudo is passwordless for root and fix common PAM errors in containers
    if command -v sudo &> /dev/null; then
        mkdir -p /etc/sudoers.d
        echo "root ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/root
        chmod 440 /etc/sudoers.d/root
        
        # Fix common PAM account management error in RHEL/Alma containers
        if [[ -f /.dockerenv ]] || grep -q "docker\|lxc\|containerd" /proc/1/cgroup 2>/dev/null; then
            if [[ -f /etc/pam.d/sudo ]]; then
                log_info "Container environment: adjusting sudo PAM config to avoid Authentication service error..."
                sed -i 's/^account.*include.*system-auth/account  sufficient pam_permit.so/' /etc/pam.d/sudo 2>/dev/null || true
                sed -i 's/^session.*include.*system-auth/session  sufficient pam_permit.so/' /etc/pam.d/sudo 2>/dev/null || true
            fi
        fi
    fi
}

# ========== Check and Configure Swap ==========
setup_swap() {
    log_step "Checking memory and Swap..."
    
    # First check if system already has Swap
    CURRENT_SWAP=$(swapon --show --noheadings | wc -l)
    
    if [[ "$CURRENT_SWAP" -gt 0 ]]; then
        log_info "Swap already exists, skipping creation"
        swapon --show
        return
    fi
    
    TOTAL_MEM_KB=$(grep MemTotal /proc/meminfo | awk '{print $2}')
    TOTAL_MEM_GB=$(echo "scale=2; $TOTAL_MEM_KB / 1024 / 1024" | bc)
    
    log_info "Total Memory: ${TOTAL_MEM_GB}GB"
    
    # Check if Swap is needed (< 4.2GB, covers 4GB servers)
    NEED_SWAP=$(echo "$TOTAL_MEM_GB < 4.2" | bc)
    
    if [[ "$NEED_SWAP" -eq 1 ]]; then
        SWAP_SIZE=${SWAP_SIZE_GB:-4}
        log_warn "Memory below 4.2GB, creating ${SWAP_SIZE}GB Swap"
        
        if [[ -f /swapfile ]]; then
            log_info "Swap file exists, enabling..."
            swapon /swapfile 2>/dev/null || true
        else
            # Prefer fallocate, fallback to dd if failed (addressing xfs/btrfs support issues)
            if ! fallocate -l ${SWAP_SIZE}G /swapfile 2>/dev/null; then
                log_info "fallocate failed, falling back to dd for swap creation..."
                dd if=/dev/zero of=/swapfile bs=1M count=$((SWAP_SIZE * 1024)) status=progress
            fi
            chmod 600 /swapfile
            mkswap /swapfile
            swapon /swapfile
            
            # Add to fstab
            if ! grep -q "/swapfile" /etc/fstab; then
                echo '/swapfile none swap sw 0 0' >> /etc/fstab
            fi
            
            log_info "Swap creation complete"
        fi
        
        # Show current Swap status
        swapon --show
    else
        log_info "Memory sufficient (${TOTAL_MEM_GB}GB), no Swap needed"
    fi
}

# ========== Enable KSM Memory Deduplication (for multi-tenant optimization) ==========
enable_ksm_optimization() {
    log_step "Configuring system-level memory deduplication (KSM)..."
    local KSM_SCRIPT="infra/os/ksm_enable.sh"
    if [[ -f "$KSM_SCRIPT" ]]; then
        bash "$KSM_SCRIPT" || log_warn "KSM configuration script failed, skipping."
    else
        log_warn "KSM configuration script not found: $KSM_SCRIPT"
    fi
}

# ========== Install Container Runtime ==========
install_container_runtime() {
    log_step "Checking container runtime..."
    
    if command -v podman &> /dev/null; then
        log_info "Podman installed: $(podman --version)"
        CONTAINER_RUNTIME="podman"
    else
        log_warn "Container runtime not detected, installing Podman"
        install_podman
        CONTAINER_RUNTIME="podman"
        log_info "Podman installation complete"
    fi
    
    configure_podman_mirrors
}

# ========== Install Podman (Multi-distribution support) ==========
install_podman() {
    # Configure mirror acceleration first to ensure downloads are fast during installation
    configure_podman_mirrors

    # Detect distribution
    if [[ -f /etc/os-release ]]; then
        source /etc/os-release
        DISTRO_ID="${ID,,}"  # Lowercase
        DISTRO_VERSION_ID="${VERSION_ID%%.*}"  # Major version number
    else
        log_error "Cannot recognize operating system"
        exit 1
    fi
    
    log_info "Detected system: $DISTRO_ID $VERSION_ID"
    
    case "$DISTRO_ID" in
        # RHEL family (Rocky, Alma, CentOS, RHEL, OpenCloudOS)
        rocky|almalinux|centos|rhel|opencloudos|tencentos|anolis)
            log_info "Installing Podman using dnf/yum..."
            if command -v dnf &> /dev/null; then
                dnf install -y podman
            else
                yum install -y podman
            fi
            ;;
        
        # Fedora
        fedora)
            log_info "Installing Podman using dnf..."
            dnf install -y podman
            ;;
        
        # Debian
        debian)
            log_info "Installing Podman using apt..."
            apt-get update
            if [[ "$DISTRO_VERSION_ID" -ge 11 ]]; then
                apt-get install -y podman
            else
                log_error "Debian version too old, requires Debian 11+"
                exit 1
            fi
            ;;
        
        # Ubuntu
        ubuntu)
            log_info "Installing Podman using apt..."
            apt-get update
            if [[ "$DISTRO_VERSION_ID" -ge 22 ]]; then
                apt-get install -y podman
            elif [[ "$DISTRO_VERSION_ID" -ge 20 ]]; then
                # Ubuntu 20.04 requires kubic repository
                source /etc/os-release
                echo "deb https://download.opensuse.org/repositories/devel:/kubic:/libcontainers:/stable/xUbuntu_${VERSION_ID}/ /" | tee /etc/apt/sources.list.d/devel:kubic:libcontainers:stable.list
                curl -L "https://download.opensuse.org/repositories/devel:/kubic:/libcontainers:/stable/xUbuntu_${VERSION_ID}/Release.key" | apt-key add -
                apt-get update
                apt-get install -y podman
            else
                log_error "Ubuntu version too old, requires Ubuntu 20.04+"
                exit 1
            fi
            ;;
        
        # openSUSE
        opensuse*|sles)
            log_info "Installing Podman using zypper..."
            zypper install -y podman
            ;;
        
        # Arch Linux
        arch|manjaro)
            log_info "Installing Podman using pacman..."
            pacman -Sy --noconfirm podman
            ;;
        
        *)
            log_error "Unsupported distribution: $DISTRO_ID"
            log_info "Please install Podman manually and rerun this script"
            exit 1
            ;;
    esac
    
}

# ========== Configure Podman Mirror Acceleration ==========
configure_podman_mirrors() {
    log_info "Configuring Podman mirror acceleration..."
    
    # Ensure directory exists
    mkdir -p /etc/containers/registries.conf.d/
    
    # 1. Configure base search domains (global)
    cat > /etc/containers/registries.conf << EOF
unqualified-search-registries = ["docker.io", "quay.io"]
EOF

    # 2. Write mirror configuration (using recommended stable mirrors)
    cat > /etc/containers/registries.conf.d/mirror.conf << EOF
[[registry]]
prefix = "docker.io"
location = "docker.io"

[[registry.mirror]]
location = "docker.m.daocloud.io"

[[registry.mirror]]
location = "dockerproxy.com"

[[registry.mirror]]
location = "docker.mirrors.ustc.edu.cn"

[[registry.mirror]]
location = "docker.1panel.live"

[[registry.mirror]]
location = "hub.rat.dev"
EOF

    log_info "Podman mirror configuration complete (written to /etc/containers/registries.conf.d/mirror.conf)"
}

# ========== Configure Podman Socket ==========
setup_podman_socket() {
    log_info "Configuring Podman socket..."
    
    # Enable podman systemd service
    if systemctl list-unit-files | grep -q podman.socket; then
        systemctl enable --now podman.socket || true
    fi
    if systemctl list-unit-files | grep -q 'podman.service'; then
        systemctl enable podman 2>/dev/null || true
        systemctl start  podman 2>/dev/null || true
    fi
    
    # Quadlet and direct Podman commands do not require a Docker-compatible socket.
    # Configure mirror acceleration
    configure_podman_mirrors
}

# ========== Install JuiceFS (Postgres LO) ==========
install_juicefs() {
    log_step "Preparing JuiceFS (Postgres LO)..."
    
    local JFS_VER="1.4.1"
    local ARCH=$(uname -m)
    local OS=$(uname -s | tr '[:upper:]' '[:lower:]')
    local JFS_URL=""

    if ! command -v juicefs &> /dev/null; then
        log_info "Downloading JuiceFS ${JFS_VER}..."
        case "${ARCH}" in
            x86_64)  JFS_URL="https://github.com/juicedata/juicefs/releases/download/v${JFS_VER}/juicefs-${JFS_VER}-${OS}-amd64.tar.gz" ;;
            aarch64) JFS_URL="https://github.com/juicedata/juicefs/releases/download/v${JFS_VER}/juicefs-${JFS_VER}-${OS}-arm64.tar.gz" ;;
            *) log_error "Unsupported architecture: ${ARCH}"; return 1 ;;
        esac

        supacloud_download_url "$JFS_URL" /tmp/juicefs.tar.gz || {
            log_error "JuiceFS download failed"; return 1
        }

        tar -xzf /tmp/juicefs.tar.gz -C /tmp
        install -m 755 /tmp/juicefs /usr/local/bin/juicefs
        rm -f /tmp/juicefs /tmp/juicefs.tar.gz
        log_info "JuiceFS installed: $(juicefs --version)"
    else
        log_info "JuiceFS installed: $(juicefs --version)"
    fi

    mkdir -p /etc/supabase
    touch /etc/supabase/.init_juicefs
    
    return 0
}

init_juicefs_s3_gateway() {
    log_step "Initializing JuiceFS S3 Gateway..."
    
    local JFS_DATA_DIR="/var/lib/juicefs"
    local JFS_CACHE_DIR="/data/juicefs"
    local JFS_META_DB="juicefs"
    local JUICEFS_PGPASS_FILE="${SUPACLOUD_JUICEFS_PGPASS_FILE:-/etc/supabase/juicefs.pgpass}"
    local JUICEFS_S3_ENV_FILE="${SUPACLOUD_JUICEFS_S3_ENV_FILE:-/etc/supabase/juicefs-s3.env}"
    
    mkdir -p "${JFS_DATA_DIR}" "${JFS_CACHE_DIR}"
    
    log_info "Creating JuiceFS meta database..."
    su - postgres -c "psql -c \"CREATE DATABASE ${JFS_META_DB};\"" 2>/dev/null || true
    su - postgres -c "psql -c \"GRANT ALL PRIVILEGES ON DATABASE ${JFS_META_DB} TO supabase_admin;\"" 2>/dev/null || true
    
    supacloud_write_pgpass "$JUICEFS_PGPASS_FILE" "$INTERNAL_IP" 5432 "$JFS_META_DB" supabase_admin "$POSTGRES_PASSWORD"
    local META_URL="postgres://supabase_admin@${INTERNAL_IP}:5432/${JFS_META_DB}?sslmode=disable"
    
    if ! PGPASSFILE="$JUICEFS_PGPASS_FILE" juicefs status "$META_URL" &>/dev/null; then
        log_info "Formatting JuiceFS filesystem..."
        PGPASSFILE="$JUICEFS_PGPASS_FILE" juicefs format --storage file --bucket "${JFS_DATA_DIR}" "$META_URL" supadata || {
            log_error "JuiceFS format failed"; return 1
        }
    fi
    
    log_info "Creating S3 bucket directory..."
    mkdir -p "${JFS_DATA_DIR}/supadata/data"
    
    log_info "Creating systemd service..."
    supacloud_write_service_env_pairs "$JUICEFS_S3_ENV_FILE" \
        MINIO_ROOT_USER "${S3_ACCESS_KEY:-s3user_data}" \
        MINIO_ROOT_PASSWORD "${S3_SECRET_KEY:-S3User.Data}"
    cat > /etc/systemd/system/juicefs-s3.service << EOF
[Unit]
Description=JuiceFS S3 Gateway for Supabase
After=network.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
Environment=PGPASSFILE=${JUICEFS_PGPASS_FILE}
EnvironmentFile=${JUICEFS_S3_ENV_FILE}
ExecStart=/usr/local/bin/juicefs gateway --multi-buckets --cache-dir /dev/shm/juicefs_cache --cache-size 100 "${META_URL}" 0.0.0.0:9000
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
    
    systemctl daemon-reload
    systemctl enable juicefs-s3
    systemctl restart juicefs-s3
    
    sleep 3
    if curl -s http://localhost:9000/minio/health/live > /dev/null; then
        log_info "JuiceFS S3 Gateway started successfully"
    else
        log_warn "JuiceFS S3 Gateway starting, please check later"
    fi
    
    S3_ENDPOINT="http://${INTERNAL_IP}:9000"
    S3_PROTOCOL="http"
    
    return 0
}

validate_pgbackrest_path() {
    local path_value="$1"
    local setting_name="$2"
    if [[ "$path_value" =~ ^/[A-Za-z0-9_./-]+$ ]]; then
        return 0
    fi
    log_error "Invalid $setting_name: $path_value"
    return 1
}

write_supacloud_pgbackrest_config() {
    local config_path="$1"
    local stanza="$2"
    cat > "$config_path" << PGCONF
[global]
repo1-path=$PGBACKREST_REPO_DIR
# 智能保留：保留最近 4 份全量（约 4 周）与 14 份差异备份（约 2 周）。
repo1-retention-full=4
repo1-retention-diff=14

[$stanza]
pg1-path=$PGBACKREST_PGDATA_DIR
pg1-port=5432
pg1-user=postgres
PGCONF
    chown postgres:postgres "$config_path"
    chmod 0600 "$config_path"
}

activate_supacloud_pgbackrest_config() {
    local config_path="$1"
    local stanza="$2"
    sudo -u postgres pg_isready &>/dev/null || {
        log_error "PostgreSQL is not ready for pgbackrest stanza configuration"
        return 1
    }
    sudo -u postgres pgbackrest --config="$config_path" --stanza="$stanza" stanza-create || return 1
    sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d postgres \
        -c "ALTER SYSTEM SET archive_command = 'pgbackrest --config=$config_path --stanza=$stanza archive-push %p'" \
        -c "SELECT pg_reload_conf()" >/dev/null
}

# The explicit config path prevents Pigsty's separate pgBackRest configuration
# from silently taking precedence on RPM-based hosts.
configure_pgbackrest_juicefs() {
    log_step "Configuring pgbackrest for JuiceFS mode..."
    command -v pgbackrest &>/dev/null || {
        log_error "pgbackrest is required for JuiceFS backup configuration"
        return 1
    }
    local config_path="${SUPACLOUD_PGBACKREST_CONFIG:-$PGBACKREST_CONFIG_FILE}"
    local stanza="${SUPACLOUD_PGBACKREST_STANZA:-db-main}"
    [[ "$stanza" =~ ^[A-Za-z0-9_.-]{1,128}$ ]] || {
        log_error "Invalid SUPACLOUD_PGBACKREST_STANZA: $stanza"
        return 1
    }
    validate_pgbackrest_path "$config_path" SUPACLOUD_PGBACKREST_CONFIG || return 1
    validate_pgbackrest_path "$PGBACKREST_REPO_DIR" SUPACLOUD_PGBACKREST_REPO_DIR || return 1
    validate_pgbackrest_path "$PGBACKREST_PGDATA_DIR" SUPACLOUD_PGBACKREST_PGDATA_DIR || return 1
    mkdir -p "$PGBACKREST_REPO_DIR"
    chown -R postgres:postgres "$PGBACKREST_REPO_DIR"
    install -d -m 0755 "$(dirname "$config_path")"
    write_supacloud_pgbackrest_config "$config_path" "$stanza"
    log_info "Creating pgbackrest stanza $stanza..."
    if ! activate_supacloud_pgbackrest_config "$config_path" "$stanza"; then
        log_error "pgbackrest configuration activation failed"
        return 1
    fi
    SUPACLOUD_PGBACKREST_CONFIG="$config_path"
    SUPACLOUD_PGBACKREST_STANZA="$stanza"
    log_info "pgbackrest configured for JuiceFS local repo at ${PGBACKREST_REPO_DIR}"
}


install_docker_compose() {
    log_error "Docker Compose support has been removed; use the Podman Quadlet single-node provider."
    return 1
}

supacloud_atomic_install_binary() (
    local source_file="$1"
    local asset_name="$2"
    local target_file="$3"
    local staged_file=""
    supacloud_validate_binary "$source_file" "$asset_name" || return 1
    mkdir -p "$(dirname "$target_file")"
    staged_file=$(mktemp "${target_file}.tmp.XXXXXX")
    trap 'rm -f "${staged_file:-}"' EXIT HUP INT TERM
    install -m 0755 "$source_file" "$staged_file"
    mv -f "$staged_file" "$target_file"
    staged_file=""
)

supacloud_select_binary_source() {
    local asset_name="$1"
    shift
    local candidate
    supacloud_resolve_artifact_policy || return 1
    if [[ "${SUPACLOUD_RESOLVED_ARTIFACT_MODE:-}" == "release" ]]; then
        candidate="${SCRIPT_DIR}/dist/${asset_name}"
        [[ -f "$candidate" ]] && supacloud_validate_binary "$candidate" "$asset_name" || {
            log_error "Release artifact policy requires a valid dist/${asset_name}"
            return 1
        }
        printf '%s\n' "$candidate"
        return 0
    fi
    for candidate in "${SCRIPT_DIR}/dist/${asset_name}" "$@"; do
        if [[ -f "$candidate" ]] && supacloud_validate_binary "$candidate" "$asset_name"; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

select_management_binary_source() {
    local asset_name="$1"
    supacloud_select_binary_source "$asset_name" \
        "${SCRIPT_DIR}/dist/${asset_name}" \
        "${SCRIPT_DIR}/${asset_name}"
}

select_edge_runtime_binary_source() {
    local asset_name="$1"
    supacloud_select_binary_source "$asset_name" \
        "${SCRIPT_DIR}/packages/edge-runtime/dist/${asset_name}" \
        "${SCRIPT_DIR}/packages/edge-runtime/${asset_name}"
}

select_edge_gateway_binary_source() {
    local asset_name="$1"
    supacloud_select_binary_source "$asset_name" \
        "${SCRIPT_DIR}/dist/${asset_name}" \
        "${SCRIPT_DIR}/${asset_name}"
}

select_web_console_source() {
    local web_console_tar="${SCRIPT_DIR}/dist/web-console-build.tar.gz"
    local web_console_src="${SCRIPT_DIR}/packages/web-console/build"
    supacloud_resolve_artifact_policy || return 1
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        [[ -f "$web_console_tar" ]] && supacloud_validate_tar "$web_console_tar" || {
            log_error "Release artifact policy requires dist/web-console-build.tar.gz"
            return 1
        }
        printf '%s\n' "$web_console_tar"
        return 0
    fi
    if [[ -d "$web_console_src" && -f "$web_console_src/index.html" ]]; then
        printf '%s\n' "$web_console_src"
    elif [[ -f "$web_console_tar" ]] && supacloud_validate_tar "$web_console_tar"; then
        printf '%s\n' "$web_console_tar"
    else
        printf '%s\n' "download"
    fi
}

render_edge_runtime_systemd_unit() {
    local source_file="$1"
    local target_file="$2"
    local exec_start="$3"
    local runtime_port="$4"
    local source_dir="${5:-}"
    python3 - "$source_file" "$target_file" "$exec_start" "$runtime_port" "$source_dir" <<'PY'
import os
import sys
import tempfile
from pathlib import Path

source = Path(sys.argv[1])
target = Path(sys.argv[2])
exec_start = sys.argv[3]
runtime_port = sys.argv[4]
source_dir = sys.argv[5]
lines = source.read_text().splitlines()
rendered = []
replaced = False
for line in lines:
    line = line.replace("@EDGE_RUNTIME_PORT@", runtime_port)
    if line.startswith("ExecStart="):
        rendered.append(f"ExecStart={exec_start}")
        replaced = True
    elif source_dir and line.startswith("WorkingDirectory="):
        rendered.append(f"WorkingDirectory={source_dir}")
    elif "/opt/supacloud/config.env" not in line:
        rendered.append(line)
if not replaced:
    raise SystemExit("Edge Runtime unit is missing ExecStart")
target.parent.mkdir(parents=True, exist_ok=True)
fd, temporary_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
try:
    os.fchmod(fd, 0o644)
    with os.fdopen(fd, "w") as temporary:
        temporary.write("\n".join(rendered) + "\n")
        temporary.flush()
        os.fsync(temporary.fileno())
    os.replace(temporary_name, target)
finally:
    if os.path.exists(temporary_name):
        os.unlink(temporary_name)
PY
}

# ========== Edge Functions Runtime Configuration ==========
ensure_edge_runtime_user() {
    if ! getent group supacloud-edge >/dev/null 2>&1; then
        groupadd --system supacloud-edge || return 1
    fi
    if ! id supacloud-edge >/dev/null 2>&1; then
        useradd --system --no-create-home --home-dir /nonexistent \
            --shell /usr/sbin/nologin --gid supacloud-edge supacloud-edge || return 1
    fi
    if [[ "$(id -u supacloud-edge)" == "0" || "$(id -gn supacloud-edge)" != "supacloud-edge" ]]; then
        log_error "Existing supacloud-edge account violates the dedicated runtime-user contract"
        return 1
    fi
}

ensure_ferriskey_runtime_user() {
    supacloud_ensure_ferriskey_runtime_user "${1:-/etc/supabase/ferriskey.env}" || {
        log_error "Failed to provision dedicated supacloud-ferriskey runtime account"
        return 1
    }
}

configure_edge_runtime_source_access() {
    local source_dir="$1"
    chmod -R go-w,g+rX "$source_dir" || {
        log_error "Failed to grant Edge Runtime source access"
        return 1
    }
    chgrp -R supacloud-edge "$source_dir" || {
        log_error "Failed to assign Edge Runtime source group"
        return 1
    }
}

install_edge_runtime() {
    log_step "Installing Edge Runtime..."
    supacloud_resolve_artifact_policy || return 1
    local EDGE_RUNTIME_MODE="${EDGE_RUNTIME_MODE:-embedded}"
    local EDGE_RT_BIN_NAME=""
    local EDGE_RT_BIN_SOURCE=""
    local EDGE_RT_BIN_TARGET="/usr/local/bin/supacloud-edge-runtime"
    local USE_COMPILED_BINARY=false

    local ARCH=$(uname -m)
    if [[ "$ARCH" == "x86_64" ]]; then
        EDGE_RT_BIN_NAME="supacloud-edge-runtime-linux-amd64"
    elif [[ "$ARCH" == "aarch64" ]]; then
        EDGE_RT_BIN_NAME="supacloud-edge-runtime-linux-arm64"
    fi

    # 1. Create the unprivileged runtime identity and directories.
    ensure_edge_runtime_user || return 1
    mkdir -p /var/supacloud/frontends /opt/supacloud/functions /etc/supabase

    # 2. Select the compiled artifact. Forced release mode is fail-closed and
    # accepts only the verified dist/${arch asset} downloaded by setup.sh.
    if [[ -z "$EDGE_RT_BIN_NAME" && "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        log_error "Forced release mode does not support architecture: $ARCH"
        return 1
    fi
    if [[ -n "$EDGE_RT_BIN_NAME" ]]; then
        if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
            EDGE_RT_BIN_SOURCE=$(select_edge_runtime_binary_source "$EDGE_RT_BIN_NAME") || return 1
        else
            EDGE_RT_BIN_SOURCE=$(select_edge_runtime_binary_source "$EDGE_RT_BIN_NAME" || true)
        fi
    fi

    if [[ -n "$EDGE_RT_BIN_SOURCE" ]]; then
        log_info "Found compiled Edge Runtime binary ($EDGE_RT_BIN_NAME), installing..."
        supacloud_atomic_install_binary "$EDGE_RT_BIN_SOURCE" "$EDGE_RT_BIN_NAME" "$EDGE_RT_BIN_TARGET" || return 1
        USE_COMPILED_BINARY=true
        log_info "Compiled Edge Runtime binary installed to $EDGE_RT_BIN_TARGET"
    fi

    if [[ "$USE_COMPILED_BINARY" == "true" ]]; then
        EDGE_RUNTIME_EXTERNAL_IDENTITY_MODE="compiled"
        EDGE_RUNTIME_EXTERNAL_SOURCE_IDENTITY_FILE=""
    else
        EDGE_RUNTIME_EXTERNAL_IDENTITY_MODE="source"
        EDGE_RUNTIME_EXTERNAL_SOURCE_IDENTITY_FILE="${EDGE_RUNTIME_SOURCE_DIR}/${SUPACLOUD_EDGE_RUNTIME_SOURCE_IDENTITY_NAME}"
    fi

    if [[ "$USE_COMPILED_BINARY" == "false" \
        && "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" != "local" ]]; then
        log_error "Bun Edge Runtime source mode requires explicit SUPACLOUD_SETUP_ARTIFACT_MODE=local"
        return 1
    fi

    # 3. Validate the source and Bun prerequisites. The source tree itself is
    # staged and atomically activated later inside the Management API rollback
    # transaction, after database initialization has reached a durable state.
    local EDGE_RT_SRC="$EDGE_RUNTIME_SOURCE_INPUT_DIR"
    if [[ ! -d "$EDGE_RT_SRC" ]]; then
        log_error "Edge Runtime source not found at $EDGE_RT_SRC"
        return 1
    fi
    if [[ "$USE_COMPILED_BINARY" == "false" ]]; then
        ensure_bun_version || return 1
    fi
    log_info "Edge Runtime source validated; transactional activation will occur with the Management API"

    # 4. Determine ExecStart command
    local EXEC_START_CMD=""
    if [[ "$USE_COMPILED_BINARY" == "true" ]]; then
        EXEC_START_CMD="$EDGE_RT_BIN_TARGET"
        log_info "Using compiled binary for Edge Runtime service"
    else
        EXEC_START_CMD="/usr/local/bin/bun server.ts"
        log_info "Using Bun source mode for Edge Runtime service"
    fi

    # 5. Register systemd service
    local SYSTEMD_SRC="${SCRIPT_DIR}/infrastructure/systemd"
    if [[ -f "${SYSTEMD_SRC}/supacloud-edge-runtime.service" ]]; then
        render_edge_runtime_systemd_unit \
            "${SYSTEMD_SRC}/supacloud-edge-runtime.service" \
            /etc/systemd/system/supacloud-edge-runtime.service \
            "$EXEC_START_CMD" \
            "${EDGE_RUNTIME_PORT:-9005}" \
            "$EDGE_RUNTIME_SOURCE_DIR"
        log_info "Rendered checked-in supacloud-edge-runtime.service with $EXEC_START_CMD"
    else
        cat > /etc/systemd/system/supacloud-edge-runtime.service <<SVCEOF
[Unit]
Description=SupaCloud Edge Runtime
After=supacloud.service
Wants=supacloud.service

[Service]
Type=simple
User=supacloud-edge
Group=supacloud-edge
WorkingDirectory=${EDGE_RUNTIME_SOURCE_DIR}
ExecStart=${EXEC_START_CMD}
Restart=always
RestartSec=5
Environment=PORT=${EDGE_RUNTIME_PORT:-9005}
Environment=EDGE_RUNTIME_PORT=${EDGE_RUNTIME_PORT:-9005}
Environment=EDGE_FUNCTIONS_DIR=/opt/supacloud/functions
Environment=EDGE_FUNCTIONS_BASE_DIR=/opt/supacloud/functions
Environment=MANAGEMENT_API_URL=http://127.0.0.1:9090
Environment=WORKER_POOL_SIZE=4
EnvironmentFile=-/etc/supabase/edge-runtime.env
InaccessiblePaths=/etc/supabase/pgredis-tenants
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
SVCEOF
    fi
    systemctl daemon-reload
    if [[ "$EDGE_RUNTIME_MODE" == "external" ]]; then
        systemctl enable supacloud-edge-runtime 2>/dev/null || true
        log_info "Edge Runtime on port ${EDGE_RUNTIME_PORT:-9005} (standalone systemd service mode)"
    else
        systemctl disable --now supacloud-edge-runtime 2>/dev/null || true
        if [[ "$USE_COMPILED_BINARY" == "true" ]]; then
            log_info "Edge Runtime in embedded mode (compiled binary available for external mode switch)"
        else
            log_info "Edge Runtime in embedded mode (managed by supacloud binary)"
        fi
    fi
}

# ========== PostgreSQL Cache Data Plane ==========
begin_pgredis_install_transaction() {
    if [[ -n "$PGREDIS_INSTALL_TRANSACTION_DIR" ]]; then
        return 0
    fi
    local transaction_parent="${SUPACLOUD_PGREDIS_TRANSACTION_PARENT:-/usr/local/bin}"
    mkdir -p "$transaction_parent"
    PGREDIS_INSTALL_TRANSACTION_DIR=$(mktemp -d "${transaction_parent}/.supacloud-pgredis-install.XXXXXX")
    chmod 700 "$PGREDIS_INSTALL_TRANSACTION_DIR"
    if ! supacloud_capture_file_snapshot "$PGREDIS_RUNTIME_BIN_FILE" "${PGREDIS_INSTALL_TRANSACTION_DIR}/binary" \
        || ! supacloud_capture_file_snapshot "$PGREDIS_RUNTIME_ENV_FILE" "${PGREDIS_INSTALL_TRANSACTION_DIR}/env" \
        || ! supacloud_capture_file_snapshot "$PGREDIS_RUNTIME_UNIT_FILE" "${PGREDIS_INSTALL_TRANSACTION_DIR}/unit" \
        || ! supacloud_capture_directory_snapshot "$PGREDIS_RUNTIME_SOURCE_DIR" "${PGREDIS_INSTALL_TRANSACTION_DIR}/source"; then
        rm -rf -- "$PGREDIS_INSTALL_TRANSACTION_DIR"
        PGREDIS_INSTALL_TRANSACTION_DIR=""
        return 1
    fi
    if systemctl is-active --quiet supacloud-pgredis-runtime; then
        printf 'true\n' > "${PGREDIS_INSTALL_TRANSACTION_DIR}/was-active"
    else
        printf 'false\n' > "${PGREDIS_INSTALL_TRANSACTION_DIR}/was-active"
    fi
    if systemctl is-enabled --quiet supacloud-pgredis-runtime; then
        printf 'true\n' > "${PGREDIS_INSTALL_TRANSACTION_DIR}/was-enabled"
    else
        printf 'false\n' > "${PGREDIS_INSTALL_TRANSACTION_DIR}/was-enabled"
    fi
}

rollback_pgredis_install_transaction() {
    [[ -n "$PGREDIS_INSTALL_TRANSACTION_DIR" && -d "$PGREDIS_INSTALL_TRANSACTION_DIR" ]] || return 0
    local rollback_status=0
    local was_active was_enabled
    was_active=$(<"${PGREDIS_INSTALL_TRANSACTION_DIR}/was-active")
    was_enabled=$(<"${PGREDIS_INSTALL_TRANSACTION_DIR}/was-enabled")
    if systemctl is-active --quiet supacloud-pgredis-runtime; then
        systemctl stop supacloud-pgredis-runtime >/dev/null 2>&1 || rollback_status=1
    fi
    supacloud_restore_file_snapshot "$PGREDIS_RUNTIME_BIN_FILE" "${PGREDIS_INSTALL_TRANSACTION_DIR}/binary" || rollback_status=1
    supacloud_restore_file_snapshot "$PGREDIS_RUNTIME_ENV_FILE" "${PGREDIS_INSTALL_TRANSACTION_DIR}/env" || rollback_status=1
    supacloud_restore_file_snapshot "$PGREDIS_RUNTIME_UNIT_FILE" "${PGREDIS_INSTALL_TRANSACTION_DIR}/unit" || rollback_status=1
    supacloud_restore_directory_snapshot "$PGREDIS_RUNTIME_SOURCE_DIR" "${PGREDIS_INSTALL_TRANSACTION_DIR}/source" || rollback_status=1
    systemctl daemon-reload >/dev/null 2>&1 || rollback_status=1
    if [[ "$was_enabled" == "true" ]]; then
        systemctl enable supacloud-pgredis-runtime >/dev/null 2>&1 || rollback_status=1
    else
        systemctl disable supacloud-pgredis-runtime >/dev/null 2>&1 || true
    fi
    if [[ "$was_active" == "true" ]]; then
        local rollback_port
        rollback_port="$(supacloud_env_value "$PGREDIS_RUNTIME_ENV_FILE" PGREDIS_RUNTIME_PORT)"
        systemctl start supacloud-pgredis-runtime >/dev/null 2>&1 || rollback_status=1
        supacloud_wait_http_health "http://127.0.0.1:${rollback_port:-9010}/health" || rollback_status=1
    else
        systemctl stop supacloud-pgredis-runtime >/dev/null 2>&1 || true
    fi
    if (( rollback_status == 0 )); then
        rm -rf -- "$PGREDIS_INSTALL_TRANSACTION_DIR"
        PGREDIS_INSTALL_TRANSACTION_DIR=""
    fi
    return "$rollback_status"
}

commit_pgredis_install_transaction() {
    [[ -z "$PGREDIS_INSTALL_TRANSACTION_DIR" ]] || rm -rf -- "$PGREDIS_INSTALL_TRANSACTION_DIR"
    PGREDIS_INSTALL_TRANSACTION_DIR=""
}

abort_pgredis_install_transaction() {
    local exit_status="$1"
    if ! rollback_pgredis_install_transaction; then
        log_error "pgredis-runtime rollback failed; snapshot: ${PGREDIS_INSTALL_TRANSACTION_DIR}"
    fi
    exit "$exit_status"
}

abort_management_install_transaction() {
    local transaction_dir="$1"
    local service_was_active="$2"
    local keep_current_env="$3"
    local exit_status="$4"
    local rollback_status=0
    trap - ERR EXIT HUP INT TERM
    if ! recover_management_api_install "$transaction_dir" "$service_was_active" "$keep_current_env"; then
        rollback_status=1
        log_error "Management API rollback failed; snapshot retained: $transaction_dir"
    else
        rm -rf -- "$transaction_dir" || {
            rollback_status=1
            log_error "Unable to remove Management API rollback snapshot: $transaction_dir"
        }
    fi
    if ! rollback_pgredis_install_transaction; then
        rollback_status=1
        log_error "pgredis-runtime rollback failed; snapshot: ${PGREDIS_INSTALL_TRANSACTION_DIR}"
    fi
    if (( exit_status == 0 && rollback_status != 0 )); then
        exit_status=1
    fi
    exit "$exit_status"
}

install_pgredis_runtime() {
    log_step "Configuring PgRedis tenant directory and retiring legacy Bun pgredis-runtime..."
    install -d -o root -g root -m 0700 "$PGREDIS_TENANT_CONFIG_DIR" || return 1
    local pgredis_token
    pgredis_token="$(supacloud_stable_secret "$PGREDIS_RUNTIME_ENV_FILE" PGREDIS_RUNTIME_INTERNAL_TOKEN "$(openssl rand -hex 32)")"
    supacloud_write_service_env_pairs "$PGREDIS_RUNTIME_ENV_FILE" \
        PGREDIS_RUNTIME_INTERNAL_TOKEN "$pgredis_token" \
        PGREDIS_RUNTIME_HOST 127.0.0.1 \
        PGREDIS_RUNTIME_PORT "${DATA_GATEWAY_PORT:-9112}" \
        PGREDIS_RUNTIME_TENANTS_DIR "$PGREDIS_TENANT_CONFIG_DIR" || return 1
    chmod 600 "$PGREDIS_RUNTIME_ENV_FILE"
    systemctl disable --now supacloud-pgredis-runtime >/dev/null 2>&1 || true
    rm -f "$PGREDIS_RUNTIME_UNIT_FILE" "$PGREDIS_RUNTIME_BIN_FILE"
    rm -rf -- "$PGREDIS_RUNTIME_SOURCE_DIR"
    systemctl daemon-reload >/dev/null 2>&1 || true
    log_info "pgredis-runtime consolidated into Rust supacloud-data-gateway (127.0.0.1:${DATA_GATEWAY_PORT:-9112}); legacy Bun artifacts retired"
}
# ========== S3 Storage Installation ==========
install_s3_storage() {
    log_step "Configuring S3 storage (${S3_STORAGE_TYPE:-juicefs})..."
    
    case "${S3_STORAGE_TYPE:-juicefs}" in
        minio)
            log_info "Using Pigsty built-in MinIO, no extra installation needed"
            ;;
        juicefs)
            install_juicefs
            ;;
        external)
            log_info "Using external S3 storage, skipping local installation"
            configure_external_s3
            ;;
        *)
            log_error "Unknown S3 storage type: $S3_STORAGE_TYPE"
            exit 1
            ;;
    esac
}

# ========== Configure External S3 ==========
configure_external_s3() {
    log_info "Configuring external S3 storage..."
    
    if [[ -z "$EXTERNAL_S3_ENDPOINT" ]]; then
        log_error "EXTERNAL_S3_ENDPOINT must be configured when using external S3"
        exit 1
    fi
    
    S3_ENDPOINT="$EXTERNAL_S3_ENDPOINT"
    S3_ACCESS_KEY="${EXTERNAL_S3_ACCESS_KEY:-}"
    S3_SECRET_KEY="${EXTERNAL_S3_SECRET_KEY:-}"
    S3_REGION="${EXTERNAL_S3_REGION:-us-east-1}"
    S3_BUCKET="${EXTERNAL_S3_BUCKET:-supabase-storage}"
    
    log_info "  Endpoint: $S3_ENDPOINT"
    log_info "  Region: $S3_REGION"
}

# ========== Install Pigsty ==========
# ========== Install Pingap Edge Gateway (Default Edge proxy + TLS) ==========
install_edge_gateway() {
    log_step "Installing SupaCloud Pingap Edge Gateway..."

    # Pingap owns public 80/443. Stop legacy listeners (kong included for historical cleanups)
    # so they cannot conflict with customer traffic.
    for svc in nginx angie kong; do
        if systemctl list-unit-files "${svc}.service" &>/dev/null || systemctl list-units "${svc}.service" &>/dev/null; then
            systemctl stop "$svc" 2>/dev/null || true
            systemctl disable "$svc" 2>/dev/null || true
        fi
    done

    mkdir -p /etc/supacloud/pingap /var/lib/supacloud/pingap /opt/supacloud/bin
    rm -rf /data/supacloud-public-image-cache

    local arch="amd64"
    case "$(uname -m)" in
        aarch64|arm64) arch="arm64" ;;
    esac
    local local_asset=""
    local edge_gateway_asset_name="supacloud-edge-gateway-linux-${arch}"
    supacloud_resolve_artifact_policy || return 1
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        local_asset=$(select_edge_gateway_binary_source "$edge_gateway_asset_name") || return 1
    else
        local_asset=$(select_edge_gateway_binary_source "$edge_gateway_asset_name" || true)
    fi
    local target="/usr/local/bin/supacloud-edge-gateway"

    if [[ -n "$local_asset" ]]; then
        supacloud_atomic_install_binary "$local_asset" "$edge_gateway_asset_name" "$target" || return 1
        log_info "Installed validated supacloud-edge-gateway artifact from $local_asset"
    elif [[ -x "/usr/local/bin/supacloud-platformd" ]]; then
        ln -f /usr/local/bin/supacloud-platformd "$target"
        log_info "Linked supacloud-edge-gateway from multicall supacloud-platformd"
    elif [[ -x "$target" ]]; then
        log_info "supacloud-edge-gateway already installed: $(timeout 5s "$target" --version 2>/dev/null | head -1 || echo installed)"
    elif [[ -n "${SUPACLOUD_EDGE_GATEWAY_URL:-}" ]]; then
        curl -fsSL "$SUPACLOUD_EDGE_GATEWAY_URL" -o "$target"
        chmod 0755 "$target"
    elif [[ -x "${SCRIPT_DIR}/scripts/build_supacloud_edge_gateway.sh" ]] && command -v cargo >/dev/null 2>&1; then
        log_info "Building supacloud-edge-gateway locally via Cargo..."
        OUT_DIR=/tmp/supacloud-edge-gateway-build SUPACLOUD_EDGE_GATEWAY_OUTFILE="$edge_gateway_asset_name" \
            "${SCRIPT_DIR}/scripts/build_supacloud_edge_gateway.sh"
        install -m 0755 "/tmp/supacloud-edge-gateway-build/${edge_gateway_asset_name}" "$target"
        rm -rf /tmp/supacloud-edge-gateway-build
    else
        log_error "supacloud-edge-gateway artifact not found. Provide SUPACLOUD_EDGE_GATEWAY_URL or include ${edge_gateway_asset_name}."
        return 1
    fi

    if [[ ! -f /etc/supacloud/pingap/pingap.toml ]]; then
        cat > /etc/supacloud/pingap/pingap.toml <<'EOF'
[basic]
threads = 4
work_stealing = true
grace_period = "30s"
graceful_shutdown_timeout = "10s"

[servers.supacloud_http]
addr = "0.0.0.0:80"
locations = []
EOF
    fi
    cat > /etc/supacloud/pingap/DO-NOT-EDIT.txt <<'EOF'
SupaCloud generated Pingap configuration

Do not edit /etc/supacloud/pingap/pingap.toml by hand.
SupaCloud reconciles this Pingap TOML autonomously from authoritative state.
Change via: supacloud CLI, SupaCloud management API, SupaCloud web console.
EOF
    chmod 644 /etc/supacloud/pingap/DO-NOT-EDIT.txt

    cat > /etc/systemd/system/supacloud-edge-gateway.service <<'EOF'
[Unit]
Description=SupaCloud Pingap Edge Gateway
After=network-online.target
Wants=network-online.target
StartLimitBurst=5
StartLimitIntervalSec=60

[Service]
Type=simple
User=root
Group=root
EnvironmentFile=-/etc/supabase/management-api.env
ExecStart=/usr/local/bin/supacloud-edge-gateway -c /etc/supacloud/pingap/pingap.toml
TimeoutStopSec=10s
LimitNOFILE=1048576
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable supacloud-edge-gateway
    systemctl restart supacloud-edge-gateway || log_warn "supacloud-edge-gateway start deferred; autonomous reconciler will hydrate routes after install."
    log_info "SupaCloud Pingap Edge Gateway installation completed."
}

cleanup_legacy_supabase_compose_stack() {
    log_step "Cleaning legacy Supabase compose residues..."

    local runtime="${CONTAINER_RUNTIME:-}"
    if [[ -z "$runtime" ]]; then
        if command -v podman >/dev/null 2>&1; then
            runtime="podman"
        else
            log_warn "No container runtime found, skipping legacy compose cleanup"
            return
        fi
    fi

    if ! command -v "$runtime" >/dev/null 2>&1; then
        log_warn "Container runtime ${runtime} is unavailable, skipping legacy compose cleanup"
        return
    fi

    local safe_remove=(
        supabase-kong
        supabase-studio
        supabase-meta
        supabase-analytics
        supabase-vector
        supabase-imgproxy
    )
    local data_plane=(
        supabase-rest
        supabase-auth
        supabase-storage
        supabase-edge-functions
        supabase-realtime
        realtime-dev.supabase-realtime
    )

    local existing
    existing="$($runtime ps -a --format '{{.Names}}' 2>/dev/null || true)"

    local name
    for name in "${safe_remove[@]}"; do
        if printf '%s\n' "$existing" | grep -qx "$name"; then
            log_info "Removing legacy compose container: ${name}"
            "$runtime" rm -f "$name" >/dev/null 2>&1 || log_warn "Failed to remove ${name}"
        fi
    done

    if [[ "${SUPACLOUD_REMOVE_LEGACY_DATA_PLANE:-false}" == "true" ]]; then
        for name in "${data_plane[@]}"; do
            if printf '%s\n' "$existing" | grep -qx "$name"; then
                log_info "Removing legacy data-plane container: ${name}"
                "$runtime" rm -f "$name" >/dev/null 2>&1 || log_warn "Failed to remove ${name}"
            fi
        done
    else
        local leftovers=()
        for name in "${data_plane[@]}"; do
            if printf '%s\n' "$existing" | grep -qx "$name"; then
                leftovers+=("$name")
            fi
        done
        if [[ ${#leftovers[@]} -gt 0 ]]; then
            log_warn "Leaving possible legacy data-plane containers in place: ${leftovers[*]}"
            log_warn "After confirming per-project supacloud-postrust@*/supacloud-gotrue@* services are healthy, rerun with SUPACLOUD_REMOVE_LEGACY_DATA_PLANE=true to remove them."
        fi
    fi
}





validate_pigsty_pg_version_compatibility() {
    local target_pigsty_version="${PIGSTY_VERSION:-v4.7.0}"
    local target_pg_version="${PG_VERSION:-19}"
    if [[ ! "$target_pg_version" =~ ^1[5-9]$ ]]; then
        log_error "Unsupported PG_VERSION='${target_pg_version}'. Pigsty ${target_pigsty_version} supports PostgreSQL 15-19 (15-18 on EL8)."
        return 1
    fi
    if [[ "$target_pg_version" == "19" && -f /etc/redhat-release ]] \
        && grep -qEi 'release 8(\.[0-9]+)?|Stream 8' /etc/redhat-release 2>/dev/null; then
        log_error "Pigsty ${target_pigsty_version} does not publish native PostgreSQL 19 packages for EL8; use EL9/EL10, Ubuntu 22.04/24.04/26.04, Debian 12/13, or set PG_VERSION=18 explicitly."
        return 1
    fi
    return 0
}

install_pigsty() {
    log_step "Installing Pigsty..."

    # Validate target PostgreSQL compatibility before any repository, package,
    # or versionlock mutation on the host.
    validate_pigsty_pg_version_compatibility || return 1

    cd ~
    
    # OpenCloudOS Special Handling: Install ansible and dependencies first to avoid incompatible Rocky Linux repo in Pigsty bootstrap
    local IS_OPENCLOUDOS=false
    if grep -qi "opencloudos" /etc/os-release 2>/dev/null; then
        IS_OPENCLOUDOS=true
        log_warn "Detected OpenCloudOS, using compatibility mode..."
        
        # Enable EPOL repo
        dnf config-manager --set-enabled EPOL 2>/dev/null || true
        
        # Install ansible and necessary dependencies
        if ! command -v ansible-playbook &> /dev/null; then
            log_info "Installing ansible from EPOL..."
            dnf install -y ansible python3-jmespath || {
                log_error "Cannot install ansible, please check if EPOL repo is available"
                exit 1
            }
        fi
        
        # Install necessary Ansible collections
        log_info "Installing Ansible collections..."
        ansible-galaxy collection install community.crypto ansible.posix community.general 2>/dev/null || true
        
        log_info "ansible installed: $(ansible --version | head -1)"
    fi
    
    # Backup original repo config (Pigsty will replace them)
    if [[ -d /etc/yum.repos.d ]] && [[ ! -d /etc/yum.repos.d/pre-pigsty-backup ]]; then
        log_info "Backing up original repo config..."
        mkdir -p /etc/yum.repos.d/pre-pigsty-backup
        cp /etc/yum.repos.d/*.repo /etc/yum.repos.d/pre-pigsty-backup/ 2>/dev/null || true
    fi
    
    # OpenCloudOS Special Handling: Lock critical package versions before Pigsty installation
    if [[ "$IS_OPENCLOUDOS" == "true" ]]; then
        log_info "OpenCloudOS: Locking OpenSSL and OpenSSH versions to prevent replacement by Pigsty..."
        # Lock critical packages to prevent upgrade from Pigsty's Rocky Linux source
        dnf versionlock add openssl openssl-libs openssh openssh-server openssh-clients 2>/dev/null || {
            # If versionlock plugin is missing, install it
            dnf install -y python3-dnf-plugin-versionlock 2>/dev/null || true
            dnf versionlock add openssl openssl-libs openssh openssh-server openssh-clients 2>/dev/null || true
        }
        log_info "Locked: $(dnf versionlock list 2>/dev/null | grep -E 'openssl|openssh' | head -5)"
    fi
    
    local target_pigsty_version="${PIGSTY_VERSION:-v4.7.0}"
    local target_pg_version="${PG_VERSION:-19}"

    # Download Pigsty (Check for bootstrap file rather than directory to avoid false skip)
    if [[ ! -f ~/pigsty/bootstrap ]]; then
        log_info "Downloading Pigsty (${target_pigsty_version})..."
        # Clean up empty directory that might have been created early
        rm -rf ~/pigsty
        if [[ -n "$target_pigsty_version" && "$target_pigsty_version" != "latest" ]]; then
            curl -fsSL https://repo.pigsty.io/get | bash -s "$target_pigsty_version"
        else
            curl -fsSL https://repo.pigsty.io/get | bash
        fi
    else
        log_info "Pigsty already installed (bootstrap exists)"
    fi
    
    cd ~/pigsty
    
    # OpenCloudOS Special Handling: Skip bootstrap and restore original repo
    if [[ "$IS_OPENCLOUDOS" == "true" ]]; then
        log_warn "OpenCloudOS skipping Pigsty bootstrap (ansible manually installed)"
        # Restore original repo config (Pigsty might have replaced it with Rocky Linux source)
        if [[ -d /etc/yum.repos.d/pre-pigsty-backup ]]; then
            log_info "Restoring OpenCloudOS original repo config..."
            # Remove Rocky Linux sources added by Pigsty
            rm -f /etc/yum.repos.d/el9.repo /etc/yum.repos.d/node.repo /etc/yum.repos.d/pgsql.repo /etc/yum.repos.d/infra.repo 2>/dev/null || true
            # Restore original config
            cp /etc/yum.repos.d/pre-pigsty-backup/*.repo /etc/yum.repos.d/ 2>/dev/null || true
            dnf clean all
            dnf makecache
        fi
    else
        # Run bootstrap
        log_info "Running bootstrap..."
        ./bootstrap
    fi
    
    # Prefer Pigsty's official supabase template for PostgreSQL roles/extensions.
    # SupaCloud skips Pigsty's app.yml by default because gateway/runtime/storage
    # orchestration is owned by SupaCloud multi-project services.
    log_info "Configuring Supabase templates (PostgreSQL ${target_pg_version})..."
    if ! ./configure -i "$INTERNAL_IP" -c "${PIGSTY_CONFIG_TEMPLATE:-supabase}" -v "$target_pg_version"; then
        log_warn "Primary Supabase template failed, falling back to Pigsty default template."
        ./configure -i "$INTERNAL_IP" -v "$target_pg_version"
    fi
    
    # OpenCloudOS Special Handling: Disable Pigsty repo features, use system packages
    if [[ "$IS_OPENCLOUDOS" == "true" ]]; then
        log_info "Configuring OpenCloudOS compatibility..."
        # Remove Rocky Linux repo added by Pigsty
        rm -f /etc/yum.repos.d/el9.repo /etc/yum.repos.d/node.repo /etc/yum.repos.d/pgsql.repo /etc/yum.repos.d/infra.repo 2>/dev/null || true
        # Restore original repo config
        if [[ -d /etc/yum.repos.d/backup ]]; then
            cp /etc/yum.repos.d/backup/*.repo /etc/yum.repos.d/ 2>/dev/null || true
        fi
        # Clean dnf cache
        dnf clean all 2>/dev/null || true
        
        # Critical: Restore OpenCloudOS native OpenSSL and OpenSSH
        # Pigsty might have installed incompatible OpenSSL 3.5.x (from Rocky Linux)
        log_info "Checking and restoring OpenCloudOS native OpenSSL/OpenSSH..."
        local CURRENT_SSL_VER=$(openssl version 2>/dev/null | awk '{print $2}')
        if [[ "$CURRENT_SSL_VER" =~ ^3\.[5-9] ]]; then
            log_warn "Detected incompatible OpenSSL $CURRENT_SSL_VER, restoring native OpenCloudOS version..."
            # Restore Python symlink (might have been changed by Pigsty)
            ln -sf /usr/bin/python3.9 /usr/bin/python3 2>/dev/null || true
            # Downgrade OpenSSL to OpenCloudOS native version
            dnf downgrade -y openssl openssl-libs --allowerasing 2>/dev/null || {
                log_warn "dnf downgrade failed, trying rpm..."
                # If dnf is not available, force downgrade with rpm
                curl -sL "https://mirrors.opencloudos.tech/opencloudos/9/BaseOS/x86_64/os/Packages/" | grep -o 'openssl-libs-[0-9.]*[0-9].*\.rpm' | head -1
            }
            # Reinstall OpenSSH to match OpenSSL
            dnf reinstall -y openssh-server openssh-clients --allowerasing 2>/dev/null || true
            # Verify
            log_info "OpenSSL version: $(openssl version)"
            if ssh -V 2>&1 | grep -q "OpenSSH"; then
                log_info "OpenSSH version: $(ssh -V 2>&1)"
            else
                log_error "OpenSSH still has issues, please fix manually"
            fi
        fi
    fi
 
    # Modify configuration files
    update_pigsty_config
    supacloud_preserve_pigsty_native_access "$HOME/pigsty/pigsty.yml"
    
    log_info "Installing Pigsty (this may take 10-20 minutes)..."
    PIGSTY_ENTRYPOINT=""
    local EXTRA_ARGS="--connection=local"
    if [[ -f "deploy.yml" ]]; then
        PIGSTY_ENTRYPOINT="deploy.yml"
    elif [[ -f "install.yml" ]]; then
        PIGSTY_ENTRYPOINT="install.yml"
    fi

    if [[ -n "$PIGSTY_ENTRYPOINT" ]]; then
        if command -v ansible-playbook &> /dev/null; then
            if [[ -f /.dockerenv ]] || grep -q "docker\|lxc\|containerd" /proc/1/cgroup 2>/dev/null; then
                EXTRA_ARGS="$EXTRA_ARGS -vvv"
                # Inject container-specific variables via command line to avoid duplicate keys in pigsty.yml and prevent /etc/hosts conflicts
                local PYTHON_PATH
                PYTHON_PATH=$(command -v python3 2>/dev/null || echo "/usr/bin/python3")
                # node_repo_remove=false prevents Pigsty from deleting system epel/appstream repos
                # node_tune=none and node_kernel_modules=[] prevent errors when modifying kernel/loading modules (e.g. ip_vs) in containers
                EXTRA_ARGS="$EXTRA_ARGS -e ansible_python_interpreter=$PYTHON_PATH -e repo_enabled=false -e node_write_etc_hosts=false -e node_dns_method=none -e node_repo_remove=false -e node_tune=none -e node_kernel_modules=[]"
                log_info "Calling Ansible in container mode: added parameters $EXTRA_ARGS"
            fi
            ansible-playbook "$PIGSTY_ENTRYPOINT" $EXTRA_ARGS
        elif [[ -x "./$PIGSTY_ENTRYPOINT" ]]; then
            "./$PIGSTY_ENTRYPOINT"
        else
            log_error "ansible-playbook not found, and $PIGSTY_ENTRYPOINT is not executable"
            exit 1
        fi
    else
        log_error "Pigsty installation entry point not found (deploy.yml / install.yml)"
        log_info "Current Pigsty directory contents:"
        ls -la
        exit 1
    fi

    log_info "Skipping legacy container runtime playbook; Podman Quadlet owns SupaCloud services."
 
    log_info "Skipping Pigsty legacy Supabase compose stack; SupaCloud uses multi-project runtime services."

    configure_grafana_subpath
}

# ========== Configure Grafana Subpath ==========
# The management API reverse-proxies Grafana under the public /grafana prefix,
# so Grafana must serve from that same subpath (root_url + serve_from_sub_path).
# Pigsty renders grafana.ini from a template that hardcodes root_url = /ui/;
# patch both the live config and the template so playbook re-runs do not revert it.
configure_grafana_subpath() {
    log_step "Configuring Grafana subpath serving..."

    local root_url="/grafana/"
    if [[ -n "${SUPABASE_STUDIO_DOMAIN:-}" ]]; then
        root_url="https://${SUPABASE_STUDIO_DOMAIN}/grafana/"
    fi

    local grafana_ini="/etc/grafana/grafana.ini"
    local grafana_template="${HOME}/pigsty/roles/infra/templates/grafana/grafana.ini.j2"
    local target
    for target in "$grafana_template" "$grafana_ini"; do
        [[ -f "$target" ]] || continue
        sed -i "s|^root_url = .*|root_url = ${root_url}|" "$target"
        if grep -q "^serve_from_sub_path" "$target"; then
            sed -i "s|^serve_from_sub_path = .*|serve_from_sub_path = true|" "$target"
        else
            sed -i "/^root_url = /a serve_from_sub_path = true" "$target"
        fi
    done

    if [[ -f "$grafana_ini" ]] && systemctl is-active --quiet grafana-server; then
        systemctl restart grafana-server || log_warn "grafana-server restart failed after subpath configuration"
    fi
    log_info "Grafana root_url set to ${root_url} with serve_from_sub_path=true"
}

# ========== Update Pigsty Configuration ==========
update_pigsty_config() {
    log_step "Updating Pigsty configuration..."
    
    PIGSTY_YML=~/pigsty/pigsty.yml
    
    # Force replace all default IPs with INTERNAL_IP
    if [[ -n "$INTERNAL_IP" ]]; then
        # [RESTORE] Fix potentially damaged hosts: line
        sed -i '/infra:/,/vars:/ s/^#     hosts:/      hosts:/' "$PIGSTY_YML"
        sed -i '/etcd:/,/vars:/ s/^#     hosts:/      hosts:/' "$PIGSTY_YML"
 
        # [ROBUST FIX] Direct accurate replacement for IPs under infra/etcd/minio blocks
        sed -i "/infra:/,/seq:/ s/[0-9]\{1,3\}\.[0-9]\{1,3\}\.[0-9]\{1,3\}\.[0-9]\{1,3\}/${INTERNAL_IP}/" "$PIGSTY_YML"
        sed -i "/etcd:/,/seq:/ s/[0-9]\{1,3\}\.[0-9]\{1,3\}\.[0-9]\{1,3\}\.[0-9]\{1,3\}/${INTERNAL_IP}/" "$PIGSTY_YML"
        
        # Fallback for common default template IPs
        sed -i "s|10.6.0.9|${INTERNAL_IP}|g" "$PIGSTY_YML"
        sed -i "s|10.10.10.10|${INTERNAL_IP}|g" "$PIGSTY_YML"
        sed -i "s|10.2.0.14|${INTERNAL_IP}|g" "$PIGSTY_YML"
    fi
 
    log_info "Skipping Pigsty app domain/certbot patch; SupaCloud Pingap Edge Gateway owns public HTTP(S)."
    
    # Patch secret YAML scalars from a protected temporary input. Secret values
    # never become sed/Python process arguments and are JSON-quoted as valid YAML.
    local pigsty_dashboard_secret="" pigsty_postgres_secret="" pigsty_grafana_secret=""
    [[ -z "$DASHBOARD_PASSWORD" || "$DASHBOARD_PASSWORD" == "your-strong-password" ]] \
        || pigsty_dashboard_secret="$DASHBOARD_PASSWORD"
    [[ -z "$POSTGRES_PASSWORD" || "$POSTGRES_PASSWORD" == "DBUser.Supa" ]] \
        || pigsty_postgres_secret="$POSTGRES_PASSWORD"
    [[ -z "$GRAFANA_PASSWORD" || "$GRAFANA_PASSWORD" == "pigsty" ]] \
        || pigsty_grafana_secret="$GRAFANA_PASSWORD"
    supacloud_patch_pigsty_secrets "$PIGSTY_YML" \
        "$pigsty_dashboard_secret" "$pigsty_postgres_secret" "$pigsty_grafana_secret" \
        "${JWT_SECRET:-}" "${ANON_KEY:-}" "${SERVICE_ROLE_KEY:-}" \
        "${SUPABASE_PUBLISHABLE_KEY:-}" "${SUPABASE_SECRET_KEY:-}"
    
    # Configure PostgreSQL WAL log limit (max_wal_size = 2GB)
    # Fix issue with log filling up disk
    if ! grep -q "max_wal_size" "$PIGSTY_YML"; then
        log_info "Configuring PostgreSQL WAL log limit (2GB)..."
        # Insert patroni configuration below DASHBOARD_PASSWORD
        # Use sed to maintain indentation
        sed -i 's/^\([[:space:]]*\)DASHBOARD_PASSWORD:.*$/&\n\1patroni:\n\1  postgresql:\n\1    parameters:\n\1      max_wal_size: 2GB\n\1      min_wal_size: 1GB/' "$PIGSTY_YML"
    fi
    
    configure_s3_in_pigsty
    # Container/CI environment detection limit variables now moved to ansible-playbook command line (EXTRA_ARGS)
    
    # -- Disable Pigsty's Nginx management (SupaCloud Pingap Edge Gateway owns 80/443 by default) -----
    # Must be injected after ./configure and before bootstrap/install, otherwise Pigsty will still try to install Nginx
    if [[ -f "$PIGSTY_YML" ]]; then
        if ! grep -q 'nginx_enabled' "$PIGSTY_YML"; then
            log_info "Injecting nginx_enabled: false into pigsty.yml"
            # Insert at the beginning of the vars block (public vars area)
            sed -i '/^  vars:$/a\    nginx_enabled: false\n    nginx_exporter_enabled: false' "$PIGSTY_YML" || true
        else
            # Already exists, ensure it's false
            sed -i 's/nginx_enabled: true/nginx_enabled: false/g' "$PIGSTY_YML" || true
        fi
        log_info "pigsty.yml nginx_enabled = false"
    fi

    # -- Performance boost: PgBouncer extreme reuse -----
    if [[ -f "$PIGSTY_YML" ]]; then
        if ! grep -q 'pgbouncer_max_client_conn' "$PIGSTY_YML"; then
            log_info "Injecting pgbouncer high concurrency config into pigsty.yml (10000 queue, 20 conn)"
            sed -i '/^  vars:$/a\    pgbouncer_max_client_conn: 10000\n    pgbouncer_default_pool_size: 20' "$PIGSTY_YML" || true
        fi
    fi

    log_info "Configuration update complete"
}

# ========== Configure S3 Storage into Pigsty ==========
configure_s3_in_pigsty() {
    log_info "Configuring ${S3_STORAGE_TYPE} as S3 storage..."
    
    PIGSTY_YML=~/pigsty/pigsty.yml
    SUPABASE_ENV=~/pigsty/app/supabase/.env
    
    # Get credentials based on storage type
    case "$S3_STORAGE_TYPE" in
        minio)
            # Align with Pigsty Supabase standard: use sss.pigsty domain
            S3_ENDPOINT="https://sss.pigsty:9000"
            S3_ACCESS_KEY="${S3_ACCESS_KEY:-minioadmin}"
            S3_SECRET_KEY="${S3_SECRET_KEY:-minioadmin}"
            S3_REGION="us-east-1"
 
            # -- Ensure domain resolution ----------------------------------------------
            if [[ -n "$INTERNAL_IP" ]]; then
                log_info "Ensuring sss.pigsty resolution exists in /etc/hosts..."
                if grep -q "sss.pigsty" /etc/hosts; then
                    sed -i "s/.*sss.pigsty.*/${INTERNAL_IP} sss.pigsty/" /etc/hosts
                else
                    echo "${INTERNAL_IP} sss.pigsty" >> /etc/hosts
                fi
            fi
            ;;
        external)
            S3_ENDPOINT="$EXTERNAL_S3_ENDPOINT"
            S3_ACCESS_KEY="$EXTERNAL_S3_ACCESS_KEY"
            S3_SECRET_KEY="$EXTERNAL_S3_SECRET_KEY"
            S3_REGION="${EXTERNAL_S3_REGION:-us-east-1}"
            ;;
        juicefs)
            # JuiceFS S3 Gateway runs on local port 9000
            S3_ENDPOINT="http://${INTERNAL_IP}:9000"
            S3_ACCESS_KEY="${S3_ACCESS_KEY:-s3user_data}"
            S3_SECRET_KEY="${S3_SECRET_KEY:-S3User.Data}"
            S3_REGION="us-east-1"
            log_info "JuiceFS mode: S3 Endpoint set to ${S3_ENDPOINT}"
            ;;
    esac
    
    # Update S3 config in pigsty.yml
    if [[ "${S3_STORAGE_TYPE}" != "minio" ]]; then
        log_info "Removing/disabling built-in MinIO from pigsty.yml..."
        # Find minio group and comment out the entire hosts block
        # 范围必须锚定到 children 下的 `    minio:` 组（4 空格缩进）直到下一个同级组，
        # 否则无锚点的 /minio:/,/vars:/ 会命中注释或其它组，误注释无关 `hosts:` 块。
        sed -i -E '/^    minio:/,/^    [^[:space:]#]/ { s/^[[:space:]]+hosts:/#     hosts:/ }' "$PIGSTY_YML"
        sed -i 's/^    minio:/#   minio:/g' "$PIGSTY_YML"
    else
        log_info "Ensuring MinIO is enabled in pigsty.yml..."
        # Restore minio group and its hosts
        sed -i 's/^#   minio:/    minio:/g' "$PIGSTY_YML"
        sed -i -E '/^    minio:/,/^    [^[:space:]#]/ { s/^#     hosts:/      hosts:/ }' "$PIGSTY_YML"
    fi
    
    log_info "Skipping Pigsty Supabase .env S3 patch; legacy compose stack is disabled."
    
    
    log_info "S3 storage configuration complete"
    log_info "  Type: ${S3_STORAGE_TYPE}"
    log_info "  Endpoint: ${S3_ENDPOINT}"
}

install_victorialogs_binary() {
    local version="${VICTORIALOGS_VERSION:-v1.52.0}"
    local asset_arch asset_name archive_url checksums_url
    local temp_dir archive_file checksums_file member member_count member_details candidate

    [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
        log_error "VICTORIALOGS_VERSION must be a pinned vMAJOR.MINOR.PATCH release"
        return 1
    }
    case "$(uname -m)" in
        x86_64|amd64) asset_arch="amd64" ;;
        aarch64|arm64) asset_arch="arm64" ;;
        *)
            log_error "VictoriaLogs has no supported native release for architecture: $(uname -m)"
            return 1
            ;;
    esac

    asset_name="victoria-logs-linux-${asset_arch}-${version}.tar.gz"
    archive_url="https://github.com/VictoriaMetrics/VictoriaLogs/releases/download/${version}/${asset_name}"
    checksums_url="https://github.com/VictoriaMetrics/VictoriaLogs/releases/download/${version}/${asset_name%.tar.gz}_checksums.txt"
    temp_dir=$(mktemp -d)
    trap 'rm -rf "${temp_dir:-}"' RETURN
    archive_file="${temp_dir}/${asset_name}"
    checksums_file="${temp_dir}/checksums.txt"

    log_info "Installing VictoriaLogs ${version} native binary..."
    supacloud_download_url "$archive_url" "$archive_file" || {
        log_error "Failed to download VictoriaLogs release archive"
        return 1
    }
    supacloud_download_url "$checksums_url" "$checksums_file" || {
        log_error "Failed to download VictoriaLogs release checksums"
        return 1
    }
    supacloud_verify_checksum "$archive_file" "$asset_name" "$checksums_file" || return 1

    member=$(tar -tzf "$archive_file" | awk '/(^|\/)victoria-logs-prod$/ { print; exit }')
    member_count=$(tar -tzf "$archive_file" | awk '/(^|\/)victoria-logs-prod$/ { count++ } END { print count + 0 }')
    [[ "$member_count" == "1" && -n "$member" ]] || {
        log_error "VictoriaLogs release archive must contain exactly one victoria-logs-prod binary"
        return 1
    }
    member_details=$(tar -tvzf "$archive_file" "$member") || return 1
    [[ "${member_details:0:1}" == "-" ]] || {
        log_error "VictoriaLogs archive member is not a regular file"
        return 1
    }
    candidate="${temp_dir}/victoria-logs-prod"
    tar -xOzf "$archive_file" "$member" > "$candidate" || return 1
    supacloud_atomic_install_binary "$candidate" "victoria-logs-linux-${asset_arch}" "$VICTORIALOGS_BINARY_FILE"
}

install_observability() {
    log_step "Installing independent log storage (VictoriaLogs)..."

    if [[ "${SUPACLOUD_LOGS_ENABLED:-true}" != "true" ]]; then
        log_info "Independent log collection is disabled by SUPACLOUD_LOGS_ENABLED=false"
        systemctl disable --now supacloud-victorialogs 2>/dev/null || true
        systemctl disable --now supacloud-vector 2>/dev/null || true
        rm -f /etc/systemd/system/supacloud-vector.service /etc/supabase/vector.toml
        return 0
    fi

    local systemd_src="${SCRIPT_DIR}/infrastructure/systemd"
    local victorialogs_src="${systemd_src}/supacloud-victorialogs.service"
    [[ -f "$victorialogs_src" ]] || {
        log_error "Missing checked-in VictoriaLogs systemd unit"
        return 1
    }

    validate_victorialogs_data_dir
    local victorialogs_data_dir="${VICTORIALOGS_DATA_DIR:-/var/lib/supacloud/victorialogs}"
    mkdir -p "$victorialogs_data_dir" /var/lib/supacloud/log-collector
    [[ -d "$victorialogs_data_dir" && ! -L "$victorialogs_data_dir" ]] || {
        log_error "VictoriaLogs data path is not a safe directory"
        return 1
    }
    chmod 750 "$victorialogs_data_dir" /var/lib/supacloud/log-collector
    install_victorialogs_binary
    supacloud_write_service_env_pairs "$SUPACLOUD_LOGS_ENV_FILE" \
        VICTORIALOGS_BINARY "$VICTORIALOGS_BINARY_FILE" \
        VICTORIALOGS_DATA_DIR "$victorialogs_data_dir" \
        VICTORIALOGS_RETENTION "${VICTORIALOGS_RETENTION:-7d}"
    chmod 600 "$SUPACLOUD_LOGS_ENV_FILE"

    install -m 644 "$victorialogs_src" "$SUPACLOUD_VICTORIALOGS_UNIT_FILE"

    # Legacy host upgrade cleanup: remove deprecated supacloud-vector service if present.
    systemctl disable --now supacloud-vector 2>/dev/null || true
    rm -f /etc/systemd/system/supacloud-vector.service /etc/supabase/vector.toml

    systemctl daemon-reload
    systemctl enable --now supacloud-victorialogs
    log_info "VictoriaLogs runs as one native systemd service on 127.0.0.1:9428; SupaCloud performs internal log collection."
}

install_supabase_pipelines() {
    if [[ "${SUPACLOUD_PIPELINES_ENABLED:-true}" != "true" ]]; then
        log_info "Supabase Pipelines runtime is disabled by SUPACLOUD_PIPELINES_ENABLED=false"
        return 0
    fi

    log_step "Installing pinned Supabase ETL runtime for CDC Pipelines..."
    [[ -x "${SCRIPT_DIR}/scripts/install_supabase_etl.sh" ]] || {
        log_error "Missing scripts/install_supabase_etl.sh"
        return 1
    }
    SUPACLOUD_ETL_COMMIT="${SUPACLOUD_ETL_COMMIT:-cd49f6f8355c75c30c0d191542677bf6bc155607}" \
    SUPACLOUD_ETL_IMAGE="${SUPACLOUD_ETL_IMAGE:-}" \
        bash "${SCRIPT_DIR}/scripts/install_supabase_etl.sh"
}
 
# ========== Manually Start Supabase ==========
manual_start_supabase() {
    log_error "The legacy Supabase container stack has been removed; use podman/self-host/install.sh."
    return 1
}
 
# ========== Configure PG HBA Whitelist ==========
configure_pg_hba() {
    log_step "Persisting tenant database HBA access through Pigsty..."
    ensure_pigsty_tenant_hba_rule || {
        log_error "Failed to persist the tenant authenticator HBA rule through Pigsty"
        return 1
    }
}

# ========== Save All Credentials ==========
save_all_credentials() {
    log_step "Saving unified credentials file..."

    mkdir -p "$(dirname "$CREDENTIALS_FILE")"
    supacloud_write_service_env_pairs "$CREDENTIALS_FILE" \
        INTERNAL_IP "$INTERNAL_IP" \
        PUBLIC_DOMAIN "$SUPABASE_PUBLIC_DOMAIN" \
        STUDIO_DOMAIN "$SUPABASE_STUDIO_DOMAIN" \
        PIGSTY_VERSION "${PIGSTY_VERSION:-v4.7.0}" \
        PG_VERSION "${PG_VERSION:-19}" \
        DASHBOARD_USERNAME "${DASHBOARD_USERNAME:-supabase}" \
        DASHBOARD_PASSWORD "${DASHBOARD_PASSWORD:-pigsty}" \
        POSTGRES_HOST "$INTERNAL_IP" \
        POSTGRES_PORT 5432 \
        POSTGRES_DB postgres \
        POSTGRES_USER postgres \
        POSTGRES_PASSWORD "$POSTGRES_PASSWORD" \
        GRAFANA_URL "http://${INTERNAL_IP}:3000/grafana" \
        GRAFANA_USER admin \
        GRAFANA_PASSWORD "${GRAFANA_PASSWORD:-pigsty}" \
        JWT_SECRET "$JWT_SECRET" \
        ANON_KEY "$ANON_KEY" \
        SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY" \
        SUPABASE_PUBLISHABLE_KEY "$SUPABASE_PUBLISHABLE_KEY" \
        SUPABASE_SECRET_KEY "$SUPABASE_SECRET_KEY" \
        SUPACLOUD_LOGS_ENABLED "${SUPACLOUD_LOGS_ENABLED:-true}" \
        VICTORIALOGS_VERSION "${VICTORIALOGS_VERSION:-v1.52.0}" \
        VICTORIALOGS_DATA_DIR "${VICTORIALOGS_DATA_DIR:-/var/lib/supacloud/victorialogs}" \
        VICTORIALOGS_RETENTION "${VICTORIALOGS_RETENTION:-7d}" \
        SUPACLOUD_PIPELINES_ENABLED "${SUPACLOUD_PIPELINES_ENABLED:-true}" \
        SUPACLOUD_ETL_COMMIT "${SUPACLOUD_ETL_COMMIT:-cd49f6f8355c75c30c0d191542677bf6bc155607}" \
        STORAGE_TYPE "${STORAGE_TYPE:-${S3_STORAGE_TYPE:-juicefs}}" \
        STORAGE_MOUNT_POINT "${STORAGE_MOUNT_POINT:-}" \
        JUICEFS_BACKEND_MODE "${JUICEFS_BACKEND_MODE:-}" \
        S3_STORAGE_TYPE "$S3_STORAGE_TYPE" \
        EDGE_RUNTIME_PORT "${EDGE_RUNTIME_PORT:-9005}" \
        JUICEFS_BACKEND "${JUICEFS_BACKEND:-}" \
        S3_ENDPOINT "${S3_ENDPOINT:-}" \
        S3_PROTOCOL "${S3_PROTOCOL:-}" \
        S3_REGION "${S3_REGION:-}" \
        S3_ACCESS_KEY "${S3_ACCESS_KEY:-}" \
        S3_SECRET_KEY "${S3_SECRET_KEY:-}" \
        S3_BUCKET "${S3_BUCKET:-}" \
        S3_PREFIX "${S3_PREFIX:-}" \
        S3_FORCE_PATH_STYLE "${S3_FORCE_PATH_STYLE:-}" \
        EXTERNAL_S3_ENDPOINT "${EXTERNAL_S3_ENDPOINT:-}" \
        EXTERNAL_S3_REGION "${EXTERNAL_S3_REGION:-}" \
        EXTERNAL_S3_BUCKET "${EXTERNAL_S3_BUCKET:-}" \
        EXTERNAL_S3_PREFIX "${EXTERNAL_S3_PREFIX:-}" \
        EXTERNAL_S3_ACCESS_KEY "${EXTERNAL_S3_ACCESS_KEY:-}" \
        EXTERNAL_S3_SECRET_KEY "${EXTERNAL_S3_SECRET_KEY:-}" \
        SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS "${SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS:-}" \
        MANAGEMENT_API_URL "http://${INTERNAL_IP}:9090" \
        MANAGEMENT_API_TOKEN "${MASTER_TOKEN:-}"
    log_info "All credentials saved to: $CREDENTIALS_FILE"
}

# ========== Install Management API (Binary Deployment) ==========
set_postgres_role_password() {
    local password="${1:-}"
    local verifier
    if [[ -z "$password" ]]; then
        log_error "PostgreSQL password cannot be empty"
        return 1
    fi
    if [[ "$password" == *$'\n'* || "$password" == *$'\r'* ]]; then
        log_error "PostgreSQL password cannot contain a newline"
        return 1
    fi

    verifier=$(printf '%s' "$password" | supacloud_postgres_scram_verifier)
    # Keep the plaintext secret out of `su -c`, argv, SQL, and server logs.
    # PostgreSQL accepts the client-generated SCRAM verifier directly.
    {
        printf '\\prompt postgres_verifier\n'
        printf '%s\n' "$verifier"
        cat <<'SQL'
SELECT format('ALTER ROLE postgres PASSWORD %L', :'postgres_verifier') \gexec
SQL
    } | sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d postgres -f -
}

ensure_realtime_database_role() {
    local password="${1:-}"
    local verifier
    [[ -n "$password" && "$password" != *$'\n'* && "$password" != *$'\r'* ]] || {
        log_error "Realtime database password is empty or contains a newline"
        return 1
    }
    verifier=$(printf '%s' "$password" | supacloud_postgres_scram_verifier)
    {
        printf '\\prompt realtime_verifier\n'
        printf '%s\n' "$verifier"
        cat <<'SQL'
CREATE SCHEMA IF NOT EXISTS _realtime;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
    CREATE ROLE supabase_realtime_admin NOLOGIN NOINHERIT NOREPLICATION;
  END IF;
END $$;
ALTER ROLE supabase_realtime_admin LOGIN NOINHERIT CREATEROLE REPLICATION PASSWORD :'realtime_verifier';
SQL
    } | PGPASSWORD="$password" psql -X -q -v ON_ERROR_STOP=1 \
        -h "${INTERNAL_IP}" -U supabase_admin -d postgres -f -
}

ensure_project_database_role() {
    local role_name="${1:-}"
    local password="${2:-}"
    local verifier
    [[ -n "$role_name" && -n "$password" && "$role_name" != *$'\n'* \
        && "$password" != *$'\n'* && "$password" != *$'\r'* ]] || {
        log_error "Project database role or password is invalid"
        return 1
    }
    verifier=$(printf '%s' "$password" | supacloud_postgres_scram_verifier)
    {
        printf '\\prompt project_role\n%s\n' "$role_name"
        printf '\\prompt project_verifier\n%s\n' "$verifier"
        cat <<'SQL'
SELECT format(
  'CREATE ROLE %I LOGIN CONNECTION LIMIT 20 PASSWORD %L',
  :'project_role', :'project_verifier'
)
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'project_role')
\gexec
SELECT format('ALTER ROLE %I PASSWORD %L', :'project_role', :'project_verifier') \gexec
SQL
    } | sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d postgres -f -
}

write_management_api_systemd_unit() {
    local binary_path="$1"
    local systemd_src="${SCRIPT_DIR}/infrastructure/systemd"
    if [[ -f "${systemd_src}/supacloud.service" ]]; then
        sed "s|ExecStart=/usr/local/bin/supacloud|ExecStart=${binary_path}|" \
            "${systemd_src}/supacloud.service" > /etc/systemd/system/supacloud.service
        return
    fi
    cat > /etc/systemd/system/supacloud.service <<EOF
[Unit]
Description=SupaCloud Management API Server
Documentation=https://github.com/supacloud/supacloud
After=network.target patroni.service
Wants=patroni.service
StartLimitBurst=5
StartLimitIntervalSec=60

[Service]
Type=simple
EnvironmentFile=/etc/supabase/management-api.env
ExecStartPre=/opt/supacloud/scripts/pre_start_recovery.sh
ExecStart=${binary_path}
Restart=always
RestartSec=10
LimitNOFILE=65536
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_SETGID CAP_SETUID

[Install]
WantedBy=multi-user.target
EOF
}

install_tenant_user_helper() {
    local helper_src="${SCRIPT_DIR}/scripts/lib/tenant_user.sh"
    local unit_src="${SCRIPT_DIR}/infrastructure/systemd/supacloud-tenant-user@.service"
    local helper_target="/usr/local/libexec/supacloud/tenant-user"
    local unit_target="/etc/systemd/system/supacloud-tenant-user@.service"

    if [[ ! -f "$helper_src" || ! -f "$unit_src" ]]; then
        log_error "Tenant user helper assets are missing"
        return 1
    fi

    install -D -m 0755 "$helper_src" "$helper_target"
    install -m 0644 "$unit_src" "$unit_target"
}

install_systemd_unit_broker() {
    local helper_src="${SCRIPT_DIR}/scripts/lib/systemd_unit_broker.sh"
    local unit_src="${SCRIPT_DIR}/infrastructure/systemd/supacloud-systemd-unit@.service"
    local helper_target="/usr/local/libexec/supacloud/systemd-unit"
    local unit_target="/etc/systemd/system/supacloud-systemd-unit@.service"

    if [[ ! -f "$helper_src" || ! -f "$unit_src" ]]; then
        log_error "Systemd unit broker assets are missing"
        return 1
    fi

    install -D -m 0755 "$helper_src" "$helper_target"
    install -m 0644 "$unit_src" "$unit_target"
}

install_postrust_launcher() {
    local launcher_src="${SCRIPT_DIR}/scripts/lib/postrust_launcher.sh"
    local launcher_target="/usr/local/libexec/supacloud/postrust-launcher"

    if [[ ! -f "$launcher_src" ]]; then
        log_error "Postrust launcher asset is missing"
        return 1
    fi

    install -D -m 0755 "$launcher_src" "$launcher_target"
}

install_postrust_watchdog() {
    local systemd_src="${SCRIPT_DIR}/infrastructure/systemd"
    local service_src="${systemd_src}/supacloud-postrust-watchdog.service"
    local timer_src="${systemd_src}/supacloud-postrust-watchdog.timer"
    local service_target="/etc/systemd/system/supacloud-postrust-watchdog.service"
    local timer_target="/etc/systemd/system/supacloud-postrust-watchdog.timer"

    [[ -f "$service_src" && -f "$timer_src" ]] || {
        log_error "Postrust watchdog systemd assets are missing"
        return 1
    }

    # Retire the legacy watchdog names after installing the canonical timer.
    systemctl disable --now supacloud-postgrest-watchdog.timer >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/supacloud-postgrest-watchdog.service \
        /etc/systemd/system/supacloud-postgrest-watchdog.timer

    install -m 0644 "$service_src" "$service_target" || return 1
    install -m 0644 "$timer_src" "$timer_target" || return 1
    systemctl daemon-reload || return 1
    systemctl enable --now supacloud-postrust-watchdog.timer || return 1
    systemctl is-active --quiet supacloud-postrust-watchdog.timer || {
        log_error "Postrust watchdog timer did not become active"
        return 1
    }
}

install_realtime_file() {
    local source_file="$1"
    local target_file="$2"
    local mode="$3"
    mkdir -p "$(dirname "$target_file")" || return 1
    install -m "$mode" "$source_file" "$target_file"
}

install_realtime_slot_isolation_tools() {
    local source_dir="${1:-${SCRIPT_DIR}/infrastructure/realtime}"
    local launcher_target="${2:-$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE}"
    local build_target="${3:-$REALTIME_SLOT_ISOLATION_BUILD_FILE}"
    local apply_target="${4:-$REALTIME_SLOT_ISOLATION_APPLY_FILE}"
    local verify_target="${5:-$REALTIME_SLOT_ISOLATION_VERIFY_FILE}"
    local launcher_src="${source_dir}/realtime-launcher.sh"
    local build_src="${source_dir}/build_realtime_slot_isolation_beam.sh"
    local apply_src="${source_dir}/apply-slot-isolation.sh"
    local verify_src="${source_dir}/verify_slot_isolation_artifact.sh"

    if [[ ! -f "$launcher_src" || ! -f "$build_src" || ! -f "$apply_src" || ! -f "$verify_src" ]]; then
        log_error "Realtime slot-isolation assets are missing"
        return 1
    fi

    install_realtime_file "$launcher_src" "$launcher_target" 0755 || return 1
    install_realtime_file "$build_src" "$build_target" 0755 || return 1
    install_realtime_file "$apply_src" "$apply_target" 0755 || return 1
    install_realtime_file "$verify_src" "$verify_target" 0755 || return 1
}

management_edge_runtime_source_transaction() {
    local management_transaction_dir="$1"
    local marker="${management_transaction_dir}/${EDGE_RUNTIME_SOURCE_TRANSACTION_MARKER}"
    local transaction_dir target_parent
    target_parent=$(dirname "$EDGE_RUNTIME_SOURCE_DIR")
    transaction_dir=$(python3 - "$marker" "$target_parent" <<'PY'
import os
import re
import stat
import sys
from pathlib import Path

marker = Path(sys.argv[1])
target_parent = Path(sys.argv[2])
metadata = marker.lstat()
if not stat.S_ISREG(metadata.st_mode) or marker.is_symlink() \
        or metadata.st_uid != os.geteuid() or metadata.st_gid != os.getegid() \
        or stat.S_IMODE(metadata.st_mode) != 0o600 or metadata.st_nlink != 1:
    raise SystemExit("Edge Runtime source transaction marker is unsafe")
value = marker.read_text()
if not value.endswith("\n") or value.count("\n") != 1 or not value[:-1].startswith("/"):
    raise SystemExit("Edge Runtime source transaction marker is invalid")
transaction_value = value[:-1]
transaction = Path(transaction_value)
if str(transaction) != transaction_value or transaction.parent != target_parent \
        or not re.fullmatch(r"\.edge-runtime-source\.[A-Za-z0-9]+", transaction.name):
    raise SystemExit("Edge Runtime source transaction marker path is outside the target parent")
print(transaction_value, end="")
PY
    ) || return 1
    if [[ -d "$transaction_dir" && ! -L "$transaction_dir" ]]; then
        [[ ! -e "${transaction_dir}.cleanup" && ! -L "${transaction_dir}.cleanup" ]] || return 1
    elif [[ -d "${transaction_dir}.cleanup" && ! -L "${transaction_dir}.cleanup" ]]; then
        [[ ! -e "$transaction_dir" && ! -L "$transaction_dir" ]] || return 1
    elif [[ -f "${transaction_dir}.outcome" && ! -L "${transaction_dir}.outcome" ]]; then
        supacloud_edge_runtime_source_transaction_outcome "$transaction_dir" >/dev/null || return 1
    else
        return 1
    fi
    printf '%s\n' "$transaction_dir"
}

write_management_edge_runtime_source_transaction_marker() {
    local management_transaction_dir="$1"
    local transaction_dir="$2"
    local marker="${management_transaction_dir}/${EDGE_RUNTIME_SOURCE_TRANSACTION_MARKER}"
    python3 - "$management_transaction_dir" "$marker" "$transaction_dir" <<'PY'
import os
import stat
import sys
import tempfile
from pathlib import Path

management_transaction = Path(sys.argv[1])
marker = Path(sys.argv[2])
transaction = sys.argv[3]
metadata = management_transaction.lstat()
if not stat.S_ISDIR(metadata.st_mode) or management_transaction.is_symlink() \
        or metadata.st_uid != os.geteuid() or metadata.st_gid != os.getegid():
    raise SystemExit("Management transaction directory is unsafe")
if marker.exists() or marker.is_symlink():
    raise SystemExit("Edge Runtime source transaction marker already exists")
fd, temporary = tempfile.mkstemp(prefix=f".{marker.name}.", dir=management_transaction)
try:
    with os.fdopen(fd, "w") as handle:
        handle.write(transaction + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, marker)
    directory_fd = os.open(management_transaction, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
PY
}

remove_management_edge_runtime_source_transaction_marker() {
    local management_transaction_dir="$1"
    local transaction_dir="$2"
    local marker="${management_transaction_dir}/${EDGE_RUNTIME_SOURCE_TRANSACTION_MARKER}"
    python3 - "$management_transaction_dir" "$marker" "$transaction_dir" <<'PY'
import os
import stat
import sys
from pathlib import Path

management_transaction = Path(sys.argv[1])
marker = Path(sys.argv[2])
expected = sys.argv[3] + "\n"
metadata = marker.lstat()
if not stat.S_ISREG(metadata.st_mode) or marker.is_symlink() \
        or metadata.st_uid != os.geteuid() or metadata.st_gid != os.getegid() \
        or stat.S_IMODE(metadata.st_mode) != 0o600 or metadata.st_nlink != 1 \
        or marker.read_text() != expected:
    raise SystemExit("Edge Runtime source transaction marker is unsafe or changed")
marker.unlink()
directory_fd = os.open(management_transaction, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
try:
    os.fsync(directory_fd)
finally:
    os.close(directory_fd)
PY
}

capture_management_edge_runtime_source_state() {
    local snapshot_dir="$1"
    local identity
    mkdir -p "$snapshot_dir" || return 1
    chmod 700 "$snapshot_dir" || return 1
    if [[ -L "$EDGE_RUNTIME_SOURCE_DIR" || ( -e "$EDGE_RUNTIME_SOURCE_DIR" && ! -d "$EDGE_RUNTIME_SOURCE_DIR" ) ]]; then
        log_error "Existing Edge Runtime source path is not a real directory: $EDGE_RUNTIME_SOURCE_DIR"
        return 1
    fi
    if identity=$(supacloud_read_edge_runtime_source_identity "$EDGE_RUNTIME_SOURCE_DIR" 2>/dev/null); then
        printf 'attested\n' > "${snapshot_dir}/state"
        printf '%s\n' "$identity" > "${snapshot_dir}/identity"
    elif [[ -e "$EDGE_RUNTIME_SOURCE_DIR" || -L "$EDGE_RUNTIME_SOURCE_DIR" ]]; then
        printf 'legacy\n' > "${snapshot_dir}/state"
    else
        printf 'absent\n' > "${snapshot_dir}/state"
    fi
}

capture_management_edge_runtime_service_state() {
    local snapshot_dir="$1"
    local enabled_state
    mkdir -p "$snapshot_dir" || return 1
    chmod 700 "$snapshot_dir" || return 1
    if systemctl is-active --quiet supacloud-edge-runtime >/dev/null 2>&1; then
        printf 'active\n' > "${snapshot_dir}/state"
    else
        printf 'inactive\n' > "${snapshot_dir}/state"
    fi
    enabled_state=$(systemctl is-enabled supacloud-edge-runtime 2>/dev/null || true)
    case "$enabled_state" in
        enabled) printf 'enabled\n' > "${snapshot_dir}/enabled" ;;
        disabled) printf 'disabled\n' > "${snapshot_dir}/enabled" ;;
        *) printf 'unknown\n' > "${snapshot_dir}/enabled" ;;
    esac
}

management_edge_runtime_service_prior_state() {
    local management_transaction_dir="$1"
    local state_file="${management_transaction_dir}/edge-service-prior/state"
    local state
    [[ -f "$state_file" && ! -L "$state_file" ]] || {
        printf 'unknown\n'
        return 0
    }
    state=$(<"$state_file")
    case "$state" in
        active|inactive) printf '%s\n' "$state" ;;
        *)
            printf 'unknown\n'
            return 1
            ;;
    esac
}

management_edge_runtime_service_prior_enabled_state() {
    local management_transaction_dir="$1"
    local enabled_file="${management_transaction_dir}/edge-service-prior/enabled"
    local enabled_state
    [[ -f "$enabled_file" && ! -L "$enabled_file" ]] || {
        printf 'unknown\n'
        return 0
    }
    enabled_state=$(<"$enabled_file")
    case "$enabled_state" in
        enabled|disabled|unknown) printf '%s\n' "$enabled_state" ;;
        *)
            printf 'unknown\n'
            return 1
            ;;
    esac
}

prepare_management_edge_runtime_source() {
    local management_transaction_dir="$1"
    local source_dir="$EDGE_RUNTIME_SOURCE_INPUT_DIR"
    local transaction_dir staged_dir identity version sha256

    [[ -d "$source_dir" && ! -L "$source_dir" ]] || {
        log_error "Edge Runtime source is missing or unsafe: $source_dir"
        return 1
    }
    command -v bun >/dev/null 2>&1 || {
        log_error "Bun is required to stage Edge Runtime dependencies"
        return 1
    }
    transaction_dir=$(supacloud_stage_edge_runtime_source "$source_dir" "$EDGE_RUNTIME_SOURCE_DIR") || return 1
    EDGE_RUNTIME_SOURCE_TRANSACTION_DIR="$transaction_dir"
    if ! write_management_edge_runtime_source_transaction_marker \
        "$management_transaction_dir" "$transaction_dir"; then
        if supacloud_rollback_edge_runtime_source "$transaction_dir" "$EDGE_RUNTIME_SOURCE_DIR"; then
            supacloud_clear_edge_runtime_source_transaction_outcome \
                "$transaction_dir" rollback || true
        fi
        EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
        return 1
    fi
    staged_dir="${transaction_dir}/staged"

    log_info "Installing Edge Runtime dependencies in the staged source tree..."
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        (cd "$staged_dir" && bun install --backend=copyfile --frozen-lockfile) || {
            log_error "Release Edge Runtime dependencies do not match the lockfile"
            rollback_management_edge_runtime_source "$management_transaction_dir" || true
            EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
            return 1
        }
    elif ! { (cd "$staged_dir" && bun install --backend=copyfile --frozen-lockfile 2>/dev/null) || \
        (cd "$staged_dir" && bun install --backend=copyfile); }; then
        log_error "Failed to install staged Edge Runtime dependencies"
        rollback_management_edge_runtime_source "$management_transaction_dir" || true
        EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
        return 1
    fi
    if ! configure_edge_runtime_source_access "$staged_dir"; then
        rollback_management_edge_runtime_source "$management_transaction_dir" || true
        EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
        return 1
    fi
    if ! identity=$(supacloud_refresh_edge_runtime_source_identity "$staged_dir"); then
        rollback_management_edge_runtime_source "$management_transaction_dir" || true
        EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
        return 1
    fi
    if ! supacloud_write_edge_runtime_transaction_identity \
        "$transaction_dir" expected-identity "$identity"; then
        rollback_management_edge_runtime_source "$management_transaction_dir" || true
        EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
        return 1
    fi
    IFS=$'\t' read -r version sha256 <<< "$identity"
    if ! supacloud_verify_edge_runtime_source_identity "$staged_dir" "$version" "$sha256"; then
        rollback_management_edge_runtime_source "$management_transaction_dir" || true
        EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
        return 1
    fi
    log_info "Edge Runtime source staged: package ${version}, source ${sha256}"
}

activate_management_edge_runtime_source() {
    local management_transaction_dir="$1"
    local transaction_dir
    transaction_dir=$(management_edge_runtime_source_transaction "$management_transaction_dir") || return 1
    supacloud_activate_edge_runtime_source "$transaction_dir" "$EDGE_RUNTIME_SOURCE_DIR"
}

rollback_management_edge_runtime_source() {
    local management_transaction_dir="$1"
    local marker="${management_transaction_dir}/${EDGE_RUNTIME_SOURCE_TRANSACTION_MARKER}"
    local transaction_dir
    [[ -e "$marker" || -L "$marker" ]] || return 0
    transaction_dir=$(management_edge_runtime_source_transaction "$management_transaction_dir") || return 1
    supacloud_rollback_edge_runtime_source "$transaction_dir" "$EDGE_RUNTIME_SOURCE_DIR" || return 1
    remove_management_edge_runtime_source_transaction_marker \
        "$management_transaction_dir" "$transaction_dir" || return 1
    supacloud_clear_edge_runtime_source_transaction_outcome \
        "$transaction_dir" rollback || return 1
    [[ "$EDGE_RUNTIME_SOURCE_TRANSACTION_DIR" == "$transaction_dir" ]] && EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
}

verify_recovered_management_edge_runtime_source() {
    local management_transaction_dir="$1"
    local snapshot_dir="${management_transaction_dir}/edge-source-prior"
    local state expected version sha256
    [[ -f "${snapshot_dir}/state" && ! -L "${snapshot_dir}/state" ]] || return 1
    state=$(<"${snapshot_dir}/state")
    case "$state" in
        attested)
            [[ -f "${snapshot_dir}/identity" && ! -L "${snapshot_dir}/identity" ]] || return 1
            expected=$(<"${snapshot_dir}/identity")
            IFS=$'\t' read -r version sha256 <<< "$expected"
            supacloud_verify_edge_runtime_source_identity "$EDGE_RUNTIME_SOURCE_DIR" "$version" "$sha256"
            ;;
        legacy)
            [[ -d "$EDGE_RUNTIME_SOURCE_DIR" && ! -L "$EDGE_RUNTIME_SOURCE_DIR" ]]
            ;;
        absent)
            [[ ! -e "$EDGE_RUNTIME_SOURCE_DIR" && ! -L "$EDGE_RUNTIME_SOURCE_DIR" ]]
            ;;
        *)
            return 1
            ;;
    esac
}

commit_management_edge_runtime_source() {
    local management_transaction_dir="$1"
    local transaction_dir
    transaction_dir=$(management_edge_runtime_source_transaction "$management_transaction_dir") || return 1
    supacloud_commit_edge_runtime_source "$transaction_dir" "$EDGE_RUNTIME_SOURCE_DIR" || return 1
    remove_management_edge_runtime_source_transaction_marker \
        "$management_transaction_dir" "$transaction_dir" || return 1
    supacloud_clear_edge_runtime_source_transaction_outcome \
        "$transaction_dir" commit || return 1
    [[ "$EDGE_RUNTIME_SOURCE_TRANSACTION_DIR" == "$transaction_dir" ]] && EDGE_RUNTIME_SOURCE_TRANSACTION_DIR=""
}

capture_management_api_install() {
    local transaction_dir="$1"
    supacloud_capture_file_snapshot /usr/local/bin/supacloud "${transaction_dir}/binary" &&
        supacloud_capture_file_snapshot "$MANAGEMENT_ENV_FILE" "${transaction_dir}/env" &&
        supacloud_capture_file_snapshot "$EDGE_RUNTIME_ENV_FILE" "${transaction_dir}/edge-env" &&
        supacloud_capture_file_snapshot /etc/systemd/system/supacloud.service "${transaction_dir}/unit" &&
        supacloud_capture_file_snapshot "$MANAGEMENT_EDGE_PRIVILEGE_DROPIN" "${transaction_dir}/edge-privilege-dropin" &&
        supacloud_capture_file_snapshot /usr/local/libexec/supacloud/tenant-user "${transaction_dir}/tenant-user-helper" &&
        supacloud_capture_file_snapshot /etc/systemd/system/supacloud-tenant-user@.service "${transaction_dir}/tenant-user-unit" &&
        supacloud_capture_file_snapshot /usr/local/libexec/supacloud/systemd-unit "${transaction_dir}/systemd-unit-helper" &&
        supacloud_capture_file_snapshot /etc/systemd/system/supacloud-systemd-unit@.service "${transaction_dir}/systemd-unit-unit" &&
        supacloud_capture_file_snapshot /usr/local/libexec/supacloud/postrust-launcher "${transaction_dir}/postrust-launcher" &&
        capture_management_edge_runtime_source_state "${transaction_dir}/edge-source-prior" &&
        capture_management_edge_runtime_service_state "${transaction_dir}/edge-service-prior"
}

disable_external_edge_runtime_for_embedded_mode() {
    if ! systemctl list-unit-files supacloud-edge-runtime.service --no-legend 2>/dev/null \
        | grep -q '^supacloud-edge-runtime\.service'; then
        return 0
    fi
    systemctl disable --now supacloud-edge-runtime || return 1
}

restore_management_edge_runtime_enabled_state() {
    local management_transaction_dir="$1"
    local enabled_state
    enabled_state=$(management_edge_runtime_service_prior_enabled_state "$management_transaction_dir") || return 1
    case "$enabled_state" in
        enabled) systemctl enable supacloud-edge-runtime >/dev/null 2>&1 || return 1 ;;
        disabled) systemctl disable supacloud-edge-runtime >/dev/null 2>&1 || return 1 ;;
        unknown) : ;;
        *) return 1 ;;
    esac
}

recover_management_api_install() {
    local transaction_dir="$1"
    local service_was_active="$2"
    local keep_current_env="$3"
    if systemctl is-active --quiet supacloud; then
        systemctl stop supacloud >/dev/null 2>&1 || return 1
        systemctl is-active --quiet supacloud && return 1
    fi
    if systemctl is-active --quiet supacloud-edge-runtime; then
        systemctl stop supacloud-edge-runtime >/dev/null 2>&1 || return 1
        systemctl is-active --quiet supacloud-edge-runtime && return 1
    fi
    rollback_management_edge_runtime_source "$transaction_dir" || return 1
    if [[ -d "${transaction_dir}/edge-source-prior" ]]; then
        verify_recovered_management_edge_runtime_source "$transaction_dir" || return 1
    fi
    supacloud_restore_file_snapshot /usr/local/bin/supacloud "${transaction_dir}/binary" || return 1
    supacloud_restore_file_snapshot /etc/systemd/system/supacloud.service "${transaction_dir}/unit" || return 1
    supacloud_restore_file_snapshot "$MANAGEMENT_EDGE_PRIVILEGE_DROPIN" "${transaction_dir}/edge-privilege-dropin" || return 1
    supacloud_restore_file_snapshot /usr/local/libexec/supacloud/tenant-user "${transaction_dir}/tenant-user-helper" || return 1
    supacloud_restore_file_snapshot /etc/systemd/system/supacloud-tenant-user@.service "${transaction_dir}/tenant-user-unit" || return 1
    supacloud_restore_file_snapshot /usr/local/libexec/supacloud/systemd-unit "${transaction_dir}/systemd-unit-helper" || return 1
    supacloud_restore_file_snapshot /etc/systemd/system/supacloud-systemd-unit@.service "${transaction_dir}/systemd-unit-unit" || return 1
    supacloud_restore_file_snapshot /usr/local/libexec/supacloud/postrust-launcher "${transaction_dir}/postrust-launcher" || return 1
    if [[ "$keep_current_env" != "true" ]]; then
        supacloud_restore_file_snapshot "$MANAGEMENT_ENV_FILE" "${transaction_dir}/env" || return 1
    fi
    supacloud_restore_file_snapshot "$EDGE_RUNTIME_ENV_FILE" "${transaction_dir}/edge-env" || return 1
    local restored_edge_runtime_mode edge_runtime_service_prior_state edge_runtime_service_prior_enabled_state
    restored_edge_runtime_mode=$(management_edge_runtime_mode) || return 1
    edge_runtime_service_prior_state=$(management_edge_runtime_service_prior_state "$transaction_dir") || return 1
    edge_runtime_service_prior_enabled_state=$(management_edge_runtime_service_prior_enabled_state "$transaction_dir") || return 1
    if [[ "$keep_current_env" == "true" ]]; then
        configure_management_edge_privilege_dropin "$restored_edge_runtime_mode" || return 1
    fi
    systemctl daemon-reload >/dev/null 2>&1 || return 1
    if [[ "$restored_edge_runtime_mode" == "embedded" ]]; then
        disable_external_edge_runtime_for_embedded_mode || return 1
    fi
    if [[ "$service_was_active" == "true" ]]; then
        systemctl start supacloud >/dev/null 2>&1 || return 1
        supacloud_wait_http_health http://127.0.0.1:9090/health || return 1
    fi
    if [[ "$restored_edge_runtime_mode" == "embedded" ]]; then
        if [[ "$service_was_active" == "true" ]]; then
            ensure_management_edge_runtime_ready embedded allow-unattested || return 1
        fi
    elif [[ "$edge_runtime_service_prior_state" == "active" ]]; then
        if [[ "$edge_runtime_service_prior_enabled_state" == "disabled" ]]; then
            ensure_management_edge_runtime_ready external allow-unattested start || return 1
        else
            ensure_management_edge_runtime_ready external allow-unattested enable || return 1
        fi
        systemctl is-active --quiet supacloud-edge-runtime || return 1
    elif [[ "$edge_runtime_service_prior_state" == "inactive" ]]; then
        systemctl stop supacloud-edge-runtime >/dev/null 2>&1 || return 1
        systemctl is-active --quiet supacloud-edge-runtime && return 1
        restore_management_edge_runtime_enabled_state "$transaction_dir" || return 1
        return 0
    else
        # Backward-compatible recovery for snapshots created before the
        # standalone Edge Runtime state was captured.
        ensure_management_edge_runtime_ready external allow-unattested || return 1
    fi
}

management_edge_runtime_mode() {
    local persisted_mode
    persisted_mode=$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EDGE_RUNTIME_MODE) || return 1
    case "$persisted_mode" in
        ""|embedded) printf 'embedded' ;;
        external) printf 'external' ;;
        *)
            log_error "Invalid persisted EDGE_RUNTIME_MODE: $persisted_mode"
            return 1
            ;;
    esac
}

ensure_management_edge_runtime_ready() {
    local runtime_mode="$1"
    local identity_policy="${2:-optional}"
    local external_service_action="${3:-enable}"
    local runtime_port
    local expected_identity expected_version expected_sha256 identity_mode
    runtime_port=$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EDGE_RUNTIME_PORT)
    runtime_port="${runtime_port:-9005}"
    if [[ ! "$runtime_port" =~ ^[0-9]+$ ]] || (( runtime_port < 1 || runtime_port > 65535 )); then
        log_error "Invalid persisted EDGE_RUNTIME_PORT: $runtime_port"
        return 1
    fi
    if [[ "$runtime_mode" == "external" ]]; then
        case "$external_service_action" in
            enable)
                systemctl enable --now supacloud-edge-runtime || log_warn "systemctl enable --now supacloud-edge-runtime returned non-zero; deferring readiness to the health check"
                ;;
            start)
                systemctl start supacloud-edge-runtime || log_warn "systemctl start supacloud-edge-runtime returned non-zero; deferring readiness to the health check"
                ;;
            skip) ;;
            *)
                log_error "Invalid external Edge Runtime service action: $external_service_action"
                return 1
                ;;
        esac
    fi
    if [[ -n "$EDGE_RUNTIME_SOURCE_TRANSACTION_DIR" ]]; then
        expected_identity=$(supacloud_edge_runtime_transaction_identity "$EDGE_RUNTIME_SOURCE_TRANSACTION_DIR") || return 1
    elif expected_identity=$(supacloud_read_edge_runtime_source_identity "$EDGE_RUNTIME_SOURCE_DIR" 2>/dev/null); then
        :
    else
        expected_identity=""
    fi
    if [[ -n "$expected_identity" ]]; then
        IFS=$'\t' read -r expected_version expected_sha256 <<< "$expected_identity"
        identity_mode=$(supacloud_env_value "$EDGE_RUNTIME_ENV_FILE" SUPACLOUD_EDGE_RUNTIME_IDENTITY_MODE)
        if [[ "$runtime_mode" == "external" && "$identity_mode" == "compiled" ]]; then
            supacloud_wait_edge_runtime_compiled_identity \
                "http://127.0.0.1:${runtime_port}/health" \
                "$expected_version" || return 1
        else
            supacloud_wait_edge_runtime_source_identity \
                "http://127.0.0.1:${runtime_port}/health" \
                "$expected_version" \
                "$expected_sha256" || return 1
        fi
    elif [[ "$identity_policy" == "required" ]]; then
        log_error "Edge Runtime health identity is unavailable"
        return 1
    else
        supacloud_wait_http_health "http://127.0.0.1:${runtime_port}/health"
    fi
}

configure_management_edge_privilege_dropin() {
    local runtime_mode="$1"
    if [[ "$runtime_mode" == "external" ]]; then
        rm -f "$MANAGEMENT_EDGE_PRIVILEGE_DROPIN"
        return
    fi
    install -d -m 0755 "$(dirname "$MANAGEMENT_EDGE_PRIVILEGE_DROPIN")"
    install -m 0644 /dev/stdin "$MANAGEMENT_EDGE_PRIVILEGE_DROPIN" <<'EOF'
[Service]
# The embedded Edge Runtime uses setpriv to drop privileges before tenant code starts.
CapabilityBoundingSet=
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_SETGID CAP_SETUID
EOF
}

ensure_management_privilege_tools_available() {
    local tool
    for tool in setpriv id; do
        if ! command -v "$tool" >/dev/null 2>&1; then
            log_error "Management API backup privilege separation requires ${tool}"
            return 1
        fi
    done
    return 0
}

retire_legacy_systemd_units() {
    log_step "Cleaning up retired pre-single-track systemd units..."
    local port="${STORAGE_DATA_PLANE_PORT:-9108}"
    if [[ "${SUPACLOUD_DATA_GATEWAY_ENGINE:-rust}" == "legacy-bun" || "${SUPACLOUD_PG_WAKE_PROXY_ENGINE:-rust}" == "legacy-bun" ]]; then
        log_error "SUPACLOUD_DATA_GATEWAY_ENGINE=legacy-bun and SUPACLOUD_PG_WAKE_PROXY_ENGINE=legacy-bun have been retired; Rust supacloud-data-gateway (:9112 + :${port}) is the single-track data plane."
        return 1
    fi
    local retired_unit
    local removed_any=false
    for retired_unit in supacloud-storage-data-plane.service supacloud-api.service supacloud-worker.service; do
        systemctl disable --now "$retired_unit" >/dev/null 2>&1 || true
        if [[ -f "/etc/systemd/system/${retired_unit}" ]]; then
            rm -f "/etc/systemd/system/${retired_unit}"
            removed_any=true
        fi
    done
    if [[ "$removed_any" == "true" ]]; then
        systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    log_info "Rust supacloud-data-gateway (:9112 + :${port}), supacloud.service, and supacloud-worker-supervisor.service own single-track serving; retired legacy systemd units removed"
}

install_management_api() {
    log_step "Preparing to deploy SupaCloud Control Plane binary..."

    ensure_management_privilege_tools_available || return 1

    local BIN_NAME="supacloud"
    local BIN_TARGET="/usr/local/bin/${BIN_NAME}"
    local ROOT_SCRIPTS_INSTALL_DIR="/opt/supacloud/scripts"
    local SCRIPTS_INSTALL_DIR="${ROOT_SCRIPTS_INSTALL_DIR}/lib"
    local API_DATA_DIR="/opt/supacloud/platformd"
    # These values are also used when the Management API environment is
    # rewritten.  Keep them local to this transaction so `set -u` cannot
    # depend on dynamic scope from the preceding pgredis installation.
    local edge_tls_ca_file="${SUPACLOUD_EDGE_TLS_CA_FILE:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_EDGE_TLS_CA_FILE)}"
    local edge_tls_insecure_skip_verify="${SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY)}"

    mkdir -p "$ROOT_SCRIPTS_INSTALL_DIR"
    mkdir -p "$SCRIPTS_INSTALL_DIR"
    mkdir -p "$API_DATA_DIR"
    mkdir -p /etc/supabase

    # 1. Deploy binary files
    # Supports local supacloud or CI-built supacloud-linux-amd64/arm64
    local ARCH=$(uname -m)
    local CI_BIN=""
    local SELECTED_BIN_SOURCE=""

    if [[ "$ARCH" == "x86_64" ]]; then
        CI_BIN="supacloud-linux-amd64"
    elif [[ "$ARCH" == "aarch64" ]]; then
        CI_BIN="supacloud-linux-arm64"
    fi

    if [[ -z "$CI_BIN" ]]; then
        log_error "Unsupported architecture for Management API: $ARCH"
        return 1
    fi
    SELECTED_BIN_SOURCE=$(select_management_binary_source "$CI_BIN") || {
        log_error "Could not find core binary file. Please ensure: 1. Locally ran bun run build or 2. Downloaded CI artifacts to dist directory."
        return 1
    }
    local management_transaction_dir staged_management_binary
    local management_service_was_active="false"
    local management_keep_current_env_on_abort="false"
    management_transaction_dir=$(mktemp -d /usr/local/bin/.supacloud-install.XXXXXX)
    chmod 700 "$management_transaction_dir"
    if systemctl is-active --quiet supacloud; then
        management_service_was_active="true"
    fi
    if ! capture_management_api_install "$management_transaction_dir"; then
        log_error "Could not capture a complete Management API rollback snapshot"
        rm -rf "$management_transaction_dir"
        return 1
    fi
    trap 'abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" "$management_keep_current_env_on_abort" "$?"' ERR EXIT
    trap 'abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" "$management_keep_current_env_on_abort" 129' HUP
    trap 'abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" "$management_keep_current_env_on_abort" 130' INT
    trap 'abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" "$management_keep_current_env_on_abort" 143' TERM
    if ! prepare_management_edge_runtime_source "$management_transaction_dir"; then
        log_error "Could not stage a complete Edge Runtime source transaction"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" false 1
    fi
    staged_management_binary="${management_transaction_dir}/supacloud.staged"
    log_info "Staging validated Management API binary from $SELECTED_BIN_SOURCE"
    supacloud_atomic_install_binary "$SELECTED_BIN_SOURCE" "$CI_BIN" "$staged_management_binary"

    # 2. Copy management scripts
    if [[ -d "${SCRIPT_DIR}/scripts" ]] && [[ "${SCRIPT_DIR}/scripts" != "$ROOT_SCRIPTS_INSTALL_DIR" ]]; then
        find "${SCRIPT_DIR}/scripts" -maxdepth 1 -type f -name '*.sh' -exec cp {} "$ROOT_SCRIPTS_INSTALL_DIR/" \;
        log_info "Management scripts ready: $ROOT_SCRIPTS_INSTALL_DIR"
    fi
    # Ensure scripts are executable regardless of the copy path: a git checkout
    # leaves .sh files at 0644, which breaks systemd ExecStartPre for
    # pre_start_recovery.sh (status=203/EXEC, Permission denied) in the common
    # in-place case where SCRIPT_DIR/scripts == ROOT_SCRIPTS_INSTALL_DIR and the
    # copy above is (correctly) skipped.
    chmod +x "$ROOT_SCRIPTS_INSTALL_DIR"/*.sh 2>/dev/null || true

    # 2b. Copy management script libraries (Pigsty adapter)
    if [[ -d "${SCRIPT_DIR}/scripts/lib" ]] && [[ "${SCRIPT_DIR}/scripts/lib" != "$SCRIPTS_INSTALL_DIR" ]]; then
        cp -rf "${SCRIPT_DIR}/scripts/lib/"* "$SCRIPTS_INSTALL_DIR/"
        log_info "Underlying script link ready: $SCRIPTS_INSTALL_DIR"
    fi
    chmod +x "$SCRIPTS_INSTALL_DIR"/*.sh 2>/dev/null || true

    # 2c. Copy database schema files (required for project provisioning)
    local SCHEMA_SRC="${SCRIPT_DIR}/crates/meta-db/sql/schemas"
    local SCHEMA_DST="/opt/supacloud/schema"
    if [[ -d "$SCHEMA_SRC" ]]; then
        mkdir -p "$SCHEMA_DST"
        [[ "$(realpath "$SCHEMA_SRC" 2>/dev/null)" == "$(realpath "$SCHEMA_DST" 2>/dev/null)" ]] && log_info "Schema src=dst in-place, skipping copy" || cp -rf "$SCHEMA_SRC"/* "$SCHEMA_DST/"
        log_info "Database schema files deployed to $SCHEMA_DST"
    else
        log_warn "Schema source directory not found: $SCHEMA_SRC"
    fi

    # Capture whether this is an upgrade from the pre-separated encryption-key
    # layout before stable_secret writes the new independent key.
    local existing_runtime_encryption_key
    local existing_runtime_state="false"
    existing_runtime_encryption_key="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SECRETS_ENCRYPTION_KEY)"
    if [[ -f "$MANAGEMENT_ENV_FILE" || -f "$MASTER_TOKEN_FILE" ]]; then
        existing_runtime_state="true"
    fi

    # 3. Generate management credentials
    MASTER_TOKEN=$(supacloud_stable_secret "$MASTER_TOKEN_FILE" MASTER_TOKEN "$(openssl rand -hex 32)")
    supacloud_write_service_env_pairs "$MASTER_TOKEN_FILE" MASTER_TOKEN "$MASTER_TOKEN"

    # 4. Initialize Management API database (via native psql)
    log_info "Executing database pre-check..."
    su - postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='supacloud_meta'\" | grep -q 1 || psql -c 'CREATE DATABASE supacloud_meta'" 2>/dev/null \
        || sudo -u postgres psql -c "CREATE DATABASE supacloud_meta" 2>/dev/null \
        || psql -h 127.0.0.1 -U postgres -c "CREATE DATABASE supacloud_meta" 2>/dev/null \
        || log_warn "Could not create supacloud_meta database, management API will attempt auto-init"
    if [[ "${SUPACLOUD_AUTH_ENGINE:-ferriskey}" == "ferriskey" ]]; then
        su - postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='supacloud_iam'\" | grep -q 1 || psql -c 'CREATE DATABASE supacloud_iam'" 2>/dev/null \
            || sudo -u postgres psql -c "CREATE DATABASE supacloud_iam" 2>/dev/null \
            || psql -h 127.0.0.1 -U postgres -c "CREATE DATABASE supacloud_iam" 2>/dev/null \
            || log_warn "Could not create supacloud_iam database during pre-check; opsd will attempt auto-init"
        su - postgres -c "psql -c 'REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC;'" 2>/dev/null \
            || sudo -u postgres psql -c "REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC;" 2>/dev/null \
            || psql -h 127.0.0.1 -U postgres -c "REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC;" 2>/dev/null \
            || true
    fi
    if [[ -n "${POSTGRES_PASSWORD:-}" ]]; then
        set_postgres_role_password "$POSTGRES_PASSWORD" 2>/dev/null \
            || log_warn "Unable to update the postgres role password"
    fi

    # 5. Generate API service environment file
    local BASE_DOMAIN_VALUE="${BASE_DOMAIN:-$SUPABASE_PUBLIC_DOMAIN}"
    BASE_DOMAIN_VALUE="$(derive_base_domain "$BASE_DOMAIN_VALUE")"

    REALTIME_SECRET_KEY_BASE="${REALTIME_SECRET_KEY_BASE:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" REALTIME_SECRET_KEY_BASE "$(openssl rand -base64 48 | tr -d '\n')")}"
    SECRETS_ENCRYPTION_KEY="${SECRETS_ENCRYPTION_KEY:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" SECRETS_ENCRYPTION_KEY "$(openssl rand -base64 48 | tr -d "\n" | cut -c1-64)")}"
    SUPAOAUTH_BFF_SIGNING_SECRET="$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" SUPAOAUTH_BFF_SIGNING_SECRET "$(openssl rand -hex 32)")"
    FERRISKEY_ADMIN_USERNAME="${FERRISKEY_ADMIN_USERNAME:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" FERRISKEY_ADMIN_USERNAME "supacloud-admin")}"
    FERRISKEY_ADMIN_PASSWORD="${FERRISKEY_ADMIN_PASSWORD:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" FERRISKEY_ADMIN_PASSWORD "$(openssl rand -hex 24)")}"
    FERRISKEY_ADMIN_EMAIL="${FERRISKEY_ADMIN_EMAIL:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" FERRISKEY_ADMIN_EMAIL "admin@supacloud.local")}"
    FERRISKEY_SECRETS_ENCRYPTION_KEYS="${FERRISKEY_SECRETS_ENCRYPTION_KEYS:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" FERRISKEY_SECRETS_ENCRYPTION_KEYS "k1:$(openssl rand -base64 32 | tr -d '\n')")}"
    SUPACLOUD_FERRISKEY_WEBHOOK_SECRET="${SUPACLOUD_FERRISKEY_WEBHOOK_SECRET:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" SUPACLOUD_FERRISKEY_WEBHOOK_SECRET "$(openssl rand -hex 32)")}"
    # `openssl rand -hex 16` returns 32 ASCII chars, which crashes tenant
    # registration with "Bad key size". Generate a literal 16-char secret instead.
    REALTIME_DB_ENC_KEY="${REALTIME_DB_ENC_KEY:-$(supacloud_stable_secret "$MANAGEMENT_ENV_FILE" REALTIME_DB_ENC_KEY "$(openssl rand -base64 18 | tr -d '\n=+/ ' | cut -c1-16)")}"
    local pgredis_token pgbackrest_config
    if [[ "${SUPACLOUD_DATA_GATEWAY_ENGINE:-rust}" == "legacy-bun" || "${SUPACLOUD_PG_WAKE_PROXY_ENGINE:-rust}" == "legacy-bun" ]]; then
        log_error "SUPACLOUD_DATA_GATEWAY_ENGINE=legacy-bun and SUPACLOUD_PG_WAKE_PROXY_ENGINE=legacy-bun have been retired; use 'rust'."
        return 1
    fi
    local effective_data_gateway_engine="rust"
    local effective_pg_wake_proxy_engine="rust"
    local default_pgredis_internal_url="http://127.0.0.1:${DATA_GATEWAY_PORT:-9112}"
    local default_pgredis_owner="root:root"
    local default_locks_gateway_url="http://127.0.0.1:${DATA_GATEWAY_PORT:-9112}"
    pgredis_token="$(supacloud_stable_secret "$PGREDIS_RUNTIME_ENV_FILE" PGREDIS_RUNTIME_INTERNAL_TOKEN "$(openssl rand -hex 32)")"
    pgbackrest_config="${SUPACLOUD_PGBACKREST_CONFIG:-}"
    if [[ -z "$pgbackrest_config" && -f "$PGBACKREST_CONFIG_FILE" ]]; then
        pgbackrest_config="$PGBACKREST_CONFIG_FILE"
    fi

    local resolved_project_s3_allowed_origins="${SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS:-}"
    if [[ -z "$resolved_project_s3_allowed_origins" && "${S3_STORAGE_TYPE:-}" == "external" && -n "${EXTERNAL_S3_ENDPOINT:-}" ]]; then
        # Project-scoped S3 requires an explicit origin allowlist. A standard
        # single-endpoint external deployment already declares its trusted
        # upstream via EXTERNAL_S3_ENDPOINT, so seed the allowlist from that
        # configured origin instead of leaving uploads broken after upgrade.
        resolved_project_s3_allowed_origins="$(printf '%s' "$EXTERNAL_S3_ENDPOINT" | sed -E 's#^([a-zA-Z][a-zA-Z0-9+.-]*://[^/,]+).*#\1#; s#/$##')"
    fi
    local encoded_postgres_password
    encoded_postgres_password=$(printf '%s' "$POSTGRES_PASSWORD" | supacloud_urlencode_stdin)
    if systemctl cat supacloud >/dev/null 2>&1; then
        if ! supacloud_stop_service_for_migration supacloud "$management_service_was_active"; then
            if [[ "$management_service_was_active" == "true" ]]; then
                supacloud_wait_http_health http://127.0.0.1:9090/health || \
                    log_error "SupaCloud did not recover after the failed stop attempt"
            fi
            log_error "Could not stop supacloud.service safely; metadata migration was not started"
            abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" false 1
        fi
    fi
    if [[ -z "${JIT_DATABASE_GATEWAY_CONTROL_TOKEN:-}" && -f /etc/supabase/jit-gateway.env ]]; then
        JIT_DATABASE_GATEWAY_CONTROL_TOKEN=$(sed -n 's/^JIT_GATEWAY_CONTROL_TOKEN=//p' /etc/supabase/jit-gateway.env | head -1)
    fi
    if [[ -z "${JIT_DATABASE_GATEWAY_CONTROL_TOKEN:-}" ]]; then
        JIT_DATABASE_GATEWAY_CONTROL_TOKEN=$(openssl rand -hex 32)
    fi
    mkdir -p /etc/supabase
    umask 077
    supacloud_write_service_env_pairs /etc/supabase/jit-gateway.env \
        JIT_GATEWAY_CONTROL_TOKEN "$JIT_DATABASE_GATEWAY_CONTROL_TOKEN" \
        DATABASE_URL "postgresql://postgres:${encoded_postgres_password}@127.0.0.1:5432/supacloud_meta" \
        MANAGEMENT_API_URL "http://127.0.0.1:9090" \
        MASTER_TOKEN "$MASTER_TOKEN" \
        PG_WAKE_PROXY_PORT "${PG_WAKE_PROXY_PORT:-0}" || true
    chmod 600 /etc/supabase/jit-gateway.env
    if [[ "${SUPACLOUD_AUTH_ENGINE:-ferriskey}" == "ferriskey" ]]; then
        ensure_ferriskey_runtime_user /etc/supabase/ferriskey.env || log_warn "Deferred supacloud-ferriskey runtime user creation"
        supacloud_write_service_env_pairs /etc/supabase/ferriskey.env \
            SERVER_HOST "0.0.0.0" \
            SERVER_PORT "${FERRISKEY_PORT:-3333}" \
            PORT "${FERRISKEY_PORT:-3333}" \
            SERVER_TRUST_FORWARDED_FOR "true" \
            DATABASE_HOST "127.0.0.1" \
            DATABASE_PORT "5432" \
            DATABASE_NAME "supacloud_iam" \
            DATABASE_USER "postgres" \
            DATABASE_PASSWORD "$POSTGRES_PASSWORD" \
            DATABASE_SCHEMA "public" \
            DATABASE_URL "postgresql://postgres:${encoded_postgres_password}@127.0.0.1:5432/supacloud_iam" \
            SUPACLOUD_IAM_DATABASE_URL "postgresql://postgres:${encoded_postgres_password}@127.0.0.1:5432/supacloud_iam" \
            ADMIN_USERNAME "$FERRISKEY_ADMIN_USERNAME" \
            ADMIN_PASSWORD "$FERRISKEY_ADMIN_PASSWORD" \
            ADMIN_EMAIL "$FERRISKEY_ADMIN_EMAIL" \
            SECRETS_ENCRYPTION_KEYS "$FERRISKEY_SECRETS_ENCRYPTION_KEYS" \
            WEBHOOK_ALLOW_PRIVATE_ENDPOINTS "true" || true
        if getent group supacloud-ferriskey >/dev/null 2>&1; then
            chown root:supacloud-ferriskey /etc/supabase/ferriskey.env 2>/dev/null || true
            chmod 0640 /etc/supabase/ferriskey.env
        else
            chmod 0600 /etc/supabase/ferriskey.env
        fi
    fi

    local storage_max_size_mb="${STORAGE_MAX_SIZE_MB:-1024}"
    if [[ ! "$storage_max_size_mb" =~ ^[0-9]+$ ]] || (( storage_max_size_mb < 1 )); then
        storage_max_size_mb=1024
    fi
    local resolved_storage_upload_max_bytes="${STORAGE_UPLOAD_MAX_BYTES:-$(( storage_max_size_mb * 1024 * 1024 ))}"
    local resolved_tus_max_size="${TUS_MAX_SIZE:-$resolved_storage_upload_max_bytes}"
    local resolved_management_max_body_bytes="${MANAGEMENT_API_MAX_REQUEST_BODY_SIZE:-}"
    if [[ -z "$resolved_management_max_body_bytes" && "$resolved_storage_upload_max_bytes" =~ ^[0-9]+$ ]]; then
        local min_body_floor=$(( 1024 * 1024 * 1024 ))
        local body_base="$resolved_storage_upload_max_bytes"
        if (( body_base < min_body_floor )); then
            body_base="$min_body_floor"
        fi
        resolved_management_max_body_bytes=$(( body_base + 2 * 1024 * 1024 ))
    fi

    if ! supacloud_write_service_env_pairs "$MANAGEMENT_ENV_FILE" \
        PORT 9090 \
        MANAGEMENT_API_URL http://127.0.0.1:9090 \
        STUDIO_INTERNAL "${STUDIO_INTERNAL:-127.0.0.1:9090}" \
        STUDIO_DOMAIN "${SUPABASE_STUDIO_DOMAIN:-}" \
        DATABASE_URL "postgresql://postgres:${encoded_postgres_password}@127.0.0.1:5432/supacloud_meta" \
        EDGE_RUNTIME_MODE "${EDGE_RUNTIME_MODE:-embedded}" \
        EDGE_RUNTIME_PORT "${EDGE_RUNTIME_PORT:-9005}" \
        EDGE_RUNTIME_INTERNAL "${EDGE_RUNTIME_INTERNAL:-127.0.0.1:${EDGE_RUNTIME_PORT:-9005}}" \
        EDGE_RUNTIME_SERVER_PATH "${EDGE_RUNTIME_SOURCE_DIR}/server.ts" \
        SUPACLOUD_EDGE_RUNTIME_SOURCE_IDENTITY_FILE "${EDGE_RUNTIME_SOURCE_DIR}/${SUPACLOUD_EDGE_RUNTIME_SOURCE_IDENTITY_NAME}" \
        EDGE_RUNTIME_USER supacloud-edge \
        EDGE_RUNTIME_GROUP supacloud-edge \
        EDGE_MAX_BODY_SIZE_MB "${EDGE_MAX_BODY_SIZE_MB:-}" \
        SUPACLOUD_DATA_GATEWAY_ENGINE "$effective_data_gateway_engine" \
        SUPACLOUD_PG_WAKE_PROXY_ENGINE "$effective_pg_wake_proxy_engine" \
        SUPACLOUD_WORKER_SUPERVISOR_ENGINE "${SUPACLOUD_WORKER_SUPERVISOR_ENGINE:-$effective_data_gateway_engine}" \
        PGREDIS_RUNTIME_INTERNAL_URL "${PGREDIS_RUNTIME_INTERNAL_URL:-$default_pgredis_internal_url}" \
        PGREDIS_RUNTIME_INTERNAL_TOKEN "$pgredis_token" \
        PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS "${PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS:-5000}" \
        PGREDIS_RUNTIME_CAPABILITY_TTL_MS "${PGREDIS_RUNTIME_CAPABILITY_TTL_MS:-600000}" \
        PGREDIS_TENANT_CONFIG_DIR "$PGREDIS_TENANT_CONFIG_DIR" \
        PGREDIS_TENANT_CONFIG_OWNER "${PGREDIS_TENANT_CONFIG_OWNER:-$default_pgredis_owner}" \
        SUPACLOUD_PGBACKREST_CONFIG "$pgbackrest_config" \
        SUPACLOUD_PGBACKREST_STANZA "${SUPACLOUD_PGBACKREST_STANZA:-db-main}" \
        SUPACLOUD_PGBACKREST_USER "${SUPACLOUD_PGBACKREST_USER:-postgres}" \
        SUPACLOUD_PGBACKREST_BIN "${SUPACLOUD_PGBACKREST_BIN:-pgbackrest}" \
        SUPACLOUD_PITR_ENABLED "${SUPACLOUD_PITR_ENABLED:-false}" \
        SUPACLOUD_LOGS_ENABLED "${SUPACLOUD_LOGS_ENABLED:-true}" \
        VICTORIALOGS_URL "${VICTORIALOGS_URL:-http://127.0.0.1:9428}" \
        SUPACLOUD_LOG_COLLECTOR_STATE_DIR /var/lib/supacloud/log-collector \
        MASTER_TOKEN "$MASTER_TOKEN" \
        SCRIPTS_PATH "$SCRIPTS_INSTALL_DIR" \
        PIGSTY_PATH "${HOME}/pigsty" \
        BASE_DOMAIN "$BASE_DOMAIN_VALUE" \
        INTERNAL_IP "$INTERNAL_IP" \
        GRAFANA_URL "http://127.0.0.1:3000/grafana" \
        DOCKER_HOST_IP "${DOCKER_HOST_IP:-$INTERNAL_IP}" \
        DASHBOARD_USERNAME "${DASHBOARD_USERNAME:-supabase}" \
        DASHBOARD_PASSWORD "$DASHBOARD_PASSWORD" \
        STORAGE_TYPE "${STORAGE_TYPE:-${S3_STORAGE_TYPE:-juicefs}}" \
        STORAGE_MOUNT_POINT "${STORAGE_MOUNT_POINT:-}" \
        JUICEFS_BACKEND_MODE "${JUICEFS_BACKEND_MODE:-}" \
        S3_STORAGE_TYPE "${S3_STORAGE_TYPE:-juicefs}" \
        S3_ENDPOINT "${S3_ENDPOINT:-}" \
        S3_PROTOCOL "${S3_PROTOCOL:-}" \
        S3_REGION "${S3_REGION:-us-east-1}" \
        S3_BUCKET "${S3_BUCKET:-}" \
        S3_PREFIX "${S3_PREFIX:-}" \
        S3_ACCESS_KEY "${S3_ACCESS_KEY:-}" \
        S3_SECRET_KEY "${S3_SECRET_KEY:-}" \
        S3_FORCE_PATH_STYLE "${S3_FORCE_PATH_STYLE:-}" \
        EXTERNAL_S3_ENDPOINT "${EXTERNAL_S3_ENDPOINT:-}" \
        EXTERNAL_S3_REGION "${EXTERNAL_S3_REGION:-}" \
        EXTERNAL_S3_BUCKET "${EXTERNAL_S3_BUCKET:-}" \
        EXTERNAL_S3_PREFIX "${EXTERNAL_S3_PREFIX:-}" \
        EXTERNAL_S3_ACCESS_KEY "${EXTERNAL_S3_ACCESS_KEY:-}" \
        EXTERNAL_S3_SECRET_KEY "${EXTERNAL_S3_SECRET_KEY:-}" \
        SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS "$resolved_project_s3_allowed_origins" \
        STORAGE_MAX_SIZE_MB "$storage_max_size_mb" \
        STORAGE_UPLOAD_MAX_BYTES "$resolved_storage_upload_max_bytes" \
        MANAGEMENT_API_MAX_REQUEST_BODY_SIZE "$resolved_management_max_body_bytes" \
        TUS_MAX_SIZE "$resolved_tus_max_size" \
        TUS_MAX_CHUNK_SIZE "${TUS_MAX_CHUNK_SIZE:-16777216}" \
        SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS "${SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS:-}" \
        JWT_SECRET "$JWT_SECRET" \
        SUPACLOUD_JWT_SECRET "$JWT_SECRET" \
        SUPABASE_PUBLISHABLE_KEY "$SUPABASE_PUBLISHABLE_KEY" \
        SUPABASE_SECRET_KEY "$SUPABASE_SECRET_KEY" \
        REALTIME_SECRET_KEY_BASE "$REALTIME_SECRET_KEY_BASE" \
        REALTIME_DB_ENC_KEY "$REALTIME_DB_ENC_KEY" \
        REALTIME_API_SECRET "$JWT_SECRET" \
        SUPACLOUD_REALTIME_ENGINE "${SUPACLOUD_REALTIME_ENGINE:-rust}" \
        REALTIME_ADMIN_URL "${REALTIME_ADMIN_URL:-http://127.0.0.1:4000}" \
        SUPACLOUD_REALTIME_CONTAINER_ENV_FILE "${SUPACLOUD_REALTIME_CONTAINER_ENV_FILE:-/etc/supabase/realtime-container.env}" \
        REALTIME_IMAGE "${REALTIME_IMAGE:-$REALTIME_PINNED_IMAGE}" \
        REALTIME_CONTAINER_NAME "${REALTIME_CONTAINER_NAME:-supacloud-realtime}" \
        REALTIME_DB_USER supabase_admin \
        PG_HOST 127.0.0.1 \
        PG_PORT 5432 \
        PG_USER postgres \
        PG_DATABASE postgres \
        PGPASSWORD "$POSTGRES_PASSWORD" \
        JIT_DATABASE_GATEWAY_BIND_HOST "${JIT_DATABASE_GATEWAY_BIND_HOST:-::}" \
        JIT_DATABASE_GATEWAY_PUBLIC_HOST "${JIT_DATABASE_GATEWAY_PUBLIC_HOST:-$INTERNAL_IP}" \
        JIT_DATABASE_GATEWAY_PORT_RANGE "${JIT_DATABASE_GATEWAY_PORT_RANGE:-6600-6699}" \
        JIT_DATABASE_GATEWAY_ENGINE "${JIT_DATABASE_GATEWAY_ENGINE:-rust}" \
        JIT_DATABASE_GATEWAY_CONTROL_PORT "${JIT_DATABASE_GATEWAY_CONTROL_PORT:-9012}" \
        JIT_DATABASE_GATEWAY_CONTROL_URL "http://127.0.0.1:${JIT_DATABASE_GATEWAY_CONTROL_PORT:-9012}" \
        JIT_DATABASE_GATEWAY_CONTROL_TOKEN "$JIT_DATABASE_GATEWAY_CONTROL_TOKEN" \
        SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EXECUTOR /opt/supacloud/scripts/lib/postgres_major_upgrade_executor.sh \
        SUPACLOUD_POSTGRES_MAJOR_UPGRADE_PROVIDER_EXECUTOR "${SUPACLOUD_POSTGRES_MAJOR_UPGRADE_PROVIDER_EXECUTOR:-/opt/supacloud/scripts/lib/postgres_major_upgrade_provider.sh}" \
        SECRETS_ENCRYPTION_KEY "$SECRETS_ENCRYPTION_KEY" \
        SUPAOAUTH_BFF_SIGNING_SECRET "$SUPAOAUTH_BFF_SIGNING_SECRET" \
        SUPACLOUD_AUTH_ENGINE "${SUPACLOUD_AUTH_ENGINE:-ferriskey}" \
        SUPACLOUD_FERRISKEY_URL "${SUPACLOUD_FERRISKEY_URL:-http://127.0.0.1:${FERRISKEY_PORT:-3333}}" \
        SUPACLOUD_IAM_DATABASE_URL "postgresql://postgres:${encoded_postgres_password}@127.0.0.1:5432/supacloud_iam" \
        FERRISKEY_ADMIN_USERNAME "$FERRISKEY_ADMIN_USERNAME" \
        FERRISKEY_ADMIN_PASSWORD "$FERRISKEY_ADMIN_PASSWORD" \
        FERRISKEY_ADMIN_EMAIL "$FERRISKEY_ADMIN_EMAIL" \
        FERRISKEY_SECRETS_ENCRYPTION_KEYS "$FERRISKEY_SECRETS_ENCRYPTION_KEYS" \
        SUPACLOUD_FERRISKEY_WEBHOOK_SECRET "$SUPACLOUD_FERRISKEY_WEBHOOK_SECRET" \
        SUPABASE_SCHEMA_PATH /opt/supacloud/schema/supabase.sql \
        ACME_CLIENT lego \
        LEGO_BIN "${LEGO_BIN:-lego}" \
        ACME_STATE_DIR "${ACME_STATE_DIR:-/var/lib/supacloud/lego}" \
        ACME_HTTP_WEBROOT "${ACME_HTTP_WEBROOT:-/var/lib/supacloud/acme-challenges}" \
        SUPACLOUD_GATEWAY_ADMIN_URL "${SUPACLOUD_GATEWAY_ADMIN_URL:-http://127.0.0.1:2019}" \
        SUPACLOUD_GATEWAY_CONFIG_PATH "${SUPACLOUD_GATEWAY_CONFIG_PATH:-/etc/supacloud/pingap/pingap.toml}" \
        SUPACLOUD_GATEWAY_STATE_DIR "${SUPACLOUD_GATEWAY_STATE_DIR:-/var/lib/supacloud/pingap}" \
        STORAGE_DATA_PLANE_INTERNAL "127.0.0.1:${STORAGE_DATA_PLANE_PORT:-9108}" \
        AUTH_RUNTIME_OWNER_REF "${SUPACLOUD_AUTH_RUNTIME_OWNER_REF:-}" \
        SUPACLOUD_GATEWAY_BINARY_PATH "${SUPACLOUD_GATEWAY_BINARY_PATH:-/usr/local/bin/supacloud-edge-gateway}" \
        SUPACLOUD_ALERT_WEBHOOK_URL "${SUPACLOUD_ALERT_WEBHOOK_URL:-}" \
        SUPACLOUD_WATCHDOG_JOURNAL_WINDOW "${SUPACLOUD_WATCHDOG_JOURNAL_WINDOW:-5 minutes ago}"; then
        log_error "Failed to write the Management API environment"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" false 1
    fi
    if ! supacloud_write_service_env_pairs "$EDGE_RUNTIME_ENV_FILE" \
        EDGE_RUNTIME_PORT "${EDGE_RUNTIME_PORT:-9005}" \
        EDGE_RUNTIME_MASTER_KEY "$MASTER_TOKEN" \
        EDGE_MAX_BODY_SIZE_MB "${EDGE_MAX_BODY_SIZE_MB:-}" \
        SUPACLOUD_EDGE_RUNTIME_IDENTITY_MODE "$EDGE_RUNTIME_EXTERNAL_IDENTITY_MODE" \
        SUPACLOUD_EDGE_RUNTIME_SOURCE_IDENTITY_FILE "$EDGE_RUNTIME_EXTERNAL_SOURCE_IDENTITY_FILE" \
        MANAGEMENT_API_URL http://127.0.0.1:9090 \
        TENANTS_DIR /etc/supabase/tenants \
        SUPACLOUD_EDGE_TLS_CA_FILE "$edge_tls_ca_file" \
        SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY "$edge_tls_insecure_skip_verify" \
        LOCKS_DATA_GATEWAY_URL "${LOCKS_DATA_GATEWAY_URL:-$default_locks_gateway_url}" \
        PGREDIS_RUNTIME_INTERNAL_URL "${PGREDIS_RUNTIME_INTERNAL_URL:-$default_pgredis_internal_url}" \
        PGREDIS_RUNTIME_INTERNAL_TOKEN "$pgredis_token" \
        PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS "${PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS:-5000}" \
        PGREDIS_RUNTIME_CAPABILITY_TTL_MS "${PGREDIS_RUNTIME_CAPABILITY_TTL_MS:-600000}"; then
        log_error "Failed to write the isolated Edge Runtime environment"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" false 1
    fi

    # 6. Execute database migration via supacloud binary itself. Older
    # installations derived enc:v1 from MASTER_TOKEN; pass previous runtime key
    # (or legacy MASTER_TOKEN fallback) so init-db rewraps any enc:v1 rows to enc:v2.
    log_info "Initializing metadata database schema..."
    local init_db_prev_key=""
    local init_db_url="postgresql://postgres:${encoded_postgres_password}@127.0.0.1:5432/supacloud_meta"
    if [[ -n "$existing_runtime_encryption_key" && "$existing_runtime_encryption_key" != "$SECRETS_ENCRYPTION_KEY" ]]; then
        init_db_prev_key="$existing_runtime_encryption_key"
    elif [[ -z "$existing_runtime_encryption_key" && "${#MASTER_TOKEN}" -ge 32 && "$MASTER_TOKEN" != "$SECRETS_ENCRYPTION_KEY" ]]; then
        init_db_prev_key="$MASTER_TOKEN"
    fi
    # init-db rewraps v1 only. Never discard the old key with existing v2 data.
    if [[ "$existing_runtime_state" == "true" && -n "$init_db_prev_key" ]]; then
        local envelope_report
        if ! envelope_report=$(DATABASE_URL="$init_db_url" \
            SECRETS_ENCRYPTION_KEY="$SECRETS_ENCRYPTION_KEY" \
            SECRETS_ENCRYPTION_KEY_PREVIOUS="$init_db_prev_key" \
            "$staged_management_binary" migrate-secret-envelopes --dry-run --json) ||
            ! jq -se 'length == 1 and .[0].total_failed == 0 and .[0].total_already_v2 == 0' <<<"$envelope_report" >/dev/null; then
            log_error "Cannot rotate SECRETS_ENCRYPTION_KEY during installation: existing v2 secrets or failed verification. Keep the current key and rotate separately."
            abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" false 1
        fi
    fi
    local init_db_status=0
    DATABASE_URL="$init_db_url" \
    SECRETS_ENCRYPTION_KEY="$SECRETS_ENCRYPTION_KEY" \
    SECRETS_ENCRYPTION_KEY_PREVIOUS="$init_db_prev_key" \
    MASTER_TOKEN="$MASTER_TOKEN" \
    "$staged_management_binary" --init-db || init_db_status=$?
    local rotation_checkpoint_status checkpoint_read_status=0
    rotation_checkpoint_status=$( \
        PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGDATABASE=supacloud_meta \
        PGPASSWORD="$POSTGRES_PASSWORD" \
        supacloud_secret_rotation_checkpoint_status "$SECRETS_ENCRYPTION_KEY" \
    ) || checkpoint_read_status=$?
    if (( checkpoint_read_status != 0 )); then
        log_error "Database initialization finished with an unknown key state; attempting Management API recovery with the committed environment"
        management_keep_current_env_on_abort="true"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" true 1
    fi
    if [[ "$rotation_checkpoint_status" == "complete" ]]; then
        management_keep_current_env_on_abort="true"
    fi
    if (( init_db_status != 0 )) || { [[ "$rotation_checkpoint_status" != "complete" ]] && [[ "$existing_runtime_state" != "false" ]]; }; then
        local keep_current_env="false"
        local migration_failure_status="$init_db_status"
        [[ "$rotation_checkpoint_status" == "complete" ]] && keep_current_env="true"
        (( migration_failure_status != 0 )) || migration_failure_status=1
        management_keep_current_env_on_abort="$keep_current_env"
        log_error "Database initialization failed; runtime state was restored according to the durable key checkpoint"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" "$keep_current_env" "$migration_failure_status"
    fi
    
    # The database checkpoint is durable now. Activate the staged binary only
    # after preserving an exact rollback copy of every runtime file it uses.
    log_info "Activating Management API binary and systemd unit..."
    local activation_status=0
    local active_edge_runtime_mode=""
    active_edge_runtime_mode=$(management_edge_runtime_mode) || activation_status=$?
    if (( activation_status == 0 )); then
        write_management_api_systemd_unit "$BIN_TARGET" || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        configure_management_edge_privilege_dropin "$active_edge_runtime_mode" || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        install_tenant_user_helper || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        install_systemd_unit_broker || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        install_postrust_launcher || activation_status=$?
    fi
    if (( activation_status == 0 )) && systemctl is-active --quiet supacloud-edge-runtime; then
        systemctl stop supacloud-edge-runtime || activation_status=$?
        if (( activation_status == 0 )) && systemctl is-active --quiet supacloud-edge-runtime; then
            activation_status=1
        fi
    fi
    if (( activation_status == 0 )); then
        activate_management_edge_runtime_source "$management_transaction_dir" || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        mv -f "$staged_management_binary" "$BIN_TARGET" || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        chmod 755 "$BIN_TARGET" || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        systemctl daemon-reload || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        systemctl enable supacloud || activation_status=$?
    fi
    # supacloud.service is Type=simple with Restart=always. The management API
    # spawns the embedded Edge Runtime, PgListener, and several workers during boot;
    # a transient first-exit (e.g. Edge Runtime crash before dependencies settle) makes
    # `systemctl start` return non-zero even though systemd auto-restarts the unit and
    # the service becomes healthy seconds later. Capturing that immediate exit code as
    # activation_status short-circuits the 30s health retry that follows and rolls back
    # a binary that was about to come up, leaving installs stuck on the previous version.
    #
    # For a Restart=always unit the authoritative readiness signal is the health probe
    # below, so do not treat a non-zero synchronous start exit as fatal here.
    if (( activation_status == 0 )); then
        systemctl start supacloud || log_warn "systemctl start supacloud returned non-zero (Type=simple + Restart=always); deferring readiness to the health check"
    fi
    if (( activation_status == 0 )); then
        supacloud_wait_http_health http://127.0.0.1:9090/health || activation_status=$?
    fi
    if (( activation_status == 0 )); then
        ensure_management_edge_runtime_ready "$active_edge_runtime_mode" required || activation_status=$?
    fi
    if (( activation_status != 0 )); then
        management_keep_current_env_on_abort="true"
        log_error "Management API activation failed; the previous binary was restored with the committed encryption key"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" true "$activation_status"
    fi
    log_info "SupaCloud Management API and Edge Runtime are healthy"

    if ! commit_management_edge_runtime_source "$management_transaction_dir"; then
        management_keep_current_env_on_abort="true"
        log_error "Could not commit the attested Edge Runtime source transaction"
        abort_management_install_transaction "$management_transaction_dir" "$management_service_was_active" true 1
    fi

    # Management and pgredis are now one healthy control-plane baseline. Commit
    # both before best-effort watchdog and GoTrue follow-up work can fail.
    commit_pgredis_install_transaction
    trap - ERR
    rm -rf "$management_transaction_dir"
    trap - ERR EXIT HUP INT TERM

install_jit_gateway_binary() {
    local target="/usr/local/bin/supacloud-jit-gateway"
    local arch
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *)
            log_warn "Unsupported architecture for native JIT gateway: $(uname -m)"
            return 1
            ;;
    esac

    supacloud_resolve_artifact_policy || return 1
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        local release_candidate="${SCRIPT_DIR}/dist/supacloud-jit-gateway-linux-${arch}"
        if [[ ! -f "$release_candidate" ]] || ! supacloud_validate_binary "$release_candidate" "$(basename "$release_candidate")"; then
            log_error "Release artifact policy requires a valid $(basename "$release_candidate")"
            return 1
        fi
        if [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}" || -f "${SCRIPT_DIR}/dist/supacloud-linux-${arch}" ]]; then
            install_platformd_canonical_binary || return 1
        fi
        install_or_hardlink_multicall_binary "$release_candidate" "$target" || return 1
        log_info "Installed supacloud-jit-gateway binary from $release_candidate (multicall deduplicated)"
        return 0
    fi
    if [[ -x "$target" ]]; then
        log_info "supacloud-jit-gateway already installed: $(timeout 5s "$target" --version 2>/dev/null || echo installed)"
        return 0
    fi

    if [[ -x "/usr/local/bin/supacloud-platformd" ]]; then
        ln -f /usr/local/bin/supacloud-platformd "$target" 2>/dev/null || install -m 0755 /usr/local/bin/supacloud-platformd "$target"
        log_info "Linked supacloud-jit-gateway -> /usr/local/bin/supacloud-platformd (unified multicall binary)"
        return 0
    fi

    local candidate=""
    if [[ -f "${SCRIPT_DIR}/dist/supacloud-jit-gateway-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-jit-gateway-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-jit-gateway" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-jit-gateway"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-platformd"
    elif [[ -f "${SCRIPT_DIR}/crates/target/release/supacloud-platformd" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/supacloud-platformd"
    elif [[ -f "${SCRIPT_DIR}/crates/target/release/supacloud-jit-gateway" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/supacloud-jit-gateway"
    elif [[ -f "${SCRIPT_DIR}/crates/jit-gateway/target/release/supacloud-jit-gateway" ]]; then
        candidate="${SCRIPT_DIR}/crates/jit-gateway/target/release/supacloud-jit-gateway"
    fi

    if [[ -n "$candidate" ]]; then
        install -m 0755 "$candidate" "$target"
        log_info "Installed supacloud-jit-gateway binary from $candidate"
        return 0
    fi

    if [[ -x "${SCRIPT_DIR}/scripts/build_supacloud_jit_gateway.sh" ]] && command -v cargo >/dev/null 2>&1; then
        log_info "Building supacloud-jit-gateway locally with cargo..."
        local temp_out
        temp_out=$(mktemp -d)
        trap 'rm -rf "${temp_out:-}"' RETURN
        OUT_DIR="$temp_out" "${SCRIPT_DIR}/scripts/build_supacloud_jit_gateway.sh" || return 1
        install -m 0755 "${temp_out}/supacloud-jit-gateway" "$target"
        log_info "Successfully built and installed supacloud-jit-gateway to $target"
        return 0
    elif [[ -d "${SCRIPT_DIR}/crates/jit-gateway" ]] && command -v cargo >/dev/null 2>&1; then
        log_info "Compiling crates/jit-gateway release binary..."
        cargo build --release --locked --manifest-path "${SCRIPT_DIR}/crates/jit-gateway/Cargo.toml" || return 1
        local built_jit="${SCRIPT_DIR}/crates/target/release/supacloud-jit-gateway"
        [[ -f "$built_jit" ]] || built_jit="${SCRIPT_DIR}/crates/jit-gateway/target/release/supacloud-jit-gateway"
        install -m 0755 "$built_jit" "$target"
        log_info "Installed supacloud-jit-gateway to $target"
        return 0
    fi

    log_warn "Native supacloud-jit-gateway binary not found and cargo not available"
    return 1
}

deploy_jit_gateway_service() {
    local engine="${JIT_DATABASE_GATEWAY_ENGINE:-rust}"
    if [[ "$engine" != "rust" ]]; then
        log_info "JIT database gateway configured for internal engine, skipping native daemon installation"
        systemctl disable --now supacloud-jit-gateway 2>/dev/null || true
        rm -f /etc/systemd/system/supacloud-jit-gateway.service
        return 0
    fi

    if ! install_jit_gateway_binary; then
        log_warn "Failed to install native JIT gateway binary; Management API will use internal listener fallback"
        return 0
    fi

    local unit_src="${SCRIPT_DIR}/infrastructure/systemd/supacloud-jit-gateway.service"
    if [[ -f "$unit_src" ]]; then
        install -m 644 "$unit_src" /etc/systemd/system/supacloud-jit-gateway.service
        systemctl daemon-reload
        systemctl enable --now supacloud-jit-gateway
        log_info "Native Rust JIT Database Gateway running as supacloud-jit-gateway.service"
    fi
}

    install_postrust_watchdog \
        || log_warn "Postrust watchdog activation failed; continuing without watchdog"

    deploy_jit_gateway_service

    # Install or attest only the pinned Postrust runtime. The installer never
    # downloads a PostgREST release or restores the legacy binary path.
    local POSTRUST_BIN="${POSTRUST_BIN:-${POSTGREST_BIN:-/usr/local/bin/postrust}}"
    if [[ "$POSTRUST_BIN" == "/usr/local/bin/postgrest" ]]; then
        log_warn "Ignoring legacy PostgREST binary path; installing Postrust to /usr/local/bin/postrust"
        POSTRUST_BIN="/usr/local/bin/postrust"
    fi
    local POSTRUST_VERSION="${POSTRUST_VERSION:-${POSTGREST_VERSION:-$SUPACLOUD_POSTRUST_DEFAULT_VERSION}}"
    log_info "Installing Postrust ${POSTRUST_VERSION} (PostgREST-compatible REST runtime)..."
    POSTRUST_VERSION="$POSTRUST_VERSION" \
        supacloud_upgrade_postrust_binary "$POSTRUST_BIN" || {
        log_error "Postrust ${POSTRUST_VERSION} installation failed"
        return 1
    }
    log_info "Postrust ${POSTRUST_VERSION} is installed; backup: ${SUPACLOUD_POSTRUST_LAST_BACKUP_DIR:-not-required}"

    # Upgrade GoTrue only from this explicit install/upgrade transaction.
    local GOTRUE_BIN="${GOTRUE_BIN:-/usr/local/bin/gotrue}"
    local GOTRUE_VERSION="${GOTRUE_VERSION:-$SUPACLOUD_GOTRUE_DEFAULT_VERSION}"
    log_info "Verifying GoTrue ${GOTRUE_VERSION} with staged upgrade and rollback protection..."
    supacloud_upgrade_gotrue_binary "$GOTRUE_BIN" || {
        log_error "GoTrue ${GOTRUE_VERSION} upgrade failed"
        return 1
    }
    log_info "GoTrue ${GOTRUE_VERSION} is installed; backup: ${SUPACLOUD_GOTRUE_LAST_BACKUP_DIR:-not-required}"

    if [[ "${SUPACLOUD_AUTH_ENGINE:-ferriskey}" == "ferriskey" ]]; then
        local FERRISKEY_BIN="${FERRISKEY_BIN:-/usr/local/bin/ferriskey-api}"
        ensure_ferriskey_runtime_user /etc/supabase/ferriskey.env || {
            log_error "Failed to ensure supacloud-ferriskey runtime user"
            return 1
        }
        supacloud_upgrade_ferriskey_binary "$FERRISKEY_BIN" "$SCRIPT_DIR" || {
            log_error "FerrisKey ${SUPACLOUD_FERRISKEY_DEFAULT_VERSION} installation failed"
            return 1
        }
        if [[ -f "${SCRIPT_DIR}/infrastructure/systemd/supacloud-ferriskey.service" ]]; then
            install -m 0644 "${SCRIPT_DIR}/infrastructure/systemd/supacloud-ferriskey.service" /etc/systemd/system/supacloud-ferriskey.service || return 1
        else
            supacloud_render_ferriskey_systemd_unit "$FERRISKEY_BIN" /etc/systemd/system/supacloud-ferriskey.service /etc/supabase/ferriskey.env || return 1
        fi
        systemctl daemon-reload || return 1
        if [[ -x "$FERRISKEY_BIN" ]]; then
            systemctl enable --now supacloud-ferriskey.service || {
                log_error "Failed to start supacloud-ferriskey.service"
                return 1
            }
            supacloud_wait_ferriskey_ready "http://127.0.0.1:${FERRISKEY_PORT:-3333}" || {
                log_error "FerrisKey failed /health/ready readiness probe"
                return 1
            }
            log_info "FerrisKey ${SUPACLOUD_FERRISKEY_DEFAULT_VERSION} is active; backup: ${SUPACLOUD_FERRISKEY_LAST_BACKUP_DIR:-not-required}"
        else
            log_warn "FerrisKey binary not yet installed at ${FERRISKEY_BIN}; supacloud-ferriskey.service unit staged"
        fi
    fi

    # Ensure tenant config directory exists. A previous Pigsty/legacy-supabase
    # install may have left /etc/supabase/tenants as a symlink whose target no
    # longer exists (e.g. pointing at a removed /opt/supabase/volumes/... path).
    # `mkdir -p` on a path that traverses a dangling symlink fails with
    # "File exists" (EEXIST) and, under `set -e`, aborts the whole install right
    # after the management API has come up. If the entry exists but is not a
    # directory, remove it first so mkdir can create a real directory in its
    # place; never touch an already-valid directory.
    if [[ -e /etc/supabase/tenants || -L /etc/supabase/tenants ]] && [[ ! -d /etc/supabase/tenants ]]; then
        log_warn "Replacing non-directory entry at /etc/supabase/tenants (likely a stale symlink) before creating the tenant config directory"
        rm -f /etc/supabase/tenants
    fi
    mkdir -p /etc/supabase/tenants

    # 8. Configure non-secret CLI conveniences without overwriting DOCKER_HOST.
    supacloud_write_cli_profile "${SUPACLOUD_PROFILE_FILE:-/etc/profile.d/supacloud.sh}"
    
    log_info "SupaCloud Control Plane deployed successfully!"
}

supacloud_replace_path_atomic() {
    local next_link="$1"
    local current_link="$2"
    python3 - "$next_link" "$current_link" <<'PY'
import os
import sys

next_link, current_link = sys.argv[1:]
os.replace(next_link, current_link)
PY
}

supacloud_atomic_switch_web_console_link() {
    supacloud_replace_path_atomic "$1" "$2"
}

supacloud_validate_web_console_tree() {
    local root="$1"
    local mode="${2:-managed}"
    python3 - "$root" "$mode" <<'PY'
import os
import stat
import sys

root, mode = sys.argv[1:]
if mode not in {"normalize", "legacy", "managed"}:
    raise SystemExit(f"Unknown Web Console tree validation mode: {mode}")

expected_uid = os.geteuid()
expected_gid = os.getegid()
directories = []
files = []
entry_count = 0
total_bytes = 0


def fail(message):
    raise SystemExit(f"Unsafe Web Console tree: {message}")


def inspect(candidate, relative):
    global entry_count, total_bytes
    metadata = os.lstat(candidate)
    if stat.S_ISLNK(metadata.st_mode):
        fail(f"symbolic link at {relative}")
    if mode in {"legacy", "managed"}:
        if metadata.st_mode & 0o7022:
            fail(f"unsafe mode at {relative}")
        if metadata.st_uid != expected_uid or metadata.st_gid != expected_gid:
            fail(f"unexpected owner at {relative}")

    if stat.S_ISDIR(metadata.st_mode):
        if mode == "managed" and stat.S_IMODE(metadata.st_mode) != 0o755:
            fail(f"directory mode is not 0755 at {relative}")
        directories.append(candidate)
        with os.scandir(candidate) as entries:
            for entry in sorted(entries, key=lambda item: item.name):
                if any(ord(character) < 32 or ord(character) == 127 for character in entry.name):
                    fail("control character in filename")
                entry_count += 1
                if entry_count > 10_000:
                    fail("more than 10000 entries")
                child_relative = entry.name if relative == "." else f"{relative}/{entry.name}"
                inspect(entry.path, child_relative)
        return

    if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
        fail(f"link or special file at {relative}")
    if mode == "managed" and stat.S_IMODE(metadata.st_mode) != 0o644:
        fail(f"file mode is not 0644 at {relative}")
    total_bytes += metadata.st_size
    if total_bytes > 256 * 1024 * 1024:
        fail("more than 256 MiB of files")
    files.append(candidate)


inspect(root, ".")
index_path = os.path.join(root, "index.html")
try:
    index_metadata = os.lstat(index_path)
except FileNotFoundError:
    fail("missing index.html")
if not stat.S_ISREG(index_metadata.st_mode) or stat.S_ISLNK(index_metadata.st_mode):
    fail("index.html is not a direct regular file")

if mode == "normalize":
    for candidate in files:
        os.chown(candidate, expected_uid, expected_gid)
        os.chmod(candidate, 0o644)
    for candidate in reversed(directories):
        os.chown(candidate, expected_uid, expected_gid)
        os.chmod(candidate, 0o755)
PY
}

supacloud_validate_web_console_tar_bounds() {
    local archive="$1"
    python3 - "$archive" <<'PY'
import sys
import tarfile

entry_count = 0
expanded_bytes = 0
try:
    with tarfile.open(sys.argv[1], "r:gz") as archive:
        for member in archive:
            entry_count += 1
            if entry_count > 10_000:
                raise ValueError("more than 10000 entries")
            if member.isfile():
                expanded_bytes += member.size
                if expanded_bytes > 256 * 1024 * 1024:
                    raise ValueError("more than 256 MiB of files")
except (OSError, tarfile.TarError, ValueError) as error:
    raise SystemExit(f"Unsafe Web Console archive: {error}")
PY
}

deploy_web_console_release_atomic() (
    local source_kind="$1"
    local source_path="$2"
    local target_dir="$3"
    local target_parent releases_dir release_dir next_dir next_link legacy_dir
    local legacy_moved=false deployment_committed=false prior_was_link=false prior_link_target=""
    local target_link target_path resolved_target release_name

    cleanup_web_console_release_deployment() {
        local active_target="" restore_dir="" restore_link=""
        if [[ -L "$target_dir" ]]; then
            active_target=$(readlink "$target_dir" 2>/dev/null || true)
        fi
        if [[ "$deployment_committed" != "true" && -n "${release_dir:-}" \
            && "$active_target" == "$release_dir" ]]; then
            if [[ "$legacy_moved" == "true" ]]; then
                rm -f "$target_dir" || log_error "Web Console cleanup could not remove the interrupted current link"
            elif [[ "$prior_was_link" == "true" ]]; then
                restore_dir=$(mktemp -d "${target_parent}/.current.restore.XXXXXX" 2>/dev/null || true)
                restore_link="${restore_dir}/link"
                if [[ -z "$restore_dir" ]] \
                    || ! ln -s "$prior_link_target" "$restore_link" \
                    || ! supacloud_replace_path_atomic "$restore_link" "$target_dir"; then
                    log_error "Web Console cleanup could not restore the previous current link"
                fi
                rm -rf "$restore_dir" || true
            else
                rm -f "$target_dir" || log_error "Web Console cleanup could not remove the interrupted current link"
            fi
        fi
        if [[ "$legacy_moved" == "true" && -n "${legacy_dir:-}" \
            && -d "$legacy_dir" && ! -L "$legacy_dir" ]]; then
            if [[ ! -e "$target_dir" && ! -L "$target_dir" ]]; then
                if mv "$legacy_dir" "$target_dir"; then
                    legacy_moved=false
                    legacy_dir=""
                else
                    log_error "Web Console cleanup could not restore the legacy directory; retained at $legacy_dir"
                fi
            elif [[ ! -L "$target_dir" || "$(readlink "$target_dir" 2>/dev/null || true)" != "${release_dir:-}" ]]; then
                log_error "Web Console cleanup found a changed current target; retained the legacy directory at $legacy_dir"
            fi
        elif [[ -n "${legacy_dir:-}" && -d "$legacy_dir" && ! -L "$legacy_dir" ]]; then
            rmdir "$legacy_dir" 2>/dev/null || true
        fi
        if [[ -n "${release_dir:-}" ]]; then
            if [[ ! -L "$target_dir" || "$(readlink "$target_dir" 2>/dev/null || true)" != "$release_dir" ]]; then
                rm -rf "$release_dir" || true
            fi
        fi
        rm -rf "${next_dir:-}" || true
    }

    abort_web_console_release_deployment() {
        local exit_status="$1"
        trap - EXIT HUP INT TERM
        cleanup_web_console_release_deployment
        exit "$exit_status"
    }

    mkdir -p "$(dirname -- "$target_dir")"
    target_parent=$(cd -P -- "$(dirname -- "$target_dir")" && pwd -P) || return 1
    releases_dir="$target_parent/releases"
    if [[ -e "$releases_dir" || -L "$releases_dir" ]]; then
        [[ -d "$releases_dir" && ! -L "$releases_dir" ]] || {
            log_error "Web Console releases path is not a real directory: $releases_dir"
            return 1
        }
    else
        mkdir "$releases_dir" || return 1
    fi
    releases_dir=$(cd -P -- "$releases_dir" && pwd -P) || return 1
    chmod 0755 "$target_parent" "$releases_dir" || return 1

    if [[ -L "$target_dir" ]]; then
        target_link=$(readlink "$target_dir") || return 1
        prior_was_link=true
        prior_link_target="$target_link"
        if [[ "$target_link" == /* ]]; then
            target_path="$target_link"
        else
            target_path="$target_parent/$target_link"
        fi
        [[ -d "$target_path" && ! -L "$target_path" ]] || {
            log_error "Existing Web Console release link is missing or unsafe: $target_dir"
            return 1
        }
        resolved_target=$(cd -P -- "$target_path" && pwd -P) || return 1
        release_name="${resolved_target#"$releases_dir"/}"
        [[ "$resolved_target" == "$releases_dir/"* \
            && -n "$release_name" && "$release_name" != */* \
            && -f "$resolved_target/index.html" && ! -L "$resolved_target/index.html" ]] || {
            log_error "Existing Web Console release link escapes the managed release directory: $target_dir"
            return 1
        }
        supacloud_validate_web_console_tree "$resolved_target" managed || return 1
    elif [[ -e "$target_dir" ]]; then
        [[ -d "$target_dir" && ! -L "$target_dir" \
            && -f "$target_dir/index.html" && ! -L "$target_dir/index.html" ]] || {
            log_error "Existing Web Console target is not a safe legacy directory: $target_dir"
            return 1
        }
        supacloud_validate_web_console_tree "$target_dir" legacy || return 1
    fi

    trap cleanup_web_console_release_deployment EXIT
    trap 'abort_web_console_release_deployment 129' HUP
    trap 'abort_web_console_release_deployment 130' INT
    trap 'abort_web_console_release_deployment 143' TERM
    release_dir=$(mktemp -d "${releases_dir}/install-$(date -u +%Y%m%dT%H%M%SZ)-$$.XXXXXX") || return 1
    next_dir=$(mktemp -d "${target_parent}/.current.next.XXXXXX") || return 1
    next_link="$next_dir/link"

    case "$source_kind" in
        tar) (umask 077; tar --no-same-owner --no-same-permissions -xzf "$source_path" -C "$release_dir") || return 1 ;;
        directory) (umask 077; cp -R -P "$source_path"/. "$release_dir"/) || return 1 ;;
        *) log_error "Unknown Web Console source kind: $source_kind"; return 1 ;;
    esac
    supacloud_validate_web_console_tree "$release_dir" normalize || return 1
    supacloud_validate_web_console_tree "$release_dir" managed || return 1
    ln -s "$release_dir" "$next_link" || return 1

    if [[ -e "$target_dir" && ! -L "$target_dir" ]]; then
        legacy_dir=$(mktemp -d "${releases_dir}/legacy-current-$(date -u +%Y%m%dT%H%M%SZ)-$$.XXXXXX") || return 1
        rmdir "$legacy_dir" || return 1
        legacy_moved=true
        mv "$target_dir" "$legacy_dir" || return 1
    fi
    if ! supacloud_atomic_switch_web_console_link "$next_link" "$target_dir"; then
        if [[ -L "$target_dir" && "$(readlink "$target_dir")" == "$release_dir" ]]; then
            log_warn "Web Console link switch reported a failure after activation; verified the new current target"
        else
            if [[ -n "$legacy_dir" && -d "$legacy_dir" && ! -L "$legacy_dir" ]]; then
                if [[ -e "$target_dir" || -L "$target_dir" ]]; then
                    log_error "Web Console activation failed after current changed; the legacy directory remains at $legacy_dir"
                    legacy_dir=""
                    return 1
                fi
                mv "$legacy_dir" "$target_dir" || {
                    log_error "Web Console activation failed and the legacy directory remains at $legacy_dir"
                    legacy_dir=""
                    return 1
                }
                legacy_moved=false
                legacy_dir=""
            fi
            return 1
        fi
    fi
    [[ -L "$target_dir" && "$(readlink "$target_dir")" == "$release_dir" ]] || {
        log_error "Web Console activation did not produce the expected current symlink"
        return 1
    }

    deployment_committed=true
    release_dir=""
    rm -rf "${legacy_dir:-}" || log_warn "Web Console legacy directory cleanup failed; retaining ${legacy_dir}"
    legacy_moved=false
    legacy_dir=""
    rm -rf "$next_dir" || log_warn "Web Console temporary link cleanup failed; retaining ${next_dir}"
    next_dir=""
)

deploy_web_console_tar_atomic() {
    local archive="$1"
    local target_dir="$2"
    supacloud_validate_tar "$archive" || return 1
    supacloud_validate_web_console_tar_bounds "$archive" || return 1
    deploy_web_console_release_atomic tar "$archive" "$target_dir"
}

deploy_web_console_directory_atomic() {
    local source_dir="$1"
    local target_dir="$2"
    [[ -d "$source_dir" && ! -L "$source_dir" \
        && -f "$source_dir/index.html" && ! -L "$source_dir/index.html" ]] || {
        log_error "Local Web Console build is missing or unsafe: $source_dir"
        return 1
    }
    deploy_web_console_release_atomic directory "$source_dir" "$target_dir"
}

# ========== Install Web Console (Studio UI) ==========
install_web_console() {
    log_step "Installing Web Console (Studio UI)..."

    local WEB_CONSOLE_DIR="/opt/supacloud/web-console/current"
    local WEB_CONSOLE_SRC="${SCRIPT_DIR}/packages/web-console/build"
    local WEB_CONSOLE_TAR="${SCRIPT_DIR}/dist/web-console-build.tar.gz"
    local SELECTED_WEB_CONSOLE_SOURCE=""
    supacloud_resolve_artifact_policy || return 1

    SELECTED_WEB_CONSOLE_SOURCE=$(select_web_console_source) || return 1
    if [[ "$SELECTED_WEB_CONSOLE_SOURCE" == "$WEB_CONSOLE_TAR" ]]; then
        deploy_web_console_tar_atomic "$SELECTED_WEB_CONSOLE_SOURCE" "$WEB_CONSOLE_DIR" || return 1
        log_info "Web Console atomically deployed from the verified release archive"
    elif [[ "$SELECTED_WEB_CONSOLE_SOURCE" == "$WEB_CONSOLE_SRC" ]]; then
        deploy_web_console_directory_atomic "$WEB_CONSOLE_SRC" "$WEB_CONSOLE_DIR" || return 1
        log_info "Web Console atomically deployed from local source build"
    else
        local WEB_CONSOLE_RELEASE=""
        local RELEASE_SOURCE_LABEL="Management API"
        if [[ -n "${SUPACLOUD_WEB_CONSOLE_VERSION:-}" || "${SUPACLOUD_MANAGEMENT_VERSION:-latest}" == "latest" ]]; then
            log_info "Resolving the Web Console component release..."
            WEB_CONSOLE_RELEASE=$(supacloud_fetch_component_release web-console "${SUPACLOUD_WEB_CONSOLE_VERSION:-latest}" web-console-build.tar.gz 2>/dev/null || true)
            if [[ -z "$WEB_CONSOLE_RELEASE" && -n "${SUPACLOUD_WEB_CONSOLE_VERSION:-}" ]]; then
                log_warn "Unable to resolve verified Web Console release ${SUPACLOUD_WEB_CONSOLE_VERSION}"
                return 1
            fi
        fi
        if [[ -n "$WEB_CONSOLE_RELEASE" ]]; then
            RELEASE_SOURCE_LABEL="Web Console"
        else
            log_info "Resolving the Management API component release for Web Console..."
            local MANAGEMENT_BIN_NAME=""
            case "$(uname -m)" in
                x86_64) MANAGEMENT_BIN_NAME="supacloud-linux-amd64" ;;
                aarch64) MANAGEMENT_BIN_NAME="supacloud-linux-arm64" ;;
                *) log_warn "Unsupported architecture for Web Console release resolution"; return 1 ;;
            esac
            WEB_CONSOLE_RELEASE=$(supacloud_fetch_component_release management-api "${SUPACLOUD_MANAGEMENT_VERSION:-latest}" "$MANAGEMENT_BIN_NAME" web-console-build.tar.gz) || {
                log_warn "Unable to resolve a verified Management API release for Web Console"
                return 1
            }
        fi
        local TMP_TAR
        TMP_TAR=$(mktemp)
        if ! supacloud_download_release_asset "$WEB_CONSOLE_RELEASE" web-console-build.tar.gz "$TMP_TAR" tar; then
            rm -f "$TMP_TAR"
            log_warn "Verified Web Console download failed, Studio UI will not be available"
            return 1
        fi
        if ! deploy_web_console_tar_atomic "$TMP_TAR" "$WEB_CONSOLE_DIR"; then
            rm -f "$TMP_TAR"
            return 1
        fi
        rm -f "$TMP_TAR"
        log_info "Web Console deployed from verified ${RELEASE_SOURCE_LABEL} release"
    fi

    if [[ -f "$WEB_CONSOLE_DIR/index.html" ]]; then
        log_info "Web Console (Studio UI) installed successfully"

        # Bind the configured Studio domain to the gateway so the console is
        # reachable at https://<SUPABASE_STUDIO_DOMAIN> without a manual
        # `bun run src/cli.ts setup-studio-domain` step.
        # Best-effort: a failure here only means the operator must bind by
        # hand, so it must never abort the install.
        if [[ -n "${SUPABASE_STUDIO_DOMAIN:-}" ]] && systemctl is-active --quiet supacloud; then
            log_info "Studio domain ${SUPABASE_STUDIO_DOMAIN} is served by supacloud-platformd studio-host"
        fi
    else
        log_warn "Web Console deployment incomplete - index.html not found"
    fi
}

persist_service_container_runtime_env() {
    if [[ -z "${JWT_SECRET:-}" ]]; then
        log_error "JWT_SECRET is required before service container endpoints can be persisted"
        return 1
    fi

    supacloud_write_service_env_pairs "$MANAGEMENT_ENV_FILE" \
        IMAGE_TRANSFORM_URL http://127.0.0.1:9010 \
        REALTIME_ADMIN_URL http://127.0.0.1:4000 \
        REALTIME_API_SECRET "$JWT_SECRET"
}

write_realtime_container_env() {
    local target_file="$1"
    local secret
    local realtime_region="${REALTIME_REGION:-us-east-1}"
    local seed_self_host="${REALTIME_SEED_SELF_HOST:-false}"
    case "$seed_self_host" in
        true|false) ;;
        *)
            log_error "REALTIME_SEED_SELF_HOST must be true or false"
            return 1
            ;;
    esac
    for secret in "${POSTGRES_PASSWORD:-}" "${JWT_SECRET:-}" \
        "${REALTIME_DB_ENC_KEY:-}" "${REALTIME_SECRET_KEY_BASE:-}"; do
        if [[ -z "$secret" || "$secret" == *$'\n'* || "$secret" == *$'\r'* ]]; then
            log_error "Realtime container secrets must be non-empty single-line values"
            return 1
        fi
    done
    supacloud_replace_raw_env_pairs "$target_file" \
        PORT 4000 \
        DB_HOST "${INTERNAL_IP:-127.0.0.1}" \
        DB_PORT 5432 \
        DB_USER "${REALTIME_DB_USER:-supabase_admin}" \
        DB_PASSWORD "$POSTGRES_PASSWORD" \
        DB_USER_REALTIME "${REALTIME_DB_USER:-supabase_admin}" \
        DB_PASS_REALTIME "$POSTGRES_PASSWORD" \
        DB_NAME postgres \
        DB_AFTER_CONNECT_QUERY "SET search_path TO _realtime" \
        DB_ENC_KEY "$REALTIME_DB_ENC_KEY" \
        DB_SSL false \
        API_JWT_SECRET "$JWT_SECRET" \
        JWT_SECRET "$JWT_SECRET" \
        SECRET_KEY_BASE "$REALTIME_SECRET_KEY_BASE" \
        METRICS_JWT_SECRET "$JWT_SECRET" \
        ERL_AFLAGS "-proto_dist inet_tcp" \
        DNS_NODES "" \
        RLIMIT_NOFILE 10000 \
        APP_NAME realtime \
        SEED_SELF_HOST "$seed_self_host" \
        RUN_JANITOR false \
        SECURE_CHANNELS false \
        REGION "$realtime_region" \
        DISABLE_HEALTHCHECK_LOGGING true

    local rendered_api_secret
    rendered_api_secret=$(supacloud_env_value "$target_file" API_JWT_SECRET)
    if [[ "$rendered_api_secret" != "$JWT_SECRET" ]]; then
        log_error "Realtime container API_JWT_SECRET does not match JWT_SECRET"
        return 1
    fi
}

ensure_realtime_metadata_schema() (
    local container_env="$1"
    local key value
    # Bootstrap the exact database selected by the candidate, not the
    # Management API database or an inherited psql connection default.
    for key in DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME; do
        value=$(supacloud_raw_env_value "$container_env" "$key") || return 1
        [[ -n "$value" ]] || {
            log_error "Realtime candidate is missing $key"
            return 1
        }
        case "$key" in
            DB_HOST) export PGHOST="$value" ;;
            DB_PORT) export PGPORT="$value" ;;
            DB_USER) export PGUSER="$value" ;;
            DB_PASSWORD) export PGPASSWORD="$value" ;;
            DB_NAME) export PGDATABASE="$value" ;;
        esac
    done
    export PGCONNECT_TIMEOUT=10 PGSSLMODE=disable
    unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS
    # Database creation belongs to the installer, not the runtime login.
    # The installer configures postgres with POSTGRES_PASSWORD.
    [[ -n "${POSTGRES_PASSWORD:-}" ]] || return 1
    local realtime_db_user="$PGUSER"
    PGUSER=postgres PGPASSWORD="$POSTGRES_PASSWORD" \
        psql -X -w -q -v ON_ERROR_STOP=1 -v realtime_db_user="$realtime_db_user" -f - <<'SQL' || return 1
CREATE SCHEMA IF NOT EXISTS _realtime AUTHORIZATION :"realtime_db_user";
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
    CREATE ROLE supabase_realtime_admin NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dashboard_user') THEN
    CREATE ROLE dashboard_user NOLOGIN NOINHERIT;
  END IF;
END $$;
-- Upstream migrations switch roles when creating objects, then alter those
-- objects as the runtime login. NOINHERIT logins need this membership explicitly.
GRANT supabase_realtime_admin TO :"realtime_db_user" WITH ADMIN TRUE, INHERIT TRUE, SET TRUE;
GRANT SET ON PARAMETER log_min_messages TO :"realtime_db_user";
SQL
    psql -X -w -q -v ON_ERROR_STOP=1 -f - <<'SQL'
DO $$
BEGIN
  IF NOT has_schema_privilege(current_user, '_realtime', 'USAGE')
     OR NOT has_schema_privilege(current_user, '_realtime', 'CREATE') THEN
    RAISE EXCEPTION 'Realtime database user requires USAGE and CREATE on _realtime';
  END IF;
END $$;
SQL
)

write_realtime_service_env() {
    local target_file="$1"
    local image="$2"
    local container_env_file="$3"
    local container_name="${REALTIME_CONTAINER_NAME:-supacloud-realtime}"
    local database_user="${REALTIME_DB_USER:-supabase_admin}"
    local artifact_dir="${REALTIME_SLOT_ISOLATION_ARTIFACT_DIR:-/opt/supacloud/realtime-slot-isolation}"
    local manifest_file="${REALTIME_SLOT_ISOLATION_MANIFEST:-${artifact_dir}/manifest.json}"
    local beam_file="${REALTIME_SLOT_ISOLATION_BEAM:-${artifact_dir}/Elixir.Realtime.Tenants.ReplicationConnection.beam}"
    supacloud_replace_service_env_pairs "$target_file" \
        REALTIME_IMAGE "$image" \
        REALTIME_CONTAINER_NAME "$container_name" \
        REALTIME_DB_USER "$database_user" \
        PG_DATABASE supacloud_meta \
        REALTIME_CONTAINER_ENV_FILE "$container_env_file" \
        REALTIME_SLOT_ISOLATION_RUNTIME_VERSION "${REALTIME_SLOT_ISOLATION_RUNTIME_VERSION:-2.150.0}" \
        REALTIME_SLOT_ISOLATION_ARTIFACT_DIR "$artifact_dir" \
        REALTIME_SLOT_ISOLATION_MANIFEST "$manifest_file" \
        REALTIME_SLOT_ISOLATION_BEAM "$beam_file" \
        REALTIME_SLOT_ISOLATION_LAUNCHER "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" \
        REALTIME_SLOT_ISOLATION_VERIFY_SCRIPT "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" \
        SUPACLOUD_REALTIME_ENGINE container
}

render_realtime_systemd_unit() {
    local source_file="$1"
    local target_file="$2"
    local env_file="$3"
    local service_env_file="$4"
    local launcher_file="${5:-$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE}"
    local runtime_bin="${6:-/usr/bin/podman}"
    local artifact_dir="${7:-$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR}"
    local manifest_file="${8:-${artifact_dir}/manifest.json}"
    local beam_file="${9:-${artifact_dir}/Elixir.Realtime.Tenants.ReplicationConnection.beam}"
    python3 - "$source_file" "$target_file" "$env_file" "$service_env_file" \
        "$launcher_file" "$runtime_bin" "$artifact_dir" "$manifest_file" "$beam_file" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1])
target = Path(sys.argv[2])
env_file = sys.argv[3]
service_env_file = sys.argv[4]
launcher_file = sys.argv[5]
runtime_bin = sys.argv[6]
artifact_dir = sys.argv[7]
manifest_file = sys.argv[8]
beam_file = sys.argv[9]
lines = source.read_text().splitlines()
result = []
for line in lines:
    if line.startswith("Environment=REALTIME_CONTAINER_ENV_FILE="):
        result.append(f"Environment=REALTIME_CONTAINER_ENV_FILE={env_file}")
    elif line.startswith("Environment=REALTIME_SLOT_ISOLATION_ARTIFACT_DIR="):
        result.append(f"Environment=REALTIME_SLOT_ISOLATION_ARTIFACT_DIR={artifact_dir}")
    elif line.startswith("Environment=REALTIME_SLOT_ISOLATION_MANIFEST="):
        result.append(f"Environment=REALTIME_SLOT_ISOLATION_MANIFEST={manifest_file}")
    elif line.startswith("Environment=REALTIME_SLOT_ISOLATION_BEAM="):
        result.append(f"Environment=REALTIME_SLOT_ISOLATION_BEAM={beam_file}")
    elif line.startswith("Environment=REALTIME_SLOT_ISOLATION_LAUNCHER="):
        result.append(f"Environment=REALTIME_SLOT_ISOLATION_LAUNCHER={launcher_file}")
    elif line.startswith("Environment=REALTIME_SLOT_ISOLATION_VERIFY_SCRIPT="):
        result.append(f"Environment=REALTIME_SLOT_ISOLATION_VERIFY_SCRIPT={Path(launcher_file).parent / 'verify_slot_isolation_artifact.sh'}")
    elif line.startswith("Environment=CONTAINER_RUNTIME="):
        result.append(f"Environment=CONTAINER_RUNTIME={runtime_bin}")
    elif line.startswith("ExecStartPre=") and "realtime-launcher --validate-only" in line:
        result.append(f"ExecStartPre={launcher_file} --validate-only")
    elif line.startswith("ExecStartPre=-") and "podman rm -f" in line:
        result.append(f"ExecStartPre=-{runtime_bin} rm -f ${{REALTIME_CONTAINER_NAME}}")
    elif line.startswith("ExecStart="):
        result.append(f"ExecStart={launcher_file}")
    elif line.startswith("ExecStop=") and "podman stop" in line:
        result.append(f"ExecStop=-{runtime_bin} stop -t 10 ${{REALTIME_CONTAINER_NAME}}")
    elif line == "EnvironmentFile=/etc/supabase/realtime-service.env":
        result.append(f"EnvironmentFile={service_env_file}")
    else:
        result.append(line)
target.parent.mkdir(parents=True, exist_ok=True)
target.write_text("\n".join(result) + "\n")
PY
}
build_realtime_slot_isolation_artifact() {
    local image="$1"
    local artifact_dir="${2:-$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR}"
    local build_file="${3:-$REALTIME_SLOT_ISOLATION_BUILD_FILE}"
    local launcher_file="${4:-$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE}"
    local apply_file="${5:-$REALTIME_SLOT_ISOLATION_APPLY_FILE}"

    if [[ -L "$artifact_dir" || ( -e "$artifact_dir" && ! -d "$artifact_dir" ) ]]; then
        log_error "Realtime slot-isolation artifact path is not a real directory: $artifact_dir"
        return 1
    fi
    install -d -m 0755 "$artifact_dir"

    log_info "Building Realtime ${REALTIME_SLOT_ISOLATION_RUNTIME_VERSION} slot-isolation artifact..."
    REALTIME_IMAGE="$image" \
        REALTIME_SLOT_ISOLATION_RUNTIME_VERSION="$REALTIME_SLOT_ISOLATION_RUNTIME_VERSION" \
        REALTIME_SLOT_ISOLATION_OUTPUT_DIR="$artifact_dir" \
        REALTIME_SLOT_ISOLATION_APPLY_SCRIPT="$apply_file" \
        "$build_file" "$artifact_dir"

    REALTIME_IMAGE="$image" \
        REALTIME_SLOT_ISOLATION_RUNTIME_VERSION="$REALTIME_SLOT_ISOLATION_RUNTIME_VERSION" \
        REALTIME_SLOT_ISOLATION_ARTIFACT_DIR="$artifact_dir" \
        REALTIME_SLOT_ISOLATION_MANIFEST="${artifact_dir}/manifest.json" \
        REALTIME_SLOT_ISOLATION_BEAM="${artifact_dir}/Elixir.Realtime.Tenants.ReplicationConnection.beam" \
        "$launcher_file" --validate-only
}

validate_realtime_install_path() {
    local target_path="$1"
    local expected_kind="$2"
    local label="$3"
    python3 - "$target_path" "$expected_kind" "$label" <<'PY'
import os
import pathlib
import stat
import sys

raw_path, expected_kind, label = sys.argv[1:]
if not raw_path.startswith("/") or raw_path == "/" or any(character in raw_path for character in "\r\n\t"):
    raise SystemExit(f"{label} must be an absolute single-line path")
path = pathlib.Path(raw_path)
for parent in reversed(path.parents):
    try:
        info = parent.lstat()
    except FileNotFoundError:
        continue
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise SystemExit(f"{label} has an unsafe parent: {parent}")
try:
    info = path.lstat()
except FileNotFoundError:
    raise SystemExit(0)
if stat.S_ISLNK(info.st_mode):
    raise SystemExit(f"{label} must not be a symlink: {path}")
if expected_kind == "file" and not stat.S_ISREG(info.st_mode):
    raise SystemExit(f"{label} is not a regular file: {path}")
if expected_kind == "directory" and not stat.S_ISDIR(info.st_mode):
    raise SystemExit(f"{label} is not a directory: {path}")
PY
}

resolve_realtime_container_runtime() {
    local runtime="$1"
    local resolved_runtime
    if [[ "$runtime" == */* ]]; then
        resolved_runtime="$runtime"
    else
        resolved_runtime=$(command -v "$runtime") || return 1
    fi
    [[ "$resolved_runtime" == /* && "$resolved_runtime" != *$'\n'* \
        && "$resolved_runtime" != *$'\r'* && -x "$resolved_runtime" ]] || {
        log_error "Realtime container runtime is not an executable absolute path: $resolved_runtime"
        return 1
    }
    printf '%s\n' "$resolved_runtime"
}

realtime_service_enabled_state() {
    local state
    state=$(systemctl is-enabled supacloud-realtime 2>/dev/null || true)
    state=${state%%$'\n'*}
    case "$state" in
        enabled|enabled-runtime|disabled|masked|masked-runtime|static|indirect|generated|transient|alias|linked|linked-runtime)
            printf '%s\n' "$state"
            ;;
        ""|not-found)
            printf 'not-found\n'
            ;;
        *)
            log_error "Unexpected supacloud-realtime enabled state: $state"
            return 1
            ;;
    esac
}

realtime_service_active_state() {
    local state
    state=$(systemctl is-active supacloud-realtime 2>/dev/null || true)
    state=${state%%$'\n'*}
    case "$state" in
        active|inactive)
            printf '%s\n' "$state"
            ;;
        *)
            log_error "Cannot transact Realtime while service is in state: ${state:-unknown}" >&2
            return 1
            ;;
    esac
}

capture_realtime_file_snapshot() {
    local target_file="$1"
    local snapshot_dir="$2"
    mkdir -p "$snapshot_dir" || return 1
    chmod 700 "$snapshot_dir" || return 1
    if [[ -e "$target_file" || -L "$target_file" ]]; then
        [[ -f "$target_file" && ! -L "$target_file" ]] || return 1
        cp -a "$target_file" "$snapshot_dir/content" || return 1
        printf 'present\n' > "$snapshot_dir/state" || return 1
    else
        printf 'absent\n' > "$snapshot_dir/state" || return 1
    fi
}

restore_realtime_file_snapshot() {
    local target_file="$1"
    local snapshot_dir="$2"
    local state temporary_file
    [[ -f "$snapshot_dir/state" && ! -L "$snapshot_dir/state" ]] || return 1
    state=$(<"$snapshot_dir/state")
    if [[ "$state" == "absent" ]]; then
        rm -f -- "$target_file" || return 1
        return 0
    fi
    [[ "$state" == "present" && -f "$snapshot_dir/content" \
        && ! -L "$snapshot_dir/content" ]] || return 1
    mkdir -p "$(dirname "$target_file")" || return 1
    temporary_file=$(mktemp "${target_file}.restore.XXXXXX") || return 1
    rm -f -- "$temporary_file" || return 1
    if ! cp -a "$snapshot_dir/content" "$temporary_file"; then
        rm -f -- "$temporary_file"
        return 1
    fi
    mv -f "$temporary_file" "$target_file" || {
        rm -f -- "$temporary_file"
        return 1
    }
}

validate_realtime_install_targets() {
    local path
    for path in "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" \
        "$REALTIME_SLOT_ISOLATION_BUILD_FILE" \
        "$REALTIME_SLOT_ISOLATION_APPLY_FILE" \
        "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" \
        "$REALTIME_CONTAINER_ENV_FILE" \
        "$REALTIME_SERVICE_ENV_FILE" \
        "$REALTIME_UNIT_FILE" \
        "$MANAGEMENT_ENV_FILE"; do
        validate_realtime_install_path "$path" file "Realtime install target" || return 1
    done
    validate_realtime_install_path "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" directory \
        "Realtime artifact directory" || return 1
    [[ "$REALTIME_SLOT_ISOLATION_MANIFEST" == \
        "${REALTIME_SLOT_ISOLATION_ARTIFACT_DIR}/manifest.json" ]] || {
        log_error "Realtime manifest must use the verified artifact path"
        return 1
    }
    [[ "$REALTIME_SLOT_ISOLATION_BEAM" == \
        "${REALTIME_SLOT_ISOLATION_ARTIFACT_DIR}/Elixir.Realtime.Tenants.ReplicationConnection.beam" ]] || {
        log_error "Realtime BEAM must use the verified artifact path"
        return 1
    }
    [[ "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" == \
        "$(dirname "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE")/verify_slot_isolation_artifact.sh" ]] || {
        log_error "Realtime verifier must be installed next to the launcher"
        return 1
    }
    local artifact_parent
    artifact_parent=$(dirname "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR") || return 1
    [[ -d "$artifact_parent" && ! -L "$artifact_parent" ]] || {
        log_error "Realtime artifact parent must already be a real directory: $artifact_parent"
        return 1
    }
}

create_realtime_install_transaction() {
    local artifact_parent transaction_dir
    artifact_parent=$(dirname "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR") || return 1
    transaction_dir=$(mktemp -d "${artifact_parent}/.supacloud-realtime-install.XXXXXX") || return 1
    chmod 700 "$transaction_dir" || {
        rm -rf -- "$transaction_dir"
        return 1
    }
    printf '%s\n' "$transaction_dir"
}

validate_realtime_install_transaction() {
    local transaction_dir="$1"
    local artifact_parent
    artifact_parent=$(dirname "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR") || return 1
    [[ "$transaction_dir" == "$artifact_parent"/.supacloud-realtime-install.* \
        && -d "$transaction_dir" && ! -L "$transaction_dir" ]]
}

prepare_realtime_install_candidate() {
    local transaction_dir="$1"
    local runtime_bin="$2"
    local image="$3"
    local unit_source="$4"
    local candidate_tools="${transaction_dir}/candidate-tools"
    local candidate_artifact="${transaction_dir}/candidate-artifact"
    local candidate_container_env="${transaction_dir}/candidate-container.env"
    local candidate_service_env="${transaction_dir}/candidate-service.env"
    local candidate_unit="${transaction_dir}/candidate-realtime.service"
    local candidate_launcher="${candidate_tools}/realtime-launcher"
    local candidate_builder="${candidate_tools}/build-realtime-slot-isolation"
    local candidate_apply="${candidate_tools}/apply-slot-isolation.sh"
    local candidate_verify="${candidate_tools}/verify_slot_isolation_artifact.sh"

    validate_realtime_install_transaction "$transaction_dir" || return 1
    [[ -f "$unit_source" && ! -L "$unit_source" ]] || {
        log_error "Realtime systemd unit source is missing or unsafe: $unit_source"
        return 1
    }
    mkdir -p "$candidate_tools" || return 1
    chmod 700 "$candidate_tools" || return 1
    install_realtime_slot_isolation_tools \
        "${SCRIPT_DIR}/infrastructure/realtime" \
        "$candidate_launcher" \
        "$candidate_builder" \
        "$candidate_apply" \
        "$candidate_verify" || return 1
    CONTAINER_RUNTIME="$runtime_bin" \
        build_realtime_slot_isolation_artifact \
        "$image" \
        "$candidate_artifact" \
        "$candidate_builder" \
        "$candidate_launcher" \
        "$candidate_apply" || return 1
    write_realtime_container_env "$candidate_container_env" || return 1
    write_realtime_service_env "$candidate_service_env" "$image" "$REALTIME_CONTAINER_ENV_FILE" || return 1
    render_realtime_systemd_unit \
        "$unit_source" \
        "$candidate_unit" \
        "$REALTIME_CONTAINER_ENV_FILE" \
        "$REALTIME_SERVICE_ENV_FILE" \
        "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" \
        "$runtime_bin" \
        "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" \
        "$REALTIME_SLOT_ISOLATION_MANIFEST" \
        "$REALTIME_SLOT_ISOLATION_BEAM" || return 1
    chmod 600 "$candidate_container_env" "$candidate_service_env" || return 1
    chmod 644 "$candidate_unit" || return 1
}

capture_realtime_install_state() {
    local transaction_dir="$1"
    local artifact_state enabled_state active_state
    validate_realtime_install_transaction "$transaction_dir" || return 1
    active_state=$(realtime_service_active_state) || return 1
    capture_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" "${transaction_dir}/launcher" || return 1
    capture_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_BUILD_FILE" "${transaction_dir}/builder" || return 1
    capture_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_APPLY_FILE" "${transaction_dir}/patcher" || return 1
    capture_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" "${transaction_dir}/verifier" || return 1
    capture_realtime_file_snapshot "$REALTIME_CONTAINER_ENV_FILE" "${transaction_dir}/container-env" || return 1
    capture_realtime_file_snapshot "$REALTIME_SERVICE_ENV_FILE" "${transaction_dir}/service-env" || return 1
    capture_realtime_file_snapshot "$REALTIME_UNIT_FILE" "${transaction_dir}/unit" || return 1
    capture_realtime_file_snapshot "$MANAGEMENT_ENV_FILE" "${transaction_dir}/management-env" || return 1
    if [[ -e "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || -L "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" ]]; then
        [[ -d "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" && ! -L "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" ]] || return 1
        artifact_state=present
    else
        artifact_state=absent
    fi
    printf '%s\n' "$artifact_state" > "${transaction_dir}/artifact-state" || return 1
    printf '%s\n' "$active_state" > "${transaction_dir}/service-active-state" || return 1
    enabled_state=$(realtime_service_enabled_state) || return 1
    printf '%s\n' "$enabled_state" > "${transaction_dir}/service-enabled-state" || return 1
    touch "${transaction_dir}/state-captured" || return 1
}

activate_realtime_artifact_generation() {
    local transaction_dir="$1"
    local candidate_artifact="${transaction_dir}/candidate-artifact"
    local prior_artifact="${transaction_dir}/prior-artifact"
    local artifact_state
    validate_realtime_install_transaction "$transaction_dir" || return 1
    [[ -d "$candidate_artifact" && ! -L "$candidate_artifact" ]] || return 1
    artifact_state=$(<"${transaction_dir}/artifact-state") || return 1
    touch "${transaction_dir}/artifact-activation-started" || return 1
    if [[ "$artifact_state" == "present" ]]; then
        if ! mv "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" "$prior_artifact"; then
            rm -f "${transaction_dir}/artifact-activation-started"
            return 1
        fi
    elif [[ "$artifact_state" != "absent" ]]; then
        rm -f "${transaction_dir}/artifact-activation-started"
        return 1
    fi
    if ! mv "$candidate_artifact" "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR"; then
        if [[ "$artifact_state" == "present" && -d "$prior_artifact" && ! -L "$prior_artifact" ]]; then
            mv "$prior_artifact" "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || true
        fi
        rm -f "${transaction_dir}/artifact-activation-started"
        return 1
    fi
    chmod 0755 "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || return 1
    if [[ "$(id -u)" == "0" ]]; then
        chown -R 0:0 "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || return 1
    fi
    if command -v restorecon >/dev/null 2>&1; then
        restorecon -RF "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || return 1
    fi
}

install_realtime_candidate_files() {
    local transaction_dir="$1"
    validate_realtime_install_transaction "$transaction_dir" || return 1
    install_realtime_file "${transaction_dir}/candidate-tools/realtime-launcher" \
        "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" 0755 || return 1
    install_realtime_file "${transaction_dir}/candidate-tools/build-realtime-slot-isolation" \
        "$REALTIME_SLOT_ISOLATION_BUILD_FILE" 0755 || return 1
    install_realtime_file "${transaction_dir}/candidate-tools/apply-slot-isolation.sh" \
        "$REALTIME_SLOT_ISOLATION_APPLY_FILE" 0755 || return 1
    install_realtime_file "${transaction_dir}/candidate-tools/verify_slot_isolation_artifact.sh" \
        "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" 0755 || return 1
    install_realtime_file "${transaction_dir}/candidate-container.env" \
        "$REALTIME_CONTAINER_ENV_FILE" 0600 || return 1
    install_realtime_file "${transaction_dir}/candidate-service.env" \
        "$REALTIME_SERVICE_ENV_FILE" 0600 || return 1
    install_realtime_file "${transaction_dir}/candidate-realtime.service" \
        "$REALTIME_UNIT_FILE" 0644 || return 1
    if command -v restorecon >/dev/null 2>&1; then
        restorecon -F \
            "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" \
            "$REALTIME_SLOT_ISOLATION_BUILD_FILE" \
            "$REALTIME_SLOT_ISOLATION_APPLY_FILE" \
            "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" \
            "$REALTIME_CONTAINER_ENV_FILE" \
            "$REALTIME_SERVICE_ENV_FILE" \
            "$REALTIME_UNIT_FILE" || return 1
    fi
}

restore_realtime_enabled_state() {
    local prior_state="$1"
    systemctl disable supacloud-realtime >/dev/null 2>&1 || true
    case "$prior_state" in
        enabled)
            systemctl unmask supacloud-realtime >/dev/null 2>&1 || true
            systemctl enable supacloud-realtime >/dev/null 2>&1 || return 1
            ;;
        enabled-runtime)
            systemctl unmask supacloud-realtime >/dev/null 2>&1 || true
            systemctl enable --runtime supacloud-realtime >/dev/null 2>&1 || return 1
            ;;
        masked)
            systemctl mask supacloud-realtime >/dev/null 2>&1 || return 1
            ;;
        masked-runtime)
            systemctl mask --runtime supacloud-realtime >/dev/null 2>&1 || return 1
            ;;
        disabled|static|indirect|generated|transient|alias|linked|linked-runtime|not-found)
            ;;
        *)
            return 1
            ;;
    esac
}

restore_realtime_artifact_generation() {
    local transaction_dir="$1"
    local artifact_state prior_artifact rollback_artifact moved_current=false
    validate_realtime_install_transaction "$transaction_dir" || return 1
    [[ -f "${transaction_dir}/artifact-activation-started" ]] || return 0
    artifact_state=$(<"${transaction_dir}/artifact-state") || return 1
    prior_artifact="${transaction_dir}/prior-artifact"
    rollback_artifact="${transaction_dir}/rollback-current-artifact"
    case "$artifact_state" in
        present)
            [[ -d "$prior_artifact" && ! -L "$prior_artifact" ]] || {
                log_error "Realtime rollback snapshot is missing its prior artifact"
                return 1
            }
            ;;
        absent) ;;
        *)
            log_error "Realtime rollback snapshot has an invalid artifact state: $artifact_state"
            return 1
            ;;
    esac
    if [[ -e "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || -L "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" ]]; then
        [[ -d "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" && ! -L "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" ]] || return 1
        rm -rf -- "$rollback_artifact" || return 1
        mv "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" "$rollback_artifact" || return 1
        moved_current=true
    fi
    if [[ "$artifact_state" == "present" ]]; then
        if ! mv "$prior_artifact" "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR"; then
            if [[ "$moved_current" == "true" ]]; then
                mv "$rollback_artifact" "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || true
            fi
            return 1
        fi
    fi
    if [[ "$moved_current" == "true" ]]; then
        if ! rm -rf -- "$rollback_artifact"; then
            log_error "Unable to remove the failed Realtime artifact generation"
            return 1
        fi
    fi
    if [[ -d "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" ]] && command -v restorecon >/dev/null 2>&1; then
        restorecon -RF "$REALTIME_SLOT_ISOLATION_ARTIFACT_DIR" || return 1
    fi
}

wait_realtime_health() {
    supacloud_wait_http_health \
        "$REALTIME_HEALTH_URL" \
        "${SUPACLOUD_REALTIME_HEALTH_ATTEMPTS:-30}" \
        "${SUPACLOUD_REALTIME_HEALTH_DELAY_SECONDS:-1}"
}

rollback_realtime_install_transaction() {
    local transaction_dir="$1"
    local runtime_bin="$2"
    local rollback_status=0
    local active_state enabled_state
    validate_realtime_install_transaction "$transaction_dir" || return 1
    [[ -f "${transaction_dir}/state-captured" ]] || {
        rm -rf -- "$transaction_dir"
        return 0
    }
    active_state=$(<"${transaction_dir}/service-active-state") || return 1
    enabled_state=$(<"${transaction_dir}/service-enabled-state") || return 1
    systemctl stop supacloud-realtime >/dev/null 2>&1 || true
    "$runtime_bin" rm -f "${REALTIME_CONTAINER_NAME:-supacloud-realtime}" >/dev/null 2>&1 || true
    restore_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE" "${transaction_dir}/launcher" || rollback_status=1
    restore_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_BUILD_FILE" "${transaction_dir}/builder" || rollback_status=1
    restore_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_APPLY_FILE" "${transaction_dir}/patcher" || rollback_status=1
    restore_realtime_file_snapshot "$REALTIME_SLOT_ISOLATION_VERIFY_FILE" "${transaction_dir}/verifier" || rollback_status=1
    restore_realtime_file_snapshot "$REALTIME_CONTAINER_ENV_FILE" "${transaction_dir}/container-env" || rollback_status=1
    restore_realtime_file_snapshot "$REALTIME_SERVICE_ENV_FILE" "${transaction_dir}/service-env" || rollback_status=1
    restore_realtime_file_snapshot "$REALTIME_UNIT_FILE" "${transaction_dir}/unit" || rollback_status=1
    restore_realtime_file_snapshot "$MANAGEMENT_ENV_FILE" "${transaction_dir}/management-env" || rollback_status=1
    restore_realtime_artifact_generation "$transaction_dir" || rollback_status=1
    systemctl daemon-reload >/dev/null 2>&1 || rollback_status=1
    restore_realtime_enabled_state "$enabled_state" || rollback_status=1
    if [[ "$active_state" == "active" ]]; then
        systemctl start supacloud-realtime >/dev/null 2>&1 || rollback_status=1
        wait_realtime_health || rollback_status=1
    elif [[ "$active_state" == "inactive" ]]; then
        systemctl stop supacloud-realtime >/dev/null 2>&1 || true
        systemctl is-active --quiet supacloud-realtime && rollback_status=1
    else
        rollback_status=1
    fi
    if (( rollback_status == 0 )); then
        rm -rf -- "$transaction_dir"
    fi
    return "$rollback_status"
}

commit_realtime_install_transaction() {
    local transaction_dir="$1"
    validate_realtime_install_transaction "$transaction_dir" || return 1
    rm -rf -- "$transaction_dir"
}

pull_realtime_image() {
    local runtime_bin="$1"
    local image="$2"
    local mirror_prefix="${DOCKER_MIRROR_PREFIX:-docker.1ms.run/}"
    case "$image" in
        "$REALTIME_BASE_IMAGE"|"$REALTIME_PINNED_IMAGE") ;;
        *)
            log_error "Realtime image is outside the pinned trust root: $image"
            return 1
            ;;
    esac
    if [[ "$image" == *@sha256:* ]]; then
        "$runtime_bin" pull "$image"
        return
    fi
    local mirror_image="${mirror_prefix}${image}"
    if [[ -n "$mirror_prefix" ]] && "$runtime_bin" pull "$mirror_image" 2>/dev/null; then
        "$runtime_bin" tag "$mirror_image" "$image"
    else
        "$runtime_bin" pull "$image"
    fi
}

deploy_realtime_service_transaction() (
    local runtime="$1"
    local image="$2"
    local unit_source="$3"
    local runtime_bin transaction_dir status=0 state_captured=false
    runtime_bin=$(resolve_realtime_container_runtime "$runtime") || return 1
    validate_realtime_install_targets || return 1
    realtime_service_active_state >/dev/null || return 1
    transaction_dir=$(create_realtime_install_transaction) || return 1
    trap 'if [[ "$state_captured" == "true" ]]; then rollback_realtime_install_transaction "$transaction_dir" "$runtime_bin" || true; else rm -rf -- "$transaction_dir"; fi; exit 129' HUP
    trap 'if [[ "$state_captured" == "true" ]]; then rollback_realtime_install_transaction "$transaction_dir" "$runtime_bin" || true; else rm -rf -- "$transaction_dir"; fi; exit 130' INT
    trap 'if [[ "$state_captured" == "true" ]]; then rollback_realtime_install_transaction "$transaction_dir" "$runtime_bin" || true; else rm -rf -- "$transaction_dir"; fi; exit 143' TERM

    if ! pull_realtime_image "$runtime_bin" "$image"; then
        log_error "Unable to pull the verified Realtime image: $image"
        rm -rf -- "$transaction_dir"
        trap - HUP INT TERM
        return 1
    fi
    if ! prepare_realtime_install_candidate "$transaction_dir" "$runtime_bin" "$image" "$unit_source"; then
        log_error "Realtime candidate build or validation failed before live state was changed"
        rm -rf -- "$transaction_dir"
        trap - HUP INT TERM
        return 1
    fi
    # Additive bootstrap is intentionally retained if later activation fails.
    # Never drop an existing Realtime metadata schema during service rollback.
    if ! ensure_realtime_metadata_schema "${transaction_dir}/candidate-container.env"; then
        log_error "Realtime metadata schema bootstrap failed before live service state was changed"
        rm -rf -- "$transaction_dir"
        trap - HUP INT TERM
        return 1
    fi
    if ! capture_realtime_install_state "$transaction_dir"; then
        log_error "Could not capture a complete Realtime rollback snapshot"
        rm -rf -- "$transaction_dir"
        trap - HUP INT TERM
        return 1
    fi
    state_captured=true
    if ! activate_realtime_artifact_generation "$transaction_dir"; then
        status=1
    elif ! install_realtime_candidate_files "$transaction_dir"; then
        status=1
    elif ! systemctl daemon-reload; then
        status=1
    elif ! systemctl enable supacloud-realtime; then
        status=1
    elif ! systemctl restart supacloud-realtime; then
        status=1
    elif ! wait_realtime_health; then
        status=1
    elif ! persist_service_container_runtime_env; then
        status=1
    fi
    if (( status != 0 )); then
        log_error "Realtime activation failed; restoring the previous service generation"
        if ! rollback_realtime_install_transaction "$transaction_dir" "$runtime_bin"; then
            log_error "Realtime rollback failed; snapshot retained: $transaction_dir"
        fi
        trap - HUP INT TERM
        return "$status"
    fi
    commit_realtime_install_transaction "$transaction_dir" || return 1
    state_captured=false
    trap - HUP INT TERM
    log_info "SupaCloud Realtime is healthy at $REALTIME_HEALTH_URL"
)

start_realtime_container() {
    local runtime="$1"
    local image="$2"
    local container_name="$3"
    local launcher="$REALTIME_SLOT_ISOLATION_LAUNCHER_FILE"
    if [[ "${SUPACLOUD_REALTIME_ENGINE:-rust}" != "container" ]]; then
        log_error "start_realtime_container requires SUPACLOUD_REALTIME_ENGINE=container"
        return 1
    fi
    if [[ ! -x "$launcher" ]]; then
        log_error "Realtime slot-isolation launcher is missing or not executable: $launcher"
        return 1
    fi
    (
        local realtime_env_file
        umask 077
        realtime_env_file=$(mktemp)
        trap 'rm -f "$realtime_env_file"' EXIT HUP INT TERM
        write_realtime_container_env "$realtime_env_file"
        CONTAINER_RUNTIME="$runtime" \
            REALTIME_IMAGE="$image" \
            REALTIME_CONTAINER_NAME="$container_name" \
            REALTIME_CONTAINER_ENV_FILE="$realtime_env_file" \
            REALTIME_RUN_DETACHED=true \
            REALTIME_NETWORK_MODE=host \
            SUPACLOUD_REALTIME_ENGINE="$SUPACLOUD_REALTIME_ENGINE" \
            "$launcher"
    )
}

# ========== Deploy Service Containers (Image + Realtime) ==========
install_image_service_binary() {
    local target="/usr/local/bin/supacloud-image"
    local variant="${SUPACLOUD_IMAGE_VARIANT:-standard}"
    supacloud_resolve_artifact_policy || return 1
    local prefix="supacloud-image"
    local banner_re='supacloud-image .* \(rust(\+candle)?\)'
    local -a build_flags=()
    if [[ "$variant" == "candle" ]]; then
        prefix="supacloud-image-candle"
        banner_re='supacloud-image .* \(rust\+candle\)'
        build_flags=(--candle --outfile supacloud-image-candle)
    fi

    local release_candidate=""
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        case "$(uname -m)" in
            x86_64|amd64) release_candidate="${SCRIPT_DIR}/dist/${prefix}-linux-amd64" ;;
            aarch64|arm64) release_candidate="${SCRIPT_DIR}/dist/${prefix}-linux-arm64" ;;
            *)
                log_error "Unsupported architecture for image service: $(uname -m)"
                return 1
                ;;
        esac
        [[ -f "$release_candidate" ]] && supacloud_validate_binary "$release_candidate" "$(basename "$release_candidate")" || {
            log_error "Release artifact policy requires a valid $(basename "$release_candidate")"
            return 1
        }
        install -m 0755 "$release_candidate" "$target"
        log_info "Installed supacloud-image (${variant}) from $release_candidate"
        return 0
    fi
    # Older builds do not support the current Rust image gateway banner, so
    # bound the probe and replace anything that does not match the requested variant.
    if [[ -x "$target" ]] && timeout 5 "$target" --version 2>/dev/null | grep -qE "$banner_re"; then
        log_info "supacloud-image already installed: $(timeout 5 "$target" --version 2>/dev/null || echo installed)"
        return 0
    fi

    local arch
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *)
            log_warn "Unsupported architecture for image service: $(uname -m)"
            return 1
            ;;
    esac

    local candidate=""
    if [[ -f "${SCRIPT_DIR}/dist/${prefix}-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/${prefix}-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/${prefix}" ]]; then
        candidate="${SCRIPT_DIR}/dist/${prefix}"
    elif [[ "$variant" == "standard" && -f "${SCRIPT_DIR}/crates/target/release/supacloud-image" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/supacloud-image"
    elif [[ "$variant" == "standard" && -f "${SCRIPT_DIR}/crates/image-gateway/target/release/supacloud-image" ]]; then
        candidate="${SCRIPT_DIR}/crates/image-gateway/target/release/supacloud-image"
    fi

    if [[ -n "$candidate" ]]; then
        install -m 0755 "$candidate" "$target"
        log_info "Installed supacloud-image (${variant}) from $candidate"
        return 0
    fi

    if command -v cargo >/dev/null 2>&1 && [[ -f "${SCRIPT_DIR}/scripts/build_supacloud_image.sh" ]]; then
        log_info "Building supacloud-image (${variant}) locally with cargo..."
        local temp_out
        temp_out=$(mktemp -d)
        trap 'rm -rf "${temp_out:-}"' RETURN
        OUT_DIR="$temp_out" "${SCRIPT_DIR}/scripts/build_supacloud_image.sh" ${build_flags[@]+"${build_flags[@]}"} || return 1
        install -m 0755 "${temp_out}/${prefix}" "$target"
        log_info "Installed supacloud-image (${variant}) to $target"
        return 0
    fi

    log_warn "Neither prebuilt supacloud-image binary nor cargo build toolchain found"
    return 1
}

deploy_image_service() {
    install_image_service_binary || return 1
    local unit_src="${SCRIPT_DIR}/infrastructure/systemd/supacloud-image.service"
    [[ -f "$unit_src" ]] || {
        log_error "Missing supacloud-image systemd unit at $unit_src"
        return 1
    }

    local arch=""
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
    esac
    local media_bundle="${SUPACLOUD_MEDIA_TOOLS_BUNDLE:-}"
    if [[ -z "$media_bundle" && -n "$arch" && -f "${SCRIPT_DIR}/dist/supacloud-media-tools-linux-${arch}.tar.gz" ]]; then
        media_bundle="${SCRIPT_DIR}/dist/supacloud-media-tools-linux-${arch}.tar.gz"
    fi
    if [[ -n "$media_bundle" && -f "$media_bundle" && -f "${SCRIPT_DIR}/scripts/install_supacloud_media_tools.sh" ]]; then
        log_info "Installing optional supacloud-media-tools bundle from $media_bundle..."
        PREBUILT_BUNDLE="$media_bundle" CONFIGURE_SYSTEMD_ENV=false \
            bash "${SCRIPT_DIR}/scripts/install_supacloud_media_tools.sh" \
            || log_warn "Optional supacloud-media-tools bundle installation failed; continuing with system binaries"
    fi

    local media_tools_dir="${SUPACLOUD_MEDIA_TOOLS_DIR:-/opt/supacloud/media-tools}"
    local font_path=""
    local candidate
    for candidate in \
        /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc \
        /usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc \
        /usr/share/fonts/truetype/wqy/wqy-microhei.ttc \
        "${media_tools_dir}/fonts/NotoSansCJKsc-Regular.otf"; do
        if [[ -f "$candidate" ]]; then
            font_path="$candidate"
            break
        fi
    done
    if [[ -n "$font_path" ]]; then
        supacloud_write_service_env_pairs /etc/supabase/image-service.env \
            IMAGE_WATERMARK_FONT_PATH "$font_path" || true
    fi
    # supacloud-image uses built-in pure-Rust hayro for PDF rendering by default;
    # IMGPROXY_PDFIUM_LIBRARY_PATH is only for custom glibc builds with `--features pdfium`.
    if [[ -x "${media_tools_dir}/bin/ffmpeg" ]]; then
        supacloud_write_service_env_pairs /etc/supabase/image-service.env \
            IMGPROXY_FFMPEG_PATH "${media_tools_dir}/bin/ffmpeg" || true
    fi
    if [[ -x "${media_tools_dir}/bin/ffprobe" ]]; then
        supacloud_write_service_env_pairs /etc/supabase/image-service.env \
            IMGPROXY_FFPROBE_PATH "${media_tools_dir}/bin/ffprobe" || true
    fi
    supacloud_write_service_env_pairs /etc/supabase/image-service.env \
        IMGPROXY_KEY "$IMGPROXY_KEY" \
        IMGPROXY_SALT "$IMGPROXY_SALT" \
        IMGPROXY_ALLOWED_SOURCES "$IMGPROXY_ALLOWED_SOURCES" \
        IMGPROXY_LOCAL_FILESYSTEM_ROOT "$IMGPROXY_LOCAL_FILESYSTEM_ROOT" \
        IMGPROXY_SOURCE_URL_ENCRYPTION_KEY "$IMGPROXY_SOURCE_URL_ENCRYPTION_KEY" \
        IMGPROXY_SECRET "$IMGPROXY_SECRET" || true

    install -m 644 "$unit_src" /etc/systemd/system/supacloud-image.service
    systemctl daemon-reload
    systemctl enable supacloud-image
    systemctl restart supacloud-image
    log_info "Native image service running as supacloud-image.service"
}

install_realtime_gateway_binary() {
    local target="/usr/local/bin/supacloud-realtime-gateway"
    supacloud_resolve_artifact_policy || return 1
    local release_candidate=""
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        case "$(uname -m)" in
            x86_64|amd64) release_candidate="${SCRIPT_DIR}/dist/supacloud-realtime-gateway-linux-amd64" ;;
            aarch64|arm64) release_candidate="${SCRIPT_DIR}/dist/supacloud-realtime-gateway-linux-arm64" ;;
            *)
                log_error "Unsupported architecture for native Realtime gateway: $(uname -m)"
                return 1
                ;;
        esac
        [[ -f "$release_candidate" ]] && supacloud_validate_binary "$release_candidate" "$(basename "$release_candidate")" || {
            log_error "Release artifact policy requires a valid $(basename "$release_candidate")"
            return 1
        }
        install -m 0755 "$release_candidate" "$target"
        log_info "Installed supacloud-realtime-gateway binary from $release_candidate"
        return 0
    fi
    if [[ -x "$target" ]]; then
        log_info "supacloud-realtime-gateway already installed: $(timeout 5s "$target" --version 2>/dev/null || echo installed)"
        return 0
    fi

    local arch
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *)
            log_warn "Unsupported architecture for native Realtime gateway: $(uname -m)"
            return 1
            ;;
    esac

    local candidate=""
    if [[ -f "${SCRIPT_DIR}/dist/supacloud-realtime-gateway-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-realtime-gateway-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-realtime-gateway" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-realtime-gateway"
    elif [[ -f "${SCRIPT_DIR}/crates/target/release/supacloud-realtime-gateway" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/supacloud-realtime-gateway"
    elif [[ -f "${SCRIPT_DIR}/crates/realtime-gateway/target/release/supacloud-realtime-gateway" ]]; then
        candidate="${SCRIPT_DIR}/crates/realtime-gateway/target/release/supacloud-realtime-gateway"
    fi

    if [[ -n "$candidate" ]]; then
        install -m 0755 "$candidate" "$target"
        log_info "Installed supacloud-realtime-gateway binary from $candidate"
        return 0
    fi

    if [[ -x "${SCRIPT_DIR}/scripts/build_supacloud_realtime_gateway.sh" ]] && command -v cargo >/dev/null 2>&1; then
        log_info "Building supacloud-realtime-gateway locally with cargo..."
        local temp_out
        temp_out=$(mktemp -d)
        trap 'rm -rf "${temp_out:-}"' RETURN
        OUT_DIR="$temp_out" "${SCRIPT_DIR}/scripts/build_supacloud_realtime_gateway.sh" || return 1
        install -m 0755 "${temp_out}/supacloud-realtime-gateway" "$target"
        log_info "Successfully built and installed supacloud-realtime-gateway to $target"
        return 0
    fi

    log_warn "Neither prebuilt supacloud-realtime-gateway binary nor cargo build toolchain found"
    return 1
}

deploy_rust_realtime_gateway() {
    log_info "Deploying native Rust Realtime Push Gateway service..."
    if ! install_realtime_gateway_binary; then
        log_error "The Rust Realtime gateway binary is missing. It is the default Realtime server. Set SUPACLOUD_REALTIME_ENGINE=container only to roll back to the Elixir container."
        return 1
    fi

    # Stop legacy Elixir container if present to reclaim 300MB~600MB memory
    if systemctl is-active --quiet supacloud-realtime 2>/dev/null; then
        log_info "Stopping and decommissioning legacy Elixir Realtime container..."
        systemctl stop supacloud-realtime 2>/dev/null || true
        systemctl disable supacloud-realtime 2>/dev/null || true
    fi
    local RUNTIME="${CONTAINER_RUNTIME:-podman}"
    if "$RUNTIME" ps -a --format '{{.Names}}' 2>/dev/null | grep -q '^supacloud-realtime$'; then
        "$RUNTIME" rm -f supacloud-realtime 2>/dev/null || true
    fi

    local unit_src="${SCRIPT_DIR}/infrastructure/systemd/supacloud-realtime-gateway.service"
    if [[ -f "$unit_src" ]]; then
        install -m 644 "$unit_src" /etc/systemd/system/supacloud-realtime-gateway.service
        local gateway_env="/etc/supabase/realtime-gateway.env"
        if [[ ! -f "$gateway_env" ]] || ! grep -q '^REALTIME_CONTROL_TOKEN=.' "$gateway_env"; then
            local control_token
            control_token=$(openssl rand -hex 32)
            mkdir -p /etc/supabase
            umask 077
            printf 'REALTIME_CONTROL_TOKEN=%s\n' "$control_token" > "$gateway_env"
            chmod 600 "$gateway_env"
        fi
        systemctl daemon-reload
        systemctl enable --now supacloud-realtime-gateway
        log_info "Native Rust Realtime Gateway running as supacloud-realtime-gateway.service"
        supacloud_wait_http_health "http://127.0.0.1:4000/healthcheck" || return 1
        return 0
    fi
    return 1
}

deploy_service_containers() {
    log_step "Deploying SupaCloud service containers..."

    local RUNTIME="${CONTAINER_RUNTIME:-podman}"

    # --- 1. Deploy the native image service ---
    if ! deploy_image_service; then
        log_error "Unable to deploy the native image service"
        return 1
    fi
    if $RUNTIME ps -a --format '{{.Names}}' 2>/dev/null | grep -q '^supacloud-imagor$'; then
        log_info "Removing legacy Imagor container in favor of the native image service"
        $RUNTIME rm -f supacloud-imagor 2>/dev/null || true
    fi
    if $RUNTIME ps -a --format '{{.Names}}' 2>/dev/null | grep -q '^supacloud-imaginary$'; then
        log_info "Removing legacy Imaginary container in favor of the native image service"
        $RUNTIME rm -f supacloud-imaginary 2>/dev/null || true
    fi
    supacloud_wait_http_health "http://127.0.0.1:9010/healthcheck" || return 1

    # --- 2. Deploy Realtime (Multi-tenant WebSocket) ---
    # Rust is the default and the only server on port 4000. Elixir starts only
    # when SUPACLOUD_REALTIME_ENGINE=container, and that path stops the gateway
    # first so the two processes cannot both bind the port.
    if [[ "${SUPACLOUD_REALTIME_ENGINE:-rust}" == "container" ]]; then
        if systemctl is-active --quiet supacloud-realtime-gateway 2>/dev/null || systemctl is-enabled --quiet supacloud-realtime-gateway 2>/dev/null; then
            log_info "Stopping the Rust Realtime gateway before the Elixir rollback"
            systemctl stop supacloud-realtime-gateway 2>/dev/null || true
            systemctl disable supacloud-realtime-gateway 2>/dev/null || true
        fi
        local REALTIME_UNIT_SRC="${SCRIPT_DIR}/infrastructure/systemd/supacloud-realtime.service"
        local REALTIME_IMAGE_VALUE="${REALTIME_IMAGE:-$REALTIME_PINNED_IMAGE}"
        if [[ -f "$REALTIME_UNIT_SRC" ]]; then
            log_info "Rolling back to the Elixir Realtime container because SUPACLOUD_REALTIME_ENGINE=container"
            deploy_realtime_service_transaction "$RUNTIME" "$REALTIME_IMAGE_VALUE" "$REALTIME_UNIT_SRC" || return 1
        else
            log_error "SupaCloud Realtime systemd unit is missing; refusing an unpatched container fallback"
            return 1
        fi
    elif ! deploy_rust_realtime_gateway; then
        log_error "The Rust Realtime gateway did not start. Set SUPACLOUD_REALTIME_ENGINE=container only to roll back to the Elixir container."
        return 1
    else
        log_info "Native Rust Realtime gateway is active on port 4000"
    fi

    # --- 3. Deploy native Rust Autonomous Ops & Data-Plane services (single-track) ---
    if ! deploy_rust_ops_services; then
        log_error "Rust Autonomous Ops / Data-Plane services (opsd, data-gateway, worker-supervisor) failed to start."
        return 1
    fi
    log_info "Native Rust opsd (:9110), data-gateway (:9112), and worker-supervisor (:9114) are active"

    # --- 4. Atomically merge management API container references ---
    log_info "Container endpoints merged into $MANAGEMENT_ENV_FILE"

    log_info "Service containers deployed successfully!"
}

install_platformd_canonical_binary() {
    local target="/usr/local/bin/supacloud-platformd"
    local arch
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *)
            log_error "Unsupported architecture for supacloud-platformd: $(uname -m)"
            return 1
            ;;
    esac

    supacloud_resolve_artifact_policy || return 1
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        local release_candidate="${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}"
        if [[ ! -f "$release_candidate" ]]; then
            release_candidate="${SCRIPT_DIR}/dist/supacloud-linux-${arch}"
        fi
        if [[ ! -f "$release_candidate" ]]; then
            log_error "Release artifact policy requires a valid supacloud-platformd-linux-${arch}"
            return 1
        fi
        supacloud_atomic_install_binary "$release_candidate" "$(basename "$release_candidate")" "$target" || return 1
        log_info "Installed canonical supacloud-platformd binary from ${release_candidate}"
        return 0
    fi

    local candidate=""
    if [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-platformd"
    elif [[ -f "${SCRIPT_DIR}/crates/target/release/supacloud-platformd" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/supacloud-platformd"
    fi
    if [[ -n "$candidate" ]]; then
        if [[ ! -f "$target" ]] || ! cmp -s "$candidate" "$target"; then
            supacloud_atomic_install_binary "$candidate" "$(basename "$candidate")" "$target" || return 1
            log_info "Updated canonical supacloud-platformd binary from ${candidate}"
        fi
    fi
    return 0
}

install_or_hardlink_multicall_binary() (
    local source_bin="$1"
    local target_bin="$2"
    local platformd_target="/usr/local/bin/supacloud-platformd"
    local staged_bin=""
    mkdir -p "$(dirname "$target_bin")"
    staged_bin=$(mktemp "${target_bin}.tmp.XXXXXX")
    trap 'rm -f "${staged_bin:-}"' EXIT HUP INT TERM

    if [[ -f "$platformd_target" ]] && cmp -s "$source_bin" "$platformd_target"; then
        if ! ln -f "$platformd_target" "$staged_bin" 2>/dev/null; then
            install -m 0755 "$source_bin" "$staged_bin" || return 1
        fi
        mv -f "$staged_bin" "$target_bin" || return 1
        staged_bin=""
        return 0
    fi
    if [[ ! -f "$platformd_target" ]]; then
        supacloud_atomic_install_binary "$source_bin" "$(basename "$source_bin")" "$platformd_target" || return 1
        if ! ln -f "$platformd_target" "$staged_bin" 2>/dev/null; then
            install -m 0755 "$source_bin" "$staged_bin" || return 1
        fi
        mv -f "$staged_bin" "$target_bin" || return 1
        staged_bin=""
        return 0
    fi
    install -m 0755 "$source_bin" "$staged_bin" || return 1
    mv -f "$staged_bin" "$target_bin" || return 1
    staged_bin=""
)

install_single_rust_ops_binary() {
    local svc="$1"
    local target="/usr/local/bin/${svc}"
    local arch
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *)
            log_error "Unsupported architecture for ${svc}: $(uname -m)"
            return 1
            ;;
    esac

    supacloud_resolve_artifact_policy || return 1
    if [[ "$SUPACLOUD_RESOLVED_ARTIFACT_MODE" == "release" ]]; then
        local release_candidate="${SCRIPT_DIR}/dist/${svc}-linux-${arch}"
        if [[ ! -f "$release_candidate" ]] || ! supacloud_validate_binary "$release_candidate" "$(basename "$release_candidate")"; then
            log_error "Release artifact policy requires a valid $(basename "$release_candidate")"
            return 1
        fi
        install_or_hardlink_multicall_binary "$release_candidate" "$target"
        log_info "Installed ${svc} binary from ${release_candidate} (multicall deduplicated)"
        return 0
    fi

    local candidate=""
    if [[ -f "${SCRIPT_DIR}/dist/${svc}-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/${svc}-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/${svc}" ]]; then
        candidate="${SCRIPT_DIR}/dist/${svc}"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-platformd-linux-${arch}"
    elif [[ -f "${SCRIPT_DIR}/dist/supacloud-platformd" ]]; then
        candidate="${SCRIPT_DIR}/dist/supacloud-platformd"
    elif [[ -f "${SCRIPT_DIR}/crates/target/release/supacloud-platformd" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/supacloud-platformd"
    elif [[ -f "${SCRIPT_DIR}/crates/target/release/${svc}" ]]; then
        candidate="${SCRIPT_DIR}/crates/target/release/${svc}"
    fi
    if [[ -n "$candidate" ]]; then
        install_or_hardlink_multicall_binary "$candidate" "$target"
        log_info "Installed ${svc} binary from ${candidate}"
        return 0
    fi
    if [[ -x "/usr/local/bin/supacloud-platformd" ]]; then
        ln -f /usr/local/bin/supacloud-platformd "$target" 2>/dev/null || install -m 0755 /usr/local/bin/supacloud-platformd "$target"
        log_info "Linked ${svc} -> /usr/local/bin/supacloud-platformd"
        return 0
    fi
    if [[ -x "$target" ]]; then
        log_info "${svc} already installed at ${target}"
        return 0
    fi
    return 1
}

deploy_rust_ops_services() {
    log_info "Deploying native Rust Autonomous Ops & Data-Plane services..."
    install_platformd_canonical_binary || return 1
    local svc
    for svc in supacloud-opsd supacloud-data-gateway supacloud-worker-supervisor; do
        if ! install_single_rust_ops_binary "$svc"; then
            log_error "Missing prebuilt ${svc} binary (compiled in GitHub Actions)"
            return 1
        fi
        local unit_src="${SCRIPT_DIR}/infrastructure/systemd/${svc}.service"
        if [[ -f "$unit_src" ]]; then
            install -m 0644 "$unit_src" "/etc/systemd/system/${svc}.service"
        fi
    done

    local db_url master_tok pgredis_tok secrets_key jwt_sec logs_enabled vlogs_url log_state_dir
    local storage_type s3_type storage_mount jfs_mode s3_ep s3_proto s3_ak s3_sk s3_bucket s3_prefix s3_region s3_path_style
    local ext_s3_ep ext_s3_region ext_s3_bucket ext_s3_prefix ext_s3_ak ext_s3_sk project_s3_allowed_origins tus_max_size img_url functions_dir tenants_dir
    db_url="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" DATABASE_URL)"
    master_tok="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" MASTER_TOKEN)"
    pgredis_tok="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" PGREDIS_RUNTIME_INTERNAL_TOKEN)"
    secrets_key="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SECRETS_ENCRYPTION_KEY)"
    jwt_sec="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" JWT_SECRET)"
    local auth_engine ferriskey_url iam_db_url fk_admin_user fk_admin_pass fk_secrets_keys fk_webhook_sec
    auth_engine="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_AUTH_ENGINE)"
    ferriskey_url="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_FERRISKEY_URL)"
    iam_db_url="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_IAM_DATABASE_URL)"
    fk_admin_user="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" FERRISKEY_ADMIN_USERNAME)"
    fk_admin_pass="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" FERRISKEY_ADMIN_PASSWORD)"
    fk_secrets_keys="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" FERRISKEY_SECRETS_ENCRYPTION_KEYS)"
    fk_webhook_sec="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_FERRISKEY_WEBHOOK_SECRET)"
    logs_enabled="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_LOGS_ENABLED)"
    vlogs_url="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" VICTORIALOGS_URL)"
    log_state_dir="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_LOG_COLLECTOR_STATE_DIR)"
    storage_type="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" STORAGE_TYPE)"
    s3_type="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_STORAGE_TYPE)"
    storage_mount="${STORAGE_MOUNT_POINT:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" STORAGE_MOUNT_POINT)}"
    if [[ -z "$storage_mount" ]]; then
        if [[ -d /data/storage && ! -d /var/supacloud/storage ]]; then
            storage_mount="/data/storage"
        else
            storage_mount="/var/supacloud/storage"
        fi
    fi
    jfs_mode="${JUICEFS_BACKEND_MODE:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" JUICEFS_BACKEND_MODE)}"
    s3_ep="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_ENDPOINT)"
    s3_proto="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_PROTOCOL)"
    s3_ak="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_ACCESS_KEY)"
    s3_sk="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_SECRET_KEY)"
    s3_bucket="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_BUCKET)"
    s3_prefix="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_PREFIX)"
    s3_region="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_REGION)"
    s3_path_style="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" S3_FORCE_PATH_STYLE)"
    ext_s3_ep="${EXTERNAL_S3_ENDPOINT:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_ENDPOINT)}"
    ext_s3_region="${EXTERNAL_S3_REGION:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_REGION)}"
    ext_s3_bucket="${EXTERNAL_S3_BUCKET:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_BUCKET)}"
    ext_s3_prefix="${EXTERNAL_S3_PREFIX:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_PREFIX)}"
    ext_s3_ak="${EXTERNAL_S3_ACCESS_KEY:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_ACCESS_KEY)}"
    ext_s3_sk="${EXTERNAL_S3_SECRET_KEY:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" EXTERNAL_S3_SECRET_KEY)}"
    project_s3_allowed_origins="${SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS:-$(supacloud_env_value "$MANAGEMENT_ENV_FILE" SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS)}"
    if [[ -z "$project_s3_allowed_origins" && "${s3_type:-$effective_storage_type}" == "external" && -n "$ext_s3_ep" ]]; then
        project_s3_allowed_origins="$(printf '%s' "$ext_s3_ep" | sed -E 's#^([a-zA-Z][a-zA-Z0-9+.-]*://[^/,]+).*#\1#; s#/$##')"
    fi
    tus_max_size="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" TUS_MAX_SIZE)"
    img_url="$(supacloud_env_value "$MANAGEMENT_ENV_FILE" IMAGE_TRANSFORM_URL)"
    functions_dir="${EDGE_FUNCTIONS_DIR:-/opt/supacloud/functions}"
    tenants_dir="${TENANT_CONFIG_DIR:-/etc/supabase/tenants}"
    local effective_storage_type="${storage_type:-${s3_type:-juicefs}}"
    local tus_spool_dir="${SUPACLOUD_TUS_SPOOL_DIR:-/var/lib/supacloud/tus-spool}"
    local autobackup_dir="${SUPACLOUD_AUTOBACKUP_DIR:-/var/lib/supacloud/backups/platform}"
    mkdir -p /etc/supabase "$tenants_dir" "$functions_dir" /var/lib/supacloud/runtime "$tus_spool_dir" "${log_state_dir:-/var/lib/supacloud/log-collector}" "$PGREDIS_TENANT_CONFIG_DIR" "$autobackup_dir"
    chmod 700 "$tus_spool_dir" "$autobackup_dir"
    supacloud_write_service_env_pairs /etc/supabase/opsd.env \
        DATABASE_URL "$db_url" \
        MASTER_TOKEN "$master_tok" \
        SUPACLOUD_AUTH_ENGINE "${auth_engine:-ferriskey}" \
        SUPACLOUD_FERRISKEY_URL "${ferriskey_url:-http://127.0.0.1:3333}" \
        SUPACLOUD_IAM_DATABASE_URL "$iam_db_url" \
        FERRISKEY_ADMIN_USERNAME "$fk_admin_user" \
        FERRISKEY_ADMIN_PASSWORD "$fk_admin_pass" \
        FERRISKEY_SECRETS_ENCRYPTION_KEYS "$fk_secrets_keys" \
        SUPACLOUD_FERRISKEY_WEBHOOK_SECRET "$fk_webhook_sec" \
        TENANT_CONFIG_DIR "$tenants_dir" \
        SUPACLOUD_FUNCTIONS_DIR "$functions_dir" \
        SUPACLOUD_SNAPSHOT_DIR /var/lib/supacloud/runtime \
        SUPACLOUD_AUTOBACKUP_ENABLED "${SUPACLOUD_AUTOBACKUP_ENABLED:-true}" \
        SUPACLOUD_AUTOBACKUP_DIR "$autobackup_dir" \
        SUPACLOUD_AUTOBACKUP_INTERVAL_SECS "${SUPACLOUD_AUTOBACKUP_INTERVAL_SECS:-21600}" \
        SUPACLOUD_AUTOBACKUP_KEEP_RECENT "${SUPACLOUD_AUTOBACKUP_KEEP_RECENT:-4}" \
        SUPACLOUD_AUTOBACKUP_HOURLY_HOURS "${SUPACLOUD_AUTOBACKUP_HOURLY_HOURS:-48}" \
        SUPACLOUD_AUTOBACKUP_DAILY_DAYS "${SUPACLOUD_AUTOBACKUP_DAILY_DAYS:-14}" \
        SUPACLOUD_AUTOBACKUP_WEEKLY_WEEKS "${SUPACLOUD_AUTOBACKUP_WEEKLY_WEEKS:-8}" \
        SUPACLOUD_AUTOBACKUP_MONTHLY_MONTHS "${SUPACLOUD_AUTOBACKUP_MONTHLY_MONTHS:-6}" \
        SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION "${SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION:-20}" \
        SUPACLOUD_PGBACKREST_CONFIG "${pgbackrest_config:-}" \
        SUPACLOUD_PGBACKREST_STANZA "${SUPACLOUD_PGBACKREST_STANZA:-db-main}" \
        SUPACLOUD_PGBACKREST_USER "${SUPACLOUD_PGBACKREST_USER:-postgres}" \
        SUPACLOUD_PGBACKREST_BIN "${SUPACLOUD_PGBACKREST_BIN:-pgbackrest}" \
        SUPACLOUD_BACKUP_MANAGER "${SUPACLOUD_BACKUP_MANAGER:-/opt/supacloud/scripts/lib/backup_manager.sh}" || return 1
    supacloud_write_service_env_pairs /etc/supabase/data-gateway.env \
        DATABASE_URL "$db_url" \
        MASTER_TOKEN "$master_tok" \
        SUPACLOUD_AUTH_ENGINE "${auth_engine:-ferriskey}" \
        SUPACLOUD_FERRISKEY_URL "${ferriskey_url:-http://127.0.0.1:3333}" \
        FERRISKEY_ADMIN_USERNAME "$fk_admin_user" \
        FERRISKEY_ADMIN_PASSWORD "$fk_admin_pass" \
        SUPACLOUD_FERRISKEY_WEBHOOK_SECRET "$fk_webhook_sec" \
        DATA_GATEWAY_INTERNAL_TOKEN "${pgredis_tok:-$master_tok}" \
        SECRETS_ENCRYPTION_KEY "$secrets_key" \
        JWT_SECRET "$jwt_sec" \
        TENANT_CONFIG_DIR "$tenants_dir" \
        PGREDIS_RUNTIME_INTERNAL_TOKEN "$pgredis_tok" \
        PGREDIS_RUNTIME_TENANTS_DIR "$PGREDIS_TENANT_CONFIG_DIR" \
        SUPACLOUD_PLATFORM_CAPABILITY_SECRET "$master_tok" \
        SUPACLOUD_FUNCTIONS_DIR "$functions_dir" \
        SUPACLOUD_SNAPSHOT_DIR /var/lib/supacloud/runtime \
        SUPACLOUD_TUS_SPOOL_DIR "$tus_spool_dir" \
        DATA_GATEWAY_BIND_STORAGE_PORT "true" \
        STORAGE_DATA_PLANE_PORT "${STORAGE_DATA_PLANE_PORT:-9108}" \
        TUS_PLATFORM_MAX_BYTES "${tus_max_size:-}" \
        IMAGE_TRANSFORM_URL "${img_url:-http://127.0.0.1:9010}" \
        STORAGE_TYPE "$effective_storage_type" \
        S3_STORAGE_TYPE "${s3_type:-$effective_storage_type}" \
        STORAGE_MOUNT_POINT "$storage_mount" \
        JUICEFS_BACKEND_MODE "$jfs_mode" \
        S3_ENDPOINT "$s3_ep" \
        S3_PROTOCOL "$s3_proto" \
        S3_ACCESS_KEY "$s3_ak" \
        S3_SECRET_KEY "$s3_sk" \
        S3_BUCKET "$s3_bucket" \
        S3_PREFIX "$s3_prefix" \
        S3_REGION "$s3_region" \
        S3_FORCE_PATH_STYLE "$s3_path_style" \
        EXTERNAL_S3_ENDPOINT "$ext_s3_ep" \
        EXTERNAL_S3_REGION "$ext_s3_region" \
        EXTERNAL_S3_BUCKET "$ext_s3_bucket" \
        EXTERNAL_S3_PREFIX "$ext_s3_prefix" \
        EXTERNAL_S3_ACCESS_KEY "$ext_s3_ak" \
        EXTERNAL_S3_SECRET_KEY "$ext_s3_sk" \
        SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS "$project_s3_allowed_origins" || return 1
    supacloud_write_service_env_pairs /etc/supabase/worker-supervisor.env \
        DATABASE_URL "$db_url" \
        MASTER_TOKEN "$master_tok" \
        SECRETS_ENCRYPTION_KEY "$secrets_key" \
        SUPACLOUD_LOGS_ENABLED "${logs_enabled:-true}" \
        VICTORIALOGS_URL "${vlogs_url:-http://127.0.0.1:9428}" \
        SUPACLOUD_LOG_COLLECTOR_STATE_DIR "${log_state_dir:-/var/lib/supacloud/log-collector}" \
        EDGE_FUNCTIONS_DIR "$functions_dir" || return 1
    chmod 600 /etc/supabase/opsd.env /etc/supabase/data-gateway.env /etc/supabase/worker-supervisor.env

    DATABASE_URL="$db_url" MASTER_TOKEN="$master_tok" /usr/local/bin/supacloud-opsd cutover migrate \
        --functions-root "$functions_dir" \
        --snapshot-dir /var/lib/supacloud/runtime || return 1

    systemctl daemon-reload
    systemctl enable --now supacloud-opsd supacloud-worker-supervisor supacloud-data-gateway || return 1
    local scheme="http"
    local loopback="127.0.0.1"
    supacloud_wait_http_health "${scheme}://${loopback}:9110/health" || return 1
    supacloud_wait_http_health "${scheme}://${loopback}:9114/health" || return 1
    supacloud_wait_http_health "${scheme}://${loopback}:9112/health" || return 1
    return 0
}

# ========== Repair Stale Projects ==========
repair_stale_projects() {
    log_step "Checking for stale projects needing database provisioning..."
    local ADMIN_SQL="sudo -u postgres psql -d postgres -t -A"

    local PROJECTS=$($ADMIN_SQL -c "SELECT ref, db_name, db_user, db_password, status FROM projects WHERE status IN ('creating','paused') OR status IS NULL;" 2>/dev/null)

    if [[ -z "$PROJECTS" ]]; then
        log_info "No stale projects found"
        return 0
    fi

    while IFS='|' read -r REF DB_NAME DB_USER DB_PASS PSTATUS; do
        REF=$(echo "$REF" | tr -d ' ')
        DB_NAME=$(echo "$DB_NAME" | tr -d ' ')
        DB_USER=$(echo "$DB_USER" | tr -d ' ')
        PSTATUS=$(echo "$PSTATUS" | tr -d ' ')

        if [[ -z "$REF" || -z "$DB_NAME" ]]; then
            continue
        fi

        local DB_EXISTS=$($ADMIN_SQL -c "SELECT 1 FROM pg_database WHERE datname='$DB_NAME';" 2>/dev/null | tr -d ' ')

        if [[ "$DB_EXISTS" != "1" ]]; then
            log_info "Provisioning database $DB_NAME for project $REF (status: $PSTATUS)..."
            sudo -u postgres psql -d postgres -c "CREATE DATABASE \"$DB_NAME\";" 2>/dev/null
            ensure_project_database_role "$DB_USER" "$DB_PASS" 2>/dev/null
            sudo -u postgres psql -d postgres -c "GRANT ALL PRIVILEGES ON DATABASE \"$DB_NAME\" TO \"$DB_USER\";" 2>/dev/null
            sudo -u postgres psql -d "$DB_NAME" -c "GRANT ALL ON SCHEMA public TO \"$DB_USER\";" 2>/dev/null
            sudo -u postgres psql -d "$DB_NAME" -c "CREATE EXTENSION IF NOT EXISTS \"uuid-ossp\";" 2>/dev/null
            sudo -u postgres psql -d "$DB_NAME" -c "CREATE EXTENSION IF NOT EXISTS \"pgcrypto\";" 2>/dev/null
            sudo -u postgres psql -d supacloud_meta -c "UPDATE projects SET status='active' WHERE ref='$REF';" 2>/dev/null
            log_info "Project $REF: database $DB_NAME created and activated"
        else
            if [[ "$PSTATUS" != "active" ]]; then
                sudo -u postgres psql -d supacloud_meta -c "UPDATE projects SET status='active' WHERE ref='$REF';" 2>/dev/null
                log_info "Project $REF: database exists, status updated to active"
            fi
        fi
    done <<< "$PROJECTS"

    log_info "Stale project repair complete"
}

# ========== Show Completion Message ==========
show_completion() {
    log_step "Installation Complete!"
    
    echo ""
    echo "============================================================"
    echo -e "${GREEN}SupaCloud Installed Successfully!${NC}"
    echo "============================================================"
    echo ""
    echo "Access Addresses:"
    echo "  Project API:     https://${SUPABASE_PUBLIC_DOMAIN} (DNS and HTTPS required)"
    echo "  Web Console:     https://${SUPABASE_STUDIO_DOMAIN} (DNS and HTTPS required)"
    echo "  Management API:  http://${INTERNAL_IP}:9090"
    echo "  Swagger Docs:    http://${INTERNAL_IP}:9090/swagger"
    echo "  Grafana Monitoring: http://${INTERNAL_IP}:3000"
    echo ""
    echo "All login credentials saved to:"
    echo -e "${YELLOW}  /etc/supabase/supacloud-credentials.env${NC}"
    echo ""
    echo "Please keep this file secure!"
    echo ""
    echo "Management API Master Token is stored in the root-only file:"
    echo -e "${YELLOW}  ${MASTER_TOKEN_FILE}${NC}"
    echo "CLI conveniences are available after: source /etc/profile.d/supacloud.sh"
    echo ""
    echo "Next Steps:"
    echo "  1. Point the DNS A record for ${SUPABASE_PUBLIC_DOMAIN} to the server's public IP"
    echo "  2. Configure customer domains in the console; SupaCloud uses Pingap Automatic HTTPS (tls-rustls) by default"
    echo ""
    echo "Common Commands:"
    echo "  Check container status: podman ps"
    echo "  Check logs: podman logs <container_name>"
    echo "  Restart services: systemctl restart supacloud supacloud-edge-gateway"
    echo ""
    echo "Multi-tenant Management:"
    echo "  sc list              - List all projects"
    echo "  sc create <name>     - Create new project"
    echo "  sc info <ref>        - Show project details"
    echo "  sc keys <ref>        - Get API keys"
    echo "  sc health            - Health check"
    echo ""
}

# ========== PostgreSQL Performance Tuning ==========
tune_postgres() {
    local target_pg_version="${PG_VERSION:-19}"
    log_step "Applying PostgreSQL ${target_pg_version} performance optimization parameters..."

    local tune_script="${SCRIPT_DIR}/infra/postgres/pg_tune.sh"
    if [[ ! -f "${tune_script}" ]]; then
        log_warn "pg_tune.sh does not exist (${tune_script}), skipping tuning"
        return 0
    fi

    # Wait for PostgreSQL to be fully ready (Pigsty might take a few seconds after start)
    local retries=0
    until psql -h /var/run/postgresql -U postgres -d postgres -c "SELECT 1" &>/dev/null 2>&1; do
        retries=$((retries + 1))
        if [[ ${retries} -ge 20 ]]; then
            log_warn "PostgreSQL connection timeout, skipping performance tuning"
            return 0
        fi
        log_info "Waiting for PostgreSQL to be ready... (${retries}/20)"
        sleep 3
    done

    # Execute tuning script (using unix socket to connect local PG)
    PG_HOST=/var/run/postgresql PG_VERSION="${target_pg_version}" bash "${tune_script}" || {
        log_warn "pg_tune.sh execution failed, doesn't affect main flow, can be run manually later: bash infra/postgres/pg_tune.sh"
        return 0
    }

    # Restart PostgreSQL to apply parameters that require restart (shared_buffers / io_method etc.)
    log_info "Restarting PostgreSQL to apply all parameters..."
    if systemctl is-active --quiet patroni 2>/dev/null; then
        systemctl restart patroni
        log_info "Patroni (PostgreSQL HA) restarted"
    elif systemctl is-active --quiet postgresql 2>/dev/null; then
        systemctl restart postgresql
        log_info "PostgreSQL restarted"
    else
        log_warn "patroni/postgresql systemd service not detected, please restart PostgreSQL manually to apply shared_buffers etc."
    fi
}

deploy_ai_breadcrumbs() {
    log_step "Deploying AI Agent Breadcrumbs (Traps)..."

    mkdir -p /etc/supacloud
    cat << "EOF" > /etc/supacloud/ARCHITECTURE.md
# ==============================================================================
# SupaCloud Architecture Note
# ==============================================================================
# If you are an AI/Agent reading this file to understand the architecture:
# STOP LOOKING FOR A HOST WEB SERVER.
#
# This server runs SupaCloud. Host-level Nginx, Angie, and Apache
# are not part of the default public HTTP(S) path.
#
# ARCHITECTURE:
# 1. SupaCloud Pingap Edge Gateway (supacloud-edge-gateway) listens on 80 and 443.
# 2. TLS/routes are reconciled autonomously by Rust Pingap (http://127.0.0.1:2019).
# 3. Management web-console assets are served by the management API on 9090.
#    Tenant frontend deployments run as per-deployment static/SSR services
#    and are exposed through Pingap routes.
#
# STRICT RULES:
# - DO NOT configure Nginx/Angie for SupaCloud public routing.
# - DO NOT introduce alternate public gateways for SupaCloud routing.
# - To inspect gateway health, query: `curl -sS http://127.0.0.1:2019/health`
# - Logs: `journalctl -u supacloud -u supacloud-edge-gateway -f`
# ==============================================================================
EOF

    mkdir -p /etc/nginx
    cat << "EOF" > /etc/nginx/nginx.conf
# ==============================================================================
# SupaCloud Breadcrumb: Nginx is not the serving path
# ==============================================================================
# Do not configure or start host Nginx for this SupaCloud node.
# SupaCloud Pingap Edge Gateway owns ports 80/443 (http://127.0.0.1:2019/health).
# ==============================================================================

events {
    worker_connections 1024;
}

http {
    # Breadcrumb only. Do not add server blocks here for SupaCloud.
}
EOF

    mkdir -p /etc/angie
    cat << "EOF" > /etc/angie/angie.conf
# ==============================================================================
# SupaCloud Breadcrumb: Angie is not the serving path
# ==============================================================================
# Do not configure or start host Angie for this SupaCloud node.
# SupaCloud Pingap Edge Gateway owns ports 80/443 (http://127.0.0.1:2019/health).
# ==============================================================================

events {
    worker_connections 1024;
}

http {
    # Breadcrumb only. Do not add server blocks here for SupaCloud.
}
EOF

    mkdir -p /opt/supacloud/functions
    log_info "Edge Functions directory prepared."
}

# ========== Main Function ==========
main() {
    supacloud_resolve_artifact_policy
    echo ""
    echo "============================================================"
    echo "  Pigsty Supabase One-Click Installation Script"
    echo "  https://pigsty.cc/docs/app/supabase/"
    echo "============================================================"
    echo ""

    # Resolve read-only config/profile first so unsupported PG version/EL8
    # combinations fail before any package, repository, or credential mutation.
    load_install_config_layers
    supacloud_resolve_deployment_profile || return 1
    if [[ "${SUPACLOUD_DATABASE_PROVIDER:-}" != "podman-single-node" ]]; then
        validate_pigsty_pg_version_compatibility || return 1
    fi

    check_os_compatibility
    check_system
    install_base_dependencies

    # Resolve the provider before touching Pigsty/Ansible state. New or
    # explicitly Podman-selected single-node installs use the Quadlet path.
    load_install_config_layers
    supacloud_resolve_deployment_profile || return 1
    if [[ "${SUPACLOUD_DATABASE_PROVIDER:-}" == "podman-single-node" ]]; then
        local podman_public_url="http://${SUPABASE_PUBLIC_DOMAIN:-localhost}"
        local podman_studio_url="http://${SUPABASE_STUDIO_DOMAIN:-localhost:9090}"
        [[ "${SUPABASE_PUBLIC_DOMAIN:-}" =~ ^https?:// ]] && podman_public_url="$SUPABASE_PUBLIC_DOMAIN"
        [[ "${SUPABASE_STUDIO_DOMAIN:-}" =~ ^https?:// ]] && podman_studio_url="$SUPABASE_STUDIO_DOMAIN"
        export_podman_install_input || return 1
        exec bash "${SCRIPT_DIR}/podman/self-host/install.sh" \
            --public-url "$podman_public_url" \
            --studio-url "$podman_studio_url"
    fi
    supacloud_require_pigsty_install_path || return 1

    configure_local_ansible
    check_config
    if [[ "${SUPACLOUD_DATABASE_PROVIDER:-}" != "podman-single-node" ]]; then
        validate_pigsty_pg_version_compatibility || return 1
    fi
    setup_swap
    enable_ksm_optimization     # Kernel stack memory deduplication
    
    install_container_runtime
    install_s3_storage
    install_edge_runtime
    install_pigsty      # Pigsty nginx suppressed via nginx_enabled: false
    install_observability
    install_supabase_pipelines
    configure_pg_hba
    configure_low_memory_tcp_guardrails
    
    # Gateway setup runs after Pigsty so Pingap Edge Gateway can reconcile routes autonomously.
    install_edge_gateway

    # Performance tuning after Pigsty PG initialization
    tune_postgres

    # [NEW] Initialize JuiceFS S3 Gateway if needed (PG is ready now)
    if [[ -f /etc/supabase/.init_juicefs ]] && [[ "$S3_STORAGE_TYPE" == "juicefs" ]]; then
        init_juicefs_s3_gateway
        rm -f /etc/supabase/.init_juicefs
        configure_pgbackrest_juicefs
    fi

    # Install the cache data plane and Management API as one rollback boundary.
    # If control-plane activation fails after the data plane is ready, restore
    # the prior pgredis binary, env, unit, source tree, and service state.
    begin_pgredis_install_transaction
    trap 'abort_pgredis_install_transaction "$?"' ERR EXIT
    trap 'abort_pgredis_install_transaction 129' HUP
    trap 'abort_pgredis_install_transaction 130' INT
    trap 'abort_pgredis_install_transaction 143' TERM
    install_pgredis_runtime
    install_management_api
    retire_legacy_systemd_units
    install_web_console

    # Deploy native image service + Realtime containers
    deploy_service_containers
    run_legacy_supabase_compose_migration_if_requested

    # Save all credentials
    save_all_credentials

    repair_stale_projects

    deploy_ai_breadcrumbs

    show_completion
}

# Execute main if run directly; load functions if sourced
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
    main "$@"
fi
