#!/usr/bin/env python3
"""Probe: after switching to a member in the real TUI, can the panel show the sentence they **are writing right now**.

Usage:
python3 scripts/probe-switch.py [--keep DIR] [--budget seconds]
python3 scripts/probe-switch.py --self-test   # offline fixture: starts no pi / touches no model

What it does:
1. run `pi -ne -e <repo>` inside tmux, send `/steward <task>`, wait for the **hire approval** dialog
and press Enter only after the request is confirmed on disk;
2. wait for the approval to enter the roster, for the mode switch, and for `N running` in the status
bar, then run `/steward switch <member>`;
3. capture the screen every 0.3 seconds afterwards, keep the **first frame whose focus window shows
`▸ `**, and keep observing for a few more seconds to compare whether that row keeps growing
(= really streaming, not frozen).

Neither piece of evidence is optional: the `▸` row must appear, and its content must keep growing in
later captures. "Saw a ▸" alone or "the window changed" alone both fail -- no false green.

Exit codes: 0 = streaming growth actually seen; 1 = missing evidence (no ▸ / no growth); 2 = missing precondition or wait timeout.
"""

import argparse
import json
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
    REAL_FRAME,
    approval_prompt_visible,
    approved_batch,
    flicker_verdict,
    focus_frame,
    focus_state,
    live_grew,
    live_row,
    nap,
    panel_window,
    read_approval,
    read_members,
    sees_running,
    switch_verdict,
    wait_for,
)

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SESSION = f"steward-probe-{uuid.uuid4().hex[:10]}"
TASK = "fix the typo in the README"
LONG_PROMPT = "In one long unbroken stretch of prose describe what you just did to the README, at least 200 characters, no periods question marks or exclamation marks, and no line breaks: say it all in one go."


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def screen(*, check: bool = True) -> str:
    return tm("capture-pane", "-p", "-t", SESSION, check=check).stdout


