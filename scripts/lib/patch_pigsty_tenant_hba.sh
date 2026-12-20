#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/platformd_exec.sh
source "$SCRIPT_DIR/platformd_exec.sh"

supacloud_exec_platformd patch-pigsty-hba "$@"
