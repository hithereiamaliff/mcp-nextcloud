#!/usr/bin/env bash
# Zero-downtime (blue-green) deploy of the Nextcloud MCP server.
#
# docker-compose.yml runs two copies of the app, app-blue and app-green, behind a
# small nginx proxy on host port 8085 (where the host's nginx sends traffic).
# This script:
#   1. builds the new version for the idle color and starts it next to the live one,
#   2. waits until it is healthy, while the live version keeps serving,
#   3. points the proxy at it with a graceful nginx reload (open requests finish),
#   4. checks that requests now reach the new color, and
#   5. stops the old color, which finishes its in-flight requests before exiting.
# If a step fails, traffic stays on (or goes back to) the old version and the
# script exits with an error.
#
# Usage: bash deploy/deploy.sh   (first start and every update)
set -euo pipefail
cd "$(dirname "$0")/.."

BACKEND_FILE=deploy/proxy/active/backend.conf
PROXY=mcp-nextcloud-proxy
# Before blue-green deploys, a single container with this name served port 8085.
LEGACY=mcp-nextcloud
# That container is no longer in docker-compose.yml; don't warn about it.
export COMPOSE_IGNORE_ORPHANS=1

log() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }

container() { echo "mcp-nextcloud-$1"; }   # container name of a color

is_running() {   # is_running <container>
  [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]
}

# serves <container> <color>: the container answers /health as that color.
serves() {
  local body
  body=$(docker exec "$1" wget -q -O - http://127.0.0.1:8080/health 2>/dev/null) || return 1
  [[ "$body" == *"\"color\":\"$2\""* ]]
}

wait_until() {   # wait_until <seconds> <command> [args...]
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    if [ "$SECONDS" -ge "$deadline" ]; then return 1; fi
    sleep 1
  done
}

# point_proxy_at <color>: record the live color and reload nginx if it is running.
# If nginx rejects its configuration, the previous file is put back and nginx keeps
# running with its current configuration.
point_proxy_at() {
  local previous=""
  if [ -f "$BACKEND_FILE" ]; then previous=$(cat "$BACKEND_FILE"); fi
  printf 'set $mcp_backend app-%s:8080;\n' "$1" > "$BACKEND_FILE.tmp"
  mv "$BACKEND_FILE.tmp" "$BACKEND_FILE"
  if is_running "$PROXY" && ! { docker exec "$PROXY" nginx -t -q && docker exec "$PROXY" nginx -s reload; }; then
    if [ -n "$previous" ]; then printf '%s\n' "$previous" > "$BACKEND_FILE"; else rm -f "$BACKEND_FILE"; fi
    return 1
  fi
}

# 1. Which color is live? Without backend.conf the proxy uses app-blue.
live=blue
if [ -f "$BACKEND_FILE" ]; then
  live=$(grep -oE 'app-(blue|green)' "$BACKEND_FILE" | head -n 1 | cut -d- -f2 || true)
fi
if [ -z "$live" ] || ! is_running "$(container "$live")"; then
  live=""
fi
if [ "$live" = blue ]; then next=green; else next=blue; fi
log "Live color: ${live:-none}. Deploying the new version as app-$next."

# 2. Build and start the new version next to the live one.
docker compose build "app-$next"
docker compose up -d --no-deps "app-$next"
if ! wait_until 120 serves "$(container "$next")" "$next"; then
  log "app-$next did not become healthy. The live version keeps serving."
  docker compose logs --tail 50 "app-$next" || true
  docker compose stop "app-$next" || true
  exit 1
fi
log "app-$next is healthy."
# Analytics live in a shared volume that older images left owned by root, so the
# app (user mcp) could not save them. Make sure it can.
docker exec -u root "$(container "$next")" chown -R mcp:nodejs /app/data || true

# 3. Switch the proxy to the new color.
if ! point_proxy_at "$next"; then
  log "nginx rejected its configuration (see above). The live version keeps serving."
  docker compose stop "app-$next" || true
  exit 1
fi
if ! is_running "$PROXY"; then
  # First start of the proxy. On the first blue-green deploy, the old single
  # container still holds port 8085. It is replaced here, which pauses traffic
  # for about a second, once.
  # Download the proxy image first, so the pause doesn't include the download.
  docker compose pull -q proxy
  legacy_was_running=false
  if is_running "$LEGACY"; then
    log "Replacing the old single container ($LEGACY) with the proxy..."
    docker stop "$LEGACY" > /dev/null
    legacy_was_running=true
  fi
  if ! docker compose up -d --no-deps proxy || ! wait_until 30 serves "$PROXY" "$next"; then
    log "The proxy did not start."
    docker compose logs --tail 50 proxy || true
    if [ "$legacy_was_running" = true ]; then
      log "Restarting $LEGACY."
      docker compose rm -s -f proxy > /dev/null 2>&1 || true
      docker start "$LEGACY" > /dev/null
      docker compose stop "app-$next" || true
    fi
    exit 1
  fi
fi

# 4. Check that requests now reach the new color.
if ! wait_until 30 serves "$PROXY" "$next"; then
  log "Requests are not reaching app-$next."
  if [ -n "$live" ]; then
    log "Switching back to app-$live."
    point_proxy_at "$live" || true
    docker compose stop "app-$next" || true
  fi
  exit 1
fi
log "Traffic is now on app-$next."

# The old single container is no longer needed once the proxy serves traffic.
if docker inspect "$LEGACY" > /dev/null 2>&1 && ! is_running "$LEGACY"; then
  legacy_image=$(docker inspect -f '{{.Image}}' "$LEGACY")
  docker rm "$LEGACY" > /dev/null
  docker rmi "$legacy_image" > /dev/null 2>&1 || true
  log "Removed the old single container ($LEGACY)."
fi

# 5. Stop the old color. It finishes its in-flight requests first (up to 60 s).
if [ -n "$live" ]; then
  sleep 2   # let nginx's previous worker processes hand over their last requests
  docker compose stop "app-$live"
  log "Stopped app-$live."
fi
log "Deployment completed."
