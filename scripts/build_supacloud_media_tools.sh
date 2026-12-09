#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"

detect_arch() {
  local raw="${TARGET_ARCH:-$(uname -m)}"
  case "$raw" in
    x86_64|amd64) printf 'amd64' ;;
    aarch64|arm64) printf 'arm64' ;;
    *)
      echo "Unsupported architecture: ${raw} (expected amd64 or arm64)" >&2
      exit 1
      ;;
  esac
}

ARCH="$(detect_arch)"
case "$ARCH" in
  amd64)
    DOCKER_PLATFORM="linux/amd64"
    PDFIUM_ARCH="x64"
    ;;
  arm64)
    DOCKER_PLATFORM="linux/arm64"
    PDFIUM_ARCH="arm64"
    ;;
esac

FFMPEG_VERSION="${FFMPEG_VERSION:-7.1.1}"
OPUS_VERSION="${OPUS_VERSION:-1.5.2}"
LAME_VERSION="${LAME_VERSION:-3.100}"
LIBVPX_VERSION="${LIBVPX_VERSION:-1.14.1}"
PDFIUM_TAG="${PDFIUM_TAG:-latest}"
NOTO_CJK_TAG="${NOTO_CJK_TAG:-Sans2.004}"
ALPINE_IMAGE="${ALPINE_IMAGE:-alpine:3.21}"
BUILD_IN_ALPINE="${BUILD_IN_ALPINE:-1}"

mkdir -p "$OUT_DIR"
BUNDLE_NAME="supacloud-media-tools-linux-${ARCH}.tar.gz"
BUNDLE_PATH="${OUT_DIR}/${BUNDLE_NAME}"
CHECKSUM_PATH="${BUNDLE_PATH}.sha256"

DOWNLOAD_RETRY=(--retry 5 --retry-delay 3 --retry-all-errors)

WORK_DIR="$(mktemp -d)"
cleanup() {
  [[ -d "$WORK_DIR" ]] || return 0
  if [[ "$(id -u)" -eq 0 ]]; then
    rm -rf "$WORK_DIR"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo rm -rf "$WORK_DIR"
  else
    rm -rf "$WORK_DIR" || true
  fi
}
trap cleanup EXIT

STAGE_DIR="${WORK_DIR}/supacloud-media-tools"
mkdir -p "${STAGE_DIR}/bin" "${STAGE_DIR}/lib" "${STAGE_DIR}/fonts" "${STAGE_DIR}/licenses"

echo "=> Building supacloud-media-tools bundle (${ARCH})..."
echo "   FFmpeg: ${FFMPEG_VERSION} | PDFium: ${PDFIUM_TAG} | Noto CJK: ${NOTO_CJK_TAG}"

