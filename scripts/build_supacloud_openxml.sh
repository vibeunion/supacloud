#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_FILE="${SCRIPT_DIR}/tools/openxml-helper/SupaCloud.OpenXmlHelper.csproj"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

mkdir -p "$OUT_DIR"

if ! command -v dotnet >/dev/null 2>&1; then
    echo "dotnet (.NET 10 SDK) is required only for local source builds of supacloud-openxml-helper." >&2
    echo "For zero-.NET environments, install a prebuilt CI artifact with PREBUILT_BIN=/path/to/bin scripts/install_supacloud_openxml.sh." >&2
    exit 1
fi

detect_rid() {
    local os arch
    os="$(uname -s)"
    arch="$(uname -m)"
    case "${os}:${arch}" in
        Linux:x86_64)   echo "linux-x64" ;;
        Linux:aarch64|Linux:arm64) echo "linux-arm64" ;;
        Darwin:arm64)   echo "osx-arm64" ;;
        Darwin:x86_64)  echo "osx-x64" ;;
        *)
            echo "unsupported platform ${os}/${arch}; set RID explicitly" >&2
            return 1
            ;;
    esac
}

TARGET_RID="${RID:-$(detect_rid)}"
PUBLISH_DIR="$(mktemp -d "${TMPDIR:-/tmp}/supacloud-openxml-publish-XXXXXX")"
trap 'rm -rf "$PUBLISH_DIR"' EXIT

echo "=> Building supacloud-openxml-helper (${TARGET_RID}, Native AOT)..."
dotnet publish "$PROJECT_FILE" \
    -c Release \
    -r "$TARGET_RID" \
    /p:PublishAot=true \
    -o "$PUBLISH_DIR"

install -m 0755 \
    "${PUBLISH_DIR}/supacloud-openxml-helper" \
    "${OUT_DIR}/supacloud-openxml-helper"
echo "=> Successfully built: ${OUT_DIR}/supacloud-openxml-helper"
