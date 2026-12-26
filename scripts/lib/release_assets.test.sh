#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/release_assets.sh"

TMPDIR_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_ROOT"' EXIT

# Provide sha256sum fallback for macOS hosts without coreutils.
if ! command -v sha256sum >/dev/null 2>&1; then
    mkdir -p "${TMPDIR_ROOT}/bin"
    cat > "${TMPDIR_ROOT}/bin/sha256sum" <<'EOF'
#!/usr/bin/env bash
exec shasum -a 256 "$@"
EOF
    chmod +x "${TMPDIR_ROOT}/bin/sha256sum"
    export PATH="${TMPDIR_ROOT}/bin:${PATH}"
fi

file_inode() {
    if stat -c '%i' "$1" >/dev/null 2>&1; then
        stat -c '%i' "$1"
    else
        stat -f '%i' "$1"
    fi
}

fail() {
    printf 'FAIL: %s\n' "$1" >&2
    exit 1
}

CANONICAL_BIN="${TMPDIR_ROOT}/supacloud-platformd-linux-amd64"
printf '#!/bin/sh\necho platformd\n' > "$CANONICAL_BIN"
chmod 0755 "$CANONICAL_BIN"
CANONICAL_SHA="$(sha256sum "$CANONICAL_BIN" | awk '{print $1}')"
OTHER_SHA="0000000000000000000000000000000000000000000000000000000000000000"

SUMS_FILE="${TMPDIR_ROOT}/SHA256SUMS"
printf '%s  supacloud-opsd-linux-amd64\n%s  supacloud-data-gateway-linux-amd64\n' \
    "$CANONICAL_SHA" "$OTHER_SHA" > "$SUMS_FILE"

RELEASE_JSON='{"assets":[
  {"name":"SHA256SUMS","browser_download_url":"https://example.test/SHA256SUMS"},
  {"name":"supacloud-opsd-linux-amd64","browser_download_url":"https://example.test/supacloud-opsd-linux-amd64"},
  {"name":"supacloud-data-gateway-linux-amd64","browser_download_url":"https://example.test/supacloud-data-gateway-linux-amd64"}
]}'

DOWNLOAD_CALLS_FILE="${TMPDIR_ROOT}/download-calls"
: > "$DOWNLOAD_CALLS_FILE"

supacloud_download_release_metadata_url() {
    local _url="$1"
    local out="$2"
    cp "$SUMS_FILE" "$out"
}

supacloud_download_release_asset() {
    local _release="$1"
    local asset_name="$2"
    local destination="$3"
    local _kind="$4"
    printf '%s\n' "$asset_name" >> "$DOWNLOAD_CALLS_FILE"
    printf '#!/bin/sh\necho distinct-%s\n' "$asset_name" > "$destination"
    chmod 0755 "$destination"
}

supacloud_validate_binary() {
    [[ -f "$1" ]]
}

# 1. Matching SHA-256 hardlinks canonical binary without downloading again.
MATCH_DST="${TMPDIR_ROOT}/dist/supacloud-opsd-linux-amd64"
supacloud_stage_release_asset_or_multicall_alias \
    "$RELEASE_JSON" "supacloud-opsd-linux-amd64" "$MATCH_DST" "$CANONICAL_BIN"
[[ -f "$MATCH_DST" ]] || fail "matched alias was not staged"
[[ "$(file_inode "$MATCH_DST")" == "$(file_inode "$CANONICAL_BIN")" ]] \
    || fail "matched alias should share inode with canonical binary"
[[ ! -s "$DOWNLOAD_CALLS_FILE" ]] \
    || fail "matched alias should not invoke supacloud_download_release_asset"

# 2. Different SHA-256 falls back to independent verified download.
DIFF_DST="${TMPDIR_ROOT}/dist/supacloud-data-gateway-linux-amd64"
supacloud_stage_release_asset_or_multicall_alias \
    "$RELEASE_JSON" "supacloud-data-gateway-linux-amd64" "$DIFF_DST" "$CANONICAL_BIN"
[[ -f "$DIFF_DST" ]] || fail "distinct alias was not downloaded"
[[ "$(file_inode "$DIFF_DST")" != "$(file_inode "$CANONICAL_BIN")" ]] \
    || fail "distinct alias should not share inode with canonical binary"
[[ "$(cat "$DOWNLOAD_CALLS_FILE")" == "supacloud-data-gateway-linux-amd64" ]] \
    || fail "distinct alias should invoke supacloud_download_release_asset once"

# 3. Missing asset in release JSON fails closed.
MISSING_DST="${TMPDIR_ROOT}/dist/supacloud-missing-linux-amd64"
if supacloud_stage_release_asset_or_multicall_alias \
    "$RELEASE_JSON" "supacloud-missing-linux-amd64" "$MISSING_DST" "$CANONICAL_BIN" 2>/dev/null; then
    fail "missing release asset must fail closed"
fi
[[ ! -e "$MISSING_DST" ]] || fail "missing asset must not create destination file"

printf 'PASS: release_assets multicall alias tests\n'
