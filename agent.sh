#!/usr/bin/env zsh
# ak-agent — a terminal CLI demo of the ak-* agent services.
#
# Does the visible HTTP handshake (POST /sessions + X-Auth-Header), captures the
# session JWT, ws_url, and the Cloud Run affinity cookie, then hands off to a
# small Node socket.io-client streamer (lib/stream.mjs) for the live WebSocket
# REPL — "like the web demo, but in your terminal."
#
# The four backends (ak-claude-code / ak-google-agent / ak-local-agent /
# ak-vertex-agent) expose a byte-identical API, so one script drives all of them;
# only --model vocab and --backend differ.
#
#   ./agent.sh                                   # claude + chat, interactive (default)
#   ./agent.sh --backend local --mode code       # self-hosted Qwen, full coding harness
#   ./agent.sh --backend google --message "hi"   # one-shot
#   ./agent.sh --run --message "hi"              # pure-bash (curl+jq), no Node/WS
#
set -euo pipefail

here="${0:A:h}"

# ── prod backends (mirrors the web demo's src/lib/config.js) ─────────
typeset -A BACKENDS
BACKENDS=(
	claude    "https://ak-claude-code-lmozz6xkha-uc.a.run.app"
	google    "https://ak-google-agent-lmozz6xkha-uc.a.run.app"
	local     "https://ak-local-agent-lmozz6xkha-uc.a.run.app"
	vertex    "https://ak-vertex-agent-lmozz6xkha-uc.a.run.app"
	localhost "http://localhost:8080"
)

# ── defaults ─────────────────────────────────────────────────────────
backend_id="claude"
mode="chat"
user="ak-agents-cli-demo@local"
model=""
message=""
use_run=0
auth="${X_AUTH_HEADER:-}"

# Optional local .env (BACKEND_URL / X_AUTH_HEADER). Flags still win.
[[ -f "$here/.env" ]] && { set -a; source "$here/.env"; set +a; auth="${auth:-${X_AUTH_HEADER:-}}"; }

usage() {
	cat >&2 <<'EOF'
ak-agent — CLI demo for the ak-* agent services

Usage: ./agent.sh [flags]

  --backend <id|url>   claude | google | local | vertex | localhost | https://...   (default: claude)
  --auth <secret>      X-Auth-Header value         (or env X_AUTH_HEADER / .env)
  --model <id>         model override              (default: server's default)
  --mode <chat|code>   chat = plain chatbot; code = full coding harness  (default: chat)
  --user <id>          user_id for the handshake   (default: ak-agents-cli-demo@local)
  --message <text>     one-shot: send one turn, print, exit (default: interactive REPL)
  --run                pure-bash one-shot via POST /run (curl+jq, no Node/WS)
  -h, --help           this help

Examples:
  ./agent.sh
  ./agent.sh --backend local --mode code
  ./agent.sh --backend google --message "explain CAP theorem"
  ./agent.sh --run --message "say hi in one word"
EOF
}

# ── flag parsing ─────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
	case "$1" in
		--backend) backend_id="${2:?--backend needs a value}"; shift 2 ;;
		--auth)    auth="${2:?--auth needs a value}"; shift 2 ;;
		--model)   model="${2:?--model needs a value}"; shift 2 ;;
		--mode)    mode="${2:?--mode needs a value}"; shift 2 ;;
		--user)    user="${2:?--user needs a value}"; shift 2 ;;
		--message) message="${2:?--message needs a value}"; shift 2 ;;
		--run)     use_run=1; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "unknown flag: $1" >&2; usage; exit 2 ;;
	esac
done

# ── resolve backend URL ──────────────────────────────────────────────
if [[ -n "${BACKEND_URL:-}" && "$backend_id" == "claude" ]]; then
	# env BACKEND_URL seeds the default; an explicit --backend overrides it.
	backend="${BACKEND_URL%/}"
elif [[ "$backend_id" == http* ]]; then
	backend="${backend_id%/}"
elif [[ -n "${BACKENDS[$backend_id]:-}" ]]; then
	backend="${BACKENDS[$backend_id]%/}"
else
	echo "unknown backend '$backend_id' (use claude|google|local|vertex|localhost|https://...)" >&2
	exit 2
fi

# ── validation ───────────────────────────────────────────────────────
[[ "$mode" == "chat" || "$mode" == "code" ]] || { echo "--mode must be chat|code" >&2; exit 2; }
[[ -n "$auth" ]] || { echo "missing X-Auth-Header: pass --auth, or set X_AUTH_HEADER (env or ak-agents-cli-demo/.env)" >&2; exit 2; }

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing dependency: $1" >&2; exit 2; }; }
need curl; need jq

