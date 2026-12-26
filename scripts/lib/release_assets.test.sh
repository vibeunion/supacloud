#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=release_assets.sh
source "${SCRIPT_DIR}/release_assets.sh"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

observed_pages_file="$tmp/pages"
supacloud_fetch_release_json() {
    printf '%s\n' "$1" >> "$observed_pages_file"
    case "$1" in
        *page=1)
            printf '[{"tag_name":"compiler-v0.100.0","draft":false,"prerelease":false,"assets":[]}]\n'
            ;;
        *page=2)
            printf '[{"tag_name":"management-api-v0.172.0","draft":false,"prerelease":false,"assets":[]}]\n'
            ;;
        *page=3)
            printf '[{"tag_name":"management-api-v0.172.1","draft":false,"prerelease":false,"assets":[{"name":"supacloud-linux-amd64","browser_download_url":"https://github.com/vibeunion/supacloud/releases/download/management-api-v0.172.1/supacloud-linux-amd64"},{"name":"SHA256SUMS","browser_download_url":"https://github.com/vibeunion/supacloud/releases/download/management-api-v0.172.1/SHA256SUMS"}]}]\n'
            ;;
        *page=4)
            printf '[]\n'
            ;;
        *)
            return 1
            ;;
    esac
}
selected=$(supacloud_fetch_component_release management-api latest supacloud-linux-amd64)
[[ "$(jq -r '.tag_name' <<< "$selected")" == "management-api-v0.172.1" ]]
[[ "$(wc -l < "$observed_pages_file" | tr -d ' ')" == "3" ]]
grep -q 'per_page=100&page=1' "$observed_pages_file"
grep -q 'per_page=100&page=3' "$observed_pages_file"

