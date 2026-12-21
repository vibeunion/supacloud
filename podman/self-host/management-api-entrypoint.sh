#!/bin/sh
set -eu

BIN="${SUPACLOUD_PLATFORMD_BIN:-/usr/local/bin/supacloud-platformd}"
migration_file="${LEGACY_SECRETS_MIGRATION_FILE:-/run/secrets/supacloud-legacy-secrets-migration}"
legacy_key=""

if [ -e "$migration_file" ] || [ -L "$migration_file" ]; then
    if [ ! -f "$migration_file" ] || [ -L "$migration_file" ]; then
        echo "legacy encryption migration input must be a regular file" >&2
        exit 1
    fi
    mode=$(stat -c '%a' "$migration_file" 2>/dev/null || stat -f '%Lp' "$migration_file")
    case "$mode" in
        *[1-7]) echo "legacy encryption migration input must not be group/world accessible" >&2; exit 1 ;;
    esac
    legacy_key=$(tr -d '\n' < "$migration_file")
    if [ -n "$legacy_key" ]; then
        if [ "${#legacy_key}" -lt 32 ]; then
            echo "legacy encryption migration file must contain one 32+ character key" >&2
            exit 1
        fi
        export LEGACY_SECRETS_ENCRYPTION_KEY="$legacy_key"
    fi
fi

"$BIN" init-db

unset LEGACY_SECRETS_ENCRYPTION_KEY
legacy_key=""
if [ -f "$migration_file" ]; then
    : > "$migration_file"
    [ ! -s "$migration_file" ] || {
        printf '%s\n' "failed to consume legacy encryption migration file" >&2
        exit 1
    }
fi

exec "$BIN" api
