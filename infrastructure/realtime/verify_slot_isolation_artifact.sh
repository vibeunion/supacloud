#!/usr/bin/env bash
set -euo pipefail

SELF_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_CANDIDATE="$(cd -P "$SELF_DIR/../.." 2>/dev/null && pwd || true)"

for candidate in \
  "${SUPACLOUD_PLATFORMD_BIN:-}" \
  "${REPO_CANDIDATE:+$REPO_CANDIDATE/crates/target/debug/supacloud-platformd}" \
  "${REPO_CANDIDATE:+$REPO_CANDIDATE/crates/target/release/supacloud-platformd}" \
  "/usr/local/bin/supacloud-platformd" \
  "/opt/supacloud/current/core/bin/supacloud-platformd"; do
  if [[ -n "$candidate" && -x "$candidate" && ! -d "$candidate" ]]; then
    exec "$candidate" realtime-slot-isolation verify "$@"
  fi
done

if command -v supacloud-platformd >/dev/null 2>&1; then
  exec supacloud-platformd realtime-slot-isolation verify "$@"
fi

if [[ -n "$REPO_CANDIDATE" && -f "$REPO_CANDIDATE/crates/Cargo.toml" ]] && command -v cargo >/dev/null 2>&1; then
  exec cargo run --quiet --manifest-path "$REPO_CANDIDATE/crates/Cargo.toml" -p supacloud-platformd --locked -- realtime-slot-isolation verify "$@"
fi

printf 'supacloud-platformd is required to verify Realtime slot-isolation artifact\n' >&2
exit 1
