#!/usr/bin/env bash
# Planned-downtime cutover orchestrator for SupaCloud Rust Autonomous Ops & Data Gateway.
# Consumes prebuilt Linux binaries compiled by GitHub Actions (zero Rust/Cargo required on target host).
#
# Usage:
#   scripts/cutover_rust_ops.sh --dry-run [--disable-supervisor-tcp]
#   sudo scripts/cutover_rust_ops.sh --apply --assets-dir /path/to/extracted-release-assets [--disable-supervisor-tcp]
#   sudo scripts/cutover_rust_ops.sh --apply --release-tag <published-release-tag> [--disable-supervisor-tcp]
set -euo pipefail

MODE="dry-run"
ASSETS_DIR="${ASSETS_DIR:-}"
RELEASE_TAG="${RELEASE_TAG:-}"
GITHUB_REPO="${SUPACLOUD_GITHUB_REPO:-vibeunion/supacloud}"
RAW_WSUP_DISABLE_TCP="${WORKER_SUPERVISOR_DISABLE_TCP:-0}"
CUTOVER_API="${SUPACLOUD_CUTOVER_RUST_API:-1}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) MODE="dry-run"; shift ;;
        --apply) MODE="apply"; shift ;;
        --rollback) MODE="rollback"; shift ;;
        --assets-dir) ASSETS_DIR="${2:-}"; shift 2 ;;
        --release-tag) RELEASE_TAG="${2:-}"; shift 2 ;;
        --repo) GITHUB_REPO="${2:-}"; shift 2 ;;
        --disable-supervisor-tcp|--uds-only) RAW_WSUP_DISABLE_TCP="1"; shift ;;
        --enable-supervisor-tcp) RAW_WSUP_DISABLE_TCP="0"; shift ;;
        --cutover-api) CUTOVER_API="1"; shift ;;
        *)
            echo "Unknown argument: $1 (expected --dry-run | --apply | --rollback | --disable-supervisor-tcp | --uds-only | --assets-dir <dir> | --release-tag <tag>)" >&2
            exit 2
            ;;
    esac
done

case "$(printf '%s' "$RAW_WSUP_DISABLE_TCP" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) WSUP_DISABLE_TCP="1" ;;
    *) WSUP_DISABLE_TCP="0" ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${BIN_DIR:-/usr/local/bin}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
MGMT_ENV_FILE="${MGMT_ENV_FILE:-/etc/supabase/management-api.env}"
OPSD_ENV_FILE="${OPSD_ENV_FILE:-/etc/supabase/opsd.env}"
WSUP_ENV_FILE="${WSUP_ENV_FILE:-/etc/supabase/worker-supervisor.env}"
DGW_ENV_FILE="${DGW_ENV_FILE:-/etc/supabase/data-gateway.env}"
CREDENTIALS_FILE="${CREDENTIALS_FILE:-/etc/supabase/supacloud-credentials.env}"
PGREDIS_ENV_FILE="${PGREDIS_ENV_FILE:-/etc/supabase/pgredis-runtime.env}"
MASTER_TOKEN_FILE="${MASTER_TOKEN_FILE:-/etc/supabase/master-token.env}"
TENANT_CONFIG_DIR="${TENANT_CONFIG_DIR:-/etc/supabase/tenants}"
PGREDIS_TENANT_CONFIG_DIR="${PGREDIS_TENANT_CONFIG_DIR:-/etc/supabase/pgredis-tenants}"
FUNCTIONS_ROOT="${FUNCTIONS_ROOT:-/opt/supacloud/functions}"
SNAPSHOT_DIR="${SNAPSHOT_DIR:-/var/lib/supacloud/runtime}"
SCHEME="http"
LOOPBACK="127.0.0.1"
OPSD_ENDPOINT="${SCHEME}://${LOOPBACK}:9110"
DGW_ENDPOINT="${SCHEME}://${LOOPBACK}:9112"
WSUP_ENDPOINT="${SCHEME}://${LOOPBACK}:9114"
WSUP_UDS_PATH="${WORKER_SUPERVISOR_UDS_PATH:-/run/supacloud/worker-supervisor.sock}"

detect_linux_arch() {
    case "$(uname -m)" in
        x86_64|amd64) echo "amd64" ;;
        aarch64|arm64) echo "arm64" ;;
        *)
            echo "Unsupported host architecture: $(uname -m)" >&2
            exit 1
            ;;
    esac
}

run_step() {
    if [[ "$MODE" == "dry-run" ]]; then
        echo "[DRY-RUN] $*"
    else
        echo "[EXEC] $*"
        "$@"
    fi
}

