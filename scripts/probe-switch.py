#!/usr/bin/env python3
"""探针：真 TUI 里切到某成员后，面板能不能看到他**正在写的这一句**。

用法：
    python3 scripts/probe-switch.py [--keep DIR]

干什么：
  1. tmux 里跑 `pi -ne -e <repo>`，`/steward <任务>` 进模式、确认计划、确认组队；
  2. 等出现 `running`，执行 `/steward switch <成员>`；
  3. 之后每 0.3 秒抓一次屏，把**第一次看到 `┃ ▸ `** 的画面存下来，
     并在抓到后 2 秒再抓一次，比较这两次窗口内容是否在变（= 真的是流式，不是定格）。

退出码 0 = 探针跑完（不代表断言通过）；断言结果打印在最后。
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SESSION = "steward-probe"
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


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep")
    ap.add_argument("--budget", type=int, default=420)
    args = ap.parse_args()

    cwd = args.keep or tempfile.mkdtemp(prefix="steward-probe-")
    if not args.keep:
        with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
            fh.write("# demo\n\nrecieve the message\n")
    print(f"工作目录：{cwd}")

    tm("kill-session", "-t", SESSION, check=False)
    tm("new-session", "-d", "-s", SESSION, "-x", "120", "-y", "45", "-c", cwd, f"pi -ne -e {REPO}")
    out: dict[str, object] = {}
    try:
        time.sleep(9)
        tm("send-keys", "-t", SESSION, f"/steward {TASK}", "C-m")

        ok, text = wait_for(lambda t: "编制计划 · 待确认" in t and "选择 · Enter" in t, 120)
        print(f"计划框：{'OK' if ok else 'MISS'}")
        time.sleep(1.5)
        tm("send-keys", "-t", SESSION, "Enter")

        ok, text = wait_for(lambda t: "组建团队" in t or ("招 " in t and "人？" in t), 90)
        print(f"组队框：{'OK' if ok else 'MISS'}")
        if ok:
            tm("send-keys", "-t", SESSION, "C-m")

        ok, text = wait_for(lambda t: "┏ steward ·" in t, 90)
        print(f"进入模式：{'OK' if ok else 'MISS'}")

        # 等真的有人开始干活。
        ok, text = wait_for(lambda t: "running" in t or re.search(r"· [1-9]\d* 运行中", t) is not None, 120, 1.5)
        print(f"有人开工：{'OK' if ok else 'MISS'}")

        # 从面板里取成员 name（`代号(name)` 括号里那串）。
        names = re.findall(r"[●○◐!]\s+\S+?\(([a-z0-9][a-z0-9-]*)\)", text)
        out["members"] = names
        print(f"面板上的成员：{names}")
        if not names:
            print("拿不到成员名，探针中止")
            return 2
        target = names[0]

        tm("send-keys", "-t", SESSION, f"/steward switch {target}", "C-m")
        time.sleep(2)
        after_switch = screen()
        out["after_switch"] = after_switch

        # 切过去后立刻高频抓屏，等 `┃ ▸ ` 出现。
        seen: list[str] = []
        deadline = time.time() + 150
        first = None
        while time.time() < deadline:
            text = screen()
            if "┃▸ " in text:
                first = text
                seen.append(text)
                break
            time.sleep(0.3)
        print(f"抓到 ▸ 输出行：{'OK' if first else 'MISS（面板窗口 150 秒内没出现输出）'}")
        if first:
            out["first_ghost"] = first
            time.sleep(2.5)
            second = screen()
            out["second_ghost"] = second
            a = [l for l in first.splitlines() if l.startswith(("┃▸", "┃  "))]
            b = [l for l in second.splitlines() if l.startswith(("┃▸", "┃  "))]
            print("第一次 ▸ 行：", a)
            print("2.5 秒后 ▸ 行：", b)
            out["ghost_changed"] = a != b

        with open(os.path.join(cwd, "probe-switch.json"), "w", encoding="utf-8") as fh:
            json.dump(out, fh, ensure_ascii=False, indent=2)
        print("\n===== 切过去之后的整屏 =====")
        print(after_switch)
        if first:
            print("\n===== 第一次看到 ▸ 的整屏 =====")
            print(first)
        return 0
    finally:
        tm("kill-session", "-t", SESSION, check=False)
        if not args.keep:
            shutil.copy(os.path.join(cwd, "probe-switch.json"), "/tmp/probe-switch.json") if os.path.exists(
                os.path.join(cwd, "probe-switch.json")
            ) else None


if __name__ == "__main__":
    sys.exit(main())
