#!/usr/bin/env bash
# Run the AI agents server. It sits idle until Start is pressed on the
# dashboard's Home tab, and stops spending when you press Stop or close it.
#
#   ./start.sh agents                    # Fyers data, http://127.0.0.1:8788
#   ./start.sh agents --source yfinance  # no Fyers token needed (5m bars lag)
set -euo pipefail
source "$(dirname "$0")/_lib.sh"
ensure_venv

exec "$PY" -m engine.cli agents "$@"
