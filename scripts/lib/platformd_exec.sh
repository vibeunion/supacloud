#!/usr/bin/env bash
set -euo pipefail

supacloud_platformd_repo_root() {
  cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd
}

supacloud_resolve_platformd_bin() {
  local repo_root
  repo_root="$(supacloud_platformd_repo_root)"
  local candidate
  for candidate in \
    "${SUPACLOUD_PLATFORMD_BIN:-}" \
    "$repo_root/crates/target/debug/supacloud-platformd" \
    "$repo_root/crates/target/release/supacloud-platformd" \
    "/usr/local/bin/supacloud-platformd" \
    "/opt/supacloud/current/core/bin/supacloud-platformd" \
    "$repo_root/dist/supacloud-platformd"; do
    if [[ -n "$candidate" && -x "$candidate" && ! -d "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  if command -v supacloud-platformd >/dev/null 2>&1; then
    command -v supacloud-platformd
    return 0
  fi
  return 1
}

supacloud_exec_platformd() {
  local bin=""
  if bin="$(supacloud_resolve_platformd_bin)"; then
    exec "$bin" "$@"
  fi
  local repo_root
  repo_root="$(supacloud_platformd_repo_root)"
  if command -v cargo >/dev/null 2>&1 && [[ -f "$repo_root/crates/Cargo.toml" ]]; then
    exec cargo run --quiet --manifest-path "$repo_root/crates/Cargo.toml" -p supacloud-platformd --locked -- "$@"
  fi
  printf 'supacloud-platformd binary is required (tried /usr/local/bin/supacloud-platformd and %s/crates/target)\n' "$repo_root" >&2
  exit 1
}

supacloud_run_platformd() {
  local bin=""
  if bin="$(supacloud_resolve_platformd_bin)"; then
    "$bin" "$@"
    return $?
  fi
  local repo_root
  repo_root="$(supacloud_platformd_repo_root)"
  if command -v cargo >/dev/null 2>&1 && [[ -f "$repo_root/crates/Cargo.toml" ]]; then
    cargo run --quiet --manifest-path "$repo_root/crates/Cargo.toml" -p supacloud-platformd --locked -- "$@"
    return $?
  fi
  printf 'supacloud-platformd binary is required (tried /usr/local/bin/supacloud-platformd and %s/crates/target)\n' "$repo_root" >&2
  return 1
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  supacloud_exec_platformd "$@"
fi
