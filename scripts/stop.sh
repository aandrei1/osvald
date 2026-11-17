#!/usr/bin/env bash
# Oprește tot ce pornește deploy.sh: stack Docker (inclusiv worker) + procese dev locale.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

# Frontend-ul (Vite) și backend/worker-ul local, dacă rulează pe host.
pids="$(pgrep -f "$root/packages/(frontend|backend)/node_modules/.*(vite|tsx)" || true)"
if [ -n "$pids" ]; then
  echo "Opresc procesele dev locale: $(echo $pids)"
  kill $pids
fi

docker compose --profile worker down --remove-orphans
