#!/usr/bin/env python3
"""端到端验收：在真 TUI 里跑 `/steward start 修复 README 里的错字`，检查闭环。

用法：
    python3 scripts/e2e-tui.py            # 临时目录里跑，跑完保留现场并打印路径
    python3 scripts/e2e-tui.py --keep DIR # 指定工作目录

检查项（任一不满足则退出码非 0）：
  1. 进入 boss 全屏（首行是 `┏ steward · <任务>` 边框）
  2. boss 招了人（.steward/team.json 有 members）
  3. 成员真的跑过工具（面板出现过 `running · <tool>`）
  4. 完工报告存在且 status: done
  5. 报告以 `[reply from <name>]` 回到 boss 对话
  6. README 里的错字被改掉
"""

import argparse
import json
import os
import pty
import re
import select
import shutil
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TASK = "修复 README 里的错字"


def strip_ansi(raw: str) -> str:
    """把 TUI 的转义序列摊平成可读行：光标定位当换行，其余控制序列丢掉。"""
    s = re.sub(r"\x1b\[[0-9;]*[Hf]", "\n", raw)
    s = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", s)
    s = re.sub(r"\x1b\[[0-9;?<=>]*[a-zA-Z~]", "", s)
    s = re.sub(r"\x1b[()][A-Z0-9]|\x1b[=>]", "", s)
    return s.replace("\r", "\n")


def drive(cwd: str, screen: str, budget: int) -> None:
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execvp("pi", ["pi", "-ne", "-e", REPO])

    buf = []

    def pump(seconds: float) -> None:
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], 0.2)
            if not ready:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                return
            if not chunk:
                return
            buf.append(chunk)

    pump(12)
    os.write(fd, f"/steward start {TASK}\r".encode())
    pump(5)
    pump(budget)  # 等 boss 招人、派活、worker 干活
    os.write(fd, b"y")  # 万一弹审批框
    pump(60)
    os.write(fd, b"\x1b")
    pump(3)
    os.write(fd, b"/exit\r")
    pump(3)

    with open(screen, "w", encoding="utf-8") as fh:
        fh.write(b"".join(buf).decode("utf-8", "replace"))


def check(cwd: str, screen: str) -> list[tuple[str, bool, str]]:
    text = strip_ansi(open(screen, encoding="utf-8", errors="replace").read())
    lines = [ln.strip() for ln in text.splitlines()]
    steward = os.path.join(cwd, ".steward")
    results = []

    def add(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    banner = next((ln for ln in lines if ln.startswith("┏ steward ·")), "")
    add("进入 boss 全屏", bool(banner), banner[:70] or "没找到 `┏ steward · …` 边框")

    team_path = os.path.join(steward, "team.json")
    members = []
    if os.path.exists(team_path):
        members = list(json.load(open(team_path, encoding="utf-8")).get("members", {}))
    add("boss 招了人", bool(members), f"members={members}" if members else "team.json 不存在或为空")

    tools_seen = sorted({m.group(1) for ln in lines for m in [re.search(r"running\s+·\s+(\w+)", ln)] if m})
    add("成员跑过工具", bool(tools_seen), f"面板出现过的 tool: {tools_seen}" if tools_seen else "面板从未出现 `running · <tool>`")

    reports_dir = os.path.join(steward, "reports")
    reports = sorted(os.listdir(reports_dir)) if os.path.isdir(reports_dir) else []
    done = []
    for name in reports:
        body = open(os.path.join(reports_dir, name), encoding="utf-8").read()
        if "status: done" in body:
            done.append(name)
    add("完工报告 status: done", bool(done), f"{done}" if done else f"reports={reports}")

    replies = sorted({ln for ln in lines if ln.startswith("[reply from")})
    add("报告回到 boss 对话", bool(replies), replies[0][:80] if replies else "对话里没有 `[reply from …]`")

    readme = open(os.path.join(cwd, "README.md"), encoding="utf-8").read()
    add("README 错字已修", "hello world" in readme, readme.strip().replace("\n", " ⏎ "))

    return results


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", metavar="DIR", help="用指定目录当工作目录（不建临时目录）")
    ap.add_argument("--budget", type=int, default=180, help="等 boss 干活的最长秒数")
    ap.add_argument("--screen", metavar="FILE", help="把 TUI 原始输出存到这个文件")
    args = ap.parse_args()

    cwd = args.keep or tempfile.mkdtemp(prefix="steward-e2e-")
    os.makedirs(cwd, exist_ok=True)
    with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n\nhelo wrld\n")
    screen = args.screen or os.path.join(cwd, "screen.log")

    print(f"工作目录: {cwd}")
    print(f"屏幕记录: {screen}")
    drive(cwd, screen, args.budget)

    results = check(cwd, screen)
    print()
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")

    if not args.keep and os.environ.get("STEWARD_E2E_CLEANUP") == "1":
        shutil.rmtree(cwd, ignore_errors=True)

    return 0 if all(ok for _, ok, _ in results) else 1


if __name__ == "__main__":
    sys.exit(main())
