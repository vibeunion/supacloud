#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_DIR="${SCRIPT_DIR}/packages/management-api"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

mkdir -p "$OUT_DIR"

if ! command -v bun >/dev/null 2>&1; then
    echo "bun is required to build supacloud-image. Install it from https://bun.sh" >&2
    exit 1
fi

TARGET="${SUPACLOUD_IMAGE_TARGET:-}"
OUTFILE="${SUPACLOUD_IMAGE_OUTFILE:-supacloud-image}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --target=*) TARGET="${1#*=}" ;;
        --target)
            [[ $# -ge 2 ]] || {
                echo "--target requires a Bun target such as bun-linux-x64" >&2
                exit 2
            }
            TARGET="$2"
            shift
            ;;
        --outfile=*) OUTFILE="${1#*=}" ;;
        --outfile)
            [[ $# -ge 2 ]] || {
                echo "--outfile requires a file name" >&2
                exit 2
            }
            OUTFILE="$2"
            shift
            ;;
        *)
            echo "Usage: $0 [--target bun-linux-x64] [--outfile supacloud-image]" >&2
            exit 2
            ;;
    esac
    shift
done

if [[ -z "$TARGET" ]]; then
    case "$(uname -s)/$(uname -m)" in
        Linux/x86_64|Linux/amd64) TARGET="bun-linux-x64" ;;
        Linux/aarch64|Linux/arm64) TARGET="bun-linux-arm64" ;;
        Darwin/arm64) TARGET="bun-darwin-arm64" ;;
        Darwin/x86_64) TARGET="bun-darwin-x64" ;;
        *)
            echo "Unsupported build host: $(uname -s)/$(uname -m). Pass --target explicitly." >&2
            exit 1
            ;;
    esac
fi

case "$TARGET" in
    bun-linux-x64)
        INSTALL_OS="linux"
        INSTALL_CPU="x64"
        INSTALL_LIBC="glibc"
        NATIVE_PACKAGE="@napi-rs/image-linux-x64-gnu"
        CANVAS_PACKAGE="@napi-rs/canvas-linux-x64-gnu"
        ;;
    bun-linux-arm64)
        INSTALL_OS="linux"
        INSTALL_CPU="arm64"
        INSTALL_LIBC="glibc"
        NATIVE_PACKAGE="@napi-rs/image-linux-arm64-gnu"
        CANVAS_PACKAGE="@napi-rs/canvas-linux-arm64-gnu"
        ;;
    bun-linux-x64-musl)
        INSTALL_OS="linux"
        INSTALL_CPU="x64"
        INSTALL_LIBC="musl"
        NATIVE_PACKAGE="@napi-rs/image-linux-x64-musl"
        CANVAS_PACKAGE="@napi-rs/canvas-linux-x64-musl"
        ;;
    bun-linux-arm64-musl)
        INSTALL_OS="linux"
        INSTALL_CPU="arm64"
        INSTALL_LIBC="musl"
        NATIVE_PACKAGE="@napi-rs/image-linux-arm64-musl"
        CANVAS_PACKAGE="@napi-rs/canvas-linux-arm64-musl"
        ;;
    bun-darwin-x64)
        INSTALL_OS="darwin"
        INSTALL_CPU="x64"
        INSTALL_LIBC=""
        NATIVE_PACKAGE="@napi-rs/image-darwin-x64"
        CANVAS_PACKAGE="@napi-rs/canvas-darwin-x64"
        ;;
    bun-darwin-arm64)
        INSTALL_OS="darwin"
        INSTALL_CPU="arm64"
        INSTALL_LIBC=""
        NATIVE_PACKAGE="@napi-rs/image-darwin-arm64"
        CANVAS_PACKAGE="@napi-rs/canvas-darwin-arm64"
        ;;
    *)
        echo "Unsupported image target: $TARGET" >&2
        exit 1
        ;;
esac

if [[ ! -d "${API_DIR}/node_modules/${NATIVE_PACKAGE}" ||
      ! -d "${API_DIR}/node_modules/${CANVAS_PACKAGE}" ]]; then
    install_args=(install --frozen-lockfile --os "$INSTALL_OS" --cpu "$INSTALL_CPU")
    if [[ -n "$INSTALL_LIBC" ]]; then
        install_args+=(--libc "$INSTALL_LIBC")
    fi
    (cd "$API_DIR" && bun "${install_args[@]}" 2>/dev/null) ||
        (cd "$API_DIR" && bun "${install_args[@]}")
fi

echo "=> Building supacloud-image (${TARGET})..."
(cd "$API_DIR" && bun build src/image-service/main.ts --compile --target="$TARGET" --outfile="${OUT_DIR}/${OUTFILE}")

DEST_BIN="${OUT_DIR}/${OUTFILE}"
if [[ ! -x "$DEST_BIN" ]]; then
    echo "Build output not found at ${DEST_BIN}" >&2
    exit 1
fi
echo "=> Successfully built: ${DEST_BIN}"

if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "$OUTFILE" > "SHA256SUMS.${OUTFILE}")
elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "$OUTFILE" > "SHA256SUMS.${OUTFILE}")
fi
