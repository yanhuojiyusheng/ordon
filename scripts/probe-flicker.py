#!/usr/bin/env python3
"""探针：聚焦窗口在流式输出期间**行数是否恒定**（恒定 = 不闪）。

原理：pi 的 alt-screen 每次重绘都会重排整个布局；组件行数一变，屏幕上就是
「闪一下」。所以判据很简单——在成员持续吐字的那几秒里高频抓屏，
统计「头部行到分隔线之间」的行数，它必须始终是 `FOCUS_WINDOW_ROWS + 1`。

用法：python3 scripts/probe-flicker.py [--samples 40]
"""

import argparse
import os
import re
import subprocess
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SESSION = "steward-flicker"
TASK = "修复 README 里的错字"


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def screen() -> str:
    return tm("capture-pane", "-p", "-t", SESSION).stdout


def wait_for(pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
    deadline = time.time() + budget
    text = ""
    while time.time() < deadline:
        text = screen()
        if pred(text):
            return True, text
        time.sleep(interval)
    return False, text


def panel_rows(text: str) -> int | None:
    """头部行（`● 代号(name) · …`）到分隔线之间的行数。"""
    lines = text.splitlines()
    start = next((i for i, l in enumerate(lines) if re.match(r"^┃[●○◐!] \S+\(.+\) · ", l)), None)
    if start is None:
        return None
    end = next((i for i in range(start + 1, len(lines)) if "─" * 20 in lines[i]), None)
    if end is None:
        return None
    return end - start


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--samples", type=int, default=40)
    ap.add_argument("--keep")
    args = ap.parse_args()

    cwd = args.keep or tempfile.mkdtemp(prefix="steward-flicker-")
    if not args.keep:
        with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
            fh.write("# demo\n\nrecieve the message\n")
    tm("kill-session", "-t", SESSION, check=False)
    tm("new-session", "-d", "-s", SESSION, "-x", "120", "-y", "45", "-c", cwd, f"pi -ne -e {REPO}")
    try:
        time.sleep(9)
        tm("send-keys", "-t", SESSION, f"/steward {TASK}", "C-m")
        ok, _ = wait_for(lambda t: "编制计划 · 待确认" in t and "选择 · Enter" in t, 120)
        print(f"计划框：{'OK' if ok else 'MISS'}")
        time.sleep(1.5)
        tm("send-keys", "-t", SESSION, "Enter")
        ok, _ = wait_for(lambda t: "组建团队" in t or ("招 " in t and "人？" in t), 90)
        print(f"组队框：{'OK' if ok else 'MISS'}")
        if ok:
            tm("send-keys", "-t", SESSION, "C-m")
        ok, text = wait_for(lambda t: "┏ steward ·" in t and "running" in t, 150, 1.5)
        names = re.findall(r"[●○◐!]\s+\S+?\(([a-z0-9][a-z0-9-]*)\)", text)
        print(f"成员：{names}")
        if not names:
            return 2
        tm("send-keys", "-t", SESSION, f"/steward switch {names[0]}", "C-m")
        time.sleep(2)
        # 让它说话，然后在高频抓屏期间统计面板行数。
        tm("send-keys", "-t", SESSION, "把你看到的 README 内容念三遍，中间不要停顿，一口气说完。", "C-m")

        counts: list[int] = []
        texts: set[str] = set()
        for _ in range(args.samples):
            text = screen()
            n = panel_rows(text)
            if n is not None:
                counts.append(n)
                head = next((l for l in text.splitlines() if re.match(r"^┃[●○◐!] \S+\(.+\) · ", l)), "")
                texts.add(head)
            time.sleep(0.25)
        uniq = sorted(set(counts))
        print(f"抓到 {len(counts)} 帧；面板行数取值：{uniq}")
        print(f"头部行变体：{len(texts)} 种")
        stable = len(uniq) == 1
        print(f"行数恒定（不闪）：{'PASS' if stable else 'FAIL'}")
        for t in sorted(texts)[:3]:
            print("  头部样例：", t[:100])
        return 0 if stable else 1
    finally:
        tm("kill-session", "-t", SESSION, check=False)


if __name__ == "__main__":
    sys.exit(main())
