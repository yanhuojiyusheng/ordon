#!/usr/bin/env python3
"""终端探针共享的屏幕解析、审批读取与离线夹具。

只认当前面板形状：聚焦块头部 `╭─ ● 阿岩 · worker/docs · running`，正文以
`│ ` 起头，到状态条 `├─ steward · 对话对象 …` 结束。旧版 `┃` 整屏框已经删除，
这里故意不兼容，避免把旧夹具当成“有窗口”。

纯函数 + 只读文件读取，不发 prompt、不碰模型；探针的 `--self-test` 用下面的
`focus_frame()` 夹具验证判据本身。
"""

import json
import os
import re
import time

# Matches FOCUS_WINDOW_ROWS at src/tui/focus-log.ts:16; the focus window is always padded to 8 rows.
FOCUS_WINDOW_ROWS = 8

# `src/tui/ui.ts:544-559` focusBlock() header: `╭─ ` + status icon + codename + ` · role/department · status`.
FOCUS_HEAD = re.compile(r"^\s*╭─\s+[●◐!◌×○■?]\s+\S+\s+·\s+")
# `src/tui/ui.ts:489`: with a focus block the status bar starts with `├─ `, otherwise `── `.
STATUS_BAR = re.compile(r"^\s*(?:├─|──)\s*steward\s+·\s*对话对象\s")
# Status words inside the focus block header (`running` / `idle` / ...).
FOCUS_STATE = re.compile(r"·\s+(running|waiting|idle|stuck|interrupted|dead|stopped)\s*(?:·|$)")
def panel_window(text: str) -> list[str] | None:
    """取聚焦块正文（头部之后、状态条之前的 `│` 行），未聚焦时返回 None。"""
    lines = text.splitlines()
    start = next((i for i, line in enumerate(lines) if FOCUS_HEAD.match(line)), None)
    if start is None:
        return None
    end = next((i for i in range(start + 1, len(lines)) if STATUS_BAR.match(lines[i])), None)
    if end is None:
        return None
    rows = []
    for line in lines[start + 1 : end]:
        body = line.lstrip()
        if not body.startswith("│"):
            return None
        rows.append(body[1:].lstrip())
    return rows


def live_row(rows: list[str] | None) -> str:
    """窗口里正在写的那一句（`▸ ` 前缀）；没有则空串。"""
    for row in rows or []:
        if row.startswith("▸"):
            return row
    return ""


def live_grew(before: list[str] | None, after: list[str] | None) -> bool:
    """两帧窗口是否仍在长；有 `▸` 行时优先比较它（光标闪烁/滚动提示不算增长）。

    `▸` 消失表示这一句已经说完，不算「还在长」，避免把收尾误判成流式。
    """
    marked_before = live_row(before)
    marked_after = live_row(after)
    if marked_before and not marked_after:
        return False
    if marked_before or marked_after:
        return marked_after != marked_before
    return (before or []) != (after or [])


def focus_state(text: str) -> str | None:
    """聚焦块头部里的状态词；没有聚焦块返回 None。"""
    for line in text.splitlines():
        if not FOCUS_HEAD.match(line):
            continue
        match = FOCUS_STATE.search(line)
        return match.group(1) if match else None
    return None


def sees_running(text: str) -> bool:
    """状态条里出现 `· N 运行`（N ≥ 1）才算成员在干活。"""
    for line in text.splitlines():
        if STATUS_BAR.match(line) and re.search(r"· [1-9]\d* 运行\b", line):
            return True
    return False


def approval_prompt_visible(text: str, request_id: str) -> bool:
    """当前审批弹窗是否已经渲染出这个申请（标题 + 同意项）。"""
    return f"雇佣审批 · {request_id}" in text and "同意雇佣" in text


def read_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return default


def read_approval(cwd: str) -> dict:
    return read_json(os.path.join(cwd, ".pi/steward/teams/default/approval.json"), {})


def read_members(cwd: str) -> dict:
    team = read_json(os.path.join(cwd, ".pi/steward/teams/default/team.json"), {})
    return team.get("members", {}) if isinstance(team, dict) else {}


def approved_batch(request_id: str, approval: dict, members: dict) -> bool:
    return (
        approval.get("id") == request_id
        and approval.get("status") == "approved"
        and bool(approval.get("members"))
        and all(members.get(m["name"], {}).get("hireRequestId") == request_id for m in approval["members"])
    )


