#!/usr/bin/env bash
# Monthly ETF allocation: refresh prices, show drift and orders, record the plan.
#
#   ./start.sh invest                          # plan from prices only
#   ./start.sh invest --cash 25000             # place new money, buy-only
#   ./start.sh invest --holdings my.json       # check drift against what you hold
#
# Holdings file: {"NIFTYBEES": 100, "JUNIORBEES": 20, "GOLDBEES": 300, "MON100": 90}
# Nothing here places an order. It prints them for you to place.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PY="$ROOT/.venv/bin/python"
[[ -x "$PY" ]] || { echo "No venv. Run: ./start.sh setup" >&2; exit 1; }
exec "$PY" -m engine.cli positional plan --refresh --save "$@"
