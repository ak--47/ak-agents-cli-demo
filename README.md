# ak-agents-cli-demo — terminal demo for the ak-* agent services

A CLI sibling to the web demo ([ak-agents-demo](https://github.com/ak--47/ak-agents-demo)). It does the visible HTTP handshake
(`POST /sessions` + `X-Auth-Header`), then streams a live turn over the Socket.IO
WebSocket — "like the web app, but in your terminal." One script drives all four
backends (ak-claude-code / ak-google-agent / ak-local-agent / ak-vertex-agent);
they expose a byte-identical API, so only `--backend` and the `--model`
vocabulary change.

```
agent.sh        zsh entrypoint: flags, dep checks, curl handshake, exec node
lib/stream.mjs  Node socket.io-client streamer: connect → init → REPL → render
```

Why two files: the WebSocket layer is **Socket.IO** (Engine.IO handshake +
framing), not raw WS, so a pure-bash WS client is impractical. The zsh script
owns the part the demo wants to *show* (the header + handshake); Node owns the
streaming where Socket.IO is tractable. (A pure-bash `--run` mode exists too —
see below.)

## Quickstart

```bash
cd ak-agents-cli-demo
npm install                     # pulls socket.io-client
cp .env.example .env            # then set X_AUTH_HEADER
./agent.sh                      # claude + chat, interactive (the default)
```

## Flags

| Flag | Default | Notes |
|---|---|---|
| `--backend <id\|url>` | `claude` | `claude` / `google` / `local` / `vertex` / `localhost` / `https://…` |
| `--auth <secret>` | env / .env | `X-Auth-Header` value (shared across services) |
| `--model <id>` | server default | omit to let the backend pick its default |
| `--mode <chat\|code>` | `chat` | `chat` = plain chatbot; `code` = full coding harness |
| `--user <id>` | `ak-agents-cli-demo@local` | `user_id` for the handshake |
| `--message <text>` | — | one-shot: send one turn, print, exit |
| `--run` | — | pure-bash one-shot via `POST /run` (curl+jq, no Node/WS) |
| `-h`, `--help` | — | usage |

**Precedence:** flag > environment (`X_AUTH_HEADER`, `BACKEND_URL`) > `.env`.

## Examples

```bash
./agent.sh                                          # claude + chat (default), interactive
./agent.sh --backend google --message "explain CAP" # one-shot against Gemini
./agent.sh --backend claude --mode code             # coding harness: streams tool calls
./agent.sh --backend local                          # self-hosted Qwen (first msg cold-starts)
./agent.sh --backend localhost --auth dev           # local dev server on :8080
./agent.sh --run --message "say hi in one word"     # pure-bash, no Node
```

In the interactive REPL: `/clear` (reset history), `/stop` (interrupt the turn),
`/help`, `/exit` (or Ctrl-C).

## chat vs code

- **`chat`** (default) — plain chatbot: only `session_text` (+ `session_thinking`
  on reasoning models). No tools/skills/repo. Fast and robust; the best default
  demo, especially against `claude`/`google` (no GPU cold start).
- **`code`** — the full coding harness. The streamer renders the agent's
  `session_tool_call` → `session_tool_result` pairs (Read/Edit/Write/Bash/…) as
  it works in a per-session workspace. This is the "it actually codes" demo.

## Affinity cookie (why the handshake cookie matters)

Prod runs on Cloud Run with session affinity: a session's in-memory state lives
only on the instance that served `POST /sessions`. The browser replays the
Cloud Run affinity cookie automatically (`withCredentials`); a cookie-less CLI
can't, so `agent.sh` captures `Set-Cookie` from the handshake (`curl -D`) and
`lib/stream.mjs` replays it as the WebSocket `extraHeaders.Cookie`. Without it,
the WS upgrade could land on a different instance with no record of the session.
On `localhost` (single instance) there's no cookie and none is needed.

## Troubleshooting

- **`local` first message hangs ~2–5 min** — expected: a cold ak-local-agent
  instance loads the model from GCS-FUSE before the first token. The spinner
  covers it; the per-turn timeout defaults to 6 min (`TURN_TIMEOUT_MS`).
- **`401` / handshake failed** — wrong/missing `X-Auth-Header`. Check `--auth`
  or `X_AUTH_HEADER`.
- **`deps missing`** — run `npm install` in `ak-agents-cli-demo/`.
