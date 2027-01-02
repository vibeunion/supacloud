#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME_SCRIPT="${SCRIPT_DIR}/tenant_runtime.sh"

grep -Eq '^umask 077$' "$RUNTIME_SCRIPT"
grep -Fq 'PGPASSWORD="$db_password" psql' "$RUNTIME_SCRIPT"
grep -Fq 'v6.0.0+supacloud.2' "$RUNTIME_SCRIPT"
grep -Fq 'v6.0.0' "$RUNTIME_SCRIPT"
grep -Fq 'postrust_pin.sh' "$RUNTIME_SCRIPT"
grep -Fq '080b4c9df39fa1f26f367d4fcb7cb528d4b534f07e3d2c56c3a6e703866a896d' "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq '6d4aa82be751530d98f4b14f1f56f051d6453d8c9daf657a05d2614448b73c47' "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq '0bb1f0a7578b2ba0c9767d57841c9b0e2453c03be86d3671802ea11f4de08510' "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq '6b5f3a7cc17123ab5f107f7af01a2635b5c35342c2c3a9e9fbdca9a1e2442bde' "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq 'postrust-v6.0.0-graphql-type-names' "${SCRIPT_DIR}/postrust_pin.sh"
if grep -Fq 'POSTRUST_X86_64_SHA256="4bb6634fd745a83bb2138699aef70d70e79f88d65919806f3bd2f50b39e262d9"' "$RUNTIME_SCRIPT"; then
    echo "tenant runtime still pins the unpatched official Postrust binary" >&2
    exit 1
fi
grep -Fq 'Postrust v6.0.0 publishes no official linux/arm64 image' "$RUNTIME_SCRIPT"
grep -Fq 'v2.200.0' "$RUNTIME_SCRIPT"
grep -Fq 'GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS' "$RUNTIME_SCRIPT"
grep -Fq 'run the explicit SupaCloud installer/upgrade' "$RUNTIME_SCRIPT"

if grep -Fq 'gh-proxy.net' "$RUNTIME_SCRIPT"; then
    echo "tenant_runtime.sh must not default to a third-party GitHub proxy" >&2
    exit 1
fi

line_number() {
    grep -nF "$1" "$RUNTIME_SCRIPT" | head -n 1 | cut -d: -f1
}

assert_order() {
    local create_line chown_line chmod_line
    create_line=$(line_number "$1")
    chown_line=$(line_number "$2")
    chmod_line=$(line_number "$3")
    if [[ -z "$create_line" || -z "$chown_line" || -z "$chmod_line" ||
          "$create_line" -ge "$chown_line" || "$chown_line" -ge "$chmod_line" ]]; then
        echo "unsafe tenant config ownership/mode order: $1" >&2
        exit 1
    fi
}

[[ $(grep -Ec '^User=supacloud-%i$' "$RUNTIME_SCRIPT") -eq 2 ]]
[[ $(grep -Ec '^Group=supacloud-%i$' "$RUNTIME_SCRIPT") -eq 2 ]]

if grep -Eq 'psql[[:space:]]+"postgres(ql)?://[^\"]*\$\{?db_password' "$RUNTIME_SCRIPT"; then
    echo "tenant_runtime.sh exposes the tenant database password in psql argv" >&2
    exit 1
fi

tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

# shellcheck source=tenant_runtime.sh
source "$RUNTIME_SCRIPT"
[[ "$POSTRUST_DEFAULT_VERSION" == "v6.0.0+supacloud.2" ]]
[[ "$POSTRUST_DEFAULT_VERSION" == "$SUPACLOUD_POSTRUST_TEMPORARY_VERSION" ]]
[[ "$SUPACLOUD_POSTRUST_RUSTC_VERSION" == "1.98.1" ]]
[[ "$SUPACLOUD_POSTRUST_UPSTREAM_VERSION" == "v6.0.0" ]]
export SECRETS_ENCRYPTION_KEY='tenant-runtime-test-encryption-key-0123456789abcdef'

canonical_unit="$tmp_dir/canonical.service"
cat > "$canonical_unit" <<'EOF'
[Unit]
Description=canonical
StartLimitBurst=3
StartLimitIntervalSec=60
[Service]
RestartSec=5
EOF
systemd_unit_has_canonical_start_limits "$canonical_unit"

misplaced_unit="$tmp_dir/misplaced.service"
cat > "$misplaced_unit" <<'EOF'
[Unit]
Description=misplaced
[Service]
RestartSec=5
StartLimitBurst=3
StartLimitIntervalSec=60
EOF
if systemd_unit_has_canonical_start_limits "$misplaced_unit"; then
    echo "service-scoped start limits were treated as canonical" >&2
    exit 1
fi