# Build the JSON body (jq keeps quoting safe; add model only when set).
json_body=$(jq -nc --arg u "$user" --arg m "$mode" --arg model "$model" \
	'{user_id:$u, mode:$m, client_id:"ak-agents-cli-demo"} + (if $model=="" then {} else {model:$model} end)')

# ─────────────────────────────────────────────────────────────────────
# Pure-bash path: POST /run (synchronous, buffered; no Node/WS).
# ─────────────────────────────────────────────────────────────────────
if [[ "$use_run" -eq 1 ]]; then
	[[ -n "$message" ]] || { echo "--run requires --message" >&2; exit 2; }
	run_body=$(jq -nc --arg u "$user" --arg m "$mode" --arg msg "$message" \
		--arg model "$model" \
		'{user_id:$u, mode:$m, client_id:"ak-agents-cli-demo", message:$msg} + (if $model=="" then {} else {model:$model} end)')
	echo "· POST $backend/run  (mode=$mode)" >&2
	body_tmp=$(mktemp); trap 'rm -f "$body_tmp"' EXIT
	code=$(curl -sS -o "$body_tmp" -w '%{http_code}' -X POST "$backend/run" \
		-H 'Content-Type: application/json' -H "X-Auth-Header: $auth" --data "$run_body")
	if [[ "$code" != "200" ]]; then
		echo "✗ /run failed ($code): $(jq -r '.error // .' "$body_tmp" 2>/dev/null)" >&2
		exit 1
	fi
	jq -r '.text' "$body_tmp"
	jq -e '.tool_calls | length > 0' "$body_tmp" >/dev/null 2>&1 && \
		echo "  ($(jq -r '.tool_calls | length' "$body_tmp") tool call(s); $(jq -r '.usage.usage.input_tokens // 0' "$body_tmp") in / $(jq -r '.usage.usage.output_tokens // 0' "$body_tmp") out)" >&2
	exit 0
fi

# ─────────────────────────────────────────────────────────────────────
# WebSocket path: handshake here, stream in Node.
# ─────────────────────────────────────────────────────────────────────
need node
[[ -d "$here/node_modules/socket.io-client" ]] || {
	echo "deps missing — run:  (cd $here && npm install)" >&2; exit 2; }

body_tmp=$(mktemp); hdr_tmp=$(mktemp); trap 'rm -f "$body_tmp" "$hdr_tmp"' EXIT

echo "· POST $backend/sessions  (X-Auth-Header set, mode=$mode)" >&2
code=$(curl -sS -o "$body_tmp" -D "$hdr_tmp" -w '%{http_code}' -X POST "$backend/sessions" \
	-H 'Content-Type: application/json' -H "X-Auth-Header: $auth" --data "$json_body")

if [[ "$code" != "200" ]]; then
	echo "✗ handshake failed ($code): $(jq -r '.error // .' "$body_tmp" 2>/dev/null)" >&2
	exit 1
fi

session_token=$(jq -r '.session_token' "$body_tmp")
ws_url=$(jq -r '.ws_url' "$body_tmp")
# The WS must use the same TLS as the backend. A backend whose WS_URL env is
# unset (and which doesn't trust the proxy proto) can return an http:// ws_url;
# socket.io would then attempt an insecure ws:// connection and fail on prod.
[[ "$backend" == https://* ]] && ws_url="${ws_url/#http:\/\//https://}"
sid=$(jq -r '.sid' "$body_tmp")
resolved_model=$(jq -r '.model' "$body_tmp")
expires_at=$(jq -r '.expires_at' "$body_tmp")
supported=$(jq -r '.supported_models | join(", ")' "$body_tmp")

# Cloud Run affinity cookie: take name=value (drop attributes). Empty on localhost.
cookie=$(grep -i '^set-cookie:' "$hdr_tmp" | sed -E 's/^[Ss]et-[Cc]ookie:[[:space:]]*//' | cut -d';' -f1 | paste -sd';' - || true)

# Handshake summary → stderr (stdout stays clean for piping).
{
	echo "✓ handshake ok"
	echo "    backend:    $backend"
	echo "    model:      $resolved_model   (supported: $supported)"
	echo "    sid:        $sid"
	echo "    expires:    $expires_at"
	echo "    cookie:     $([[ -n "$cookie" ]] && echo "captured" || echo "none (localhost / single-instance)")"
} >&2

# Hand off to the streamer. Secrets via env (not argv → not visible in ps).
WS_URL="$ws_url" \
SESSION_TOKEN="$session_token" \
AFFINITY_COOKIE="$cookie" \
MODE="$mode" \
SID="$sid" \
RESOLVED_MODEL="$resolved_model" \
BACKEND="$backend_id" \
ONESHOT_MESSAGE="$message" \
exec node "$here/lib/stream.mjs"
