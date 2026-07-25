#!/usr/bin/env bash
# 02-run-full-video-flow.sh
# End-to-end manual verification of the Phase 03 video upload/processing flow.
#
# The script creates a fresh user, confirms the e-mail via Mailpit, logs in,
# creates a video draft, uploads the test MP4 directly to MinIO, confirms the
# upload, waits for worker processing and finally exercises the public read
# endpoints.

set -euo pipefail

API_URL="${API_URL:-http://localhost:3000}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
VIDEO_PATH="/tmp/test-video.mp4"
CONTAINER="nestjs-api"

PYTHON_BIN="$(command -v python3 || command -v python || true)"
if [[ -z "${PYTHON_BIN}" ]]; then
  echo "ERROR: python3/python is required for JSON parsing." >&2
  exit 1
fi

json_get() {
  local key="$1"
  "${PYTHON_BIN}" -c "import json,sys; print(json.load(sys.stdin)[${key}])"
}

api_curl() {
  # Usage: api_curl METHOD PATH [extra curl args ...]
  local method="$1"
  local path="$2"
  shift 2
  curl -sS --connect-timeout 10 --max-time 30 -X "${method}" \
    -H 'Accept: application/json' \
    -H 'Content-Type: application/json' \
    "$@" \
    "${API_URL}${path}"
}

wait_for_confirmation_email() {
  local email="$1"
  local attempts=30
  local id=""

  echo "    Waiting for confirmation e-mail to arrive in Mailpit..." >&2
  for ((i = 1; i <= attempts; i++)); do
    id=$(curl -sS --connect-timeout 5 --max-time 10 "${MAILPIT_URL}/api/v1/messages" | \
      "${PYTHON_BIN}" -c "
import json, sys, re
data = json.load(sys.stdin)
messages = data.get('messages', [])
# Prefer a message whose To list contains our e-mail, otherwise take the newest.
for m in reversed(messages):
    to_addrs = [t.get('Address', '') for t in m.get('To', [])]
    if '${email}' in to_addrs:
        print(m.get('ID'))
        sys.exit(0)
if messages:
    print(messages[-1].get('ID'))
" 2>/dev/null || true)

    if [[ -n "${id}" ]]; then
      break
    fi
    sleep 1
  done

  if [[ -z "${id}" ]]; then
    echo "ERROR: no e-mail found in Mailpit after ${attempts}s" >&2
    exit 1
  fi

  curl -sS --connect-timeout 5 --max-time 10 "${MAILPIT_URL}/api/v1/message/${id}" | \
    "${PYTHON_BIN}" -c "
import json, sys, re
m = json.load(sys.stdin)
text = (m.get('HTML') or '') + ' ' + (m.get('Text') or '')
match = re.search(r'confirm-email\?token=([A-Za-z0-9._\-]+)', text)
if match:
    print(match.group(1))
else:
    sys.exit(1)
"
}

echo "==> StreamTube Phase 03 — Full video flow manual test"
echo "    API:     ${API_URL}"
echo "    Mailpit: ${MAILPIT_URL}"

# ---------------------------------------------------------------------------
# 0. Pre-flight checks
# ---------------------------------------------------------------------------
echo "==> Checking API health..."
API_HEALTH=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "${API_URL}")
if [[ "${API_HEALTH}" != "200" ]]; then
  echo "ERROR: API at ${API_URL} returned HTTP ${API_HEALTH}. Is the server running?" >&2
  exit 1
fi
echo "    API is healthy (HTTP ${API_HEALTH})"

