#!/usr/bin/env bash
# SupaCloud Air-Gapped Offline Operations CLI (supacloudctl / sc)
# Inspired by OneinStack/LNMP self-contained offline ergonomics, upgraded with
# atomic /opt/supacloud/releases/<ver> symlink switching, Linux + domestic OS
# (Debian/Ubuntu/RHEL/openEuler/Anolis/OpenCloudOS) zero-repo-mutation rules,
# SELinux preservation, dual database mode (bundled default vs existing external
# PostgreSQL), and Class A/B/C guarded offline upgrades & rollbacks.

set -euo pipefail

SC_RELEASES_ROOT="${SUPACLOUD_RELEASES_ROOT:-/opt/supacloud}"
SC_OFFLINE_CENTER_ROOT="${SUPACLOUD_OFFLINE_ROOT:-/var/lib/supacloud/offline-center}"
SC_CONFIG_DIR="${SUPACLOUD_CONFIG_DIR:-/etc/supabase}"
SC_LOCK_FILE="${SUPACLOUD_UPGRADE_LOCK_PATH:-/run/lock/supacloud-upgrade.lock}"
SC_HOST_SOCKET="${SUPACLOUD_HOST_AGENT_SOCKET:-/run/supacloud/lifecycle.sock}"
SC_SYSTEMD_DIR="${SUPACLOUD_SYSTEMD_DIR:-/etc/systemd/system}"
SC_SERVICE_HEALTH_ATTEMPTS="${SUPACLOUD_SERVICE_HEALTH_ATTEMPTS:-10}"
SC_MAX_ARCHIVE_MEMBERS="${SUPACLOUD_MAX_ARCHIVE_MEMBERS:-2000}"
DEFAULT_OFFLINE_TRUSTED_PUBLIC_KEY_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAi6uKQNYh2ZG3jXyxvidULnIOABnvhfd3iB7fWSek9i4=
-----END PUBLIC KEY-----'
TRUSTED_PUBLIC_KEY_PEM="${SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM:-$DEFAULT_OFFLINE_TRUSTED_PUBLIC_KEY_PEM}"
SC_ACTIVE_LOCK_DIR=""
VERIFIED_BUNDLE_KIND=""
VERIFIED_RELEASE_VERSION=""
VERIFIED_ADDON_ID=""
VERIFIED_TARGET_COMPONENT=""
VERIFIED_REQUIRES_BACKUP="false"
VERIFIED_COMPONENT_PATHS=""
VERIFIED_ALL_ARM64_64K_SUPPORTED=""