unset POSTRUST_DB_POOL
[[ "$(resolve_postrust_db_pool)" == "5" ]]
POSTRUST_DB_POOL=7
[[ "$(resolve_postrust_db_pool)" == "7" ]]
POSTRUST_DB_POOL=0
if resolve_postrust_db_pool >/dev/null 2>&1; then
    echo "POSTRUST_DB_POOL accepted a non-positive value" >&2
    exit 1
fi
unset POSTRUST_DB_POOL

unset POSTRUST_DB_POOL_ACQUISITION_TIMEOUT
[[ "$(resolve_postrust_db_pool_acquisition_timeout)" == "10" ]]
POSTRUST_DB_POOL_ACQUISITION_TIMEOUT=7
[[ "$(resolve_postrust_db_pool_acquisition_timeout)" == "7" ]]
POSTRUST_DB_POOL_ACQUISITION_TIMEOUT=0
if resolve_postrust_db_pool_acquisition_timeout >/dev/null 2>&1; then
    echo "POSTRUST_DB_POOL_ACQUISITION_TIMEOUT accepted a non-positive value" >&2
    exit 1
fi
unset POSTRUST_DB_POOL_ACQUISITION_TIMEOUT

unset POSTRUST_DB_PREPARED_STATEMENTS
[[ "$(resolve_postrust_prepared_statements)" == "true" ]]
POSTRUST_DB_PREPARED_STATEMENTS=false
[[ "$(resolve_postrust_prepared_statements)" == "false" ]]
POSTRUST_DB_PREPARED_STATEMENTS=invalid
if resolve_postrust_prepared_statements >/dev/null 2>&1; then
    echo "POSTRUST_DB_PREPARED_STATEMENTS accepted an invalid value" >&2
    exit 1
fi
unset POSTRUST_DB_PREPARED_STATEMENTS

[[ "$(resolve_postrust_admin_port 3101)" == "13101" ]]
if resolve_postrust_admin_port 55536 >/dev/null 2>&1; then
    echo "resolve_postrust_admin_port accepted an unsafe REST port" >&2
    exit 1
fi

unset GOTRUE_DB_MAX_POOL_SIZE
[[ "$(resolve_gotrue_db_pool)" == "2" ]]
GOTRUE_DB_MAX_POOL_SIZE=4
[[ "$(resolve_gotrue_db_pool)" == "4" ]]
GOTRUE_DB_MAX_POOL_SIZE=0
if resolve_gotrue_db_pool >/dev/null 2>&1; then
    echo "GOTRUE_DB_MAX_POOL_SIZE accepted a non-positive value" >&2
    exit 1
fi
unset GOTRUE_DB_MAX_POOL_SIZE

