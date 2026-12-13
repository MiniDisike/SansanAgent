#!/usr/bin/env bash
set -euo pipefail
HOME_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$HOME_DIR/runtime"
npm install --omit=dev
for d in occupancy task-warden roles; do
  (cd "$HOME_DIR/product/$d" && npm install --omit=dev)
done
echo "Setup done. Run ./sansan.sh to start SansanCodeAgent."
