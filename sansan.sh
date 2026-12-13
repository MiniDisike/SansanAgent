#!/usr/bin/env bash
set -euo pipefail
export SANSAN_HOME="$(cd "$(dirname "$0")" && pwd)"
export OPENCLAW_STATE_DIR="${OPENCLAW_STATE_DIR:-$SANSAN_HOME/state}"
cd "$SANSAN_HOME"
if ! command -v node >/dev/null; then
  echo "SansanCodeAgent needs Node.js 24.16+ (24.x) or 26.1+."
  exit 1
fi
if [[ ! -d "$SANSAN_HOME/runtime/node_modules" ]]; then
  echo "First run: installing SansanCodeAgent runtime dependencies..."
  "$SANSAN_HOME/setup.sh"
fi
echo "Opening SansanCodeAgent (not a separate 龙虾 install)."
echo "UI: http://127.0.0.1:18789/sansan"
exec node "$SANSAN_HOME/scripts/start.mjs" "$@"
