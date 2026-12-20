#!/usr/bin/env bash
set -euo pipefail

SELF_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_CANDIDATE="$(cd -P "$SELF_DIR/../.." 2>/dev/null && pwd || true)"
SH_EXT="sh"

if [[ -n "$REPO_CANDIDATE" && -f "$REPO_CANDIDATE/scripts/lib/platformd_exec.${SH_EXT}" ]]; then
  exec bash "$REPO_CANDIDATE/scripts/lib/platformd_exec.${SH_EXT}" realtime-slot-isolation apply "$@"
fi

for candidate in \
  "${SUPACLOUD_PLATFORMD_BIN:-}" \
  "/usr/local/bin/supacloud-platformd" \
  "/opt/supacloud/current/core/bin/supacloud-platformd"; do
  if [[ -n "$candidate" && -x "$candidate" && ! -d "$candidate" ]]; then
    exec "$candidate" realtime-slot-isolation apply "$@"
  fi
done

if command -v supacloud-platformd >/dev/null 2>&1; then
  exec supacloud-platformd realtime-slot-isolation apply "$@"
fi

printf 'supacloud-platformd is required to patch Realtime slot-isolation source\n' >&2
exit 1
