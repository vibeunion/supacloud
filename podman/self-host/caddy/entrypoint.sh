#!/bin/sh
set -eu

managed_config="${SUPACLOUD_CADDY_CONFIG_PATH:-/etc/supacloud/caddy/config.json}"
initialized_marker="${SUPACLOUD_CADDY_INITIALIZED_MARKER:-/etc/supacloud/caddy/INITIALIZED}"
bootstrap_config="${SUPACLOUD_CADDY_BOOTSTRAP_CONFIG:-/etc/caddy/Caddyfile}"

# Replace legacy {"handler":"cache",...} objects from pre-upgrade durable JSON
# with no-op headers handlers in a temporary file so read-only /etc/supacloud/caddy
# mounts can boot cleanly before management-api reconciles and rewrites config.json.
strip_legacy_cache_handlers() {
    awk '
    { buf = (NR == 1 ? $0 : buf "\n" $0) }
    END {
        n = length(buf)
        depth = 0
        out[0] = ""
        i = 1
        while (i <= n) {
            ch = substr(buf, i, 1)
            if (ch == "\"") {
                tok = "\""
                i++
                esc = 0
                while (i <= n) {
                    sc = substr(buf, i, 1)
                    tok = tok sc
                    if (esc) {
                        esc = 0
                    } else if (sc == "\\") {
                        esc = 1
                    } else if (sc == "\"") {
                        break
                    }
                    i++
                }
                out[depth] = out[depth] tok
                if (depth > 0 && arr_depth[depth] == 0) {
                    if (state[depth] == "expect_key") {
                        last_key[depth] = tok
                        state[depth] = "expect_colon"
                    } else if (state[depth] == "expect_val") {
                        if (last_key[depth] == "\"handler\"" && tok == "\"cache\"") {
                            is_cache[depth] = 1
                        }
                        state[depth] = "after_val"
                    }
                }
            } else if (ch == "{") {
                depth++
                out[depth] = "{"
                is_cache[depth] = 0
                arr_depth[depth] = 0
                state[depth] = "expect_key"
                last_key[depth] = ""
            } else if (ch == "}") {
                out[depth] = out[depth] "}"
                piece = (is_cache[depth] ? "{\"handler\":\"headers\"}" : out[depth])
                out[depth] = ""
                if (depth > 0) {
                    depth--
                    out[depth] = out[depth] piece
                    if (depth > 0 && arr_depth[depth] == 0 && state[depth] == "expect_val") {
                        state[depth] = "after_val"
                    }
                } else {
                    out[0] = out[0] piece
                }
            } else if (ch == "[") {
                if (depth > 0) {
                    if (arr_depth[depth] == 0 && state[depth] == "expect_val") {
                        state[depth] = "after_val"
                    }
                    arr_depth[depth]++
                }
                out[depth] = out[depth] ch
            } else if (ch == "]") {
                if (depth > 0 && arr_depth[depth] > 0) {
                    arr_depth[depth]--
                }
                out[depth] = out[depth] ch
            } else if (ch == ":") {
                out[depth] = out[depth] ch
                if (depth > 0 && arr_depth[depth] == 0 && state[depth] == "expect_colon") {
                    state[depth] = "expect_val"
                }
            } else if (ch == ",") {
                out[depth] = out[depth] ch
                if (depth > 0 && arr_depth[depth] == 0) {
                    state[depth] = "expect_key"
                }
            } else {
                out[depth] = out[depth] ch
            }
            i++
        }
        for (d = 1; d <= depth; d++) {
            out[0] = out[0] out[d]
        }
        printf "%s\n", out[0]
    }
    ' "$1"
}

if [ -L "$managed_config" ]; then
    printf '%s\n' "refusing symbolic-link managed Caddy config: $managed_config" >&2
    exit 1
fi

if [ -f "$managed_config" ]; then
    if grep -q '"handler"[[:space:]]*:[[:space:]]*"cache"' "$managed_config"; then
        migrated_config="$(mktemp "${TMPDIR:-/tmp}/supacloud-caddy-migrated.XXXXXX")"
        strip_legacy_cache_handlers "$managed_config" > "$migrated_config"
        if ! caddy validate --config "$migrated_config"; then
            rm -f "$migrated_config"
            exit 1
        fi
        exec caddy run --config "$migrated_config"
    fi
    caddy validate --config "$managed_config"
    exec caddy run --config "$managed_config"
fi

if [ -e "$managed_config" ]; then
    printf '%s\n' "refusing non-regular managed Caddy config: $managed_config" >&2
    exit 1
fi

if [ -e "$initialized_marker" ] || [ -L "$initialized_marker" ]; then
    printf '%s\n' "refusing bootstrap after initialized Caddy config was lost" >&2
    exit 1
fi

caddy validate --config "$bootstrap_config" --adapter caddyfile
exec caddy run --config "$bootstrap_config" --adapter caddyfile
