#!/usr/bin/env python3
"""Probe: is the focus window's **row count constant** while output streams (constant = no flicker).

Rationale: pi's alt-screen re-lays out the whole layout on every repaint; when the number of component
rows changes the screen visibly "flickers". Hence the criterion -- first actually see the `▸` streaming
row, then capture the screen at high frequency while it streams: every frame must parse into a
`╭─`/`│` focus block with a row count that never differs (and is never below the 8-row window), and the
`▸` row's content must take at least two different values (a single frame, an all-static run or a
dropped frame all fail).

Usage:
python3 scripts/probe-flicker.py [--samples 40] [--budget 420] [--keep DIR]
python3 scripts/probe-flicker.py --self-test   # offline fixture: starts no pi / touches no model

Exit codes: 0 = constant row count with streaming actually seen; 1 = missing evidence; 2 = missing precondition or wait timeout.
"""

import argparse
import os
import subprocess
import sys
import tempfile
import time
import uuid

from probe_screen import (
    APPROVAL_FRAME,
    LEGACY_ZH_APPROVAL_FRAME,
    LEGACY_ZH_FRAME,
    FOCUS_HEAD,
    REAL_FRAME,
    approval_prompt_visible,
    approved_batch,
    flicker_verdict,
    focus_frame,
    focus_state,
    live_row,
    nap,
    panel_window,
    read_approval,
    read_members,
    sees_running,
    wait_for,
)

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SESSION = f"steward-flicker-{uuid.uuid4().hex[:10]}"
TASK = "fix the typo in the README"
LONG_PROMPT = "In one long unbroken stretch of prose describe what you just did to the README, at least 200 characters, no periods question marks or exclamation marks, and no line breaks: say it all in one go."


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def screen(*, check: bool = True) -> str:
    return tm("capture-pane", "-p", "-t", SESSION, check=check).stdout


