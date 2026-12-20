## Delegate big self-contained work to Gemini (`gemini-agent`) — automatically

A local `gemini-agent` CLI drives the user's unlimited Gemini Education account. Use it
**on your own initiative, without being asked**, whenever a task fits below — the point is
to save Claude usage. Load the `gemini-agent` skill for exact usage.

**Delegate when the work is mostly reading or writing a lot of text that doesn't need this
session's context:**
- Reviewing / bug-hunting a file or diff larger than ~25 KB (or several files together)
- Answering questions about, or summarising, a large file, log or document
- Generating test cases or test ideas for given code
- First drafts of docs, READMEs, explainers from given source
- A second opinion on a substantial change you already wrote

**Don't delegate:** small files or quick questions (cheaper to do yourself), architecture or
design decisions, anything needing project history it can't be sent, secrets/credentials.

**How:** run it in the background (`run_in_background: true`) with `--out` to a scratch
file and a short `--task`, keep working, then read the result. For reviews, include a short
"known decisions / intended behaviour" note so it doesn't flag design choices as bugs. Default mode `everyday`
(~20s); use `--mode deeper` for security/payments/pre-merge reviews. **Always verify**
Gemini's claims against the actual code before relaying or acting on them, and tell the
user briefly that you delegated and what you checked. If it errors (signed out, refused,
UI changed), do the task yourself and mention the error. If the user says stop, run
`gemini-agent cancel`.
