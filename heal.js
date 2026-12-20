// heal.js — non-sending health check that also REPAIRS selectors after a Gemini UI change.
//
// For each page element the tool depends on: verify the current selector by actually
// exercising the element (open the menu, see Send enable, ...). If it fails, try the
// built-in default, then candidates found the way a person would find the element (by
// accessible label / role / position near the prompt box). A candidate is saved to
// run/selectors.json only if it passes the SAME verification. Nothing is ever sent:
// the Send check types one character into the box and deletes it again.
//
// Used by: `gemini-agent doctor`, the daemon's startup check, and the daemon's single
// heal-and-retry when an ask fails with UI_CHANGED before its prompt was sent.
const fs = require('fs');
const path = require('path');
const { SEL, DEFAULT_SEL, setSelector, reloadSelectors, isSignedOut, GEMINI_URL } = require('./common');
const P = require('./page');

const LOG = path.join(__dirname, 'run', 'calls.jsonl');

/** Visible-element count for a CSS selector (-1 if the selector is invalid). */
function visibleCount(page, sel) {
  return page.evaluate((s) => {
    try {
      return [...document.querySelectorAll(s)].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
    } catch (_) { return -1; }
  }, sel);
}

/**
 * In-page candidate search for one key. Returns CSS selectors (deduped) built from the
 * most stable attribute available: data-test-id, then an aria-label PREFIX (labels like
 * "Open mode picker, currently Neon" carry a rotating suffix), then custom-element tags.
 * Each returned selector matches exactly one visible element.
 */
