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
TASK = "修复 README 里的错字"
LONG_PROMPT = "用一大段连续的话说明你刚才对 README 做了什么，至少 200 字，中间不要用句号问号感叹号，也不要换行，一口气说完。"


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def screen(*, check: bool = True) -> str:
    return tm("capture-pane", "-p", "-t", SESSION, check=check).stdout


def self_test() -> int:
    """Validate the approval, focus-window, streaming and timeout criteria offline; starts no pi."""
    failed = 0

    def check(name: str, ok: bool, detail: str = "") -> None:
        nonlocal failed
        print(f"{'PASS' if ok else 'FAIL'}  {name}{f'：{detail}' if detail else ''}")
        if not ok:
            failed += 1

    check("审批弹窗可见", approval_prompt_visible(APPROVAL_FRAME, "req-1"))
    check("旧计划框不算审批", not approval_prompt_visible("┏ 编制计划 · 待确认\n┃ 确认开工", "req-1"))
    approval = {"id": "req-1", "status": "approved", "members": [{"name": "阿岩"}]}
    check("审批终态与名册批次一致", approved_batch("req-1", approval, {"阿岩": {"hireRequestId": "req-1"}}))
    check("旧名册不算已批准", not approved_batch("req-1", approval, {"阿岩": {}}))

    framed = focus_frame("running", "正在写的这一句", ("✓ 看 README", "● 改错字"))
    rows = panel_window(framed)
    check("解析当前 `╭─`/`│` 聚焦块", rows is not None and len(rows) == 10, f"rows={None if rows is None else len(rows)}")
    check("识别窗口里的流式 `▸` 行", live_row(rows) == "▸ 正在写的这一句", live_row(rows))
    check(
        "内容继续增长不算定格",
        live_grew(panel_window(focus_frame("running", "正在写的这一句")), panel_window(focus_frame("running", "正在写的这一句，又多了几个字"))),
    )
    check("空闲状态解析", focus_state(focus_frame("idle")) == "idle")
    real = panel_window(REAL_FRAME)
    check(
        "产品实际渲染形状可解析",
        real is not None and len(real) == 8 and focus_state(REAL_FRAME) == "idle",
        f"rows={None if real is None else len(real)}",
    )
    check("保留实时行缩进", live_row(real) == "▸   run();", live_row(real))
    check("旧 `┃` 面板不再误判", panel_window("┃● 阿岩(rk) · running\n┃ ▸ 旧格式\n┃────") is None)

    check("实见 ▸ 且增长才算流式", switch_verdict(True, True))
    check("没有增长必须 FAIL", not switch_verdict(True, False))
    check("没有 ▸ 必须 FAIL", not switch_verdict(False, True))
    check("同一句重抓不算增长", not live_grew(rows, rows))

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
    ap.add_argument("--keep", help="保留产物到此父目录（每次新建独立夹具子目录）")
    ap.add_argument("--budget", type=int, default=420, help="整轮等待上限（秒）")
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
    cwd = tempfile.mkdtemp(prefix="steward-probe-", dir=parent)
    with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n\nrecieve the message\n")
    print(f"工作目录：{cwd}")
    print(f"tmux 会话：{SESSION}")

    tm("new-session", "-d", "-s", SESSION, "-x", "120", "-y", "45", "-c", cwd, f"pi -ne -e {REPO}")
    out: dict[str, object] = {}
    screen_text = lambda: screen(check=False)  # noqa: E731 - polling only; returns an empty frame once the session exits

    def wait_stage(label: str, pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
        left = min(budget, max(0.0, deadline - time.time()))
        ok, text = wait_for(screen_text, pred, left, interval)
        print(f"{label}：{'OK' if ok else 'MISS'}")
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

        ok, text = wait_stage("进入模式", lambda t: "对话对象" in t, 20, 1.0)
        if not ok:
            return 2

        ok, text = wait_stage("有人开工", sees_running, 120, 1.5)
        if not ok:
            return 2

        names = list(read_members(cwd).keys())
        out["members"] = names
        print(f"成员：{names}")
        if not names:
            print("拿不到成员名，探针中止")
            return 2
        target = names[0]

        tm("send-keys", "-t", SESSION, f"/steward switch {target}", "C-m")
        nap(deadline, 2)
        ok, _ = wait_stage("切到该成员", lambda t: panel_window(t) is not None, 20, 0.5)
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
        print(f"抓到窗口里的 ▸ 行：{'OK' if hit else 'MISS（窗口没有流式输出）'}")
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
        print("窗口变化次数：", len(frames))
        for frame_rows in frames[-4:]:
            print("   帧：", frame_rows)
        if out.get("ghost_changed"):
            print("继续观察后的窗口：", out.get("after_rows"))
        ok = switch_verdict(hit is not None, bool(out.get("ghost_changed")))
        out["streaming"] = ok
        print(f"实见流式（▸ + 增长）：{'PASS' if ok else 'FAIL'}")

        with open(os.path.join(cwd, "probe-switch.json"), "w", encoding="utf-8") as fh:
            json.dump(out, fh, ensure_ascii=False, indent=2)
        print("\n===== 切过去之后的整屏 =====")
        print(after_switch)
        if hit:
            print("\n===== 第一次看到窗口有 ▸ 的整屏 =====")
            print(hit)
        return 0 if ok else 1
    finally:
        tm("kill-session", "-t", SESSION, check=False)


if __name__ == "__main__":
    sys.exit(main())
