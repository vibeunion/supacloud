#!/bin/bash
# ============================================================
# Pigsty Upgrade Script for SupaCloud
# ============================================================

set -e

SUPACLOUD_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/install_config.sh
source "${SUPACLOUD_ROOT}/scripts/lib/install_config.sh"

echo "=========================================================="
PIGSTY_VERSION="${PIGSTY_VERSION:-v4.7.0}"
PIGSTY_CONFIG_TEMPLATE="${PIGSTY_CONFIG_TEMPLATE:-supabase}"
SUPACLOUD_INSTALL_LEGACY_SUPABASE_STACK="${SUPACLOUD_INSTALL_LEGACY_SUPABASE_STACK:-false}"
EXPLICIT_PG_VERSION="${PG_VERSION:-}"
PGDATA_DIR="${SUPACLOUD_PGDATA_DIR:-/pg/data}"
ANALYTICS_WAS_RUNNING=false
ANALYTICS_PREPARE_STARTED=false
ANALYTICS_PREPARE_COMPLETED=false
UPGRADE_COMPLETED=false
ANALYTICS_COMPOSE_DIR="${PIGSTY_SUPABASE_DIR:-${HOME}/pigsty/app/supabase}"
ANALYTICS_COMPOSE_CMD=()

detect_existing_live_pg_major() {
    local pg_version_file="${PGDATA_DIR}/PG_VERSION"
    if [[ -e "$pg_version_file" ]]; then
        local file_major=""
        if [[ -r "$pg_version_file" ]]; then
            file_major="$(tr -d '[:space:]' < "$pg_version_file" 2>/dev/null || true)"
        elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
            file_major="$(sudo -n head -n 1 "$pg_version_file" 2>/dev/null | tr -d '[:space:]' || true)"
        fi
        if [[ -n "$file_major" ]]; then
            if [[ "$file_major" =~ ^1[5-9]$ ]]; then
                printf '%s' "$file_major"
            else
                printf 'unsupported:%s' "$file_major"
            fi
            return 0
        fi
        printf 'unknown'
        return 0
    fi

    local psql_bin="${PSQL_BIN:-psql}"
    if command -v "$psql_bin" >/dev/null 2>&1; then
        local server_version_num=""
        if command -v sudo >/dev/null 2>&1 && sudo -n -u postgres true >/dev/null 2>&1; then
            server_version_num="$(sudo -n -u postgres "$psql_bin" -Atqc 'SHOW server_version_num' 2>/dev/null || true)"
        else
            server_version_num="$("$psql_bin" -U postgres -Atqc 'SHOW server_version_num' 2>/dev/null || true)"
        fi
        if [[ "$server_version_num" =~ ^[0-9]{5,6}$ ]]; then
            local server_major=$((10#$server_version_num / 10000))
            if (( server_major >= 15 && server_major <= 19 )); then
                printf '%s' "$server_major"
            else
                printf 'unsupported:%s' "$server_major"
            fi
            return 0
        fi
    fi

    if [[ -d "$PGDATA_DIR" ]] && [[ -n "$(ls -A "$PGDATA_DIR" 2>/dev/null || true)" ]]; then
        printf 'unknown'
    fi
    return 0
}

detect_inventory_pg_major() {
    local inventory_file="$1"
    [[ -f "$inventory_file" ]] || return 0
    local configured_major
    configured_major="$(sed -nE 's/^[[:space:]]*pg_version:[[:space:]]*(1[5-9])([[:space:]#].*)?$/\1/p' "$inventory_file" | head -n 1)"
    if [[ "$configured_major" =~ ^1[5-9]$ ]]; then
        printf '%s' "$configured_major"
        return 0
    fi
    local ext_major
    ext_major="$(sed -nE 's/.*pg(1[5-9])-main.*/\1/p' "$inventory_file" | head -n 1)"
    if [[ "$ext_major" =~ ^1[5-9]$ ]]; then
        printf '%s' "$ext_major"
        return 0
    fi
    return 0
}

resolve_upgrade_pg_version() {
    local backup_inventory="$1"
    local live_major=""
    local inventory_major=""
    live_major="$(detect_existing_live_pg_major)"
    inventory_major="$(detect_inventory_pg_major "$backup_inventory")"

    if [[ "$live_major" == unsupported:* ]]; then
        echo "Error: Existing PostgreSQL cluster major '${live_major#unsupported:}' is unsupported by Pigsty v4.7.0 (supported majors: 15-19). Refusing to default or overwrite an existing cluster." >&2
        return 1
    fi
    if [[ "$live_major" == "unknown" ]]; then
        echo "Error: Existing PGDATA at ${PGDATA_DIR} exists but its PostgreSQL major cannot be determined safely. Refusing to default to PostgreSQL 19." >&2
        return 1
    fi

    if [[ -n "$EXPLICIT_PG_VERSION" ]]; then
        if [[ ! "$EXPLICIT_PG_VERSION" =~ ^1[5-9]$ ]]; then
            echo "Error: Unsupported PG_VERSION='${EXPLICIT_PG_VERSION}'. Pigsty v4.7.0 supports PostgreSQL 15-19 (15-18 on EL8)." >&2
            return 1
        fi
        if [[ -n "$live_major" && "$EXPLICIT_PG_VERSION" != "$live_major" ]]; then
            echo "Error: Active PostgreSQL cluster is major ${live_major}, but PG_VERSION=${EXPLICIT_PG_VERSION} was requested." >&2
            echo "Pigsty ./configure -v does not perform an in-place PGDATA major migration." >&2
            echo "Upgrade Pigsty in place with PG_VERSION=${live_major} first, then follow docs/postgres-major-upgrade.md." >&2
            return 1
        fi
        printf '%s' "$EXPLICIT_PG_VERSION"
        return 0
    fi

    if [[ -n "$live_major" ]]; then
        printf '%s' "$live_major"
    elif [[ -n "$inventory_major" ]]; then
        printf '%s' "$inventory_major"
    else
        printf '19'
    fi
}

detect_legacy_analytics() {
    [[ -f "${ANALYTICS_COMPOSE_DIR}/docker-compose.yml" ]] || return 0
    if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
        ANALYTICS_COMPOSE_CMD=(docker compose)
    elif command -v docker-compose >/dev/null 2>&1; then
        ANALYTICS_COMPOSE_CMD=(docker-compose)
    elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
        ANALYTICS_COMPOSE_CMD=(podman compose)
    else
        return 0
    fi
    local container_id=""
    container_id="$(cd "$ANALYTICS_COMPOSE_DIR" && "${ANALYTICS_COMPOSE_CMD[@]}" ps -q analytics 2>/dev/null || true)"
    [[ -z "$container_id" ]] || ANALYTICS_WAS_RUNNING=true
}

restore_legacy_analytics_on_failure() {
    local exit_status=$?
    if [[ "$exit_status" -ne 0 && "$ANALYTICS_PREPARE_STARTED" == "true" && "$ANALYTICS_PREPARE_COMPLETED" != "true" ]]; then
        # The compatibility script owns failure recovery while prepare is running.
        return "$exit_status"
    fi
    if [[ "$exit_status" -ne 0 && "$UPGRADE_COMPLETED" != "true" && "$ANALYTICS_PREPARE_COMPLETED" == "true" && "$ANALYTICS_WAS_RUNNING" == "true" && ${#ANALYTICS_COMPOSE_CMD[@]} -gt 0 ]]; then
        echo "=> Upgrade failed; recreating Analytics with the current environment..." >&2
        (cd "$ANALYTICS_COMPOSE_DIR" && "${ANALYTICS_COMPOSE_CMD[@]}" up -d --force-recreate analytics) || true
    fi
    return "$exit_status"
}

detect_legacy_analytics
trap restore_legacy_analytics_on_failure EXIT

echo "          SupaCloud - Pigsty Upgrade Tool                "
echo "=========================================================="
echo ""
echo "Warning: Before upgrading infrastructure, it is strongly recommended to backup important database data!"
echo "The upgrade process will pull Pigsty ${PIGSTY_VERSION} and reapply cluster configuration."
echo ""
read -r -p "Have you confirmed backup and are ready to upgrade? [y/N] " confirm
if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
    echo "Upgrade cancelled."
    exit 0
fi

# Validate target PostgreSQL major before mutating legacy Analytics or replacing ~/pigsty.
PREFLIGHT_PG_VERSION="$(resolve_upgrade_pg_version "$HOME/pigsty/pigsty.yml")"

if [[ -f "${SUPACLOUD_ROOT}/scripts/upgrade_pigsty_4_4_compat.sh" ]]; then
    echo "=> Preparing the historical Analytics migration before Pigsty services can initialize the destination schema..."
    ANALYTICS_PREPARE_STARTED=true
    bash "${SUPACLOUD_ROOT}/scripts/upgrade_pigsty_4_4_compat.sh" --prepare-analytics
    ANALYTICS_PREPARE_COMPLETED=true
fi

echo "=> Starting to download latest Pigsty source code..."
curl -fsSL https://repo.pigsty.io/get | bash -s "${PIGSTY_VERSION}"

if [ -d "$HOME/pigsty" ]; then
    echo "=> Switching to Pigsty directory..."
    cd "$HOME/pigsty"
    
    # Backup existing SupaCloud customizations before configure overwrites them
    PIGSTY_YML="$HOME/pigsty/pigsty.yml"
    SUPA_BACKUP="$HOME/pigsty/pigsty.yml.supabackup.$(date +%Y%m%d%H%M%S)"
    if [[ -f "$PIGSTY_YML" ]]; then
        echo "=> Backing up current pigsty.yml to $SUPA_BACKUP"
        cp "$PIGSTY_YML" "$SUPA_BACKUP"
    fi

    RESOLVED_PG_VERSION="$(resolve_upgrade_pg_version "$SUPA_BACKUP")"
    [[ -n "$RESOLVED_PG_VERSION" ]] || RESOLVED_PG_VERSION="$PREFLIGHT_PG_VERSION"
    echo "=> Configuring Pigsty (${PIGSTY_CONFIG_TEMPLATE} template, PostgreSQL ${RESOLVED_PG_VERSION})..."
    if ! ./configure -c "${PIGSTY_CONFIG_TEMPLATE}" -v "${RESOLVED_PG_VERSION}"; then
        if [[ "$SUPACLOUD_INSTALL_LEGACY_SUPABASE_STACK" == "true" ]]; then
            echo "=> Primary template failed, trying legacy app/supa template..."
            ./configure -c app/supa -v "${RESOLVED_PG_VERSION}" || ./configure -v "${RESOLVED_PG_VERSION}"
        else
            echo "=> Primary template failed, falling back to Pigsty default template..."
            ./configure -v "${RESOLVED_PG_VERSION}"
        fi
    fi
    # Restore SupaCloud-specific patches that configure wiped out
    if [[ -f "$SUPA_BACKUP" ]]; then
        supacloud_preserve_pigsty_native_access "$PIGSTY_YML" "$SUPA_BACKUP"
        echo "=> Re-applying SupaCloud customizations from backup..."
        # Re-apply nginx_enabled: false
        if ! grep -q 'nginx_enabled: false' "$PIGSTY_YML"; then
            sed -i '/^  vars:/a\    nginx_enabled: false\n    nginx_exporter_enabled: false' "$PIGSTY_YML" || true
        fi
        # Re-apply pgbouncer tuning
        if ! grep -q 'pgbouncer_max_client_conn' "$PIGSTY_YML"; then
            sed -i '/^  vars:/a\    pgbouncer_max_client_conn: 10000\n    pgbouncer_default_pool_size: 20' "$PIGSTY_YML" || true
        fi
        if [[ "$SUPACLOUD_INSTALL_LEGACY_SUPABASE_STACK" != "true" ]]; then
            echo "=> Keeping Pigsty nginx/certbot disabled; SupaCloud owns HTTP(S) through Pingap"
        fi
        # Re-apply storage type
        STORAGE_TYPE=$(grep 'S3_STORAGE_TYPE' /etc/supabase/management-api.env 2>/dev/null | cut -d= -f2 || echo "juicefs")
        if [[ "$STORAGE_TYPE" == "juicefs" ]]; then
            sed -i "s|STORAGE_BACKEND: .*|STORAGE_BACKEND: local|g" "$PIGSTY_YML" 2>/dev/null || true
        fi
        echo "=> SupaCloud customizations restored"
    else
        supacloud_preserve_pigsty_native_access "$PIGSTY_YML"
    fi
    
    echo "=> Applying Pigsty upgrade on this machine..."
    echo "   This may take a few minutes, please wait patiently."
    
    # Redeploy playbook (Pigsty v4.x uses deploy.yml; legacy <4.0 used install.yml)
    if [[ -f "deploy.yml" ]]; then
        ansible-playbook -i pigsty.yml deploy.yml
    elif [[ -f "install.yml" ]]; then
        ansible-playbook -i pigsty.yml install.yml
    else
        echo "Error: Cannot find Pigsty deployment playbook (deploy.yml or install.yml)." >&2
        exit 1
    fi

    if [[ -f "${SUPACLOUD_ROOT}/scripts/upgrade_pigsty_4_4_compat.sh" ]]; then
        echo "=> Applying SupaCloud/Pigsty compatibility migrations..."
        bash "${SUPACLOUD_ROOT}/scripts/upgrade_pigsty_4_4_compat.sh" --apply
    fi
    
    echo "=========================================================="
    echo "   Upgrade complete! Please verify your database and monitoring service status."
    echo "=========================================================="
    UPGRADE_COMPLETED=true
else
    echo "Error: Cannot find downloaded Pigsty directory ($HOME/pigsty)."
    exit 1
fi
