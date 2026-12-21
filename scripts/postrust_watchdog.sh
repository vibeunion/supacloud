#!/bin/bash
# SupaCloud - Postrust tenant watchdog
# Detects tenant-local Postrust HTTP 503s and schema-cache failures such as PGRST002.

set -euo pipefail

if [[ "${SUPACLOUD_PREFER_RUST_OPS:-false}" == "true" && "${SUPACLOUD_FORCE_LEGACY:-false}" != "true" ]]; then
  for _sc_bin in "${SUPACLOUD_PLATFORMD_BIN:-}" "/usr/local/bin/supacloud-platformd" "/opt/supacloud/current/core/bin/supacloud-platformd"; do
    if [[ -n "$_sc_bin" && -x "$_sc_bin" ]]; then
      exec "$_sc_bin" postrust-watchdog "$@"
    fi
  done
fi
export LC_ALL=C

STATE_ROOT="${SUPACLOUD_WATCHDOG_STATE_DIR:-/var/lib/supacloud/postrust-watchdog}"
TENANT_DIR="${SUPACLOUD_TENANT_CONFIG_DIR:-/etc/supabase/tenants}"
JOURNAL_WINDOW="${SUPACLOUD_WATCHDOG_JOURNAL_WINDOW:-5 minutes ago}"
HOSTNAME_VALUE="$(hostname)"

mkdir -p "$STATE_ROOT"

if [[ -f /etc/supabase/management-api.env ]]; then
    # shellcheck disable=SC1091
    source /etc/supabase/management-api.env
fi