special=$'p@:/#?% space \'"\\'
encoded_special='p%40%3A%2F%23%3F%25%20space%20%27%22%5C'
[[ "$(uri_percent_encode "$special")" == "$encoded_special" ]]
[[ "$(systemd_env_quote 'a b')" == '"a b"' ]]
[[ "$(systemd_env_quote 'a"b')" == '"a\"b"' ]]
[[ "$(systemd_env_quote 'a\b')" == '"a\\b"' ]]
[[ "$(toml_basic_string 'a"b\c')" == '"a\"b\\c"' ]]
[[ "$(ensure_auth_api_path 'https://api.example.com')" == 'https://api.example.com/auth/v1' ]]
[[ "$(ensure_auth_api_path 'https://api.example.com/auth/v1/')" == 'https://api.example.com/auth/v1' ]]
encryption_env=$(render_gotrue_database_encryption_env 'super-secret-jwt-token-with-at-least-32-characters-long')
grep -Fq 'GOTRUE_SECURITY_DATABASE_ENCRYPTION_ENCRYPT="true"' <<< "$encryption_env"
grep -Fq 'GOTRUE_SECURITY_DATABASE_ENCRYPTION_ENCRYPTION_KEY_ID="supacloud-fd3cb19a4dff25ba"' <<< "$encryption_env"
grep -Fq 'GOTRUE_SECURITY_DATABASE_ENCRYPTION_ENCRYPTION_KEY="ZyjoMd1c1UJgtJhRIsP3MSEpBbXtKHTKN0P7rZQO7WQ"' <<< "$encryption_env"

for serializer in uri_percent_encode systemd_env_quote toml_basic_string; do
    if "$serializer" $'safe\nINJECTED=value' >/dev/null 2>&1; then
        echo "$serializer accepted an LF config injection" >&2
        exit 1
    fi
    if "$serializer" $'safe\rINJECTED=value' >/dev/null 2>&1; then
        echo "$serializer accepted a CR config injection" >&2
        exit 1
    fi
done

unset GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS
unset GOTRUE_EXPERIMENTAL_PROVIDERS_WITH_OWN_LINKING_DOMAIN
[[ -z "$(render_gotrue_provider_linking_env)" ]]

GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS='custom:github=social,custom:google=social'
provider_linking_env=$(render_gotrue_provider_linking_env)
if [[ "$provider_linking_env" != 'GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS="custom:github=social,custom:google=social"' ]]; then
    echo "provider linking map was not rendered deterministically" >&2
    exit 1
fi
[[ "$provider_linking_env" != *GOTRUE_EXPERIMENTAL_PROVIDERS_WITH_OWN_LINKING_DOMAIN* ]]

unset GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS
GOTRUE_EXPERIMENTAL_PROVIDERS_WITH_OWN_LINKING_DOMAIN='github,google'
if [[ "$(render_gotrue_provider_linking_env)" != 'GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS="github=github,google=google"' ]]; then
    echo "legacy provider linking input was not normalized" >&2
    exit 1
fi

GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS='github=default'
provider_linking_env=$(render_gotrue_provider_linking_env)
if [[ "$provider_linking_env" != 'GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS="github=default,google=google"' ]]; then
    echo "canonical provider linking input did not override the legacy entry" >&2
    exit 1
fi

GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS='missing-domain'
if render_gotrue_provider_linking_env >/dev/null 2>&1; then
    echo "provider linking accepted a mapping without provider=domain" >&2
    exit 1
fi
GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS='github=social,'
if render_gotrue_provider_linking_env >/dev/null 2>&1; then
    echo "provider linking accepted an empty trailing mapping" >&2
    exit 1
fi
GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS=$'github=social\nGOTRUE_OPERATOR_TOKEN=stolen'
if render_gotrue_provider_linking_env >/dev/null 2>&1; then
    echo "provider linking accepted a control-character injection" >&2
    exit 1
fi
unset GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS
GOTRUE_EXPERIMENTAL_PROVIDERS_WITH_OWN_LINKING_DOMAIN='github,'
if render_gotrue_provider_linking_env >/dev/null 2>&1; then
    echo "legacy provider linking accepted an empty trailing entry" >&2
    exit 1
fi
unset GOTRUE_EXPERIMENTAL_PROVIDERS_WITH_OWN_LINKING_DOMAIN

(
    mkdir -p "$tmp_dir/postrust-bin"
    fake_postrust="$tmp_dir/postrust-bin/postrust"
    printf '#!/bin/sh\nprintf "Postrust 6.0.0+supacloud.2\\n"\n' > "$fake_postrust"
    chmod 755 "$fake_postrust"
    PATH="$tmp_dir/postrust-bin:$PATH"
    POSTRUST_BIN="$fake_postrust"
    ensure_postrust

    printf '#!/bin/sh\nprintf "Postrust 14.16\\n"\n' > "$fake_postrust"
    if ensure_postrust >/dev/null 2>&1; then
        echo "tenant start accepted an outdated Postrust binary" >&2
        exit 1
    fi
    POSTRUST_VERSION=16.6
    if ensure_postrust >/dev/null 2>&1; then
        echo "tenant start accepted a Postrust version without the v prefix" >&2
        exit 1
    fi

    # Explicit v6.0.0 accepts a shell double. An ELF still needs the GraphQL type-name stamp.
    POSTRUST_VERSION=v6.0.0
    printf '#!/bin/sh\nprintf "Postrust 6.0.0\\n"\n' > "$fake_postrust"
    POSTRUST_BIN="$fake_postrust"
    ensure_postrust
    mkdir -p "$tmp_dir/elf-bin"
    elf_postrust="$tmp_dir/elf-bin/postrust"
    printf 'not-the-patched-build' > "$elf_postrust"
    chmod 755 "$elf_postrust"
    elf_sha=$(sha256sum "$elf_postrust" | awk '{print $1}')
    printf 'v6.0.0\n%s\n' "$elf_sha" > "${elf_postrust}.postrust-version"
    PATH="$tmp_dir/elf-bin:$PATH"
    POSTRUST_BIN="$elf_postrust"
    if ensure_postrust >/dev/null 2>&1; then
        echo "tenant start accepted an unstamped v6.0.0 ELF" >&2
        exit 1
    fi

    unset POSTRUST_VERSION
    printf 'v6.0.0+supacloud.2\n%s\n' "$elf_sha" > "${elf_postrust}.postrust-version"
    if ensure_postrust >/dev/null 2>&1; then
        echo "tenant start accepted a temporary version with the wrong binary digest" >&2
        exit 1
    fi
)

(
    mkdir -p "$tmp_dir/postrust-bin"
    fake_postrust="$tmp_dir/postrust-bin/postrust"
    printf '#!/bin/sh\nprintf "Postrust 6.0.0+supacloud.2\\n"\n' > "$fake_postrust"
    chmod 755 "$fake_postrust"
    PATH="$tmp_dir/postrust-bin:$PATH"
    POSTRUST_BIN="$tmp_dir/missing-postrust"
    ensure_postrust
    if [[ "$POSTRUST_BIN" != "$fake_postrust" ]]; then
        echo "tenant start did not select the pinned Postrust binary from PATH" >&2
        exit 1
    fi
)

fake_gotrue="$tmp_dir/gotrue"
printf '#!/bin/sh\n[ "$1" = version ] && printf "v2.200.0\\n"\n' > "$fake_gotrue"
chmod 755 "$fake_gotrue"
GOTRUE_BIN="$fake_gotrue"
ensure_gotrue
printf '#!/bin/sh\n[ "$1" = version ] && printf "v2.192.0\\n"\n' > "$fake_gotrue"
if ensure_gotrue >/dev/null 2>&1; then
    echo "tenant start accepted an outdated GoTrue binary" >&2
    exit 1
fi

# Database text is assigned without command-substitution trimming, so a trailing
# or embedded newline reaches the fail-closed serializer instead of being lost.
PGPASSWORD="meta-password"
psql() { printf '736166650a494e4a45435445443d76616c7565\n'; }
retrieved_secret=""
get_tenant_credentials "abc123" "jwt_secret" retrieved_secret
[[ "$retrieved_secret" == $'safe\nINJECTED=value' ]]
if assert_safe_config_value "retrieved secret" "$retrieved_secret" >/dev/null 2>&1; then
    echo "newline-bearing database credential was accepted" >&2
    exit 1
fi
psql() { printf '610062\n'; }
if get_tenant_credentials "abc123" "jwt_secret" retrieved_secret >/dev/null 2>&1; then
    echo "NUL-bearing database credential was accepted" >&2
    exit 1
fi
unset -f psql

# Official GitHub is attempted first. A proxy is only an explicit fallback.
download_log="$tmp_dir/download.log"
curl() {
    local arg
    for arg in "$@"; do
        case "$arg" in https://*) printf '%s\n' "$arg" >> "$download_log" ;; esac
    done
    return 1
}
unset SUPACLOUD_GITHUB_PROXY
if download_release_asset "https://github.com/example/release.tar.xz" "$tmp_dir/no-proxy.tar.xz"; then
    echo "failed curl unexpectedly succeeded" >&2
    exit 1
fi
[[ $(wc -l < "$download_log" | tr -d ' ') == "1" ]]
[[ $(sed -n '1p' "$download_log") == "https://github.com/example/release.tar.xz" ]]

: > "$download_log"
export SUPACLOUD_GITHUB_PROXY="https://proxy.example.invalid"
if download_release_asset "https://github.com/example/release.tar.xz" "$tmp_dir/proxy.tar.xz"; then
    echo "failed curl unexpectedly succeeded" >&2
    exit 1
fi
[[ $(sed -n '1p' "$download_log") == "https://github.com/example/release.tar.xz" ]]
[[ $(sed -n '2p' "$download_log") == "https://proxy.example.invalid/https://github.com/example/release.tar.xz" ]]
unset -f curl
unset SUPACLOUD_GITHUB_PROXY

if resolve_release_sha256 "Postrust" "v99.0.0" "v16.4" "default-digest" "" >/dev/null 2>&1; then
    echo "non-default Postrust version reused the default digest" >&2
    exit 1
fi
explicit_digest=$(printf 'e%.0s' {1..64})
[[ "$(resolve_release_sha256 "Postrust" "v99.0.0" "v16.4" "$(printf 'd%.0s' {1..64})" "$explicit_digest")" == "$explicit_digest" ]]

# Archive validation rejects digest mismatches and link/special-file payloads.
mkdir -p "$tmp_dir/archive/valid" "$tmp_dir/archive/link"
printf 'fake-elf' > "$tmp_dir/archive/valid/postrust"
ln -s /bin/sh "$tmp_dir/archive/link/postrust"
tar -cf "$tmp_dir/valid.tar.xz" -C "$tmp_dir/archive/valid" postrust
tar -cf "$tmp_dir/link.tar.xz" -C "$tmp_dir/archive/link" postrust
valid_sha=$(sha256_file "$tmp_dir/valid.tar.xz")
link_sha=$(sha256_file "$tmp_dir/link.tar.xz")
validate_elf_binary_definition=$(declare -f validate_elf_binary)
smoke_check_binary_definition=$(declare -f smoke_check_binary)
validate_elf_binary() { :; }
smoke_check_binary() { :; }
mkdir -p "$tmp_dir/bin"
install_verified_tar_binary "$tmp_dir/valid.tar.xz" "$valid_sha" "$tmp_dir/bin/postrust" "x86_64" postrust
[[ $(cat "$tmp_dir/bin/postrust") == "fake-elf" ]]
if install_verified_tar_binary "$tmp_dir/valid.tar.xz" "$(printf '0%.0s' {1..64})" "$tmp_dir/bin/wrong-digest" "x86_64" postrust >/dev/null 2>&1; then
    echo "digest mismatch was accepted" >&2
    exit 1
fi
[[ ! -e "$tmp_dir/bin/wrong-digest" ]]
if install_verified_tar_binary "$tmp_dir/link.tar.xz" "$link_sha" "$tmp_dir/bin/link-payload" "x86_64" postrust >/dev/null 2>&1; then
    echo "link payload was accepted" >&2
    exit 1
fi
[[ ! -e "$tmp_dir/bin/link-payload" ]]
unset -f validate_elf_binary smoke_check_binary
eval "$validate_elf_binary_definition"
eval "$smoke_check_binary_definition"
file() { printf 'ELF 64-bit LSB executable, x86-64, version 1 (SYSV)\n'; }
validate_elf_binary "$tmp_dir/bin/postrust" "x86_64"
if validate_elf_binary "$tmp_dir/bin/postrust" "aarch64" >/dev/null 2>&1; then
    echo "wrong ELF architecture was accepted" >&2
    exit 1
fi
unset -f file
grep -Fq 'install -m 0755 "${work_dir}/binary" "$install_tmp"' "$RUNTIME_SCRIPT"
grep -Fq 'mv -f "$install_tmp" "$target_path"' "$RUNTIME_SCRIPT"

(
    export TENANT_CONFIG_DIR="$tmp_dir/tenants"
    export PGPASSWORD="$special"
    export GOTRUE_SMTP_HOST="smtp.example.com"
    export GOTRUE_SMTP_USER="$special"
    export GOTRUE_SMTP_PASS="$special"

    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    get_tenant_credentials() {
        local result
        case "$2" in
            db_password|jwt_secret) result="$special" ;;
            api_url) result='https://abc123.api.example.com' ;;
            *) return 1 ;;
        esac
        printf -v "$3" '%s' "$result"
    }
    psql() { printf '0\n'; }
    chown() { printf '%s\n' "$*" >> "$tmp_dir/chown.log"; }
    systemctl() {
        if [ "$1" = is-active ] && [ "$2" = supacloud.service ]; then return 3; fi
        return 0
    }

    generate_tenant_config "abc123" 3101 4101 >/dev/null
)

grep -Fqx "PGRST_DB_URI=\"postgres://authenticator_abc123:${encoded_special}@localhost:6432/supa_abc123\"" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_DB_DIRECT_URI=\"postgres://authenticator_abc123:${encoded_special}@localhost:5432/supa_abc123\"" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_DB_POOL=5" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_SERVER_HOST=\"127.0.0.1\"" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_ADMIN_SERVER_PORT=13101" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_DB_POOL_ACQUISITION_TIMEOUT=10" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_DB_PREPARED_STATEMENTS=true" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_COMPAT_MODE=true" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_OPENAPI_ROOT=true" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_DB_CHANNEL_ENABLED=true" "$tmp_dir/tenants/abc123.env"
grep -Fqx "PGRST_LOG_FORMAT=\"json\"" "$tmp_dir/tenants/abc123.env"
grep -Fqx "db-uri = \"postgres://authenticator_abc123:${encoded_special}@localhost:6432/supa_abc123\"" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "db-direct-uri = \"postgres://authenticator_abc123:${encoded_special}@localhost:5432/supa_abc123\"" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "db-pool = 5" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "server-host = \"127.0.0.1\"" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "admin-server-port = 13101" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "db-pool-acquisition-timeout = 10" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "db-prepared-statements = true" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "db-channel-enabled = true" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "log-format = \"json\"" "$tmp_dir/tenants/abc123.conf"
grep -Fqx "GOTRUE_DB_DATABASE_URL=\"postgres://supabase_auth_admin:${encoded_special}@localhost:6432/supa_abc123\"" "$tmp_dir/tenants/abc123_gotrue.env"
grep -Fqx "GOTRUE_DB_MAX_POOL_SIZE=2" "$tmp_dir/tenants/abc123_gotrue.env"
grep -Fq 'PGRST_JWT_SECRET="p@:/#?% space '\''\"\\"' "$tmp_dir/tenants/abc123.env"
grep -Fq 'GOTRUE_SMTP_USER="p@:/#?% space '\''\"\\"' "$tmp_dir/tenants/abc123_gotrue.env"
grep -Fqx 'GOTRUE_SMTP_SENDER_NAME="SupaCloud"' "$tmp_dir/tenants/abc123_gotrue.env"
grep -Fqx 'GOTRUE_CUSTOM_OAUTH_ENABLED="true"' "$tmp_dir/tenants/abc123_gotrue.env"
grep -Fqx 'GOTRUE_PASSKEY_ENABLED="false"' "$tmp_dir/tenants/abc123_gotrue.env"
grep -Fq 'GOTRUE_SECURITY_DATABASE_ENCRYPTION_ENCRYPTION_KEY_ID=' "$tmp_dir/tenants/abc123_gotrue.env"

# Reject injected assignments before any tenant config is written.
if (
    export TENANT_CONFIG_DIR="$tmp_dir/injected-tenants"
    export PGPASSWORD="meta-password"
    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    get_tenant_credentials() {
        local result
        case "$2" in
            db_password) result='tenant-db-password' ;;
            jwt_secret) result=$'safe\nINJECTED=value' ;;
            api_url) result='https://inject.api.example.com' ;;
            *) return 1 ;;
        esac
        printf -v "$3" '%s' "$result"
    }
    psql() { printf '0\n'; }
    chown() { :; }
    systemctl() {
        if [ "$1" = is-active ] && [ "$2" = supacloud.service ]; then return 3; fi
        return 0
    }
    generate_tenant_config "inject" 3102 4102 >/dev/null 2>&1
); then
    echo "tenant config accepted an injected assignment" >&2
    exit 1
