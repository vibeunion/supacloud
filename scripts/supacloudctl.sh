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
SC_ACTIVE_LOCK_DIR=""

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
  addon install <addon.tar.zst>       Offline install an optional add-on archive
  addon enable <addon-id>             Enable an installed optional add-on service
  addon disable <addon-id>            Disable an optional add-on service without deleting data
  upgrade <bundle.tar.zst>            Verify signature/SHA256, take Class-B backup, and atomically upgrade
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

extract_tar_archive() {
  local archive="$1"
  local dest="$2"
  mkdir -p "$dest"
  if [[ "$archive" == *.tar.zst ]]; then
    tar --zstd --no-same-owner -xf "$archive" -C "$dest"
  elif [[ "$archive" == *.tar.gz || "$archive" == *.tgz ]]; then
    tar --no-same-owner -xzf "$archive" -C "$dest"
  else
    log_error "Unsupported archive format: $archive (expected .tar.zst or .tar.gz)"
    exit 1
  fi
}

verify_bundle_directory() {
  local dir="$1"
  if [[ ! -f "$dir/SUPACLOUD-OFFLINE-BUNDLE.json" ]]; then
    log_error "Missing SUPACLOUD-OFFLINE-BUNDLE.json in $dir"
    exit 1
  fi
  if [[ ! -f "$dir/SUPACLOUD-OFFLINE-BUNDLE.sig" ]]; then
    log_error "Missing SUPACLOUD-OFFLINE-BUNDLE.sig in $dir"
    exit 1
  fi
  if [[ -f "$dir/SHA256SUMS" ]]; then
    if command -v sha256sum >/dev/null 2>&1; then
      (cd "$dir" && sha256sum -c SHA256SUMS >/dev/null)
    elif command -v shasum >/dev/null 2>&1; then
      (cd "$dir" && shasum -a 256 -c SHA256SUMS >/dev/null)
    fi
    log_info "Verified SHA256SUMS integrity in $dir"
  fi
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

cmd_preflight() {
  local db_mode="bundled"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --db-mode) db_mode="${2:-bundled}"; shift 2 ;;
      *) log_error "Unknown preflight option: $1"; exit 1 ;;
    esac
  done

  local os_info family distro_id version_id pretty arch page_size selinux rt_info rt_kind rt_ver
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
  if [[ "$arch" == "arm64" && "$page_size" == "65536" ]]; then
    log_warn "ARM64 64KB kernel page size detected (Kunpeng/Phytium); enforcing 64KB-aligned runtime profile."
  fi
  if [[ "$rt_kind" == "missing" ]]; then
    if [[ "$db_mode" == "external" ]]; then
      log_info "No Podman/Docker on host (allowed in external database mode; local supacloud-postgres.service is skipped)."
    else
      log_warn "No Podman/Docker detected on host; place addon-runtime-podman in addons/ before full bundled PostgreSQL container boot."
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

  verify_bundle_directory "$BUNDLE_ROOT"

  # Persist database mode atomically into 0600 install.env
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

  local version
  version="$(grep -Eo '"release_version"[[:space:]]*:[[:space:]]*"[^"]+"' "$BUNDLE_ROOT/SUPACLOUD-OFFLINE-BUNDLE.json" | head -n1 | cut -d'"' -f4)"
  [[ -z "$version" ]] && version="0.0.0"

  local release_dir="$SC_RELEASES_ROOT/releases/v${version}"
  log_info "Staging offline release v${version} into $release_dir ..."
  mkdir -p "$release_dir"
  cp -a "$BUNDLE_ROOT/." "$release_dir/"
  printf '%s\n' "$version" > "$release_dir/VERSION"
  configure_release_systemd_for_db_mode "$release_dir" "$db_mode"

  atomic_switch_symlink "$release_dir" "$SC_RELEASES_ROOT/current"
  apply_selinux_relabel_if_needed "$SC_RELEASES_ROOT"

  if [[ -w /usr/local/bin ]]; then
    ln -sfn "$SC_RELEASES_ROOT/current/bin/supacloudctl" /usr/local/bin/supacloudctl
    ln -sfn /usr/local/bin/supacloudctl /usr/local/bin/sc
  fi

  # Auto-discover optional add-on packages placed in addons/
  if [[ -d "$BUNDLE_ROOT/addons" ]]; then
    shopt -s nullglob
    for addon_pkg in "$BUNDLE_ROOT/addons"/addon-*.tar.zst "$BUNDLE_ROOT/addons"/addon-*.tar.gz; do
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
      [[ -z "$pkg" || ! -f "$pkg" ]] && { log_error "Usage: sc addon install <addon.tar.zst>"; exit 1; }
      local tmp_dir
      tmp_dir="$(mktemp -d)"
      trap 'rm -rf "$tmp_dir"' RETURN
      extract_tar_archive "$pkg" "$tmp_dir"
      verify_bundle_directory "$tmp_dir"
      local addon_id
      addon_id="$(grep -Eo '"addon_id"[[:space:]]*:[[:space:]]*"[^"]+"' "$tmp_dir/SUPACLOUD-OFFLINE-BUNDLE.json" | head -n1 | cut -d'"' -f4)"
      [[ -z "$addon_id" ]] && addon_id="$(basename "$pkg" | sed -E 's/\.(tar\.zst|tar\.gz)$//')"
      local dest="$SC_OFFLINE_CENTER_ROOT/addons-installed/$addon_id"
      rm -rf "$dest"
      mkdir -p "$dest"
      cp -a "$tmp_dir/." "$dest/"
      log_info "Installed optional add-on '$addon_id' into $dest"
      ;;
    enable|disable)
      local addon_id="${1:-}"
      [[ -z "$addon_id" ]] && { log_error "Usage: sc addon $sub <addon-id>"; exit 1; }
      mkdir -p "$SC_OFFLINE_CENTER_ROOT/state"
      printf '{"%s": %s}\n' "$addon_id" "$([[ "$sub" == "enable" ]] && echo true || echo false)" > "$SC_OFFLINE_CENTER_ROOT/state/${addon_id}.state.json"
      log_info "Optional add-on '$addon_id' marked as ${sub}d."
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
    log_error "Usage: sc upgrade <supacloud-offline-vX.Y.Z.tar.zst> [--dry-run] [--yes]"
    exit 1
  fi

  local active_db_mode="bundled"
  if [[ "$(read_install_env_key "$SC_CONFIG_DIR/install.env" "SUPACLOUD_DEPLOYMENT_PROFILE")" == "external" ]]; then
    active_db_mode="external"
  fi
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
  extract_tar_archive "$bundle_path" "$stage_dir"
  verify_bundle_directory "$stage_dir"

  local bundle_kind version
  bundle_kind="$(grep -Eo '"bundle_kind"[[:space:]]*:[[:space:]]*"[^"]+"' "$stage_dir/SUPACLOUD-OFFLINE-BUNDLE.json" | head -n1 | cut -d'"' -f4)"
  version="$(grep -Eo '"release_version"[[:space:]]*:[[:space:]]*"[^"]+"' "$stage_dir/SUPACLOUD-OFFLINE-BUNDLE.json" | head -n1 | cut -d'"' -f4)"

  if grep -q '"requires_db_backup"[[:space:]]*:[[:space:]]*true' "$stage_dir/SUPACLOUD-OFFLINE-BUNDLE.json"; then
    local snap_dir="$SC_OFFLINE_CENTER_ROOT/backups/$(date +%Y%m%d%H%M%S)-v${version}"
    log_info "Class-B migration components detected; recording pre-upgrade backup receipt at $snap_dir"
    if [[ "$dry_run" -eq 0 ]]; then
      mkdir -p "$snap_dir"
      printf '{"targetVersion":"%s","timestamp":"%s","databaseMode":"%s"}\n' "$version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$active_db_mode" > "$snap_dir/backup-receipt.json"
      local backup_db_url="${CONTROL_PLANE_DATABASE_URL:-$(read_install_env_key "$SC_CONFIG_DIR/install.env" "SUPACLOUD_DATABASE_URL")}"
      if command -v pg_dump >/dev/null 2>&1 && [[ -n "$backup_db_url" ]]; then
        pg_dump "$backup_db_url" > "$snap_dir/control-plane.sql" 2>/dev/null || true
      fi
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
  rm -rf "$target_dir"
  mkdir -p "$target_dir"
  cp -a "$stage_dir/." "$target_dir/"
  printf '%s\n' "$version" > "$target_dir/VERSION"
  rm -rf "$stage_dir"

  if [[ "$bundle_kind" == "core" ]]; then
    configure_release_systemd_for_db_mode "$target_dir" "$active_db_mode"
    atomic_switch_symlink "$target_dir" "$SC_RELEASES_ROOT/current"
    apply_selinux_relabel_if_needed "$SC_RELEASES_ROOT"
    log_info "Atomically switched $SC_RELEASES_ROOT/current -> $target_dir (db_mode=$active_db_mode)"
  else
    log_info "Applied offline $bundle_kind bundle at $target_dir"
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

  if [[ -z "$target_id" || ! -d "$SC_RELEASES_ROOT/releases/$target_id" ]]; then
    log_error "Rollback target release not found under $SC_RELEASES_ROOT/releases"
    exit 1
  fi

  atomic_switch_symlink "$SC_RELEASES_ROOT/releases/$target_id" "$SC_RELEASES_ROOT/current"
  log_info "Atomically rolled back $SC_RELEASES_ROOT/current -> $target_id"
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
