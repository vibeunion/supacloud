#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${ROOT_DIR}/dist}"
DEST="${SUPACLOUD_OPENXML_TEMPLATE_BIN:-/usr/local/bin/supacloud-openxml-helper}"

if [[ "$DEST" != /* || "$DEST" == */ ]]; then
    echo "destination must be an absolute file path: $DEST" >&2
    exit 1
fi

verify_sha256() {
    local file="$1"
    local expected="$2"
    local actual=""
    if command -v sha256sum >/dev/null 2>&1; then
        actual="$(sha256sum "$file" | awk '{print $1}')"
    elif command -v shasum >/dev/null 2>&1; then
        actual="$(shasum -a 256 "$file" | awk '{print $1}')"
    else
        echo "sha256sum or shasum is required to verify EXPECTED_SHA256" >&2
        exit 1
    fi
    if [[ "$actual" != "$expected" ]]; then
        echo "SHA-256 mismatch for $file: expected $expected, got $actual" >&2
        exit 1
    fi
}

SOURCE_BIN=""
if [[ -n "${PREBUILT_BIN:-}" ]]; then
    if [[ ! -f "$PREBUILT_BIN" ]]; then
        echo "PREBUILT_BIN does not exist: $PREBUILT_BIN" >&2
        exit 1
    fi
    if [[ -n "${EXPECTED_SHA256:-}" ]]; then
        verify_sha256 "$PREBUILT_BIN" "$EXPECTED_SHA256"
    fi
    SOURCE_BIN="$PREBUILT_BIN"
    echo "=> Installing prebuilt optional OpenXML helper (zero .NET runtime required)..."
else
    echo "=> Building the optional OpenXML helper from source..."
    OUT_DIR="$OUT_DIR" "${ROOT_DIR}/scripts/build_supacloud_openxml.sh"
    SOURCE_BIN="${OUT_DIR}/supacloud-openxml-helper"
fi

install -d "$(dirname "$DEST")"
install -m 0755 "$SOURCE_BIN" "$DEST"
echo "=> Installed: $DEST"
echo "=> No service was started; enable the Worker explicitly before use."