fi
[[ ! -e "$tmp_dir/injected-tenants/inject.env" ]]

file_mode() {
    if stat -f '%Lp' "$1" >/dev/null 2>&1; then
        stat -f '%Lp' "$1"
    else
        stat -c '%a' "$1"
    fi
}

for secret_file in \
    "$tmp_dir/tenants/abc123.env" \
    "$tmp_dir/tenants/abc123.conf" \
    "$tmp_dir/tenants/abc123_gotrue.env" \
    "$tmp_dir/tenants/abc123_gotrue.d/runtime.env"; do
    [[ $(file_mode "$secret_file") == "600" ]]
done
[[ $(file_mode "$tmp_dir/tenants/abc123_gotrue.d") == "700" ]]
for owned_path in \
    "$tmp_dir/tenants/abc123.env" \
    "$tmp_dir/tenants/abc123.conf" \
    "$tmp_dir/tenants/abc123_gotrue.env" \
    "$tmp_dir/tenants/abc123_gotrue.d"; do
    grep -Fq "tenant-test:tenant-test $owned_path" "$tmp_dir/chown.log"
done

# Shared-auth tenants start only Postrust and never download or start a local GoTrue.
shared_runtime_log="$tmp_dir/shared-runtime.log"
shared_runtime_output=$(
    export TENANT_CONFIG_DIR="$tmp_dir/shared-tenants"
    mkdir -p "$TENANT_CONFIG_DIR"
    touch "$(shared_auth_marker_path shared123)"
    ensure_postrust() { printf 'ensure-postrust\n' >> "$shared_runtime_log"; }
    ensure_gotrue() { printf 'ensure-gotrue\n' >> "$shared_runtime_log"; return 1; }
    install_systemd_template() { printf 'install-template\n' >> "$shared_runtime_log"; }
    generate_tenant_config() { printf 'generate-config\n' >> "$shared_runtime_log"; }
    get_tenant_port() { [ "$2" = pgrst ] && printf '3101' || printf '4101'; }
    systemctl() {
        if [ "$1" = is-active ] || [ "$1" = is-enabled ]; then return 1; fi
        printf '%s\n' "$*" >> "$shared_runtime_log"
    }
    curl() { return 0; }
    start_runtime shared123
)
grep -Fq 'Waiting for Postrust(3101) with shared authentication boundary...' <<< "$shared_runtime_output"
grep -Fq 'GOTRUE_MODE=shared' <<< "$shared_runtime_output"
grep -Fq 'stop supacloud-gotrue@shared123' "$shared_runtime_log"
grep -Fq 'disable supacloud-gotrue@shared123' "$shared_runtime_log"
if grep -Fq 'ensure-gotrue' "$shared_runtime_log" \
    || grep -Fq 'start supacloud-gotrue@shared123' "$shared_runtime_log" \
    || grep -Fq 'enable supacloud-gotrue@shared123' "$shared_runtime_log"; then
    echo "shared-auth runtime attempted to prepare or start local GoTrue" >&2
    exit 1
