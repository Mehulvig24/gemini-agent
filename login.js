// Interactive sign-in (run via `gemini-agent login`, which stops the daemon first so the
// profile is free). Opens a visible window and waits for the USER to close it — no
// auto-detection: two earlier versions guessed completion and closed mid-sign-in.
//
// Close detection polls ctx.pages() because on macOS closing the last window does NOT
// quit Chrome, so the context 'close' event never fires (the previous version hung).
const { launch, GEMINI_URL } = require('./common');

(async () => {
  const ctx = await launch({ hidden: false });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(GEMINI_URL);
  console.log('Sign in with the Education account, confirm your chats show in the sidebar, then close the window.');
  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline && ctx.pages().length > 0) await new Promise(r => setTimeout(r, 1000));
  await ctx.close().catch(() => {});
  console.log(ctx.pages().length ? 'LOGIN_TIMEOUT (20 min)' : 'Window closed. Verify with: gemini-agent doctor');
})();
