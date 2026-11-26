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


def window_of(text: str) -> list[str]:
    """只取面板聚焦窗口那几行（头部之下、分隔线之上），别把聊天区算进来。"""
    lines = text.splitlines()
    start = next((i for i, l in enumerate(lines) if re.match(r"^┃[●○◐!] \S+\(.+\) · ", l)), None)
    if start is None:
        return []
    end = next((i for i in range(start + 1, len(lines)) if "─" * 20 in lines[i]), None)
    return [lines[i].strip("┃ ").rstrip() for i in range(start + 1, end if end else len(lines))]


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

        # 从花名册取成员 name：抓屏匹配图标容易扑空（面板可能正处聚焦视图）。
        team_path = os.path.join(cwd, ".pi/steward", "team.json")
        names = []
        if os.path.exists(team_path):
            names = list(json.load(open(team_path, encoding="utf-8")).get("members", {}).keys())
        if not names:
            names = re.findall(r"[●○◐!]\s+\S+?\(([a-z0-9][a-z0-9-]*)\)", text)
        out["members"] = names
        print(f"成员：{names}")
        if not names:
            print("拿不到成员名，探针中止")
            return 2
        target = names[0]

        tm("send-keys", "-t", SESSION, f"/steward switch {target}", "C-m")
        time.sleep(2)
        after_switch = screen()
        out["after_switch"] = after_switch

        # 等它空下来再发话：忙着的时候发过去只会排队，我们能干等到超时。
        ok, _ = wait_for(
            lambda t: not re.search(r"[●◐] \S+\([a-z0-9-]+\) · .* · running", t) or "○ " in t,
            240,
            1.5,
        )
        print(f"成员空下来：{'OK' if ok else 'MISS（等不到 idle，仍继续）'}")

        # 让它开口。
        tm("send-keys", "-t", SESSION, "用三句话说清楚你刚才做了什么，慢慢说。", "C-m")

        # 高频抓屏，只认**窗口里**的 `▸`（编辑器那行也是 `┃▸`，不能全局搜）。
        frames: list[list[str]] = []
        deadline = time.time() + 150
        hit = None
        while time.time() < deadline:
            text = screen()
            rows = [r for r in window_of(text) if r]
            if rows and rows != (frames[-1] if frames else None):
                frames.append(rows)
            if any(r.startswith("▸ ") for r in rows):
                hit = text
                break
            time.sleep(0.3)
        print(f"抓到窗口里的 ▸ 行：{'OK' if hit else 'MISS（150 秒内窗口没有流式输出）'}")
        out["frames"] = frames[-6:]
        if hit:
            out["first_ghost"] = hit
            # 再抓几秒，证明这一句还在长（不是定格）。
            a = [r for r in window_of(hit) if r]
            grown = False
            for _ in range(15):
                time.sleep(0.4)
                b = [r for r in window_of(screen()) if r]
                if b != a:
                    grown = True
                    out["second_ghost"] = screen()
                    out["after_rows"] = b
                    break
            out["ghost_changed"] = grown
        print("窗口变化次数：", len(frames))
        for rows in frames[-4:]:
            print("   帧：", rows)
        if out.get("ghost_changed"):
            print("2.5 秒后窗口：", out.get("after_rows"))

        with open(os.path.join(cwd, "probe-switch.json"), "w", encoding="utf-8") as fh:
            json.dump(out, fh, ensure_ascii=False, indent=2)
        print("\n===== 切过去之后的整屏 =====")
        print(after_switch)
        if hit:
            print("\n===== 第一次看到窗口有 ▸ 的整屏 =====")
            print(hit)
        return 0
    finally:
        tm("kill-session", "-t", SESSION, check=False)
        if not args.keep:
            shutil.copy(os.path.join(cwd, "probe-switch.json"), "/tmp/probe-switch.json") if os.path.exists(
                os.path.join(cwd, "probe-switch.json")
            ) else None


if __name__ == "__main__":
    sys.exit(main())
