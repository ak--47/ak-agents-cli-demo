/**
 * ak-agents-cli-demo streamer — the Socket.IO half of the CLI demo.
 *
 * agent.sh does the visible HTTP handshake (POST /sessions + X-Auth-Header) and
 * hands us the result via env. We connect the WebSocket, run the
 * session_init → session_ready → session_message → session_done loop, and
 * render every server event to the terminal. Mirrors the wire contract in
 * ak-local-agent/lib/docs.js (EVENTS) and the connect options in
 * ak-local-agent/scripts/smoke-ws.js — adding the affinity cookie so the WS
 * upgrade lands on the same Cloud Run instance that served the handshake.
 *
 * Inputs (env, set by agent.sh):
 *   WS_URL, SESSION_TOKEN          — from the handshake response
 *   AFFINITY_COOKIE                — Set-Cookie name=value (empty on localhost)
 *   MODE                           — 'chat' | 'code'
 *   SID, RESOLVED_MODEL, BACKEND   — for the banner
 *   ONESHOT_MESSAGE                — if set, send one turn then exit
 *   TURN_TIMEOUT_MS                — per-turn watchdog (default 360000)
 */

import { io as Client } from 'socket.io-client';
import readline from 'node:readline';

const {
	WS_URL,
	SESSION_TOKEN,
	AFFINITY_COOKIE = '',
	MODE = 'chat',
	SID = '',
	RESOLVED_MODEL = '',
	BACKEND = '',
	ONESHOT_MESSAGE = ''
} = process.env;

// Generous default so a cold start doesn't trip the watchdog. ak-local-agent
// scales to zero and a cold instance loads a 35B model from GCS before the first
// token (~2-10 min); claude/google answer in seconds, so the long ceiling never
// bites them. Override with TURN_TIMEOUT_MS.
const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS || 900000);
const ONESHOT = ONESHOT_MESSAGE.trim() !== '';

if (!WS_URL || !SESSION_TOKEN) {
	console.error('stream.mjs: WS_URL and SESSION_TOKEN are required (set by agent.sh)');
	process.exit(2);
}

// ── tiny ANSI helper (no chalk; auto-plain when piped) ───────────────
const COLOR = process.stdout.isTTY;
const wrap = (n) => (s) => (COLOR ? `\x1b[${n}m${s}\x1b[0m` : `${s}`);
const dim = wrap(2), bold = wrap(1), cyan = wrap(36), green = wrap(32),
	yellow = wrap(33), red = wrap(31), magenta = wrap(35), grey = wrap(90);

// ── spinner (stderr; skipped when not a TTY) ─────────────────────────
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let spinTimer = null, spinIdx = 0, spinLabel = '', spinStart = 0;
function startSpinner(label) {
	if (!COLOR) return;
	spinLabel = label;
	stopSpinner();
	spinStart = Date.now();
	spinTimer = setInterval(() => {
		const secs = Math.floor((Date.now() - spinStart) / 1000);
		const elapsed = secs >= 1 ? dim(` ${secs}s`) : '';
		process.stderr.write(`\r${cyan(FRAMES[spinIdx++ % FRAMES.length])} ${dim(spinLabel)}${elapsed} `);
	}, 120);
}
function stopSpinner() {
	if (spinTimer) { clearInterval(spinTimer); spinTimer = null; }
	if (COLOR) process.stderr.write('\r\x1b[K'); // clear the spinner line
}

// ── output helpers ───────────────────────────────────────────────────
let wroteThisTurn = false;
let labelShown = false;
const modelTag = RESOLVED_MODEL || 'agent';