verify_sha256_entry() {
    local sums_file="$1"
    local asset_name="$2"
    local asset_path="$3"
    local expected
    expected="$(awk -v file="$asset_name" '$2 == file || $2 == "*" file { print $1; exit }' "$sums_file")"
    if [[ -z "$expected" ]]; then
        echo "Checksum entry for ${asset_name} missing in ${sums_file}" >&2
        return 1
    fi
    local actual
    if command -v sha256sum >/dev/null 2>&1; then
        actual="$(sha256sum "$asset_path" | awk '{print $1}')"
    else
        actual="$(shasum -a 256 "$asset_path" | awk '{print $1}')"
    fi
    if [[ "$actual" != "$expected" ]]; then
        echo "SHA-256 mismatch for ${asset_name}: expected ${expected}, got ${actual}" >&2
        return 1
    fi
}

install_prebuilt_artifacts() {
    local arch
    arch="$(detect_linux_arch)"
    local stage_dir=""
    local cleanup_stage="false"

    if [[ -n "$RELEASE_TAG" ]]; then
        local dl_base="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}"
        if [[ "$MODE" == "dry-run" ]]; then
            echo "[DRY-RUN] Download prebuilt ${arch} binaries + SHA256SUMS from ${dl_base}"
            return 0
        fi
        stage_dir="$(mktemp -d)"
        cleanup_stage="true"
        local sums_name="SHA256SUMS"
        if ! curl -fsSL "${dl_base}/SHA256SUMS" -o "${stage_dir}/SHA256SUMS" 2>/dev/null; then
            sums_name="SHA256SUMS.rust-ops"
            curl -fsSL "${dl_base}/SHA256SUMS.rust-ops" -o "${stage_dir}/SHA256SUMS.rust-ops"
        fi
        local platformd_installed="false"
        local platformd_sha=""
        for svc in supacloud-opsd supacloud-data-gateway supacloud-worker-supervisor; do
            local asset="${svc}-linux-${arch}"
            local expected_sha
            expected_sha="$(awk -v file="$asset" '$2 == file || $2 == "*" file { print $1; exit }' "${stage_dir}/${sums_name}")"
            if [[ "$platformd_installed" == "true" && -n "$expected_sha" && "$expected_sha" == "$platformd_sha" ]]; then
                ln -f "${BIN_DIR}/supacloud-platformd" "${BIN_DIR}/${svc}" 2>/dev/null || install -m 0755 "${BIN_DIR}/supacloud-platformd" "${BIN_DIR}/${svc}"
                continue
            fi
            curl -fsSL "${dl_base}/${asset}" -o "${stage_dir}/${asset}"
            verify_sha256_entry "${stage_dir}/${sums_name}" "$asset" "${stage_dir}/${asset}"
            if [[ "$platformd_installed" == "false" && -n "$expected_sha" ]]; then
                install -m 0755 "${stage_dir}/${asset}" "${BIN_DIR}/supacloud-platformd"
                ln -f "${BIN_DIR}/supacloud-platformd" "${BIN_DIR}/${svc}" 2>/dev/null || install -m 0755 "${stage_dir}/${asset}" "${BIN_DIR}/${svc}"
                platformd_installed="true"
                platformd_sha="$expected_sha"
            else
                install -m 0755 "${stage_dir}/${asset}" "${BIN_DIR}/${svc}"
            fi
        done
    elif [[ -n "$ASSETS_DIR" ]]; then
        local local_sums=""
        for sums_candidate in \
            "${ASSETS_DIR}/SHA256SUMS.rust-ops" \
            "${ASSETS_DIR}/SHA256SUMS" \
            "${ASSETS_DIR}/../SHA256SUMS.rust-ops" \
            "${ASSETS_DIR}/../SHA256SUMS"; do
            if [[ -f "$sums_candidate" ]]; then
                local_sums="$sums_candidate"
                break
            fi
        done
        local platformd_candidate=""
        if [[ -f "${ASSETS_DIR}/supacloud-platformd" ]]; then
            platformd_candidate="${ASSETS_DIR}/supacloud-platformd"
        elif [[ -f "${ASSETS_DIR}/supacloud-platformd-linux-${arch}" ]]; then
            platformd_candidate="${ASSETS_DIR}/supacloud-platformd-linux-${arch}"
        fi
        local platformd_sha=""
        if [[ -n "$platformd_candidate" ]]; then
            if [[ "$MODE" == "dry-run" ]]; then
                echo "[DRY-RUN] verify_sha256 + install -m 0755 ${platformd_candidate} ${BIN_DIR}/supacloud-platformd"
            else
                if [[ -z "$local_sums" ]]; then
                    echo "Missing SHA256SUMS(.rust-ops) in ${ASSETS_DIR} (or parent directory); refusing unverified binary install" >&2
                    exit 1
                fi
                verify_sha256_entry "$local_sums" "$(basename "$platformd_candidate")" "$platformd_candidate"
                install -m 0755 "$platformd_candidate" "${BIN_DIR}/supacloud-platformd"
                platformd_sha="$(awk -v file="$(basename "$platformd_candidate")" '$2 == file || $2 == "*" file { print $1; exit }' "$local_sums")"
            fi
        fi
        for svc in supacloud-opsd supacloud-data-gateway supacloud-worker-supervisor; do
            local candidate="${ASSETS_DIR}/${svc}"
            if [[ ! -f "$candidate" && -f "${ASSETS_DIR}/${svc}-linux-${arch}" ]]; then
                candidate="${ASSETS_DIR}/${svc}-linux-${arch}"
            fi
            if [[ ! -f "$candidate" && -n "$platformd_candidate" ]]; then
                candidate="$platformd_candidate"
            fi
            if [[ "$MODE" == "dry-run" ]]; then
                echo "[DRY-RUN] verify_sha256 + install/hardlink ${candidate} -> ${BIN_DIR}/${svc}"
            else
                if [[ ! -f "$candidate" ]]; then
                    echo "Prebuilt binary not found at ${candidate}" >&2
                    exit 1
                fi
                if [[ -z "$local_sums" ]]; then
                    echo "Missing SHA256SUMS(.rust-ops) in ${ASSETS_DIR} (or parent directory); refusing unverified binary install" >&2
                    exit 1
                fi
                local cand_name
                cand_name="$(basename "$candidate")"
                verify_sha256_entry "$local_sums" "$cand_name" "$candidate"
                local cand_sha
                cand_sha="$(awk -v file="$cand_name" '$2 == file || $2 == "*" file { print $1; exit }' "$local_sums")"
                if [[ -z "$platformd_sha" && -n "$cand_sha" ]]; then
                    install -m 0755 "$candidate" "${BIN_DIR}/supacloud-platformd"
                    platformd_sha="$cand_sha"
                fi
                if [[ -n "$platformd_sha" && "$cand_sha" == "$platformd_sha" && -x "${BIN_DIR}/supacloud-platformd" ]]; then
                    ln -f "${BIN_DIR}/supacloud-platformd" "${BIN_DIR}/${svc}" 2>/dev/null || install -m 0755 "$candidate" "${BIN_DIR}/${svc}"
                else
                    install -m 0755 "$candidate" "${BIN_DIR}/${svc}"
                fi
            fi
        done
    fi

    if [[ "$CUTOVER_API" == "1" ]]; then
        if [[ "$MODE" == "dry-run" ]]; then
            echo "[DRY-RUN] ln -f ${BIN_DIR}/supacloud-platformd ${BIN_DIR}/supacloud"
        elif [[ -x "${BIN_DIR}/supacloud-platformd" ]]; then
            ln -f "${BIN_DIR}/supacloud-platformd" "${BIN_DIR}/supacloud" 2>/dev/null || install -m 0755 "${BIN_DIR}/supacloud-platformd" "${BIN_DIR}/supacloud"
        fi
    fi

    for svc in supacloud-opsd supacloud-data-gateway supacloud-worker-supervisor; do
        local unit_src=""
        if [[ -n "$ASSETS_DIR" && -f "${ASSETS_DIR}/../systemd/${svc}.service" ]]; then
            unit_src="${ASSETS_DIR}/../systemd/${svc}.service"
        elif [[ -f "${SCRIPT_DIR}/infrastructure/systemd/${svc}.service" ]]; then
            unit_src="${SCRIPT_DIR}/infrastructure/systemd/${svc}.service"
        fi
        if [[ "$svc" == "supacloud-worker-supervisor" && ( "$WSUP_DISABLE_TCP" == "1" || -z "$unit_src" ) ]]; then
            local render_flags=()
            if [[ "$WSUP_DISABLE_TCP" == "1" ]]; then
                render_flags+=(--disable-tcp)
            fi
            if [[ "$MODE" == "dry-run" ]]; then
                echo "[DRY-RUN] ${BIN_DIR}/supacloud-opsd systemd render-worker-supervisor-template ${render_flags[*]:-} --binary ${BIN_DIR}/supacloud-worker-supervisor --uds-path ${WSUP_UDS_PATH} -> ${SYSTEMD_DIR}/${svc}.service"
            elif [[ -x "${BIN_DIR}/supacloud-opsd" ]]; then
                mkdir -p "${SYSTEMD_DIR}"
                "${BIN_DIR}/supacloud-opsd" systemd render-worker-supervisor-template ${render_flags[@]+"${render_flags[@]}"} --binary "${BIN_DIR}/supacloud-worker-supervisor" --uds-path "$WSUP_UDS_PATH" > "${SYSTEMD_DIR}/${svc}.service"
                chmod 0644 "${SYSTEMD_DIR}/${svc}.service"
            elif [[ -n "$unit_src" ]]; then
                install -m 0644 "$unit_src" "${SYSTEMD_DIR}/${svc}.service"
                if [[ "$WSUP_DISABLE_TCP" == "1" ]]; then
                    sed -i.bak 's/^Environment=WORKER_SUPERVISOR_DISABLE_TCP=.*/Environment=WORKER_SUPERVISOR_DISABLE_TCP=1/' "${SYSTEMD_DIR}/${svc}.service" && rm -f "${SYSTEMD_DIR}/${svc}.service.bak"
                fi
            fi
        elif [[ -n "$unit_src" ]]; then
            run_step install -m 0644 "$unit_src" "${SYSTEMD_DIR}/${svc}.service"
        fi
    done

    if [[ "$cleanup_stage" == "true" && -n "$stage_dir" ]]; then
        rm -rf "$stage_dir"
    fi
}

