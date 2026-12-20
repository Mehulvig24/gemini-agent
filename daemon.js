// daemon.js — long-lived owner of the single Chrome instance on ./profile.
//
// Why a daemon: Chrome locks a profile dir to one process, so concurrent CLI calls from
// different Claude Code sessions cannot each launch their own browser. One process owns
// Chrome; clients talk to it over a unix socket (HTTP/JSON). Requests are serialised
// through one queue (Gemini web is one-at-a-time per account in practice, and bursts
// triggered soft refusals), with a minimum gap between sends.
//
// Chats: each named chat maps to one tab + its conversation permalink (/app/<id>),
// persisted in run/state.json so a thread survives daemon restarts.
//
// Endpoints (all JSON):  POST /ask {prompt, chat, mode, new, timeout_ms, force}
//   POST /new {chat}   GET /status   GET /doctor[?noheal]   POST /inspect {chat}   POST /stop
//
// Self-healing: heal.js re-verifies (and if needed replaces) every page selector at
// startup (at most every DOCTOR_EVERY_MS) and once whenever an ask fails with UI_CHANGED
// BEFORE its prompt was sent — then retries that ask once. Never retried after sending.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { launch, reloadSelectors } = require('./common');
const P = require('./page');
const H = require('./heal');

const RUN = path.join(__dirname, 'run');
const SOCK = path.join(RUN, 'daemon.sock');
const STATE = path.join(RUN, 'state.json');
const LOG = path.join(RUN, 'calls.jsonl');

const MIN_GAP_MS = +(process.env.GEMINI_AGENT_MIN_GAP_MS || 15_000);  // between sends
const COOLDOWN_MS = +(process.env.GEMINI_AGENT_COOLDOWN_MS || 600_000); // after a refusal
const IDLE_EXIT_MS = +(process.env.GEMINI_AGENT_IDLE_MS || 45 * 60_000);
// ONE tab: a window's only tab is always its active tab, so it renders without ever
// calling bringToFront() (which stole the user's screen on macOS). Switching chats
// closes the tab and reopens the target chat from its saved URL (~3s).
const MAX_TABS = 1;
const DOCTOR_EVERY_MS = +(process.env.GEMINI_AGENT_DOCTOR_EVERY_MS || 6 * 3600_000); // startup check interval

fs.mkdirSync(RUN, { recursive: true, mode: 0o700 });

let ctx = null;                 // Playwright BrowserContext (lazy)
const pages = new Map();        // chat name -> Page
let state = { chats: {}, cooldown_until: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch (_) {}
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });

let queue = Promise.resolve();  // serial execution chain
let queued = 0, busy = null, busySince = 0, lastSendAt = 0, lastActivity = Date.now();
// What the status line shows while an ask runs: short task description + model label.
let busyTask = null, busyModel = null;
// Cancellation: cancelCurrent stops the running ask (checked by page.send's loops);
// cancelEpoch is bumped by `cancel --all` so asks queued before it abort when they start.
let cancelCurrent = false, cancelEpoch = 0;

const log = (o) => fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...o }) + '\n', { mode: 0o600 });

/** Lazily launches Chrome; if the user closed it or it crashed, relaunch on next use. */
async function getCtx() {
  if (ctx) return ctx;
  ctx = await launch({ hidden: true });
  ctx.on('close', () => { ctx = null; pages.clear(); currentChat = null; });
  // launchPersistentContext opens a blank tab; keep it as a spare rather than leak it.
  return ctx;
}

/**
 * Returns the single worker tab, pointed at `chat`. Never creates a second tab after
 * startup: the one tab is re-navigated to the target chat's saved permalink (or a fresh
 * chat). Creating/activating tabs is what pulled Chrome to the foreground on macOS.
 */
let currentChat = null;
async function pageFor(chat) {
  const c = await getCtx();
  let page = c.pages().find(p => !p.isClosed());
  if (!page) page = await c.newPage(); // only if the user closed it
  // Self-repair: if the tab has wandered (a stray click opened Images/Settings, or the
  // URL no longer matches this chat's permalink), re-navigate instead of trusting it.
  const want = state.chats[chat]?.url;
  const url = page.url();
  const onTarget = want ? url.startsWith(want) : /^https:\/\/gemini\.google\.com\/(u\/\d+\/)?app\/?$/.test(url);
  if (currentChat !== chat || !onTarget) {
    await P.openChat(page, state.chats[chat]?.url || null);
    currentChat = chat;
  }
  pages.clear(); pages.set(chat, page);
  return page;
}

