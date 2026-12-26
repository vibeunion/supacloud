#!/usr/bin/env bash
# Verifies that Linux ELF binaries do not reference GLIBC symbols newer than
# the configured baseline (default: 2.28).
#
# Usage:
#   bash scripts/check_glibc_baseline.sh [--max-glibc 2.28] [--require-static] [--skip-pattern <glob>] <file_or_dir>...
#
# Exit codes:
#   0  All inspected ELF binaries satisfy GLIBC <= max_glibc (or are statically linked when --require-static is set)
#   1  One or more binaries fail the check or input is invalid

set -euo pipefail

MAX_GLIBC="${SUPACLOUD_MAX_GLIBC_VERSION:-2.28}"
REQUIRE_STATIC=false
SKIP_PATTERNS=()
INPUTS=()

usage() {
    cat <<'EOF'
Usage: bash scripts/check_glibc_baseline.sh [--max-glibc 2.28] [--require-static] [--skip-pattern GLOB]... <binary_or_dir>...

Scans Linux ELF binaries with readelf/objdump and fails if any referenced
GLIBC_<major>.<minor> symbol version exceeds --max-glibc. With --require-static,
any GLIBC symbol version reference is rejected (musl/static binaries pass).
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --max-glibc)
            MAX_GLIBC="${2:-}"
            shift 2
            ;;
        --max-glibc=*)
            MAX_GLIBC="${1#*=}"
            shift
            ;;
        --require-static)
            REQUIRE_STATIC=true
            shift
            ;;
        --skip-pattern)
            SKIP_PATTERNS+=("${2:-}")
            shift 2
            ;;
        --skip-pattern=*)
            SKIP_PATTERNS+=("${1#*=}")
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            INPUTS+=("$1")
            shift
            ;;
    esac
done

