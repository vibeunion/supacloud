#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[golden] Running Rust image-gateway imgproxy golden comparison suite..."
cargo test --manifest-path crates/Cargo.toml -p supacloud-image-gateway --test imgproxy_golden