/** Stop the spinner, lazily print the assistant label, then write raw text. */
function say(text) {
	stopSpinner();
	if (!labelShown) {
		process.stdout.write(`\n${bold(magenta(modelTag + ' ▸ '))}`);
		labelShown = true;
	}
	process.stdout.write(text);
	wroteThisTurn = true;
}
/** A standalone status/event line (always its own line). */
function line(s) {
	stopSpinner();
	if (wroteThisTurn || labelShown) process.stdout.write('\n');
	process.stdout.write(s + '\n');
	wroteThisTurn = false;
	labelShown = true; // subsequent text re-shows its own label via the \n in say()
}

const truncate = (s, n) => {
	const str = typeof s === 'string' ? s : JSON.stringify(s);
	return str && str.length > n ? str.slice(0, n) + dim('…') : (str ?? '');
};

// ── connect ──────────────────────────────────────────────────────────
const socket = Client(WS_URL, {
	auth: { token: SESSION_TOKEN },
	reconnection: false,
	transports: ['websocket'],
	withCredentials: true,
	extraHeaders: AFFINITY_COOKIE ? { Cookie: AFFINITY_COOKIE } : {}
});

let rl = null;
let busy = false;
let turnTimer = null;
let rlClosed = false;
let closing = false;
let firstMessage = true; // show the cold-start hint once, on the first turn
const pending = []; // queued input lines (works for both TTY and piped stdin)

function armTurnTimer() {
	clearTurnTimer();
	turnTimer = setTimeout(() => {
		stopSpinner();
		line(red(`✗ turn timed out after ${Math.round(TURN_TIMEOUT_MS / 1000)}s`) +
			(BACKEND === 'local' ? dim('  (local cold start can take several minutes on the first message)') : ''));
		shutdown(1);
	}, TURN_TIMEOUT_MS);
}
function clearTurnTimer() { if (turnTimer) { clearTimeout(turnTimer); turnTimer = null; } }

function shutdown(code = 0) {
	if (closing) return;
	closing = true;
	clearTurnTimer();
	stopSpinner();
	try { socket.disconnect(); } catch { /* noop */ }
	try { rl?.close(); } catch { /* noop */ }
	process.exit(code);
}

function sendMessage(message) {
	busy = true;
	wroteThisTurn = false;
	labelShown = false;
	if (process.stdin.isTTY) rl?.pause(); // suppress echo mid-turn on a real TTY
	// One-time cold-start hint. ak-local-agent scales to zero and a cold instance
	// loads a 35B model from GCS before the first token. (Same client/API for all
	// three backends; only the local one is slow enough to warrant the warning.)
	if (firstMessage) {
		firstMessage = false;
		if (BACKEND === 'local') {
			process.stderr.write(yellow('\n❄️  ak-local-agent scales to zero — if the instance is cold, the 35B model loads from storage before the first reply (can take a few minutes). Hang tight…\n'));
		}
	}
	startSpinner(BACKEND === 'local' ? 'waiting for the local model (cold start can take minutes)…' : 'thinking…');
	armTurnTimer();
	socket.emit('session_message', { message });
}

// Drain the input queue one turn at a time; prompt (or exit) when it's empty.
function pump() {
	if (busy) return;
	if (pending.length === 0) {
		if (rlClosed) { shutdown(0); return; }
		if (process.stdin.isTTY) rl?.resume();
		rl?.prompt();
		return;
	}
	const input = pending.shift();
	if (input === '/exit' || input === '/quit') { shutdown(0); return; }
	if (input === '/help') { printHelp(); pump(); return; }
	if (input === '/stop') { socket.emit('session_stop'); line(dim('· stop sent')); pump(); return; }
	if (input === '/clear') { busy = true; startSpinner('clearing history…'); socket.emit('session_clear'); return; }
	sendMessage(input);
}

function nextPrompt() {
	busy = false;
	clearTurnTimer();
	if (ONESHOT) { shutdown(0); return; }
	pump();
}

// ── event handlers ───────────────────────────────────────────────────
socket.on('connect', () => {
	line(dim(`· ws connected (${socket.id})`));
	socket.emit('session_init');
	startSpinner('provisioning session…');
});

