---
name: gemini-agent
description: Delegate long, self-contained work (code review of files, test-case generation, second opinions, summarising large files, drafting docs) to Gemini via the local `gemini-agent` CLI to save Claude usage. Use when a task needs reading or writing a lot of text but not this session's architectural context. Not for decisions that depend on project history.
---

# gemini-agent — Gemini as a background worker

`gemini-agent` drives the user's Gemini web app (Education account, unlimited) through a
local daemon (`~/gem-bridge`). Treat it like a background subagent that has **no context
except what you send**: give it files and a precise task, then **verify its output**.

## When to use / not use
| Use it for | Don't use it for |
|---|---|
| Reviewing specific files for bugs / edge cases | Architecture or design decisions (it lacks project context) |
| Generating test cases or test plans for given code | Anything needing repo-wide knowledge it can't be sent |
| Second opinion on a diff you already wrote | Quick questions you can answer yourself (each call costs ~10s–2min) |
| Summarising / extracting from big files or logs | Secrets, `.env`, credentials |
| First drafts of docs, READMEs, explainers | Final answers without checking them |

## How to call it (prefer background)
Run long asks with the Bash tool's `run_in_background: true`, keep working, read the result
when notified. Write the reply to a file with `--out` so it doesn't flood context:

```bash
gemini-agent ask --chat review-auth --new --task "Review auth.py for bugs" -f src/auth.py -f tests/test_auth.py \
  --out /path/to/scratchpad/auth_review.md \
  "Review auth.py for bugs and missing edge cases. For each: function, line, why, fix. Max 10 items."
```

Follow-up in the same thread (Gemini keeps the context of `--chat NAME`):
```bash
gemini-agent ask --chat review-auth "Write pytest cases for items 2 and 5."
```

- **Mode** — pick per task (benchmarked 2026-12-21: both modes found 4/4 planted bugs and
  8/8 long-file answers; deeper also caught 2 subtler real issues):

  | Mode | Speed | Use for |
  |---|---|---|
  | `--mode everyday` (**default**, "Helium") | ~20s | File reviews, questions about big files, summaries, docs, test ideas |
  | `--mode deeper` ("Neon") | 2–5 min, can think silently >2 min | Pre-merge review of auth/payments/security code, "find everything subtle", or when an everyday answer looks thin |
  | `--mode auto` | varies | Rarely needed |

  Always run `deeper` asks in the background. Default time limits: everyday 10 min,
  deeper 25 min. For very large deeper jobs (>~40 KB), raise it with `--timeout 2400`.
  If deeper times out, the tool **reruns the same ask once on everyday automatically**:
  the `--json` result then has `fell_back_from` (and a stderr WARNING), so treat that
  answer as an everyday-quality one. `--no-fallback` disables this.
- `-f FILE` repeatable. Small totals (<30K chars) go inline; larger are uploaded as files.
- `--json` → `{ok, reply, chat, mode, turn, chat_url, ms}`; with `--out` the reply is in the file.
- Use a distinct `--chat` name per task; `--new` to start that thread fresh.
- Pass `--task "<5-8 word description>"` — it's what the user sees in their status line while Gemini works.
- **Send the design context Gemini can't see.** It only knows the files you attach, so it
  will flag intended behaviour as bugs (e.g. assuming every component works like the one
  file it was shown). Start review prompts with a short "Known decisions / intended
  behaviour" list — 3–8 bullets of what's deliberate (and what's out of scope) — so it
  reports real bugs, not design choices. Still verify everything it claims.
- Vary prompts: identical prompts repeated in quick succession triggered refusals.
- Check `model_fallback` in `--json` output (also a stderr WARNING): when non-null, Gemini
  was overloaded and answered with a different model than `--mode` asked for — weigh the
  answer accordingly (mostly affects `deeper`, which is the model that gets overloaded).

## Exit codes → what to do
| Exit | Code | Action |
|---|---|---|
| 0 | ok | Read reply / `--out` file; verify claims against the code |
| 2 | usage / TOO_LONG / BAD_MODE | Fix the call (move bulk text into `-f`) |
| 3 | SIGNED_OUT | Tell the user to run `gemini-agent login` (interactive) |
| 4 | REFUSED / COOLDOWN | Don't retry now; `retry_after_s` says how long. Do the task yourself |
| 5 | TIMEOUT | (deeper already fell back to everyday once.) Retry with a narrower task, or do it yourself |
| 6 | UI_CHANGED | Already auto-healed + retried once before failing. Follow "When Gemini's page changes" below |
| 8 | CANCELLED | Stopped on request — don't retry |

## When Gemini's page changes (self-healing)
Google redesigns break selectors. The tool handles most of this itself:
- The daemon runs `doctor` at startup (at most every 6h) and, if an ask fails with
  UI_CHANGED **before its prompt was sent**, heals and retries once. Never retried after sending.
- `doctor` verifies every element by using it (opens the mode menu, sees Send enable after
  typing one char — never sends), finds broken ones again by label/role/structure, and saves
  the verified replacement to `~/gem-bridge/run/selectors.json`.
If you still get exit 6:
1. `gemini-agent doctor` — the JSON lists each check as ok / healed / broken.
2. For each `broken` key: `gemini-agent inspect` (buttons, aria-labels, fields, tags) and
   `gemini-agent peek` (screenshot) — pick a stable selector (prefer data-test-id or an
   aria-label prefix), then `gemini-agent selectors set <key> '<css>'`.
3. Re-run `doctor` until ok; tell the user what changed. `selectors reset` restores defaults.
Keys: input, send, stop, picker, modeOption, upload, userQuery, response, responseText.

## Monitoring and stopping
The user sees the running task in their status line (`✦ agent-gem <task> · <model> · 1m12s`).
- **"What's Gemini doing?"** → `gemini-agent status` (`busy_task`, `busy_model`, `busy_s`,
  `queued`, `cooldown_s`). For a visual check: `gemini-agent peek` → read the PNG path it prints.
- **Stuck?** If `busy_s` keeps climbing well past normal (everyday >2 min, deeper >8 min),
  `peek` to see why before deciding to cancel.
- **User says stop / cancel / "no, stop it"** → `gemini-agent cancel` (add `--all` to also
  drop queued asks). This clicks Gemini's Stop; the daemon stays up. Stopping only the
  background Bash task is NOT enough — the daemon keeps generating. Then confirm with
  `gemini-agent status` and tell the user what was cancelled (the JSON says which task).
- `gemini-agent stop` kills the daemon + Chrome entirely; use only if `cancel` doesn't work.
- History: `gemini-agent log -n 5`. Health check without sending: `gemini-agent doctor`.

## Rules
1. **Verify before relaying.** Gemini output is a lead, not a fact — check each claimed bug
   against the actual code before reporting it or acting on it. Say which ones you verified.
2. **Send only what's needed.** It runs on a school-administered Google account: no secrets,
   credentials, or customer data.
3. **One request at a time** is all the daemon runs; parallel calls queue (15s min gap).
   Don't fan out dozens of calls.
4. Mention to the user when you delegated something to Gemini and what you checked.
