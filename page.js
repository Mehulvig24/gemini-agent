// page.js — every interaction with a Gemini chat tab lives here, so DOM breakage is
// fixed in one place. Stateless helpers over a Playwright Page; the daemon owns pages.
const { SEL, GEMINI_URL, modelPicker, isSignedOut } = require('./common');

const STABLE_MS = 2500;        // reply text must be unchanged this long to count as done
const POLL_MS = 500;

// Canned soft-refusals Gemini returns instead of an answer (observed when identical
// prompts were spammed). Only treated as a refusal when the WHOLE reply is short, so a
// real answer that happens to quote one of these phrases is not misclassified.
const REFUSALS = [
  /having a hard time fulfilling your request/i,
  /^something went wrong/i,
  /i('|’)m (not able|unable) to help with that/i,
  /i can('|’)t help with that/i,
];

// Mode names the CLI accepts -> substring matched against the menu option text
// ("Auto | Adapts…", "Everyday help | Helium", "Deeper analysis | Neon").
const MODES = { auto: 'auto', everyday: 'everyday', deeper: 'deeper' };

// Gemini silently swaps models under load and says so in a notice BELOW the reply
// (outside message-content, so it never appears in the extracted markdown), e.g.
// "Neon is in high demand right now. Another model was used for this response."
const FALLBACK_RE = /(in high demand right now|another model was used for this response)/gi;

/**
 * Counts model-fallback notices on the whole page. Compared before vs after a send,
 * so notices from earlier turns of a long chat are not attributed to this reply.
 * Returns { n, lines } where lines are the notice lines currently on the page.
 */
async function fallbackNotices(page) {
  return page.evaluate((src) => {
    const re = new RegExp(src, 'gi');
    const text = document.body.innerText;
    const lines = text.split('\n').map(l => l.trim()).filter(l => new RegExp(src, 'i').test(l));
    return { n: (text.match(re) || []).length, lines };
  }, FALLBACK_RE.source);
}

class GemError extends Error {
  /** code: SIGNED_OUT | REFUSED | TIMEOUT | UI_CHANGED | BAD_MODE | INTERNAL */
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

/**
 * Makes the page behave as focused (document.hasFocus() true, focus events delivered)
 * even while the user is in another app, via the DevTools Emulation domain. Idempotent
 * per page; lets us drop bringToFront(), which stole OS focus on every call.
 */
async function emulateFocus(page) {
  if (page.__gemFocus) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Keep the compositor producing frames while the window is hidden/occluded/on another
  // Space. Without frames Gemini's streamed reply sits unpainted (observed: reply text
  // appeared all at once after ~88s). A tiny, rarely-sampled screencast forces frames;
  // every frame must be acked or Chrome stops sending them.
  cdp.on('Page.screencastFrame', (e) => { cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {}); });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 64, maxHeight: 64, everyNthFrame: 10 }).catch(() => {});
  page.__gemFocus = true;
}

/**
 * Navigates `page` to a conversation URL (or a fresh chat when url is null) and waits
 * until the prompt box is usable. Throws SIGNED_OUT if the session cookie is gone
 * (anonymous Gemini still renders a prompt box, so the box alone proves nothing).
 */
async function openChat(page, url) {
  await emulateFocus(page);
  await page.goto(url || GEMINI_URL, { waitUntil: 'domcontentloaded' });
  const input = page.locator(SEL.input).first();
  await input.waitFor({ state: 'visible', timeout: 45_000 })
    .catch(() => { throw new GemError('UI_CHANGED', `prompt box not found at ${page.url()}`); });
  await page.waitForTimeout(1500); // header (Sign in button) renders after the prompt box
  if (await isSignedOut(page)) throw new GemError('SIGNED_OUT', 'Gemini session is signed out');
}

/** Current mode label from the picker's aria-label ("Open mode picker, currently Neon"). */
async function currentModeLabel(page) {
  const aria = await modelPicker(page).getAttribute('aria-label', { timeout: 5000 }).catch(() => null);
  return aria ? aria.replace(/^.*currently\s*/i, '').trim() : null;
}

