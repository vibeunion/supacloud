#!/usr/bin/env bash
# Installs cargo-zigbuild and Zig for glibc-baseline-pinned Linux builds
# (supports both x86_64 and aarch64 GitHub Actions Ubuntu runners).

set -euo pipefail

BIN_DIR="${HOME}/.local/bin"
mkdir -p "$BIN_DIR"
export PATH="${BIN_DIR}:${PATH}"

if ! command -v cargo-zigbuild >/dev/null 2>&1 || ! command -v zig >/dev/null 2>&1; then
    python3 -m pip install --user --break-system-packages --upgrade cargo-zigbuild ziglang
fi

if ! command -v zig >/dev/null 2>&1; then
    cat > "${BIN_DIR}/zig" <<'EOF'
#!/bin/sh
exec python3 -m ziglang "$@"
EOF
    chmod 0755 "${BIN_DIR}/zig"
fi

if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n' "$BIN_DIR" >> "$GITHUB_PATH"
fi

echo "=> cargo-zigbuild: $(cargo-zigbuild --version)"
echo "=> zig: $(zig version)"
