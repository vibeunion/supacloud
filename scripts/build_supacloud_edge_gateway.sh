#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST_PATH="$ROOT_DIR/crates/Cargo.toml"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT_DIR/crates/target}"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"
PROFILE="${SUPACLOUD_EDGE_GATEWAY_PROFILE:-release}"

mkdir -p "$OUT_DIR"

write_checksum() {
  local dir="$1"
  local file="$2"
  local sum_file="$3"
  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$file" >> "$sum_file"
    else
      shasum -a 256 "$file" >> "$sum_file"
    fi
  )
}

# shellcheck source=scripts/lib/rust_zig_build.sh
source "$ROOT_DIR/scripts/lib/rust_zig_build.sh"

build_one() {
  local rust_target="$1"
  local outfile="$2"
  local cargo_args=(--manifest-path "$MANIFEST_PATH" --locked -p supacloud-platformd)
  local profile_dir="debug"
  if [[ "$PROFILE" == "release" ]]; then
    cargo_args+=(--release)
    profile_dir="release"
  fi
  CARGO_TARGET_DIR="$TARGET_DIR" supacloud_cargo_build "$rust_target" "${cargo_args[@]}"
  local bin_path
  bin_path="$(supacloud_target_bin_path "$TARGET_DIR" "$TARGET_DIR" "$rust_target" "$profile_dir" "supacloud-platformd")"
  install -m 0755 "$bin_path" "$OUT_DIR/$outfile"
  write_checksum "$OUT_DIR" "$outfile" "SHA256SUMS.edge-gateway"
}

rm -f "$OUT_DIR/SHA256SUMS.edge-gateway"

LINUX_LIBC="${SUPACLOUD_LINUX_LIBC:-musl}"

if [[ -n "${EDGE_GATEWAY_BUILD_TARGETS:-}" ]]; then
  IFS=',' read -r -a requested_targets <<< "$EDGE_GATEWAY_BUILD_TARGETS"
  for item in "${requested_targets[@]}"; do
    case "$item" in
      linux-amd64)
        if [[ "$LINUX_LIBC" == "gnu" ]]; then
          build_one "x86_64-unknown-linux-gnu" "supacloud-edge-gateway-linux-amd64"
        else
          build_one "x86_64-unknown-linux-musl" "supacloud-edge-gateway-linux-amd64"
        fi
        ;;
      linux-amd64-musl)
        build_one "x86_64-unknown-linux-musl" "supacloud-edge-gateway-linux-amd64"
        ;;
      linux-arm64)
        if [[ "$LINUX_LIBC" == "gnu" ]]; then
          if supacloud_should_use_zigbuild "aarch64-unknown-linux-gnu"; then
            build_one "aarch64-unknown-linux-gnu" "supacloud-edge-gateway-linux-arm64"
          else
            CC_aarch64_unknown_linux_gnu="${CC_aarch64_unknown_linux_gnu:-aarch64-linux-gnu-gcc}" \
            CXX_aarch64_unknown_linux_gnu="${CXX_aarch64_unknown_linux_gnu:-aarch64-linux-gnu-g++}" \
            CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER="${CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER:-aarch64-linux-gnu-g++}" \
              build_one "aarch64-unknown-linux-gnu" "supacloud-edge-gateway-linux-arm64"
          fi
        else
          build_one "aarch64-unknown-linux-musl" "supacloud-edge-gateway-linux-arm64"
        fi
        ;;
      linux-arm64-musl)
        if supacloud_should_use_zigbuild "aarch64-unknown-linux-musl"; then
          build_one "aarch64-unknown-linux-musl" "supacloud-edge-gateway-linux-arm64"
        else
          echo "linux-arm64-musl requires cargo-zigbuild and zig on PATH" >&2
          exit 1
        fi
        ;;
      host)
        OUTFILE="${SUPACLOUD_EDGE_GATEWAY_OUTFILE:-supacloud-edge-gateway}"
        build_one "" "$OUTFILE"
        ;;
      *)
        echo "Unsupported EDGE_GATEWAY_BUILD_TARGETS entry: $item" >&2
        exit 1
        ;;
    esac
  done
else
  OUTFILE="${SUPACLOUD_EDGE_GATEWAY_OUTFILE:-supacloud-edge-gateway}"
  TARGET="${SUPACLOUD_EDGE_GATEWAY_TARGET:-}"
  build_one "$TARGET" "$OUTFILE"
fi
