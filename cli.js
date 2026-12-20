#!/usr/bin/env node
// gemini-agent — delegate tasks to Gemini (web, Education account) from Claude Code.
// Thin client: talks to daemon.js over a unix socket, auto-starting it on first use.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = __dirname;
const RUN = path.join(ROOT, 'run');
const SOCK = path.join(RUN, 'daemon.sock');

const HELP = `gemini-agent — hand work to Gemini (web, signed-in Education account)

USAGE
  gemini-agent ask [PROMPT...] [-f FILE]... [options]   send a prompt; reply (markdown) on stdout
      prompt comes from args, or stdin when no args are given (or "-" is passed); -f FILE (repeatable) adds files: inline when the
      whole prompt is < 30K chars, otherwise uploaded as attachments (box caps ~33K)
      --attach / --inline   force upload / force inline
      --chat NAME      named thread (default "default"); follow-ups keep context
      --new            start a fresh thread for --chat before sending
      --task TEXT      short description shown in the Claude Code status line
                       (default: first line of the prompt)
      --mode M         everyday (default, ~20s) | deeper (thorough, 2-5 min) | auto
      --out PATH       also write the reply to PATH (stdout then prints only a summary)
      --json           machine output: {ok, reply, chat, mode, turn, chat_url, ms}
      --timeout S      seconds before giving up (default: 600 everyday/auto, 1500 deeper);
                       Stop is clicked on timeout; any partial reply goes to --out
      --no-fallback    if deeper times out, fail instead of rerunning once on everyday
      --force          ignore the post-refusal cooldown
  gemini-agent new [--chat NAME]     forget a thread (next ask starts a fresh chat)
  gemini-agent status                daemon, queue, cooldown, known chats
  gemini-agent doctor [--no-heal]    check sign-in + every page element WITHOUT sending a prompt;
                                     broken selectors are found again and saved (auto-heal)
  gemini-agent inspect [--chat NAME] dump the page's buttons/labels/fields (to fix selectors by hand)
  gemini-agent selectors [set KEY CSS | reset [KEY]]
                                     show / override / restore the page selectors in use
  gemini-agent log [-n N]            last N calls (default 10)
  gemini-agent peek [--chat NAME]    screenshot what that chat's tab shows right now (path printed)
  gemini-agent cancel [--all]        stop the running ask (clicks Gemini's Stop; daemon stays up);
                                     --all also drops queued asks. Cancelled asks exit 8.
  gemini-agent stop                  shut the daemon + Chrome down (kills everything)
  gemini-agent login                 stop daemon, open a visible window to sign in again

EXIT CODES
  0 ok | 2 usage/TOO_LONG | 3 SIGNED_OUT (run: gemini-agent login) | 4 REFUSED/COOLDOWN (wait)
  5 TIMEOUT | 6 UI_CHANGED (Gemini page changed; run doctor) | 8 CANCELLED | 1 other`;

const EXIT = { CANCELLED: 8, NOT_SENT: 6, TOO_LONG: 2, SIGNED_OUT: 3, REFUSED: 4, COOLDOWN: 4, TIMEOUT: 5, UI_CHANGED: 6, BAD_MODE: 2, BAD_REQUEST: 2 };

/** HTTP-over-unix-socket request to the daemon. No client timeout: asks can run long. */
function call(method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, path: route, method, headers: { 'content-type': 'application/json' } }, res => {
      let s = ''; res.on('data', d => s += d); res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const alive = () => call('GET', '/status').then(() => true, () => false);

/** Starts daemon.js detached (survives this CLI exiting) and waits for its socket. */
async function ensureDaemon() {
  if (await alive()) return;
  fs.mkdirSync(RUN, { recursive: true, mode: 0o700 });
  // Exclusive spawn lock: two CLIs racing here would each start a daemon; the second
  // steals the socket and both fight over Chrome's profile lock. Only the lock holder
  // spawns; everyone else just waits for the socket. A lock older than 60s is stale.
  const lock = path.join(RUN, 'spawn.lock');
  try { if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) fs.unlinkSync(lock); } catch (_) {}
  let owner = false;
  try { fs.closeSync(fs.openSync(lock, 'wx')); owner = true; } catch (_) {}
  if (owner) {
    const out = fs.openSync(path.join(RUN, 'daemon.log'), 'a');
    spawn(process.execPath, [path.join(ROOT, 'daemon.js')], { detached: true, stdio: ['ignore', out, out], cwd: ROOT }).unref();
  }
  try {
    for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 500)); if (await alive()) return; }
  } finally { if (owner) try { fs.unlinkSync(lock); } catch (_) {} }
  throw Object.assign(new Error(`daemon failed to start; see ${path.join(RUN, 'daemon.log')}`), { code: 'INTERNAL' });
}

