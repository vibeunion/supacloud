#!/usr/bin/env bash
# Shared validator for PostgreSQL major-upgrade measurement evidence.
# Sourced by the in-repo plan provider and deployment-specific providers.
#
# The caller must set:
#   EVIDENCE_FILE, EVIDENCE_MAX_AGE_DAYS, PROVIDER_ID, CAN_EXECUTE_LIVE,
#   CURRENT_MAJOR, TARGET_MAJOR, PROFILE
# and initialize the EVIDENCE_* output variables before calling.

load_postgres_major_upgrade_evidence() {
  local path="$EVIDENCE_FILE"
  local uid mode size expected_uid stat_line output status line key value
  [[ -n "$path" ]] || { EVIDENCE_STATUS="missing"; return 0; }
  [[ "$EVIDENCE_MAX_AGE_DAYS" =~ ^[0-9]+$ ]] || {
    EVIDENCE_STATUS="invalid"
    EVIDENCE_ERROR="max_age"
    return 0
  }
  if [[ "$path" != /* || "$path" == *..* || -L "$path" || ! -f "$path" ]]; then
    EVIDENCE_STATUS="invalid"
    EVIDENCE_ERROR="path"
    return 0
  fi
  stat_line=$(python3 - "$path" 2>/dev/null <<'PY'
import os
import sys

st = os.stat(sys.argv[1])
print(st.st_uid, format(st.st_mode & 0o7777, "03o"), st.st_size)
PY
  ) || stat_line=""
  read -r uid mode size <<< "$stat_line"
  expected_uid=$(id -u)
  [[ "$uid" == "$expected_uid" ]] || {
    EVIDENCE_STATUS="invalid"
    EVIDENCE_ERROR="owner"
    return 0
  }
  [[ "$mode" =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 8#22) == 0 )) || {
    EVIDENCE_STATUS="invalid"
    EVIDENCE_ERROR="mode"
    return 0
  }
  [[ "$size" =~ ^[0-9]+$ && "$size" -le 262144 ]] || {
    EVIDENCE_STATUS="invalid"
    EVIDENCE_ERROR="size"
    return 0
  }
  set +e
  output=$(python3 - "$path" "$PROVIDER_ID" "$CURRENT_MAJOR" "$TARGET_MAJOR" "$PROFILE" "$EVIDENCE_MAX_AGE_DAYS" "$CAN_EXECUTE_LIVE" <<'PY'
import datetime
import json
import re
import sys

path, provider_id, current, target, profile, max_age_days, can_execute = sys.argv[1:8]
current = int(current)
target = int(target)
max_age_days = int(max_age_days)
can_execute = can_execute == "true"
uuid = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
sha256 = re.compile(r"^[0-9a-f]{64}$")

def fail(reason):
    print(reason)
    raise SystemExit(1)

try:
    with open(path, encoding="utf-8") as handle:
        doc = json.load(handle)
except Exception:
    fail("json")
if not isinstance(doc, dict):
    fail("json")
if doc.get("schema") != "supacloud.postgres-major-upgrade-evidence.v1":
    fail("schema")
if doc.get("provider") != provider_id:
    fail("provider")
if doc.get("current_major") != current or doc.get("target_major") != target:
    fail("majors")
if profile and doc.get("profile") != profile:
    fail("profile")
try:
    measured_at = datetime.datetime.fromisoformat(str(doc.get("measured_at", "")).replace("Z", "+00:00"))
except Exception:
    fail("measured_at")
if measured_at.tzinfo is None:
    fail("measured_at")
now = datetime.datetime.now(datetime.timezone.utc)
if measured_at > now:
    fail("future")
if (now - measured_at).days > max_age_days:
    fail("expired")

for name in ("restore_verified", "cutover_capability", "rollback_capability", "execute_supported"):
    if type(doc.get(name)) is not bool:
        fail(name)
if bool(doc.get("execute_supported")) != can_execute:
    fail("execute_supported")

for name, object_name in (
    ("restore_verified", "restore"),
    ("cutover_capability", "cutover"),
    ("rollback_capability", "rollback"),
):
    if not doc.get(name):
        continue
    entry = doc.get(object_name)
    if not isinstance(entry, dict):
        fail(object_name)
    drill_id = entry.get("drill_id")
    receipt = entry.get("receipt_sha256")
    if not isinstance(drill_id, str) or not uuid.fullmatch(drill_id):
        fail(f"{object_name}_drill")
    if not isinstance(receipt, str) or not sha256.fullmatch(receipt):
        fail(f"{object_name}_receipt")

print(f"restore={str(bool(doc['restore_verified'])).lower()}")
print(f"cutover_capability={str(bool(doc['cutover_capability'])).lower()}")
print(f"rollback_capability={str(bool(doc['rollback_capability'])).lower()}")
print(f"execute_supported={str(bool(doc['execute_supported'])).lower()}")
print(f"measured_at={doc['measured_at']}")
print(f"evidence_profile={doc.get('profile', '')}")
for object_name in ("restore", "cutover", "rollback"):
    entry = doc.get(object_name) or {}
    print(f"{object_name}_drill={entry.get('drill_id', '')}")
    print(f"{object_name}_receipt={entry.get('receipt_sha256', '')}")
PY
  )
  status=$?
  set -e
  if [[ "$status" -ne 0 ]]; then
    EVIDENCE_STATUS="invalid"
    EVIDENCE_ERROR="${output%%$'\n'*}"
    return 0
  fi
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
      restore) EVIDENCE_RESTORE="$value" ;;
      cutover_capability) EVIDENCE_CUTOVER_CAPABILITY="$value" ;;
      rollback_capability) EVIDENCE_ROLLBACK_CAPABILITY="$value" ;;
      execute_supported) EVIDENCE_EXECUTE_SUPPORTED="$value" ;;
      measured_at) EVIDENCE_MEASURED_AT="$value" ;;
      evidence_profile) EVIDENCE_PROFILE="$value" ;;
      restore_drill) EVIDENCE_RESTORE_DRILL="$value" ;;
      restore_receipt) EVIDENCE_RESTORE_RECEIPT="$value" ;;
      cutover_drill) EVIDENCE_CUTOVER_DRILL="$value" ;;
      cutover_receipt) EVIDENCE_CUTOVER_RECEIPT="$value" ;;
      rollback_drill) EVIDENCE_ROLLBACK_DRILL="$value" ;;
      rollback_receipt) EVIDENCE_ROLLBACK_RECEIPT="$value" ;;
    esac
  done <<< "$output"
  EVIDENCE_STATUS="loaded"
}
