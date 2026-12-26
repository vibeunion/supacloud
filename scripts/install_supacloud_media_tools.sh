#!/usr/bin/env bash
set -euo pipefail

DEST_DIR="${SUPACLOUD_MEDIA_TOOLS_DIR:-/opt/supacloud/media-tools}"
DEST_DIR="${DEST_DIR%/}"
LINK_USR_LOCAL_BIN="${LINK_USR_LOCAL_BIN:-true}"
INSTALL_FONT_LINK="${INSTALL_FONT_LINK:-true}"
CONFIGURE_SYSTEMD_ENV="${CONFIGURE_SYSTEMD_ENV:-auto}"
SYSTEMD_ENV_FILE="${SYSTEMD_ENV_FILE:-/etc/supabase/image-service.env}"
GITHUB_REPO="${SUPACLOUD_GITHUB_REPOSITORY:-vibeunion/supacloud}"

if [[ -z "$DEST_DIR" || "$DEST_DIR" != /* || "$DEST_DIR" == "/" ]]; then
  echo "SUPACLOUD_MEDIA_TOOLS_DIR must be a non-root absolute path: ${SUPACLOUD_MEDIA_TOOLS_DIR:-}" >&2
  exit 1
fi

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

upsert_env_pair() {
  local env_file="$1"
  local key="$2"
  local value="$3"
  local only_if_missing="${4:-false}"
  local tmp_file
  tmp_file="$(mktemp)"

  if [[ -f "$env_file" ]]; then
    if [[ "$only_if_missing" == "true" ]] && grep -qE "^${key}=" "$env_file"; then
      rm -f "$tmp_file"
      return 0
    fi
    grep -vE "^${key}=" "$env_file" > "$tmp_file" || true
  fi
  printf '%s=%s\n' "$key" "$value" >> "$tmp_file"
  mv "$tmp_file" "$env_file"
}

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

BUNDLE_ARCHIVE=""
if [[ -n "${PREBUILT_BUNDLE:-}" ]]; then
  if [[ ! -f "$PREBUILT_BUNDLE" ]]; then
    echo "PREBUILT_BUNDLE does not exist: $PREBUILT_BUNDLE" >&2
    exit 1
  fi
  BUNDLE_ARCHIVE="$PREBUILT_BUNDLE"
elif [[ -n "${RELEASE_TAG:-}" ]]; then
  ARCH="$(detect_arch)"
  ASSET_NAME="supacloud-media-tools-linux-${ARCH}.tar.gz"
  BASE_URL="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}"
  BUNDLE_ARCHIVE="${WORK_DIR}/${ASSET_NAME}"
  CHECKSUM_FILE="${WORK_DIR}/${ASSET_NAME}.sha256"
  echo "=> Downloading ${ASSET_NAME} from release ${RELEASE_TAG}..."
  curl -fsSL "${BASE_URL}/${ASSET_NAME}" -o "$BUNDLE_ARCHIVE"
  if [[ -z "${EXPECTED_SHA256:-}" ]]; then
    if curl -fsSL "${BASE_URL}/${ASSET_NAME}.sha256" -o "$CHECKSUM_FILE"; then
      EXPECTED_SHA256="$(awk '{print $1}' "$CHECKSUM_FILE" | head -n1)"
    fi
  fi
else
  echo "Specify either PREBUILT_BUNDLE=/path/to/bundle.tar.gz or RELEASE_TAG=<tag>." >&2
  exit 1
fi

if [[ -n "${EXPECTED_SHA256:-}" ]]; then
  verify_sha256 "$BUNDLE_ARCHIVE" "$EXPECTED_SHA256"
fi

EXTRACT_ROOT="${WORK_DIR}/extract"
mkdir -p "$EXTRACT_ROOT"
tar -xzf "$BUNDLE_ARCHIVE" -C "$EXTRACT_ROOT"

SOURCE_DIR="${EXTRACT_ROOT}/supacloud-media-tools"
if [[ ! -d "$SOURCE_DIR" ]]; then
  SOURCE_DIR="$EXTRACT_ROOT"
fi

for rel in bin/ffmpeg bin/ffprobe lib/libpdfium.so fonts/NotoSansCJKsc-Regular.otf; do
  if [[ ! -f "${SOURCE_DIR}/${rel}" ]]; then
    echo "Bundle is missing required file: ${rel}" >&2
    exit 1
  fi
done
chmod 0755 "${SOURCE_DIR}/bin/ffmpeg" "${SOURCE_DIR}/bin/ffprobe"

PARENT_DIR="$(dirname "$DEST_DIR")"
mkdir -p "$PARENT_DIR"
STAGING_DIR="${PARENT_DIR}/.supacloud-media-tools.staging.$$"
BACKUP_DIR="${PARENT_DIR}/.supacloud-media-tools.bak.$$"
rm -rf "$STAGING_DIR" "$BACKUP_DIR"
cp -a "$SOURCE_DIR" "$STAGING_DIR"

if [[ -e "$DEST_DIR" ]]; then
  mv "$DEST_DIR" "$BACKUP_DIR"
fi
if ! mv "$STAGING_DIR" "$DEST_DIR"; then
  if [[ -e "$BACKUP_DIR" && ! -e "$DEST_DIR" ]]; then
    mv "$BACKUP_DIR" "$DEST_DIR"
  fi
  echo "Failed to move staging bundle into $DEST_DIR" >&2
  exit 1
fi
rm -rf "$BACKUP_DIR"

"${DEST_DIR}/bin/ffmpeg" -version >/dev/null
"${DEST_DIR}/bin/ffprobe" -version >/dev/null
echo "=> Installed supacloud-media-tools to: ${DEST_DIR}"

if [[ "$LINK_USR_LOCAL_BIN" == "true" ]]; then
  if [[ -d /usr/local/bin && -w /usr/local/bin ]] || [[ ! -e /usr/local/bin && -w /usr/local ]]; then
    mkdir -p /usr/local/bin
    for tool in ffmpeg ffprobe; do
      if [[ ! -e "/usr/local/bin/${tool}" ]]; then
        ln -s "${DEST_DIR}/bin/${tool}" "/usr/local/bin/${tool}"
        echo "=> Linked /usr/local/bin/${tool} -> ${DEST_DIR}/bin/${tool}"
      else
        echo "=> Preserving existing /usr/local/bin/${tool}"
      fi
    done
  fi
fi

if [[ "$INSTALL_FONT_LINK" == "true" ]]; then
  FONT_TARGET_DIR="/usr/local/share/fonts/supacloud"
  if [[ -w /usr/local/share/fonts ]] || [[ -w /usr/local/share ]] || [[ -w /usr/local ]]; then
    mkdir -p "$FONT_TARGET_DIR"
    ln -sf "${DEST_DIR}/fonts/NotoSansCJKsc-Regular.otf" "${FONT_TARGET_DIR}/NotoSansCJKsc-Regular.otf"
    if command -v fc-cache >/dev/null 2>&1; then
      fc-cache -f "$FONT_TARGET_DIR" >/dev/null 2>&1 || true
    fi
    echo "=> Linked Noto CJK font into ${FONT_TARGET_DIR}"
  fi
fi

SHOULD_CONFIGURE_ENV=false
if [[ "$CONFIGURE_SYSTEMD_ENV" == "true" ]]; then
  SHOULD_CONFIGURE_ENV=true
elif [[ "$CONFIGURE_SYSTEMD_ENV" == "auto" ]]; then
  ENV_PARENT="$(dirname "$SYSTEMD_ENV_FILE")"
  if [[ -d "$ENV_PARENT" && -w "$ENV_PARENT" ]]; then
    SHOULD_CONFIGURE_ENV=true
  fi
fi

if [[ "$SHOULD_CONFIGURE_ENV" == "true" ]]; then
  mkdir -p "$(dirname "$SYSTEMD_ENV_FILE")"
  touch "$SYSTEMD_ENV_FILE"
  upsert_env_pair "$SYSTEMD_ENV_FILE" "IMGPROXY_FFMPEG_PATH" "${DEST_DIR}/bin/ffmpeg"
  upsert_env_pair "$SYSTEMD_ENV_FILE" "IMGPROXY_FFPROBE_PATH" "${DEST_DIR}/bin/ffprobe"
  # supacloud-image uses built-in pure-Rust hayro for PDF rendering by default;
  # IMGPROXY_PDFIUM_LIBRARY_PATH is only needed for custom glibc builds with `--features pdfium`.
  upsert_env_pair "$SYSTEMD_ENV_FILE" "IMAGE_WATERMARK_FONT_PATH" "${DEST_DIR}/fonts/NotoSansCJKsc-Regular.otf" "true"
  echo "=> Updated ${SYSTEMD_ENV_FILE}; restart supacloud-image (and management-api if using SUPACLOUD_MEDIA_TOOLS_DIR) to pick up any overrides."
fi