function parse(argv) {
  const o = { _: [], files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) die(`${a} needs a value`, 2); return argv[++i]; };
    if (a === '-f' || a === '--file') o.files.push(val());
    else if (a === '--chat') o.chat = val();
    else if (a === '--task') o.task = val();
    else if (a === '--no-fallback') o.noFallback = true;
    else if (a === '--mode') o.mode = val();
    else if (a === '--out') o.out = val();
    else if (a === '--timeout') o.timeout = +val();
    else if (a === '-n') o.n = +val();
    else if (a === '--new') o.new = true;
    else if (a === '--json') o.json = true;
    else if (a === '--force') o.force = true;
    else if (a === '--allow-sensitive') o.sensitive = true; // no-op since the INV-* guard was removed (kept so old invocations don't error)
    else if (a === '--attach') o.attach = true;
    else if (a === '--inline') o.inline = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else o._.push(a);
  }
  return o;
}

/**
 * Prints an error and exits. `code` is an exit number OR an error name (e.g. 'UI_CHANGED');
 * a name is passed through to JSON verbatim. Reverse-mapping a number to a name was
 * wrong because several names share an exit code (UI_CHANGED and NOT_SENT are both 6).
 */
function die(msg, code = 1, json = false, extra = {}) {
  const name = typeof code === 'string' ? code : (code === 2 ? 'USAGE' : 'INTERNAL');
  if (typeof code === 'string') code = EXIT[code] || 1;
  if (json) console.log(JSON.stringify({ ok: false, code: name, error: msg, ...extra }));
  else console.error(`gemini-agent: ${msg}`);
  process.exit(code);
}

/**
 * Reads piped stdin. If nothing arrives within 2s of the first read attempt we assume no
 * one is piping (an open-but-idle stdin) and return '' rather than block forever.
 */
async function readStdin() {
  if (process.stdin.isTTY) return '';
  return new Promise(resolve => {
    let s = '', got = false;
    const idle = setTimeout(() => { if (!got) { process.stdin.pause(); resolve(''); } }, 2000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { got = true; s += d; });
    process.stdin.on('end', () => { clearTimeout(idle); resolve(s); });
  });
}

// Gemini's prompt box silently caps pasted text at ~33K chars; stay well under it.
const INLINE_MAX = 30_000;

/**
 * Builds the prompt and decides how files travel. Files go INLINE (fenced block labelled
 * with the path; Gemini reads it as plain text, proven reliable) when the whole prompt
 * fits under INLINE_MAX; otherwise they are UPLOADED as attachments via Gemini's upload
 * button. --inline / --attach force either way. Returns { prompt, attachments }.
 */
