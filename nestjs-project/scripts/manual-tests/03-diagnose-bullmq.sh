#!/usr/bin/env bash
# 03-diagnose-bullmq.sh
# Inspects the BullMQ queue state in Redis and optionally drains pending jobs
# with a pure BullMQ worker that bypasses the NestJS consumer entirely.
#
# Usage:
#   ./03-diagnose-bullmq.sh           # only inspect queue state
#   ./03-diagnose-bullmq.sh --drain   # inspect + drain pending jobs

set -euo pipefail

QUEUE="video-processing"
PREFIX="bull:${QUEUE}"
DRAIN=false

if [[ "${1:-}" == "--drain" ]]; then
  DRAIN=true
fi

echo "==> BullMQ queue diagnostics for '${QUEUE}'"

# ---------------------------------------------------------------------------
# Queue state from Redis (BullMQ default key prefix is "bull:")
# ---------------------------------------------------------------------------
echo "    Redis key counts:"
for key in wait active; do
  count=$(docker compose exec redis redis-cli LLEN "${PREFIX}:${key}" 2>/dev/null | tr -d '\r' || echo "ERR")
  echo "      ${PREFIX}:${key} (list) = ${count}"
done
for key in completed failed delayed; do
  count=$(docker compose exec redis redis-cli ZCARD "${PREFIX}:${key}" 2>/dev/null | tr -d '\r' || echo "ERR")
  echo "      ${PREFIX}:${key} (sorted set) = ${count}"
done

echo "    Raw Redis keys matching ${PREFIX}:*"
docker compose exec redis redis-cli --scan --pattern "${PREFIX}:*" 2>/dev/null | sed 's/^/      /' || true

# ---------------------------------------------------------------------------
# Optional: drain pending jobs with a pure BullMQ worker
# ---------------------------------------------------------------------------
if [[ "${DRAIN}" == "true" ]]; then
  echo "==> Draining pending jobs with a pure BullMQ Worker..."
  docker compose exec nestjs-api node /home/node/app/scripts/manual-tests/drain-bullmq-worker.js
fi

echo "==> Diagnostics complete"