fi

# Management API markers protect all Postrust and GoTrue files from legacy regeneration.
managed_dir="$tmp_dir/managed-tenants"
mkdir -p "$managed_dir/managed123_gotrue.d"
printf '# Managed by SupaCloud Management API.\nMANAGED_SENTINEL=pgrst-env\n' > "$managed_dir/managed123.env"
printf '# Managed by SupaCloud Management API.\nMANAGED_SENTINEL=pgrst-conf\n' > "$managed_dir/managed123.conf"
printf '# Managed by SupaCloud Management API.\nMANAGED_SENTINEL=outer\n' > "$managed_dir/managed123_gotrue.env"
printf '# Managed by SupaCloud Management API.\nMANAGED_SENTINEL=runtime\n' > "$managed_dir/managed123_gotrue.d/runtime.env"
managed_pgrst_env_before=$(sha256_file "$managed_dir/managed123.env")
managed_pgrst_conf_before=$(sha256_file "$managed_dir/managed123.conf")
managed_outer_before=$(sha256_file "$managed_dir/managed123_gotrue.env")
managed_runtime_before=$(sha256_file "$managed_dir/managed123_gotrue.d/runtime.env")
(
    export TENANT_CONFIG_DIR="$managed_dir"
    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    get_tenant_credentials() { echo "managed config unexpectedly queried credentials" >&2; return 1; }
    generate_tenant_config managed123 3103 4103 >/dev/null
)
[[ "$(sha256_file "$managed_dir/managed123.env")" == "$managed_pgrst_env_before" ]]
[[ "$(sha256_file "$managed_dir/managed123.conf")" == "$managed_pgrst_conf_before" ]]
[[ "$(sha256_file "$managed_dir/managed123_gotrue.env")" == "$managed_outer_before" ]]
[[ "$(sha256_file "$managed_dir/managed123_gotrue.d/runtime.env")" == "$managed_runtime_before" ]]