/**
 * Selects a mode via the picker menu. Options are role=menuitemradio; matched by
 * case-insensitive substring so rotating codenames don't matter. Throws BAD_MODE listing
 * the real options when nothing matches. Returns the picker's resulting label.
 */
async function selectMode(page, mode) {
  const want = MODES[mode];
  if (!want) throw new GemError('BAD_MODE', `unknown mode "${mode}"; use ${Object.keys(MODES).join('|')}`);
  const picker = modelPicker(page);
  // On a reopened conversation (/app/<id>) the prompt bar, picker included, renders well
  // after the prompt box (observed: missing at +1.5s). Wait for it explicitly.
  await picker.waitFor({ state: 'visible', timeout: 30_000 })
    .catch(() => { throw new GemError('UI_CHANGED', 'mode picker not found'); });
  await picker.click({ timeout: 10_000 }).catch(() => { throw new GemError('UI_CHANGED', 'mode picker not clickable'); });
  const opts = page.locator(SEL.modeOption);
  await opts.first().waitFor({ state: 'visible', timeout: 10_000 })
    .catch(() => { throw new GemError('UI_CHANGED', 'mode menu did not open'); });
  const texts = (await opts.allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
  const idx = texts.findIndex(t => t.toLowerCase().includes(want));
  if (idx < 0) { await page.keyboard.press('Escape'); throw new GemError('BAD_MODE', `mode not offered; options: ${texts.join(' / ')}`); }
  const opt = opts.nth(idx);
  if ((await opt.getAttribute('aria-checked')) === 'true') await page.keyboard.press('Escape');
  else await opt.click();
  await page.waitForTimeout(400);
  return currentModeLabel(page);
}

/**
 * Converts the last reply's message-content DOM to Markdown, in-page. Scoped to
 * message-content of the LAST model-response so suggestion chips / action buttons
 * outside it (which leaked a stray "Yes" into innerText before) are excluded.
 * Handles headings, paragraphs, lists (nested), code blocks with language, inline code,
 * bold/italic, links, tables, blockquotes, hr. Anything else falls back to its text.
 */
async function lastReplyMarkdown(page) {
  return page.evaluate(({ response }) => {
    const all = document.querySelectorAll(response);
    if (!all.length) return '';
    const root = all[all.length - 1].querySelector('message-content') || all[all.length - 1];
    const inline = (n) => [...n.childNodes].map(c => {
      if (c.nodeType === 3) return c.textContent;
      if (c.nodeType !== 1) return '';
      const t = c.tagName.toLowerCase();
      if (t === 'pre' || t === 'code-block') {
        // Block code nested in a list item / paragraph: emit a real fenced block.
        // Previously flattened to inline text ("Python`...`"), losing line breaks.
        const code = c.querySelector('code') || c;
        const lang = (c.querySelector('.code-block-decoration span, [class*="language"]')?.textContent || '').trim().toLowerCase();
        return '\n```' + (lang.length < 20 ? lang : '') + '\n' + code.textContent.replace(/\n$/, '') + '\n```\n';
      }
      if (/^(mat-icon|button)$/.test(t) || c.classList?.contains('code-block-decoration')) return '';
      if (t === 'code') return '`' + c.textContent + '`';
      if (t === 'b' || t === 'strong') return '**' + inline(c) + '**';
      if (t === 'i' || t === 'em') return '*' + inline(c) + '*';
      if (t === 'a') return `[${inline(c)}](${c.getAttribute('href') || ''})`;
      if (t === 'br') return '\n';
      if (/^(button|mat-icon|sources-carousel|source-footnote|sup)$/.test(t)) return '';
      return inline(c);
    }).join('');
    const block = (n, depth = 0) => {
      const out = [];
      for (const c of n.children) {
        const t = c.tagName.toLowerCase();
        if (/^h[1-6]$/.test(t)) out.push('#'.repeat(+t[1]) + ' ' + inline(c).trim());
        else if (t === 'p') out.push(inline(c).trim());
        else if (t === 'pre' || t === 'code-block') {
          const code = c.querySelector('code') || c;
          const lang = (c.querySelector('.code-block-decoration span, [class*="language"]')?.textContent || '').trim().toLowerCase();
          out.push('```' + (lang.length < 20 ? lang : '') + '\n' + code.textContent.replace(/\n$/, '') + '\n```');
        } else if (t === 'ul' || t === 'ol') {
          let i = 1;
          for (const li of c.children) {
            const nested = [...li.children].filter(x => /^(ul|ol)$/i.test(x.tagName));
            const clone = li.cloneNode(true);
            clone.querySelectorAll('ul,ol').forEach(x => x.remove());
            const bullet = t === 'ol' ? `${i++}.` : '-';
            // Keep newlines when the item holds a fenced block; otherwise join onto one line.
            const body = inline(clone).trim();
            out.push('  '.repeat(depth) + bullet + ' ' + (body.includes('```') ? body.replace(/\n/g, '\n' + '  '.repeat(depth + 1)) : body.replace(/\n+/g, ' ')));
            for (const nl of nested) { const w = document.createElement('div'); w.appendChild(nl.cloneNode(true)); out.push(block(w, depth + 1)); }
          }
        } else if (t === 'table') {
          const rows = [...c.querySelectorAll('tr')].map(r => [...r.children].map(td => inline(td).trim().replace(/\|/g, '\\|')));
          // One block for the whole table: pushing rows separately joined them with blank
          // lines, which breaks markdown table rendering.
          if (rows.length) {
            out.push(['| ' + rows[0].join(' | ') + ' |', '|' + rows[0].map(() => '---').join('|') + '|',
                      ...rows.slice(1).map(r => '| ' + r.join(' | ') + ' |')].join('\n'));
          }
        } else if (t === 'blockquote') out.push(block(c, depth).split('\n').map(l => '> ' + l).join('\n'));
        else if (t === 'hr') out.push('---');
        else if (/^(button|mat-icon|sources-carousel|response-element-actions)$/.test(t)) continue;
        else if (c.children.length) out.push(block(c, depth));
        else if (c.textContent.trim()) out.push(c.textContent.trim());
      }
      return out.filter(Boolean).join(depth ? '\n' : '\n\n');
    };
    return block(root).replace(/\n{3,}/g, '\n\n').trim();
  }, SEL);
}

/** Plain innerText of the last reply (used for the cheap "still streaming?" check). */
async function lastReplyText(page) {
  return page.evaluate(({ response }) => {
    const all = document.querySelectorAll(response);
    if (!all.length) return '';
    const last = all[all.length - 1];
    return (last.querySelector('message-content') || last).innerText.trim();
  }, SEL);
}

/**
 * Submits the filled prompt and CONFIRMS it left the box. Pressing Enter blind failed:
 * while an attachment is still processing Gemini keeps Send disabled and ignores Enter,
 * so the prompt sat unsent and the caller waited for a reply that was never requested.
 * Loop (<=90s): click Send when enabled; done once a new user-query bubble exists or the
 * box is empty. Throws NOT_SENT otherwise.
 */
async function submit(page, prompt) {
  const queries = await page.locator(SEL.userQuery).count();
  const responses = await page.locator(SEL.response).count();
  const input = page.locator(SEL.input).first();
  const sendBtn = page.locator(SEL.send).first();
  const probe = prompt.trim().slice(0, 40);
  // Sent = ANY of: a new user bubble, a new reply element, or a visible Stop button.
  // Relying on the user bubble alone meant a renamed bubble element would read as "not
  // sent", and the refill-and-click loop below would then send the prompt AGAIN.
  const sent = async () => (await page.locator(SEL.userQuery).count()) > queries
    || (await page.locator(SEL.response).count()) > responses
    || (await page.locator(SEL.stop).count()) > 0;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await sent()) return;
    // The box can be wiped after filling (observed: attachment chip landing re-renders
    // it, leaving only the placeholder). Re-verify and refill before every click.
    const boxText = (await input.innerText().catch(() => '')).trim();
    if (!boxText.includes(probe.replace(/\s+/g, ' ').slice(0, 20))) { await input.click().catch(() => {}); await input.fill(prompt); await page.waitForTimeout(500); }
    const enabled = await sendBtn.isEnabled({ timeout: 1000 }).catch(() => false);
    if (enabled) await sendBtn.click({ timeout: 2000 }).catch(() => {});
    else if (!(await sendBtn.count())) await page.keyboard.press('Enter'); // no button found: fall back
    await page.waitForTimeout(1500);
  }
  if (await sent()) return;
  throw new GemError('NOT_SENT', 'prompt was not accepted within 90s (no message bubble appeared; Send disabled or box wiped)');
}

