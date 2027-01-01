#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HEALTH_CHECK="${SCRIPT_DIR}/health_check.sh"

tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

stub_dir="${tmp_dir}/bin"
mkdir -p "$stub_dir"

cat >"${stub_dir}/pg_isready" <<'EOF'
#!/bin/bash
exit 0
EOF

cat >"${stub_dir}/ss" <<'EOF'
#!/bin/bash
cat <<'OUT'
State  Recv-Q Send-Q Local Address:Port Peer Address:Port
LISTEN 0      128          0.0.0.0:80        0.0.0.0:*
LISTEN 0      128          0.0.0.0:443       0.0.0.0:*
LISTEN 0      128        127.0.0.1:9010      0.0.0.0:*
LISTEN 0      128        127.0.0.1:4000      0.0.0.0:*
OUT
EOF

cat >"${stub_dir}/systemctl" <<'EOF'
#!/bin/bash
cmd="${1:-}"
shift || true
case "$cmd" in
    cat)
        if [[ "${1:-}" == "supacloud-ferriskey.service" && "${MOCK_FK_INSTALLED:-0}" == "1" ]]; then
            exit 0
        fi
        exit 1
        ;;
    is-active)
        if [[ "${1:-}" == "--quiet" ]]; then
            shift
        fi
        if [[ "${1:-}" == "supacloud-ferriskey.service" && "${MOCK_FK_ACTIVE:-0}" == "1" ]]; then
            exit 0
        fi
        exit 3
        ;;
    list-units)
        if [[ "${MOCK_GOTRUE_COUNT:-0}" -gt 0 ]]; then
            for i in $(seq 1 "$MOCK_GOTRUE_COUNT"); do
                echo "supacloud-gotrue@proj${i}.service loaded active running GoTrue"
            done
        fi
        exit 0
        ;;
    *)
        exit 1
        ;;
esac
EOF

cat >"${stub_dir}/curl" <<'EOF'
#!/bin/bash
write_code=false
url=""
while [[ "$#" -gt 0 ]]; do
    case "$1" in
        -w)
            shift
            [[ "${1:-}" == "%{http_code}" ]] && write_code=true
            ;;
        -o|--max-time)
            shift
            ;;
        -*)
            ;;
        *)
            url="$1"
            ;;
    esac
    shift || true
done

code="200"
case "$url" in
    */health/ready)
        code="${MOCK_FK_READY_CODE:-404}"
        ;;
    */health)
        if [[ "$url" == *"3333"* || "$url" == *"4444"* ]]; then
            code="${MOCK_FK_HEALTH_CODE:-404}"
        else
            code="200"
        fi
        ;;
    *)
        code="200"
        ;;
esac

if [[ "$write_code" == true ]]; then
    printf '%s' "$code"
    [[ "$code" == "000" ]] && exit 7
    exit 0
fi

[[ "$code" =~ ^2[0-9][0-9]$ ]]
EOF

chmod +x "${stub_dir}/pg_isready" "${stub_dir}/ss" "${stub_dir}/systemctl" "${stub_dir}/curl"

assert_contains() {
    local haystack="$1"
    local needle="$2"
    local label="$3"
    if ! grep -Fq "$needle" <<<"$haystack"; then
        echo "FAIL [${label}]: expected output to contain: ${needle}" >&2
        echo "--- output ---" >&2
        echo "$haystack" >&2
        exit 1
    fi
}

assert_not_contains() {
    local haystack="$1"
    local needle="$2"
    local label="$3"
    if grep -Fq "$needle" <<<"$haystack"; then
        echo "FAIL [${label}]: expected output NOT to contain: ${needle}" >&2
        echo "--- output ---" >&2
        echo "$haystack" >&2
        exit 1
    fi
}

# 场景 1: FerrisKey 已安装且运行，/health/ready 返回 200 而 /health 返回 404
env_file="${tmp_dir}/ferriskey.env"
cat >"$env_file" <<'EOF'
export PORT="4444"
SERVER_ROOT_PATH="/iam/"
EOF