# A shared marker preserves owner/JWKS Postrust config and makes stop/disable failures fatal.
shared_managed_dir="$tmp_dir/shared-managed-tenants"
shared_managed_log="$tmp_dir/shared-managed-systemctl.log"
mkdir -p "$shared_managed_dir"
printf '# Managed by SupaCloud Management API.\nJWT_SENTINEL=owner-jwks\n' > "$shared_managed_dir/shared456.env"
printf '# Managed by SupaCloud Management API.\njwt-secret = "owner-jwks"\n' > "$shared_managed_dir/shared456.conf"
printf 'owner123\n' > "$shared_managed_dir/shared456_gotrue.shared"
shared_env_before=$(sha256_file "$shared_managed_dir/shared456.env")
shared_conf_before=$(sha256_file "$shared_managed_dir/shared456.conf")
(
    export TENANT_CONFIG_DIR="$shared_managed_dir"
    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    get_tenant_credentials() { echo "shared config unexpectedly queried local credentials" >&2; return 1; }
    systemctl() { printf '%s\n' "$*" >> "$shared_managed_log"; }
    generate_tenant_config shared456 3104 4104 >/dev/null
)
[[ "$(sha256_file "$shared_managed_dir/shared456.env")" == "$shared_env_before" ]]
[[ "$(sha256_file "$shared_managed_dir/shared456.conf")" == "$shared_conf_before" ]]
grep -Fq 'stop supacloud-gotrue@shared456' "$shared_managed_log"
grep -Fq 'disable supacloud-gotrue@shared456' "$shared_managed_log"

