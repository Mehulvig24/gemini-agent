# gemini-agent

Use the **Gemini web app on a Google Education account** (unlimited chat, but no Gemini
CLI / API / Antigravity) as a **background worker for Claude Code**. Claude hands it big,
self-contained jobs — reviewing large files, answering questions about long logs, drafting
docs, generating test ideas — to save Claude usage, then verifies what comes back.

It drives a real, signed-in Chrome window with Playwright. The window is parked off-screen,
so it never takes over your screen.

```
Claude Code ──bash──▶ gemini-agent (CLI) ──unix socket──▶ daemon ──Playwright──▶ Chrome (off-screen) ──▶ gemini.google.com
```

> **Account note:** this automates a school-administered Google account through its web
> UI. Google doesn't offer an official way to do that, so keep usage reasonable (the
> daemon enforces one prompt at a time with a 15s gap) and **never send secrets,
> credentials or customer data**.

---

## Requirements

- macOS (focus handling uses `lsappinfo`/`open`)
- Node.js ≥ 18 — `brew install node`
- Google Chrome in `/Applications`
- A Google **Education** account with Gemini
- Claude Code

## Install

```bash
git clone <this repo> ~/gem-bridge      # ~/gem-bridge is the expected location
cd ~/gem-bridge && ./install.sh
gemini-agent login                       # visible window: sign in with your EDU account, then CLOSE the window
gemini-agent doctor                      # should end with  "ok": true
```

`gemini-agent login` uses a **separate Chrome profile** in `~/gem-bridge/profile/` — it
never touches your everyday Chrome. That folder holds your Google session cookies: it is
git-ignored; never share or commit it.

Make sure `~/.local/bin` is on your PATH.

## Claude Code setup

Three things make Claude use it well (the setup prompt in
[`docs/SETUP_PROMPT.md`](docs/SETUP_PROMPT.md) has Claude do all of this for you):

1. **Skill** — `install.sh` copies [`claude/SKILL.md`](claude/SKILL.md) to
   `~/.claude/skills/gemini-agent/`. It teaches Claude how to call, monitor, cancel and
   repair the tool.
2. **Auto-use rule** — append [`claude/CLAUDE.md-snippet.md`](claude/CLAUDE.md-snippet.md)
   to `~/.claude/CLAUDE.md` (user-level, loaded by every session). This is what makes
   Claude delegate **on its own** whenever a task fits.
3. **Permission** — add `"Bash(gemini-agent *)"` to `permissions.allow` in
   `~/.claude/settings.json`, so calls don't prompt every time.

### Status line

[`statusline/agent_gem.py`](statusline/agent_gem.py) shows what Gemini is doing at the
bottom of Claude Code:

```
✦ agent-gem off
✦ agent-gem idle
✦ agent-gem Review auth.py for bugs · Neon · 1m12s +1q
✦ agent-gem cooldown 8m
```

- **No status line yet:** in `~/.claude/settings.json`
  ```json
  "statusLine": { "type": "command", "command": "python3 ~/gem-bridge/statusline/agent_gem.py", "refreshInterval": 2 }
  ```
- **Already have one:** call the script from yours and append its output, or import
  `seg_gemini()` from it (Python).

If the repo isn't at `~/gem-bridge`, set `GEMINI_AGENT_HOME` to its path.

## Usage

```bash
# one-off question with files (big files are uploaded, small ones inlined)
gemini-agent ask --task "Review auth.py" -f src/auth.py "Find bugs and missing edge cases. Max 10."

# named thread: follow-ups keep context
gemini-agent ask --chat review-auth --new -f src/auth.py "Review this for bugs."
gemini-agent ask --chat review-auth "Write pytest cases for items 2 and 5."

# deeper model, reply to a file, JSON summary
gemini-agent ask --mode deeper --out /tmp/review.md --json -f payments.py "Pre-merge security review."
```