socket.on('connect_error', (err) => {
	stopSpinner();
	line(red(`✗ ws connect_error: ${err.message}`));
	shutdown(1);
});

socket.on('session_ready', (data) => {
	stopSpinner();
	const repo = data?.repo_cloned ? '  repo: cloned' : '';
	line(green('✓ session ready') + dim(`  mode=${MODE}  sid=${SID || data?.sid || ''}${repo}`));
	if (ONESHOT) {
		sendMessage(ONESHOT_MESSAGE);
	} else {
		printHelp();
		startRepl();
	}
});

socket.on('session_thinking', (data) => {
	if (!data?.text) return;
	stopSpinner();
	process.stdout.write(dim(grey(data.text.replace(/\n/g, '\n  '))));
	wroteThisTurn = true;
});

socket.on('session_text', (data) => {
	if (data?.text) say(data.text);
});

socket.on('session_tool_call', (data) => {
	line(cyan(`→ ${bold(data?.tool_name || 'tool')}`) + dim('  ' + truncate(data?.args ?? {}, 120)));
	startSpinner(`running ${data?.tool_name || 'tool'}…`);
});

socket.on('session_tool_result', (data) => {
	stopSpinner();
	const ok = data?.is_error ? red('✗') : green('✓');
	const body = data?.is_error ? (data?.result?.error ?? data?.result) : data?.result;
	line(`${ok} ${dim(data?.tool_name || 'tool')}  ${dim(truncate(body, 200))}`);
});

socket.on('session_permission_request', (data) => {
	// Only reachable if permission_mode escalates; the demo uses bypassPermissions.
	line(yellow(`⚠ permission requested for ${data?.tool_name} (auto-handling off in this demo)`));
});

socket.on('session_cleared', () => {
	line(dim('· history cleared'));
	nextPrompt();
});

socket.on('session_error', (data) => {
	stopSpinner();
	line(red(`✗ ${data?.error || 'error'}`));
	if (data?.stderr_tail) line(dim(data.stderr_tail));
	// session_done always follows; nextPrompt() happens there.
});

socket.on('session_done', (data) => {
	stopSpinner();
	const u = data?.usage;
	if (data?.error) line(red(`✗ ${data.error}`));
	if (u?.usage) {
		const t = u.usage;
		line(dim(`— ${t.input_tokens ?? 0} in / ${t.output_tokens ?? 0} out · ${u.num_turns ?? 1} turn(s) · ${u.duration_ms ?? 0}ms · $${(u.total_cost_usd ?? 0).toFixed(4)}`));
	} else if (!data?.error) {
		line(dim('— done'));
	}
	nextPrompt();
});

socket.on('disconnect', (reason) => {
	if (!ONESHOT) { stopSpinner(); line(dim(`· ws disconnected (${reason})`)); }
});

// ── REPL ─────────────────────────────────────────────────────────────
function printHelp() {
	line(dim('commands: /clear  /stop  /help  /exit   (Ctrl-C to quit)'));
}

function startRepl() {
	rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	rl.setPrompt(cyan('you ▸ '));

	rl.on('line', (raw) => {
		const input = raw.trim();
		if (input !== '') pending.push(input); // empty line → just re-prompt
		if (!busy) pump(); // mid-turn input stays queued; drained on session_done
	});

	rl.on('close', () => {
		rlClosed = true; // Ctrl-D / piped-EOF; finish any in-flight turn, then exit
		if (!busy) shutdown(0);
	});

	rl.on('SIGINT', () => {
		if (busy) { socket.emit('session_stop'); line(dim('· stop sent (Ctrl-C)')); }
		else { shutdown(0); }
	});

	pump();
}

setTimeout(() => {
	// Connection watchdog: if we never even connect, bail.
	if (!socket.connected && !ONESHOT) {
		line(red('✗ could not connect to the WebSocket'));
		shutdown(1);
	}
}, 30000);
