#!/usr/bin/env bash
# Builds the pinned static unxz helper embedded in SupaCloud self-extracting
# offline bundles. musl-gcc produces a small binary with no host libc dependency.
set -euo pipefail

XZ_VERSION="5.8.4"
XZ_SOURCE_URL="https://github.com/tukaani-project/xz/releases/download/v${XZ_VERSION}/xz-${XZ_VERSION}.tar.xz"
XZ_SOURCE_SHA256="4ce24038fd4221e0d13bc1a2de7a4db56e90b92b3bf75321f6c14be73f65de4b"

ARCH=""
OUTPUT=""

usage() {
  cat <<'EOF'
Usage: scripts/build_offline_unxz.sh [--arch amd64|arm64] [--output <path>]

Requires a native Linux runner with musl-gcc and xz-utils installed.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      ARCH="${2:-}"
      shift 2
      ;;
    --output|-o)
      OUTPUT="${2:-}"
      shift 2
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

if [[ -z "$ARCH" ]]; then
  case "$(uname -m)" in
    x86_64|amd64) ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *)
      echo "Unsupported host architecture: $(uname -m)" >&2
      exit 1
      ;;
  esac
fi
case "$ARCH" in
  amd64|arm64) ;;
  *)
    echo "Unsupported --arch: $ARCH (expected amd64 or arm64)" >&2
    exit 1
    ;;
esac
case "$(uname -m)" in
  x86_64|amd64) HOST_ARCH="amd64" ;;
  aarch64|arm64) HOST_ARCH="arm64" ;;
  *) HOST_ARCH="unknown" ;;
esac
if [[ "$HOST_ARCH" != "$ARCH" ]]; then
  echo "Static unxz must be built natively: requested $ARCH on $HOST_ARCH" >&2
  exit 1
fi

if ! command -v musl-gcc >/dev/null 2>&1; then
  echo "musl-gcc is required (install musl-tools)" >&2
  exit 1
fi
for tool in curl tar sha256sum make; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Required build tool not found: $tool" >&2
    exit 1
  fi
done

if [[ -z "$OUTPUT" ]]; then
  OUTPUT="dist/offline-unxz/unxz-${ARCH}"
fi
mkdir -p "$(dirname "$OUTPUT")"

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/supacloud-unxz.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM

source_archive="$work_dir/xz-${XZ_VERSION}.tar.xz"
curl -fsSL --retry 3 --retry-delay 2 "$XZ_SOURCE_URL" -o "$source_archive"
printf '%s  %s\n' "$XZ_SOURCE_SHA256" "$source_archive" | sha256sum -c -
tar -xJf "$source_archive" -C "$work_dir"
source_dir="$work_dir/xz-${XZ_VERSION}"

jobs="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)"
(
  cd "$source_dir"
  CC=musl-gcc \
  CFLAGS="${CFLAGS:--Os}" \
    ./configure \
      --disable-shared \
      --enable-static \
      --disable-nls \
      --disable-doc \
      --disable-scripts \
      --disable-xzdec \
      --disable-lzmadec \
      --disable-lzmainfo
  # libtool treats -static as "no shared libtool libraries" and can still
  # emit a dynamically linked PIE; -all-static forces a fully static link.
  make -j"$jobs" LDFLAGS="${LDFLAGS:--all-static -s}"
)

built_helper="$source_dir/src/xz/xz"
if [[ ! -x "$built_helper" ]]; then
  echo "Expected built xz helper at $built_helper" >&2
  exit 1
fi
if command -v file >/dev/null 2>&1; then
  if ! file "$built_helper" | grep -q 'statically linked'; then
    echo "Built unxz helper is not statically linked: $(file "$built_helper")" >&2
    exit 1
  fi
fi
if command -v readelf >/dev/null 2>&1; then
  if readelf -l "$built_helper" | grep -q 'INTERP'; then
    echo "Built unxz helper requires a dynamic loader" >&2
    exit 1
  fi
fi
if ! "$built_helper" --version | grep -F "xz (XZ Utils) ${XZ_VERSION}" >/dev/null; then
  echo "Built unxz helper does not report expected version ${XZ_VERSION}" >&2
  exit 1
fi

install -d "$(dirname "$OUTPUT")"
install -m 0755 "$built_helper" "$OUTPUT"
echo "static unxz (${ARCH}, xz ${XZ_VERSION}) -> $OUTPUT"
