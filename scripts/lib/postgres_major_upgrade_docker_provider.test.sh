#!/usr/bin/env bash
# Contract checks for the Docker self-host major-upgrade provider.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PROVIDER="$ROOT/scripts/lib/postgres_major_upgrade_docker_provider.sh"
EVIDENCE_LIB="$ROOT/scripts/lib/postgres_major_upgrade_evidence.sh"
DRILL="$ROOT/scripts/postgres-major-upgrade-drill.sh"
TMP=$(mktemp -d /tmp/supacloud-pg-upgrade-docker-test.XXXXXX)
trap 'rm -rf "$TMP"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

bash -n "$PROVIDER"
bash -n "$EVIDENCE_LIB"
bash -n "$DRILL"

grep -q 'postgres_major_upgrade_evidence.sh' "$PROVIDER" || fail "provider does not source the evidence library"
grep -q 'ON_ERROR_STOP=1' "$PROVIDER" || fail "globals restore must stop on SQL errors"
if grep -q 'ON_ERROR_STOP=0' "$PROVIDER"; then fail "globals restore must not ignore SQL errors"; fi
grep -q 'global objects restore failed' "$PROVIDER" || fail "globals restore failure is not fatal"
grep -q '"execute_supported": True' "$PROVIDER" || fail "provider must declare live execute support"
grep -q '"cutover_verified": flag(' "$PROVIDER" || fail "cutover evidence must be runtime-derived"
grep -q '"rollback_verified": flag(' "$PROVIDER" || fail "rollback evidence must be runtime-derived"

cat > "$TMP/globals.sql" <<'EOF'
-- header
\restrict TOKEN

SET default_transaction_read_only = off;

CREATE ROLE postgres;
ALTER ROLE postgres WITH SUPERUSER;
CREATE ROLE app_user LOGIN;
\unrestrict TOKEN
EOF
python3 - "$PROVIDER" "$TMP/globals.sql" "$TMP/filtered.sql" <<'PY'
import re
import subprocess
import sys

provider, source, destination = sys.argv[1:4]
text = open(provider, encoding="utf-8").read()
match = re.search(r"python3 - \"\$BACKUP_FILE\" \"\$filtered\" \"\$existing\" <<'PY'\n(.*?)\nPY\n", text, re.S)
if not match:
    raise SystemExit("provider globals filter heredoc not found")
subprocess.run(
    ["python3", "-", source, destination, "postgres"],
    input=match.group(1),
    text=True,
    check=True,
)
filtered = open(destination, encoding="utf-8").read()
if "CREATE ROLE postgres;" in filtered:
    raise SystemExit("existing postgres role was not filtered after psql restrict command")
if "CREATE ROLE app_user LOGIN;" not in filtered:
    raise SystemExit("new application role was filtered unexpectedly")
if "ALTER ROLE postgres WITH SUPERUSER;" not in filtered:
    raise SystemExit("existing role ALTER statement was filtered unexpectedly")
if "\\restrict TOKEN" not in filtered or "\\unrestrict TOKEN" not in filtered:
    raise SystemExit("psql restrict markers were not preserved")
PY

"$PROVIDER" --help >/dev/null
"$PROVIDER" plan --current-major 18 --target-major 19 > "$TMP/plan.json"
python3 - "$TMP/plan.json" <<'PY'
import json
import sys

doc = json.load(open(sys.argv[1], encoding="utf-8"))
assert doc["schema"] == "supacloud.postgres-major-upgrade-executor.v1"
assert doc["executor"] == "supacloud-postgres-major-upgrade-docker-provider"
assert doc["measured"] is False
assert doc["execute_supported"] is True
assert "compose-file-missing" in doc["blockers"]
PY

set +e
"$PROVIDER" bogus >/dev/null 2>&1
code=$?
set -e
[[ "$code" -eq 2 ]] || fail "invalid action exit ${code}, expected 2"

if docker compose version >/dev/null 2>&1; then
  mkdir -p "$TMP/project"
  cat > "$TMP/project/docker-compose.yml" <<'EOF'
services:
  postgres:
    image: postgres:18-bookworm
    volumes:
      - postgres-data:/var/lib/postgresql
volumes:
  postgres-data:
EOF
  SUPACLOUD_DOCKER_COMPOSE_FILE="$TMP/project/docker-compose.yml" \
    "$PROVIDER" plan --current-major 18 --target-major 19 > "$TMP/plan-compose.json"
  python3 - "$TMP/plan-compose.json" <<'PY'
import json
import sys

doc = json.load(open(sys.argv[1], encoding="utf-8"))
assert doc["measured"] is False
assert "postgres-service-not-running" in doc["blockers"]
assert doc["target_major"] == 19
PY
fi

grep -q 'cp -rf "${SCRIPT_DIR}/scripts/lib/"\*' "$ROOT/install.sh" \
  || fail "installer does not copy scripts/lib"
for file in \
  "$ROOT/docker/dev/Dockerfile" \
  "$ROOT/docker/self-host/management-api.Dockerfile" \
  "$ROOT/packages/management-api/Dockerfile" \
  "$ROOT/podman/self-host/management-api.Containerfile"; do
  grep -q 'postgres_major_upgrade_docker_provider.sh' "$file" \
    || fail "missing Docker provider copy in $file"
  grep -q 'postgres_major_upgrade_evidence.sh' "$file" \
    || fail "missing evidence library copy in $file"
done

OVERRIDE="$ROOT/docker/self-host/docker-compose.major-upgrade.yml"
grep -q 'INSTALL_DOCKER_PROVIDER: "true"' "$OVERRIDE" \
  || fail "major-upgrade override does not enable the provider build arg"
grep -q '/opt/supacloud/scripts/lib/postgres_major_upgrade_docker_provider.sh' "$OVERRIDE" \
  || fail "major-upgrade override does not configure the Docker provider"
grep -q '/var/run/docker.sock:/var/run/docker.sock' "$OVERRIDE" \
  || fail "major-upgrade override does not mount the Docker socket"
grep -q 'SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_HOST_FILE' "$OVERRIDE" \
  || fail "major-upgrade override does not mount the evidence receipt"
grep -q 'ARG INSTALL_DOCKER_PROVIDER' "$ROOT/docker/self-host/management-api.Dockerfile" \
  || fail "management image has no opt-in provider build arg"

if docker compose version >/dev/null 2>&1; then
  SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_HOST_FILE="$TMP/evidence.json" \
  SUPACLOUD_PG_UPGRADE_BACKUP_DIR="$TMP/pg-upgrade-backups" \
  POSTGRES_PASSWORD=test \
  MASTER_TOKEN=test \
  JWT_SECRET=test \
  SECRETS_ENCRYPTION_KEY=test \
  DASHBOARD_PASSWORD=test \
    docker compose --project-directory "$ROOT/docker/self-host" \
      -f "$ROOT/docker/self-host/docker-compose.yml" \
      -f "$OVERRIDE" config --quiet
fi

printf 'ok\n'
