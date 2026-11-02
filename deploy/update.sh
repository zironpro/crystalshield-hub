#!/usr/bin/env bash
# Run ON the Crystal Shield server after pushing to GitHub: pulls the latest code and rebuilds.
# Data in the hub-data volume is kept.   cd /opt/crystalshield-hub && ./deploy/update.sh
set -euo pipefail
cd "$(dirname "$0")/.."
test -f .env || { echo "Missing .env — see deploy/README.md"; exit 1; }
git pull --ff-only
docker compose -f deploy/docker-compose.yml up -d --build --remove-orphans
docker image prune -f >/dev/null
for i in $(seq 1 30); do
  if docker compose -f deploy/docker-compose.yml exec -T hub wget -qO- http://127.0.0.1:4200/api/health >/dev/null 2>&1; then echo "✓ Crystal Shield Hub is up"; exit 0; fi
  sleep 2
done
echo "⚠ The hub did not answer — check: docker compose -f deploy/docker-compose.yml logs --tail 100 hub"; exit 1
