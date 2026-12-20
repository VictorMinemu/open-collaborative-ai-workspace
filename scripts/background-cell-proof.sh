#!/usr/bin/env bash
# Run through scripts/e2e-isolated.sh --cmd "bash scripts/background-cell-proof.sh".
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/background-proof-host.mjs --run
