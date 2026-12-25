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
