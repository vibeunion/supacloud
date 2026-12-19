#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${SCRIPT_DIR}/crates/pdf-helper"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"
CARGO_FEATURES="${CARGO_FEATURES:-}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required to build supacloud-pdf-helper" >&2
    exit 1
fi

echo "=> Building supacloud-pdf-helper..."
if [[ -n "$CARGO_FEATURES" ]]; then
    cargo build --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml" --features "$CARGO_FEATURES"
else
    cargo build --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml"
fi

TARGET_BIN="${SCRIPT_DIR}/crates/target/release/supacloud-pdf-helper"
if [[ ! -f "$TARGET_BIN" ]]; then
    TARGET_BIN="${CRATE_DIR}/target/release/supacloud-pdf-helper"
fi
if [[ ! -f "$TARGET_BIN" ]]; then
    echo "Build output not found at ${TARGET_BIN}" >&2
    exit 1
fi

install -m 0755 "$TARGET_BIN" "${OUT_DIR}/supacloud-pdf-helper"
echo "=> Successfully built: ${OUT_DIR}/supacloud-pdf-helper"