function findCandidates(page, key) {
  return page.evaluate((key) => {
    const vis = e => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    const esc = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const uniq = s => { try { return [...document.querySelectorAll(s)].filter(vis).length === 1; } catch (_) { return false; } };
    const selFor = e => {
      const tag = e.tagName.toLowerCase();
      const tid = e.getAttribute('data-test-id');
      if (tid && uniq(`[data-test-id="${esc(tid)}"]`)) return `[data-test-id="${esc(tid)}"]`;
      const aria = e.getAttribute('aria-label');
      if (aria) {
        const pre = aria.split(/,|\bcurrently\b/i)[0].trim();
        const s = `${tag}[aria-label^="${esc(pre)}" i]`;
        if (pre && uniq(s)) return s;
      }
      if (e.isContentEditable) {
        let p = e.parentElement; while (p && !p.tagName.includes('-')) p = p.parentElement;
        const s = p ? `${p.tagName.toLowerCase()} [contenteditable="true"]` : `${tag}[contenteditable="true"]`;
        if (uniq(s)) return s;
      }
      if (tag.includes('-') && uniq(tag)) return tag;
      return null;
    };
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(vis);
    const aria = b => b.getAttribute('aria-label') || '';
    let c = [];
    if (key === 'input') c = [...document.querySelectorAll('[contenteditable="true"],textarea,[role="textbox"]')].filter(vis);
    if (key === 'picker') c = buttons.filter(b => /mode|model|currently|helium|neon|everyday|deeper|\bauto\b|flash|\bpro\b|thinking/i.test(aria(b) + ' ' + b.innerText)
      && (b.hasAttribute('aria-haspopup') || b.hasAttribute('aria-expanded')));
    if (key === 'upload') c = buttons.filter(b => /upload|attach|add files|tools/i.test(aria(b)));
    if (key === 'send') c = buttons.filter(b => /^send|submit/i.test(aria(b)) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    return [...new Set(c.map(selFor).filter(Boolean))];
  }, key);
}

/**
 * Message elements (user bubble / model reply) can only be checked on a chat that has
 * turns. Gemini nests a turn as  <turn> <USER-TAG>…prompt…</USER-TAG> <REPLY-TAG>…</REPLY-TAG>.
 * For every element containing a known earlier prompt, walk up to the first custom element
 * that has a LATER custom sibling of a different tag with text: that's (user, reply).
 * Of all pairs found, the earliest user element in document order wins, skipping any that
 * is an ancestor of another candidate (a hidden copy of the prompt also lives inside the
 * reply's action bar, which the old "smallest element" rule wrongly picked).
 */
function findMessageCandidates(page, probe) {
  return page.evaluate((probe) => {
    const custom = e => e.tagName.includes('-');
    const hits = [...document.querySelectorAll('body *')].filter(e => (e.innerText || '').includes(probe));
    const pairs = [];
    for (const h of hits) {
      for (let a = h; a && a !== document.body; a = a.parentElement) {
        if (!custom(a) || !a.parentElement) continue;
        const sibs = [...a.parentElement.children];
        const later = sibs.slice(sibs.indexOf(a) + 1).find(e => custom(e) && e.tagName !== a.tagName && (e.innerText || '').trim());
        if (later) { pairs.push([a, later]); break; }
      }
    }
    const uniqPairs = pairs.filter(([a], i) => pairs.findIndex(([b]) => b === a) === i)
      .filter(([a]) => !pairs.some(([b]) => b !== a && a.contains(b)));
    uniqPairs.sort(([a], [b]) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    const best = uniqPairs[0];
    return {
      userQuery: best ? best[0].tagName.toLowerCase() : null,
      response: best ? best[1].tagName.toLowerCase() : null,
      considered: uniqPairs.map(([a, b]) => `${a.tagName.toLowerCase()} -> ${b.tagName.toLowerCase()}`),
    };
  }, probe);
}

/**
 * Verifies a (userQuery, response) selector pair on a chat page: both match, never nest,
 * alternate in document order (each user element precedes its reply), and the LAST user
 * element contains the chat's last known prompt.
 */
function verifyMessages(page, uq, resp, probe) {
  return page.evaluate(({ uq, resp, probe }) => {
    let U, R;
    try { U = [...document.querySelectorAll(uq)]; R = [...document.querySelectorAll(resp)]; } catch (_) { return false; }
    if (!U.length || !R.length) return false;
    if (U.some(u => R.some(r => u.contains(r) || r.contains(u)))) return false;
    const n = Math.min(U.length, R.length);
    for (let i = 0; i < n; i++) if (!(U[i].compareDocumentPosition(R[i]) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    return (U[U.length - 1].innerText || '').includes(probe);
  }, { uq, resp, probe });
}

/** Last logged prompt head for a chat that has a saved permalink with >=1 turn. */
function knownChat(state) {
  let lines = [];
  try { lines = fs.readFileSync(LOG, 'utf8').trim().split('\n').reverse(); } catch (_) {}
  for (const l of lines) {
    let r; try { r = JSON.parse(l); } catch (_) { continue; }
    const c = r.ok && r.head && state.chats && state.chats[r.chat];
    if (c && c.url && c.turns > 0) return { url: c.url, probe: r.head.replace(/\s+/g, ' ').trim().slice(0, 30) };
  }
  return null;
}

/**
 * Runs every check on `page` (navigates it). With heal=false only reports.
 * Result: { ok, signed_in, current_mode, modes, checks: {key: {status, selector, error?}},
 *           healed: [{key, from, to}] }  status ∈ ok | healed | broken | unverified | skipped
 */
async function doctor(page, { heal = true, state = {} } = {}) {
  reloadSelectors();
  const r = { ok: false, signed_in: false, current_mode: null, modes: [], checks: {}, healed: [] };

  // Verify `key` with `test(selector) -> bool`; on failure try default + candidates.
  async function check(key, test, candidates = async () => findCandidates(page, key)) {
    const cur = SEL[key];
    const safe = async (s) => { try { return await test(s); } catch (_) { return false; } };
    if (await safe(cur)) return (r.checks[key] = { status: 'ok', selector: cur });
    if (!heal) return (r.checks[key] = { status: 'broken', selector: cur });
    const tries = [...new Set([DEFAULT_SEL[key], ...(await candidates().catch(() => []))])].filter(s => s && s !== cur);
    for (const cand of tries) {
      if (await safe(cand)) {
        setSelector(key, cand, { healed_from: cur });
        r.healed.push({ key, from: cur, to: cand });
        return (r.checks[key] = { status: 'healed', selector: cand });
      }
    }
    r.checks[key] = { status: 'broken', selector: cur, tried: tries.length };
  }

  await P.emulateFocus(page).catch(() => {});
  await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded' });
  await page.locator(SEL.input).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(2000); // header + prompt bar render after the box
  r.signed_in = !(await isSignedOut(page));
  if (!r.signed_in) { r.error = 'signed out — run: gemini-agent login'; return r; }

  // 1. Prompt box
  await check('input', async s => (await visibleCount(page, s)) >= 1);

  // 2. Mode picker + its options (open the menu, read options, close)
  await check('picker', async s => {
    await page.locator(s).first().click({ timeout: 5000 });
    const ok = await page.locator(SEL.modeOption).first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    if (ok) r.modes = (await page.locator(SEL.modeOption).allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    return ok;
  });
  r.current_mode = await P.currentModeLabel(page);
  r.checks.modeOption = r.modes.length ? { status: 'ok', selector: SEL.modeOption } : { status: 'broken', selector: SEL.modeOption };

  // 3. Upload button (must open a menu with "Upload files")
  await check('upload', async s => {
    await page.locator(s).first().click({ timeout: 5000 });
    const ok = await page.getByRole('menuitem', { name: /^upload files/i }).first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    return ok;
  });

  // 4. Send button: type ONE character (never Enter), Send must become enabled, then clear.
  if (r.checks.input.status !== 'broken') {
    const box = page.locator(SEL.input).first();
    await box.click().catch(() => {}); await box.fill('x').catch(() => {});
    await page.waitForTimeout(600);
    await check('send', async s => { const b = page.locator(s).first(); return (await b.count()) > 0 && (await b.isEnabled({ timeout: 2000 })); });
    await box.fill('').catch(() => {});
  } else r.checks.send = { status: 'skipped', reason: 'prompt box broken' };

  // 5. Message elements, on a saved chat with known content (skipped if none yet).
  const kc = knownChat(state);
  if (kc) {
    await page.goto(kc.url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((p) => document.body.innerText.includes(p), kc.probe, { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    // Checked as a PAIR: a user selector is only right relative to the reply selector.
    const curOk = await verifyMessages(page, SEL.userQuery, SEL.response, kc.probe).catch(() => false);
    if (curOk) r.checks.userQuery = r.checks.response = { status: 'ok' };
    else if (!heal) r.checks.userQuery = r.checks.response = { status: 'broken' };
    else {
      const tries = [[DEFAULT_SEL.userQuery, DEFAULT_SEL.response]];
      const f = await findMessageCandidates(page, kc.probe).catch(() => ({}));
      if (f.userQuery && f.response) tries.push([f.userQuery, f.response]);
      let fixed = null;
      for (const [u, q] of tries) if (await verifyMessages(page, u, q, kc.probe).catch(() => false)) { fixed = [u, q]; break; }
      if (fixed) {
        for (const [k, v] of [['userQuery', fixed[0]], ['response', fixed[1]]]) {
          if (SEL[k] !== v) { r.healed.push({ key: k, from: SEL[k], to: v }); setSelector(k, v, { healed_from: SEL[k] }); }
          r.checks[k] = { status: 'healed', selector: v };
        }
      } else r.checks.userQuery = r.checks.response = { status: 'broken', considered: f.considered };
    }
  } else {
    r.checks.userQuery = r.checks.response = { status: 'skipped', reason: 'no saved chat with turns yet' };
  }

  // 6. Stop button only exists while generating; can't be checked without sending.
  r.checks.stop = { status: 'unverified', selector: SEL.stop, reason: 'only visible during generation' };

  r.ok = Object.values(r.checks).every(c => ['ok', 'healed', 'unverified', 'skipped'].includes(c.status));
  if (!r.ok) r.next_step = 'Selectors could not be healed automatically. Run `gemini-agent inspect` (and `peek`) to see the page, then `gemini-agent selectors set <key> "<css>"` and re-run doctor.';
  return r;
}

/**
 * Page dump for a human/Claude fixing selectors by hand: visible buttons with their
 * labels/test ids, editable fields, and custom-element tag counts.
 */
function inspect(page) {
  return page.evaluate(() => {
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(vis).map(b => ({
      aria: b.getAttribute('aria-label') || undefined, text: (b.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40) || undefined,
      test_id: b.getAttribute('data-test-id') || undefined, popup: b.getAttribute('aria-haspopup') || undefined,
      disabled: b.disabled || b.getAttribute('aria-disabled') === 'true' || undefined,
    }));
    const editables = [...document.querySelectorAll('[contenteditable="true"],textarea,[role="textbox"]')].filter(vis).map(e => ({
      tag: e.tagName.toLowerCase(), role: e.getAttribute('role') || undefined, parent_custom: (() => { let p = e.parentElement; while (p && !p.tagName.includes('-')) p = p.parentElement; return p && p.tagName.toLowerCase(); })(),
    }));
    const tags = {};
    document.querySelectorAll('*').forEach(e => { if (e.tagName.includes('-')) tags[e.tagName.toLowerCase()] = (tags[e.tagName.toLowerCase()] || 0) + 1; });
    const custom_tags = Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 40);
    return { url: location.href, buttons, editables, custom_tags };
  });
}

module.exports = { doctor, inspect };
