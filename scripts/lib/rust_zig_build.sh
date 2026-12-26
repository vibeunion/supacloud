#!/usr/bin/env bash
# Shared helper for building SupaCloud Rust binaries with cargo-zigbuild.
# Supports:
#   - *-unknown-linux-musl: zero-glibc static ELF (+crt-static, 2 MiB thread stack)
#   - *-unknown-linux-gnu:  glibc symbol baseline (default: 2.28)
#
# Usage (sourced by scripts/build_supacloud_*.sh):
#   source "${SCRIPT_DIR}/scripts/lib/rust_zig_build.sh"
#   supacloud_cargo_build "$TARGET" --release --locked --manifest-path ...
#
# Environment variables:
#   SUPACLOUD_USE_ZIGBUILD   "true" | "false" | "auto" (default: auto)
#                            In "auto" mode, uses cargo-zigbuild when both
#                            `cargo-zigbuild` and `zig` are on PATH and the
#                            resolved target is *-unknown-linux-musl or
#                            *-unknown-linux-gnu.
#   SUPACLOUD_GLIBC_VERSION  Minimum glibc symbol ceiling for *-unknown-linux-gnu
#                            when zigbuild is active (default: 2.28).
#   SUPACLOUD_MUSL_STACK_SIZE Default pthread stack size in bytes for static musl
#                            binaries (default: 2097152 = 2 MiB).

supacloud_resolve_linux_gnu_target() {
    local target="${1:-}"
    if [[ -n "$target" ]]; then
        printf '%s\n' "$target"
        return 0
    fi
    if [[ "$(uname -s)" == "Linux" ]]; then
        case "$(uname -m)" in
            x86_64|amd64) printf 'x86_64-unknown-linux-gnu\n'; return 0 ;;
            aarch64|arm64) printf 'aarch64-unknown-linux-gnu\n'; return 0 ;;
        esac
    fi
    printf '\n'
}

supacloud_should_use_zigbuild() {
    local target="${1:-}"
    local mode="${SUPACLOUD_USE_ZIGBUILD:-auto}"
    case "$mode" in
        false|0|no|off)
            return 1
            ;;
        true|1|yes|on)
            case "$target" in
                *-unknown-linux-musl|*-unknown-linux-gnu|*-unknown-linux-gnu.*)
                    if ! command -v cargo-zigbuild >/dev/null 2>&1 || ! command -v zig >/dev/null 2>&1; then
                        echo "ERROR: SUPACLOUD_USE_ZIGBUILD=true requires both cargo-zigbuild and zig on PATH" >&2
                        return 2
                    fi
                    return 0
                    ;;
                *)
                    return 1
                    ;;
            esac
            ;;
        auto)
            case "$target" in
                *-unknown-linux-musl|*-unknown-linux-gnu|*-unknown-linux-gnu.*)
                    command -v cargo-zigbuild >/dev/null 2>&1 && command -v zig >/dev/null 2>&1
                    return $?
                    ;;
                *)
                    return 1
                    ;;
            esac
            ;;
        *)
            echo "ERROR: Invalid SUPACLOUD_USE_ZIGBUILD='$mode' (expected auto|true|false)" >&2
            return 2
            ;;
    esac
}

# supacloud_configure_musl_rustflags <target>
# Sets target-specific RUSTFLAGS for fully static zero-glibc ELF output with a
# safe thread stack size (musl defaults to 128 KiB vs glibc's 8 MiB).
supacloud_configure_musl_rustflags() {
    local target="$1"
    local stack_size="${SUPACLOUD_MUSL_STACK_SIZE:-2097152}"
    local upper_target
    upper_target="$(printf '%s' "$target" | tr '[:lower:]-.' '[:upper:]__')"
    local env_var="CARGO_TARGET_${upper_target}_RUSTFLAGS"
    local current="${!env_var:-}"
    if [[ " ${current} " != *"target-feature=+crt-static"* ]]; then
        current="${current:+${current} }-C target-feature=+crt-static"
    fi
    if [[ " ${current} " != *"stack-size="* ]]; then
        current="${current:+${current} }-C link-arg=-Wl,-z,stack-size=${stack_size}"
    fi
    export "${env_var}=${current}"
}

# supacloud_cargo_build <target_or_empty> <cargo_build_args...>
# Calls either:
#   - `cargo zigbuild --target <target> ...` for *-unknown-linux-musl (zero-glibc static)
#   - `cargo zigbuild --target <target>.<glibc> ...` for *-unknown-linux-gnu
#   - `cargo build [--target <target>] ...` otherwise
supacloud_cargo_build() {
    local raw_target="$1"
    shift

    local effective_target="$raw_target"
    if [[ -z "$effective_target" && "${SUPACLOUD_USE_ZIGBUILD:-auto}" == "true" ]]; then
        effective_target="$(supacloud_resolve_linux_gnu_target "")"
    fi

    local use_zig=1
    if supacloud_should_use_zigbuild "$effective_target"; then
        use_zig=0
    else
        local rc=$?
        if [[ "$rc" -eq 2 ]]; then
            return 2
        fi
    fi

    if [[ "$effective_target" == *-unknown-linux-musl ]]; then
        supacloud_configure_musl_rustflags "$effective_target"
    fi

    if [[ "$use_zig" -eq 0 ]]; then
        if [[ "$effective_target" == *-unknown-linux-musl ]]; then
            echo "=> Building zero-glibc static musl binary with cargo zigbuild --target ${effective_target}"
            cargo zigbuild --target "$effective_target" "$@"
        else
            local glibc_ver="${SUPACLOUD_GLIBC_VERSION:-2.28}"
            local zig_target="$effective_target"
            if [[ "$zig_target" != *.2.* && "$zig_target" != *.3.* ]]; then
                zig_target="${zig_target}.${glibc_ver}"
            fi
            echo "=> Building with cargo zigbuild --target ${zig_target}"
            cargo zigbuild --target "$zig_target" "$@"
        fi
    else
        if [[ -n "$raw_target" ]]; then
            cargo build --target "$raw_target" "$@"
        else
            cargo build "$@"
        fi
    fi
}

# supacloud_target_bin_path <target_dir> <fallback_target_dir> <target_or_empty> <profile_dir> <bin_name>
supacloud_target_bin_path() {
    local primary_target_dir="$1"
    local fallback_target_dir="$2"
    local raw_target="$3"
    local profile_dir="$4"
    local bin_name="$5"

    local base_target="$raw_target"
    if [[ -z "$base_target" && "${SUPACLOUD_USE_ZIGBUILD:-auto}" == "true" ]]; then
        base_target="$(supacloud_resolve_linux_gnu_target "")"
    fi
    # cargo-zigbuild strips the .<glibc> suffix when creating Cargo's target directory.
    base_target="${base_target%%.[0-9]*}"

    local cand1 cand2
    if [[ -n "$base_target" ]]; then
        cand1="${primary_target_dir}/${base_target}/${profile_dir}/${bin_name}"
        cand2="${fallback_target_dir}/${base_target}/${profile_dir}/${bin_name}"
    else
        cand1="${primary_target_dir}/${profile_dir}/${bin_name}"
        cand2="${fallback_target_dir}/${profile_dir}/${bin_name}"
    fi

    if [[ -f "$cand1" ]]; then
        printf '%s\n' "$cand1"
    elif [[ -f "$cand2" ]]; then
        printf '%s\n' "$cand2"
    else
        printf '%s\n' "$cand1"
    fi
}
