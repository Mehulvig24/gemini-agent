# Setup prompt for Claude Code

Paste everything between the lines into Claude Code (any folder). Claude does the setup;
you only do the Google sign-in when it asks.

---

Set up **gemini-agent** for me from the private GitHub repo `Mehulvig24/gemini-agent`. It
lets you (Claude Code) hand big, self-contained work to Gemini on my Google **Education**
account, to save Claude usage. Follow these steps in order and show me the real output of
each check.

1. **Get the code:** `gh repo clone Mehulvig24/gemini-agent ~/gem-bridge` (if `~/gem-bridge`
   already exists, `git -C ~/gem-bridge pull` instead). Read `~/gem-bridge/README.md` and
   `~/gem-bridge/claude/SKILL.md` before going further.
2. **Install:** run `~/gem-bridge/install.sh`. If it says `~/.local/bin` isn't on my PATH,
   add `export PATH="$HOME/.local/bin:$PATH"` to my `~/.zshrc` and use the full path
   `~/.local/bin/gemini-agent` for the rest of this session.
3. **Sign in (I do this):** tell me to type `! gemini-agent login` here. A Chrome window
   opens; I sign in with my **Education** account, check that my chats show in the sidebar,
   and close the window. Wait for me to say I'm done, then run `gemini-agent doctor`. It
   must show `"signed_in": true` and `"ok": true`. If not, show me the output and stop.
4. **Auto-use rule:** append the contents of `~/gem-bridge/claude/CLAUDE.md-snippet.md` to
   my user-level `~/.claude/CLAUDE.md`. Create the file if it doesn't exist. If it already
   has a gemini-agent section, replace that section instead of adding a second one. Keep
   everything else in the file unchanged.
5. **Permission:** in `~/.claude/settings.json`, add `"Bash(gemini-agent *)"` to
   `permissions.allow`. Merge with what's there: keep every existing setting and allow
   rule, and back the file up before editing.
6. **Status line:** show the gemini-agent segment (`✦ agent-gem …`) in my status line.
   - If `~/.claude/settings.json` has no `statusLine`, set it to
     `{"type": "command", "command": "python3 ~/gem-bridge/statusline/agent_gem.py", "refreshInterval": 2}`.
   - If I already have a status line, don't replace it. Add the segment to my existing
     script: call `~/gem-bridge/statusline/agent_gem.py` (or import its `seg_gemini()` if
     the script is Python) and append the output to the first line. Set
     `refreshInterval: 2` if no interval is set. Show me the diff before saving.
   - Test it: `echo '{}' | <status line command>` must print a line containing `agent-gem`.
7. **End-to-end test:** run one real call in the background:
   `gemini-agent ask --chat setup-test --new --task "Setup test" "In two sentences, what makes a code review comment actionable?"`.
   While it runs, run `gemini-agent status` and the status line command, and check that
   both show the task. When it finishes, show me the reply and the timing.
8. **Summary:** tell me what you changed (files and settings) and how I'll know Gemini is
   being used (status line, `gemini-agent log`). Remind me that a fresh Claude Code
   session is needed for the CLAUDE.md rule to take effect.

From now on, follow the gemini-agent skill: delegate big self-contained tasks to it
yourself, run them in the background with a short `--task`, verify Gemini's claims
against the real code, never send secrets or credentials, and use `gemini-agent cancel`
when I say stop.

---
