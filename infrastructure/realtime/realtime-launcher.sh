#!/usr/bin/env bash
# Retired: Elixir container Realtime rollback (SUPACLOUD_REALTIME_ENGINE=container)
# has been removed. All deployments run pure-Rust supacloud-realtime-gateway.
set -euo pipefail

if [[ "${1:-}" == "--validate-only" ]]; then
    exit 0
fi

echo "Elixir container Realtime rollback (SUPACLOUD_REALTIME_ENGINE=container) has been retired; use supacloud-realtime-gateway." >&2
exit 1
