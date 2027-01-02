#!/usr/bin/env bash

# Build the temporary SupaCloud Postrust v6.0.0 layer.
#
# This is not an upstream Postrust release. Upstream v6.0.0 already incorporates
# the retired null-RPC, '+' query decoding, sqlx 0.9.1, and REST compatibility
# fixes; this script applies the SupaCloud patch (multi-schema GraphQL type-name
# sanitization and signal-only subscription NOTIFY payload), then produces
# a deterministic OCI-style layer for the installer. The resulting binary and
# layer digests are pinned in scripts/lib/postrust_pin.sh.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_VERSION="${POSTRUST_SOURCE_VERSION:-v6.0.0}"
SOURCE_SHA256="0bb1f0a7578b2ba0c9767d57841c9b0e2453c03be86d3671802ea11f4de08510"
PATCH_FILE="${ROOT_DIR}/docs/patches/postrust-v6.0.0-graphql-type-names.patch"
PATCH_SHA256="6b5f3a7cc17123ab5f107f7af01a2635b5c35342c2c3a9e9fbdca9a1e2442bde"
UNPATCHED_BINARY_SHA256="4bb6634fd745a83bb2138699aef70d70e79f88d65919806f3bd2f50b39e262d9"
EXPECTED_BINARY_SHA256="${POSTRUST_EXPECTED_BINARY_SHA256:-}"
EXPECTED_LAYER_SHA256="${POSTRUST_EXPECTED_LAYER_SHA256:-}"
OUTPUT_DIR="${1:-${ROOT_DIR}/dist/postrust-v6.0.0-supacloud.2}"
ASSET_NAME="postrust-v6.0.0-supacloud.2-linux-amd64.tar.gz"

fail() {
    printf 'build_postrust_temporary_fixes: %s\n' "$*" >&2
    exit 1
}

command -v cargo >/dev/null 2>&1 || fail "cargo is required; install Rust 1.98.1 from https://rustup.rs"
command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v patch >/dev/null 2>&1 || fail "patch is required"
[[ -f "$PATCH_FILE" ]] || fail "missing patch: $PATCH_FILE"

actual_patch_sha256=$(sha256sum "$PATCH_FILE" | awk '{print $1}')
[[ "$actual_patch_sha256" == "$PATCH_SHA256" ]] || \
    fail "patch SHA256 mismatch: ${actual_patch_sha256}"

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/postrust-temporary-fixes.XXXXXX")
trap 'rm -rf -- "$work_dir"' EXIT HUP INT TERM

source_archive="${work_dir}/postrust-${SOURCE_VERSION}.tar.gz"
curl -fsSL --proto '=https' --proto-redir '=https' \
    --retry 3 --retry-delay 2 --retry-max-time 180 \
    --connect-timeout 15 --max-time 180 \
    -o "$source_archive" \
    "https://github.com/postrust/postrust/archive/refs/tags/${SOURCE_VERSION}.tar.gz"

actual_source_sha256=$(sha256sum "$source_archive" | awk '{print $1}')
[[ "$actual_source_sha256" == "$SOURCE_SHA256" ]] || \
    fail "source archive SHA256 mismatch: ${actual_source_sha256}"

tar -xzf "$source_archive" -C "$work_dir"
source_dir="${work_dir}/postrust-${SOURCE_VERSION#v}"
[[ -d "$source_dir" ]] || fail "source directory is missing: $source_dir"

(
    cd "$source_dir"
    patch --batch --forward -p1 < "$PATCH_FILE"
    awk '/^name = "sqlx"$/{getline; if ($0 == "version = \"0.9.1\"") found=1} END{exit !found}' Cargo.lock \
        || fail "Cargo.lock does not lock sqlx 0.9.1"
    cargo build --release --locked -p postrust-server --features admin-ui,otel
)

built_binary="${source_dir}/target/release/postrust"
[[ -x "$built_binary" ]] || fail "release binary is missing"
actual_binary_sha256=$(sha256sum "$built_binary" | awk '{print $1}')
[[ "$actual_binary_sha256" != "$UNPATCHED_BINARY_SHA256" ]] || \
    fail "built binary matches unpatched upstream binary"
if [[ -n "$EXPECTED_BINARY_SHA256" && "$actual_binary_sha256" != "$EXPECTED_BINARY_SHA256" ]]; then
    fail "binary SHA256 mismatch: ${actual_binary_sha256}"
fi

mkdir -p "${work_dir}/layer/usr/local/bin"
install -m 0755 "$built_binary" "${work_dir}/layer/usr/local/bin/postrust"
(
    cd "${work_dir}/layer"
    tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --format=gnu \
        -cf - usr/local/bin/postrust | gzip -n -9 > "${work_dir}/${ASSET_NAME}"
)
actual_layer_sha256=$(sha256sum "${work_dir}/${ASSET_NAME}" | awk '{print $1}')
if [[ -n "$EXPECTED_LAYER_SHA256" && "$actual_layer_sha256" != "$EXPECTED_LAYER_SHA256" ]]; then
    fail "layer SHA256 mismatch: ${actual_layer_sha256}"
fi

mkdir -p "$OUTPUT_DIR"
install -m 0644 "${work_dir}/${ASSET_NAME}" "${OUTPUT_DIR}/${ASSET_NAME}"
install -m 0644 "$PATCH_FILE" "${OUTPUT_DIR}/postrust-v6.0.0-graphql-type-names.patch"
cat > "${OUTPUT_DIR}/postrust-pin.env" <<EOF
SUPACLOUD_POSTRUST_TEMPORARY_VERSION="v6.0.0+supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG="postrust-v6.0.0-supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_ASSET_NAME="${ASSET_NAME}"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256="${actual_layer_sha256}"
SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256="${actual_binary_sha256}"
EOF
(
    cd "$OUTPUT_DIR"
    sha256sum "$ASSET_NAME" postrust-v6.0.0-graphql-type-names.patch postrust-pin.env > SHA256SUMS
)

printf 'built %s\n' "${OUTPUT_DIR}/${ASSET_NAME}"
printf 'binary sha256 %s\n' "$actual_binary_sha256"
printf 'layer sha256 %s\n' "$actual_layer_sha256"
