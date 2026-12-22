#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${SCRIPT_DIR}/crates/realtime-gateway"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required to build supacloud-realtime-gateway. Install Rust from https://rustup.rs" >&2
    exit 1
fi

# shellcheck source=scripts/lib/rust_zig_build.sh
source "${SCRIPT_DIR}/scripts/lib/rust_zig_build.sh"

echo "=> Building supacloud-realtime-gateway (release)..."
TARGET="${SUPACLOUD_REALTIME_GATEWAY_TARGET:-}"
supacloud_cargo_build "$TARGET" --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml"
TARGET_BIN="$(supacloud_target_bin_path "${SCRIPT_DIR}/crates/target" "${CRATE_DIR}/target" "$TARGET" "release" "supacloud-realtime-gateway")"

if [[ ! -f "$TARGET_BIN" ]]; then
    echo "Build output not found at ${TARGET_BIN}" >&2
    exit 1
fi

OUTFILE="${SUPACLOUD_REALTIME_GATEWAY_OUTFILE:-supacloud-realtime-gateway}"
DEST_BIN="${OUT_DIR}/${OUTFILE}"
install -m 0755 "$TARGET_BIN" "$DEST_BIN"
echo "=> Successfully built: ${DEST_BIN}"

if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "$OUTFILE" > SHA256SUMS.realtime-gateway)
elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "$OUTFILE" > SHA256SUMS.realtime-gateway)
fi