if (
    export TENANT_CONFIG_DIR="$shared_managed_dir"
    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    systemctl() { return 1; }
    generate_tenant_config shared456 3104 4104 >/dev/null 2>&1
); then
    echo "shared GoTrue stop/disable failure was ignored" >&2
    exit 1
fi

# Environment-only shared detection cannot invent verifier config; a marker is required.
mkdir -p "$tmp_dir/unmarked-shared/shared789_gotrue.d"
printf '# Managed by SupaCloud Management API.\nLOCAL_SENTINEL=pgrst-env\n' > "$tmp_dir/unmarked-shared/shared789.env"
printf '# Managed by SupaCloud Management API.\njwt-secret = "dependent-local-secret"\n' > "$tmp_dir/unmarked-shared/shared789.conf"
printf '# Managed by SupaCloud Management API.\nLOCAL_SENTINEL=gotrue\n' > "$tmp_dir/unmarked-shared/shared789_gotrue.env"
printf '# Managed by SupaCloud Management API.\nLOCAL_SENTINEL=runtime\n' > "$tmp_dir/unmarked-shared/shared789_gotrue.d/runtime.env"
if (
    export TENANT_CONFIG_DIR="$tmp_dir/unmarked-shared"
    export SUPACLOUD_AUTH_RUNTIME_OWNER_REF="owner123"
    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    get_tenant_credentials() { echo "unmarked shared config queried credentials" >&2; return 1; }
    generate_tenant_config shared789 3105 4105 >/dev/null 2>&1
); then
    echo "unmarked shared runtime was regenerated by legacy shell" >&2
    exit 1
fi
grep -Fq 'dependent-local-secret' "$tmp_dir/unmarked-shared/shared789.conf"

# Unknown systemctl/control-plane state is not equivalent to an inactive owner.
if (
    export TENANT_CONFIG_DIR="$tmp_dir/unknown-control-plane"
    unset SUPACLOUD_AUTH_RUNTIME_OWNER_REF
    ensure_tenant_runtime_user() { printf 'tenant-test'; }
    systemctl() { return 1; }
    get_tenant_credentials() { echo "unknown control plane queried credentials" >&2; return 1; }
    generate_tenant_config uncertain123 3106 4106 >/dev/null 2>&1
); then
    echo "unknown control-plane state allowed legacy regeneration" >&2
    exit 1
fi
[[ ! -e "$tmp_dir/unknown-control-plane/uncertain123.conf" ]]

