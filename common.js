// Shared launch config for the Gemini web bridge.
// Uses the system Google Chrome (channel: 'chrome') with a dedicated persistent profile
// in ./profile so the Google session cookie survives between runs. The profile is NOT
// the user's everyday Chrome profile: Chrome locks a profile dir to one process, and
// isolating it keeps this tool from touching real browsing state.
const path = require('path');
const { execSync } = require('child_process');
const { chromium } = require('playwright');

const PROFILE_DIR = path.join(__dirname, 'profile');
const GEMINI_URL = 'https://gemini.google.com/app';

// Every page element the tool touches, as CSS. Gemini's DOM is undocumented and changes,
// so these are DEFAULTS: heal.js can replace any key with a verified alternative, which is
// persisted in run/selectors.json and applied by mutating SEL in place (all modules hold
// the same object, so a heal takes effect immediately everywhere).
const DEFAULT_SEL = {
  input: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
  send: 'button[aria-label*="Send message" i], button[aria-label="Send" i], button.send-button',
  stop: 'button[aria-label*="Stop" i]',
  picker: '[data-test-id="bard-mode-menu-button"], button[aria-label^="Open mode picker" i]',
  modeOption: '[role="menuitemradio"]',
  upload: 'button[aria-label="Upload & tools" i], button[aria-label*="upload" i][aria-haspopup]',
  userQuery: 'user-query',
  response: 'model-response',
  responseText: 'message-content, .markdown',
};
const SEL_FILE = path.join(__dirname, 'run', 'selectors.json');
const SEL = { ...DEFAULT_SEL };

/** Re-reads run/selectors.json ({key: {selector, healed_at, from}}) onto SEL. Cheap; the
 *  daemon calls it before every job so a manual `selectors set` applies without restart. */
function reloadSelectors() {
  let o = {};
  try { o = JSON.parse(require('fs').readFileSync(SEL_FILE, 'utf8')); } catch (_) {}
  for (const k of Object.keys(DEFAULT_SEL)) SEL[k] = (o[k] && o[k].selector) || DEFAULT_SEL[k];
  return o;
}

/** Persists an override for `key` (null = back to default) and applies it to SEL. */
function setSelector(key, selector, meta = {}) {
  if (!(key in DEFAULT_SEL)) throw new Error(`unknown selector key "${key}"; keys: ${Object.keys(DEFAULT_SEL).join(', ')}`);
  const fs = require('fs');
  const o = reloadSelectors();
  if (selector && selector !== DEFAULT_SEL[key]) o[key] = { selector, set_at: new Date().toISOString(), ...meta };
  else delete o[key];
  fs.mkdirSync(path.dirname(SEL_FILE), { recursive: true });
  fs.writeFileSync(SEL_FILE, JSON.stringify(o, null, 2), { mode: 0o600 });
  reloadSelectors();
}
reloadSelectors();

/**
 * Builds a non-headless-looking UA string from the installed Chrome's version.
 * Headless Chrome advertises "HeadlessChrome/x" in its UA, which Google uses to
 * serve degraded or blocked pages; substituting the real desktop UA avoids that.
 */
function desktopUserAgent() {
  let ver = '131.0.0.0';
  try {
    ver = execSync(
      'defaults read "/Applications/Google Chrome.app/Contents/Info" CFBundleShortVersionString',
      { encoding: 'utf8' }
    ).trim();
  } catch (_) { /* fall back to a plausible version */ }
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
}

/**
 * Launches a persistent Chrome context on PROFILE_DIR.
 * --enable-automation is dropped and AutomationControlled disabled because Google's
 * sign-in page refuses ("This browser may not be secure") when either is present.
 */
//
// `hidden` (default for gem.js) is NOT Chrome's --headless: signed-in Gemini (Edu tier)
// accepts the prompt in true headless mode but never streams a reply (observed: stuck on
// pending-response for 150s+, while the identical call headed replied in ~16s). Instead
// we run a normal headed Chrome with its window parked far off-screen, which Google
// treats as an ordinary browser. The --disable-backgrounding/renderer flags Playwright
// already passes stop an unfocused window from being throttled.
/**
 * The app the user is currently in: { pid, bundle } via lsappinfo (built into macOS, no
 * Automation permission needed). null if unavailable.
 */
