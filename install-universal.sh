#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${DASHBOARD_PORT:-3001}"
HERMES_HOME_DETECTED="${HERMES_HOME:-${HOME:-/home/dev}/.hermes}"

info(){ printf '[intent-monitor] %s\n' "$*"; }
fail(){ printf '[intent-monitor] ERROR: %s\n' "$*" >&2; exit 1; }
need(){ command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"; }

info "Read-only installer: this does not change Hermes config, providers, models, skills, memory, or profiles."
need node; need npm; need curl
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)' || fail 'Node.js >= 20 is required'
[ -f "$ROOT/package.json" ] || fail "package.json not found: $ROOT"

if command -v hermes >/dev/null 2>&1; then
  info "Hermes detected: $(hermes --version | head -1)"
  info "Hermes config path: $(hermes config path 2>/dev/null || true)"
  info "Active Hermes model config:"
  hermes config get model 2>/dev/null || true
else
  info "Hermes CLI was not found in PATH. Install Hermes first for full Hermes discovery."
fi

info "HERMES_HOME discovery target: $HERMES_HOME_DETECTED"
if [ -d "$HERMES_HOME_DETECTED/profiles" ]; then
  info "Profiles detected: $(find "$HERMES_HOME_DETECTED/profiles" -mindepth 1 -maxdepth 1 -type d | wc -l)"
else
  info "No profiles directory found at $HERMES_HOME_DETECTED/profiles"
fi

info "Installing monitor Node dependencies"
(cd "$ROOT" && npm install --no-audit --no-fund)

ENV_FILE="$ROOT/.env"
if [ ! -f "$ENV_FILE" ]; then
  cp "$ROOT/.env.example" "$ENV_FILE"
  info "Created monitor .env from .env.example"
else
  info "Monitor .env already exists; leaving it unchanged"
fi

info "Validating monitor JavaScript syntax"
(cd "$ROOT" && for f in server/*.js; do node --check "$f"; done)

info "Starting temporary local monitor for validation"
TMP_LOG="$(mktemp)"
(cd "$ROOT" && DASHBOARD_PORT="$PORT" npm start >"$TMP_LOG" 2>&1 & echo $! >"$TMP_LOG.pid")
PID="$(cat "$TMP_LOG.pid")"
cleanup(){ kill "$PID" 2>/dev/null || true; rm -f "$TMP_LOG" "$TMP_LOG.pid" /tmp/intent-monitor-agents.json /tmp/intent-monitor-discovery.json; }
trap cleanup EXIT
for _ in $(seq 1 20); do
  curl -fsS "http://127.0.0.1:${PORT}/api/agents" -o /tmp/intent-monitor-agents.json >/dev/null 2>&1 && break || sleep 1
done
[ -s /tmp/intent-monitor-agents.json ] || { cat "$TMP_LOG" >&2; fail 'monitor did not become ready'; }
curl -fsS "http://127.0.0.1:${PORT}/api/discovery" -o /tmp/intent-monitor-discovery.json
node -e 'const a=require("/tmp/intent-monitor-agents.json"); const d=require("/tmp/intent-monitor-discovery.json"); if (!Array.isArray(a)||!a.length) process.exit(1); console.log(`validated agents=${a.length} profiles=${d.counts.profiles} skills=${d.counts.skills} memories=${d.counts.memories}`);'
info "Installation validation complete"
printf 'Start monitor: cd %q && npm start\nDashboard: http://127.0.0.1:%s\n' "$ROOT" "$PORT"