SCRIPT_SOURCE="${BASH_SOURCE[0]}"
while [[ -L "$SCRIPT_SOURCE" ]]; do
  LINK_DIR="$(cd -P "$(dirname "$SCRIPT_SOURCE")" && pwd)"
  SCRIPT_SOURCE="$(readlink "$SCRIPT_SOURCE")"
  [[ "$SCRIPT_SOURCE" != /* ]] && SCRIPT_SOURCE="$LINK_DIR/$SCRIPT_SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_SOURCE")" && pwd)"
BUNDLE_ROOT="$(cd -P "$SCRIPT_DIR/.." 2>/dev/null && pwd || pwd)"

log_info()  { printf '\033[1;32m[supacloudctl]\033[0m %s\n' "$*"; }
log_warn()  { printf '\033[1;33m[supacloudctl WARN]\033[0m %s\n' "$*" >&2; }
log_error() { printf '\033[1;31m[supacloudctl ERROR]\033[0m %s\n' "$*" >&2; }

print_help() {
  cat <<'EOF'
SupaCloud Air-Gapped Offline Lifecycle CLI (supacloudctl / sc)

Usage:
  supacloudctl <command> [options]
  sc <command> [options]

Commands:
  status                              Show active atomic release, database mode, OS baseline, and components
  preflight [--db-mode <mode>]        Run zero-network Linux & domestic OS compatibility preflight
  doctor                              Run control-plane & runtime self-diagnostics
  install [--offline] [--ui]          Install SupaCloud from self-contained offline bundle directory
          [--non-interactive]
          [--config <path>]
          [--db-mode <bundled|external>]   Default: bundled (installs built-in PostgreSQL)
          [--database-url <url>]           Connect existing PostgreSQL (postgres:// or postgresql://)
          [--db-host <host>] [--db-port <5432>] [--db-name <postgres>]
          [--db-user <postgres>] [--db-password <secret>] [--db-sslmode <prefer|require|disable>]
          [--verify-db]
  test-db [--database-url <url>]      Verify reachability & credentials of an existing PostgreSQL cluster
          [--db-host <host>] [--db-port <5432>] [--db-name <postgres>]
          [--db-user <postgres>] [--db-password <secret>] [--db-sslmode <prefer>]
  addon list                          List optional offline add-on packages and enablement state
  addon install <addon.tar.{xz,gz}>   Offline install an optional add-on archive
  addon enable <addon-id>             Enable an installed optional add-on service
  addon disable <addon-id>            Disable an optional add-on service without deleting data
  upgrade <bundle.run|bundle.tar.{xz,gz}>
                                      Verify signature/SHA256, take Class-B backup, and atomically upgrade
          [--dry-run] [--yes]
  rollback [--to <release-id>]        Atomically switch /opt/supacloud/current back to a retained release
  cleanup [--keep <N>]                Prune old retained releases while keeping active + N rollback targets
  host-agent [--socket <path>]        Run allowlisted Unix Domain Socket lifecycle broker
EOF
}

uri_encode_component() {
  local raw="${1:-}"
  local length="${#raw}"
  local i char hex
  local encoded=""
  for (( i = 0; i < length; i++ )); do
    char="${raw:i:1}"
    case "$char" in
      [a-zA-Z0-9.~_-]) encoded+="$char" ;;
      *)
        printf -v hex '%%%02X' "'$char"
        encoded+="$hex"
        ;;
    esac
  done
  printf '%s' "$encoded"
}

redact_postgres_url() {
  local url="${1:-}"
  printf '%s' "$url" | sed -E 's#(postgres(ql)?://[^:/?#[:space:]]+:)[^@[:space:]]+@#\1***@#'
}

validate_external_database_url() {
  local database_url="${1:-}"
  if [[ -z "$database_url" ]]; then
    log_error "External database mode requires --database-url or --db-host/--db-user/--db-name."
    return 1
  fi
  if [[ "$database_url" == *$'\n'* || "$database_url" == *$'\r'* ]]; then
    log_error "SUPACLOUD_DATABASE_URL must be a single-line PostgreSQL URL."
    return 1
  fi
  if [[ ! "$database_url" =~ ^postgres(ql)?://[^[:space:]]+$ ]]; then
    log_error "SUPACLOUD_DATABASE_URL must use postgres:// or postgresql:// without spaces."
    return 1
  fi
  return 0
}

build_external_database_url() {
  local host="${1:-}" port="${2:-5432}" dbname="${3:-postgres}" user="${4:-postgres}" pass="${5:-}" sslmode="${6:-prefer}"
  if [[ -z "$host" || "$host" =~ [[:space:]/\?\#@] ]]; then
    log_error "Invalid external PostgreSQL host '$host'."
    return 1
  fi
  if [[ ! "$port" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
    log_error "Invalid external PostgreSQL port '$port' (expected 1..65535)."
    return 1
  fi
  if [[ -z "$dbname" || "$dbname" =~ [[:space:]/] ]]; then
    log_error "Invalid external PostgreSQL database name '$dbname'."
    return 1
  fi
  if [[ -z "$user" || "$user" =~ [[:space:]] ]]; then
    log_error "Invalid external PostgreSQL username."
    return 1
  fi
  case "$sslmode" in
    disable|prefer|require|verify-ca|verify-full) ;;
    *)
      log_error "Invalid --db-sslmode '$sslmode' (expected disable|prefer|require|verify-ca|verify-full)."
      return 1
      ;;
  esac

  local enc_user enc_pass enc_db auth_part host_part
  enc_user="$(uri_encode_component "$user")"
  enc_db="$(uri_encode_component "$dbname")"
  if [[ -n "$pass" ]]; then
    enc_pass="$(uri_encode_component "$pass")"
    auth_part="${enc_user}:${enc_pass}"
  else
    auth_part="${enc_user}"
  fi
  if [[ "$host" == *:* && "$host" != \[*\] ]]; then
    host_part="[${host}]"
  else
    host_part="$host"
  fi
  printf 'postgresql://%s@%s:%s/%s?sslmode=%s' "$auth_part" "$host_part" "$port" "$enc_db" "$sslmode"
}

probe_external_database_live() {
  local database_url="$1"
  validate_external_database_url "$database_url" || return 1
  local redacted
  redacted="$(redact_postgres_url "$database_url")"

  if command -v psql >/dev/null 2>&1; then
    log_info "Probing external PostgreSQL ($redacted) via psql..."
    if PGCONNECT_TIMEOUT=5 psql "$database_url" -Atqc "SELECT current_setting('server_version');" >/dev/null 2>&1; then
      local ver
      ver="$(PGCONNECT_TIMEOUT=5 psql "$database_url" -Atqc "SELECT current_setting('server_version');" 2>/dev/null || echo unknown)"
      log_info "External PostgreSQL connection verified (server_version=$ver)."
      return 0
    else
      log_error "Failed to connect or authenticate to external PostgreSQL ($redacted)."
      return 1
    fi
  elif command -v pg_isready >/dev/null 2>&1; then
    log_info "Probing external PostgreSQL ($redacted) via pg_isready..."
    if pg_isready -t 5 -d "$database_url" >/dev/null 2>&1; then
      log_info "External PostgreSQL endpoint is accepting connections."
      return 0
    else
      log_error "External PostgreSQL endpoint is unreachable ($redacted)."
      return 1
    fi
  else
    log_error "Neither psql nor pg_isready is installed on host to run live --verify-db check (use './install.sh --ui' for built-in Bun.SQL preflight)."
    return 1
  fi
}

upsert_install_env_kv() {
  local env_file="$1"
  local key="$2"
  local val="$3"
  local escaped_val="${val//\\/\\\\}"
  escaped_val="${escaped_val//\"/\\\"}"
  escaped_val="${escaped_val//\$/\\\$}"
  escaped_val="${escaped_val//\`/\\\`}"

  mkdir -p "$(dirname "$env_file")"
  local tmp_file="${env_file}.tmp-$$"
  (
    umask 077
    if [[ -f "$env_file" ]]; then
      grep -v "^${key}=" "$env_file" > "$tmp_file" || true
    else
      : > "$tmp_file"
    fi
    printf '%s="%s"\n' "$key" "$escaped_val" >> "$tmp_file"
    chmod 600 "$tmp_file"
    mv -f "$tmp_file" "$env_file"
  )
}

remove_install_env_key() {
  local env_file="$1"
  local key="$2"
  [[ ! -f "$env_file" ]] && return 0
  local tmp_file="${env_file}.tmp-$$"
  (
    umask 077
    grep -v "^${key}=" "$env_file" > "$tmp_file" || true
    chmod 600 "$tmp_file"
    mv -f "$tmp_file" "$env_file"
  )
}

read_install_env_key() {
  local env_file="$1"
  local key="$2"
  [[ ! -f "$env_file" ]] && return 0
  local line
  line="$(grep -E "^${key}=" "$env_file" | tail -n1 || true)"
  [[ -z "$line" ]] && return 0
  local val="${line#*=}"
  if [[ "$val" == \"*\" && "$val" == *\" ]]; then
    val="${val:1:${#val}-2}"
  fi
  printf '%s' "$val"
}

detect_os_family() {
  local id="unknown" id_like="" version_id="unknown" pretty="Unknown OS"
  if [[ -f /etc/os-release ]]; then
    # shellcheck disable=SC1091
    source /etc/os-release
    id="${ID:-unknown}"
    id_like="${ID_LIKE:-}"
    version_id="${VERSION_ID:-unknown}"
    pretty="${PRETTY_NAME:-$id $version_id}"
  elif [[ "$(uname -s)" == "Darwin" ]]; then
    id="darwin-dev"
    version_id="$(sw_vers -productVersion 2>/dev/null || echo dev)"
    pretty="macOS Dev Sandbox ($version_id)"
  fi

  local id_lower id_like_lower family="unsupported"
  id_lower="$(printf '%s' "$id" | tr '[:upper:]' '[:lower:]')"
  id_like_lower="$(printf '%s' "$id_like" | tr '[:upper:]' '[:lower:]')"
  case "$id_lower" in
    openeuler) family="openeuler" ;;
    anolis) family="anolis" ;;
    opencloudos|tencentos) family="opencloudos" ;;
    ubuntu) family="ubuntu" ;;
    debian) family="debian" ;;
    rhel|rocky|almalinux|centos|ol) family="rhel" ;;
    darwin-dev) family="debian" ;;
    *)
      if [[ " $id_like_lower " == *" openeuler "* ]]; then family="openeuler"
      elif [[ " $id_like_lower " == *" anolis "* ]]; then family="anolis"
      elif [[ " $id_like_lower " == *" opencloudos "* ]]; then family="opencloudos"
      elif [[ " $id_like_lower " == *" debian "* ]]; then family="debian"
      elif [[ " $id_like_lower " == *" rhel "* || " $id_like_lower " == *" fedora "* ]]; then family="rhel"
      fi
      ;;
  esac

  printf '%s|%s|%s|%s\n' "$family" "$id" "$version_id" "$pretty"
}

detect_arch() {
  local raw
  raw="$(uname -m)"
  case "$raw" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "unsupported:$raw" ;;
  esac
}

detect_container_runtime() {
  if command -v podman >/dev/null 2>&1; then
    echo "podman|$(podman --version 2>/dev/null || echo podman)"
  elif command -v docker >/dev/null 2>&1; then
    echo "docker|$(docker --version 2>/dev/null || echo docker)"
  elif [[ -x "$SC_RELEASES_ROOT/current/bin/podman" ]]; then
    echo "bundled-static-podman|$("$SC_RELEASES_ROOT/current/bin/podman" --version 2>/dev/null || echo static-podman)"
  elif compgen -G "$BUNDLE_ROOT/addons/addon-runtime-podman*" >/dev/null 2>&1; then
    echo "bundled-static-podman|addon-runtime-podman (staged in addons/)"
  else
    echo "missing|none"
  fi
}

detect_selinux_mode() {
  if command -v getenforce >/dev/null 2>&1; then
    getenforce 2>/dev/null | tr '[:upper:]' '[:lower:]'
  else
    echo "disabled"
  fi
}

validate_tar_archive() {
  local archive="$1"
  local list_output="" verbose_output=""
  if [[ "$archive" == *.tar.zst ]]; then
    list_output="$(tar --zstd -tf "$archive")" || { log_error "Unreadable tar.zst archive: $archive"; exit 1; }
    verbose_output="$(tar --zstd -tvf "$archive")" || { log_error "Unreadable tar.zst archive: $archive"; exit 1; }
  elif [[ "$archive" == *.tar.xz || "$archive" == *.txz ]]; then
    if ! command -v xz >/dev/null 2>&1; then
      log_error "xz is required to read .tar.xz archive: $archive (use the .run self-extracting bundle or install xz)"
      exit 1
    fi
    list_output="$(xz -dc "$archive" | tar -tf -)" || { log_error "Unreadable tar.xz archive: $archive"; exit 1; }
    verbose_output="$(xz -dc "$archive" | tar -tvf -)" || { log_error "Unreadable tar.xz archive: $archive"; exit 1; }
  elif [[ "$archive" == *.tar.gz || "$archive" == *.tgz ]]; then
    list_output="$(tar -tzf "$archive")" || { log_error "Unreadable tar.gz archive: $archive"; exit 1; }
    verbose_output="$(tar -tvzf "$archive")" || { log_error "Unreadable tar.gz archive: $archive"; exit 1; }
  else
    log_error "Unsupported archive format: $archive (expected .tar.xz, .tar.zst, or .tar.gz)"
    exit 1
  fi

  local count=0 line rel
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    count=$((count + 1))
    if (( count > SC_MAX_ARCHIVE_MEMBERS )); then
      log_error "Archive exceeds maximum member count (${SC_MAX_ARCHIVE_MEMBERS}): $archive"
      exit 1
    fi
    [[ "$line" != /* ]] || { log_error "Archive contains absolute path: $line"; exit 1; }
    [[ "$line" != *\\* ]] || { log_error "Archive contains backslash path: $line"; exit 1; }
    rel="${line#./}"
    case "/$rel/" in
      *"/../"*) log_error "Archive contains path traversal: $line"; exit 1 ;;
    esac
  done <<<"$list_output"

  local verbose_count=0 first
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    verbose_count=$((verbose_count + 1))
    first="${line:0:1}"
    if [[ "$first" != "-" && "$first" != "d" ]]; then
      log_error "Archive contains non-regular or link member: $line"
      exit 1
    fi
  done <<<"$verbose_output"

  if [[ "$count" -eq 0 || "$count" -ne "$verbose_count" ]]; then
    log_error "Archive member inventory is empty or inconsistent: $archive"
    exit 1
  fi
}

extract_tar_archive() {
  local archive="$1"
  local dest="$2"
  validate_tar_archive "$archive"
  mkdir -p "$dest"
  if [[ "$archive" == *.tar.zst ]]; then
    tar --zstd --no-same-owner -xf "$archive" -C "$dest"
  elif [[ "$archive" == *.tar.xz || "$archive" == *.txz ]]; then
    if ! command -v xz >/dev/null 2>&1; then
      log_error "xz is required to extract .tar.xz archive: $archive (use the .run self-extracting bundle or install xz)"
      exit 1
    fi
    xz -dc "$archive" | tar --no-same-owner -xf - -C "$dest"
  elif [[ "$archive" == *.tar.gz || "$archive" == *.tgz ]]; then
    tar --no-same-owner -xzf "$archive" -C "$dest"
  else
    log_error "Unsupported archive format: $archive (expected .tar.xz, .tar.zst, or .tar.gz)"
    exit 1
  fi
}

verify_bundle_directory() {
  local dir="$1"
  local required_file
  for required_file in SUPACLOUD-OFFLINE-BUNDLE.json SUPACLOUD-OFFLINE-BUNDLE.sig SHA256SUMS; do
    if [[ ! -f "$dir/$required_file" || -L "$dir/$required_file" ]]; then
      log_error "Missing or unsafe required bundle file: $required_file"
      exit 1
    fi
  done

  if ! command -v python3 >/dev/null 2>&1; then
    log_error "python3 is required to validate the offline bundle manifest and Ed25519 signature"
    exit 1
  fi
  if [[ -z "$TRUSTED_PUBLIC_KEY_PEM" ]]; then
    log_error "SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM is required to verify offline bundle signatures"
    exit 1
  fi

  local manifest_meta=""
  manifest_meta="$(OFFLINE_TRUSTED_PUBLIC_KEY_PEM="$TRUSTED_PUBLIC_KEY_PEM" python3 - "$dir" <<'PY'
import base64
import hashlib
import json
import os
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
manifest_path = root / "SUPACLOUD-OFFLINE-BUNDLE.json"
sig_path = root / "SUPACLOUD-OFFLINE-BUNDLE.sig"

def fail(message):
    print(message, file=sys.stderr)
    raise SystemExit(1)

def load_pem_public_key(pem):
    lines = [line.strip() for line in pem.strip().splitlines() if line.strip()]
    if not lines or lines[0] != "-----BEGIN PUBLIC KEY-----" or lines[-1] != "-----END PUBLIC KEY-----":
        fail("Trusted public key must be an SPKI PEM PUBLIC KEY block")
    try:
        der = base64.b64decode("".join(lines[1:-1]), validate=True)
    except Exception as exc:
        fail(f"Invalid trusted public key base64: {exc}")
    if len(der) != 44 or der[:12] != bytes.fromhex("302a300506032b6570032100"):
        fail("Trusted public key is not an Ed25519 SPKI key")
    return der[12:]

P = 2 ** 255 - 19
L = 2 ** 252 + 27742317777372353535851937790883648493
D = (-121665 * pow(121666, P - 2, P)) % P
I = pow(2, (P - 1) // 4, P)

def xrecover(y):
    xx = (y * y - 1) * pow(D * y * y + 1, P - 2, P) % P
    x = pow(xx, (P + 3) // 8, P)
    if (x * x - xx) % P != 0:
        x = (x * I) % P
    if (x * x - xx) % P != 0:
        fail("Invalid Ed25519 public key point")
    if x % 2 != 0:
        x = P - x
    return x

By = 4 * pow(5, P - 2, P) % P
Bx = xrecover(By)
B = (Bx % P, By % P)

def edwards_add(P1, P2):
    x1, y1 = P1
    x2, y2 = P2
    denom = (D * x1 * x2 * y1 * y2) % P
    x3 = (x1 * y2 + x2 * y1) * pow(1 + denom, P - 2, P) % P
    y3 = (y1 * y2 + x1 * x2) * pow(1 - denom, P - 2, P) % P
    return x3, y3

def scalarmult(P1, e):
    if e == 0:
        return (0, 1)
    Q = scalarmult(P1, e // 2)
    Q = edwards_add(Q, Q)
    if e & 1:
        Q = edwards_add(Q, P1)
    return Q

def decode_point(raw):
    if len(raw) != 32:
        fail("Invalid Ed25519 point length")
    y = int.from_bytes(raw, "little") & ((1 << 255) - 1)
    sign = raw[31] >> 7
    if y >= P:
        fail("Invalid Ed25519 point encoding")
    x = xrecover(y)
    if x & 1 != sign:
        x = P - x
    return x, y

def verify_ed25519(public_key, message, signature):
    if len(public_key) != 32 or len(signature) != 64:
        return False
    try:
        R = decode_point(signature[:32])
        A = decode_point(public_key)
    except SystemExit:
        return False
    S = int.from_bytes(signature[32:], "little")
    if S >= L:
        return False
    h = int.from_bytes(hashlib.sha512(signature[:32] + public_key + message).digest(), "little") % L
    return scalarmult(B, S) == edwards_add(R, scalarmult(A, h))

semver_re = re.compile(r"^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:[+-][A-Za-z0-9._-]+)?$")
safe_id_re = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
relative_re = re.compile(r"^(?!/)(?!.*(?:^|/)\.\.(?:/|$))[A-Za-z0-9._/-]{1,256}$")
sha256_re = re.compile(r"^[a-f0-9]{64}$")
commit_re = re.compile(r"^[a-f0-9]{40}$")
glibc_re = re.compile(r"^\d+\.\d+$")

def require(condition, message):
    if not condition:
        fail(message)

def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

def allowed_bundle_files(manifest):
    allowed = {
        "SUPACLOUD-OFFLINE-BUNDLE.json",
        "SUPACLOUD-OFFLINE-BUNDLE.sig",
        "SHA256SUMS",
    }
    allowed.update(component["relative_path"] for component in manifest["components"])
    if manifest["bundle_kind"] == "core":
        allowed.update({
            "install.sh",
            "bin/supacloudctl",
            "addons/README.txt",
            "supacloud.install.example.yaml",
            "systemd/supacloud-postgres.service",
            "systemd/supacloud.service",
            "systemd/supacloud-postrust.service",
            "systemd/external/supacloud.service",
            "systemd/external/supacloud-postrust.service",
        })
    return allowed

def validate_manifest(obj):
    require(isinstance(obj, dict), "Manifest must be a JSON object")
    required = {
        "schema", "bundle_id", "bundle_kind", "release_version", "architecture",
        "built_at", "source_commit", "min_glibc_version", "supported_distro_families",
        "total_unpacked_bytes", "components",
    }
    optional = {"addon_id", "target_component", "min_compatible_release"}
    require(required.issubset(obj.keys()), "Manifest is missing required fields")
    require(set(obj.keys()).issubset(required | optional), "Manifest contains unexpected fields")
    require(obj["schema"] == "supacloud.offline-bundle-manifest.v1", "Unsupported manifest schema")
    require(isinstance(obj["bundle_id"], str) and safe_id_re.match(obj["bundle_id"]), "Invalid bundle_id")
    require(obj["bundle_kind"] in ("core", "addon", "patch"), "Invalid bundle_kind")
    require(isinstance(obj["release_version"], str) and semver_re.match(obj["release_version"]), "Invalid release_version")
    require(obj["architecture"] in ("amd64", "arm64"), "Invalid architecture")
    require(isinstance(obj["built_at"], str) and 20 <= len(obj["built_at"]) <= 40, "Invalid built_at")
    require(isinstance(obj["source_commit"], str) and commit_re.match(obj["source_commit"]), "Invalid source_commit")
    require(isinstance(obj["min_glibc_version"], str) and glibc_re.match(obj["min_glibc_version"]), "Invalid min_glibc_version")
    families = obj["supported_distro_families"]
    allowed_families = {"debian", "ubuntu", "rhel", "openeuler", "anolis", "opencloudos"}
    require(isinstance(families, list) and 1 <= len(families) <= 6 and all(f in allowed_families for f in families), "Invalid supported_distro_families")
    require(isinstance(obj["total_unpacked_bytes"], int) and not isinstance(obj["total_unpacked_bytes"], bool) and obj["total_unpacked_bytes"] >= 1, "Invalid total_unpacked_bytes")
    components = obj["components"]
    require(isinstance(components, list) and 1 <= len(components) <= 32, "Invalid components list")
    comp_required = {"id", "version", "category", "delivery_kind", "upgrade_class", "relative_path", "sha256", "size_bytes", "requires_db_backup", "supports_arm64_64k_page"}
    comp_optional = {"patch_stamp", "health_endpoint", "systemd_unit"}
    delivery_kinds = {"oci-image-archive", "native-binary", "static-web-archive", "systemd-template", "addon-archive", "repo-archive"}
    ids = set()
    total = 0
    for comp in components:
        require(isinstance(comp, dict), "Component entries must be objects")
        require(comp_required.issubset(comp.keys()), "Component is missing required fields")
        require(set(comp.keys()).issubset(comp_required | comp_optional), "Component contains unexpected fields")
        require(isinstance(comp["id"], str) and safe_id_re.match(comp["id"]), "Invalid component id")
        require(comp["id"] not in ids, f"Duplicate component id: {comp['id']}")
        ids.add(comp["id"])
        require(isinstance(comp["version"], str) and semver_re.match(comp["version"]), "Invalid component version")
        require(comp["category"] in ("core", "addon"), "Invalid component category")
        require(comp["delivery_kind"] in delivery_kinds, "Invalid component delivery_kind")
        require(comp["upgrade_class"] in ("class-a", "class-b", "class-c"), "Invalid component upgrade_class")
        require(isinstance(comp["relative_path"], str) and relative_re.match(comp["relative_path"]), "Invalid component relative_path")
        require(isinstance(comp["sha256"], str) and sha256_re.match(comp["sha256"]), "Invalid component sha256")
        require(isinstance(comp["size_bytes"], int) and not isinstance(comp["size_bytes"], bool) and comp["size_bytes"] >= 1, "Invalid component size_bytes")
        require(isinstance(comp["requires_db_backup"], bool), "Invalid component requires_db_backup")
        require(isinstance(comp["supports_arm64_64k_page"], bool), "Invalid component supports_arm64_64k_page")
        if comp["upgrade_class"] == "class-b":
            require(comp["requires_db_backup"], "Class-B component must require database backup")
        total += comp["size_bytes"]
    require(total == obj["total_unpacked_bytes"], "total_unpacked_bytes must equal sum of component sizes")
    if obj["bundle_kind"] == "core":
        needed = {"postgres", "postrust", "gotrue", "realtime-gateway", "edge-gateway", "management-api", "edge-runtime", "data-gateway", "image-gateway", "jit-gateway", "victoria-logs", "web-console"}
        require(needed.issubset(ids), "Core manifest is missing required components")
    if "addon_id" in obj:
        require(isinstance(obj["addon_id"], str) and safe_id_re.match(obj["addon_id"]), "Invalid addon_id")
    if "target_component" in obj:
        require(isinstance(obj["target_component"], str) and safe_id_re.match(obj["target_component"]), "Invalid target_component")
    if "min_compatible_release" in obj:
        require(isinstance(obj["min_compatible_release"], str) and semver_re.match(obj["min_compatible_release"]), "Invalid min_compatible_release")
    require(len(obj["built_at"]) >= 20 and obj["built_at"].endswith("Z"), "Invalid built_at timestamp")
    require(obj["bundle_kind"] != "addon" or "addon_id" in obj, "Addon bundle requires addon_id")
    if obj["bundle_kind"] == "patch":
        require("target_component" in obj and len(components) == 1 and components[0]["id"] == obj["target_component"], "Patch bundle must contain exactly one matching target_component")
    return obj

try:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest = validate_manifest(manifest)
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    signature_text = sig_path.read_text(encoding="utf-8").strip()
    require(bool(signature_text) and re.fullmatch(r"[A-Za-z0-9+/=]+", signature_text), "Invalid signature encoding")
    signature = base64.b64decode(signature_text, validate=True)
    require(len(signature) == 64, "Invalid Ed25519 signature length")
    public_key = load_pem_public_key(os.environ.get("OFFLINE_TRUSTED_PUBLIC_KEY_PEM", ""))
    require(verify_ed25519(public_key, canonical, signature), "Ed25519 signature verification failed")

    allowed_files = allowed_bundle_files(manifest)
    for entry in root.rglob("*"):
        if entry.is_symlink():
            fail(f"Bundle contains a symbolic link: {entry.relative_to(root).as_posix()}")
        if entry.is_dir():
            continue
        relative = entry.relative_to(root).as_posix()
        require(relative in allowed_files, f"Bundle contains an unexpected member: {relative}")
    for relative in allowed_files:
        candidate = root / relative
        require(candidate.is_file() and not candidate.is_symlink(), f"Bundle is missing required file: {relative}")

    checksum_path = root / "SHA256SUMS"
    checksum_entries = {}
    for raw_line in checksum_path.read_text(encoding="utf-8").splitlines():
        if not raw_line:
            continue
        match = re.fullmatch(r"([a-f0-9]{64}) [ *](.+)", raw_line)
        require(match is not None, "Invalid SHA256SUMS entry")
        relative = match.group(2)
        require(relative in allowed_files and relative != "SHA256SUMS", f"SHA256SUMS contains unsafe or unexpected path: {relative}")
        require(relative not in checksum_entries, f"SHA256SUMS contains duplicate path: {relative}")
        checksum_entries[relative] = match.group(1)
    expected_entries = allowed_files - {"SHA256SUMS"}
    require(set(checksum_entries) == expected_entries, "SHA256SUMS inventory does not match signed bundle contents")
    for relative, expected_digest in checksum_entries.items():
        actual_digest = file_sha256(root / relative)
        require(actual_digest == expected_digest, f"SHA256SUMS mismatch for {relative}")
    for component in manifest["components"]:
        relative = component["relative_path"]
        require(checksum_entries.get(relative) == component["sha256"], f"Component digest does not match signed manifest: {relative}")
        require((root / relative).stat().st_size == component["size_bytes"], f"Component size does not match signed manifest: {relative}")
except Exception as exc:
    if isinstance(exc, SystemExit):
        raise
    fail(f"Offline bundle verification failed: {exc}")

requires_backup = "true" if any(c.get("requires_db_backup") for c in manifest["components"]) else "false"
all_64k_supported = "true" if all(c.get("supports_arm64_64k_page") for c in manifest["components"]) else "false"
component_paths = ";".join(c["relative_path"] for c in manifest["components"])
print("\t".join([
    manifest["bundle_kind"],
    manifest["release_version"],
    manifest.get("addon_id", ""),
    manifest.get("target_component", ""),
    requires_backup,
    component_paths,
    all_64k_supported,
]))
PY
)" || { log_error "Offline bundle manifest validation or Ed25519 signature verification failed in $dir"; exit 1; }
  IFS=$'\t' read -r VERIFIED_BUNDLE_KIND VERIFIED_RELEASE_VERSION VERIFIED_ADDON_ID VERIFIED_TARGET_COMPONENT VERIFIED_REQUIRES_BACKUP VERIFIED_COMPONENT_PATHS VERIFIED_ALL_ARM64_64K_SUPPORTED <<<"$manifest_meta"
  local host_arch host_page_size
  host_arch="$(detect_arch)"
  host_page_size="$(getconf PAGESIZE 2>/dev/null || echo 4096)"
  if [[ "$host_arch" == "arm64" && "$host_page_size" == "65536" && "$VERIFIED_ALL_ARM64_64K_SUPPORTED" != "true" ]]; then
    log_error "Bundle contains components not verified for ARM64 64KB kernel page hosts; rebuild with --arm64-64k-page-verified after real validation"
    exit 1
  fi
  log_info "Verified Ed25519 signature, manifest schema, component digests, archive whitelist, and SHA256SUMS in $dir"
}

atomic_switch_symlink() {
  local target_dir="$1"
  local link_path="$2"
  local tmp_link="${link_path}.next-$$"
  rm -f "$tmp_link"
  ln -s "$target_dir" "$tmp_link"
  if ! mv -Tf "$tmp_link" "$link_path" 2>/dev/null; then
    mv -hf "$tmp_link" "$link_path"
  fi
}

apply_selinux_relabel_if_needed() {
  local target_dir="$1"
  local selinux_mode
  selinux_mode="$(detect_selinux_mode)"
  if [[ "$selinux_mode" == "enforcing" || "$selinux_mode" == "permissive" ]]; then
    if command -v restorecon >/dev/null 2>&1; then
      log_info "SELinux is $selinux_mode (kept enabled); running restorecon on $target_dir"
      restorecon -Rv "$target_dir" >/dev/null 2>&1 || true
    fi
  fi
}

detect_runtime_executable() {
  if command -v podman >/dev/null 2>&1; then
    command -v podman
  elif command -v docker >/dev/null 2>&1; then
    command -v docker
  elif [[ -x "$SC_RELEASES_ROOT/current/bin/podman" ]]; then
    printf '%s' "$SC_RELEASES_ROOT/current/bin/podman"
  else
    return 1
  fi
}

load_release_oci_images() {
  local release_dir="$1"
  local image_dir="$release_dir/core/images"
  [[ -d "$image_dir" ]] || return 0
  local images=()
  shopt -s nullglob
  for img in "$image_dir"/*.oci.tar "$image_dir"/*.tar; do
    [[ -f "$img" ]] && images+=("$img")
  done
  shopt -u nullglob
  if (( ${#images[@]} == 0 )); then
    return 0
  fi
  local runtime
  runtime="$(detect_runtime_executable)" || {
    log_error "No Podman/Docker runtime is available to load bundled OCI images"
    return 1
  }
  local img
  for img in "${images[@]}"; do
    log_info "Loading bundled OCI image $(basename "$img") via $runtime"
    "$runtime" load -i "$img" >/dev/null || {
      log_error "Failed to load bundled OCI image: $img"
      return 1
    }
  done
}

install_release_systemd_units() {
  local release_dir="$1"
  local units_dir="$release_dir/systemd"
  [[ -d "$units_dir" ]] || return 0
  if [[ ! -d "$SC_SYSTEMD_DIR" ]]; then
    if [[ -w "$(dirname "$SC_SYSTEMD_DIR")" ]]; then
      mkdir -p "$SC_SYSTEMD_DIR"
    else
      sudo mkdir -p "$SC_SYSTEMD_DIR"
    fi
  fi
  local unit_src unit_name
  shopt -s nullglob
  for unit_src in "$units_dir"/*.service; do
    unit_name="$(basename "$unit_src")"
    [[ "$unit_name" =~ ^[a-z0-9][a-z0-9._@-]*\.service$ ]] || {
      log_error "Invalid systemd unit name in bundle: $unit_name"
      shopt -u nullglob
      return 1
    }
    if [[ -w "$SC_SYSTEMD_DIR" ]]; then
      install -m 0644 "$unit_src" "$SC_SYSTEMD_DIR/$unit_name" || { shopt -u nullglob; return 1; }
    else
      sudo install -m 0644 "$unit_src" "$SC_SYSTEMD_DIR/$unit_name" || { shopt -u nullglob; return 1; }
    fi
  done
  shopt -u nullglob
}

unit_names_for_release() {
  local release_dir="$1"
  local units_dir="$release_dir/systemd"
  local unit_src unit_name
  if [[ -d "$units_dir" ]]; then
    shopt -s nullglob
    for unit_src in "$units_dir"/*.service; do
      basename "$unit_src"
    done
    shopt -u nullglob
  fi
  if [[ "$VERIFIED_BUNDLE_KIND" == "patch" && -n "$VERIFIED_TARGET_COMPONENT" ]]; then
    case "$VERIFIED_TARGET_COMPONENT" in
      postgres) printf '%s\n' supacloud-postgres.service ;;
      postrust) printf '%s\n' supacloud-postrust.service ;;
      gotrue) printf '%s\n' supacloud-gotrue.service ;;
      realtime-gateway) printf '%s\n' supacloud-realtime-gateway.service ;;
      edge-gateway) printf '%s\n' supacloud-edge-gateway.service ;;
      management-api) printf '%s\n' supacloud.service ;;
      edge-runtime) printf '%s\n' supacloud-edge-runtime.service ;;
      pgredis|pgredis-runtime) printf '%s\n' supacloud-data-gateway.service ;;
      image-gateway) printf '%s\n' supacloud-image.service ;;
      jit-gateway) printf '%s\n' supacloud-jit-gateway.service ;;
      opsd) printf '%s\n' supacloud-opsd.service ;;
      data-gateway) printf '%s\n' supacloud-data-gateway.service ;;
      worker-supervisor) printf '%s\n' supacloud-worker-supervisor.service ;;
      victoria-logs) printf '%s\n' supacloud-victorialogs.service ;;
      web-console) printf '%s\n' supacloud.service ;;
    esac
  fi
}

activate_release_runtime() {
  local release_dir="$1"
  local db_mode
  db_mode="$(current_database_mode)"
  install_release_systemd_units "$release_dir" || return 1
  if [[ "$db_mode" == "external" ]]; then
    log_info "External database mode active: skipping bundled OCI image loading."
  else
    load_release_oci_images "$release_dir" || return 1
  fi

  local units=()
  local unit
  while IFS= read -r unit; do
    [[ -n "$unit" ]] && units+=("$unit")
  done < <(unit_names_for_release "$release_dir")

  if (( ${#units[@]} > 0 )); then
    command -v systemctl >/dev/null 2>&1 || {
      log_error "systemctl is required to activate and health-check release services"
      return 1
    }
    if [[ -x "$release_dir/bin/supacloud-opsd" ]]; then
      local data_root="${SC_DATA_ROOT:-/var/lib/supacloud}"
      mkdir -p "$data_root/functions" "$data_root/runtime" 2>/dev/null || true
      "$release_dir/bin/supacloud-opsd" cutover migrate \
        --functions-root "$data_root/functions" \
        --snapshot-dir "$data_root/runtime" >/dev/null 2>&1 || true
    fi
    systemctl daemon-reload || { log_error "systemctl daemon-reload failed"; return 1; }
    for unit in "${units[@]}"; do
      systemctl enable "$unit" >/dev/null 2>&1 || { log_error "Failed to enable $unit"; return 1; }
      if ! systemctl restart "$unit"; then
        log_error "Failed to restart $unit"
        return 1
      fi
    done
    for unit in "${units[@]}"; do
      local attempt=1 active=0
      while (( attempt <= SC_SERVICE_HEALTH_ATTEMPTS )); do
        if systemctl is-active --quiet "$unit"; then
          active=1
          break
        fi
        sleep 1
        attempt=$((attempt + 1))
      done
      if (( active == 0 )); then
        log_error "Service $unit did not become healthy after activation"
        return 1
      fi
    done
  fi
}

switch_release_with_activation() {
  local target_dir="$1"
  local previous_target="$2"
  configure_release_systemd_for_db_mode "$target_dir" "$(current_database_mode)" || return 1
  atomic_switch_symlink "$target_dir" "$SC_RELEASES_ROOT/current"
  apply_selinux_relabel_if_needed "$SC_RELEASES_ROOT"
  if ! activate_release_runtime "$target_dir"; then
    log_error "Release activation failed; restoring previous runtime state"
    if [[ -n "$previous_target" && -d "$previous_target" ]]; then
      atomic_switch_symlink "$previous_target" "$SC_RELEASES_ROOT/current"
      activate_release_runtime "$previous_target" || log_error "Previous release runtime reactivation failed"
    else
      rm -f "$SC_RELEASES_ROOT/current"
    fi
    return 1
  fi
}

addon_unit_name() {
  case "$1" in
    addon-doc-media) printf '%s' "supacloud-image.service" ;;
    addon-storage) printf '%s' "juicefs-s3.service" ;;
    addon-pipelines-realtime-elixir) printf '%s' "supacloud-realtime.service" ;;
    addon-runtime-podman) printf '%s' "podman.service" ;;
    addon-pigsty-ha) printf '%s' "patroni.service" ;;
    *) return 1 ;;
  esac
}

control_addon_service() {
  local addon_id="$1"
  local action="$2"
  [[ "$addon_id" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]] || { log_error "Invalid addon id: $addon_id"; return 1; }
  local unit
  unit="$(addon_unit_name "$addon_id")" || { log_error "Unsupported optional addon: $addon_id"; return 1; }
  command -v systemctl >/dev/null 2>&1 || { log_error "systemctl is required to ${action} addon '$addon_id'"; return 1; }
  if [[ "$action" == "enable" ]]; then
    systemctl enable --now "$unit" || { log_error "Failed to enable and start $unit"; return 1; }
    systemctl is-active --quiet "$unit" || { log_error "Addon service $unit is not active after enable"; return 1; }
  else
    systemctl disable --now "$unit" || { log_error "Failed to disable and stop $unit"; return 1; }
  fi
}

configure_release_systemd_for_db_mode() {
  local release_dir="$1"
  local db_mode="$2"
  [[ ! -d "$release_dir/systemd" ]] && return 0

  if [[ "$db_mode" == "external" ]]; then
    if [[ -d "$release_dir/systemd/external" ]]; then
      cp -f "$release_dir/systemd/external/"*.service "$release_dir/systemd/" 2>/dev/null || true
    else
      for unit_file in "$release_dir/systemd/"*.service; do
        [[ ! -f "$unit_file" ]] && continue
        sed -E 's/[[:space:]]+supacloud-postgres\.service//g' "$unit_file" > "${unit_file}.tmp" && mv -f "${unit_file}.tmp" "$unit_file"
      done
    fi
    if [[ -f "$release_dir/systemd/supacloud-postgres.service" ]]; then
      mv -f "$release_dir/systemd/supacloud-postgres.service" "$release_dir/systemd/supacloud-postgres.service.disabled"
    fi
    log_info "External database mode active: skipped local supacloud-postgres.service and decoupled dependent systemd units."
  else
    if [[ -f "$release_dir/systemd/supacloud-postgres.service.disabled" && ! -f "$release_dir/systemd/supacloud-postgres.service" ]]; then
      mv -f "$release_dir/systemd/supacloud-postgres.service.disabled" "$release_dir/systemd/supacloud-postgres.service"
    fi
    log_info "Bundled database mode active: local supacloud-postgres.service enabled."
  fi
}

current_database_mode() {
  if [[ "$(read_install_env_key "$SC_CONFIG_DIR/install.env" "SUPACLOUD_DEPLOYMENT_PROFILE")" == "external" ]]; then
    printf 'external'
  else
    printf 'bundled'
  fi
}

cmd_preflight() {
  local db_mode="bundled"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --db-mode) db_mode="${2:-bundled}"; shift 2 ;;
      *) log_error "Unknown preflight option: $1"; exit 1 ;;
    esac
  done

  local os_info family distro_id version_id pretty arch page_size selinux rt_info rt_kind rt_ver major
  os_info="$(detect_os_family)"
  IFS='|' read -r family distro_id version_id pretty <<<"$os_info"
  arch="$(detect_arch)"
  page_size="$(getconf PAGESIZE 2>/dev/null || echo 4096)"
  selinux="$(detect_selinux_mode)"
  rt_info="$(detect_container_runtime)"
  IFS='|' read -r rt_kind rt_ver <<<"$rt_info"

  log_info "=== SupaCloud Air-Gapped Linux & Domestic OS Preflight ==="
  printf '  %-26s %s (family=%s)\n' "Distribution:" "$pretty" "$family"
  printf '  %-26s %s (page_size=%s bytes)\n' "Architecture:" "$arch" "$page_size"
  printf '  %-26s %s (%s)\n' "Container Runtime:" "$rt_kind" "$rt_ver"
  printf '  %-26s %s\n' "Database Mode:" "$db_mode"
  printf '  %-26s %s (Zero Host Repo Mutation)\n' "SELinux / Isolation:" "$selinux"

  local failed=0
  if [[ "$family" == "unsupported" ]]; then
    log_error "Unsupported Linux distro '$distro_id'. Supported: Debian, Ubuntu, RHEL/Rocky/AlmaLinux, openEuler, Anolis OS, OpenCloudOS."
    failed=1
  fi
  if [[ "$arch" == unsupported:* ]]; then
    log_error "Unsupported CPU architecture '$arch'. Supported: amd64 (x86_64), arm64 (aarch64)."
    failed=1
  fi
  major="${version_id%%.*}"
  if [[ "$major" =~ ^[0-9]+$ ]]; then
    case "$family" in
      debian) (( major >= 11 )) || { log_error "Debian ${version_id} is below minimum supported baseline Debian 11."; failed=1; } ;;
      ubuntu) (( major >= 20 )) || { log_error "Ubuntu ${version_id} is below minimum supported baseline Ubuntu 20.04."; failed=1; } ;;
      rhel) (( major >= 8 )) || { log_error "RHEL-family ${version_id} is below minimum supported baseline EL8."; failed=1; } ;;
      openeuler) (( major >= 22 )) || { log_error "openEuler ${version_id} is below minimum supported baseline 22.03 LTS."; failed=1; } ;;
      anolis) (( major >= 8 )) || { log_error "Anolis OS ${version_id} is below minimum supported baseline Anolis OS 8."; failed=1; } ;;
      opencloudos) (( major >= 8 )) || { log_error "OpenCloudOS ${version_id} is below minimum supported baseline OpenCloudOS 8."; failed=1; } ;;
    esac
  fi
  case "$page_size" in
    4096|16384|65536) ;;
    *) log_error "Unsupported kernel memory page size: ${page_size} bytes."; failed=1 ;;
  esac
  if [[ "$arch" == "arm64" && "$page_size" == "65536" ]]; then
    log_warn "ARM64 64KB kernel page size detected (Kunpeng/Phytium); bundle preflight requires components declaring 64KB support."
  fi
  if [[ "$rt_kind" == "missing" ]]; then
    if [[ "$db_mode" == "external" ]]; then
      log_info "No Podman/Docker on host (allowed in external database mode; local supacloud-postgres.service is skipped)."
    else
      log_error "No Podman/Docker detected on host and addon-runtime-podman is not present in addons/."
      failed=1
    fi
  fi

  if [[ "$failed" -ne 0 ]]; then
    exit 1
  fi
  log_info "Preflight check passed."
}

cmd_status() {
  local current_target="none"
  if [[ -L "$SC_RELEASES_ROOT/current" ]]; then
    current_target="$(readlink "$SC_RELEASES_ROOT/current")"
  fi
  local env_file="$SC_CONFIG_DIR/install.env"
  local profile db_url db_summary
  profile="$(read_install_env_key "$env_file" "SUPACLOUD_DEPLOYMENT_PROFILE")"
  db_url="$(read_install_env_key "$env_file" "SUPACLOUD_DATABASE_URL")"
  if [[ "$profile" == "external" && -n "$db_url" ]]; then
    db_summary="external ($(redact_postgres_url "$db_url"), local supacloud-postgres.service disabled)"
  else
    db_summary="bundled (default built-in PostgreSQL, local supacloud-postgres.service)"
  fi

  log_info "=== SupaCloud Offline Platform Status ==="
  printf '  %-26s %s\n' "Active Release Symlink:" "$current_target"
  printf '  %-26s %s\n' "Database Mode:" "$db_summary"
  printf '  %-26s %s\n' "Releases Root:" "$SC_RELEASES_ROOT/releases"
  printf '  %-26s %s\n' "Offline Center Root:" "$SC_OFFLINE_CENTER_ROOT"
  if [[ -d "$SC_RELEASES_ROOT/releases" ]]; then
    log_info "Retained Atomic Releases:"
    ls -1 "$SC_RELEASES_ROOT/releases" 2>/dev/null | sed 's/^/    - /' || true
  fi
}

cmd_test_db() {
  local database_url="" db_host="" db_port="5432" db_name="postgres" db_user="postgres" db_password="" db_sslmode="prefer"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --database-url) database_url="${2:-}"; shift 2 ;;
      --db-host) db_host="${2:-}"; shift 2 ;;
      --db-port) db_port="${2:-5432}"; shift 2 ;;
      --db-name) db_name="${2:-postgres}"; shift 2 ;;
      --db-user) db_user="${2:-postgres}"; shift 2 ;;
      --db-password) db_password="${2:-}"; shift 2 ;;
      --db-sslmode) db_sslmode="${2:-prefer}"; shift 2 ;;
      *) log_error "Unknown test-db option: $1"; exit 1 ;;
    esac
  done

  if [[ -z "$database_url" && -n "$db_host" ]]; then
    database_url="$(build_external_database_url "$db_host" "$db_port" "$db_name" "$db_user" "$db_password" "$db_sslmode")"
  fi
  probe_external_database_live "$database_url"
}

cmd_install() {
  local use_ui=0 non_interactive=0 verify_db=0 config_path="$SC_CONFIG_DIR/install.env"
  local db_mode="" database_url=""
  local db_host="" db_port="5432" db_name="postgres" db_user="postgres" db_password="" db_sslmode="prefer"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --offline) shift ;;
      --ui) use_ui=1; shift ;;
      --non-interactive) non_interactive=1; shift ;;
      --config) config_path="${2:-$config_path}"; shift 2 ;;
      --db-mode) db_mode="${2:-}"; shift 2 ;;
      --database-url) database_url="${2:-}"; shift 2 ;;
      --db-host) db_host="${2:-}"; shift 2 ;;
      --db-port) db_port="${2:-5432}"; shift 2 ;;
      --db-name) db_name="${2:-postgres}"; shift 2 ;;
      --db-user) db_user="${2:-postgres}"; shift 2 ;;
      --db-password) db_password="${2:-}"; shift 2 ;;
      --db-sslmode) db_sslmode="${2:-prefer}"; shift 2 ;;
      --verify-db) verify_db=1; shift ;;
      *) log_error "Unknown install option: $1"; exit 1 ;;
    esac
  done

  # Resolve effective database mode (default: bundled built-in PostgreSQL)
  if [[ -z "$db_mode" ]]; then
    if [[ -n "$database_url" || -n "$db_host" ]]; then
      db_mode="external"
    elif [[ "$(read_install_env_key "$config_path" "SUPACLOUD_DEPLOYMENT_PROFILE")" == "external" ]]; then
      db_mode="external"
    else
      db_mode="bundled"
    fi
  fi

  case "$db_mode" in
    bundled|external) ;;
    *)
      log_error "Invalid --db-mode '$db_mode' (expected 'bundled' or 'external')."
      exit 1
      ;;
  esac

  if [[ "$db_mode" == "external" && "$use_ui" -eq 0 ]]; then
    if [[ -z "$database_url" && -n "$db_host" ]]; then
      database_url="$(build_external_database_url "$db_host" "$db_port" "$db_name" "$db_user" "$db_password" "$db_sslmode")"
    elif [[ -z "$database_url" ]]; then
      database_url="$(read_install_env_key "$config_path" "SUPACLOUD_DATABASE_URL")"
    fi
    validate_external_database_url "$database_url"
    if [[ "$verify_db" -eq 1 ]]; then
      probe_external_database_live "$database_url"
    fi
  fi

  cmd_preflight --db-mode "$db_mode"
  verify_bundle_directory "$BUNDLE_ROOT"
  if [[ "$VERIFIED_BUNDLE_KIND" != "core" ]]; then
    log_error "Offline install requires a core bundle, got '${VERIFIED_BUNDLE_KIND}'"
    exit 1
  fi

  if [[ "$use_ui" -eq 1 ]]; then
    local supacloud_bin="$BUNDLE_ROOT/core/bin/supacloud"
    [[ ! -x "$supacloud_bin" && -x "$BUNDLE_ROOT/core/supacloud" ]] && supacloud_bin="$BUNDLE_ROOT/core/supacloud"
    [[ ! -x "$supacloud_bin" && -x "/usr/local/bin/supacloud" ]] && supacloud_bin="/usr/local/bin/supacloud"
    if [[ -x "$supacloud_bin" ]]; then
      log_info "Launching Stage-1 Ephemeral Visual Setup Wizard on 127.0.0.1:9443..."
      exec "$supacloud_bin" bootstrap-ui --host 127.0.0.1 --port 9443 --bundle-root "$BUNDLE_ROOT" --config-output "$config_path"
    else
      log_error "Management API binary not found at $supacloud_bin for --ui mode."
      exit 1
    fi
  fi

  # Persist database mode atomically into 0600 install.env before activation.
  if [[ "$db_mode" == "external" ]]; then
    upsert_install_env_kv "$config_path" "SUPACLOUD_DEPLOYMENT_PROFILE" "external"
    upsert_install_env_kv "$config_path" "SUPACLOUD_DATABASE_URL" "$database_url"
    if [[ -n "$db_password" ]]; then
      upsert_install_env_kv "$config_path" "POSTGRES_PASSWORD" "$db_password"
    fi
    log_info "Configured external PostgreSQL in $config_path ($(redact_postgres_url "$database_url"))"
  else
    local existing_profile
    existing_profile="$(read_install_env_key "$config_path" "SUPACLOUD_DEPLOYMENT_PROFILE")"
    if [[ -z "$existing_profile" || "$existing_profile" == "external" ]]; then
      upsert_install_env_kv "$config_path" "SUPACLOUD_DEPLOYMENT_PROFILE" "podman"
    fi
    remove_install_env_key "$config_path" "SUPACLOUD_DATABASE_URL"
    log_info "Configured default bundled PostgreSQL deployment profile in $config_path"
  fi

  local version="$VERIFIED_RELEASE_VERSION"
  local release_dir="$SC_RELEASES_ROOT/releases/v${version}"
  local staging_dir="$SC_RELEASES_ROOT/releases/.staging-v${version}-$$"
  local previous_target=""
  if [[ -L "$SC_RELEASES_ROOT/current" ]]; then
    previous_target="$(readlink "$SC_RELEASES_ROOT/current" || true)"
  fi

  log_info "Staging offline release v${version} into $release_dir ..."
  mkdir -p "$SC_RELEASES_ROOT/releases"
  rm -rf "$staging_dir"
  mkdir -p "$staging_dir"
  cp -a "$BUNDLE_ROOT/." "$staging_dir/"
  printf '%s\n' "$version" > "$staging_dir/VERSION"
  rm -rf "$release_dir"
  mv "$staging_dir" "$release_dir"

  if ! switch_release_with_activation "$release_dir" "$previous_target"; then
    rm -rf "$release_dir"
    exit 1
  fi

  if [[ -w /usr/local/bin ]]; then
    ln -sfn "$SC_RELEASES_ROOT/current/bin/supacloudctl" /usr/local/bin/supacloudctl
    ln -sfn /usr/local/bin/supacloudctl /usr/local/bin/sc
  fi

  # Auto-discover optional add-on packages placed in addons/
  if [[ -d "$BUNDLE_ROOT/addons" ]]; then
    shopt -s nullglob
    for addon_pkg in "$BUNDLE_ROOT/addons"/addon-*.tar.xz "$BUNDLE_ROOT/addons"/addon-*.tar.zst "$BUNDLE_ROOT/addons"/addon-*.tar.gz; do
      log_info "Auto-discovered optional offline add-on: $(basename "$addon_pkg")"
      cmd_addon install "$addon_pkg"
    done
    shopt -u nullglob
  fi

  if [[ "$non_interactive" -eq 1 ]]; then
    log_info "Non-interactive offline staging completed using config $config_path (db_mode=$db_mode)"
  fi
  log_info "SupaCloud v${version} offline bundle activated at $SC_RELEASES_ROOT/current (db_mode=$db_mode)"
}

cmd_addon() {
  local sub="${1:-list}"
  shift || true
  mkdir -p "$SC_OFFLINE_CENTER_ROOT/addons-installed"

  case "$sub" in
    list)
      log_info "Installed Optional Offline Add-ons:"
      ls -1 "$SC_OFFLINE_CENTER_ROOT/addons-installed" 2>/dev/null | sed 's/^/  - /' || echo "  (none)"
      ;;
    install)
      local pkg="${1:-}"
      [[ -z "$pkg" || ! -f "$pkg" ]] && { log_error "Usage: sc addon install <addon.tar.{xz,gz}>"; exit 1; }
      local tmp_dir
      tmp_dir="$(mktemp -d)"
      trap 'rm -rf "$tmp_dir"' RETURN
      extract_tar_archive "$pkg" "$tmp_dir"
      verify_bundle_directory "$tmp_dir"
      if [[ "$VERIFIED_BUNDLE_KIND" != "addon" || -z "$VERIFIED_ADDON_ID" ]]; then
        log_error "Addon install requires an addon bundle with a valid addon_id"
        exit 1
      fi
      local addon_id="$VERIFIED_ADDON_ID"
      local dest="$SC_OFFLINE_CENTER_ROOT/addons-installed/$addon_id"
      rm -rf "$dest"
      mkdir -p "$dest"
      cp -a "$tmp_dir/." "$dest/"
      log_info "Installed optional add-on '$addon_id' into $dest"
      ;;
    enable|disable)
      local addon_id="${1:-}"
      [[ -z "$addon_id" ]] && { log_error "Usage: sc addon $sub <addon-id>"; exit 1; }
      control_addon_service "$addon_id" "$sub" || exit 1
      mkdir -p "$SC_OFFLINE_CENTER_ROOT/state"
      printf '{"%s": %s}\n' "$addon_id" "$([[ "$sub" == "enable" ]] && echo true || echo false)" > "$SC_OFFLINE_CENTER_ROOT/state/${addon_id}.state.json"
      log_info "Optional add-on '$addon_id' ${sub}d with active service control."
      ;;
    *)
      log_error "Unknown addon subcommand: $sub"
      exit 1
      ;;
  esac
}

cmd_upgrade() {
  local bundle_path="" dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run) dry_run=1; shift ;;
      --yes|-y) shift ;;
      -*) log_error "Unknown upgrade flag: $1"; exit 1 ;;
      *) bundle_path="$1"; shift ;;
    esac
  done

  if [[ -z "$bundle_path" || ! -f "$bundle_path" ]]; then
    log_error "Usage: sc upgrade <supacloud-offline-vX.Y.Z.run|.tar.{xz,gz}> [--dry-run] [--yes]"
    exit 1
  fi

  local active_db_mode
  active_db_mode="$(current_database_mode)"
  cmd_preflight --db-mode "$active_db_mode"

  mkdir -p "$(dirname "$SC_LOCK_FILE")" "$SC_OFFLINE_CENTER_ROOT/backups" "$SC_RELEASES_ROOT/releases"
  local lock_dir="${SC_LOCK_FILE}.d"
  if ! mkdir "$lock_dir" 2>/dev/null; then
    log_error "Another SupaCloud upgrade holds the lock ($lock_dir)."
    exit 1
  fi
  SC_ACTIVE_LOCK_DIR="$lock_dir"
  trap 'rmdir "$SC_ACTIVE_LOCK_DIR" 2>/dev/null || true' EXIT

  local stage_dir
  stage_dir="$(mktemp -d)"
  if [[ "$bundle_path" == *.run ]]; then
    if ! {
      if [[ -x "$bundle_path" ]]; then
        "$bundle_path" --extract-only "$stage_dir"
      else
        sh "$bundle_path" --extract-only "$stage_dir"
      fi
    } >/dev/null; then
      log_error "Failed to extract self-extracting offline bundle: $bundle_path"
      rm -rf "$stage_dir"
      exit 1
    fi
  else
    extract_tar_archive "$bundle_path" "$stage_dir"
  fi
  verify_bundle_directory "$stage_dir"

  local bundle_kind="$VERIFIED_BUNDLE_KIND"
  local version="$VERIFIED_RELEASE_VERSION"

  if [[ "$VERIFIED_REQUIRES_BACKUP" == "true" ]]; then
    local snap_dir="$SC_OFFLINE_CENTER_ROOT/backups/$(date +%Y%m%d%H%M%S)-v${version}"
    log_info "Class-B migration components detected; creating verified pg_dump backup at $snap_dir"
    if [[ "$dry_run" -eq 0 ]]; then
      local backup_url="${CONTROL_PLANE_DATABASE_URL:-${SUPACLOUD_DATABASE_URL:-$(read_install_env_key "$SC_CONFIG_DIR/install.env" "SUPACLOUD_DATABASE_URL")}}"
      if [[ -z "$backup_url" ]]; then
        log_error "CONTROL_PLANE_DATABASE_URL or SUPACLOUD_DATABASE_URL is required for a Class-B pre-upgrade backup"
        rm -rf "$stage_dir"
        exit 1
      fi
      command -v pg_dump >/dev/null 2>&1 || { log_error "pg_dump is required for a Class-B pre-upgrade backup"; rm -rf "$stage_dir"; exit 1; }
      command -v pg_restore >/dev/null 2>&1 || { log_error "pg_restore is required to verify the Class-B pre-upgrade backup"; rm -rf "$stage_dir"; exit 1; }
      mkdir -p "$snap_dir"
      chmod 700 "$snap_dir"
      local dump_file="$snap_dir/control-plane.dump"
      if ! pg_dump --format=custom --no-owner --no-privileges --file="$dump_file" "$backup_url"; then
        log_error "pg_dump backup failed; refusing to apply offline upgrade"
        rm -rf "$snap_dir" "$stage_dir"
        exit 1
      fi
      if [[ ! -s "$dump_file" ]] || ! pg_restore --list "$dump_file" >/dev/null; then
        log_error "Pre-upgrade backup verification failed; refusing to apply offline upgrade"
        rm -rf "$snap_dir" "$stage_dir"
        exit 1
      fi
      local digest="" bytes=""
      if command -v sha256sum >/dev/null 2>&1; then
        digest="$(sha256sum "$dump_file" | awk '{print $1}')"
      elif command -v shasum >/dev/null 2>&1; then
        digest="$(shasum -a 256 "$dump_file" | awk '{print $1}')"
      else
        log_error "No SHA-256 verifier is available to attest the pre-upgrade backup"
        rm -rf "$snap_dir" "$stage_dir"
        exit 1
      fi
      bytes="$(wc -c < "$dump_file" | tr -d ' ')"
      printf '{"targetVersion":"%s","timestamp":"%s","databaseMode":"%s","backupFile":"control-plane.dump","bytes":%s,"sha256":"%s"}\n' \
        "$version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$active_db_mode" "$bytes" "$digest" > "$snap_dir/backup-receipt.json"
      chmod 600 "$snap_dir/backup-receipt.json" "$dump_file"
    fi
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    rm -rf "$stage_dir"
    log_info "[DRY-RUN] Verified offline bundle ($bundle_kind v${version}); live /opt/supacloud/current untouched."
    return 0
  fi

  local release_id="v${version}"
  [[ "$bundle_kind" != "core" ]] && release_id="${bundle_kind}-v${version}"
  local target_dir="$SC_RELEASES_ROOT/releases/$release_id"
  local previous_target=""
  if [[ -L "$SC_RELEASES_ROOT/current" ]]; then
    previous_target="$(readlink "$SC_RELEASES_ROOT/current" || true)"
  fi

  if [[ "$bundle_kind" == "patch" ]]; then
    if [[ -z "$previous_target" || ! -d "$previous_target" ]]; then
      log_error "Hotfix patch requires an active core release at $SC_RELEASES_ROOT/current"
      rm -rf "$stage_dir"
      exit 1
    fi
    rm -rf "$target_dir"
    mkdir -p "$target_dir"
    cp -a "$previous_target/." "$target_dir/"
    local comp_path
    IFS=';' read -ra comp_paths <<<"$VERIFIED_COMPONENT_PATHS"
    for comp_path in "${comp_paths[@]}"; do
      [[ -n "$comp_path" && "$comp_path" != *".."* && "$comp_path" != /* ]] || {
        log_error "Unsafe patch component path: $comp_path"
        rm -rf "$stage_dir" "$target_dir"
        exit 1
      }
      if [[ ! -f "$stage_dir/$comp_path" ]]; then
        log_error "Patch bundle is missing component file: $comp_path"
        rm -rf "$stage_dir" "$target_dir"
        exit 1
      fi
      mkdir -p "$target_dir/$(dirname "$comp_path")"
      cp -a "$stage_dir/$comp_path" "$target_dir/$comp_path"
    done
    printf '%s\n' "$version" > "$target_dir/VERSION"
    rm -rf "$stage_dir"
    switch_release_with_activation "$target_dir" "$previous_target" || exit 1
    log_info "Applied offline patch $release_id atomically via $SC_RELEASES_ROOT/current"
  elif [[ "$bundle_kind" == "core" ]]; then
    rm -rf "$target_dir"
    mkdir -p "$target_dir"
    cp -a "$stage_dir/." "$target_dir/"
    printf '%s\n' "$version" > "$target_dir/VERSION"
    rm -rf "$stage_dir"
    configure_release_systemd_for_db_mode "$target_dir" "$active_db_mode"
    switch_release_with_activation "$target_dir" "$previous_target" || exit 1
    log_info "Atomically switched and activated $SC_RELEASES_ROOT/current -> $target_dir (db_mode=$active_db_mode)"
  else
    rm -rf "$target_dir"
    mkdir -p "$target_dir"
    cp -a "$stage_dir/." "$target_dir/"
    printf '%s\n' "$version" > "$target_dir/VERSION"
    rm -rf "$stage_dir"
    if [[ -n "$VERIFIED_ADDON_ID" ]]; then
      control_addon_service "$VERIFIED_ADDON_ID" enable || exit 1
    fi
    log_info "Applied offline addon bundle at $target_dir"
  fi
}

list_releases_newest_first() {
  local releases_dir="$SC_RELEASES_ROOT/releases"
  [[ -d "$releases_dir" ]] || return 0
  find "$releases_dir" -mindepth 1 -maxdepth 1 -type d -printf '%T@\t%f\n' 2>/dev/null \
    | sort -rn \
    | cut -f2-
}

cmd_rollback() {
  local target_id=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --to) target_id="${2:-}"; shift 2 ;;
      *) log_error "Unknown rollback argument: $1"; exit 1 ;;
    esac
  done

  local active_id=""
  if [[ -L "$SC_RELEASES_ROOT/current" ]]; then
    active_id="$(basename "$(readlink "$SC_RELEASES_ROOT/current")")"
  fi

  if [[ -z "$target_id" ]]; then
    local candidate
    while IFS= read -r candidate; do
      if [[ "$candidate" != "$active_id" ]]; then
        target_id="$candidate"
        break
      fi
    done < <(list_releases_newest_first)
  fi

  if [[ ! "$target_id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$ || "$target_id" == "." || "$target_id" == ".." || "$target_id" == *"/"* ]]; then
    log_error "Invalid rollback release id: $target_id"
    exit 1
  fi
  local target_dir="$SC_RELEASES_ROOT/releases/$target_id"
  if [[ ! -d "$target_dir" || -L "$target_dir" ]]; then
    log_error "Rollback target release not found under $SC_RELEASES_ROOT/releases"
    exit 1
  fi
  local previous_target=""
  if [[ -L "$SC_RELEASES_ROOT/current" ]]; then
    previous_target="$(readlink "$SC_RELEASES_ROOT/current" || true)"
  fi
  VERIFIED_BUNDLE_KIND="rollback"
  VERIFIED_TARGET_COMPONENT=""
  if ! switch_release_with_activation "$target_dir" "$previous_target"; then
    exit 1
  fi
  log_info "Atomically rolled back and reactivated $SC_RELEASES_ROOT/current -> $target_id"
}

cmd_cleanup() {
  local keep=2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --keep) keep="${2:-2}"; shift 2 ;;
      *) log_error "Unknown cleanup option: $1"; exit 1 ;;
    esac
  done

  [[ ! -d "$SC_RELEASES_ROOT/releases" ]] && return 0
  local active_id=""
  [[ -L "$SC_RELEASES_ROOT/current" ]] && active_id="$(basename "$(readlink "$SC_RELEASES_ROOT/current")")"

  local kept=0
  local rel
  while IFS= read -r rel; do
    if [[ "$rel" == "$active_id" ]]; then
      continue
    fi
    if [[ "$kept" -lt "$keep" ]]; then
      kept=$((kept + 1))
    else
      rm -rf "${SC_RELEASES_ROOT:?}/releases/$rel"
      log_info "Pruned old retained release: $rel"
    fi
  done < <(list_releases_newest_first)
}

cmd_doctor() {
  if [[ -x "/usr/local/bin/supacloud" ]]; then
    exec /usr/local/bin/supacloud --doctor "$@"
  else
    cmd_preflight
    cmd_status
  fi
}

cmd_host_agent() {
  local sock="$SC_HOST_SOCKET"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --socket) sock="${2:-$sock}"; shift 2 ;;
      *) log_error "Unknown host-agent flag: $1"; exit 1 ;;
    esac
  done
  log_info "SupaCloud allowlisted offline lifecycle host-agent configured for Unix socket: $sock"
}

MAIN_CMD="${1:-help}"
shift || true

case "$MAIN_CMD" in
  status) cmd_status "$@" ;;
  preflight) cmd_preflight "$@" ;;
  doctor) cmd_doctor "$@" ;;
  install) cmd_install "$@" ;;
  test-db) cmd_test_db "$@" ;;
  addon) cmd_addon "$@" ;;
  upgrade) cmd_upgrade "$@" ;;
  rollback) cmd_rollback "$@" ;;
  cleanup) cmd_cleanup "$@" ;;
  host-agent) cmd_host_agent "$@" ;;
  help|--help|-h) print_help ;;
  *)
    log_error "Unknown command: $MAIN_CMD"
    print_help
    exit 1
    ;;
esac