/** Clicks Stop if a generation is running, so a timed-out request is not left pending. */
async function stopGeneration(page) {
  const stop = page.locator(SEL.stop);
  if (await stop.count()) { await stop.first().click().catch(() => {}); await page.waitForTimeout(1000); }
}

/**
 * Sends one prompt into the chat open on `page` and resolves with the reply.
 * Completion = Stop button absent AND reply text unchanged for STABLE_MS (either alone is
 * unreliable: Stop flickers; deeper mode pauses mid-stream while thinking).
 * Returns { markdown, ms: {first_token, gen}, url } — url is the conversation permalink
 * (/app/<id>), which only exists after the first reply in a new chat.
 */
async function send(page, prompt, { timeoutMs = 600_000, shouldCancel = () => false } = {}) {
  // Cooperative cancellation: every wait loop below polls shouldCancel(); on true we click
  // Gemini's Stop (so nothing keeps generating server-side) and throw CANCELLED.
  const checkCancel = async () => {
    if (shouldCancel()) { await stopGeneration(page); throw new GemError('CANCELLED', 'cancelled on request'); }
  };
  // No bringToFront(): on macOS it activates Chrome and yanks the user's screen/Space to
  // it on every send. Instead the daemon keeps exactly ONE tab (always the active tab of
  // its window, so it renders) and emulateFocus() makes the page believe it has focus.
  const input = page.locator(SEL.input).first();
  const before = await page.locator(SEL.response).count();
  const notices0 = await fallbackNotices(page);
  await input.click();
  await input.fill(prompt);
  // A late re-render can wipe the box between fill and Enter; refill once if so.
  if (!(await input.innerText()).trim()) await input.fill(prompt);
  // The prompt box silently caps pasted text (~33K chars observed). Refuse rather than
  // send a truncated prompt; innerText collapses some whitespace, hence the 0.97 slack.
  const boxLen = (await input.innerText()).length;
  if (boxLen < prompt.length * 0.97) {
    await input.fill('');
    throw new GemError('TOO_LONG', `prompt is ${prompt.length} chars but the box only accepted ${boxLen}; pass large content with -f (uploaded as a file) instead`, { accepted: boxLen });
  }
  await checkCancel();
  await submit(page, prompt);
  const tSend = Date.now();

  // Wait for the first reply text. Deeper mode can think SILENTLY for minutes (observed
  // >120s with an uploaded 58 KB file) while showing only the Stop button, so a fixed
  // first-token cutoff killed live generations. Rule: keep waiting while Stop is visible
  // (generation in progress) up to the overall timeout; fail early only if there is
  // neither reply text nor a Stop button for IDLE_FAIL_MS (nothing is happening).
  const IDLE_FAIL_MS = 90_000;
  let idleSince = Date.now(), started = false;
  while (Date.now() - tSend < timeoutMs) {
    const hasText = await page.evaluate(({ sel, n }) => {
      const a = document.querySelectorAll(sel);
      return a.length > n && a[a.length - 1].innerText.trim().length > 0;
    }, { sel: SEL.response, n: before });
    if (hasText) { started = true; break; }
    await checkCancel();
    if (await page.locator(SEL.stop).count()) idleSince = Date.now();
    else if (Date.now() - idleSince > IDLE_FAIL_MS) break;
    await page.waitForTimeout(1000);
  }
  if (!started) {
    await stopGeneration(page);
    throw new GemError('TIMEOUT', Date.now() - tSend >= timeoutMs
      ? `no reply text within ${Math.round(timeoutMs / 1000)}s (model still thinking)`
      : `generation never started (no reply and no Stop button for ${IDLE_FAIL_MS / 1000}s)`);
  }
  const firstToken = Date.now() - tSend;

  let last = '', lastChange = Date.now(), done = false;
  while (Date.now() - tSend < timeoutMs) {
    await page.waitForTimeout(POLL_MS);
    await checkCancel();
    const txt = await lastReplyText(page);
    if (txt !== last) { last = txt; lastChange = Date.now(); continue; }
    if (!(await page.locator(SEL.stop).count()) && Date.now() - lastChange >= STABLE_MS) { done = true; break; }
  }
  if (!done) {
    await stopGeneration(page);
    throw new GemError('TIMEOUT', `reply did not finish within ${Math.round(timeoutMs / 1000)}s`, { partial: await lastReplyMarkdown(page) });
  }
  const markdown = (await lastReplyMarkdown(page)) || last;
  if (markdown.length < 300 && REFUSALS.some(r => r.test(markdown.trim())))
    throw new GemError('REFUSED', `Gemini refused: "${markdown.trim()}"`);
  // text_done = when the reply text last changed; gen - text_done is pure detection lag
  // (should be ~STABLE_MS). A large gap means we waited on the Stop button, not the model.
  // The notice renders after the reply settles; give it a moment before checking.
  await page.waitForTimeout(1000);
  const notices1 = await fallbackNotices(page);
  const fallback = notices1.n > notices0.n ? (notices1.lines.slice(-2).join(' ') || 'model fallback notice') : null;
  return { markdown, fallback, ms: { first_token: firstToken, text_done: lastChange - tSend, gen: Date.now() - tSend }, url: page.url() };
}