def self_test() -> int:
    """Validate the approval, focus-window, streaming and timeout criteria offline; starts no pi."""
    failed = 0

    def check(name: str, ok: bool, detail: str = "") -> None:
        nonlocal failed
        print(f"{'PASS' if ok else 'FAIL'}  {name}{f': {detail}' if detail else ''}")
        if not ok:
            failed += 1

    check("approval dialog is visible", approval_prompt_visible(APPROVAL_FRAME, "req-1"))
    check("legacy Chinese approval frame still parses", approval_prompt_visible(LEGACY_ZH_APPROVAL_FRAME, "req-1"))
    check("the old plan box is not an approval", not approval_prompt_visible("┏ plan · pending\n┃ confirm start", "req-1"))
    approval = {"id": "req-1", "status": "approved", "members": [{"name": "m1"}]}
    check("approval final state matches the roster batch", approved_batch("req-1", approval, {"m1": {"hireRequestId": "req-1"}}))
    check("the old roster does not count as approved", not approved_batch("req-1", approval, {"m1": {}}))

    framed = focus_frame("running", "the sentence being written", ("✓ read README", "● fix typo"))
    rows = panel_window(framed)
    check("parses the current `╭─`/`│` focus block", rows is not None and len(rows) == 10, f"rows={None if rows is None else len(rows)}")
    check("legacy Chinese focus frame still parses", panel_window(LEGACY_ZH_FRAME) is not None and sees_running(LEGACY_ZH_FRAME))
    check("recognizes the streaming `▸` row inside the window", live_row(rows) == "▸ the sentence being written", live_row(rows))
    check(
        "continuing growth is not a frozen frame",
        live_grew(panel_window(focus_frame("running", "the sentence being written")), panel_window(focus_frame("running", "the sentence being written, now with a few more words"))),
    )
    check("parses the idle state", focus_state(focus_frame("idle")) == "idle")
    real = panel_window(REAL_FRAME)
    check(
        "the real product render shape parses",
        real is not None and len(real) == 8 and focus_state(REAL_FRAME) == "idle",
        f"rows={None if real is None else len(real)}",
    )
    check("keeps the live row indentation", live_row(real) == "▸   run();", live_row(real))
    check("the legacy `┃` panel is no longer misread", panel_window("┃● Aria(rk) · running\n┃ ▸ legacy shape\n┃────") is None)

    check("only `▸` seen plus growth counts as streaming", switch_verdict(True, True))
    check("no growth must FAIL", not switch_verdict(True, False))
    check("no ▸ must FAIL", not switch_verdict(False, True))
    check("recapturing the same sentence is not growth", not live_grew(rows, rows))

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
    ap.add_argument("--keep", help="keep artifacts under this parent directory (each run gets its own fixture subdirectory)")
    ap.add_argument("--budget", type=int, default=420, help="cap on the whole round wait (seconds)")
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
    cwd = tempfile.mkdtemp(prefix="steward-probe-", dir=parent)
    with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n\nrecieve the message\n")
    print(f"working directory: {cwd}")
    print(f"tmux session: {SESSION}")

    tm("new-session", "-d", "-s", SESSION, "-x", "120", "-y", "45", "-c", cwd, f"pi -ne -e {REPO}")
    out: dict[str, object] = {}
    screen_text = lambda: screen(check=False)  # noqa: E731 - polling only; returns an empty frame once the session exits

    def wait_stage(label: str, pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
        left = min(budget, max(0.0, deadline - time.time()))
        ok, text = wait_for(screen_text, pred, left, interval)
        print(f"{label}: {'OK' if ok else 'MISS'}")
        return ok, text

    try:
        nap(deadline, 9)
        tm("send-keys", "-t", SESSION, f"/steward {TASK}", "C-m")

        # The current flow has no "plan · pending confirmation": wait for the automatic prompt and the matching on-disk request to appear together.
        request_id = ""
        while time.time() < deadline:
            text = screen_text()
            pending = read_approval(cwd)
            candidate = pending.get("id")
            if pending.get("status") == "pending" and candidate and approval_prompt_visible(text, candidate):
                request_id = candidate
                out["approval"] = text
                nap(deadline, 1.5)  # The dialog mounts asynchronously: wait until it renders fully before pressing Enter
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

        ok, text = wait_stage("enter steward mode", lambda t: "talking to" in t or "对话对象" in t, 20, 1.0)
        if not ok:
            return 2

        ok, text = wait_stage("a member started working", sees_running, 120, 1.5)
        if not ok:
            return 2

        names = list(read_members(cwd).keys())
        out["members"] = names
        print(f"members: {names}")
        if not names:
            print("no member name available, probe aborting")
            return 2
        target = names[0]

        tm("send-keys", "-t", SESSION, f"/steward switch {target}", "C-m")
        nap(deadline, 2)
        ok, _ = wait_stage("switch to that member", lambda t: panel_window(t) is not None, 20, 0.5)
        if not ok:
            return 2
        after_switch = screen_text()
        out["after_switch"] = after_switch

        # Send directly (same as e2e's normal flow): members queue while busy, so this round's
        # streaming window is equally valid evidence and there is no need to wait for idle first.
        tm("send-keys", "-t", SESSION, LONG_PROMPT, "C-m")

        # Only accept `▸` inside the focus window (the editor focus hint line carries ▸ too, so no global search).
        frames: list[list[str]] = []
        hit = None
        sample_deadline = min(time.time() + 150, deadline)
        while time.time() < sample_deadline:
            text = screen_text()
            rows = panel_window(text)
            if rows and rows != (frames[-1] if frames else None):
                frames.append(rows)
            if live_row(rows):
                hit = text
                break
            nap(deadline, 0.3)
        print(f"captured a ▸ row inside the window: {'OK' if hit else 'MISS (no streaming output in the window)'}")
        out["frames"] = frames[-6:]
        if hit:
            out["first_ghost"] = hit
            # Sample a few more seconds to prove this sentence is still growing (not frozen).
            before = panel_window(hit) or []
            grown = False
            for _ in range(15):
                if time.time() >= deadline:
                    break
                nap(deadline, 0.4)
                after = panel_window(screen_text()) or []
                if live_grew(before, after):
                    grown = True
                    out["second_ghost"] = screen_text()
                    out["after_rows"] = after
                    break
            out["ghost_changed"] = grown
        print("window change count:", len(frames))
        for frame_rows in frames[-4:]:
            print("   frame:", frame_rows)
        if out.get("ghost_changed"):
            print("window after further observation:", out.get("after_rows"))
        ok = switch_verdict(hit is not None, bool(out.get("ghost_changed")))
        out["streaming"] = ok
        print(f"streaming actually seen (▸ + growth): {'PASS' if ok else 'FAIL'}")

        with open(os.path.join(cwd, "probe-switch.json"), "w", encoding="utf-8") as fh:
            json.dump(out, fh, ensure_ascii=False, indent=2)
        print("\n===== full screen after switching =====")
        print(after_switch)
        if hit:
            print("\n===== full screen when the window first showed ▸ =====")
            print(hit)
        return 0 if ok else 1
    finally:
        tm("kill-session", "-t", SESSION, check=False)


if __name__ == "__main__":
    sys.exit(main())
