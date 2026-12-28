#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${SCRIPT_DIR}/crates/office-converter"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required to build supacloud-office-converter" >&2
    exit 1
fi

# shellcheck source=scripts/lib/rust_zig_build.sh
source "${SCRIPT_DIR}/scripts/lib/rust_zig_build.sh"

TARGET="${SUPACLOUD_OFFICE_TARGET:-}"
echo "=> Building supacloud-office-converter..."
supacloud_cargo_build "$TARGET" --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml" --bin supacloud-office-converter

TARGET_BIN="$(supacloud_target_bin_path "${SCRIPT_DIR}/crates/target" "${CRATE_DIR}/target" "$TARGET" "release" "supacloud-office-converter")"
if [[ ! -f "$TARGET_BIN" ]]; then
    echo "Build output not found at ${TARGET_BIN}" >&2
    exit 1
fi

install -m 0755 "$TARGET_BIN" "${OUT_DIR}/supacloud-office-converter"
echo "=> Successfully built: ${OUT_DIR}/supacloud-office-converter"