# --- BEGIN ALPINE FFMPEG BUILD ---
build_static_ffmpeg_native() {
  local ffmpeg_out="$1"
  local build_root="/tmp/supacloud-ffmpeg-build"
  local deps_dir="/tmp/deps"
  local ncpu
  ncpu="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"

  apk add --no-cache \
    build-base \
    pkgconf \
    coreutils \
    diffutils \
    git \
    curl \
    tar \
    xz \
    perl \
    bash \
    ca-certificates \
    nasm \
    yasm \
    autoconf \
    automake \
    libtool \
    binutils \
    zlib-dev \
    zlib-static \
    mbedtls-dev \
    mbedtls-static \
    libwebp-dev \
    libwebp-static

  rm -rf "$build_root" "$deps_dir"
  mkdir -p "$build_root" "$deps_dir" "$ffmpeg_out"
  (shopt -s dotglob nullglob; rm -rf -- "${ffmpeg_out:?}"/*)

  export PKG_CONFIG_PATH="${deps_dir}/lib/pkgconfig"

  echo "=> [1/5] Building static x264..."
  git clone --depth 1 https://code.videolan.org/videolan/x264.git "${build_root}/x264"
  (
    cd "${build_root}/x264"
    ./configure \
      --prefix="$deps_dir" \
      --enable-static \
      --enable-pic \
      --disable-cli \
      --disable-opencl
    make -j"$ncpu"
    make install
  )

  echo "=> [2/5] Building static opus ${OPUS_VERSION}..."
  curl -fsSL "https://downloads.xiph.org/releases/opus/opus-${OPUS_VERSION}.tar.gz" \
    -o "${build_root}/opus.tar.gz"
  tar -xzf "${build_root}/opus.tar.gz" -C "$build_root"
  (
    cd "${build_root}/opus-${OPUS_VERSION}"
    ./configure \
      --prefix="$deps_dir" \
      --enable-static \
      --disable-shared \
      --disable-doc \
      --disable-extra-programs \
      CFLAGS="-O2 -fPIC"
    make -j"$ncpu"
    make install
  )

  echo "=> [3/5] Building static lame ${LAME_VERSION}..."
  curl -fsSL "https://downloads.sourceforge.net/project/lame/lame/${LAME_VERSION}/lame-${LAME_VERSION}.tar.gz" \
    -o "${build_root}/lame.tar.gz" \
    || curl -fsSL "https://deb.debian.org/debian/pool/main/l/lame/lame_${LAME_VERSION}+repack1.orig.tar.gz" \
      -o "${build_root}/lame.tar.gz"
  mkdir -p "${build_root}/lame-src"
  tar -xzf "${build_root}/lame.tar.gz" -C "${build_root}/lame-src" --strip-components=1
  (
    cd "${build_root}/lame-src"
    ./configure \
      --prefix="$deps_dir" \
      --enable-static \
      --disable-shared \
      --disable-frontend \
      CFLAGS="-O2 -fPIC"
    make -j"$ncpu"
    make install
  )

  echo "=> [4/5] Building static libvpx ${LIBVPX_VERSION}..."
  curl -fsSL "https://github.com/webmproject/libvpx/archive/refs/tags/v${LIBVPX_VERSION}.tar.gz" \
    -o "${build_root}/libvpx.tar.gz"
  tar -xzf "${build_root}/libvpx.tar.gz" -C "$build_root"
  (
    cd "${build_root}/libvpx-${LIBVPX_VERSION}"
    ./configure \
      --prefix="$deps_dir" \
      --enable-static \
      --disable-shared \
      --disable-examples \
      --disable-docs \
      --disable-unit-tests \
      --disable-tools \
      --enable-pic
    make -j"$ncpu"
    make install
  )

  echo "=> [5/5] Building static FFmpeg ${FFMPEG_VERSION}..."
  curl -fsSL "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
    -o "${build_root}/ffmpeg.tar.xz"
  tar -xJf "${build_root}/ffmpeg.tar.xz" -C "$build_root"
  (
    cd "${build_root}/ffmpeg-${FFMPEG_VERSION}"
    PKG_CONFIG="pkg-config --static" \
    ./configure \
      --prefix="$ffmpeg_out" \
      --pkg-config-flags="--static" \
      --enable-static \
      --disable-shared \
      --disable-ffplay \
      --disable-doc \
      --disable-debug \
      --enable-gpl \
      --enable-version3 \
      --enable-mbedtls \
      --enable-libx264 \
      --enable-libvpx \
      --enable-libopus \
      --enable-libmp3lame \
      --enable-libwebp \
      --extra-cflags="-I${deps_dir}/include -static" \
      --extra-ldflags="-L${deps_dir}/lib -static"
    make -j"$ncpu"
    make install
  )

  for bin in "${ffmpeg_out}/bin/ffmpeg" "${ffmpeg_out}/bin/ffprobe"; do
    strip "$bin" || true
    if readelf -l "$bin" | grep -q INTERP; then
      echo "ERROR: ${bin} is dynamically linked (PT_INTERP present)" >&2
      exit 1
    fi
  done
}
# --- END ALPINE FFMPEG BUILD ---

if [[ -f /etc/alpine-release ]] && [[ "${BUILD_IN_ALPINE}" == "0" || "$(detect_arch)" == "$ARCH" ]]; then
  if [[ -f /etc/alpine-release ]]; then
    FFMPEG_OUT_DIR="${WORK_DIR}/ffmpeg-out"
    build_static_ffmpeg_native "$FFMPEG_OUT_DIR"
    cp "${FFMPEG_OUT_DIR}/bin/ffmpeg" "${STAGE_DIR}/bin/ffmpeg"
    cp "${FFMPEG_OUT_DIR}/bin/ffprobe" "${STAGE_DIR}/bin/ffprobe"
  fi
fi

if [[ ! -x "${STAGE_DIR}/bin/ffmpeg" || ! -x "${STAGE_DIR}/bin/ffprobe" ]]; then
  if [[ "${BUILD_IN_ALPINE}" != "1" ]]; then
    echo "Static FFmpeg build requires Alpine Linux or BUILD_IN_ALPINE=1 with docker." >&2
    exit 1
  fi
  if ! command -v docker >/dev/null 2>&1; then
    echo "docker is required to build static FFmpeg inside ${ALPINE_IMAGE}." >&2
    exit 1
  fi

  INNER_SCRIPT="${WORK_DIR}/build-ffmpeg-in-alpine.sh"
  cat > "$INNER_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export FFMPEG_VERSION="${FFMPEG_VERSION}"
export OPUS_VERSION="${OPUS_VERSION}"
export LAME_VERSION="${LAME_VERSION}"
export LIBVPX_VERSION="${LIBVPX_VERSION}"
export TARGET_ARCH="${ARCH}"
export BUILD_IN_ALPINE=0
EOF
  awk '/^# --- BEGIN ALPINE FFMPEG BUILD ---$/,/^# --- END ALPINE FFMPEG BUILD ---$/' "$0" >> "$INNER_SCRIPT"
  cat >> "$INNER_SCRIPT" <<'EOF'
build_static_ffmpeg_native /out
chmod 0755 /out/bin/ffmpeg /out/bin/ffprobe
EOF
  chmod +x "$INNER_SCRIPT"

  ALPINE_OUT="${WORK_DIR}/alpine-out"
  mkdir -p "$ALPINE_OUT"
  docker run --rm \
    --platform "$DOCKER_PLATFORM" \
    -v "${ALPINE_OUT}:/out" \
    -v "${INNER_SCRIPT}:/tmp/build-ffmpeg.sh:ro" \
    "$ALPINE_IMAGE" \
    sh -c 'apk add --no-cache bash >/dev/null && bash /tmp/build-ffmpeg.sh'

  cp "${ALPINE_OUT}/bin/ffmpeg" "${STAGE_DIR}/bin/ffmpeg"
  cp "${ALPINE_OUT}/bin/ffprobe" "${STAGE_DIR}/bin/ffprobe"
fi

chmod 0755 "${STAGE_DIR}/bin/ffmpeg" "${STAGE_DIR}/bin/ffprobe"

echo "=> Downloading PDFium (${PDFIUM_TAG}, linux-${PDFIUM_ARCH})..."
if [[ "$PDFIUM_TAG" == "latest" ]]; then
  PDFIUM_URL="https://github.com/bblanchon/pdfium-binaries/releases/latest/download/pdfium-linux-${PDFIUM_ARCH}.tgz"
else
  PDFIUM_URL="https://github.com/bblanchon/pdfium-binaries/releases/download/${PDFIUM_TAG}/pdfium-linux-${PDFIUM_ARCH}.tgz"
fi
PDFIUM_EXTRACT="${WORK_DIR}/pdfium"
mkdir -p "$PDFIUM_EXTRACT"
curl -fsSL "${DOWNLOAD_RETRY[@]}" "$PDFIUM_URL" -o "${WORK_DIR}/pdfium.tgz"
tar -xzf "${WORK_DIR}/pdfium.tgz" -C "$PDFIUM_EXTRACT"
if [[ ! -f "${PDFIUM_EXTRACT}/lib/libpdfium.so" ]]; then
  echo "ERROR: lib/libpdfium.so missing in PDFium archive (${PDFIUM_URL})" >&2
  exit 1
fi
cp "${PDFIUM_EXTRACT}/lib/libpdfium.so" "${STAGE_DIR}/lib/libpdfium.so"
chmod 0644 "${STAGE_DIR}/lib/libpdfium.so"
if [[ -f "${PDFIUM_EXTRACT}/LICENSE" ]]; then
  cp "${PDFIUM_EXTRACT}/LICENSE" "${STAGE_DIR}/licenses/PDFIUM-LICENSE"
fi

echo "=> Downloading Noto Sans CJK SC font (${NOTO_CJK_TAG})..."
NOTO_CJK_ARCHIVE="${WORK_DIR}/noto-cjk.zip"
curl -fsSL "${DOWNLOAD_RETRY[@]}" \
  "https://github.com/notofonts/noto-cjk/releases/download/${NOTO_CJK_TAG}/08_NotoSansCJKsc.zip" \
  -o "$NOTO_CJK_ARCHIVE"
unzip -p "$NOTO_CJK_ARCHIVE" NotoSansCJKsc-Regular.otf \
  > "${STAGE_DIR}/fonts/NotoSansCJKsc-Regular.otf"
unzip -p "$NOTO_CJK_ARCHIVE" LICENSE \
  > "${STAGE_DIR}/licenses/NOTO-CJK-OFL.txt"
chmod 0644 "${STAGE_DIR}/fonts/NotoSansCJKsc-Regular.otf" "${STAGE_DIR}/licenses/NOTO-CJK-OFL.txt"

cat > "${STAGE_DIR}/THIRD_PARTY_NOTICES.txt" <<EOF
SupaCloud Media Tools Optional Runtime Bundle (${ARCH})

Included components:
1. FFmpeg & FFprobe (${FFMPEG_VERSION})
   - License: GNU General Public License v3.0 (built with --enable-gpl --enable-version3)
   - Linked codecs/TLS: x264, libvpx, libopus, libmp3lame, libwebp, mbedTLS, zlib
   - Source: https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz

2. PDFium (${PDFIUM_TAG}, linux-${PDFIUM_ARCH})
   - License: BSD-3-Clause / Chromium License (see licenses/PDFIUM-LICENSE)
   - Binary origin: https://github.com/bblanchon/pdfium-binaries

3. Noto Sans CJK SC (${NOTO_CJK_TAG})
   - License: SIL Open Font License 1.1 (see licenses/NOTO-CJK-OFL.txt)
   - Origin: https://github.com/notofonts/noto-cjk
EOF

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

FFMPEG_SHA="$(sha256_file "${STAGE_DIR}/bin/ffmpeg")"
FFPROBE_SHA="$(sha256_file "${STAGE_DIR}/bin/ffprobe")"
PDFIUM_SHA="$(sha256_file "${STAGE_DIR}/lib/libpdfium.so")"
FONT_SHA="$(sha256_file "${STAGE_DIR}/fonts/NotoSansCJKsc-Regular.otf")"
BUILD_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

cat > "${STAGE_DIR}/MANIFEST.json" <<EOF
{
  "schemaVersion": 1,
  "arch": "${ARCH}",
  "builtAt": "${BUILD_TS}",
  "components": {
    "ffmpeg": {
      "version": "${FFMPEG_VERSION}",
      "path": "bin/ffmpeg",
      "sha256": "${FFMPEG_SHA}"
    },
    "ffprobe": {
      "version": "${FFMPEG_VERSION}",
      "path": "bin/ffprobe",
      "sha256": "${FFPROBE_SHA}"
    },
    "pdfium": {
      "tag": "${PDFIUM_TAG}",
      "path": "lib/libpdfium.so",
      "sha256": "${PDFIUM_SHA}"
    },
    "notoCjkFont": {
      "tag": "${NOTO_CJK_TAG}",
      "path": "fonts/NotoSansCJKsc-Regular.otf",
      "sha256": "${FONT_SHA}"
    }
  }
}
EOF

tar -C "$WORK_DIR" -czf "$BUNDLE_PATH" supacloud-media-tools
(cd "$OUT_DIR" && (sha256sum "$BUNDLE_NAME" 2>/dev/null || shasum -a 256 "$BUNDLE_NAME") > "$(basename "$CHECKSUM_PATH")")

echo "=> Built optional media bundle: ${BUNDLE_PATH}"
echo "=> Wrote checksum: ${CHECKSUM_PATH}"
