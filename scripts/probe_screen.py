#!/usr/bin/env python3
"""Shared screen parsing, approval reading and offline fixtures for the terminal probes.

Only the current panel shape is recognized: the focus block header `╭─ ● Aria · worker/docs · running`,
a body that starts with `│ ` and ends at the status bar `├─ steward · <dialog target> ...`. The legacy
`┃` full-screen frame was removed and is deliberately unsupported here, so an old fixture is never
mistaken for "a window".

Pure functions plus read-only file reads: no prompt is sent and no model is touched; the probes'
`--self-test` validates the criteria themselves through the `focus_frame()` fixture below.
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
    """Return the focus block body (`│` rows after the header and before the status bar); None when nothing is focused."""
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
    """The sentence being written inside the window (the `▸ ` prefix); an empty string when there is none."""
    for row in rows or []:
        if row.startswith("▸"):
            return row
    return ""


def live_grew(before: list[str] | None, after: list[str] | None) -> bool:
    """Whether the window is still growing between two frames; with a `▸` row, compare that one first (cursor blink / scroll hints are not growth).
    
    A vanishing `▸` means the sentence already finished, which is not "still growing" -- this keeps the
    wrap-up from being taken for streaming.
    """
    marked_before = live_row(before)
    marked_after = live_row(after)
    if marked_before and not marked_after:
        return False
    if marked_before or marked_after:
        return marked_after != marked_before
    return (before or []) != (after or [])


def focus_state(text: str) -> str | None:
    """The state word from the focus block header; None when there is no focus block."""
    for line in text.splitlines():
        if not FOCUS_HEAD.match(line):
            continue
        match = FOCUS_STATE.search(line)
        return match.group(1) if match else None
    return None


def sees_running(text: str) -> bool:
    """A member only counts as working when the status bar shows the running counter (N >= 1); the Chinese literal stays frozen in the regex below."""
    for line in text.splitlines():
        if STATUS_BAR.match(line) and re.search(r"· [1-9]\d* 运行\b", line):
            return True
    return False


def approval_prompt_visible(text: str, request_id: str) -> bool:
    """Whether the current approval dialog has already rendered this request (its title plus the agree entry)."""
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
    """Whether streaming was really seen after switching: both the `▸` row and growth of its content are required.
    
    Seeing only `▸` may be a frame frozen on the previous sentence; seeing only window changes may be a
    fallback banner or a scroll counter. The real probe uses this verdict to pick its exit code, and the
    self-test asserts that either piece of missing evidence FAILs.
    """
    return bool(saw_live) and bool(grew)


def flicker_verdict(frames: list[list[str] | None], lives: list[str]) -> tuple[bool, str]:
    """Whether the focus window is "continuously parseable + constant row count + streaming actually seen".
    
    - frames: one frame per sample; `None` means that frame did not parse into a focus window (a dropped frame fails);
    - the row count must be identical throughout and never below 8 rows;
    - lives holds each frame's `▸` row; at least two different contents must show up before it counts as
    real streaming (a single frame, an all-static run or fallback banners alone are not evidence).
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
    """Sleep for seconds but never past deadline -- a fixed wait counts against the whole-round budget too."""
    time.sleep(max(0.0, min(seconds, deadline - time.time())))


def wait_for(capture, pred, budget: float, interval: float = 1.0) -> tuple[bool, str]:
    """Poll screen captures until pred is true; when the budget runs out return (False, last frame).
    
    capture comes from the caller (the real probe passes tmux captures, the self-test passes a fixture
    sequence), which is what makes the timeout path offline-verifiable as well.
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
    """Offline fixture: a focus block in the current product shape (header + plan rows + fixed 8-row window + status bar).
    
    Each steps item carries its own `✓`/`●`/`○`; when live is non-empty, the window's last row carries `▸ `.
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
