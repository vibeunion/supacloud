#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${ROOT_DIR}/dist}"
DEST="${SUPACLOUD_OPENXML_TEMPLATE_BIN:-/usr/local/bin/supacloud-openxml-helper}"
RELEASE_REPO="${RELEASE_REPO:-vibeunion/supacloud}"

if [[ "$DEST" != /* || "$DEST" == */ ]]; then
    echo "destination must be an absolute file path: $DEST" >&2
    exit 1
fi

detect_rid() {
    if [[ -n "${RID:-${TARGET_RID:-}}" ]]; then
        echo "${RID:-${TARGET_RID}}"
        return 0
    fi
    local os arch
    os="$(uname -s)"
    arch="$(uname -m)"
    case "${os}:${arch}" in
        Linux:x86_64|Linux:amd64) echo "linux-x64" ;;
        Linux:aarch64|Linux:arm64) echo "linux-arm64" ;;
        Darwin:arm64|Darwin:aarch64) echo "osx-arm64" ;;
        *)
            echo "unsupported host platform ${os}/${arch}; set RID=linux-x64|linux-arm64|osx-arm64" >&2
            exit 1
            ;;
    esac
}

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
DOWNLOAD_TMP=""
cleanup() {
    if [[ -n "$DOWNLOAD_TMP" && -d "$DOWNLOAD_TMP" ]]; then
        rm -rf "$DOWNLOAD_TMP"
    fi
}
trap cleanup EXIT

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
elif [[ -n "${RELEASE_TAG:-}" ]]; then
    if [[ -z "${EXPECTED_SHA256:-}" ]]; then
        echo "EXPECTED_SHA256 is required when installing from RELEASE_TAG" >&2
        exit 1
    fi
    if ! command -v curl >/dev/null 2>&1; then
        echo "curl is required when installing from RELEASE_TAG" >&2
        exit 1
    fi
    TARGET="$(detect_rid)"
    ASSET="supacloud-openxml-helper-${TARGET}"
    URL="https://github.com/${RELEASE_REPO}/releases/download/${RELEASE_TAG}/${ASSET}"
    DOWNLOAD_TMP="$(mktemp -d)"
    SOURCE_BIN="${DOWNLOAD_TMP}/${ASSET}"
    echo "=> Downloading ${ASSET} from ${RELEASE_REPO}@${RELEASE_TAG}..."
    curl -fsSL --retry 3 "$URL" -o "$SOURCE_BIN"
    verify_sha256 "$SOURCE_BIN" "$EXPECTED_SHA256"
else
    echo "=> Building the optional OpenXML helper from source..."
    OUT_DIR="$OUT_DIR" "${ROOT_DIR}/scripts/build_supacloud_openxml.sh"
    SOURCE_BIN="${OUT_DIR}/supacloud-openxml-helper"
fi

install -d "$(dirname "$DEST")"
install -m 0755 "$SOURCE_BIN" "$DEST"
echo "=> Installed: $DEST"
echo "=> No service was started; enable the Worker explicitly before use."
