#!/usr/bin/env bash
# Build the ONNX image-gateway variant in a glibc-compatible builder container.
#
# The prebuilt ONNX Runtime static archive is a C++ library that cannot link
# against cargo-zigbuild's glibc 2.28 sysroot, while the Ubuntu 24.04 release
# runner would emit binaries requiring GLIBC_2.39. The glibc 2.35 Ubuntu 22.04
# builder still emits GLIBC_2.35 symbols (for example __memcmpeq), above the
# glibc 2.34 management-api floor. Ubuntu 21.10 provides GCC 11 and glibc 2.34
# with cross toolchains for arm64, so both ONNX assets stay at glibc <= 2.34
# while the other binaries stay at 2.28.
#
# Usage:
#   OUT_DIR=dist bash scripts/build_supacloud_image_onnx_container.sh \
#     x86_64-unknown-linux-gnu supacloud-image-onnx-linux-amd64 \
#     aarch64-unknown-linux-gnu supacloud-image-onnx-linux-arm64
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

if [[ $# -eq 0 || $(( $# % 2 )) -ne 0 ]]; then
    echo "Usage: $0 <rust-target> <outfile> [<rust-target> <outfile> ...]" >&2
    exit 2
fi

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

HOST_ARCH="$(uname -m)"
case "${HOST_ARCH}" in
    arm64) HOST_ARCH=aarch64 ;;
esac
NEEDS_CROSS=0
TARGETS=()
SPECS=()
for ((i = 1; i <= $#; i += 2)); do
    target="${!i}"
    j=$((i + 1))
    outfile="${!j}"
    TARGETS+=("$target")
    SPECS+=("${target}=${outfile}")
    case "${target}:${HOST_ARCH}" in
        x86_64-unknown-linux-gnu:x86_64|aarch64-unknown-linux-gnu:aarch64)
            ;;
        aarch64-unknown-linux-gnu:x86_64)
            NEEDS_CROSS=1
            ;;
        *)
            echo "Unsupported ONNX builder combination: target=${target} host=${HOST_ARCH}" >&2
            exit 2
            ;;
    esac
done

RUST_TOOLCHAIN="$(sed -n 's/^channel = "\([^"]*\)"/\1/p' "${SCRIPT_DIR}/rust-toolchain.toml" | head -n 1)"
RUST_TOOLCHAIN="${RUST_TOOLCHAIN:-1.97.1}"

docker run --rm \
    -v "${SCRIPT_DIR}:/workspace:ro" \
    -v "${OUT_DIR}:/out" \
    -e HOST_UID="$(id -u)" \
    -e HOST_GID="$(id -g)" \
    -e OUT_DIR="/out" \
    -e ONNX_TARGETS="${TARGETS[*]}" \
    -e ONNX_SPECS="${SPECS[*]}" \
    -e ONNX_NEEDS_CROSS="$NEEDS_CROSS" \
    -e RUST_TOOLCHAIN="$RUST_TOOLCHAIN" \
    ubuntu:21.10 bash -euo pipefail -c '
        export DEBIAN_FRONTEND=noninteractive
        printf "%s\n" \
            "deb http://old-releases.ubuntu.com/ubuntu impish main restricted universe multiverse" \
            "deb http://old-releases.ubuntu.com/ubuntu impish-updates main restricted universe multiverse" \
            "deb http://old-releases.ubuntu.com/ubuntu impish-security main restricted universe multiverse" \
            > /etc/apt/sources.list
        apt-get -o Acquire::Check-Valid-Until=false update -qq
        apt-get install -y --no-install-recommends \
            build-essential ca-certificates curl pkg-config cmake protobuf-compiler libssl-dev
        if [[ "${ONNX_NEEDS_CROSS}" == "1" ]]; then
            apt-get install -y --no-install-recommends \
                gcc-aarch64-linux-gnu g++-aarch64-linux-gnu
        fi

        curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs \
            | sh -s -- -y --profile minimal --default-toolchain "${RUST_TOOLCHAIN}"
        export PATH="/root/.cargo/bin:${PATH}"
        rustup target add ${ONNX_TARGETS//,/ }

        export CARGO_TARGET_DIR=/tmp/supacloud-onnx-target
        export SUPACLOUD_USE_ZIGBUILD=false
        export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=gcc
        export CC_x86_64_unknown_linux_gnu=gcc
        export CXX_x86_64_unknown_linux_gnu=g++
        if [[ "${ONNX_NEEDS_CROSS}" == "1" ]]; then
            export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
            export CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc
            export CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++
            export AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar
        fi

        cd /workspace
        for spec in ${ONNX_SPECS}; do
            target="${spec%%=*}"
            outfile="${spec#*=}"
            bash scripts/build_supacloud_image.sh --onnx --target "${target}" --outfile "${outfile}"
        done
        chown -R "${HOST_UID}:${HOST_GID}" /out
    '
