#!/usr/bin/env bash

# Build the temporary SupaCloud Postrust v3.5.0 layer.
#
# This is not an upstream Postrust release. It applies the three REST/GraphQL
# fixes that the official v3.5.0 binary still lacks plus the sqlx 0.9.1
# pool/transaction fixes, then produces a deterministic OCI-style layer for the
# installer. The resulting binary and layer digests are pinned in
# scripts/lib/postrust_pin.sh.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_VERSION="${POSTRUST_SOURCE_VERSION:-v3.5.0}"
SOURCE_SHA256="0faba77399e71d9ca1861063d7872c970f2a0187165c8ea07e01d7dbb51057b9"
PATCH_FILE="${ROOT_DIR}/docs/patches/postrust-v3.5.0-temporary-fixes.patch"
SQLX_PATCH_FILE="${ROOT_DIR}/docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch"
UNPATCHED_BINARY_SHA256="286d7268b39bfed6542baf47222c395c2924e7aa903f536fd89fcb7781f5a1aa"
PREVIOUS_V1_BINARY_SHA256="917525d89f2fdd74ab2de9280c7066c07b6fe6216623a04f2e083ad62b144760"
EXPECTED_BINARY_SHA256="${POSTRUST_EXPECTED_BINARY_SHA256:-}"
EXPECTED_LAYER_SHA256="${POSTRUST_EXPECTED_LAYER_SHA256:-}"
OUTPUT_DIR="${1:-${ROOT_DIR}/dist/postrust-v3.5.0-supacloud.2}"
ASSET_NAME="postrust-v3.5.0-supacloud.2-linux-amd64.tar.gz"

fail() {
    printf 'build_postrust_temporary_fixes: %s\n' "$*" >&2
    exit 1
}

command -v cargo >/dev/null 2>&1 || fail "cargo is required; install Rust 1.94.1 from https://rustup.rs"
command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v patch >/dev/null 2>&1 || fail "patch is required"
[[ -f "$PATCH_FILE" ]] || fail "missing patch: $PATCH_FILE"
[[ -f "$SQLX_PATCH_FILE" ]] || fail "missing sqlx patch: $SQLX_PATCH_FILE"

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
    patch --batch --forward -p1 < "$SQLX_PATCH_FILE"
    awk '/^name = "sqlx"$/{getline; if ($0 == "version = \"0.9.1\"") found=1} END{exit !found}' Cargo.lock \
        || fail "Cargo.lock was not upgraded to sqlx 0.9.1"
    cargo build --release --locked -p postrust-server --features admin-ui,otel
)

built_binary="${source_dir}/target/release/postrust"
[[ -x "$built_binary" ]] || fail "release binary is missing"
actual_binary_sha256=$(sha256sum "$built_binary" | awk '{print $1}')
[[ "$actual_binary_sha256" != "$UNPATCHED_BINARY_SHA256" ]] || \
    fail "built binary matches unpatched upstream binary"
[[ "$actual_binary_sha256" != "$PREVIOUS_V1_BINARY_SHA256" ]] || \
    fail "built binary matches v3.5.0+supacloud.1 without sqlx 0.9.1"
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
install -m 0644 "$PATCH_FILE" "${OUTPUT_DIR}/postrust-v3.5.0-temporary-fixes.patch"
install -m 0644 "$SQLX_PATCH_FILE" "${OUTPUT_DIR}/postrust-v3.5.0-sqlx-0.9.1.patch"
cat > "${OUTPUT_DIR}/postrust-pin.env" <<EOF
SUPACLOUD_POSTRUST_TEMPORARY_VERSION="v3.5.0+supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG="postrust-v3.5.0-supacloud.2"
SUPACLOUD_POSTRUST_TEMPORARY_ASSET_NAME="${ASSET_NAME}"
SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256="${actual_layer_sha256}"
SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256="${actual_binary_sha256}"
EOF
(
    cd "$OUTPUT_DIR"
    sha256sum "$ASSET_NAME" postrust-v3.5.0-temporary-fixes.patch postrust-v3.5.0-sqlx-0.9.1.patch postrust-pin.env > SHA256SUMS
)

printf 'built %s\n' "${OUTPUT_DIR}/${ASSET_NAME}"
printf 'binary sha256 %s\n' "$actual_binary_sha256"
printf 'layer sha256 %s\n' "$actual_layer_sha256"
