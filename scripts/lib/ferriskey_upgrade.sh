#!/usr/bin/env bash
# Zero-Fork FerrisKey Multi-Realm OIDC Engine Pinned Binary & Transactional Upgrade Helper.
# Preserves zero upstream modification while backing up supacloud_iam before Class-B cutover.

SUPACLOUD_FERRISKEY_DEFAULT_VERSION="v0.10.2"
SUPACLOUD_FERRISKEY_REPO_SLUG="${SUPACLOUD_FERRISKEY_REPO_SLUG:-ferriskey/ferriskey}"

supacloud_ferriskey_binary_version() {
    local binary_path="$1"
    local raw_out
    [[ -x "$binary_path" ]] || return 1
    raw_out=$("$binary_path" --version 2>/dev/null | head -1 || true)
    if [[ "$raw_out" =~ ([0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9._-]+)?) ]]; then
        printf 'v%s' "${BASH_REMATCH[1]}"
        return 0
    fi
    return 1
}

supacloud_ferriskey_database_backup() {
    local backup_dir="$1"
    local iam_dsn="${SUPACLOUD_IAM_DATABASE_URL:-}"
    local host="${SUPACLOUD_FERRISKEY_PGHOST:-127.0.0.1}"
    local port="${SUPACLOUD_FERRISKEY_PGPORT:-5432}"
    local user="${SUPACLOUD_FERRISKEY_PGUSER:-postgres}"
    local password="${POSTGRES_PASSWORD:-${PGPASSWORD:-}}"

    mkdir -p "$backup_dir"
    chmod 700 "$backup_dir"

    if [[ -n "$iam_dsn" ]]; then
        pg_dump --dbname="$iam_dsn" --format=custom --no-owner --no-acl \
            --file="${backup_dir}/iam-plane.pgdump" || return 1
        chmod 600 "${backup_dir}/iam-plane.pgdump" || return 1
        pg_restore --list "${backup_dir}/iam-plane.pgdump" >/dev/null || return 1
        return 0
    fi

    local has_iam_db
    has_iam_db=$(PGPASSWORD="$password" psql -X -qAt -h "$host" -p "$port" -U "$user" -d postgres \
        -c "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'supacloud_iam')" 2>/dev/null || echo "f")
    if [[ "$has_iam_db" == "t" ]]; then
        PGPASSWORD="$password" pg_dump -h "$host" -p "$port" -U "$user" -d supacloud_iam \
            --format=custom --no-owner --no-acl --file="${backup_dir}/iam-plane.pgdump" || return 1
        chmod 600 "${backup_dir}/iam-plane.pgdump" || return 1
        pg_restore --list "${backup_dir}/iam-plane.pgdump" >/dev/null || return 1
    fi
}

supacloud_render_ferriskey_systemd_unit() (
    umask 022
    local binary_path="$1"
    local target_file="$2"
    local env_file="${3:-/etc/supabase/ferriskey.env}"
    [[ "$binary_path" == /* && "$binary_path" != *$'\n'* && "$binary_path" != *$'\r'* ]] || {
        printf 'FerrisKey binary path must be an absolute single-line path: %s\n' "$binary_path" >&2
        return 1
    }
    cat > "$target_file" <<EOF
[Unit]
Description=SupaCloud FerrisKey Multi-Realm OIDC Identity Engine
After=network-online.target supacloud-postgres.service
Wants=network-online.target supacloud-postgres.service
PartOf=supacloud.target

[Service]
Type=simple
User=root
Group=root
EnvironmentFile=-${env_file}
ExecStart=${binary_path}
Restart=always
RestartSec=5s
LimitNOFILE=65536
MemoryMax=512M

[Install]
WantedBy=supacloud.target multi-user.target
EOF
    chmod 644 "$target_file"
)

supacloud_wait_ferriskey_ready() {
    local base_addr="${1:-127.0.0.1:3333}"
    local attempts="${SUPACLOUD_FERRISKEY_HEALTH_ATTEMPTS:-30}"
    local delay_seconds="${SUPACLOUD_FERRISKEY_HEALTH_DELAY_SECONDS:-1}"
    local attempt
    for ((attempt = 1; attempt <= attempts; attempt++)); do
        if curl -fsS --max-time 3 "${base_addr}/realms/master/.well-known/openid-configuration" >/dev/null 2>&1 \
            || curl -fsS --max-time 3 "${base_addr}/health" >/dev/null 2>&1; then
            return 0
        fi
        sleep "$delay_seconds"
    done
    printf 'FerrisKey readiness probe failed against %s\n' "$base_addr" >&2
    return 1
}

supacloud_build_or_stage_ferriskey_binary() {
    local out_binary="$1"
    local rust_target="${2:-}"
    local target_version="${FERRISKEY_VERSION:-$SUPACLOUD_FERRISKEY_DEFAULT_VERSION}"
    if [[ -n "${FERRISKEY_PREBUILT_BINARY:-}" && -f "${FERRISKEY_PREBUILT_BINARY}" ]]; then
        install -m 0755 "${FERRISKEY_PREBUILT_BINARY}" "$out_binary"
        return 0
    fi
    local workdir
    workdir=$(mktemp -d "${TMPDIR:-/tmp}/supacloud-ferriskey-src.XXXXXX") || return 1
    trap 'rm -rf -- "${workdir:-}"' RETURN
    mkdir -p "$workdir/src"
    if [[ -n "${FERRISKEY_SOURCE_ARCHIVE:-}" && -f "${FERRISKEY_SOURCE_ARCHIVE}" ]]; then
        tar -xzf "${FERRISKEY_SOURCE_ARCHIVE}" -C "$workdir/src" --strip-components=1 || return 1
    else
        gh repo clone "$SUPACLOUD_FERRISKEY_REPO_SLUG" "$workdir/src" -- --branch "$target_version" --depth 1 || return 1
    fi
    local cargo_args=(build --release --locked --bin ferriskey-server)
    if ! grep -q 'ferriskey-server' "$workdir/src/Cargo.toml" "$workdir/src"/*/Cargo.toml 2>/dev/null; then
        cargo_args=(build --release --locked -p api)
    fi
    if [[ -n "$rust_target" ]]; then
        cargo_args+=(--target "$rust_target")
    fi
    (
        cd "$workdir/src"
        SQLX_OFFLINE=true CARGO_TARGET_DIR="$workdir/target" cargo "${cargo_args[@]}"
    ) || return 1
    local built=""
    for cand in \
        "$workdir/target/${rust_target}/release/ferriskey-server" \
        "$workdir/target/${rust_target}/release/ferriskey-api" \
        "$workdir/target/${rust_target}/release/api" \
        "$workdir/target/release/ferriskey-server" \
        "$workdir/target/release/ferriskey-api" \
        "$workdir/target/release/api"; do
        if [[ -f "$cand" ]]; then
            built="$cand"
            break
        fi
    done
    [[ -n "$built" ]] || {
        printf 'Unable to locate compiled FerrisKey binary under %s\n' "$workdir/target" >&2
        return 1
    }
    install -m 0755 "$built" "$out_binary"
}
