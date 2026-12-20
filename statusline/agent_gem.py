#!/usr/bin/env python3
"""Claude Code status-line segment for gemini-agent.

Prints one of:
  ✦ agent-gem off                                  daemon not running
  ✦ agent-gem idle                                 running, nothing to do
  ✦ agent-gem <task> · <model> · 1m12s +1q         working (+Nq = queued asks)
  ✦ agent-gem cooldown 8m                          paused after a Gemini refusal

Reads GET /status from the daemon's unix socket (0.3s timeout). Never sends anything to
Gemini and never starts the daemon. Daemon folder: $GEMINI_AGENT_HOME, default ~/gem-bridge.

Use it as the whole status line, or call seg_gemini() / run this script from your own.
"""
import json, os, socket, sys

HOME = os.environ.get("GEMINI_AGENT_HOME") or os.path.expanduser("~/gem-bridge")
SOCK = os.path.join(HOME, "run", "daemon.sock")
E = "\033["
R, RED, MAG, GRY = E + "0m", E + "31m", E + "35m", E + "90m"


def _dur(secs):
    secs = max(0, int(secs))
    return f"{secs // 60}m{secs % 60:02d}s" if secs >= 60 else f"{secs}s"


def _trunc(s, n):
    return s if len(s) <= n else s[: n - 1] + "…"


def seg_gemini():
    off = f"{GRY}✦ agent-gem off{R}"
    if not os.path.exists(SOCK):
        return off
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(0.3)
    try:
        try:
            s.connect(SOCK)
        except OSError:
            return off  # stale socket file left by a crashed daemon
        s.sendall(b"GET /status HTTP/1.0\r\nHost: x\r\n\r\n")
        raw = b""
        while True:
            chunk = s.recv(65536)
            if not chunk:
                break
            raw += chunk
    finally:
        s.close()
    st = json.loads(raw.split(b"\r\n\r\n", 1)[1])
    if st.get("cooldown_s"):
        return f"{RED}✦ agent-gem cooldown {_dur(st['cooldown_s'])}{R}"
    busy = st.get("busy")
    if not busy:
        return f"{GRY}✦ agent-gem idle{R}"
    kind, _, rest = busy.partition(":")
    chat, _, mode = rest.partition(":")
    task = st.get("busy_task") or chat or kind
    model = st.get("busy_model") or mode
    q = f" {GRY}+{st['queued']}q{R}" if st.get("queued") else ""
    label = _trunc(task, 40) + (f" {GRY}·{R}{MAG} {model}" if model else "")
    return f"{MAG}✦ agent-gem {label} {GRY}·{R}{MAG} {_dur(st.get('busy_s') or 0)}{R}{q}"


if __name__ == "__main__":
    try:
        sys.stdin.read()  # Claude Code sends session JSON on stdin; not needed here
    except Exception:
        pass
    try:
        print(seg_gemini())
    except Exception:
        print(f"{GRY}✦ agent-gem ?{R}")