def self_test() -> int:
    """Validate the approval, `╭─`/`│` row-count criteria and the timeouts offline; starts no pi."""
    failed = 0

    def check(name: str, ok: bool, detail: str = "") -> None:
        nonlocal failed
        print(f"{'PASS' if ok else 'FAIL'}  {name}{f': {detail}' if detail else ''}")
        if not ok:
            failed += 1

    check("approval dialog is visible", approval_prompt_visible(APPROVAL_FRAME, "req-1"))
    check("legacy Chinese approval frame still parses", approval_prompt_visible(LEGACY_ZH_APPROVAL_FRAME, "req-1"))
    approval = {"id": "req-1", "status": "approved", "members": [{"name": "m1"}]}
    check("approval final state matches the roster batch", approved_batch("req-1", approval, {"m1": {"hireRequestId": "req-1"}}))

    rows_a = panel_window(focus_frame("running", "first sentence"))
    rows_b = panel_window(focus_frame("running", "second sentence"))
    rows_plan = panel_window(focus_frame("running", "still writing", ("✓ read README", "● fix typo")))
    check("constant row count with a changing ▸ = PASS", flicker_verdict([rows_a, rows_b], ["▸ first sentence", "▸ second sentence"])[0])
    check("legacy Chinese focus frame still parses", panel_window(LEGACY_ZH_FRAME) is not None and sees_running(LEGACY_ZH_FRAME))
    rows_plan2 = panel_window(focus_frame("running", "still writing the next sentence", ("✓ read README", "● fix typo")))
    check("plan rows do not break the window row count", flicker_verdict([rows_plan, rows_plan2], ["▸ still writing", "▸ still writing the next sentence"])[0])
    check("a single frame is not evidence", not flicker_verdict([rows_a], ["▸ first sentence"])[0])
    check("an all-static run is not evidence", not flicker_verdict([rows_a, rows_a], ["▸ first sentence", "▸ first sentence"])[0])
    check("a dropped frame fails", not flicker_verdict([rows_a, None], ["▸ first sentence", "▸ second sentence"])[0])
    check("a row-count change fails", not flicker_verdict([rows_a, panel_window(focus_frame("running", "second sentence", ("✓ one step",)))], ["▸ one", "▸ two"])[0])
    check("the legacy `┃` panel is no longer misread", panel_window("┃● Aria(rk) · running\n┃ ▸ legacy shape\n┃────") is None)
    check("resolves the focus state", focus_state(focus_frame("idle")) == "idle")
    real = panel_window(REAL_FRAME)
    check("the real product render shape parses", flicker_verdict([real, real], ["▸   run();", "▸   run(); afterwards"])[0])

    zero = time.time()
    nap(time.time() - 1, 5)
    check(f"a fixed wait never exceeds the budget: elapsed={time.time() - zero:.2f}s", time.time() - zero < 0.3)
    started = time.time()
    ok, _ = wait_for(lambda: "", lambda _: False, 0.2, 0.05)
    check("a timeout returns within the budget", not ok and time.time() - started < 1.0, f"elapsed={time.time() - started:.2f}s")

    print("\nall checks passed" if not failed else f"\n{failed} check(s) failed")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--samples", type=int, default=40)
    ap.add_argument("--budget", type=int, default=420, help="cap on the whole round wait (seconds)")
    ap.add_argument("--keep", help="keep artifacts under this parent directory (each run gets its own fixture subdirectory)")
    ap.add_argument("--self-test", action="store_true", help="offline fixture self-test; starts no pi")
    args = ap.parse_args()
    if args.self_test:
        return self_test()

    deadline = time.time() + args.budget
    # --keep only acts as a parent directory: an extra fixture subdirectory beats letting the model touch the user's existing project.
    parent = None
    if args.keep:
        parent = os.path.abspath(os.path.expanduser(args.keep))
        os.makedirs(parent, exist_ok=True)
    cwd = tempfile.mkdtemp(prefix="steward-flicker-", dir=parent)
    with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n\nrecieve the message\n")
    print(f"working directory: {cwd}")
    print(f"tmux session: {SESSION}")

    tm("new-session", "-d", "-s", SESSION, "-x", "120", "-y", "45", "-c", cwd, f"pi -ne -e {REPO}")
    screen_text = lambda: screen(check=False)  # noqa: E731 - polling only; returns an empty frame once the session exits

    def wait_stage(label: str, pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
        left = min(budget, max(0.0, deadline - time.time()))
        ok, text = wait_for(screen_text, pred, left, interval)
        print(f"{label}: {'OK' if ok else 'MISS'}")
        return ok, text

    try:
        nap(deadline, 9)
        tm("send-keys", "-t", SESSION, f"/steward {TASK}", "C-m")

        request_id = ""
        while time.time() < deadline:
            text = screen_text()
            pending = read_approval(cwd)
            candidate = pending.get("id")
            if pending.get("status") == "pending" and candidate and approval_prompt_visible(text, candidate):
                request_id = candidate
                nap(deadline, 1.5)
                tm("send-keys", "-t", SESSION, "Enter")
                break
            nap(deadline, 0.5)
        if not request_id:
            print("approval dialog: MISS")
            return 2
        print(f"approval dialog: OK ({request_id})")

        ok, _ = wait_stage(
            "approval enters the roster",
            lambda _: approved_batch(request_id, read_approval(cwd), read_members(cwd)),
            30,
            0.25,
        )
        if not ok:
            return 2

        ok, _ = wait_stage("enter steward mode", lambda t: "talking to" in t or "对话对象" in t, 20, 1.0)
        if not ok:
            return 2

        ok, text = wait_stage("a member started working", sees_running, 120, 1.5)
        if not ok:
            return 2

        names = list(read_members(cwd).keys())
        print(f"members: {names}")
        if not names:
            return 2

        tm("send-keys", "-t", SESSION, f"/steward switch {names[0]}", "C-m")
        nap(deadline, 2)
        ok, _ = wait_stage("switch to that member", lambda t: panel_window(t) is not None, 20, 0.5)
        if not ok:
            return 2
        # Send one long reply directly (same as e2e's normal flow) so the text keeps streaming for a few seconds;
        # members queue while busy, and this round's streaming output verifies the constant row count just as well.
        tm("send-keys", "-t", SESSION, LONG_PROMPT, "C-m")

        # See the streaming line (▸) first, then sample while streaming; no ▸ means no evidence.
        ok, _ = wait_stage("a ▸ streaming row shows up", lambda t: bool(live_row(panel_window(t))), 120, 0.3)
        if not ok:
            print("streaming actually seen: FAIL (no ▸ within the budget)")
            return 1

        frames: list[list[str] | None] = []
        lives: list[str] = []
        heads: set[str] = set()
        for _ in range(args.samples):
            if time.time() >= deadline:
                break
            text = screen_text()
            rows = panel_window(text)
            frames.append(rows)
            if rows is not None:
                lives.append(live_row(rows))
                heads.add(next((line for line in text.splitlines() if FOCUS_HEAD.match(line)), ""))
            nap(deadline, 0.25)
        ok, detail = flicker_verdict(frames, lives)
        if len(frames) < args.samples:
            ok, detail = False, f"sampling did not complete ({len(frames)}/{args.samples}, budget exhausted)"
        print(f"sampled {len(frames)} frames; verdict: {detail}")
        print(f"constant row count with streaming actually seen: {'PASS' if ok else 'FAIL'}")
        for head in sorted(heads)[:3]:
            print("  header sample:", head[:100])
        return 0 if ok else 1
    finally:
        tm("kill-session", "-t", SESSION, check=False)


if __name__ == "__main__":
    sys.exit(main())
