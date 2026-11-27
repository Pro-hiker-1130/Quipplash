#!/usr/bin/env bash
# Starts Punchline Panic inside a GitHub Codespace and prints the link to share.
set -u
cd "$(dirname "$0")/.."

PORT="${PORT:-3000}"
if [ -n "${CODESPACE_NAME:-}" ]; then
  URL="https://${CODESPACE_NAME}-${PORT}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
else
  URL="http://localhost:${PORT}"
fi

is_up() { curl -fsS "http://localhost:${PORT}/healthz" >/dev/null 2>&1; }

make_public() {
  # Without this, the link only works for people logged in to your GitHub account.
  [ -n "${CODESPACE_NAME:-}" ] || return 0
  for _ in $(seq 1 15); do
    if gh codespace ports visibility "${PORT}:public" -c "$CODESPACE_NAME" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "  ⚠️  Couldn't make the port public automatically."
  echo "     Open the PORTS tab, right-click port ${PORT} → Port Visibility → Public."
}

banner() {
  echo ""
  echo "  ┌──────────────────────────────────────────────────────────────"
  echo "  │  🎤  Punchline Panic is live! Send this link to your friends:"
  echo "  │"
  echo "  │     ${URL}"
  echo "  │"
  echo "  │  Open it on your own phone too and tap “Create a new room”."
  echo "  │  Keep this tab open: the game stops when the codespace stops."
  echo "  └──────────────────────────────────────────────────────────────"
  echo ""
}

if is_up; then
  # Already running (e.g. you reopened the codespace tab).
  make_public
  banner
  exit 0
fi

[ -d node_modules ] || npm install

node server/index.js &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null' INT TERM

for _ in $(seq 1 30); do
  is_up && break
  kill -0 "$SERVER_PID" 2>/dev/null || { echo "  ❌ The server failed to start (see the error above)."; exit 1; }
  sleep 1
done

make_public
banner
wait "$SERVER_PID"