/**
 * Runs heal.doctor on the worker tab (must be called INSIDE a queued job). Records the
 * time of the last fully-ok run (drives the startup check) and logs every heal.
 */
async function runDoctor(why, heal = true) {
  const c = await getCtx(); const p = c.pages().find(x => !x.isClosed()) || await c.newPage();
  currentChat = null; // doctor navigates the worker tab away from any chat
  const r = await H.doctor(p, { heal, state });
  if (r.ok) { state.last_doctor_ok = Date.now(); saveState(); }
  if (r.healed.length || !r.ok) log({ doctor: why, ok: r.ok, healed: r.healed, broken: Object.entries(r.checks).filter(([, v]) => v.status === 'broken').map(([k]) => k) });
  return r;
}

/** Runs fn on the serial queue; tracks depth for /status. */
function enqueue(label, fn) {
  queued++;
  // busySince feeds the Claude Code status line ("Gemini · chat · mode · 1m12s").
  const run = queue.then(async () => { queued--; busy = label; busySince = Date.now(); reloadSelectors(); try { return await fn(); } finally { busy = null; busySince = 0; busyTask = null; busyModel = null; lastActivity = Date.now(); } });
  queue = run.catch(() => {}); // a failure must not poison the chain
  return run;
}

async function handleAsk(b) {
  const chat = b.chat || 'default';
  const mode = b.mode || 'everyday';
  if (!b.prompt || !b.prompt.trim()) throw new P.GemError('BAD_REQUEST', 'empty prompt');
  if (!b.force && Date.now() < state.cooldown_until)
    throw new P.GemError('COOLDOWN', `cooling down after a refusal for ${Math.ceil((state.cooldown_until - Date.now()) / 1000)}s more`, { retry_after_s: Math.ceil((state.cooldown_until - Date.now()) / 1000) });

  const myEpoch = cancelEpoch;
  return enqueue(`ask:${chat}:${mode}`, async () => {
    const t0 = Date.now();
    cancelCurrent = false;
    if (myEpoch !== cancelEpoch) throw new P.GemError('CANCELLED', 'cancelled while queued (cancel --all)');
    // Task label: caller's --task, else the prompt's first line, trimmed for display.
    busyTask = (b.task || b.prompt.split('\n').find(l => l.trim()) || chat).trim().slice(0, 60);
    busyModel = mode; // replaced by the real model label once the mode picker reports it
    // rec/page declared up front so EVERY failure — including opening the chat or
    // selecting the mode, which previously threw before logging — is logged and
    // screenshotted.
    const rec = { chat, mode, in_chars: b.prompt.length, attachments: (b.attachments || []).map(f => path.basename(f)), head: b.prompt.slice(0, 120) };
    // effMode can drop from deeper to everyday once (timeout fallback, below).
    let page = null, phase = 'pre', retried = false, effMode = mode, fellBack = null;
    for (;;) try {
      phase = 'pre';
      if (b.new) { state.chats[chat] = undefined; if (currentChat === chat) currentChat = null; }
      page = await pageFor(chat);
      const entry = state.chats[chat] || { created: new Date().toISOString(), turns: 0 };
      // Mode is account-sticky in Gemini, so set it on every ask rather than trusting cache.
      rec.mode_label = await P.selectMode(page, effMode);
      busyModel = (rec.mode_label || effMode) + (fellBack ? ' (fallback)' : '');
      const wait = lastSendAt + MIN_GAP_MS - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastSendAt = Date.now();
      if (b.attachments && b.attachments.length) await P.attachFiles(page, b.attachments);
      phase = 'send'; // from here on the prompt may have left: never auto-retry
      // Per-mode default: deeper ("Neon") can think silently for many minutes on large
      // inputs (a ~45 KB review timed out at the old shared 10 min), so it gets 25 min.
      // The fallback run ignores the caller's --timeout (sized for deeper) and uses 10 min.
      const timeoutMs = fellBack ? 10 * 60_000 : (b.timeout_ms || (effMode === 'deeper' ? 25 * 60_000 : 10 * 60_000));
      const r = await P.send(page, b.prompt, { timeoutMs, shouldCancel: () => cancelCurrent });
      entry.url = r.url; entry.turns++; entry.last_used = new Date().toISOString(); entry.mode = effMode;
      state.chats[chat] = entry; saveState();
      const ms = { ...r.ms, total: Date.now() - t0 };
      log({ ...rec, ok: true, out_chars: r.markdown.length, fallback: r.fallback, ms, ...(retried ? { healed: rec.healed } : {}), ...(fellBack ? { fell_back: fellBack } : {}) });
      // model_fallback non-null => Gemini answered with a DIFFERENT model than requested
      // (e.g. Neon overloaded). Callers comparing modes must treat such replies separately.
      return { ok: true, chat, mode: rec.mode_label, model_fallback: r.fallback, turn: entry.turns, chat_url: r.url, reply: r.markdown, ms, ...(retried ? { healed: rec.healed } : {}), ...(fellBack ? { fell_back_from: fellBack } : {}) };
    } catch (e) {
      // Gemini's page changed under us before anything was sent: heal selectors, retry once.
      if (e.code === 'UI_CHANGED' && phase === 'pre' && !retried) {
        retried = true;
        const d = await runDoctor(`ask:${chat}`).catch(err => ({ ok: false, healed: [], error: err.message }));
        rec.healed = d.healed;
        if (d.ok) { busyModel = mode; continue; }
        e.message += ` (auto-heal failed: ${Object.entries(d.checks || {}).filter(([, v]) => v.status === 'broken').map(([k]) => k).join(', ') || d.error}; run gemini-agent inspect)`;
      }
      // deeper timed out (Neon can think silently past any limit): rerun the SAME ask once
      // on everyday instead of returning nothing. A deliberate second send, in a fresh
      // chat for --new asks. Opt out with no_fallback (--no-fallback).
      if (e.code === 'TIMEOUT' && effMode === 'deeper' && !fellBack && !b.no_fallback) {
        fellBack = { from: 'deeper', to: 'everyday', after_s: Math.round((Date.now() - t0) / 1000), partial_chars: (e.partial || '').length };
        log({ ...rec, ok: false, code: 'TIMEOUT', error: e.message, fallback_to: 'everyday', ms: { total: Date.now() - t0 } });
        effMode = 'everyday'; cancelCurrent = false;
        continue;
      }
      // Every failure leaves evidence: a screenshot of the tab at the moment it failed,
      // overwritten each time (run/last_failure.png), path returned to the caller.
      if (page) {
        e.screenshot = path.join(RUN, 'last_failure.png');
        await page.screenshot({ path: e.screenshot }).catch(() => { e.screenshot = undefined; });
      }
      if (e.code === 'REFUSED') { state.cooldown_until = Date.now() + COOLDOWN_MS; saveState(); }
      log({ ...rec, ok: false, code: e.code || 'INTERNAL', error: e.message, ms: { total: Date.now() - t0 } });
      throw e;
    }
  });
}