ALERT_WEBHOOK_URL="${SUPACLOUD_ALERT_WEBHOOK_URL:-}"
ALERT_WEBHOOK_TIMEOUT="${SUPACLOUD_WATCHDOG_WEBHOOK_TIMEOUT:-5}"
if [[ ! "$ALERT_WEBHOOK_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
    ALERT_WEBHOOK_TIMEOUT=5
fi

json_escape() {
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\n'/\\n}"
    value="${value//$'\r'/\\r}"
    value="${value//$'\t'/\\t}"
    printf '"%s"' "$value"
}

send_alert() {
    local severity="$1"
    local tenant="$2"
    local message="$3"
    local payload
    payload=$(cat <<EOF
{"severity":"${severity}","tenant":"${tenant}","host":"${HOSTNAME_VALUE}","message":$(json_escape "$message")}
EOF
)

    logger -t supacloud-postrust-watchdog "[$severity] ${tenant}: ${message}"

    if [[ -n "$ALERT_WEBHOOK_URL" ]]; then
        # Bound delivery so a stalled endpoint cannot hold the watchdog open and
        # delay the remaining tenants. Disable curlrc first so ambient retry
        # settings cannot restart the per-transfer timeout or add extra URLs.
        curl -q -fsS \
            --connect-timeout "$ALERT_WEBHOOK_TIMEOUT" \
            --max-time "$ALERT_WEBHOOK_TIMEOUT" \
            -X POST \
            -H 'Content-Type: application/json' \
            -d "$payload" \
            "$ALERT_WEBHOOK_URL" >/dev/null || logger -t supacloud-postrust-watchdog "[warn] webhook delivery failed for ${tenant}"
    fi
}

set_state() {
    local tenant="$1"
    local state="$2"
    printf '%s' "$state" > "${STATE_ROOT}/${tenant}.state"
}

get_state() {
    local tenant="$1"
    local state_file="${STATE_ROOT}/${tenant}.state"
    if [[ -f "$state_file" ]]; then
        cat "$state_file"
    fi
}

path_identity_nofollow() {
    # GNU and BSD `stat` do not follow a final symlink by default (verified on
    # both), so this reports the entry's own dev:inode as required.
    local target="$1"
    stat -c '%d:%i' -- "$target" 2>/dev/null \
        || stat -f '%d:%i' -- "$target" 2>/dev/null
}

path_field() {
    local target="$1" gnu_format="$2" bsd_format="$3"
    stat -c "$gnu_format" -- "$target" 2>/dev/null \
        || stat -f "$bsd_format" -- "$target" 2>/dev/null
}

descriptor_field() {
    # Read a field from the open descriptor rather than the path, so a path swap
    # cannot change the metadata we validate.
    local fd="$1" gnu_format="$2" bsd_format="$3" fdpath=""
    if [[ -e "/proc/self/fd/$fd" ]]; then
        fdpath="/proc/self/fd/$fd"
    elif [[ -e "/dev/fd/$fd" ]]; then
        fdpath="/dev/fd/$fd"
    else
        return 1
    fi
    stat -L -c "$gnu_format" -- "$fdpath" 2>/dev/null \
        || stat -L -f "$bsd_format" -- "$fdpath" 2>/dev/null
}

read_trusted_config_port() {
    # Resolve the port once from the opened descriptor. Validate one metadata
    # snapshot, reject partial/binary reads, then ensure that snapshot is stable.
    local conf="$1" ref="$2"
    local fd_id path_id mode owner links bytes tenant_uid content before after port=""
    local metadata_gnu='%a %u %h %s %y %z'
    local metadata_bsd='%Lp %u %l %z %m %c'

    [[ -n "$conf" && -f "$conf" && ! -L "$conf" && -r "$conf" ]] || return 0
    exec 9< "$conf" 2>/dev/null || return 0
    fd_id="$(descriptor_field 9 '%d:%i' '%d:%i')" || { exec 9<&-; return 0; }
    path_id="$(path_identity_nofollow "$conf")" || { exec 9<&-; return 0; }
    if [[ -e /proc/self/fd/9 ]]; then
        [[ -f /proc/self/fd/9 && -n "$fd_id" && "$fd_id" == "$path_id" ]] || { exec 9<&-; return 0; }
        before="$(descriptor_field 9 "$metadata_gnu" "$metadata_bsd")" || { exec 9<&-; return 0; }
    else
        # macOS /dev/fd exposes devfs metadata. Keep the descriptor for content,
        # compare inode identity, and recheck path metadata after the read.
        [[ -n "$fd_id" && "${fd_id#*:}" == "${path_id#*:}" ]] || { exec 9<&-; return 0; }
        before="$(path_field "$conf" "$metadata_gnu" "$metadata_bsd")" || { exec 9<&-; return 0; }
    fi
    read -r mode owner links bytes _ <<< "$before"
    if [[ ! "$mode" =~ ^[0-7]{1,4}$ || ! "$owner" =~ ^[0-9]+$ || "$links" != 1 ]]; then
        exec 9<&-
        printf '!untrusted'
        return 0
    fi
    if (( (8#$mode & 8#022) != 0 )); then
        exec 9<&-
        printf '!untrusted'
        return 0
    fi
    tenant_uid="$(id -u "supacloud-$ref" 2>/dev/null || true)"
    if [[ "$owner" != 0 && "$owner" != "$EUID" && ( -z "$tenant_uid" || "$owner" != "$tenant_uid" ) ]]; then
        exec 9<&-
        printf '!untrusted'
        return 0
    fi
    # Do not silently validate a prefix of an oversized configuration.
    if [[ ! "$bytes" =~ ^[0-9]{1,5}$ ]] || (( 10#$bytes > 65536 )); then
        exec 9<&-
        return 0
    fi
    # Bash command substitution discards NUL bytes. Preserve their presence as
    # a rejected binary control byte instead; pipefail also preserves read errors.
    if ! content="$(head -c 65537 <&9 | LC_ALL=C tr '\000' '\001')"; then
        exec 9<&-
        return 0
    fi
    if [[ -e /proc/self/fd/9 ]]; then
        after="$(descriptor_field 9 "$metadata_gnu" "$metadata_bsd")" || { exec 9<&-; return 0; }
    else
        [[ "$(path_identity_nofollow "$conf")" == "$path_id" ]] || { exec 9<&-; return 0; }
        after="$(path_field "$conf" "$metadata_gnu" "$metadata_bsd")" || { exec 9<&-; return 0; }
    fi
    exec 9<&-
    [[ "$before" == "$after" && "$content" != *$'\001'* ]] || return 0
    port="$(printf '%s\n' "$content" | sed -n '/^server-port = [0-9][0-9]*$/ { s/^server-port = //; p; q; }')"
    printf '%s' "$port"
}

check_tenant() {
    local tenant="$1"
    local conf="$2"
    local port="$3"

    if [[ -z "$conf" ]]; then
        echo "missing-config|Tenant ${tenant} has no resolvable Postrust configuration"
        return 0
    fi
    if [[ "$port" == '!untrusted' ]]; then
        echo "untrusted-config|Tenant config ${conf} failed the trusted-file checks"
        return 0
    fi
    if [[ -z "$port" ]]; then
        echo "missing-port|Tenant config ${conf} is missing server-port"
        return 0
    fi

    local http_code curl_status=0
    # A final 2xx-4xx response proves reachability, not authorization. Do not
    # ignore transfer failures: curl may emit a status before timing out.
    # Keep this tenant-local probe independent of proxy and curlrc settings.
    http_code=$(curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/") || curl_status=$?
    if [[ "$curl_status" -ne 0 || ! "$http_code" =~ ^[2-4][0-9]{2}$ ]]; then
        echo "http-${http_code}|Local Postrust probe on 127.0.0.1:${port} returned HTTP ${http_code:-no-response} (curl exit ${curl_status})"
        return 0
    fi

    local journal_match
    # A completed cache load clears earlier errors, but not later ones.
    journal_match=$(journalctl -u "supacloud-postrust@${tenant}" --since "$JOURNAL_WINDOW" --no-pager -o cat 2>/dev/null \
        | awk '
            /^([0-9]+\/[[:alpha:]]+\/[0-9]+:[0-9:]+ [+-][0-9]+: )?Schema cache loaded in [0-9]+([.][0-9]+)? milliseconds$/ {
                last_error = ""
                next
            }
            /PGRST002|Failed to load the schema cache|schema "pgmq_public" does not exist/ {
                last_error = $0
            }
            END { if (last_error != "") print last_error }
        ' || true)
    if [[ -n "$journal_match" ]]; then
        echo "journal-error|${journal_match}"
        return 0
    fi

    echo "ok|healthy"
}

resolve_tenant_configs() {
    # Follow launcher selection: an existing generation pointer is authoritative,
    # even when malformed. Never silently fall back to a stale legacy config.
    local pointer ref target legacy pointer_bytes generation
    shopt -s nullglob
    local pointers=("$TENANT_DIR"/*_postrust.current)
    local legacies=("$TENANT_DIR"/*.conf)
    shopt -u nullglob

    for pointer in ${pointers[@]+"${pointers[@]}"}; do
        ref="${pointer##*/}"
        ref="${ref%_postrust.current}"
        [[ "$ref" =~ ^[a-z0-9-]{1,64}$ ]] || continue
        target=""
        generation="$TENANT_DIR/${ref}_postrust.d"
        # Bound reads and reject special files before opening them (a FIFO can
        # otherwise hang every tenant's watchdog). Match the launcher's single
        # newline-terminated target and reject symlinks in the selected paths.
        if [[ -f "$pointer" && ! -L "$pointer" && -r "$pointer" ]] \
            && pointer_bytes=$(wc -c < "$pointer") \
            && [[ "$pointer_bytes" -le 160 ]] \
            && IFS= read -r target < "$pointer" \
            && [[ "$target" =~ ^${ref}_postrust\.d/[a-f0-9]{64}\.conf$ ]] \
            && [[ "$pointer_bytes" -eq $((${#target} + 1)) ]] \
            && [[ -d "$generation" && ! -L "$generation" ]] \
            && [[ -f "$TENANT_DIR/$target" && ! -L "$TENANT_DIR/$target" && -r "$TENANT_DIR/$target" ]]; then
            printf '%s\t%s\t%s\n' "$ref" "$TENANT_DIR/$target" "$(read_trusted_config_port "$TENANT_DIR/$target" "$ref")"
        else
            printf '%s\t%s\t%s\n' "$ref" "" ""
        fi
    done

    for legacy in ${legacies[@]+"${legacies[@]}"}; do
        ref="${legacy##*/}"
        ref="${ref%.conf}"
        [[ "$ref" =~ ^[a-z0-9-]{1,64}$ ]] || continue
        pointer="$TENANT_DIR/${ref}_postrust.current"
        [[ -e "$pointer" || -L "$pointer" ]] && continue
        printf '%s\t%s\t%s\n' "$ref" "$legacy" "$(read_trusted_config_port "$legacy" "$ref")"
    done
}

main() {
    local any_issue=0
    local configs
    configs="$(resolve_tenant_configs)"

    if [[ -z "$configs" ]]; then
        logger -t supacloud-postrust-watchdog "[info] no tenant config files found under ${TENANT_DIR}"
        exit 0
    fi

    local tenant conf port result issue detail fingerprint previous
    while IFS=$'\t' read -r tenant conf port; do
        [[ -n "$tenant" ]] || continue

        result=$(check_tenant "$tenant" "$conf" "$port")
        issue="${result%%|*}"
        detail="${result#*|}"
        previous="$(get_state "$tenant")"

        if [[ "$issue" == "ok" ]]; then
            if [[ -n "$previous" && "$previous" != ok ]]; then
                send_alert "recovered" "$tenant" "Postrust recovered: ${detail}"
            fi
            set_state "$tenant" "ok"
            continue
        fi

        any_issue=1
        fingerprint="${issue}|${detail}"
        if [[ "$previous" != "$fingerprint" ]]; then
            send_alert "critical" "$tenant" "$detail"
            set_state "$tenant" "$fingerprint"
        fi
    done <<< "$configs"

    if [[ "$any_issue" -ne 0 ]]; then
        exit 1
    fi
}

main "$@"