is_uds_enabled() {
    local raw="${1:-}"
    if [[ -z "$raw" ]]; then
        return 1
    fi
    case "$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')" in
        off|none|disabled|false|0) return 1 ;;
        *) return 0 ;;
    esac
}

probe_health() {
    local name="$1"
    local url="$2"
    if [[ "$MODE" == "dry-run" ]]; then
        echo "[DRY-RUN] curl -fsS ${url}/health (${name})"
        return 0
    fi
    for _ in $(seq 1 15); do
        if curl -fsS "${url}/health" >/dev/null 2>&1; then
            echo "[OK] ${name} healthy at ${url}/health"
            return 0
        fi
        sleep 1
    done
    echo "[ERROR] ${name} failed readiness check at ${url}/health" >&2
    return 1
}

probe_uds_health() {
    local name="$1"
    local sock_path="$2"
    local probe_url="${SCHEME}://${LOOPBACK}/health"
    if [[ "$MODE" == "dry-run" ]]; then
        echo "[DRY-RUN] curl -fsS --unix-socket ${sock_path} ${probe_url} (${name} UDS)"
        return 0
    fi
    for _ in $(seq 1 15); do
        if [[ -S "$sock_path" ]] && curl -fsS --unix-socket "$sock_path" "$probe_url" >/dev/null 2>&1; then
            echo "[OK] ${name} UDS healthy at unix:${sock_path} -> /health"
            return 0
        fi
        sleep 1
    done
    echo "[ERROR] ${name} failed UDS readiness check at unix:${sock_path} -> /health" >&2
    return 1
}