function frontmostApp() {
  try {
    const out = execSync('lsappinfo info -only pid -only bundleid "$(lsappinfo front)"', { encoding: 'utf8', shell: '/bin/zsh' });
    const pid = (out.match(/"pid"=(\d+)/) || [])[1];
    const bundle = (out.match(/"CFBundleIdentifier"="([^"]+)"/) || [])[1];
    return pid && bundle ? { pid: +pid, bundle } : null;
  } catch (_) { return null; }
}

/**
 * Hands focus back to the user's app after Chrome launches. A single `open -b` right
 * after launch was not enough (observed: Chrome's window appeared a beat later and took
 * focus again), so poll for up to 5s: whenever the front app is not the user's (by pid),
 * re-activate it; finish once it has stayed in front for 1s.
 */
async function restoreFocus(user) {
  if (!user) return;
  const deadline = Date.now() + 5000;
  let okSince = 0;
  while (Date.now() < deadline) {
    const now = frontmostApp();
    if (now && now.pid === user.pid) {
      if (!okSince) okSince = Date.now();
      else if (Date.now() - okSince >= 1000) return;
    } else {
      okSince = 0;
      try { execSync(`open -b ${JSON.stringify(user.bundle)}`); } catch (_) {}
    }
    await new Promise(r => setTimeout(r, 250));
  }
}

async function launch({ hidden = true } = {}) {
  clearStaleLocks();
  const args = ['--disable-blink-features=AutomationControlled'];
  if (hidden) args.push('--window-position=-32000,-32000', '--window-size=1280,900');
  // macOS activates any app it launches, so starting Chrome pulled the user's screen to
  // it. Remember the user's app (pid + bundle) and hand focus back after launch — see
  // restoreFocus(). `open -b` needs no Automation permission.
  const userApp = hidden ? frontmostApp() : null;
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'],
    args,
  });
  await restoreFocus(userApp);
  return ctx;
}

/**
 * Removes Chrome's Singleton{Lock,Cookie,Socket} files from PROFILE_DIR, but ONLY when no
 * process has this profile open. An interrupted run (Ctrl-C, killed task) leaves these
 * behind and every later launch then aborts with "Failed to create a ProcessSingleton".
 * The pgrep guard ensures we never yank the lock out from under a live Chrome, which
 * could corrupt the profile.
 */
function clearStaleLocks() {
  try {
    execSync(`pgrep -f "user-data-dir=${PROFILE_DIR}"`, { stdio: 'ignore' });
    return; // pgrep exit 0 => a live Chrome owns the profile; leave locks alone
  } catch (_) { /* exit 1 => no owner; locks (if any) are stale */ }
  const fs = require('fs');
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { fs.unlinkSync(path.join(PROFILE_DIR, f)); } catch (_) {}
  }
}

/**
 * Locates the model ("mode") picker in the prompt bar. Keyed on its stable
 * data-test-id, NOT its label: the label is a rotating codename ("Neon", "Helium").
 * Falls back to the aria-label prefix "Open mode picker" if Google renames the test id.
 * Returns a Playwright Locator (re-resolves on use).
 */
function modelPicker(page) {
  return page.locator(SEL.picker).first();
}

/**
 * True when the page is the anonymous (signed-out) Gemini experience.
 * The prompt box alone is NOT a signed-in signal: Gemini serves a working chat to
 * logged-out visitors, with a "Sign in" button in the header and sidebar. We treat the
 * presence of any visible "Sign in" link/button as signed out. Call after the page has
 * settled (the header renders after the prompt box).
 */
async function isSignedOut(page) {
  const n = await page.getByRole('button', { name: /^sign in$/i })
    .or(page.getByRole('link', { name: /^sign in$/i })).count();
  return n > 0;
}

module.exports = { launch, modelPicker, isSignedOut, SEL, DEFAULT_SEL, SEL_FILE, setSelector, reloadSelectors, GEMINI_URL, PROFILE_DIR };
