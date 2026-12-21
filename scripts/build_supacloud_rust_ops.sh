#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"
TARGET="${SUPACLOUD_RUST_OPS_TARGET:-}"
SUFFIX="${SUPACLOUD_RUST_OPS_SUFFIX:-}"
EMIT_PLATFORMD="${SUPACLOUD_EMIT_PLATFORMD:-false}"
EMIT_JIT_GATEWAY="${SUPACLOUD_EMIT_JIT_GATEWAY:-false}"
EMIT_API="${SUPACLOUD_EMIT_API:-true}"
EMIT_EXTENDED_CLIS="${SUPACLOUD_EMIT_EXTENDED_CLIS:-false}"
LINK_MODE="${SUPACLOUD_RUST_OPS_LINK_MODE:-copy}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required to build SupaCloud Rust operations services (executed in GitHub Actions CI)." >&2
    exit 1
fi

MANIFEST="${SCRIPT_DIR}/crates/platformd/Cargo.toml"
MULTICALL_BIN="supacloud-platformd"

echo "=> Building unified multicall ${MULTICALL_BIN}${SUFFIX} (release --locked${TARGET:+, target=${TARGET}})..."
if [[ -n "$TARGET" ]]; then
    cargo build --release --locked --manifest-path "$MANIFEST" --target "$TARGET"
    TARGET_BIN="${SCRIPT_DIR}/crates/target/${TARGET}/release/${MULTICALL_BIN}"
    if [[ ! -f "$TARGET_BIN" ]]; then
        TARGET_BIN="${SCRIPT_DIR}/crates/platformd/target/${TARGET}/release/${MULTICALL_BIN}"
    fi
else
    cargo build --release --locked --manifest-path "$MANIFEST"
    TARGET_BIN="${SCRIPT_DIR}/crates/target/release/${MULTICALL_BIN}"
    if [[ ! -f "$TARGET_BIN" ]]; then
        TARGET_BIN="${SCRIPT_DIR}/crates/platformd/target/release/${MULTICALL_BIN}"
    fi
fi

if [[ ! -f "$TARGET_BIN" ]]; then
    echo "Build output not found at ${TARGET_BIN}" >&2
    exit 1
fi

SERVICES=(
    "supacloud-opsd"
    "supacloud-data-gateway"
    "supacloud-worker-supervisor"
    "supacloud-edge-gateway"
)
if [[ "$EMIT_JIT_GATEWAY" == "true" ]]; then
    SERVICES+=("supacloud-jit-gateway")
fi
if [[ "$EMIT_API" == "true" ]]; then
    SERVICES+=("supacloud")
fi
if [[ "$EMIT_EXTENDED_CLIS" == "true" ]]; then
    SERVICES+=(
        "supacloudctl"
        "supacloud-postrust-watchdog"
        "supacloud-admin"
        "supacloud-edge-supervisor"
        "supacloud-sql-impact"
        "supacloud-db"
        "supacloud-compiler"
        "supacloud-cli"
        "supacloud-dataplane"
        "supacloud-installer"
        "supacloud-lite"
        "supacloud-doctor"
    )
fi

BINS=()
PRIMARY_DEST=""

if [[ "$EMIT_PLATFORMD" == "true" ]]; then
    PRIMARY_OUT="${MULTICALL_BIN}${SUFFIX}"
    PRIMARY_DEST="${OUT_DIR}/${PRIMARY_OUT}"
    install -m 0755 "$TARGET_BIN" "$PRIMARY_DEST"
    BINS+=("$PRIMARY_OUT")
    echo "=> Installed ${PRIMARY_DEST} (unified multicall binary)"
fi

for bin_name in "${SERVICES[@]}"; do
    out_name="${bin_name}${SUFFIX}"
    dest_bin="${OUT_DIR}/${out_name}"
    if [[ -z "$PRIMARY_DEST" ]]; then
        install -m 0755 "$TARGET_BIN" "$dest_bin"
        PRIMARY_DEST="$dest_bin"
        echo "=> Installed ${dest_bin}"
    elif [[ "$LINK_MODE" == "hardlink" ]]; then
        rm -f "$dest_bin"
        ln "$PRIMARY_DEST" "$dest_bin" 2>/dev/null || install -m 0755 "$TARGET_BIN" "$dest_bin"
        echo "=> Hardlinked ${dest_bin} -> $(basename "$PRIMARY_DEST")"
    else
        install -m 0755 "$TARGET_BIN" "$dest_bin"
        echo "=> Installed ${dest_bin} (multicall personality)"
    fi
    BINS+=("$out_name")
done

if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "${BINS[@]}" > SHA256SUMS.rust-ops)
elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "${BINS[@]}" > SHA256SUMS.rust-ops)
fi

echo "=> Rust operations binaries ready in ${OUT_DIR} via single supacloud-platformd compilation (SHA256SUMS.rust-ops emitted)"