function status() {
  return {
    ok: true, pid: process.pid, browser: !!ctx, busy, queued,
    busy_s: busy ? Math.round((Date.now() - busySince) / 1000) : 0,
    busy_task: busyTask, busy_model: busyModel,
    open_tabs: [...pages.keys()],
    cooldown_s: Math.max(0, Math.ceil((state.cooldown_until - Date.now()) / 1000)),
    min_gap_s: MIN_GAP_MS / 1000, idle_exit_min: IDLE_EXIT_MS / 60000,
    chats: Object.fromEntries(Object.entries(state.chats).filter(([, v]) => v).map(([k, v]) => [k, { turns: v.turns, mode: v.mode, last_used: v.last_used, url: v.url }])),
  };
}

async function shutdown(code = 0) {
  try { if (ctx) await ctx.close(); } catch (_) {}
  try { fs.unlinkSync(SOCK); } catch (_) {}
  process.exit(code);
}

const server = http.createServer(async (req, res) => {
  lastActivity = Date.now();
  let body = '';
  for await (const ch of req) body += ch;
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  try {
    const b = body ? JSON.parse(body) : {};
    if (req.method === 'POST' && req.url === '/ask') return send(200, await handleAsk(b));
    if (req.method === 'GET' && req.url === '/status') return send(200, status());
    if (req.method === 'POST' && req.url === '/new') {
      const chat = b.chat || 'default';
      await enqueue(`new:${chat}`, async () => { state.chats[chat] = undefined; saveState(); if (currentChat === chat) currentChat = null; });
      return send(200, { ok: true, chat, reset: true });
    }
    if (req.method === 'GET' && req.url === '/doctor') {
      return send(200, await enqueue('doctor', async () => runDoctor('manual', !req.url.includes('noheal'))));
    }
    if (req.method === 'GET' && req.url === '/doctor?noheal') {
      return send(200, await enqueue('doctor', async () => runDoctor('manual', false)));
    }
    // Page dump for fixing selectors by hand (buttons, labels, editable fields, tags).
    if (req.method === 'POST' && req.url === '/inspect') {
      return send(200, await enqueue('inspect', async () => {
        const p = b.chat ? await pageFor(b.chat) : ((await getCtx()).pages().find(x => !x.isClosed()));
        if (!b.chat) { currentChat = null; await P.openChat(p, null).catch(() => {}); }
        return { ok: true, selectors: { ...require('./common').SEL }, ...(await H.inspect(p)) };
      }));
    }
    // Cancel (not queued — must act while an ask is running). Stops the running ask via
    // Gemini's Stop button; with all:true also aborts every ask queued before this call.
    if (req.method === 'POST' && req.url === '/cancel') {
      const running = busy && busy.startsWith('ask:') ? { task: busyTask, model: busyModel, running_s: Math.round((Date.now() - busySince) / 1000) } : null;
      if (running) cancelCurrent = true;
      let dropped = 0;
      if (b.all) { dropped = queued; cancelEpoch++; }
      return send(200, { ok: true, cancelled_running: running, cancelled_queued: dropped });
    }
    // Live screenshot of a chat's tab (not queued: must work while that chat is busy).
    if (req.method === 'POST' && req.url === '/peek') {
      const chat = b.chat || [...pages.keys()].pop();
      const p = chat && pages.get(chat);
      if (!p || p.isClosed()) return send(200, { ok: false, code: 'NO_TAB', error: `no open tab for chat "${chat}"`, open_tabs: [...pages.keys()] });
      const file = path.join(RUN, `peek-${chat}.png`);
      await p.screenshot({ path: file });
      return send(200, { ok: true, chat, url: p.url(), screenshot: file, busy });
    }
    if (req.method === 'POST' && req.url === '/stop') { send(200, { ok: true, stopping: true }); return setTimeout(() => shutdown(0), 100); }
    send(404, { ok: false, code: 'NOT_FOUND', error: `${req.method} ${req.url}` });
  } catch (e) {
    const code = e.code && /^[A-Z_]+$/.test(e.code) ? e.code : 'INTERNAL';
    send(200, { ok: false, code, error: e.message, ...(e.screenshot ? { screenshot: e.screenshot } : {}), ...(e.retry_after_s ? { retry_after_s: e.retry_after_s } : {}), ...(e.partial ? { partial: e.partial } : {}) });
  }
});
// Asks can legitimately run 10 minutes; Node's default 300s requestTimeout would cut them.
server.requestTimeout = 0; server.timeout = 0; server.keepAliveTimeout = 5000;

