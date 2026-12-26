#!/usr/bin/env bash
# Contract checks for scripts/lib/postgres_major_upgrade_native_provider.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROVIDER="$ROOT/scripts/lib/postgres_major_upgrade_native_provider.sh"
DRILL="$ROOT/scripts/postgres-major-upgrade-native-drill.sh"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

[[ -x "$PROVIDER" ]] || fail "native provider must be executable"
[[ -x "$DRILL" ]] || fail "native drill script must be executable"
grep -q 'postgres_major_upgrade_evidence.sh' "$PROVIDER" || fail "provider must source shared evidence validator"

# 1. plan succeeds without evidence and reports execute_supported=true
PLAN_JSON="$("$PROVIDER" plan --current-major 18 --target-major 19)"
python3 - "$PLAN_JSON" <<'PY'
import json
import sys

doc = json.loads(sys.argv[1])
assert doc["schema"] == "supacloud.postgres-major-upgrade-executor.v1"
assert doc["executor"] == "supacloud-postgres-major-upgrade-native-provider"
assert doc["action"] == "plan"
assert doc["status"] == "planned"
assert doc["execute_supported"] is True
assert doc["real_major_upgrade"] == "unmeasured"
assert doc["current_major"] == 18
assert doc["target_major"] == 19
PY

# 2. preflight fails closed with exit 78 when evidence is missing
set +e
UNMEASURED_OUT="$(
  SUPACLOUD_POSTGRES_DATA_DIR=/tmp/src-pg18 \
  SUPACLOUD_POSTGRES_TARGET_DATA_DIR=/tmp/tgt-pg19 \
  SUPACLOUD_NATIVE_BACKUP_DIR=/tmp/bak-pg18 \
  "$PROVIDER" preflight \
    --upgrade-id 11111111-1111-4111-8111-111111111111 \
    --current-major 18 \
    --target-major 19 \
    --fencing-token 22222222-2222-4222-8222-222222222222
)"
RC=$?
set -e
[[ "$RC" -eq 78 ]] || fail "expected exit 78 without evidence, got $RC"
python3 - "$UNMEASURED_OUT" <<'PY'
import json
import sys

doc = json.loads(sys.argv[1])
assert doc["status"] == "unmeasured"
assert "real-major-upgrade-unmeasured" in doc["blockers"]
PY

# 3. preflight refuses datadir reuse even with valid evidence
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sc-native-pg-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
EVIDENCE="$WORK/evidence.json"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
python3 - "$EVIDENCE" "$NOW" <<'PY'
import json
import sys

path, measured_at = sys.argv[1:3]
with open(path, "w", encoding="utf-8") as fh:
    json.dump({
        "schema": "supacloud.postgres-major-upgrade-evidence.v1",
        "provider": "supacloud-postgres-major-upgrade-native-provider",
        "current_major": 18,
        "target_major": 19,
        "profile": "native-host",
        "measured_at": measured_at,
        "restore_verified": True,
        "cutover_capability": True,
        "rollback_capability": True,
        "execute_supported": True,
        "restore": {"drill_id": "33333333-3333-4333-8333-333333333333", "receipt_sha256": "a" * 64},
        "cutover": {"drill_id": "44444444-4444-4444-8444-444444444444", "receipt_sha256": "b" * 64},
        "rollback": {"drill_id": "55555555-5555-4555-8555-555555555555", "receipt_sha256": "c" * 64},
    }, fh)
PY
chmod 0600 "$EVIDENCE"

set +e
REUSE_OUT="$(
  SUPACLOUD_POSTGRES_DATA_DIR="$WORK/same" \
  SUPACLOUD_POSTGRES_TARGET_DATA_DIR="$WORK/same" \
  SUPACLOUD_NATIVE_BACKUP_DIR="$WORK/bak" \
  SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE="$EVIDENCE" \
  "$PROVIDER" preflight \
    --upgrade-id 11111111-1111-4111-8111-111111111111 \
    --current-major 18 \
    --target-major 19 \
    --fencing-token 22222222-2222-4222-8222-222222222222
)"
RC=$?
set -e
[[ "$RC" -eq 1 ]] || fail "expected exit 1 for datadir reuse, got $RC"
python3 - "$REUSE_OUT" <<'PY'
import json
import sys

doc = json.loads(sys.argv[1])
assert "datadir-reuse-refused" in doc["blockers"]
PY

printf 'PASS: postgres_major_upgrade_native_provider contract tests\n'