async function buildPrompt(o) {
  // stdin is read ONLY when no prompt text was given as args, or when "-" is passed.
  // Agent shells (e.g. Claude Code's Bash tool) can hand us a non-TTY stdin that never
  // closes; unconditionally awaiting it hung the CLI forever before reaching the daemon.
  const wantStdin = o._.includes('-') || o._.length === 0;
  const args = o._.filter(a => a !== '-').join(' ');
  let text = [args, wantStdin ? (await readStdin()) : ''].filter(s => s && s.trim()).join('\n\n');
  for (const f of o.files) if (!fs.existsSync(f)) die(`cannot read ${f}: no such file`, 2, o.json);
  const total = text.length + o.files.reduce((n, f) => n + fs.statSync(f).size + 40, 0);
  if (o.attach || (!o.inline && total > INLINE_MAX)) {
    if (text.length > INLINE_MAX) die(`prompt text alone is ${text.length} chars (> ${INLINE_MAX}); move bulk content into a -f file`, 2, o.json);
    return { prompt: text || 'See the attached file(s).', attachments: o.files.map(f => path.resolve(f)) };
  }
  for (const f of o.files) {
    let content;
    try { content = fs.readFileSync(f, 'utf8'); } catch (e) { die(`cannot read ${f}: ${e.message}`, 2, o.json); }
    const fence = '`'.repeat(Math.max(3, ...[...content.matchAll(/`{3,}/g)].map(m => m[0].length + 1)));
    text += `\n\n=== FILE: ${f} ===\n${fence}${path.extname(f).slice(1)}\n${content}\n${fence}`;
  }
  return { prompt: text.trim(), attachments: [] };
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = parse(rest);
  if (!cmd || cmd === 'help' || o.help) { console.log(HELP); return; }

  if (cmd === 'ask') {
    const { prompt, attachments } = await buildPrompt(o);
    if (!prompt) die('empty prompt (pass text, stdin, or -f FILE)', 2, o.json);
    if (o.mode && !['deeper', 'everyday', 'auto'].includes(o.mode)) die(`--mode must be deeper|everyday|auto`, 2, o.json);
    await ensureDaemon();
    const r = await call('POST', '/ask', { prompt, attachments, task: o.task, chat: o.chat, mode: o.mode, new: !!o.new, force: !!o.force, no_fallback: !!o.noFallback, timeout_ms: o.timeout ? o.timeout * 1000 : undefined });
    if (!r.ok) {
      if (r.partial && o.out) fs.writeFileSync(o.out, r.partial);
      const extra = { ...(r.retry_after_s ? { retry_after_s: r.retry_after_s } : {}), ...(r.screenshot ? { screenshot: r.screenshot } : {}) };
      die(`${r.code}: ${r.error}${r.screenshot && !o.json ? ` (screenshot: ${r.screenshot})` : ''}`, r.code, o.json, extra);
    }
    if (r.model_fallback) console.error(`gemini-agent: WARNING model fallback — ${r.model_fallback}`);
    if (r.fell_back_from) console.error(`gemini-agent: WARNING deeper timed out after ${r.fell_back_from.after_s}s — answer below is from EVERYDAY (rerun automatically)`);
    if (o.out) fs.writeFileSync(o.out, r.reply + '\n');
    if (o.json) console.log(JSON.stringify(o.out ? { ...r, reply: undefined, out: o.out, chars: r.reply.length } : r));
    else if (o.out) console.log(`wrote ${r.reply.length} chars to ${o.out} (chat=${r.chat} turn=${r.turn} mode=${r.mode} ${Math.round(r.ms.total / 1000)}s)`);
    else console.log(r.reply);
    return;
  }

  if (cmd === 'new') { await ensureDaemon(); console.log(JSON.stringify(await call('POST', '/new', { chat: o.chat }))); return; }
  if (cmd === 'status') {
    if (!(await alive())) { console.log(JSON.stringify({ ok: true, running: false })); return; }
    console.log(JSON.stringify({ running: true, ...(await call('GET', '/status')) }, null, 2)); return;
  }
  if (cmd === 'doctor') {
    await ensureDaemon();
    const r = await call('GET', rest.includes('--no-heal') ? '/doctor?noheal' : '/doctor');
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : (r.signed_in === false ? 3 : 6));
  }
  if (cmd === 'inspect') {
    await ensureDaemon();
    console.log(JSON.stringify(await call('POST', '/inspect', { chat: o.chat }), null, 2)); return;
  }
  if (cmd === 'selectors') {
    // Edits run/selectors.json directly; the daemon re-reads it before every job.
    const C = require('./common');
    const [sub, key, ...css] = rest.filter(a => a !== '--json');
    if (sub === 'set') { if (!key || !css.length) die('usage: gemini-agent selectors set KEY "<css>"', 2); C.setSelector(key, css.join(' '), { by: 'manual' }); }
    else if (sub === 'reset') { for (const k of key ? [key] : Object.keys(C.DEFAULT_SEL)) C.setSelector(k, null); }
    else if (sub) die('usage: gemini-agent selectors [set KEY CSS | reset [KEY]]', 2);
    const overrides = C.reloadSelectors();
    console.log(JSON.stringify({ selectors: C.SEL, overrides }, null, 2)); return;
  }
  if (cmd === 'log') {
    const f = path.join(RUN, 'calls.jsonl');
    const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n') : [];
    console.log(lines.slice(-(o.n || 10)).join('\n')); return;
  }
  if (cmd === 'cancel') {
    if (!(await alive())) { console.log(JSON.stringify({ ok: true, running: false, cancelled_running: null, cancelled_queued: 0 })); return; }
    const all = rest.includes('--all');
    console.log(JSON.stringify(await call('POST', '/cancel', { all }))); return;
  }
  if (cmd === 'peek') {
    if (!(await alive())) die('daemon not running', 1);
    const r = await call('POST', '/peek', { chat: o.chat });
    console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'stop') { if (await alive()) await call('POST', '/stop'); console.log('stopped'); return; }
  if (cmd === 'login') {
    if (await alive()) { await call('POST', '/stop'); await new Promise(r => setTimeout(r, 1500)); }
    const r = spawnSync(process.execPath, [path.join(ROOT, 'login.js')], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  die(`unknown command "${cmd}" (see: gemini-agent help)`, 2);
})().catch(e => die(e.message, EXIT[e.code] || 1));