set +e
out=$(PATH="${stub_dir}:${PATH}" \
    SUPACLOUD_FERRISKEY_ENV_FILE="$env_file" \
    MOCK_FK_INSTALLED=1 \
    MOCK_FK_ACTIVE=1 \
    MOCK_FK_READY_CODE=200 \
    MOCK_FK_HEALTH_CODE=404 \
    MOCK_GOTRUE_COUNT=0 \
    bash "$HEALTH_CHECK" 2>&1)
rc=$?
set -e
if [[ "$rc" -ne 0 ]]; then
    echo "FAIL [scenario 1]: expected exit 0, got $rc" >&2
    echo "$out" >&2
    exit 1
fi
assert_contains "$out" "✓" "scenario 1"
assert_contains "$out" "FerrisKey Auth (http://127.0.0.1:4444)" "scenario 1"
assert_contains "$out" "FerrisKey multi-realm mode" "scenario 1"
assert_contains "$out" "Check complete" "scenario 1"

# 场景 2: FerrisKey 已安装但 /health/ready 返回 503 -> 仍打印 Check complete 且最终退出非 0
set +e
out=$(PATH="${stub_dir}:${PATH}" \
    SUPACLOUD_FERRISKEY_ENV_FILE="${tmp_dir}/missing.env" \
    MOCK_FK_INSTALLED=1 \
    MOCK_FK_ACTIVE=1 \
    MOCK_FK_READY_CODE=503 \
    MOCK_FK_HEALTH_CODE=200 \
    MOCK_GOTRUE_COUNT=0 \
    bash "$HEALTH_CHECK" 2>&1)
rc=$?
set -e
if [[ "$rc" -eq 0 ]]; then
    echo "FAIL [scenario 2]: expected non-zero exit when /health/ready returns 503" >&2
    echo "$out" >&2
    exit 1
fi
assert_contains "$out" "✗" "scenario 2"
assert_contains "$out" "FerrisKey Auth (http://127.0.0.1:3333)" "scenario 2"
assert_contains "$out" "Check complete" "scenario 2"

# 场景 3: FerrisKey 未安装，存在 1 个运行中的 legacy GoTrue -> 退出 0 并提示 rollback/compat mode
set +e
out=$(PATH="${stub_dir}:${PATH}" \
    SUPACLOUD_FERRISKEY_ENV_FILE="${tmp_dir}/missing.env" \
    MOCK_FK_INSTALLED=0 \
    MOCK_FK_ACTIVE=0 \
    MOCK_FK_READY_CODE=000 \
    MOCK_GOTRUE_COUNT=1 \
    bash "$HEALTH_CHECK" 2>&1)
rc=$?
set -e
if [[ "$rc" -ne 0 ]]; then
    echo "FAIL [scenario 3]: expected exit 0, got $rc" >&2
    echo "$out" >&2
    exit 1
fi
assert_contains "$out" "rollback/compat mode" "scenario 3"
assert_not_contains "$out" "FerrisKey multi-realm mode" "scenario 3"
assert_contains "$out" "Check complete" "scenario 3"

# 场景 4: FerrisKey 和 GoTrue 均未安装/运行 -> 不误报 FerrisKey multi-realm mode
set +e
out=$(PATH="${stub_dir}:${PATH}" \
    SUPACLOUD_FERRISKEY_ENV_FILE="${tmp_dir}/missing.env" \
    MOCK_FK_INSTALLED=0 \
    MOCK_FK_ACTIVE=0 \
    MOCK_FK_READY_CODE=000 \
    MOCK_GOTRUE_COUNT=0 \
    bash "$HEALTH_CHECK" 2>&1)
rc=$?
set -e
if [[ "$rc" -ne 0 ]]; then
    echo "FAIL [scenario 4]: expected exit 0, got $rc" >&2
    echo "$out" >&2
    exit 1
fi
assert_contains "$out" "No active auth runtimes detected" "scenario 4"
assert_not_contains "$out" "FerrisKey multi-realm mode" "scenario 4"
assert_contains "$out" "Check complete" "scenario 4"

echo "health_check.test.sh: all 4 scenarios passed"
