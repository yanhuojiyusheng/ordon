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
TASK = "修复 README 里的错字"
LONG_PROMPT = "用一大段连续的话说明你刚才对 README 做了什么，至少 200 字，中间不要用句号问号感叹号，也不要换行，一口气说完。"


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def screen(*, check: bool = True) -> str:
    return tm("capture-pane", "-p", "-t", SESSION, check=check).stdout


def self_test() -> int:
    """Validate the approval, `╭─`/`│` row-count criteria and the timeouts offline; starts no pi."""
    failed = 0

    def check(name: str, ok: bool, detail: str = "") -> None:
        nonlocal failed
        print(f"{'PASS' if ok else 'FAIL'}  {name}{f'：{detail}' if detail else ''}")
        if not ok:
            failed += 1

    check("审批弹窗可见", approval_prompt_visible(APPROVAL_FRAME, "req-1"))
    approval = {"id": "req-1", "status": "approved", "members": [{"name": "阿岩"}]}
    check("审批终态与名册批次一致", approved_batch("req-1", approval, {"阿岩": {"hireRequestId": "req-1"}}))

    rows_a = panel_window(focus_frame("running", "第一句"))
    rows_b = panel_window(focus_frame("running", "第二句"))
    rows_plan = panel_window(focus_frame("running", "还在写", ("✓ 看 README", "● 改错字")))
    check("行数恒定且 ▸ 在变 = PASS", flicker_verdict([rows_a, rows_b], ["▸ 第一句", "▸ 第二句"])[0])
    rows_plan2 = panel_window(focus_frame("running", "还在写下一句", ("✓ 看 README", "● 改错字")))
    check("计划行不破坏窗口行数", flicker_verdict([rows_plan, rows_plan2], ["▸ 还在写", "▸ 还在写下一句"])[0])
    check("单帧不算证据", not flicker_verdict([rows_a], ["▸ 第一句"])[0])
    check("全静态不算证据", not flicker_verdict([rows_a, rows_a], ["▸ 第一句", "▸ 第一句"])[0])
    check("丢帧即失败", not flicker_verdict([rows_a, None], ["▸ 第一句", "▸ 第二句"])[0])
    check("行数变化即失败", not flicker_verdict([rows_a, panel_window(focus_frame("running", "第二句", ("✓ 一步",)))], ["▸ 一", "▸ 二"])[0])
    check("旧 `┃` 面板不再误判", panel_window("┃● 阿岩(rk) · running\n┃ ▸ 旧格式\n┃────") is None)
    check("解出聚焦状态", focus_state(focus_frame("idle")) == "idle")
    real = panel_window(REAL_FRAME)
    check("产品实际渲染形状可解析", flicker_verdict([real, real], ["▸   run();", "▸   run(); 后面"])[0])

    zero = time.time()
    nap(time.time() - 1, 5)
    check(f"固定等待不越过预算：elapsed={time.time() - zero:.2f}s", time.time() - zero < 0.3)
    started = time.time()
    ok, _ = wait_for(lambda: "", lambda _: False, 0.2, 0.05)
    check("超时按预算返回", not ok and time.time() - started < 1.0, f"elapsed={time.time() - started:.2f}s")

    print("\n全部通过" if not failed else f"\n{failed} 项失败")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--samples", type=int, default=40)
    ap.add_argument("--budget", type=int, default=420, help="整轮等待上限（秒）")
    ap.add_argument("--keep", help="保留产物到此父目录（每次新建独立夹具子目录）")
    ap.add_argument("--self-test", action="store_true", help="离线夹具自检，不启动 pi")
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
    print(f"工作目录：{cwd}")
    print(f"tmux 会话：{SESSION}")

    tm("new-session", "-d", "-s", SESSION, "-x", "120", "-y", "45", "-c", cwd, f"pi -ne -e {REPO}")
    screen_text = lambda: screen(check=False)  # noqa: E731 - polling only; returns an empty frame once the session exits

    def wait_stage(label: str, pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
        left = min(budget, max(0.0, deadline - time.time()))
        ok, text = wait_for(screen_text, pred, left, interval)
        print(f"{label}：{'OK' if ok else 'MISS'}")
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
            print("审批框：MISS")
            return 2
        print(f"审批框：OK（{request_id}）")

        ok, _ = wait_stage(
            "审批入册",
            lambda _: approved_batch(request_id, read_approval(cwd), read_members(cwd)),
            30,
            0.25,
        )
        if not ok:
            return 2

        ok, _ = wait_stage("进入模式", lambda t: "对话对象" in t, 20, 1.0)
        if not ok:
            return 2

        ok, text = wait_stage("有人开工", sees_running, 120, 1.5)
        if not ok:
            return 2

        names = list(read_members(cwd).keys())
        print(f"成员：{names}")
        if not names:
            return 2

        tm("send-keys", "-t", SESSION, f"/steward switch {names[0]}", "C-m")
        nap(deadline, 2)
        ok, _ = wait_stage("切到该成员", lambda t: panel_window(t) is not None, 20, 0.5)
        if not ok:
            return 2
        # Send one long reply directly (same as e2e's normal flow) so the text keeps streaming for a few seconds;
        # members queue while busy, and this round's streaming output verifies the constant row count just as well.
        tm("send-keys", "-t", SESSION, LONG_PROMPT, "C-m")

        # See the streaming line (▸) first, then sample while streaming; no ▸ means no evidence.
        ok, _ = wait_stage("出现 ▸ 流式行", lambda t: bool(live_row(panel_window(t))), 120, 0.3)
        if not ok:
            print("实见流式：FAIL（预算内没看到 ▸）")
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
            ok, detail = False, f"采样未跑满（{len(frames)}/{args.samples}，预算耗尽）"
        print(f"采样 {len(frames)} 帧；判定：{detail}")
        print(f"行数恒定且实见流式：{'PASS' if ok else 'FAIL'}")
        for head in sorted(heads)[:3]:
            print("  头部样例：", head[:100])
        return 0 if ok else 1
    finally:
        tm("kill-session", "-t", SESSION, check=False)


if __name__ == "__main__":
    sys.exit(main())
