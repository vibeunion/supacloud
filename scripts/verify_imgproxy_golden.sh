#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_DIR="${ROOT_DIR}/packages/management-api"

LIVE_MODE=0
UPDATE_MODE=0
for arg in "$@"; do
  case "$arg" in
    --live)
      LIVE_MODE=1
      ;;
    --update)
      UPDATE_MODE=1
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--live] [--update]" >&2
      exit 1
      ;;
  esac
done

CONTAINER_NAME=""
cleanup() {
  if [[ -n "$CONTAINER_NAME" ]]; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

cd "$API_DIR"

if [[ "$UPDATE_MODE" -eq 1 ]]; then
  echo "[golden] Updating golden baseline fixture..."
  UPDATE_IMGPROXY_GOLDEN=1 bun test tests/unit/imgproxy-golden.test.ts
  exit 0
fi

if [[ "$LIVE_MODE" -eq 1 ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "docker is required for --live differential imgproxy verification" >&2
    exit 1
  fi
  IMGPROXY_DOCKER_IMAGE="${IMGPROXY_DOCKER_IMAGE:-darthsim/imgproxy:latest}"
  CONTAINER_NAME="supacloud-imgproxy-golden-$$"
  docker run -d --rm \
    --name "$CONTAINER_NAME" \
    -p 127.0.0.1::8080 \
    -e IMGPROXY_KEY=736563726574 \
    -e IMGPROXY_SALT=68656C6C6F \
    -e IMGPROXY_ENABLE_AVIF_DETECTION=true \
    -e IMGPROXY_ENABLE_WEBP_DETECTION=true \
    "$IMGPROXY_DOCKER_IMAGE" >/dev/null

  PORT="$(docker port "$CONTAINER_NAME" 8080/tcp | head -n1 | awk -F: '{print $NF}')"
  REFERENCE_URL="http://127.0.0.1:${PORT}"
  echo "[golden] Waiting for reference imgproxy at ${REFERENCE_URL}..."
  for _ in $(seq 1 30); do
    if curl -fsS "${REFERENCE_URL}/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done

  echo "[golden] Running differential pixel suite against ${REFERENCE_URL}..."
  IMGPROXY_REFERENCE_URL="$REFERENCE_URL" bun test tests/unit/imgproxy-golden.test.ts
  exit 0
fi

echo "[golden] Running offline imgproxy golden pixel comparison suite..."
bun test tests/unit/imgproxy-golden.test.ts