/**
 * Attaches local files through Gemini's own upload flow (prompt bar "Upload & tools" ->
 * "Upload files"). Playwright intercepts the resulting file chooser, so no OS dialog
 * appears. Used for content too large for the ~33K-char prompt box. Waits until each
 * file's name is shown in the prompt bar and no progress indicator remains.
 */
async function attachFiles(page, files) {
  const path = require('path');
  await page.locator(SEL.upload).first().click({ timeout: 10_000 })
    .catch(() => { throw new GemError('UI_CHANGED', 'upload menu button not found'); });
  // Target by accessible name and wait for visibility: clicking during the menu's open
  // animation was silently ignored (no filechooser event). Verified working this way.
  const item = page.getByRole('menuitem', { name: /^upload files/i }).first();
  await item.waitFor({ state: 'visible', timeout: 10_000 })
    .catch(() => { throw new GemError('UI_CHANGED', '"Upload files" menu item not found'); });
  await page.waitForTimeout(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 10_000 }),
    item.click(),
  ]).catch(() => { throw new GemError('UI_CHANGED', 'upload file chooser did not open'); });
  await chooser.setFiles(files);
  // Gemini's chip shows the file name WITHOUT its extension ("aidress_cli", not
  // "aidress_cli.py"); matching the full basename never succeeded and stalled every upload.
  const names = files.map(f => path.basename(f, path.extname(f)));
  try {
    await page.waitForFunction((ns) => {
      const t = document.body.innerText;
      // Only VISIBLE spinners count: Gemini keeps a zero-size mat-progress-spinner in the
      // DOM permanently, and treating its mere presence as "uploading" waited forever.
      const busy = [...document.querySelectorAll('[role="progressbar"], mat-progress-spinner, .loading-indicator')]
        .some(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      return ns.every(n => t.includes(n)) && !busy;
    }, names, { timeout: 120_000, polling: 500 });
  } catch (_) { throw new GemError('UI_CHANGED', `attachments did not finish uploading: ${names.join(', ')}`); }
  await page.waitForTimeout(1000);
}

module.exports = { openChat, emulateFocus, selectMode, currentModeLabel, send, attachFiles, stopGeneration, GemError, MODES };