def switch_verdict(saw_live: bool, grew: bool) -> bool:
    """切过去之后是否真的看到流式：`▸` 行和它的内容增长缺一不可。

    只看到 `▸` 可能是定格在上一句；只看到窗口变化可能是兜底文案或滚动计数。
    正式探针拿这个结论决定退出码，自检则断言两种缺证据都会 FAIL。
    """
    return bool(saw_live) and bool(grew)


def flicker_verdict(frames: list[list[str] | None], lives: list[str]) -> tuple[bool, str]:
    """聚焦窗口是否「持续可解析 + 行数恒定 + 实见流式」。

    - frames 每个采样一帧：`None` 表示那帧解析不出聚焦窗口（丢帧即失败）；
    - 行数必须全程一致且不少于 8 行；
    - lives 是各帧的 `▸` 行，必须出现至少两种不同内容才算真的在流式
      （单帧、全静态、只看兜底文案都不算证据）。
    """
    if len(frames) < 2:
        return False, f"采样帧不足（{len(frames)}）"
    missing = sum(1 for rows in frames if rows is None)
    if missing:
        return False, f"{missing}/{len(frames)} 帧解析不出聚焦窗口"
    counts = [len(rows) for rows in frames if rows is not None]
    if len(set(counts)) != 1:
        return False, f"行数变化：{sorted(set(counts))}"
    if counts[0] < FOCUS_WINDOW_ROWS:
        return False, f"行数不足：{counts[0]} < {FOCUS_WINDOW_ROWS}"
    marked = [row for row in lives if row]
    if not marked:
        return False, "采样期间没有 ▸ 流式行"
    if len(set(marked)) < 2:
        return False, "▸ 行内容始终不变（未实见流式）"
    return True, f"{len(frames)} 帧行数恒为 {counts[0]}，▸ 行变化 {len(set(marked))} 种"


def nap(deadline: float, seconds: float) -> None:
    """睡 seconds，但不超过 deadline —— 固定等待也计入整轮预算。"""
    time.sleep(max(0.0, min(seconds, deadline - time.time())))


def wait_for(capture, pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
    """轮询抓屏直到 pred 为真；budget 到期返回 (False, 最后一帧)。

    capture 由调用方传入（真探针传 tmux 抓屏，self-test 传夹具序列），
    这样超时路径也能离线验证。
    """
    deadline = time.time() + max(0.0, budget)
    text = ""
    while time.time() < deadline:
        text = capture()
        if pred(text):
            return True, text
        time.sleep(max(0.0, min(interval, deadline - time.time())))
    return False, text


def focus_frame(state: str = "running", live: str = "", steps: tuple[str, ...] = ()) -> str:
    """离线夹具：当前产品形状的聚焦块（头部 + 计划行 + 固定 8 行窗口 + 状态条）。

    steps 每项带自己的 `✓`/`●`/`○`；live 非空时窗口最后一行带 `▸ `。
    """
    icon = "●" if state == "running" else "○"
    lines = [f"╭─ {icon} 阿岩 · worker/boss 直属 · {state}"]
    lines.extend(f"│ {step}" for step in steps)
    for index in range(FOCUS_WINDOW_ROWS):
        if live and index == FOCUS_WINDOW_ROWS - 1:
            lines.append(f"│ ▸ {live}")
        elif index == 0:
            lines.append("│   hello")
        else:
            lines.append("│")
    lines.append("├─ steward · 对话对象 阿岩 · 2 人 · 1 运行 · 任务 ──── esc 中断 ─")
    return "\n".join(lines) + "\n"


APPROVAL_FRAME = """\
雇佣审批 · req-1
首批组队需要审批
阿岩（阿岩） · worker · boss 直属
Esc 暂缓 · /steward status 可重新打开
> 同意雇佣
  拒绝雇佣
"""

# The real render shape matching the test/tui/panel-render.test.ts assertions: member view, keeping
# indentation, code blocks and the `▸` live line inside the window. Verifies the parser handles real product output, not just fixtures.
REAL_FRAME = "\n".join(
    [
        "╭─ ○ 顾远 · worker/core · idle · 1/3",
        "│",
        "│",
        "│",
        "│",
        "│   先看 README.md。",
        "│",
        "│   ```ts",
        "│ ▸   run();",
        "├─ steward · 对话对象 顾远 · 2 人 · 0 运行 · 任务 ──── esc 退出 ─",
    ]
)