// Refuse to start if another daemon already answers on the socket (second line of
// defence behind the CLI's spawn lock); otherwise clear a stale socket file and listen.
const probe = http.request({ socketPath: SOCK, path: '/status', method: 'GET' }, () => {
  console.log('another daemon is already running; exiting'); process.exit(0);
});
probe.on('error', () => {
  try { fs.unlinkSync(SOCK); } catch (_) {}
  server.listen(SOCK, onListen);
});
probe.end();
function onListen() {
  fs.chmodSync(SOCK, 0o600); // only this user can drive the signed-in browser
  fs.writeFileSync(path.join(RUN, 'daemon.pid'), String(process.pid));
  console.log(`gemini-agent daemon ready pid=${process.pid} sock=${SOCK}`);
  // Startup health check (queued first, so the first ask waits ~10-20s behind it).
  // Catches page changes before they cost a real ask; skipped if one passed recently.
  if (Date.now() - (state.last_doctor_ok || 0) > DOCTOR_EVERY_MS) {
    enqueue('doctor:startup', async () => { busyTask = 'Startup health check'; return runDoctor('startup'); }).catch(e => log({ doctor: 'startup', ok: false, error: e.message }));
  }
}

// Idle exit: frees Chrome when nobody has used it for a while; the CLI restarts on demand.
setInterval(() => { if (!busy && queued === 0 && Date.now() - lastActivity > IDLE_EXIT_MS) shutdown(0); }, 60_000).unref();
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
