#!/usr/bin/env bash
# Builds a self-contained, same-origin private Linux glibc + libstdc++ runtime
# archive (`glibc-runtime.tar`) for SupaCloud offline air-gap bundles.
#
# Extracted from an official Debian 12 (bookworm-slim, glibc 2.36 + libstdc++6)
# container image matching the target architecture so that offline deployments
# do not depend on the host OS glibc or libstdc++ version (including CentOS 7,
# older RHEL/Rocky/openEuler/Anolis/OpenCloudOS, and musl-only Alpine hosts).
#
# Usage:
#   bash scripts/build_offline_runtime_lib.sh --arch amd64 --output dist/glibc-runtime.tar

set -euo pipefail

ARCH=""
OUTPUT=""
BASE_IMAGE="${SUPACLOUD_RUNTIME_BASE_IMAGE:-docker.io/library/debian:bookworm-slim}"

usage() {
    cat <<'EOF'
Usage: bash scripts/build_offline_runtime_lib.sh --arch <amd64|arm64> --output <path/to/glibc-runtime.tar>

Options:
  --arch <amd64|arm64>       Target Linux architecture (required)
  --output <path>            Destination tar archive path (required)
  --base-image <oci-image>   Source Debian image (default: docker.io/library/debian:bookworm-slim)
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --arch)
            ARCH="${2:-}"
            shift 2
            ;;
        --arch=*)
            ARCH="${1#*=}"
            shift
            ;;
        --output)
            OUTPUT="${2:-}"
            shift 2
            ;;
        --output=*)
            OUTPUT="${1#*=}"
            shift
            ;;
        --base-image)
            BASE_IMAGE="${2:-}"
            shift 2
            ;;
        --base-image=*)
            BASE_IMAGE="${1#*=}"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            usage >&2
            exit 1
            ;;
    esac
done

case "$ARCH" in
    amd64)
        OCI_PLATFORM="linux/amd64"
        MULTIARCH="x86_64-linux-gnu"
        LOADER_NAME="ld-linux-x86-64.so.2"
        ;;
    arm64)
        OCI_PLATFORM="linux/arm64"
        MULTIARCH="aarch64-linux-gnu"
        LOADER_NAME="ld-linux-aarch64.so.1"
        ;;
    *)
        echo "ERROR: --arch must be amd64 or arm64 (got '${ARCH}')" >&2
        exit 1
        ;;
esac

if [[ -z "$OUTPUT" ]]; then
    echo "ERROR: --output is required" >&2
    exit 1
fi

CONTAINER_CLI=""
if command -v docker >/dev/null 2>&1; then
    CONTAINER_CLI="docker"
elif command -v podman >/dev/null 2>&1; then
    CONTAINER_CLI="podman"
else
    echo "ERROR: docker or podman is required to extract the pinned private glibc runtime" >&2
    exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

STAGE_DIR="$WORK_DIR/runtime-lib"
mkdir -p "$STAGE_DIR"

echo "=> Extracting private glibc + libstdc++ runtime (${ARCH}) from ${BASE_IMAGE} via ${CONTAINER_CLI}..."

# Run inside the pinned Debian image so every shared library is dereferenced
# (`cp -L`) from the exact same upstream Debian release with zero symlinks.
"$CONTAINER_CLI" run --rm --platform "$OCI_PLATFORM" \
    -v "${STAGE_DIR}:/out" \
    "$BASE_IMAGE" \
    /bin/sh -eu -c "
        LIB_DIR='/lib/${MULTIARCH}'
        USR_LIB_DIR='/usr/lib/${MULTIARCH}'
        copy_one() {
            name=\"\$1\"
            required=\"\$2\"
            for dir in \"\$LIB_DIR\" \"\$USR_LIB_DIR\" '/lib64' '/lib'; do
                if [ -e \"\$dir/\$name\" ]; then
                    cp -L \"\$dir/\$name\" \"/out/\$name\"
                    return 0
                fi
            done
            if [ \"\$required\" = '1' ]; then
                echo \"ERROR: Missing required runtime library: \$name\" >&2
                exit 1
            fi
        }

        copy_one '${LOADER_NAME}' 1
        copy_one 'libc.so.6' 1
        copy_one 'libm.so.6' 1
        copy_one 'libpthread.so.0' 0
        copy_one 'libdl.so.2' 0
        copy_one 'librt.so.1' 0
        copy_one 'libresolv.so.2' 1
        copy_one 'libutil.so.1' 0
        copy_one 'libnss_files.so.2' 1
        copy_one 'libnss_dns.so.2' 1
        copy_one 'libgcc_s.so.1' 1
        copy_one 'libstdc++.so.6' 1
        copy_one 'libz.so.1' 0

        chmod 0755 \"/out/${LOADER_NAME}\"
        chmod 0644 /out/*.so*
        chmod 0755 \"/out/${LOADER_NAME}\"

        GLIBC_VER=\"\$(\"/out/${LOADER_NAME}\" --version | head -n1 | grep -Eo '[0-9]+\\.[0-9]+' | tail -n1 || echo '2.36')\"
        cat > /out/RUNTIME-METADATA.json <<META
{
  \"schema\": \"supacloud.offline-private-runtime.v1\",
  \"arch\": \"${ARCH}\",
  \"loader\": \"${LOADER_NAME}\",
  \"glibc_version\": \"\${GLIBC_VER}\",
  \"source_image\": \"${BASE_IMAGE}\"
}
META
    "

if [[ ! -x "$STAGE_DIR/$LOADER_NAME" || ! -f "$STAGE_DIR/libc.so.6" || ! -f "$STAGE_DIR/libstdc++.so.6" ]]; then
    echo "ERROR: Private runtime extraction is incomplete in $STAGE_DIR" >&2
    ls -la "$STAGE_DIR" >&2
    exit 1
fi

mkdir -p "$(dirname "$OUTPUT")"
tar --format=ustar -cf "$OUTPUT" -C "$STAGE_DIR" .
ls -lh "$OUTPUT"
echo "=> Built private glibc runtime archive: $OUTPUT"
