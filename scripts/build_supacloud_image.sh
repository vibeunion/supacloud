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
BUILD_ONNX=false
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
        --onnx)
            BUILD_ONNX=true
            ;;
        --all)
            BUILD_ALL=true
            ;;
        *)
            echo "Usage: $0 [--target <triple>] [--outfile supacloud-image] [--onnx|--all]" >&2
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

build_variant() {
    local variant="$1"
    local outfile="$2"
    local -a extra_args=()
    if [[ "$variant" == "onnx" ]]; then
        extra_args+=(--features onnx)
    fi

    echo "=> Building ${outfile} (release, variant=${variant})..."
    local target_bin
    if [[ -n "$TARGET" ]]; then
        cargo build --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml" --target "$TARGET" ${extra_args[@]+"${extra_args[@]}"}
        target_bin="${SCRIPT_DIR}/crates/target/${TARGET}/release/supacloud-image"
        if [[ ! -f "$target_bin" ]]; then
            target_bin="${CRATE_DIR}/target/${TARGET}/release/supacloud-image"
        fi
    else
        cargo build --release --locked --manifest-path "${CRATE_DIR}/Cargo.toml" ${extra_args[@]+"${extra_args[@]}"}
        target_bin="${SCRIPT_DIR}/crates/target/release/supacloud-image"
        if [[ ! -f "$target_bin" ]]; then
            target_bin="${CRATE_DIR}/target/release/supacloud-image"
        fi
    fi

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
    onnx_out="${std_out/supacloud-image/supacloud-image-onnx}"
    if [[ "$onnx_out" == "$std_out" ]]; then
        onnx_out="${std_out}-onnx"
    fi
    build_variant "standard" "$std_out"
    build_variant "onnx" "$onnx_out"
elif [[ "$BUILD_ONNX" == true ]]; then
    build_variant "onnx" "${EXPLICIT_OUTFILE:-supacloud-image-onnx}"
else
    build_variant "standard" "${EXPLICIT_OUTFILE:-supacloud-image}"
fi

if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "${BUILT_FILES[@]}" > SHA256SUMS.image)
elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "${BUILT_FILES[@]}" > SHA256SUMS.image)
fi
