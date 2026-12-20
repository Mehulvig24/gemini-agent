#!/usr/bin/env bash
# install.sh — sets up gemini-agent for the current user (macOS).
#
# Does the mechanical parts only:
#   1. checks Node >= 18 and Google Chrome are present
#   2. npm install (Playwright; uses your installed Chrome, no browser download)
#   3. puts `gemini-agent` on PATH via ~/.local/bin
#   4. installs the Claude Code skill to ~/.claude/skills/gemini-agent/
# It does NOT edit ~/.claude/CLAUDE.md or ~/.claude/settings.json — see README "Claude Code setup"
# (or let Claude do it with the prompt in docs/SETUP_PROMPT.md).
set -euo pipefail
cd "$(dirname "$0")"
HERE="$(pwd)"

command -v node >/dev/null || { echo "Node.js >= 18 is required (brew install node)"; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || { echo "Node.js >= 18 is required (found $(node -v))"; exit 1; }
[ -d "/Applications/Google Chrome.app" ] || echo "WARNING: Google Chrome not found in /Applications — it is required."

PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --no-fund --no-audit

mkdir -p "$HOME/.local/bin"
ln -sf "$HERE/cli.js" "$HOME/.local/bin/gemini-agent"
chmod +x "$HERE/cli.js" "$HERE/statusline/agent_gem.py"

mkdir -p "$HOME/.claude/skills/gemini-agent"
cp "$HERE/claude/SKILL.md" "$HOME/.claude/skills/gemini-agent/SKILL.md"

echo
echo "Installed:  $HOME/.local/bin/gemini-agent -> $HERE/cli.js"
echo "Skill:      $HOME/.claude/skills/gemini-agent/SKILL.md"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "NOTE: add ~/.local/bin to your PATH (e.g. in ~/.zshrc: export PATH=\"\$HOME/.local/bin:\$PATH\")";; esac
if [ "$HERE" != "$HOME/gem-bridge" ]; then
  echo "NOTE: repo is not at ~/gem-bridge — set GEMINI_AGENT_HOME=$HERE for the status line."
fi
echo
echo "Next: gemini-agent login   (sign in with your EDUCATION Google account, then close the window)"
echo "Then: gemini-agent doctor  (should print \"ok\": true)"