| Option | Meaning |
|---|---|
| `-f FILE` | attach a file (repeatable) |
| `--chat NAME` / `--new` | named thread / start it fresh |
| `--mode everyday` (default) | fast model, ~20s ("Helium") — reviews, Q&A, summaries, docs |
| `--mode deeper` | thorough model, 2–5 min ("Neon") — security/payments, subtle bugs. Run in background |
| `--task TEXT` | label shown in the status line |
| `--out PATH` | write the reply to a file |
| `--json` | machine output `{ok, reply, chat, mode, turn, chat_url, ms, model_fallback}` |
| `--timeout S` | give up after S seconds (default 600; deeper 1500) |
| `--no-fallback` | if deeper times out, fail instead of rerunning once on everyday |

Model codenames (Helium/Neon) rotate; modes are matched by their menu text, so that's fine.
If Gemini is overloaded it may answer with another model — reported as `model_fallback`
plus a stderr warning.

### Other commands

| Command | What it does |
|---|---|
| `gemini-agent status` | daemon state: running task, model, elapsed, queue, cooldown, chats |
| `gemini-agent cancel [--all]` | stop the running ask (clicks Gemini's Stop); `--all` also drops the queue |
| `gemini-agent peek` | screenshot of what the Gemini tab shows right now |
| `gemini-agent log [-n N]` | recent calls |
| `gemini-agent doctor [--no-heal]` | check every page element without sending; auto-repairs broken selectors |
| `gemini-agent inspect` | dump the page's buttons/labels/fields (for fixing selectors by hand) |
| `gemini-agent selectors [set KEY CSS \| reset [KEY]]` | view / override / restore selectors |
| `gemini-agent new --chat NAME` | forget a thread |
| `gemini-agent stop` | shut down the daemon and its Chrome |
| `gemini-agent login` | sign in again |

Exit codes: `0` ok · `2` usage/too long · `3` signed out → `login` · `4` refused/cooldown ·
`5` timeout · `6` page changed (already auto-healed once) · `8` cancelled · `1` other.

## How it works (short)

- **Daemon** (`daemon.js`): started automatically by the CLI; owns the one Chrome and one
  tab; runs asks one at a time (15s minimum gap; 10 min cooldown after a refusal); exits
  after 45 min idle. State lives in `run/`.
- **Off-screen Chrome**: a real headed Chrome parked off-screen (headless and background
  tabs don't render Gemini's replies). After launch it hands focus straight back to the app
  you were using.
- **Self-healing** (`heal.js`): every selector is checked by actually using the element.
  When Google changes the page, broken ones are found again (by label/role/structure),
  verified, and saved to `run/selectors.json`. This runs at startup (≤ every 6h) and once
  whenever an ask fails before its prompt was sent — then the ask is retried. It never
  retries after sending, so nothing is sent twice.
- **Refusals**: sending the same short prompt repeatedly triggers Gemini's canned refusal
  ("I'm having a hard time…"). It's detected (exit 4) and triggers a cooldown. Vary prompts.

## Troubleshooting

| Symptom | Fix |
|---|---|
| exit 3 / "signed out" | `gemini-agent login` |
| exit 6 / "UI_CHANGED" | `gemini-agent doctor`; if something stays `broken`, `inspect` + `peek`, then `selectors set` |
| Chrome won't start ("profile in use") | `gemini-agent stop`; stale lock files are cleared automatically |
| Reply never comes | `gemini-agent peek` to see the tab; `gemini-agent cancel` |
| Status line says `off` | normal — the daemon starts on the next call |

## Files

| File | Role |
|---|---|
| `cli.js` | the `gemini-agent` command |
| `daemon.js` | queue, chats, status, cancel |
| `page.js` | every interaction with the Gemini page |
| `heal.js` | doctor / self-healing / inspect |
| `common.js` | Chrome launch, selector registry |
| `login.js` | interactive sign-in |
| `claude/` | skill + CLAUDE.md snippet |
| `statusline/agent_gem.py` | Claude Code status-line segment |
