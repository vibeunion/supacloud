#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-${SCRIPT_DIR}/dist}"
TARGET="${SUPACLOUD_RUST_OPS_TARGET:-}"
SUFFIX="${SUPACLOUD_RUST_OPS_SUFFIX:-}"

mkdir -p "$OUT_DIR"

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo is required to build SupaCloud Rust operations services (executed in GitHub Actions CI)." >&2
    exit 1
fi

CRATES=(
    "opsd:supacloud-opsd"
    "data-gateway:supacloud-data-gateway"
    "worker-supervisor:supacloud-worker-supervisor"
)

BINS=()
for entry in "${CRATES[@]}"; do
    crate_dir="${entry%%:*}"
    bin_name="${entry##*:}"
    manifest="${SCRIPT_DIR}/crates/${crate_dir}/Cargo.toml"
    out_name="${bin_name}${SUFFIX}"

    echo "=> Building ${out_name} (release --locked${TARGET:+, target=${TARGET}})..."
    if [[ -n "$TARGET" ]]; then
        cargo build --release --locked --manifest-path "$manifest" --target "$TARGET"
        target_bin="${SCRIPT_DIR}/crates/target/${TARGET}/release/${bin_name}"
        if [[ ! -f "$target_bin" ]]; then
            target_bin="${SCRIPT_DIR}/crates/${crate_dir}/target/${TARGET}/release/${bin_name}"
        fi
    else
        cargo build --release --locked --manifest-path "$manifest"
        target_bin="${SCRIPT_DIR}/crates/target/release/${bin_name}"
        if [[ ! -f "$target_bin" ]]; then
            target_bin="${SCRIPT_DIR}/crates/${crate_dir}/target/release/${bin_name}"
        fi
    fi

    if [[ ! -f "$target_bin" ]]; then
        echo "Build output not found at ${target_bin}" >&2
        exit 1
    fi

    dest_bin="${OUT_DIR}/${out_name}"
    install -m 0755 "$target_bin" "$dest_bin"
    BINS+=("$out_name")
    echo "=> Installed ${dest_bin}"
done

if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "${BINS[@]}" > SHA256SUMS.rust-ops)
elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "${BINS[@]}" > SHA256SUMS.rust-ops)
fi

echo "=> Rust operations binaries ready in ${OUT_DIR} (SHA256SUMS.rust-ops emitted)"
