#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$ROOT/logs"
mkdir -p "$LOG_DIR"

CRON_CMD="0 * * * * cd \"$ROOT\" && echo \"=== \$(date '+\%Y-\%m-\%d \%H:\%M:\%S') ===\" >> \"$LOG_DIR/hunter.log\" && NO_PROXY=127.0.0.1,localhost node --use-env-proxy src/cli.mjs hunt >> \"$LOG_DIR/hunter.log\" 2>&1"

(crontab -l 2>/dev/null | grep -v "trendshift-hunter" ; echo "# trendshift-hunter"; echo "$CRON_CMD") | crontab -
echo "Installed hourly cron job for $ROOT (logs: $LOG_DIR/hunter.log)"