EDGE_ENV_FILE="${EDGE_ENV_FILE:-/etc/supabase/edge-runtime.env}"

set_env_file_pairs() {
    local file="$1"
    shift
    if (( $# % 2 != 0 )); then
        echo "set_env_file_pairs requires key/value pairs" >&2
        return 1
    fi
    if [[ "$MODE" == "dry-run" ]]; then
        local k
        while [[ $# -gt 0 ]]; do
            k="$1"
            shift 2
            echo "[DRY-RUN] sync ${k} in ${file}"
        done
        return 0
    fi
    local dir tmp_file pairs_file idx=0 count=0 k v esc found j
    local -a keys=() lines=()
    while [[ $# -gt 0 ]]; do
        k="$1"
        v="$2"
        shift 2
        if [[ ! "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
            echo "Invalid environment key: ${k}" >&2
            return 1
        fi
        if [[ "$v" == *$'\n'* || "$v" == *$'\r'* ]]; then
            echo "Environment value must be single-line" >&2
            return 1
        fi
        esc="${v//\\/\\\\}"
        esc="${esc//\"/\\\"}"
        esc="${esc//\$/\\\$}"
        esc="${esc//\`/\\\`}"
        found=0
        for (( j = 0; j < count; j++ )); do
            if [[ "${keys[j]}" == "$k" ]]; then
                lines[j]="${k}=\"${esc}\""
                found=1
                break
            fi
        done
        if (( found == 0 )); then
            keys[count]="$k"
            lines[count]="${k}=\"${esc}\""
            count=$((count + 1))
        fi
    done

    dir="$(dirname "$file")"
    mkdir -p "$dir"
    (
        umask 077
        tmp_file="$(mktemp "${dir}/.$(basename "$file").XXXXXX")"
        pairs_file="$(mktemp "${dir}/.$(basename "$file").pairs.XXXXXX")"
        trap 'rm -f "$tmp_file" "$pairs_file"' EXIT
        if (( count == 0 )); then
            if [[ -f "$file" ]]; then
                cat "$file" > "$tmp_file"
            else
                : > "$tmp_file"
            fi
        else
            for (( idx = 0; idx < count; idx++ )); do
                printf '%s\n' "${lines[idx]}" >> "$pairs_file"
            done
            local src_file="/dev/null"
            if [[ -f "$file" ]]; then
                src_file="$file"
            fi
            awk '
                NR == FNR {
                    eq = index($0, "=")
                    if (eq > 0) {
                        k = substr($0, 1, eq - 1)
                        if (!(k in desired)) {
                            order[++n] = k
                        }
                        desired[k] = $0
                    }
                    next
                }
                {
                    line = $0
                    sub(/^[[:space:]]+/, "", line)
                    sub(/^export[[:space:]]+/, "", line)
                    if (match(line, /^[A-Za-z_][A-Za-z0-9_]*=/)) {
                        k = substr(line, 1, RLENGTH - 1)
                        if (k in desired) {
                            if (!(k in emitted)) {
                                print desired[k]
                                emitted[k] = 1
                            }
                            next
                        }
                    }
                    print $0
                }
                END {
                    for (i = 1; i <= n; i++) {
                        k = order[i]
                        if (!(k in emitted)) {
                            print desired[k]
                        }
                    }
                }
            ' "$pairs_file" "$src_file" > "$tmp_file"
        fi
        chmod 600 "$tmp_file"
        mv -f "$tmp_file" "$file"
        rm -f "$pairs_file"
    )
}

set_env_file_flag() {
    local file="$1"
    local key="$2"
    local val="$3"
    if [[ "$MODE" == "dry-run" ]]; then
        echo "[DRY-RUN] set ${key}=${val} in ${file}"
        return 0
    fi
    set_env_file_pairs "$file" "$key" "$val"
}

set_env_flag() {
    set_env_file_flag "$MGMT_ENV_FILE" "$1" "$2"
}

# Match opsd parse_env_content/systemd EnvironmentFile semantics: double-quoted
# values decode standard escapes, while single-quoted values stay literal.
decode_env_double_quoted_value() {
    local input="$1"
    local out=""
    local ch nxt
    local i=0 len=${#input}
    while (( i < len )); do
        ch="${input:i:1}"
        if [[ "$ch" == "\\" && $((i + 1)) -lt len ]]; then
            nxt="${input:i+1:1}"
            case "$nxt" in
                n) out+=$'\n' ;;
                t) out+=$'\t' ;;
                r) out+=$'\r' ;;
                '"') out+='"' ;;
                \\) out+="\\" ;;
                *) out+="\\$nxt" ;;
            esac
            i=$((i + 2))
        else
            out+="$ch"
            i=$((i + 1))
        fi
    done
    REPLY="$out"
}

read_env_file_value() {
    local file="$1"
    local key="$2"
    [[ -f "$file" ]] || return 0
    local line value=""
    while IFS= read -r line || [[ -n "$line" ]]; do
        line="${line%$'\r'}"
        if [[ "$line" == "$key="* ]]; then
            value="${line#"$key="}"
        fi
    done < "$file"
    if [[ ${#value} -ge 2 ]]; then
        local first="${value:0:1}"
        local last="${value: -1}"
        if [[ "$first" == '"' && "$last" == '"' ]]; then
            decode_env_double_quoted_value "${value:1:${#value}-2}"
            value="$REPLY"
        elif [[ "$first" == "'" && "$last" == "'" ]]; then
            value="${value:1:${#value}-2}"
        fi
    fi
    printf '%s' "$value"
}

read_first_env_value() {
    local file="$1"
    shift
    local key value
    for key in "$@"; do
        value="$(read_env_file_value "$file" "$key")"
        if [[ -n "$value" ]]; then
            printf '%s' "$value"
            return 0
        fi
    done
    return 0
}

read_env_across_files() {
    local key="$1"
    shift
    local file val
    for file in "$@"; do
        val="$(read_env_file_value "$file" "$key")"
        if [[ -n "$val" ]]; then
            printf '%s' "$val"
            return 0
        fi
    done
    return 0
}

sync_rust_ops_env_files() {
    local db_url master_tok pgredis_tok internal_tok secrets_key jwt_sec
    local logs_enabled vlogs_url log_state_dir img_url storage_port tus_max
    local storage_type s3_type storage_mount jfs_mode
    local s3_ep s3_proto s3_ak s3_sk s3_bucket s3_prefix s3_region s3_path_style
    local ext_s3_ep ext_s3_region ext_s3_bucket ext_s3_prefix ext_s3_ak ext_s3_sk project_s3_allowed_origins
    local tenants_dir pgredis_tenants_dir

    db_url="$(read_env_across_files DATABASE_URL "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$OPSD_ENV_FILE")"
    master_tok="$(read_env_across_files MASTER_TOKEN "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$MASTER_TOKEN_FILE" "$OPSD_ENV_FILE")"
    if [[ -z "$master_tok" ]]; then
        master_tok="$(read_env_file_value "$CREDENTIALS_FILE" MANAGEMENT_API_TOKEN)"
    fi
    pgredis_tok="$(read_env_across_files PGREDIS_RUNTIME_INTERNAL_TOKEN "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$PGREDIS_ENV_FILE")"
    internal_tok="$(read_env_across_files DATA_GATEWAY_INTERNAL_TOKEN "$DGW_ENV_FILE" "$MGMT_ENV_FILE")"
    [[ -n "$internal_tok" ]] || internal_tok="${pgredis_tok:-$master_tok}"
    secrets_key="$(read_env_across_files SECRETS_ENCRYPTION_KEY "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$WSUP_ENV_FILE")"
    jwt_sec="$(read_env_across_files JWT_SECRET "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    logs_enabled="$(read_env_across_files SUPACLOUD_LOGS_ENABLED "$WSUP_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    vlogs_url="$(read_env_across_files VICTORIALOGS_URL "$WSUP_ENV_FILE" "$MGMT_ENV_FILE")"
    log_state_dir="$(read_env_across_files SUPACLOUD_LOG_COLLECTOR_STATE_DIR "$WSUP_ENV_FILE" "$MGMT_ENV_FILE")"
    img_url="$(read_env_across_files IMAGE_TRANSFORM_URL "$DGW_ENV_FILE" "$MGMT_ENV_FILE")"
    storage_port="$(read_env_across_files STORAGE_DATA_PLANE_PORT "$DGW_ENV_FILE" "$MGMT_ENV_FILE")"
    tus_max="$(read_env_across_files TUS_PLATFORM_MAX_BYTES "$DGW_ENV_FILE" "$MGMT_ENV_FILE")"
    [[ -n "$tus_max" ]] || tus_max="$(read_env_file_value "$MGMT_ENV_FILE" TUS_MAX_SIZE)"

    tenants_dir="$(read_env_across_files TENANT_CONFIG_DIR "$DGW_ENV_FILE" "$MGMT_ENV_FILE")"
    [[ -n "$tenants_dir" ]] || tenants_dir="$TENANT_CONFIG_DIR"
    pgredis_tenants_dir="$(read_env_across_files PGREDIS_RUNTIME_TENANTS_DIR "$DGW_ENV_FILE" "$PGREDIS_ENV_FILE")"
    [[ -n "$pgredis_tenants_dir" ]] || pgredis_tenants_dir="$(read_env_file_value "$MGMT_ENV_FILE" PGREDIS_TENANT_CONFIG_DIR)"
    [[ -n "$pgredis_tenants_dir" ]] || pgredis_tenants_dir="$PGREDIS_TENANT_CONFIG_DIR"

    storage_type="$(read_env_across_files STORAGE_TYPE "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_type="$(read_env_across_files S3_STORAGE_TYPE "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    if [[ -z "$storage_type" && -z "$s3_type" ]]; then
        if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet juicefs-s3 2>/dev/null; then
            s3_type="juicefs"
        else
            storage_type="local"
        fi
    fi
    local effective_storage_type="${storage_type:-$s3_type}"
    storage_mount="$(read_env_across_files STORAGE_MOUNT_POINT "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    if [[ -z "$storage_mount" ]]; then
        if [[ -d /data/storage && ! -d /var/supacloud/storage ]]; then
            storage_mount="/data/storage"
        else
            storage_mount="/var/supacloud/storage"
        fi
    fi
    jfs_mode="$(read_env_across_files JUICEFS_BACKEND_MODE "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_ep="$(read_env_across_files S3_ENDPOINT "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_proto="$(read_env_across_files S3_PROTOCOL "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_ak="$(read_env_across_files S3_ACCESS_KEY "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_sk="$(read_env_across_files S3_SECRET_KEY "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_bucket="$(read_env_across_files S3_BUCKET "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_prefix="$(read_env_across_files S3_PREFIX "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_region="$(read_env_across_files S3_REGION "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    s3_path_style="$(read_env_across_files S3_FORCE_PATH_STYLE "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    ext_s3_ep="$(read_env_across_files EXTERNAL_S3_ENDPOINT "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    ext_s3_region="$(read_env_across_files EXTERNAL_S3_REGION "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    ext_s3_bucket="$(read_env_across_files EXTERNAL_S3_BUCKET "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    ext_s3_prefix="$(read_env_across_files EXTERNAL_S3_PREFIX "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    ext_s3_ak="$(read_env_across_files EXTERNAL_S3_ACCESS_KEY "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    ext_s3_sk="$(read_env_across_files EXTERNAL_S3_SECRET_KEY "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    project_s3_allowed_origins="$(read_env_across_files SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS "$DGW_ENV_FILE" "$MGMT_ENV_FILE" "$CREDENTIALS_FILE")"
    if [[ -z "$project_s3_allowed_origins" && "${s3_type:-$effective_storage_type}" == "external" && -n "$ext_s3_ep" ]]; then
        project_s3_allowed_origins="$(printf '%s' "$ext_s3_ep" | sed -E 's#^([a-zA-Z][a-zA-Z0-9+.-]*://[^/,]+).*#\1#; s#/$##')"
    fi

    set_env_file_pairs "$OPSD_ENV_FILE" \
        DATABASE_URL "$db_url" \
        MASTER_TOKEN "$master_tok" \
        TENANT_CONFIG_DIR "$tenants_dir" \
        SUPACLOUD_FUNCTIONS_DIR "$FUNCTIONS_ROOT" \
        SUPACLOUD_SNAPSHOT_DIR "$SNAPSHOT_DIR"

    set_env_file_pairs "$WSUP_ENV_FILE" \
        DATABASE_URL "$db_url" \
        MASTER_TOKEN "$master_tok" \
        SECRETS_ENCRYPTION_KEY "$secrets_key" \
        SUPACLOUD_LOGS_ENABLED "${logs_enabled:-true}" \
        VICTORIALOGS_URL "${vlogs_url:-http://127.0.0.1:9428}" \
        SUPACLOUD_LOG_COLLECTOR_STATE_DIR "${log_state_dir:-/var/lib/supacloud/log-collector}" \
        EDGE_FUNCTIONS_DIR "$FUNCTIONS_ROOT"

    local tus_spool_dir
    tus_spool_dir="$(read_env_across_files SUPACLOUD_TUS_SPOOL_DIR "$DGW_ENV_FILE" "$MGMT_ENV_FILE")"
    [[ -n "$tus_spool_dir" ]] || tus_spool_dir="/var/lib/supacloud/tus-spool"
    if [[ "$MODE" != "dry-run" ]]; then
        mkdir -p "$tus_spool_dir"
        chmod 700 "$tus_spool_dir"
    fi

    set_env_file_pairs "$DGW_ENV_FILE" \
        DATABASE_URL "$db_url" \
        MASTER_TOKEN "$master_tok" \
        DATA_GATEWAY_INTERNAL_TOKEN "$internal_tok" \
        SECRETS_ENCRYPTION_KEY "$secrets_key" \
        JWT_SECRET "$jwt_sec" \
        TENANT_CONFIG_DIR "$tenants_dir" \
        PGREDIS_RUNTIME_INTERNAL_TOKEN "${pgredis_tok:-$internal_tok}" \
        PGREDIS_RUNTIME_TENANTS_DIR "$pgredis_tenants_dir" \
        SUPACLOUD_PLATFORM_CAPABILITY_SECRET "$master_tok" \
        SUPACLOUD_FUNCTIONS_DIR "$FUNCTIONS_ROOT" \
        SUPACLOUD_SNAPSHOT_DIR "$SNAPSHOT_DIR" \
        SUPACLOUD_TUS_SPOOL_DIR "$tus_spool_dir" \
        DATA_GATEWAY_BIND_STORAGE_PORT "true" \
        STORAGE_DATA_PLANE_PORT "${storage_port:-9108}" \
        TUS_PLATFORM_MAX_BYTES "$tus_max" \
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
        S3_REGION "${s3_region:-us-east-1}" \
        S3_FORCE_PATH_STYLE "$s3_path_style" \
        EXTERNAL_S3_ENDPOINT "$ext_s3_ep" \
        EXTERNAL_S3_REGION "$ext_s3_region" \
        EXTERNAL_S3_BUCKET "$ext_s3_bucket" \
        EXTERNAL_S3_PREFIX "$ext_s3_prefix" \
        EXTERNAL_S3_ACCESS_KEY "$ext_s3_ak" \
        EXTERNAL_S3_SECRET_KEY "$ext_s3_sk" \
        SUPACLOUD_PROJECT_S3_ALLOWED_ORIGINS "$project_s3_allowed_origins"
}

if [[ "$MODE" == "rollback" ]]; then
    echo "[ERROR] Legacy Bun data-gateway rollback (SUPACLOUD_DATA_GATEWAY_ENGINE=legacy-bun and supacloud-storage-data-plane.service) has been physically retired. Roll back to a previous prebuilt Rust release tag via --release-tag <tag>." >&2
    exit 1
fi

echo "=== Step 1/6: Install prebuilt GitHub Actions artifacts & run preflight (mode=${MODE}) ==="
install_prebuilt_artifacts
for bin in supacloud-opsd supacloud-data-gateway supacloud-worker-supervisor; do
    if [[ "$MODE" != "dry-run" && ! -x "${BIN_DIR}/${bin}" ]]; then
        echo "Missing prebuilt executable ${BIN_DIR}/${bin}. Pass --release-tag <tag> or --assets-dir <dir> from GitHub Actions artifacts." >&2
        exit 1
    fi
done
if [[ -x "${BIN_DIR}/supacloud-opsd" ]]; then
    run_step "${BIN_DIR}/supacloud-opsd" cutover preflight --functions-root "$FUNCTIONS_ROOT" --snapshot-dir "$SNAPSHOT_DIR"
else
    echo "[DRY-RUN] ${BIN_DIR}/supacloud-opsd cutover preflight --functions-root ${FUNCTIONS_ROOT} --snapshot-dir ${SNAPSHOT_DIR}"
fi

echo "=== Step 2/6: Enter planned-downtime quiesce barrier (SUPACLOUD_CUTOVER_QUIESCED=1) ==="
set_env_flag "SUPACLOUD_CUTOVER_QUIESCED" "1"
run_step systemctl reload-or-restart supacloud.service

echo "=== Step 3/6: Fence in-flight Bun mutations & materialize signed DataPlaneSnapshot ==="
if [[ -x "${BIN_DIR}/supacloud-opsd" ]]; then
    run_step "${BIN_DIR}/supacloud-opsd" cutover migrate --functions-root "$FUNCTIONS_ROOT" --snapshot-dir "$SNAPSHOT_DIR"
else
    echo "[DRY-RUN] ${BIN_DIR}/supacloud-opsd cutover migrate --functions-root ${FUNCTIONS_ROOT} --snapshot-dir ${SNAPSHOT_DIR}"
fi

echo "=== Step 4/6: Start independent Rust cgroup units (worker-supervisor -> opsd -> data-gateway) ==="
sync_rust_ops_env_files
if is_uds_enabled "$WSUP_UDS_PATH"; then
    set_env_file_flag "$WSUP_ENV_FILE" "WORKER_SUPERVISOR_UDS_PATH" "${WSUP_UDS_PATH}"
    set_env_file_flag "$DGW_ENV_FILE" "WORKER_SUPERVISOR_UDS_PATH" "${WSUP_UDS_PATH}"
fi
set_env_file_flag "$WSUP_ENV_FILE" "WORKER_SUPERVISOR_DISABLE_TCP" "${WSUP_DISABLE_TCP}"
if [[ "$WSUP_DISABLE_TCP" == "1" ]] && ! is_uds_enabled "$WSUP_UDS_PATH"; then
    echo "[ERROR] WORKER_SUPERVISOR_DISABLE_TCP=1 requires an enabled WORKER_SUPERVISOR_UDS_PATH" >&2
    exit 1
fi
run_step systemctl daemon-reload
run_step systemctl enable --now supacloud-worker-supervisor.service
if is_uds_enabled "$WSUP_UDS_PATH"; then
    probe_uds_health "supacloud-worker-supervisor" "$WSUP_UDS_PATH"
fi
if [[ "$WSUP_DISABLE_TCP" == "1" ]]; then
    echo "[OK] supacloud-worker-supervisor TCP listener disabled (WORKER_SUPERVISOR_DISABLE_TCP=1; UDS-only mode)"
else
    probe_health "supacloud-worker-supervisor" "$WSUP_ENDPOINT"
fi
run_step systemctl enable --now supacloud-opsd.service
probe_health "supacloud-opsd" "$OPSD_ENDPOINT"
run_step systemctl enable --now supacloud-data-gateway.service
probe_health "supacloud-data-gateway" "$DGW_ENDPOINT"

echo "=== Step 5/6: Reload signed tenant snapshot into data-gateway & switch Pingap hot-path flag ==="
# The data-gateway service only loads DGW_ENV_FILE; reading a Management-side
# token would either diverge from the live process or hide a missing env var.
INTERNAL_TOKEN="$(read_first_env_value "$DGW_ENV_FILE" DATA_GATEWAY_INTERNAL_TOKEN PGREDIS_RUNTIME_INTERNAL_TOKEN MASTER_TOKEN)"
if [[ -z "$INTERNAL_TOKEN" && "$MODE" != "dry-run" ]]; then
    echo "Missing internal gateway token in ${DGW_ENV_FILE}; refusing unauthenticated snapshot reload" >&2
    exit 1
fi
if [[ "$MODE" == "dry-run" ]]; then
    echo "[DRY-RUN] curl -fsS -X POST -H 'x-supacloud-internal-auth: Bearer <internal-token>' ${DGW_ENDPOINT}/internal/snapshot/reload"
else
    curl -fsS -X POST -H "x-supacloud-internal-auth: Bearer ${INTERNAL_TOKEN}" "${DGW_ENDPOINT}/internal/snapshot/reload" >/dev/null
fi
set_env_flag "SUPACLOUD_DATA_GATEWAY_ENGINE" "rust"
set_env_flag "SUPACLOUD_PG_WAKE_PROXY_ENGINE" "rust"
set_env_flag "PGREDIS_RUNTIME_INTERNAL_URL" "${DGW_ENDPOINT}"
set_env_flag "WORKER_SUPERVISOR_UDS_PATH" "${WSUP_UDS_PATH}"
if [[ -f "$EDGE_ENV_FILE" || "$MODE" == "dry-run" ]]; then
    set_env_file_flag "$EDGE_ENV_FILE" "PGREDIS_RUNTIME_INTERNAL_URL" "${DGW_ENDPOINT}"
    set_env_file_flag "$EDGE_ENV_FILE" "LOCKS_DATA_GATEWAY_URL" "${DGW_ENDPOINT}"
    set_env_file_flag "$EDGE_ENV_FILE" "WORKER_SUPERVISOR_UDS_PATH" "${WSUP_UDS_PATH}"
fi
run_step systemctl disable --now supacloud-pgredis-runtime.service || true
for retired_unit in supacloud-storage-data-plane.service supacloud-api.service supacloud-worker.service; do
    run_step systemctl disable --now "$retired_unit" || true
    run_step rm -f "${SYSTEMD_DIR}/${retired_unit}"
done
run_step systemctl daemon-reload
run_step systemctl try-restart supacloud-edge-runtime.service || true

echo "=== Step 6/6: Lift quiesce barrier & reconcile Pingap routes onto Rust data-gateway (:9112) ==="
set_env_flag "SUPACLOUD_CUTOVER_QUIESCED" "0"
run_step systemctl reload-or-restart supacloud.service
echo "=== Planned-downtime Rust cutover complete (mode=${MODE}) ==="
