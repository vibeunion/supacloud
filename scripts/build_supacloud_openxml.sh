#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${SCRIPT_DIR}/crates/office-converter"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required only for local source builds of supacloud-openxml-helper." >&2
    echo "For zero-toolchain environments, install a prebuilt CI artifact with PREBUILT_BIN=/path/to/bin scripts/install_supacloud_openxml.sh." >&2
    exit 1
fi

# shellcheck source=scripts/lib/rust_zig_build.sh
source "${SCRIPT_DIR}/scripts/lib/rust_zig_build.sh"

TARGET="${SUPACLOUD_OPENXML_TARGET:-}"
if [[ -z "$TARGET" && -n "${RID:-}" ]]; then
    case "${RID}" in
        linux-x64) TARGET="x86_64-unknown-linux-musl" ;;
        linux-arm64) TARGET="aarch64-unknown-linux-musl" ;;
        osx-arm64|osx-x64) TARGET="" ;;
        *)
            echo "unsupported RID '${RID}'; set SUPACLOUD_OPENXML_TARGET explicitly" >&2
            exit 1
            ;;
    esac
fi

echo "=> Building supacloud-openxml-helper (pure Rust)..."
supacloud_cargo_build "$TARGET" --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml" --bin supacloud-openxml-helper

TARGET_BIN="$(supacloud_target_bin_path "${SCRIPT_DIR}/crates/target" "${CRATE_DIR}/target" "$TARGET" "release" "supacloud-openxml-helper")"
if [[ ! -f "$TARGET_BIN" ]]; then
    echo "Build output not found at ${TARGET_BIN}" >&2
    exit 1
fi

install -m 0755 "$TARGET_BIN" "${OUT_DIR}/supacloud-openxml-helper"
echo "=> Successfully built: ${OUT_DIR}/supacloud-openxml-helper"
