#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=postrust_pin.sh
source "${SCRIPT_DIR}/postrust_pin.sh"

patch_file="${SCRIPT_DIR}/../../docs/patches/${SUPACLOUD_POSTRUST_PATCH_ID}.patch"
build_script="${SCRIPT_DIR}/../build_supacloud_postrust.sh"
upgrade_script="${SCRIPT_DIR}/postgrest_upgrade.sh"
dockerfile="${SCRIPT_DIR}/../../docker/self-host/postrust/Dockerfile"

[[ -f "$patch_file" && -f "$build_script" && -f "$upgrade_script" && -f "$dockerfile" ]]
actual_patch=$(sha256sum "$patch_file" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')
[[ "$actual_patch" == "$SUPACLOUD_POSTRUST_PATCH_SHA256" ]]

grep -Fq 'supacloud_build_patched_postrust' "$upgrade_script"
grep -Fq 'cargo build --release --locked -p postrust-server' "$build_script"
grep -Fq "$SUPACLOUD_POSTRUST_PATCH_ID" "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq 'org.supacloud.postrust.patch="postrust-v3.4.0-null-rpc-args"' "$dockerfile"
grep -Fq 'SUPACLOUD_POSTRUST_SKIP_RUST_INSTALL=1' "$dockerfile"
if grep -Fq 'registry-1.docker.io/v2/postrust/postrust/blobs/${SUPACLOUD_POSTRUST_LAYER_AMD64}' "$upgrade_script"; then
    echo "default Postrust upgrade still selects the official image layer" >&2
    exit 1
fi
if grep -Fq "SUPACLOUD_POSTRUST_BINARY_AMD64_SHA256=\"${SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256}\"" "$upgrade_script"; then
    echo "default Postrust upgrade still pins the unpatched official binary" >&2
    exit 1
fi
grep -Fq "$SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256" "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq "$SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256" "${SCRIPT_DIR}/postrust_pin.sh"
grep -Fq 'SUPACLOUD_POSTRUST_RUSTC_VERSION="1.98.1"' "${SCRIPT_DIR}/postrust_pin.sh"

echo "Postrust source-build and temporary-layer checks passed"