echo "==> Checking MinIO connectivity from container..."
MINIO_HEALTH=$(docker compose exec "${CONTAINER}" curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 http://minio:9000/minio/health/live 2>/dev/null || echo "000")
if [[ "${MINIO_HEALTH}" != "200" ]]; then
  echo "ERROR: MinIO health-check returned HTTP ${MINIO_HEALTH} from inside ${CONTAINER}" >&2
  exit 1
fi
echo "    MinIO is reachable from ${CONTAINER} (HTTP ${MINIO_HEALTH})"

# ---------------------------------------------------------------------------
# 1. Verify the test video exists
# ---------------------------------------------------------------------------
if ! docker compose exec "${CONTAINER}" test -f "${VIDEO_PATH}"; then
  echo "ERROR: ${VIDEO_PATH} not found inside ${CONTAINER}. Run 01-generate-test-video.sh first." >&2
  exit 1
fi

FILE_SIZE=$(docker compose exec "${CONTAINER}" stat -c%s "${VIDEO_PATH}")
echo "==> Test video size: ${FILE_SIZE} bytes"

# ---------------------------------------------------------------------------
# 2. Register a fresh user
# ---------------------------------------------------------------------------
EMAIL="test-$(date +%s)-${RANDOM}@streamtube.local"
PASSWORD="Str0ngP@ss!"
echo "==> Registering user ${EMAIL}..."

REGISTER_RESPONSE=$(api_curl POST /auth/register -d "$("${PYTHON_BIN}" -c "
import json
print(json.dumps({'email': '${EMAIL}', 'password': '${PASSWORD}'}))
")")
echo "    ${REGISTER_RESPONSE}"

# ---------------------------------------------------------------------------
# 3. Confirm e-mail using the token from Mailpit
# ---------------------------------------------------------------------------
echo "==> Extracting confirmation token from Mailpit..."
CONFIRM_TOKEN=$(wait_for_confirmation_email "${EMAIL}" | tr -d '\n\r')
echo "    Token obtained"

CONFIRM_TOKEN=$(echo "${CONFIRM_TOKEN}" | tr -d '\n\r')

echo "==> Confirming e-mail..."
CONFIRM_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' \
  --connect-timeout 5 --max-time 10 \
  "${API_URL}/auth/confirm-email?token=${CONFIRM_TOKEN}")
if [[ "${CONFIRM_STATUS}" != "204" ]]; then
  echo "ERROR: confirm-email returned HTTP ${CONFIRM_STATUS}" >&2
  exit 1
fi
echo "    E-mail confirmed (HTTP 204)"

# ---------------------------------------------------------------------------
# 4. Log in
# ---------------------------------------------------------------------------
echo "==> Logging in..."
LOGIN_RESPONSE=$(api_curl POST /auth/login -d "$("${PYTHON_BIN}" -c "
import json
print(json.dumps({'email': '${EMAIL}', 'password': '${PASSWORD}'}))
")")
ACCESS_TOKEN=$(echo "${LOGIN_RESPONSE}" | json_get "'access_token'" | tr -d '\n\r')
echo "    Access token obtained"

# ---------------------------------------------------------------------------
# 5. Create video draft
# ---------------------------------------------------------------------------
echo "==> Creating video draft..."
DRAFT_RESPONSE=$(api_curl POST /api/videos \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -d "$("${PYTHON_BIN}" -c "
import json
print(json.dumps({'title': 'Manual test video', 'fileSize': ${FILE_SIZE}, 'mimeType': 'video/mp4'}))
")")
echo "    ${DRAFT_RESPONSE}"

SLUG=$(echo "${DRAFT_RESPONSE}" | json_get "'slug'")
UPLOAD_URL=$(echo "${DRAFT_RESPONSE}" | json_get "'uploadUrl'")
echo "    slug=${SLUG}"

# ---------------------------------------------------------------------------
# 6. Upload the file directly to MinIO using the presigned PUT URL
# ---------------------------------------------------------------------------
echo "==> Uploading video to object storage..."
UPLOAD_STATUS=$(docker compose exec "${CONTAINER}" \
  curl -sS -o /dev/null -w '%{http_code}' \
  --connect-timeout 10 --max-time 120 \
  -X PUT -T "${VIDEO_PATH}" \
  "${UPLOAD_URL}")
if [[ "${UPLOAD_STATUS}" != "200" ]]; then
  echo "ERROR: direct upload returned HTTP ${UPLOAD_STATUS}" >&2
  exit 1
fi
echo "    Upload successful (HTTP ${UPLOAD_STATUS})"

# ---------------------------------------------------------------------------
# 7. Confirm upload and enqueue processing
# ---------------------------------------------------------------------------
echo "==> Confirming upload and enqueuing processing job..."
CONFIRM_UPLOAD_RESPONSE=$(api_curl POST "/api/videos/${SLUG}/confirm-upload" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}")
echo "    ${CONFIRM_UPLOAD_RESPONSE}"

# ---------------------------------------------------------------------------
# 8. Poll until the video is ready (or failed)
# ---------------------------------------------------------------------------
echo "==> Polling video status..."
MAX_ATTEMPTS=60
STATUS=""
for ((i = 1; i <= MAX_ATTEMPTS; i++)); do
  METADATA=$(api_curl GET "/api/videos/${SLUG}" 2>/dev/null || true)
  STATUS=$(echo "${METADATA}" | "${PYTHON_BIN}" -c "
import json, sys
try:
    print(json.load(sys.stdin).get('status', ''))
except Exception:
    print('')
" 2>/dev/null || true)
  STATUS=$(echo "${STATUS}" | tr -d '\n\r')

  if [[ -n "${STATUS}" ]]; then
    echo "    [${i}/${MAX_ATTEMPTS}] status=${STATUS}"
  else
    echo "    [${i}/${MAX_ATTEMPTS}] not ready yet, waiting..."
  fi

  if [[ "${STATUS}" == "ready" ]]; then
    echo "==> Video is ready"
    echo "    Metadata: ${METADATA}"
    break
  fi

  if [[ "${STATUS}" == "failed" ]]; then
    echo "ERROR: video processing failed" >&2
    echo "    Metadata: ${METADATA}" >&2
    exit 1
  fi

  if [[ "${i}" == "${MAX_ATTEMPTS}" ]]; then
    echo "ERROR: video did not reach 'ready' within the polling window" >&2
    echo "    Last metadata: ${METADATA}" >&2
    echo "    Run ./03-diagnose-bullmq.sh to inspect the queue state." >&2
    exit 1
  fi

  sleep 2
done

# ---------------------------------------------------------------------------
# 9. Exercise public read endpoints
# ---------------------------------------------------------------------------
echo "==> Testing public endpoints (expect HTTP 302 redirect to presigned URLs)..."

STREAM_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "${API_URL}/api/videos/${SLUG}/stream")
if [[ "${STREAM_STATUS}" == "302" ]]; then
  echo "    stream: HTTP ${STREAM_STATUS} (redirect OK)"
else
  echo "    stream: HTTP ${STREAM_STATUS} (unexpected)" >&2
fi

DOWNLOAD_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "${API_URL}/api/videos/${SLUG}/download")
if [[ "${DOWNLOAD_STATUS}" == "302" ]]; then
  echo "    download: HTTP ${DOWNLOAD_STATUS} (redirect OK)"
else
  echo "    download: HTTP ${DOWNLOAD_STATUS} (unexpected)" >&2
fi

THUMBNAIL_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "${API_URL}/api/videos/${SLUG}/thumbnail")
if [[ "${THUMBNAIL_STATUS}" == "302" ]]; then
  echo "    thumbnail: HTTP ${THUMBNAIL_STATUS} (redirect OK)"
else
  echo "    thumbnail: HTTP ${THUMBNAIL_STATUS} (unexpected)" >&2
fi

echo "==> Full video flow completed successfully for slug=${SLUG}"
