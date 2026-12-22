#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"
TARGET="${SUPACLOUD_RUST_OPS_TARGET:-}"
GLIBC_VERSION="${SUPACLOUD_RUST_OPS_GLIBC_VERSION:-}"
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

BUILD_TARGET="$TARGET"
CARGO_SUBCMD=(build)
if [[ -n "$TARGET" && -n "$GLIBC_VERSION" && "$TARGET" == *-unknown-linux-gnu ]]; then
    if ! command -v cargo-zigbuild >/dev/null 2>&1; then
        echo "cargo-zigbuild is required when SUPACLOUD_RUST_OPS_GLIBC_VERSION=${GLIBC_VERSION} is set." >&2
        exit 1
    fi
    BUILD_TARGET="${TARGET}.${GLIBC_VERSION}"
    CARGO_SUBCMD=(zigbuild)
fi

echo "=> Building unified multicall ${MULTICALL_BIN}${SUFFIX} (release --locked${BUILD_TARGET:+, target=${BUILD_TARGET}})..."
if [[ -n "$TARGET" ]]; then
    cargo "${CARGO_SUBCMD[@]}" --release --locked --manifest-path "$MANIFEST" --target "$BUILD_TARGET"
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

if [[ -n "$GLIBC_VERSION" && "$TARGET" == *-unknown-linux-gnu ]] && command -v readelf >/dev/null 2>&1; then
    MAX_GLIBC="$(readelf --version-info "$TARGET_BIN" 2>/dev/null | grep -oE 'GLIBC_[0-9]+\.[0-9]+' | sed 's/^GLIBC_//' | sort -V | tail -n 1 || true)"
    if [[ -n "$MAX_GLIBC" ]] && [[ "$(printf '%s\n%s\n' "$GLIBC_VERSION" "$MAX_GLIBC" | sort -V | tail -n 1)" != "$GLIBC_VERSION" ]]; then
        echo "GLIBC compatibility violation: ${TARGET_BIN} requires GLIBC_${MAX_GLIBC} > ceiling GLIBC_${GLIBC_VERSION}" >&2
        exit 1
    fi
    echo "=> Verified GLIBC ceiling for ${TARGET_BIN}: max GLIBC_${MAX_GLIBC:-none} <= GLIBC_${GLIBC_VERSION}"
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
        "supacloud-cli"
        "supacloud-dataplane"
        "supacloud-installer"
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
