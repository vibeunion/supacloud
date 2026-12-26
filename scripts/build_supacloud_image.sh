#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${SCRIPT_DIR}/crates/image-gateway"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required to build supacloud-image. Install Rust from https://rustup.rs" >&2
    exit 1
fi

TARGET="${SUPACLOUD_IMAGE_TARGET:-}"
EXPLICIT_OUTFILE="${SUPACLOUD_IMAGE_OUTFILE:-}"
BUILD_CANDLE=false
BUILD_ALL=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --target=*) TARGET="${1#*=}" ;;
        --target)
            [[ $# -ge 2 ]] || {
                echo "--target requires a Rust target triple (or legacy bun-* target)" >&2
                exit 2
            }
            TARGET="$2"
            shift
            ;;
        --outfile=*) EXPLICIT_OUTFILE="${1#*=}" ;;
        --outfile)
            [[ $# -ge 2 ]] || {
                echo "--outfile requires a file name" >&2
                exit 2
            }
            EXPLICIT_OUTFILE="$2"
            shift
            ;;
        --candle)
            BUILD_CANDLE=true
            ;;
        --all)
            BUILD_ALL=true
            ;;
        *)
            echo "Usage: $0 [--target <triple>] [--outfile supacloud-image] [--candle|--all]" >&2
            exit 2
            ;;
    esac
    shift
done

case "$TARGET" in
    bun-linux-x64) TARGET="x86_64-unknown-linux-gnu" ;;
    bun-linux-arm64) TARGET="aarch64-unknown-linux-gnu" ;;
    bun-linux-x64-musl) TARGET="x86_64-unknown-linux-musl" ;;
    bun-linux-arm64-musl) TARGET="aarch64-unknown-linux-musl" ;;
    bun-darwin-x64) TARGET="x86_64-apple-darwin" ;;
    bun-darwin-arm64) TARGET="aarch64-apple-darwin" ;;
esac

# shellcheck source=scripts/lib/rust_zig_build.sh
source "${SCRIPT_DIR}/scripts/lib/rust_zig_build.sh"

build_variant() {
    local variant="$1"
    local outfile="$2"
    local -a extra_args=()
    if [[ "$variant" == "candle" ]]; then
        extra_args+=(--features candle)
    fi

    echo "=> Building ${outfile} (release, variant=${variant})..."
    supacloud_cargo_build "$TARGET" --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml" ${extra_args[@]+"${extra_args[@]}"}
    local target_bin
    target_bin="$(supacloud_target_bin_path "${CARGO_TARGET_DIR:-${SCRIPT_DIR}/crates/target}" "${CRATE_DIR}/target" "$TARGET" "release" "supacloud-image")"

    if [[ ! -f "$target_bin" ]]; then
        echo "Build output not found at ${target_bin}" >&2
        exit 1
    fi

    local dest_bin="${OUT_DIR}/${outfile}"
    install -m 0755 "$target_bin" "$dest_bin"
    echo "=> Successfully built: ${dest_bin}"
    BUILT_FILES+=("$outfile")
}

BUILT_FILES=()
if [[ "$BUILD_ALL" == true ]]; then
    std_out="${EXPLICIT_OUTFILE:-supacloud-image}"
    candle_out="${std_out/supacloud-image/supacloud-image-candle}"
    if [[ "$candle_out" == "$std_out" ]]; then
        candle_out="${std_out}-candle"
    fi
    build_variant "standard" "$std_out"
    build_variant "candle" "$candle_out"
elif [[ "$BUILD_CANDLE" == true ]]; then
    build_variant "candle" "${EXPLICIT_OUTFILE:-supacloud-image-candle}"
else
    build_variant "standard" "${EXPLICIT_OUTFILE:-supacloud-image}"
fi

if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "${BUILT_FILES[@]}" > SHA256SUMS.image)
elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "${BUILT_FILES[@]}" > SHA256SUMS.image)
fi
