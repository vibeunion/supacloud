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

echo "=> Building supacloud-office-converter..."
cargo build --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml"

TARGET_BIN="${SCRIPT_DIR}/crates/target/release/supacloud-office-converter"
if [[ ! -f "$TARGET_BIN" ]]; then
    TARGET_BIN="${CRATE_DIR}/target/release/supacloud-office-converter"
fi
if [[ ! -f "$TARGET_BIN" ]]; then
    echo "Build output not found at ${TARGET_BIN}" >&2
    exit 1
fi

install -m 0755 "$TARGET_BIN" "${OUT_DIR}/supacloud-office-converter"
echo "=> Successfully built: ${OUT_DIR}/supacloud-office-converter"