# A missing systemctl binary is also unknown, so stop cleanup must fail closed.
mkdir -p "$tmp_dir/no-systemctl-path"
if ! (
    export PATH="$tmp_dir/no-systemctl-path"
    export TENANT_CONFIG_DIR="$tmp_dir/no-systemctl-tenants"
    should_preserve_runtime_config_on_stop nosystemctl
); then
    echo "missing systemctl was treated as a known-inactive Management API" >&2
    exit 1
fi

# Stopping a Management API managed runtime must preserve its restartable config and runtime user.
managed_stop_dir="$tmp_dir/managed-stop"
managed_stop_log="$tmp_dir/managed-stop.log"
mkdir -p "$managed_stop_dir/managedstop_gotrue.d"
for managed_stop_file in \
    "$managed_stop_dir/managedstop.env" \
    "$managed_stop_dir/managedstop.conf" \
    "$managed_stop_dir/managedstop_gotrue.env" \
    "$managed_stop_dir/managedstop_gotrue.d/runtime.env"; do
    printf '# Managed by SupaCloud Management API.\nPRESERVE=true\n' > "$managed_stop_file"
done
(
    export TENANT_CONFIG_DIR="$managed_stop_dir"
    systemctl() { printf 'systemctl %s\n' "$*" >> "$managed_stop_log"; }
    userdel() { printf 'userdel %s\n' "$*" >> "$managed_stop_log"; }
    stop_runtime managedstop >/dev/null
)
for managed_stop_file in \
    "$managed_stop_dir/managedstop.env" \
    "$managed_stop_dir/managedstop.conf" \
    "$managed_stop_dir/managedstop_gotrue.env" \
    "$managed_stop_dir/managedstop_gotrue.d/runtime.env"; do
    [[ -f "$managed_stop_file" ]]
done
if grep -Fq 'userdel ' "$managed_stop_log"; then
    echo "managed runtime stop deleted the runtime user" >&2
    exit 1
fi

# Shared owner/JWKS config and its marker survive the same legacy stop path.
shared_stop_dir="$tmp_dir/shared-stop"
shared_stop_log="$tmp_dir/shared-stop.log"
mkdir -p "$shared_stop_dir"
printf '# Managed by SupaCloud Management API.\nJWT_SENTINEL=owner-jwks\n' > "$shared_stop_dir/sharedstop.env"
printf '# Managed by SupaCloud Management API.\njwt-secret = "owner-jwks"\n' > "$shared_stop_dir/sharedstop.conf"
printf 'owner123\n' > "$shared_stop_dir/sharedstop_gotrue.shared"
(
    export TENANT_CONFIG_DIR="$shared_stop_dir"
    systemctl() { printf 'systemctl %s\n' "$*" >> "$shared_stop_log"; }
    userdel() { printf 'userdel %s\n' "$*" >> "$shared_stop_log"; }
    stop_runtime sharedstop >/dev/null
)
grep -Fq 'owner-jwks' "$shared_stop_dir/sharedstop.conf"
[[ -f "$shared_stop_dir/sharedstop_gotrue.shared" ]]
if grep -Fq 'userdel ' "$shared_stop_log"; then
    echo "shared runtime stop deleted the runtime user" >&2
    exit 1
fi

# Legacy-owned config is still removed when the Management API is known inactive.
legacy_stop_dir="$tmp_dir/legacy-stop"
legacy_stop_log="$tmp_dir/legacy-stop.log"
mkdir -p "$legacy_stop_dir/legacystop_gotrue.d"
printf 'LEGACY=true\n' > "$legacy_stop_dir/legacystop.env"
printf 'legacy=true\n' > "$legacy_stop_dir/legacystop.conf"
printf 'LEGACY=true\n' > "$legacy_stop_dir/legacystop_gotrue.env"
printf 'LEGACY=true\n' > "$legacy_stop_dir/legacystop_gotrue.d/runtime.env"
(
    export TENANT_CONFIG_DIR="$legacy_stop_dir"
    systemctl() {
        if [ "$1" = is-active ] && [ "$2" = supacloud.service ]; then return 3; fi
        printf 'systemctl %s\n' "$*" >> "$legacy_stop_log"
    }
    userdel() { printf 'userdel %s\n' "$*" >> "$legacy_stop_log"; }
    stop_runtime legacystop >/dev/null
)
[[ ! -e "$legacy_stop_dir/legacystop.env" ]]
[[ ! -e "$legacy_stop_dir/legacystop.conf" ]]
[[ ! -e "$legacy_stop_dir/legacystop_gotrue.env" ]]
[[ ! -e "$legacy_stop_dir/legacystop_gotrue.d" ]]
grep -Fq 'userdel supacloud-legacystop' "$legacy_stop_log"

bash "${SCRIPT_DIR}/gotrue_upgrade.test.sh"
bash "${SCRIPT_DIR}/postrust_upgrade.test.sh"
bash "${SCRIPT_DIR}/postrust_build.test.sh"

echo "tenant runtime security checks passed"
