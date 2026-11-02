#!/usr/bin/env bash
# Manage Crystal Shield Hub on its own VPS from this computer.
#   deploy/server.sh setup            first time: Docker, firewall, folders
#   deploy/server.sh push             upload the code and (re)build — data is kept
#   deploy/server.sh restore FILE.db  replace the live database with FILE.db (a backup is taken first)
#   deploy/server.sh backup           download a fresh copy of the live database to ./backups-from-server/
#   deploy/server.sh logs             last 100 log lines
# Settings: CS_HOST (IP or name), CS_USER (default root), CS_KEY (default ~/.ssh/crystalshield_vps)
set -euo pipefail
HOST="${CS_HOST:?Set CS_HOST to the server IP, e.g. CS_HOST=1.2.3.4}"
USER_="${CS_USER:-root}"
KEY="${CS_KEY:-$HOME/.ssh/crystalshield_vps}"
DIR=/opt/crystalshield-hub
SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes -o ConnectTimeout=15 "$USER_@$HOST")
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COMPOSE="docker compose -f $DIR/deploy/docker-compose.yml"
SUDO=""; [ "$USER_" != root ] && SUDO="sudo"

case "${1:-}" in
  setup)
    "${SSH[@]}" "set -e
      if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | $SUDO sh; fi
      $SUDO mkdir -p $DIR && $SUDO chown \$(id -u):\$(id -g) $DIR
      if command -v ufw >/dev/null; then $SUDO ufw allow 22/tcp >/dev/null; $SUDO ufw allow 80/tcp >/dev/null; $SUDO ufw allow 443 >/dev/null; fi
      docker --version; docker compose version"
    echo "✓ Server ready. Next: create $DIR/.env (see deploy/README.md), then: deploy/server.sh push" ;;
  push)
    rsync -az --delete -e "ssh -i $KEY -o IdentitiesOnly=yes" \
      --exclude node_modules --exclude data --exclude data-dev --exclude .git --exclude .claude --exclude backups-from-server --exclude .env \
      "$ROOT/" "$USER_@$HOST:$DIR/"
    "${SSH[@]}" "set -e; test -f $DIR/.env || { echo 'Missing $DIR/.env — see deploy/README.md'; exit 1; }
      $SUDO $COMPOSE up -d --build --remove-orphans && $SUDO docker image prune -f >/dev/null
      for i in \$(seq 1 30); do $SUDO $COMPOSE exec -T hub wget -qO- http://127.0.0.1:4200/api/health 2>/dev/null && break; sleep 2; done; echo"
    echo "✓ Deployed" ;;
  restore)
    FILE="${2:?Give the .db file to restore}"
    scp -i "$KEY" -o IdentitiesOnly=yes "$FILE" "$USER_@$HOST:$DIR/restore.db"
    "${SSH[@]}" "set -e
      $SUDO $COMPOSE stop hub
      $SUDO docker run --rm -v crystalshield_hub-data:/data -v $DIR:/in alpine sh -c 'set -e; mkdir -p /data/backups; T=\$(date +%Y%m%d-%H%M%S); for f in /data/hub.db /data/hub.db-wal /data/hub.db-shm; do [ -f \$f ] && mv \$f /data/backups/before-restore-\$T-\$(basename \$f) || true; done; cp /in/restore.db /data/hub.db'
      rm -f $DIR/restore.db
      $SUDO $COMPOSE start hub"
    echo "✓ Restored $FILE (the previous database was moved to /app/data/backups/before-restore-*)" ;;
  backup)
    mkdir -p "$ROOT/backups-from-server"
    NAME="hub-$(date +%Y%m%d-%H%M%S).db"
    "${SSH[@]}" "set -e; $SUDO $COMPOSE exec -T hub node scripts/snapshot.js /app/data/backups/$NAME >&2; $SUDO $COMPOSE exec -T hub cat /app/data/backups/$NAME" > "$ROOT/backups-from-server/$NAME"
    echo "✓ Saved backups-from-server/$NAME ($(du -h "$ROOT/backups-from-server/$NAME" | cut -f1))" ;;
  logs)
    "${SSH[@]}" "$SUDO $COMPOSE logs --tail 100 hub" ;;
  *) sed -n '2,8p' "$0"; exit 1 ;;
esac