calls_file="$tmp/calls"
supacloud_curl_release_asset() {
    printf 'asset:%s\n' "$1" >> "$calls_file"
    if [[ "$1" == https://proxy.example/* ]]; then
        return 1
    fi
    printf 'payload\n' > "$2"
}
supacloud_curl_release_json() {
    printf 'json:%s\n' "$1" >> "$calls_file"
    if [[ "$1" == https://proxy.example/* ]]; then
        return 1
    fi
    printf '{}\n' > "$2"
}
out="$tmp/out"
SUPACLOUD_GITHUB_PROXY="https://proxy.example/" supacloud_download_url "https://github.com/vibeunion/supacloud/releases/download/v/u" "$out"
SUPACLOUD_GITHUB_PROXY="https://proxy.example/" supacloud_download_release_metadata_url "https://api.github.com/repos/vibeunion/supacloud/releases" "$out"
[[ "$(sed -n '1p' "$calls_file")" == "asset:https://proxy.example/https://github.com/vibeunion/supacloud/releases/download/v/u" ]]
[[ "$(sed -n '2p' "$calls_file")" == "asset:https://github.com/vibeunion/supacloud/releases/download/v/u" ]]
[[ "$(sed -n '3p' "$calls_file")" == "json:https://proxy.example/https://api.github.com/repos/vibeunion/supacloud/releases" ]]
[[ "$(sed -n '4p' "$calls_file")" == "json:https://api.github.com/repos/vibeunion/supacloud/releases" ]]

fake_bin="$tmp/bin"
mkdir -p "$fake_bin"
cat > "$fake_bin/gh" <<'FAKE'
#!/usr/bin/env bash
if [[ "$1" == "attestation" && "$2" == "verify" ]]; then
    printf '%s\n' "$*" > "$FAKE_GH_LOG"
    exit 0
fi
exit 1
FAKE
chmod 755 "$fake_bin/gh"
log="$tmp/gh.log"
attestation_url_file="$tmp/attestation-url"
: > "$log"
release_json=$(jq -nc '{assets:[{name:"SUPACLOUD-RELEASE.attestation.jsonl",browser_download_url:"https://github.com/vibeunion/supacloud/releases/download/management-api-v0.172.1/SUPACLOUD-RELEASE.attestation.jsonl"}]}')
supacloud_fetch_release_attestation_bundle() {
    supacloud_release_asset_url "$1" SUPACLOUD-RELEASE.attestation.jsonl > "$attestation_url_file"
    printf 'bundle\n' > "$2"
}
supacloud_attestation_verifier_available() { return 0; }
supacloud_prepare_attestation_trusted_root() { printf '{}\n' > "$1"; }
supacloud_record_integrity_mode() { :; }
PATH="$fake_bin:$PATH" FAKE_GH_LOG="$log" supacloud_verify_release_attestation "$out" "$release_json"
[[ "$(cat "$attestation_url_file")" == "https://github.com/vibeunion/supacloud/releases/download/management-api-v0.172.1/SUPACLOUD-RELEASE.attestation.jsonl" ]]
grep -q -- "--bundle $tmp/supacloud-attestation.*/bundle.jsonl" "$log" || grep -q -- "--bundle" "$log"
grep -q -- "--deny-self-hosted-runners" "$log"

echo 'release_assets.test.sh: OK (pagination, proxy-first fallback, same-release attestation)'

# Multicall alias staging tests (run in subshell to isolate stubs)
(
    if ! command -v sha256sum >/dev/null 2>&1; then
        mkdir -p "$tmp/sha-bin"
        cat > "$tmp/sha-bin/sha256sum" <<'EOF'
#!/usr/bin/env bash
exec shasum -a 256 "$@"
EOF
        chmod +x "$tmp/sha-bin/sha256sum"
        export PATH="$tmp/sha-bin:${PATH}"
    fi

    file_inode() {
        if stat -c '%i' "$1" >/dev/null 2>&1; then
            stat -c '%i' "$1"
        else
            stat -f '%i' "$1"
        fi
    }

    canonical_bin="$tmp/supacloud-platformd-linux-amd64"
    printf '#!/bin/sh\necho platformd\n' > "$canonical_bin"
    chmod 0755 "$canonical_bin"
    canonical_sha="$(sha256sum "$canonical_bin" | awk '{print $1}')"
    other_sha="0000000000000000000000000000000000000000000000000000000000000000"

    sums_file="$tmp/SHA256SUMS.multicall"
    printf '%s  supacloud-opsd-linux-amd64\n%s  supacloud-data-gateway-linux-amd64\n' \
        "$canonical_sha" "$other_sha" > "$sums_file"

    alias_release_json='{"assets":[
      {"name":"SHA256SUMS","browser_download_url":"https://example.test/SHA256SUMS"},
      {"name":"supacloud-opsd-linux-amd64","browser_download_url":"https://example.test/supacloud-opsd-linux-amd64"},
      {"name":"supacloud-data-gateway-linux-amd64","browser_download_url":"https://example.test/supacloud-data-gateway-linux-amd64"}
    ]}'

    download_calls_file="$tmp/multicall-download-calls"
    : > "$download_calls_file"

    supacloud_download_release_metadata_url() {
        cp "$sums_file" "$2"
    }
    supacloud_download_release_asset() {
        local asset_name="$2"
        local destination="$3"
        printf '%s\n' "$asset_name" >> "$download_calls_file"
        printf '#!/bin/sh\necho distinct-%s\n' "$asset_name" > "$destination"
        chmod 0755 "$destination"
    }
    supacloud_validate_binary() {
        [[ -f "$1" ]]
    }

    match_dst="$tmp/dist/supacloud-opsd-linux-amd64"
    supacloud_stage_release_asset_or_multicall_alias \
        "$alias_release_json" "supacloud-opsd-linux-amd64" "$match_dst" "$canonical_bin"
    [[ -f "$match_dst" ]]
    [[ "$(file_inode "$match_dst")" == "$(file_inode "$canonical_bin")" ]]
    [[ ! -s "$download_calls_file" ]]

    diff_dst="$tmp/dist/supacloud-data-gateway-linux-amd64"
    supacloud_stage_release_asset_or_multicall_alias \
        "$alias_release_json" "supacloud-data-gateway-linux-amd64" "$diff_dst" "$canonical_bin"
    [[ -f "$diff_dst" ]]
    [[ "$(file_inode "$diff_dst")" != "$(file_inode "$canonical_bin")" ]]
    [[ "$(cat "$download_calls_file")" == "supacloud-data-gateway-linux-amd64" ]]

    missing_dst="$tmp/dist/supacloud-missing-linux-amd64"
    if supacloud_stage_release_asset_or_multicall_alias \
        "$alias_release_json" "supacloud-missing-linux-amd64" "$missing_dst" "$canonical_bin" 2>/dev/null; then
        echo "expected missing release asset staging to fail" >&2
        exit 1
    fi
    [[ ! -e "$missing_dst" ]]
)

echo 'release_assets.test.sh: OK (multicall alias staging)'