if [[ ${#INPUTS[@]} -eq 0 ]]; then
    usage >&2
    exit 1
fi

if [[ ! "$MAX_GLIBC" =~ ^[0-9]+\.[0-9]+$ ]]; then
    echo "ERROR: Invalid --max-glibc '$MAX_GLIBC' (expected MAJOR.MINOR, e.g. 2.28)" >&2
    exit 1
fi

READELF_BIN=""
OBJDUMP_BIN=""
if command -v readelf >/dev/null 2>&1; then
    READELF_BIN="$(command -v readelf)"
elif command -v llvm-readelf >/dev/null 2>&1; then
    READELF_BIN="$(command -v llvm-readelf)"
fi
if command -v objdump >/dev/null 2>&1; then
    OBJDUMP_BIN="$(command -v objdump)"
elif command -v llvm-objdump >/dev/null 2>&1; then
    OBJDUMP_BIN="$(command -v llvm-objdump)"
fi

if [[ -z "$READELF_BIN" && -z "$OBJDUMP_BIN" ]]; then
    echo "ERROR: readelf or objdump is required to inspect GLIBC symbol versions" >&2
    exit 1
fi

version_gt() {
    local a="$1"
    local b="$2"
    local a_maj="${a%%.*}" a_rest="${a#*.}"
    local b_maj="${b%%.*}" b_rest="${b#*.}"
    local a_min="${a_rest%%.*}"
    local b_min="${b_rest%%.*}"
    if (( 10#$a_maj > 10#$b_maj )); then
        return 0
    elif (( 10#$a_maj < 10#$b_maj )); then
        return 1
    fi
    (( 10#$a_min > 10#$b_min ))
}

is_elf_file() {
    local path="$1"
    [[ -f "$path" && ! -L "$path" ]] || return 1
    local magic=""
    magic="$(od -An -tx1 -N4 "$path" 2>/dev/null | tr -d ' \n' || true)"
    [[ "$magic" == "7f454c46" ]]
}

should_skip() {
    local base="$1"
    local pat
    for pat in "${SKIP_PATTERNS[@]+"${SKIP_PATTERNS[@]}"}"; do
        # shellcheck disable=SC2053
        if [[ "$base" == $pat ]]; then
            return 0
        fi
    done
    return 1
}

extract_glibc_versions() {
    local path="$1"
    local raw=""
    if [[ -n "$READELF_BIN" ]]; then
        raw="$("$READELF_BIN" -V "$path" 2>/dev/null || true)"
    else
        raw="$("$OBJDUMP_BIN" -T "$path" 2>/dev/null || true)"
    fi
    printf '%s\n' "$raw" \
        | grep -Eo 'GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?' \
        | sed 's/^GLIBC_//' \
        | sort -u || true
}

extract_interp() {
    local path="$1"
    if [[ -n "$READELF_BIN" ]]; then
        "$READELF_BIN" -l "$path" 2>/dev/null | grep -E '^[[:space:]]*INTERP[[:space:]]' || true
    else
        "$OBJDUMP_BIN" -p "$path" 2>/dev/null | grep -E '^[[:space:]]*INTERP[[:space:]]' || true
    fi
}

extract_needed() {
    local path="$1"
    if [[ -n "$READELF_BIN" ]]; then
        "$READELF_BIN" -d "$path" 2>/dev/null | grep -E '\(NEEDED\)|Shared library:' || true
    else
        "$OBJDUMP_BIN" -p "$path" 2>/dev/null | grep -E '^[[:space:]]*NEEDED[[:space:]]' || true
    fi
}

FILES=()
for item in "${INPUTS[@]}"; do
    if [[ -d "$item" ]]; then
        while IFS= read -r -d '' f; do
            FILES+=("$f")
        done < <(find "$item" -maxdepth 2 -type f -print0 | sort -z)
    elif [[ -f "$item" ]]; then
        FILES+=("$item")
    else
        echo "ERROR: Path not found: $item" >&2
        exit 1
    fi
done

checked=0
failed=0

for bin in "${FILES[@]}"; do
    base="$(basename "$bin")"
    if should_skip "$base"; then
        echo "[SKIP] ${bin} (matched skip pattern)"
        continue
    fi
    if ! is_elf_file "$bin"; then
        continue
    fi

    checked=$((checked + 1))
    versions="$(extract_glibc_versions "$bin")"

    if [[ "$REQUIRE_STATIC" == true ]]; then
        if [[ -n "$versions" ]]; then
            max_found="0.0"
            while IFS= read -r ver; do
                [[ -n "$ver" ]] || continue
                if version_gt "$ver" "$max_found"; then
                    max_found="$ver"
                fi
            done <<<"$versions"
            echo "[FAIL] ${bin} -> dynamically linked against GLIBC_${max_found}; --require-static requires a static musl binary" >&2
            failed=$((failed + 1))
            continue
        fi
        interp="$(extract_interp "$bin")"
        needed="$(extract_needed "$bin")"
        if [[ -n "$interp" || -n "$needed" ]]; then
            echo "[FAIL] ${bin} -> NOT fully static (interp=$(test -n "$interp" && echo yes || echo no) needed=$(test -n "$needed" && echo yes || echo no)); --require-static requires a static musl binary" >&2
            if [[ -n "$needed" ]]; then
                printf '%s\n' "$needed" | sed 's/^/  /' >&2
            fi
            failed=$((failed + 1))
            continue
        fi
        echo "[PASS] ${bin} -> STATIC ELF (zero glibc / zero dynamic linker)"
        continue
    fi

    if [[ -z "$versions" ]]; then
        echo "[PASS] ${bin} -> STATIC / no GLIBC symbol versions"
        continue
    fi

    max_found="0.0"
    offenders=()
    while IFS= read -r ver; do
        [[ -n "$ver" ]] || continue
        if version_gt "$ver" "$max_found"; then
            max_found="$ver"
        fi
        if version_gt "$ver" "$MAX_GLIBC"; then
            offenders+=("GLIBC_${ver}")
        fi
    done <<<"$versions"

    if [[ ${#offenders[@]} -gt 0 ]]; then
        echo "[FAIL] ${bin} -> max GLIBC_${max_found} exceeds baseline GLIBC_${MAX_GLIBC} (offenders: ${offenders[*]})" >&2
        failed=$((failed + 1))
    else
        echo "[PASS] ${bin} -> max GLIBC_${max_found} (<= GLIBC_${MAX_GLIBC})"
    fi
done

if [[ "$checked" -eq 0 ]]; then
    echo "ERROR: No Linux ELF binaries found in inputs: ${INPUTS[*]}" >&2
    exit 1
fi

if [[ "$failed" -gt 0 ]]; then
    if [[ "$REQUIRE_STATIC" == true ]]; then
        echo "Static ELF check failed: ${failed}/${checked} binary(ies) are not fully static" >&2
    else
        echo "GLIBC baseline check failed: ${failed}/${checked} binary(ies) exceeded GLIBC_${MAX_GLIBC}" >&2
    fi
    exit 1
fi

if [[ "$REQUIRE_STATIC" == true ]]; then
    echo "Static ELF check passed: ${checked} binary(ies) verified fully static (zero glibc)"
else
    echo "GLIBC baseline check passed: ${checked} ELF binary(ies) verified <= GLIBC_${MAX_GLIBC}"
fi
