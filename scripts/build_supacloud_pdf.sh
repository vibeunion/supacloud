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
    (cd "$CRATE_DIR" && cargo build --release --locked --features "$CARGO_FEATURES")
else
    (cd "$CRATE_DIR" && cargo build --release --locked)
fi
install -m 0755 \
    "${CRATE_DIR}/target/release/supacloud-pdf-helper" \
    "${OUT_DIR}/supacloud-pdf-helper"
echo "=> Successfully built: ${OUT_DIR}/supacloud-pdf-helper"
