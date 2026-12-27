#!/bin/sh
# Runs the Claude Code worker for the day's fix window, then stops it cleanly (SIGTERM: it finishes what it is writing and gives back anything unfinished).
# Token comes from the macOS keychain (service superrank-worker). Uses your own Claude Code login (WORKER_CLAUDE_CONFIG_DIR=default).
# Usage: run-worker.sh            (runs only between 10:30 and 17:00 local time; override with WORKER_RUN_FROM / WORKER_RUN_UNTIL=HH:MM)
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
export SUPERRANK_URL="${SUPERRANK_URL:-https://app.superrank.si}"
export WORKER_CLAUDE_CONFIG_DIR="${WORKER_CLAUDE_CONFIG_DIR:-default}"
FROM="${WORKER_RUN_FROM:-10:30}"
UNTIL="${WORKER_RUN_UNTIL:-17:00}"
NODE="${NODE_BIN:-$(command -v node)}"

hm() { printf %s "$1" | tr -d :; }
now() { date +%H%M; }
[ "$(now)" -ge "$(hm "$FROM")" ] || { echo "before $FROM today, not starting"; exit 0; }
[ "$(now)" -lt "$(hm "$UNTIL")" ] || { echo "past $UNTIL today, not starting"; exit 0; }

"$NODE" "$DIR/worker.mjs" &
WORKER=$!
trap 'kill -TERM "$WORKER" 2>/dev/null || true' INT TERM
# caffeinate (macOS only) keeps the laptop awake (lid open) while the worker runs; it ends with the worker.
if command -v caffeinate >/dev/null 2>&1; then caffeinate -i -w "$WORKER" & fi
while kill -0 "$WORKER" 2>/dev/null && [ "$(now)" -ge "$(hm "$FROM")" ] && [ "$(now)" -lt "$(hm "$UNTIL")" ]; do sleep 20; done
kill -TERM "$WORKER" 2>/dev/null || true
wait "$WORKER" 2>/dev/null || true
