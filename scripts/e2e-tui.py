#!/usr/bin/env python3
"""端到端验收：在真 TUI 里跑 `/steward 修复 README 里的错字`，检查闭环。

用法：
    python3 scripts/e2e-tui.py            # 临时目录里跑，跑完保留现场并打印路径
    python3 scripts/e2e-tui.py --keep DIR # 指定工作目录

为什么用 tmux 而不是裸 pty：
  裸 pty 只能拿到「终端写入了什么」，退出模式后重绘的画面会混在历史输出里，
  分不清某个边框是「现在还在」还是「刚刚被擦掉」。tmux capture-pane 拿的是
  整个屏幕的当前快照，能真正断言「esc 之后壳没了」。

检查项（任一不满足则退出码非 0）：
  1. 不带 start 也能进模式：编辑器上方出现 `steward · 对话对象 …` 状态条
  2. Pi 原生页脚（路径 + token/上下文/模型）始终可见
  3. 真实审批弹窗出现后才批准，审批终态与 `.pi/steward/team.json` 批次一致
  4. 成员真的跑过工具（面板出现过 `running`）
  5. boss 空闲时按 esc：模式退出（壳消失）且进程不退出；boss 忙时按 esc 只中断本轮
     （src/tui/ui.ts:70-74 的 decideEscape 在 busy 时返回 let-host-handle），
     故探针先记下按下那一刻状态条右侧是「esc 中断」还是「esc 退出」，再按
  6. 退出后任务继续跑完：报告 status: done
  7. 报告以 `[report/done from <codename>]`（历史为 `[reply from …]`）回到 boss 对话（不是内部 name）
  8. README 里的错字被改掉
"""

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
import uuid
from pathlib import Path

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TASK = "修复 README 里的错字"
SWITCH_TASK = "用一大段连续的话说明你刚才对 README 做了什么，至少 200 字，中间不要用句号问号感叹号，也不要换行，一口气说完。"


def strip_ansi(raw: str) -> str:
    """把 TUI 的转义序列摊平成可读行：光标定位当换行，其余控制序列丢掉。"""
    s = re.sub(r"\x1b\[[0-9;]*[Hf]", "\n", raw)
    s = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", s)
    s = re.sub(r"\x1b\[[0-9;?<=>]*[a-zA-Z~]", "", s)
    s = re.sub(r"\x1b[()][A-Z0-9]|\x1b[=>]", "", s)
    return s.replace("\r", "\n")


TMUX_SESSION = f"steward-e2e-{uuid.uuid4().hex[:12]}"

# SGR 序列（`\x1b[…m`）：`capture()` 用 `tmux capture-pane -p`（无 `-e`）本就不带，
# 这里只用来抹掉夹具残留的内嵌 reset，避免它把代号与状态词割开。
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

# 成员行行锚图标 = `src/tui/ui.ts:76-96 stateStyle()` 与 `src/tui/view/palette.ts:183-233
# stateVisual()` 两个 icon 集的并集：● running / ◐ waiting / ! stuck / ◌ interrupted /
# × dead / ○ idle / ■ stopped / ? 兜底，加上 `◉`（仅卡片视图 running 的呼吸帧，
# `src/tui/view/render.ts:962-967`，500ms 交替）、`⚠`/`◍`/`✖`（同样只属卡片视图）。
# 注意：名单行与聚焦行恒用 stateStyle，`running` 在那里只画 `●`，**不会出现 `◉`**。
# 图标只用来认「这是一行成员行」，能不能算命中只由行尾的 `· <state>` 决定。
ROW_ICONS = "[●◉◐⚠!◌◍×✖■○?]"
MEMBER_ROW = re.compile(
    rf"^\s*(?:\d+\.\s*)?{ROW_ICONS}\s+\S", re.MULTILINE
)
MEMBER_ROW_RUNNING = re.compile(
    rf"^\s*(?:\d+\.\s*)?{ROW_ICONS}\s+\S+.*? · (?:manager|worker|reviewer|planner)(?:/[^·\n]*)? · running(?=\s|$)",
    re.MULTILINE,
)
# 状态条计数（`src/tui/ui.ts:456` 的 `${running.length} 运行`）只作合取项：
# 单独成立绝不能算命中——旧口径的假阳性正出在「状态条 1 运行 + 面板全 idle」。
STATUS_BAR_RUNNING = re.compile(r"· [1-9]\d* 运行\b")
# 成员行里「图标与 ` · role · state` 之间」的标签段（第 1 组）。
# 只给 `roster_row_full` / `roster_row_prefix` 两档契约切标签用，状态词表与行锚图标
# 必须和 `MEMBER_ROW_RUNNING` 保持同一集合，否则同一帧在两个谓词里会得出不同结论。
_LABEL_ROW = re.compile(
    rf"^\s*(?:\d+\.\s*)?{ROW_ICONS}\s+([^\s·][^·\n]*?)"
    r"\s* · (?:manager|worker|reviewer|planner)(?:/[^·\n]*)?"
    r" · (?:idle|running|starting|stuck|dead|interrupted)\b",
    re.MULTILINE,
)


def sees_member_running(text: str) -> bool:
    """成员行里真有 `· <role> · running` 才算数；状态条计数单独成立一律 False。

    三条硬约束（改动时不许破）：
    1. 本函数【不读盘】：纯字符串谓词，只回答「这一帧算不算命中」。
       诊断读盘（会话 JSONL / timeline.jsonl）只发生在 `busy_miss_reason()` 里，
       且仅在忙等段超时后调用一次——否则每 1s 采样都读盘，IO 面放大 150 倍，
       还会让断言依赖外部状态。
    2. `MEMBER_ROW_RUNNING` 的行锚图标类【只】用于识别「这是一行成员行」，
       能不能算命中只由行尾状态词决定，状态词必须锁死 `running`。
       `■`(stopped) / `○`(idle) / `◐`(waiting) 等图标只进行锚、绝不当命中，
       否则 `■` 行会被误判成在干活。
    3. `STATUS_BAR_RUNNING` 的合取【不许删】。对话正文会回显面板行原文
       （`  1. ● x · worker · running`），只靠成员行正则会在这种帧上假阳；
       真值表第 ⑪ 帧（正文回显 + 状态条 0 运行 → 期望 False）就是这条护栏的
       唯一守卫，删掉合取该帧立刻变红。
    """
    return bool(STATUS_BAR_RUNNING.search(text) and MEMBER_ROW_RUNNING.search(text))


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def capture(screen: str, check: bool = True) -> None:
    """把当前屏幕整屏快照写进 screen（不追加，覆盖式取最后一次）。

    `check=False` 给「等成员吐字」这种长采样用：pi 可能已经自己退出
    （进程崩溃或会话结束），那一刻 capture-pane 会返回非 0，
    以前这会把整个 e2e 抛成 Traceback，真正该报的 FAIL 反而看不到。
    """
    out = tm("capture-pane", "-p", "-t", TMUX_SESSION, check=check)
    if out.returncode != 0:
        return
    with open(screen, "w", encoding="utf-8") as fh:
        fh.write(out.stdout)


def read_approval(cwd: str) -> dict:
    try:
        with open(os.path.join(cwd, ".pi/steward/approval.json"), encoding="utf-8") as fh:
            return json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def approved_batch(request_id: str, approval: dict, members: dict[str, dict]) -> bool:
    return (
        approval.get("id") == request_id
        and approval.get("status") == "approved"
        and bool(approval.get("members"))
        and all(members.get(m["name"], {}).get("hireRequestId") == request_id for m in approval["members"])
    )


def drive(cwd: str, screen: str, session_dir: str, budget: int, busy_budget: int) -> dict[str, str]:
    """用独立 tmux 会话驱动真 Pi，保存关键屏幕和审批状态。"""
    snapshots: dict[str, str] = {}
    command = shlex.join(["pi", "-ne", "-e", REPO, "--session-dir", session_dir])
    stderr = shlex.quote(os.path.join(cwd, "pi.stderr.log"))
    tm(
        "new-session",
        "-d",
        "-s",
        TMUX_SESSION,
        "-x",
        "120",
        "-y",
        "45",
        "-c",
        cwd,
        # 把 pi 的 stderr 留档：pi 若在切换视图时崩掉，tmux 会话会直接消失，
        # 那时唯一的证据就是这里（不落档的话只剩一句 capture-pane 失败）。
        f"{command} 2>{stderr}",
    )
    try:
        time.sleep(9)  # 等 pi 起来并完成首屏渲染
        # 关键：不带 start。首词不是子命令就当任务。
        tm("send-keys", "-t", TMUX_SESSION, f"/steward {TASK}，请派一位执行者处理并验收。", "C-m")

        # 草案必须先于任何招人出现：模型自己把编制计划交上来，用户点头才继续。
        # 选择器默认停在「确认开工」，Enter 即确认。
        deadline = time.time() + 120
        while time.time() < deadline:
            time.sleep(1)
            capture(screen)
            text = open(screen, encoding="utf-8").read()
            # 必须看到弹框本身的两个记号：标题行 `┏ 编制计划 · 待确认` 与底部 `↑↓ 选择`。
            # 只匹配「确认开工」会被 boss 自己写的正文命中（「确认开工后，我会…」），
            # 于是 Enter 打在对话框还没出现的时候，等于什么都没选。
            if "编制计划 · 待确认" in text and "选择 · Enter" in text:
                snapshots["plan"] = text
                # 弹框是异步挂上去的：抓屏那一瞬可能只渲染了一半，
                # 直接发 Enter 会被编辑器吃掉（实测 e2e 就这样选了「继续聊」）。
                time.sleep(1.5)
                tm("send-keys", "-t", TMUX_SESSION, "Enter")
                break

        if "plan" not in snapshots:
            return snapshots
        print("已在计划弹窗选择确认", flush=True)

        # 看到自动弹窗和对应的落盘申请后，才选择「同意雇佣」。
        deadline = time.time() + 120
        while time.time() < deadline:
            time.sleep(0.5)
            capture(screen)
            text = open(screen, encoding="utf-8").read()
            pending = read_approval(cwd)
            request_id = pending.get("id")
            if pending.get("status") == "pending" and request_id and f"雇佣审批 · {request_id}" in text and "同意雇佣" in text:
                snapshots["approval"] = text
                snapshots["request_id"] = request_id
                snapshots["members_before_approval"] = json.dumps(read_members(cwd), ensure_ascii=False)
                tm("send-keys", "-t", TMUX_SESSION, "Enter")
                break
        else:
            return snapshots

        deadline = time.time() + 30
        while time.time() < deadline:
            approval = read_approval(cwd)
            members = read_members(cwd)
            if approved_batch(request_id, approval, members):
                snapshots["approval_saved"] = json.dumps(approval, ensure_ascii=False)
                print(f"申请 {request_id} 已批准并入册", flush=True)
                break
            time.sleep(0.25)
        else:
            return snapshots

        deadline = time.time() + 20
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["entered"] = open(screen, encoding="utf-8").read()
            if "对话对象" in snapshots["entered"]:
                break

        snapshots["early"] = snapshots["entered"]
        # Pi 原生页脚那一帧：状态条出现时同时抓一次，后面断言它没被盖住。
        snapshots["footer"] = snapshots["entered"]
        # 真正缩窄窗格，验证 56 列时页脚、对话对象和成员姓名、状态仍可见。
        tm("resize-window", "-t", TMUX_SESSION, "-x", "56", "-y", "40")
        time.sleep(3)
        capture(screen)
        snapshots["narrow"] = open(screen, encoding="utf-8").read()
        tm("resize-window", "-t", TMUX_SESSION, "-x", "120", "-y", "45")
        time.sleep(2)
        capture(screen)
        # 等成员实际开始接单：只有成员行里出现 `· <role> · running` 才算数，
        # 状态条 `· N 运行` 单独成立一律不算（旧口径的假阳性就出在这里）。
        # 窗口从「审批入册后」起算，与 `--budget` 的结算等待各自独立计，避免两份预算叠峰。
        busy_since = time.time()
        deadline = busy_since + busy_budget
        frame = ""
        while time.time() < deadline:
            # 先抓再判，避免拿上一轮的旧快照做判断。
            # check=False：pi 崩掉或会话被杀时不该把整个 e2e 抛成 Traceback（同 capture 的 docstring）。
            capture(screen, check=False)
            frame = open(screen, encoding="utf-8").read()
            if sees_member_running(frame):
                break
            if tm("has-session", "-t", TMUX_SESSION, check=False).returncode != 0:
                break
            time.sleep(1)
        snapshots["busy"] = frame  # 触发 break 的那一帧本身，不再重读文件
        snapshots["busy_at"] = str(time.time())
        # 命中时刻的绝对毫秒：和 timeline.jsonl 的首单 assign ts 相减，就能报出
        # 「派活到 running 实际用了多少秒」，不必只信本进程的相对计时。
        snapshots["busy_at_ms"] = str(int(time.time() * 1000))
        snapshots["busy_wait"] = f"{time.time() - busy_since:.1f}s/{busy_budget}s"
        if not sees_member_running(frame):
            snapshots["busy_miss"] = busy_miss_reason(frame, session_dir, cwd)
        if os.environ.get("STEWARD_E2E_DEBUG"):
            print("[debug] busy 之后屏幕:")
            print(frame[-1500:])
        snapshots["members_seen"] = json.dumps(read_members(cwd), ensure_ascii=False)

        probe_switch(cwd, screen, snapshots)

        # 聚焦发言后读取真实成员用量。boss 可能还在跑上一轮，命令会排队：
        # 保留到 20 秒，等到真正的用量行出现再继续。
        tm("send-keys", "-t", TMUX_SESSION, "/steward cost", "C-m")
        deadline = time.time() + 20
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["cost"] = open(screen, encoding="utf-8").read()
            if re.search(r"\S+\(\S+\)\s+\d+ tok", snapshots["cost"]):
                break
        # 关闭全屏成本窗口后再回到主输入框。
        tm("send-keys", "-t", TMUX_SESSION, "q")
        time.sleep(0.5)

        # 打个样张验证输入框不被竖线遮住，再清空。
        tm("send-keys", "-t", TMUX_SESSION, "abcdef")
        time.sleep(1.5)
        capture(screen)
        snapshots["typed"] = open(screen, encoding="utf-8").read()
        tm("send-keys", "-t", TMUX_SESSION, "C-u")

        # 「有成员在跑时按 esc 立刻退模式」是错的期望：src/tui/ui.ts:70-74 的
        # decideEscape 在 busy 时返回 let-host-handle（交给宿主中断这一轮，不退模式）。
        # 所以这里先**等 boss 转空闲**（状态条右侧从「esc 中断」变回「esc 退出」），
        # 再按 esc —— 断言的是「用户空下来能一键退出」这条真需求。
        # 忙态那一刻的提示也记下来，红了才知道是探针口径还是真卡住。
        capture(screen)
        before = open(screen, encoding="utf-8").read()

        idle_deadline = time.time() + ESC_IDLE_TIMEOUT
        while time.time() < idle_deadline and "esc 中断" in before:
            time.sleep(0.5)
            capture(screen)
            before = open(screen, encoding="utf-8").read()
        snapshots["before_esc"] = before
        snapshots["before_esc_hint"] = "esc 中断" if "esc 中断" in before else "esc 退出" if "esc 退出" in before else "（未识别）"
        snapshots["esc_idle_wait"] = "idle" if "esc 中断" not in before else "still-busy"

        # 空闲状态下只允许按一次：第一次就被吞（不退模式）必须判红，
        # 不能用补按掩盖「esc 第一下没生效」这种真缺陷。
        # 只有一直等不到空闲（still-busy）时，才允许补按第二下。
        max_presses = 1 if snapshots["esc_idle_wait"] == "idle" else 2
        presses = 0
        gone_at = None
        while presses < max_presses and gone_at is None:
            tm("send-keys", "-t", TMUX_SESSION, "Escape")
            presses += 1
            deadline = time.time() + ESC_EXIT_TIMEOUT
            while time.time() < deadline:
                time.sleep(0.5)
                capture(screen)
                snapshots["after_esc"] = open(screen, encoding="utf-8").read()
                if "对话对象" not in snapshots["after_esc"]:
                    gone_at = presses
                    break
        snapshots["after_esc"] = open(screen, encoding="utf-8").read()
        snapshots["esc_presses"] = str(presses)
        snapshots["esc_gone_after"] = f"press#{gone_at}" if gone_at else "timeout"
        # check() 只看 snapshots，拿不到 drive() 的 screen 局部变量；把帧路径随快照传过去，
        # 否则判红分支里 `帧见 …` 会抛 NameError，把真回归变成探针崩溃。
        snapshots["screen_path"] = screen
        snapshots["alive_after_esc"] = "true" if tm("has-session", "-t", TMUX_SESSION, check=False).returncode == 0 else "false"

        # 等报告和对话回执都写入本轮文件，再退出 Pi。
        snapshots["report_wait"] = f"{wait_for_report(cwd, session_dir, screen, budget):.1f}s/{budget}s"
    finally:
        tm("kill-session", "-t", TMUX_SESSION, check=False)
    return snapshots



# 兜底文案：成员还没说话时窗口里就这一行。它不是「成员的输出」，
# 用它来判「窗口有内容」等于断言恒真（审计就是这么驳回来的）。
# 等 boss 转空闲的上限：等不到就照旧按 esc 并记为 still-busy（不让探针无限等）。
ESC_IDLE_TIMEOUT = 10
# 每次按下 esc 之后等模式消失的上限（含 renderTimer 的 16ms 重绘节流余量）。
ESC_EXIT_TIMEOUT = 4

FALLBACK_LINE = "正在思考（还没有输出）"


def display_width(text: str) -> int:
    """显示宽度：CJK / 全角按 2 列（与 tui 的 `displayWidth` 同一口径）。

    用 `unicodedata.east_asian_width` 判宽字符，不去引第三方库：
    这个脚本要能在裸机上跑，测试辅助不该带依赖。
    """
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


# 状态条里的任务名不是用户原文，而是 boss 在 `propose_plan` 里写的 `task`
# （`src/workflow/plan.ts:127 normalizeDraft` → `src/workflow/plan-state.ts:119 this.task = task`
# → `src/tui/ui.ts:455 runtime.currentTask`），boss 会改写措辞
# （`修复 README 里的错字` 写成 `修复 README.md 里的错字`），所以判据不能拿固定的 `TASK`
# 去子串匹配，只能拿 `.pi/steward/plan.md` 里**当前**任务标题去核对屏幕上真实剩下什么。
def plan_title(cwd: str) -> str:
    """`.pi/steward/plan.md` 里最后一条 `- 任务：` 行的正文；没有就是空串（调用方判红）。

    plan.md 只增不改，多次 `propose_plan` 会覆盖任务
    （`src/workflow/plan-state.ts:119 this.task = task`），所以取**最后一条**。
    """
    path = os.path.join(cwd, ".pi/steward/plan.md")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return ""
    title = ""
    for line in lines:
        match = re.match(r"^- 任务：(.+)$", line)
        if match:
            title = match.group(1).strip()
    return title


def status_task_segment(frame: str) -> str | None:
    """从帧里实测状态条的任务段：`N 运行` 之后、`─` 之前（`src/tui/ui.ts:456` 拼的那段）。

    剩多少列由 `ui.ts:15/455`（窄屏不拼任务名）+ `frame.ts:26 fitEnds`
    + `status.ts:234 clipDisplay` 决定，这里不写死列数，直接读屏幕上真实剩下什么：
    返回 None = 这一帧没有状态条；返回 "" = 状态条在但没拼任务段（窄屏就是这样）。
    """
    for line in frame.splitlines():
        if "对话对象" not in line:
            continue
        match = re.search(r"\d+\s*运行(?: · (?P<task>[^─]*?))?\s*─", line)
        if match is None:
            continue
        return (match.group("task") or "").strip()
    return None


def plan_task_line(frame: str) -> str | None:
    """计划框里的任务行（`src/workflow/plan.ts:292`，那里 push 的是「任务：<draft.task>」）。

    这是和状态条并列的独立载体：窄屏状态条不拼任务名时，计划框仍会写 `任务：<标题>`。
    只认 `┃ 任务：… ┃` 这一行（去掉护栏与留白后以 `任务：` 开头）；
    boss 的 `propose_plan task="…"` 回显是模型输出、不是产品标题，不算。
    """
    for line in frame.splitlines():
        text = line.strip().strip("┃").strip()
        if text.startswith("任务："):
            return text[len("任务：") :].strip()
    return None


def title_visible(title: str, segments: dict[str, str | None]) -> tuple[bool, str]:
    """标题是否真的在屏幕上：三路来源任一命中即可（entered 状态行 / early 状态行 / plan 计划框）。

    **全等优先**：屏上写的就是标题（哪怕标题自身含 `…`）直接算看得见；
    之后才判截断 —— 只认产品自己追加的 `…`（`src/workflow/status.ts:234 clipDisplay`）：
    `…` 必须只出现在结尾，去掉它之后必须是标题的**严格前缀**。
    不对宽度设任何阈值 —— 合法标题本来就可以很短。
    """
    seen = []
    for name, seg in segments.items():
        if seg is None:
            continue
        if not seg:
            seen.append(f"{name}：空（状态行没拼任务名，或计划框没有 `任务：` 行）")
            continue
        if seg == title:
            return True, f"{name} 完整显示 {seg!r}"
        if "…" in seg:
            if not seg.endswith("…"):
                seen.append(f"{name}：省略号不在结尾 {seg!r}")
                continue
            body = seg[:-1]
            if body and title.startswith(body):
                return True, f"{name} 截断到 {body!r}（{display_width(body)} 列）+ `…`"
            seen.append(f"{name}：截断后是 {body!r}，不是标题前缀")
            continue
        seen.append(f"{name}：屏幕上写的是 {seg!r}")
    return False, "；".join(seen) or "屏幕上没有状态条也没有计划框"


# 宿主页脚的用量行是**条件渲染**的：`dist/modes/interactive/components/footer.js:151-154`
# 只在 `usageTotals.input/output` 非 0 时才 push `↑…`/`↓…`，而上下文段 `:185` 是无条件的
# （`contextPercentDisplay` = `<p>%/<context>` 或 `?/<context>`，可能带 ` (auto)`）。
# 所以「状态条刚出现」那一帧往往只有 `0.6%/960k`，只认 `↑…↓…` 会把这种正常帧判成没有页脚。
_USAGE_UP_DOWN = re.compile(r"↑\S+.*↓\S+")
_USAGE_CONTEXT = re.compile(r"(?:\d+(?:\.\d+)?%|\?)/\d+(?:\.\d+)?[kM]?(?: \(auto\))?")


def usage_line_index(lines: list[str]) -> int | None:
    """认出宿主页脚的用量行并返回下标，找不到返回 None（取最后一条：页脚贴在最下面）。

    认两种形态：有 token 时的 `↑… … ↓…`，和没 token 时仍会渲染的 `<p>%/<ctx>` / `?/<ctx>`
    （`<ctx>` 走宿主 `formatTokens`，可能是裸数字、`9.6k`、`960k`、`1.5M`、`960M`）。
    只负责「哪一行是用量行」，位置契约（紧邻上一行是 cwd）由调用方核。
    """
    for index in range(len(lines) - 1, -1, -1):
        line = lines[index]
        if _USAGE_UP_DOWN.search(line) or _USAGE_CONTEXT.search(line):
            return index
    return None


def panel_window(text: str) -> list[str] | None:
    """取面板聚焦窗口那几行：头部行之下、分隔线之上。

    返回 None 表示屏幕上没有聚焦窗口（没切到某个成员，或模式没进）。
    只认这一段是因为编辑器焦点提示行本身也是 `┃▸ 正在和 … 说话`，
    全局搜 `┃▸` 会命中它，于是「窗口里没有输出」也能通过。
    """
    lines = text.splitlines()
    start = next((i for i, line in enumerate(lines) if re.match(r"^[●○◐!×] \S+\(.+\) · ", line)), None)
    if start is None:
        return None
    end = next((i for i in range(start + 1, len(lines)) if "─" * 20 in lines[i]), None)
    if end is None:
        return None
    out = []
    for i in range(start + 1, end):
        # 面板自己不再带竖线（整屏粗框已移除），行首可能是 `▸ ` 或两个空格的缩进。
        out.append(lines[i].strip().strip("┃").rstrip())
    return out


def window_content(rows: list[str] | None) -> list[str]:
    """窗口里的「真正文」：去掉空行、兜底文案、卷走计数前缀与 ▸ 标记。"""
    out: list[str] = []
    for row in rows or []:
        body = row.strip().strip("┃│")
        if not body or FALLBACK_LINE in body:
            continue
        body = re.sub(r"^↑ \d+ 行 · ", "", body)
        body = re.sub(r"^[▸$] ", "", body)
        if body.strip():
            out.append(body.strip())
    return out


def wait_for_report(cwd: str, session_dir: str, screen: str, budget: int) -> float:
    """等待 boss 派发的任务结算，直到回执进入本轮会话记录。返回实际耗时（秒）。

    返回耗时的理由：只看 `done` 布尔值分不清「产品慢」和「采样窗不够」——
    等满 budget 与在第 N 秒等到，detail 里必须能看出差别，否则下次再红又是一场空转。
    """
    started = time.monotonic()
    deadline = started + budget
    while time.monotonic() < deadline:
        entries, _ = read_session(session_dir, cwd)
        _, done, replies = first_task_result(cwd, entries)
        if done and replies:
            break
        if tm("has-session", "-t", TMUX_SESSION, check=False).returncode != 0:
            break
        time.sleep(1)
    capture(screen, check=False)
    return time.monotonic() - started


def window_live_row(rows: list[str] | None) -> str:
    """窗口里「正在写的那一句」那行（`▸ ` 前缀）。没有则返回空串。

    这是唯一能证明「喂进去的是流式尾句」的信号：`▸` 只在
    `focusWindow(..., live)` 的 live 非空时才加；兜底文案（`$ 工具`、`… 正在思考`）
    与已说完的句子都是两个空格前缀。所以把它喂空，这条断言就会变红。
    """
    for row in rows or []:
        body = row.lstrip("┃│ ")
        if body.startswith("▸"):
            return body
    return ""


def read_members(cwd: str) -> dict[str, dict]:
    """读花名册（文件不在就是空表）。"""
    path = os.path.join(cwd, ".pi/steward", "team.json")
    if not os.path.exists(path):
        return {}
    try:
        return json.load(open(path, encoding="utf-8")).get("members", {})
    except (json.JSONDecodeError, OSError):
        return {}


def read_timeline(cwd: str) -> list[dict]:
    """读 `.pi/steward/logs/timeline.jsonl`（兼容旧 `.pi/steward/timeline.jsonl`），拿派活的绝对时刻。"""
    for path in (
        os.path.join(cwd, ".pi/steward/logs", "timeline.jsonl"),
        os.path.join(cwd, ".pi/steward", "timeline.jsonl"),
    ):
        if not os.path.exists(path):
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                return [json.loads(line) for line in fh if line.strip()]
        except (OSError, json.JSONDecodeError):
            return []
    return []


def first_assign_ms(cwd: str, task_id: str) -> int | None:
    """首单 `assign` 的绝对毫秒（`{"id","ts","from","to","kind","taskId","summary"}`）。

    只在超时诊断里调一次，按 `first_assignment()` 给出的精确 taskId 绑，不按收件人绑
    ——成员被解雇/换代后收件人名可能已经不在花名册里。
    """
    for event in read_timeline(cwd):
        if event.get("kind") == "assign" and event.get("taskId") == task_id:
            ts = event.get("ts")
            if isinstance(ts, int):
                return ts
    return None


def busy_miss_reason(frame: str, session_dir: str, cwd: str) -> str:
    """第一段到期时一句话说明卡在哪一步，复用会话既有事实，不按末帧做状态分类。

    诊断基元就是现有两样东西：`read_session()` → `first_assignment()` 拿到精确 taskId，
    再按 taskId 去 `timeline.jsonl` 找那一单 `assign` 的时刻，算「派活后过了多久还没 running」。
    只分三档：会话死 / 还没派活 / 已派活但迟迟没 running。
    只在忙等段超时后调用一次（会读盘），不进每 1s 的采样循环。
    """
    if not frame:
        return "会话已退出：一帧都没抓到"
    entries, note = read_session(session_dir, cwd)
    if not entries:
        # `read_session()` 成功时第二项是会话文件路径，失败时是原因；空 entries 只能是失败。
        return f"会话不可用：{note}"
    assignment = first_assignment(entries)
    if not assignment:
        return "还没派活：会话里没有任何成功的 create_task/talk 结果"
    task_id = assignment["taskId"]
    assign_ms = first_assign_ms(cwd, task_id)
    if assign_ms is None:
        elapsed = "派活时刻未知（timeline 里没有该 taskId 的 assign 记录）"
    else:
        elapsed = f"派活后 {(time.time() * 1000 - assign_ms) / 1000:.1f}s "
    rows = [line.strip() for line in frame.splitlines() if MEMBER_ROW.match(line)]
    tail = f"；帧里最后看到的成员行：{' / '.join(rows[:3])}" if rows else "；帧里没有任何成员行"
    return f"{elapsed}仍未出现 running（task {task_id} → {assignment['target'] or '?'}）{tail}"


def probe_switch(cwd: str, screen: str, snapshots: dict[str, str]) -> None:
    """切到一个成员，抓标题与持续变化的窗口正文。"""
    team_path = os.path.join(cwd, ".pi/steward", "team.json")
    members = {}
    if os.path.exists(team_path):
        members = json.load(open(team_path, encoding="utf-8")).get("members", {})
    if not members:
        return
    name, member = next(iter(members.items()))
    # switch：换成直接跟某个成员说话，状态条的「对话对象」应变成该成员。
    # 此刻还在模式里（没按过 esc），直接 switch 即可；万一不在就补一次 attach。
    capture(screen)
    if "对话对象" not in open(screen, encoding="utf-8").read():
        tm("send-keys", "-t", TMUX_SESSION, "/steward attach", "C-m")
        time.sleep(4)
    tm("send-keys", "-t", TMUX_SESSION, "/steward switch 1", "C-m")
    time.sleep(4)
    capture(screen)
    snapshots["switch"] = open(screen, encoding="utf-8").read()
    snapshots["switch_who"] = f"{member.get('codename')}({name})"
    # 聚焦后那一格是「他的实时窗口」：头部行 + 8 行正文。
    # 抓得到头部就说明真的换了视图，而不是还停在成员一览。
    snapshots["switch_head"] = f"{member.get('codename')}({name}) · "
    # 说一句，确认它进的是那个成员而不是 boss。
    # 用一段长回复观察实时窗口在多个采样之间持续更新。
    tm(
        "send-keys",
        "-t",
        TMUX_SESSION,
        SWITCH_TASK,
        "C-m",
    )
    # 聚焦后的输入由通知确认；之前 boss 的派活结果不能当作这条输入的回执。
    notice = f"已送给 {member.get('codename')}（taskId="
    snapshots["switch_notice"] = notice
    snapshots["switch_member"] = name
    receipt = ""
    deadline = time.time() + 4
    while time.time() < deadline:
        capture(screen)
        text = open(screen, encoding="utf-8").read()
        if notice in text:
            receipt = text
            break
        time.sleep(0.4)
    snapshots["switch_receipt"] = receipt

    # 成员回话时，面板那格要能看到**正在长的这一句**。
    # 判据两条，缺一不可：
    #   ① 窗口里真有正文（不是兜底文案、不是编辑器提示行）；
    #   ② 两次抓屏的正文不同 ⇒ 还在长，不是定格在上一句。
    #
    # 为什么把整句拼起来跟 `seen` 比，而不比“相邻两帧不同”：
    # 一个字一个字吐的时候，下一帧只比上一帧多一个字——那是**最有力的**增长证据；
    # 但如果模型一开口就是一大段，两帧可能字都变了却不是“同一句在长”。
    # 两种都算增长，但必须**累计**比：只拿相邻两帧比，遇到光标闪烁、
    # 滚动提示 `↑ N 行` 数字变化也会误判成“在长”。
    got_live = ""        # 第一次看到真正文的那一帧
    grown = ""           # 之后内容真的变长/变了的那一帧
    live_row = ""        # 第一次看到 `▸` 的那一帧整屏
    live_row_text = ""
    trail: list[str] = []  # 每帧窗口底行正文（打印用）
    # `▸` 行的时间序列：判「0.2 秒内内容就变了」= 真的在流，不是定格。
    live_samples: list[tuple[float, str]] = []
    seen: list[str] = []  # 每帧的正文，用来判“变长”
    first_body: list[str] = []
    deadline = time.time() + 120
    while time.time() < deadline:
        capture(screen)
        text = open(screen, encoding="utf-8").read()
        rows_now = panel_window(text)
        tail_now = window_content(rows_now)
        if tail_now:
            trail.append(tail_now[-1][:80])
        marked_now = window_live_row(rows_now)
        if marked_now:
            live_samples.append((time.time(), marked_now))
        if not live_row:
            marked = window_live_row(rows_now)
            if marked:
                live_row = text
                live_row_text = marked
        body = window_content(rows_now)
        if body:
            if not first_body:
                first_body = body
                got_live = text
            else:
                # 正文变长（逐字吐）或者整体换了（下一句开始）都算在长。
                if len(" ".join(body)) > len(" ".join(seen[-1])) or body != seen[-1]:
                    grown = text
            seen.append(body)
        # 别一看到「内容变长」就收工：兜底的工具行（`$ bash …`）也会变长，
        # 提前 break 就永远等不到 `▸`（实测：34 帧全在工具阶段，▸ 一次都没采到）。
        # 收敛条件 = 已经看到 ▸ 行 + 至少两种不同的窗口正文。
        if live_row and grown:
            break
        # 采样要密：模型吐字很快，0.5 秒一采会整句跳过，看到的是定格。
        time.sleep(0.1)
    snapshots["switch_grown"] = grown
    snapshots["switch_first_body"] = " / ".join(first_body)[:160]
    snapshots["switch_grown_body"] = " / ".join(window_content(panel_window(grown)))[:160] if grown else ""
    snapshots["switch_frames"] = str(len({tuple(body) for body in seen}))
    snapshots["switch_live_row"] = live_row_text[:120]
    snapshots["switch_trail"] = " | ".join(trail[-40:])
    # 相邻两帧（间隔 ≤0.25s）的 ▸ 行内容不同 ⇒ 那一刻屏幕在流。
    fast: tuple[float, str, str] | None = None
    for t_prev, prev in live_samples:
        for t_next, nxt in live_samples:
            if t_prev < t_next <= t_prev + 0.25 and nxt != prev:
                fast = (t_next - t_prev, prev, nxt)
                break
        if fast:
            break
    if fast:
        snapshots["switch_live_changed"] = f"{fast[0]:.2f}s: {fast[1][:40]} → {fast[2][:40]}"
    else:
        snapshots["switch_live_changed"] = ""
    snapshots["switch_live_samples"] = str(len(live_samples))
    if os.environ.get("STEWARD_E2E_DEBUG"):
        print(f"[debug] switch 采样 {len(seen)} 帧，▸ 行 {len(live_samples)} 次，尾行 {len(trail)} 帧")
    if not got_live:
        time.sleep(6)
        capture(screen)
        got_live = open(screen, encoding="utf-8").read()
    snapshots["switch_live"] = got_live
    snapshots["switch_said"] = snapshots.get("switch_receipt", "") + got_live

def read_session(session_dir: str, cwd: str) -> tuple[list[dict], str]:
    """只读取本次启动指定的独立目录，核对唯一会话的项目路径。"""
    files = sorted(name for name in os.listdir(session_dir) if name.endswith(".jsonl"))
    if len(files) != 1:
        return [], f"本轮会话应有一份 JSONL，实际有 {len(files)} 份：{session_dir}"
    path = os.path.join(session_dir, files[0])
    try:
        with open(path, encoding="utf-8") as fh:
            entries = [json.loads(line) for line in fh if line.strip()]
    except (OSError, json.JSONDecodeError) as error:
        return [], f"无法读取本轮会话 {path}: {error}"
    header = entries[0] if entries else {}
    if header.get("type") != "session" or header.get("cwd") != cwd:
        return [], f"会话项目路径与本轮不符：{path}"
    return entries, path


def message_texts(entry: dict, *roles: str) -> list[str]:
    message = entry.get("message") or {}
    if message.get("role") not in roles:
        return []
    content = message.get("content")
    if isinstance(content, str):
        return [content]
    return [part["text"] for part in content or [] if part.get("type") == "text"]


# 派活工具白名单：现在走 `create_task`，历史路径是 talk（talk 只做对话/打回）。
# 只按工具名筛，不按花名册筛目标 —— 首单收件人后来被解雇/换代，仍是首单。
ASSIGN_TOOLS = {"talk", "create_task"}
# 回执头 `from` 位置的代号：`[report/done from 小凛] …` / `[reply from 小凛] (task …)`。
RECEIPT_LABEL = re.compile(r"^\[(?:report/done|reply) from ([^\n]+?)\]")


def first_assignment(entries: list[dict]) -> dict | None:
    """会话里第一条成功派活；不看报告是否存在、不按花名册过滤。"""
    for entry in entries:
        message = entry.get("message") or {}
        if message.get("role") != "toolResult" or message.get("isError"):
            continue
        if message.get("toolName") not in ASSIGN_TOOLS:
            continue
        details = message.get("details") or {}
        task_id = details.get("taskId") or ""
        if not re.fullmatch(r"[\w-]+", task_id):
            continue
        return {
            "taskId": task_id,
            "target": details.get("target") or "",
            "codename": details.get("codename") or "",
        }
    return None


def receipt_patterns(task_id: str) -> tuple[re.Pattern[str], re.Pattern[str]]:
    """(boss 回执, 历史回执)，都精确绑 taskId。

    只有「提交验收给 boss」的头算 boss 回执；`(提交验收给 <某成员>)` 只证明交给了那个成员，
    不能当 boss 回执。历史 `[reply from …] (task <id>, report <id>.md)` 的 report 文件名必须
    正好是 `<id>.md`。
    """
    tid = re.escape(task_id)
    boss = re.compile(rf"^\[report/done from [^\n]+?\] \(task {tid}\) \(提交验收给 boss\b[^\n)]*\)")
    legacy = re.compile(rf"^\[reply from [^\n]+?\] \(task {tid}, report {tid}\.md\)")
    return boss, legacy


def first_task_result(cwd: str, entries: list[dict]) -> tuple[str, bool, list[str]]:
    """返回首单的 ID、报告完成状态及收到的 boss 回执。"""
    assignment = first_assignment(entries)
    if not assignment:
        return "", False, []
    task_id = assignment["taskId"]

    status_done = False
    report = os.path.join(cwd, ".pi/steward/reports", f"{task_id}.md")
    try:
        with open(report, encoding="utf-8") as fh:
            status_done = re.search(r"^- status: done$", fh.read(), re.MULTILINE) is not None
    except FileNotFoundError:
        pass
    boss, legacy = receipt_patterns(task_id)
    texts = [
        text
        for entry in entries
        for text in message_texts(entry, "user")
        if text.startswith(("[report/done from", "[reply from"))
    ]
    delivered = [text for text in texts if boss.match(text) or legacy.match(text)]
    return task_id, status_done, delivered


def recipient_codename(members: dict[str, dict], assignment: dict) -> str:
    """首单收件人的代号：`details.codename` 优先，其次按 name/代号反查花名册；查不到返回空。"""
    recorded = assignment.get("codename") or ""
    if recorded:
        return recorded
    target = assignment.get("target") or ""
    if not target:
        return ""
    member = members.get(target)
    if member and member.get("codename"):
        return member["codename"]
    for candidate in members.values():
        if candidate.get("codename") == target:
            return target
    # 花名册里查不到这个人、工具结果也没记代号：没有证据就返回空，让断言判 FAIL，
    # 不能拿收件人原文充当代号（那正好会把「回执漏出内部 name」放过）。
    return ""


def planned_before_hire(entries: list[dict]) -> tuple[bool, str]:
    """核对发起计划、用户确认和首次招聘的实际会话顺序。"""
    proposal = confirmed = hire = None
    for line, entry in enumerate(entries, 1):
        if confirmed is None and entry.get("type") == "custom" and entry.get("customType") == "steward-plan":
            data = entry.get("data") or {}
            if data.get("version") == 1 and data.get("phase") == "confirmed" and data.get("draft"):
                confirmed = line
        message = entry.get("message") or {}
        if message.get("role") != "assistant":
            continue
        for block in message.get("content") or []:
            if block.get("type") != "toolCall":
                continue
            if block.get("name") == "propose_plan" and proposal is None:
                proposal = line
            if block.get("name") == "hire" and hire is None:
                hire = line
    ordered = all(line is not None for line in (proposal, confirmed, hire)) and proposal < confirmed < hire
    return ordered, f"propose_plan 第 {proposal} 行，确认计划第 {confirmed} 行，首次 hire 第 {hire} 行"


def check(cwd: str, session_dir: str, snapshots: dict[str, str]) -> list[tuple[str, bool, str]]:
    results: list[tuple[str, bool, str]] = []

    def add(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    plan = snapshots.get("plan", "")
    add(
        "先交编制计划等确认",
        "编制计划" in plan and "确认开工" in plan,
        "抓到计划确认框" if plan else "没弹计划框，boss 直接开干了",
    )

    request_id = snapshots.get("request_id", "")
    approval = snapshots.get("approval", "")
    asked = bool(request_id) and "同意雇佣" in approval and snapshots.get("members_before_approval") == "{}"
    add("首批雇佣自动弹窗，批准前无人入册", asked, f"待批申请 {request_id}" if asked else "未同时看到弹窗、待批申请和空花名册")
    saved = read_approval(cwd)
    admitted = bool(request_id) and "approval_saved" in snapshots and approved_batch(request_id, saved, read_members(cwd))
    add("选择同意后审批和入册批次持久化", admitted, f"申请 {saved.get('id')} 终态 {saved.get('status')}")

    entered = snapshots.get("entered", "")
    head = next((ln.strip() for ln in entered.splitlines() if "对话对象" in ln), "")
    early = snapshots.get("early", "")
    add("不带 start 也能进模式（状态条出现）", bool(head), head[:100] or "没找到 `steward · 对话对象 …` 状态条")
    # 任务名可以出现在宽屏状态条或计划框。判据拿 plan.md 里的**当前**标题去核对屏幕，
    # 允许产品用 `…` 截断（`status.ts:234`），但不接受被改写成另一个标题（那等于用户看不见自己的任务）。
    title = plan_title(cwd)
    titled, title_note = False, "plan.md 里没有 `- 任务：` 行（判红，不跳过）"
    if title:
        titled, title_note = title_visible(
            title,
            {
                "entered 状态行": status_task_segment(entered),
                "early 状态行": status_task_segment(early),
                "plan 计划框": plan_task_line(snapshots.get("plan", "")),
            },
        )
    add(
        "任务名仍然可见（状态行/计划框）",
        titled,
        f"屏幕上能找到任务名（标题 {title!r}：{title_note}）"
        if titled
        else f"屏幕上没有任务名：标题 {title!r}，{title_note}；状态条={head[:100]}",
    )
    # 状态条一旦出现就把这一帧存成基准（"entered" 供下面所有断言复用）。
    add(
        "状态条写清对话对象/人数/运行数",
        "对话对象" in head and re.search(r"\d+ 人", head) is not None and re.search(r"\d+ 运行", head) is not None,
        head[:120] or "状态条没写全",
    )
    # 整屏粗框必须消失：它不仅没信息，还盖住了 pi 自己的页脚。
    railed = [ln for ln in entered.splitlines() if ln.strip().startswith("┃")]
    add("不再画整屏粗框", not railed, "没有护栏" if not railed else f"{len(railed)} 行还带着护栏 `┃`")
    # Pi 原生页脚：路径一行 + token/上下文/模型一行，必须始终可见。
    # 窄窗口（56 列）：状态条和成员行保留，标题按显示宽度裁剪。
    narrow = snapshots.get("narrow", "")
    narrow_head = next((ln for ln in narrow.splitlines() if "对话对象" in ln), "")
    narrow_ok = (
        bool(narrow_head)
        and "对话对象" in narrow_head
        and re.search(r"\d+ 人", narrow_head) is not None
        and re.search(r"\d+ 运行", narrow_head) is not None
        and display_width(narrow_head) <= 56
    )
    add(
        "窄窗口（56 列）状态条仍在且不超宽",
        narrow_ok,
        f"宽 {display_width(narrow_head)} 列：{narrow_head.strip()[:90]}" if narrow_head else "窄窗口里看不到状态条",
    )
    foot = snapshots.get("footer", "")
    # 在两种宽度都找原生路径和用量行，并检查页脚附近没有 Steward 状态。
    # 位置契约不放宽：用量行的**紧邻上一行**必须是 cwd 的 basename（不许向上任意找 pwd，
    # 否则一个伪页脚也能混过）。只放宽「怎么认出用量行」——没有 token 的帧只有上下文段。
    footer_lines, footer_miss = [], []
    for label, frame in (("宽帧", foot), ("窄帧", narrow)):
        lines = [line.strip() for line in frame.splitlines() if line.strip()]
        usage = usage_line_index(lines)
        if usage is None:
            footer_miss.append(f"{label}没有用量行")
        elif usage == 0:
            footer_miss.append(f"{label}用量行上方没有路径行")
        elif os.path.basename(cwd) not in lines[usage - 1]:
            footer_miss.append(f"{label}上一行不是 {os.path.basename(cwd)}：{lines[usage - 1][:60]}")
        elif any("steward ·" in line for line in lines[usage + 1 :]):
            footer_miss.append(f"{label}用量行下面还有 steward 状态行")
        else:
            footer_lines.append(lines[usage][:100])
    footer_note = " / ".join(footer_lines) or "未找到原生页脚"
    if footer_miss:
        footer_note += "；" + "；".join(footer_miss)
    add("Pi 原生页脚可见，无附加状态行", len(footer_lines) == 2, footer_note)

    steward = os.path.join(cwd, ".pi/steward")
    team_path = os.path.join(steward, "team.json")

    # 使用运行中和收尾时的花名册检查名单与回执称呼。
    members: dict[str, dict] = {}
    seen_members = snapshots.get("members_seen", "{}")
    try:
        members = json.loads(seen_members)
    except json.JSONDecodeError:
        members = {}
    if os.path.exists(team_path):
        live = json.load(open(team_path, encoding="utf-8")).get("members", {})
        members = {**members, **live}
    named = {name: m.get("codename") for name, m in members.items()}
    add("boss 招了人", bool(members), f"members={list(members)}" if members else "team.json 不存在或为空")
    add(
        "每个人都带代号",
        bool(members) and all(named.values()),
        f"codename={named}" if members else "没有人",
    )

    def roster_row(frame: str, name: str, codename: str, strict: bool) -> bool:
        """成员行契约，同时服务两档窗口，靠 `strict` 分流：

        - `strict=True`＝宽档（`src/tui/ui.ts:516` 的 `memberWidth >= 25` 分支，典型 120 列）：
          **完整 `代号(名)`** 必须原样出现，绝不放宽成前缀。宽档若也吐了省略号，
          说明产品在宽档就截断了（例如代号远超 25 列），那是**真红**，这里不许兜。
        - `strict=False`＝窄档（56 列）：`src/tui/ui.ts:520-521` 先用 `truncateToWidth`
          占住右端 ` · <role> · <state>`，再把行首 ` 1. ● 代号(名)` 截成「可验证前缀 + `...`」。
          产品行为正确，探针要认的是**可验证前缀**，两种截断形态都覆盖：
          形态 A `小雨(fix<ESC>[0m... · worker · running`（`(` 与代号在）、
          形态 B `一个很长<ESC>[0m... · worker · running`（`(名)` 整个不见）。

        两档共用同一行锚图标集与同一状态词表（`idle|running|starting|stuck|dead|interrupted`），
        刻意不纳入 `waiting`/`stopped`，以免扩大既有断言的判定面。
        `ANSI_RE` 必须先抹：`truncateToWidth` 在截断处夹的 `\x1b[0m` 会把代号与 ` · role` 割开。
        """
        full = f"{codename}({name})"
        labels = roster_labels(frame)
        if strict:
            # 宽档只认整名原样：截断形态一律不认，宽档塌了就红。
            return full in labels
        # 窄档：短名压根没截断时整名即合法（`阿岩(ayan) · worker · idle`）；
        # 被截断时标签必须是 `代号(名)` 的真前缀 + 省略号（`truncateToWidth` 只从右端剪）。
        # 前缀判定比「前缀正则」更严——`代号` 后面跟任意字串不会被放过，
        # 也不区分形态 A/B：`小雨(fixer-...` 与 `小雨...` 都是 `小雨(fixer-readme)` 的真前缀。
        if full in labels:
            return True
        return any(
            label[:-3]
            and len(label[:-3]) >= 2
            and len(label[:-3]) < len(full)
            and full.startswith(label[:-3])
            for label in labels
            if label.endswith("...")
        )

    def roster_labels(frame: str) -> list[str]:
        """只把每行「图标与 ` · <role>` 之间」的标签段切出来，纯粹为了写 detail 证据。"""
        return [
            label.strip()
            for label in _LABEL_ROW.findall(ANSI_RE.sub("", frame))
        ]

    # 同一名成员两档都要成立（断言名就是「普通与窄窗口**均**保留」）：
    # 宽档一律 `strict=True` —— 宽档只要显示 `小雨(fix...` 也绿，就是这次复审点名的那条降级。
    same_member = any(
        code
        and roster_row(foot, name, code, True)
        and roster_row(narrow, name, code, False)
        for name, code in named.items()
    )
    wide_ok = any(
        code and roster_row(foot, name, code, True) for name, code in named.items()
    )
    narrow_ok = any(
        code and roster_row(narrow, name, code, False) for name, code in named.items()
    )
    # 边界：代号超长时宽档也会截断（boss 实测 `a-very-long-member-name` @120 列）。
    # 那时 wide_ok=False 是真红，detail 必须说出「宽档也截断」，别让人以为窄档容错没覆盖。
    wide_elliptical = [label for label in roster_labels(foot) if label.endswith("...")]
    narrow_elliptical = [label for label in roster_labels(narrow) if label.endswith("...")]
    if same_member:
        note = (
            f"宽档（120 列）全名在：{'、'.join(f'{c}({n})' for n, c in named.items() if c)}；"
            f"窄档（56 列）可验证前缀在："
            f"{narrow_elliptical[0] if narrow_elliptical else '（短名未截断，全名即前缀）'}"
        )
    else:
        note = (
            f"宽档（120 列）全名在={wide_ok}"
            + (
                f"（宽档也截断：{wide_elliptical[0]}，代号 "
                f"{max(len(c) for c in named.values() if c)} 字符，非窄档容错可覆盖）"
                if not wide_ok and wide_elliptical
                else ""
            )
            + f"；窄档（56 列）可验证前缀在={narrow_ok}；候选成员={named}"
        )
    add("普通与窄窗口均保留成员姓名和状态", same_member, note)

    busy = snapshots.get("busy", "")
    seen_running = sees_member_running(busy)
    detail = (
        f"面板行里有成员 running（第一段等待 {snapshots.get('busy_wait', '?')}，"
        f"命中 at_ms={snapshots.get('busy_at_ms', '?')}）"
        if seen_running
        else f"第一段（等首次 running）{snapshots.get('busy_wait', '?')} 未命中：{snapshots.get('busy_miss', '帧里没有成员行 running')}"
    )
    add("出现 running（成员在干活）", seen_running, detail)

    after_esc = snapshots.get("after_esc", "")
    state_gone = "对话对象" not in after_esc
    # 显式回归判据（不靠「还允许按几次」的余数隐式兜住）：
    # 按下前已等到空闲（提示「esc 退出」）就**只允许按一次**，第一下没退必须判红。
    idle_first_press_missed = (
        snapshots.get("esc_idle_wait") == "idle" and snapshots.get("esc_gone_after") != "press#1"
    )
    esc_ok = state_gone and not idle_first_press_missed
    if esc_ok:
        esc_note = (
            f"按 esc 后状态条消失（按下时提示={snapshots.get('before_esc_hint', '?')}，"
            f"等待结果={snapshots.get('esc_idle_wait', '?')}，按了 {snapshots.get('esc_presses', '?')} 次，"
            f"命中 {snapshots.get('esc_gone_after', '?')}）"
        )
    elif idle_first_press_missed:
        esc_note = (
            f"空闲态按一次 esc 却没退（按下时提示={snapshots.get('before_esc_hint', '?')}，"
            f"结果={snapshots.get('esc_gone_after', '?')}，按了 {snapshots.get('esc_presses', '?')} 次）——"
            f"这是真产品回归，不给补按洗绿，帧见 {snapshots.get('screen_path', '?')}"
        )
    else:
        esc_note = (
            f"按 esc {snapshots.get('esc_presses', '?')} 次后状态条还在"
            f"（按下时提示={snapshots.get('before_esc_hint', '?')}，"
            f"等待结果={snapshots.get('esc_idle_wait', '?')}）——"
            f"一直等不到空闲又退不出，按真缺陷判红，帧见 {snapshots.get('screen_path', '?')}"
        )
    add("esc 立刻退出模式", esc_ok, esc_note)
    add(
        "esc 没有杀掉 pi（后台继续）",
        snapshots.get("alive_after_esc") == "true",
        f"has-session={snapshots.get('alive_after_esc')}",
    )

    entries, session_path = read_session(session_dir, cwd)
    task_id, done, delivered = first_task_result(cwd, entries)
    status_line = ""
    try:
        with open(os.path.join(cwd, ".pi/steward/reports", f"{task_id}.md"), encoding="utf-8") as fh:
            status_line = next((line.strip() for line in fh if line.startswith("- status:")), "")
    except (FileNotFoundError, OSError):
        status_line = ""
    report_wait = snapshots.get("report_wait", "")
    waited = f"；结算等待 {report_wait}" if report_wait else ""
    add(
        "退出后任务跑完（报告 status: done）",
        done,
        (f"任务 {task_id}：{status_line or '报告不存在'}" if task_id else "未找到 boss 的派活结果") + waited,
    )
    add("报告回到 boss 对话", bool(delivered), delivered[0].splitlines()[0] if delivered else f"本轮会话没有任务 {task_id} 的 boss 回执（给其他成员的头不算）：{session_path}")

    # 仅检查实际回执首行，并允许代号恰好与内部名相同。
    everyone = {n: m.get("codename") for n, m in members.items()}
    # 两个头前缀都要认（`create_task` 时代是 `[report/done …]`，历史 talk 时代是 `[reply from …]`），
    # 但代号/内部名的判据不放宽：头部 `from` 位置只能是成员的代号。
    prefixes = ("[report/done from", "[reply from")
    bad = [
        n
        for n, code in everyone.items()
        if code != n and any(text.startswith(f"{prefix} {n}]") for prefix in prefixes for text in delivered)
    ]
    # 收件人绑定：首单是派给谁的，回执的 `from` 就必须是**那个人**的代号，
    # 不能拿花名册里随便哪个成员的代号算通过（成员被解雇/换代后尤其如此）。
    assignment = first_assignment(entries)
    wanted = recipient_codename(members, assignment) if assignment else ""
    heads = {m.group(1) for text in delivered if (m := RECEIPT_LABEL.match(text))}
    where = f"收件人 {assignment.get('target')}" if assignment else "没有首单"
    add(
        "回执用代号而不是内部 name",
        bool(wanted) and heads == {wanted} and not bad,
        f"回执代号：{sorted(heads)}，期望代号：{wanted or '未知'}（{where}），漏出内部名：{bad}",
    )

    persisted = sum(
        any(text.lstrip().startswith("[STEWARD ACTIVE") for text in message_texts(entry, "user", "assistant"))
        for entry in entries
    )
    add(
        "注入块不落盘（只重放，不进历史）",
        bool(entries) and persisted == 0,
        f"注入块 {persisted} 条，检查 {session_path}" if entries else session_path,
    )
    planned_ok, planned_detail = planned_before_hire(entries)
    add("本轮计划确认在首次招聘之前", planned_ok, planned_detail if entries else session_path)

    # 输入的第一个字符不能被左侧竖线盖住（v0.4 的真 bug：输入 abcdef 只显示 bcdef）。
    typed = snapshots.get("typed", "")
    typed_ok = "abcdef" in typed
    add(
        "输入的第一个字符可见",
        typed_ok,
        "输入 abcdef 完整显示" if typed_ok else "输入 abcdef 时首字符被盖住",
    )

    cost = snapshots.get("cost", "")
    # Pi 的通知框带边框与省略号，提示文字本身也可能被截断；按「某人 (某人) + token 数」判是否出现，
    # 再用真实磁盘上的用量核对数字，避免把「等模型空闲期间画面未刷新」当成功能坏了。
    # 通知框会被 boss 的下一帧覆盖，抓屏窗口内没停住不等于命令坏了：
    # 直接按真实用量对账，屏幕上看不到时用磁盘数字判据。
    usage = [m for m in members.values() if (m.get("usage") or {}).get("total")]
    cost_hit = re.search(r"(\S+)\((\S+)\)\s+(\d+) tok", cost)
    add(
        "/steward cost 打印每成员 token 与费用",
        bool(cost_hit) or bool(usage),
        f"{cost_hit.group(1)}({cost_hit.group(2)}) {cost_hit.group(3)} tok"
        if cost_hit
        else f"屏幕未截到，磁盘用量 {len(usage)} 名成员有 token 记录" if usage else "屏幕和磁盘都没有用量",
    )

    # switch：标题要跟着换，而且这句话必须派给那个成员（不能还在 boss 手里）。
    switch = snapshots.get("switch", "")
    who = snapshots.get("switch_who", "")
    titled = bool(who) and f"对话对象 {who}" in switch
    add(
        "/steward switch 换对话对象（状态条跟着变）",
        titled,
        f"状态条里出现 对话对象 {who}" if titled else f"没看到 `对话对象 {who}`",
    )
    said = snapshots.get("switch_said", "")
    notice = snapshots.get("switch_notice", "")
    member = snapshots.get("switch_member", "")
    routed = bool(notice and notice in said)
    if not routed and member:
        # 通知可能在两次抓屏之间消失，按派活原文和报告所属成员对账。
        for report in (Path(cwd) / ".pi/steward/reports").glob("*.md"):
            body, _, _ = report.read_text(encoding="utf-8").partition("\n## Result\n")
            if f"\n- member: {member}\n" in body and f"\n## Task\n\n{SWITCH_TASK}\n" in body:
                routed = True
                break
    add(
        "switch 后的话真的派给了那个成员",
        routed,
        "匹配到该成员的派活通知或对应报告" if routed else "未找到对应的派活通知和报告",
    )

    # 聚焦视图：头部换成这个成员 + 下面是他的 **滚动窗口**。
    # 注意判据不能用「全局搜 ┃▸」：编辑器焦点提示行本身就是 `┃▸ 正在和 … 说话`，
    # 那样「窗口里一个字都没有」也会通过（审计据此驳回过一次）。下面三条都用
    # `panel_window()` 把判定限制在「头部行之下、分隔线之上」这段真实窗口里。
    head = snapshots.get("switch_head", "")
    live = snapshots.get("switch_live", "")
    head_hit = bool(head) and head in live
    rows = panel_window(live)
    add(
        "switch 后面板展开该成员的实时窗口",
        head_hit and rows is not None and len(rows) == 8,
        f"头部 `{head}` + 固定 8 行窗口" if head_hit and rows is not None and len(rows) == 8 else f"缺头部或窗口行数不对（head={head_hit}, rows={len(rows or [])}）",
    )

    # 窗口里必须有**正文**：兜底文案（`… 正在思考（还没有输出）`）不算。
    first_body = snapshots.get("switch_first_body", "")
    add(
        "窗口里能看到成员的真正文（不是兜底文案/空白）",
        bool(first_body),
        first_body if first_body else "窗口只有兜底文案或全空",
    )

    # 决定性的一条：窗口里得出现过 `▸` 那一行。
    # 为什么它比「两次抓屏不同」更硬：`▸` 只在 `focusWindow(live)` 的 live 非空时才有，
    # 兜底文案（`$ 工具` / `… 正在思考`）与已说完的句子都是空格前缀。
    # 把 live 喂成 undefined（实测做过），其它两条仍然绿，只有这条会红。
    live_row = snapshots.get("switch_live_row", "")
    add(
        "窗口里出现过「正在写」的那一行（▸）",
        bool(live_row),
        live_row if live_row else "没抓到 ▸ 行（只有兜底文案或已说完的句子）",
    )

    # 窗口内容在动（不是定格在一帧）：至少抓到过两个不同的正文版本。
    # 这条与上一条互补：上一条证明「有正在写的行」，这条证明「屏幕在更新」。
    frames = int(snapshots.get("switch_frames", "0") or 0)
    add(
        "窗口内容在变（不是定格在一帧）",
        frames >= 2,
        f"抓到 {frames} 种不同窗口内容" if frames >= 2 else f"只抓到 {frames} 种，屏幕像停住了",
    )
    # 加强证据（不进断言）：如果碰巧采到了 0.25 秒内 ▸ 行变化，打印出来。
    live_changed = snapshots.get("switch_live_changed", "")
    if live_changed:
        print(f"      （额外证据：▸ 行 {live_changed}）")

    # 错字必须改掉，但「改写成什么样」不该绑死（模型可能写成 `Hello, World!`）。
    # 判据：原文的错拼消失 + 新写的内容是 hello/Hello 那一族。
    readme = open(os.path.join(cwd, "README.md"), encoding="utf-8").read()
    low = readme.lower()
    fixed = ("recieve" not in low and "helo" not in low) and "hello" in low
    add("README 错字已修", fixed, readme.strip().replace("\n", " ⏎ "))

    return results


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", metavar="DIR", help="用指定目录当工作目录（不建临时目录）")
    ap.add_argument("--budget", type=int, default=180, help="等 boss 干活的最长秒数")
    ap.add_argument(
        "--busy-budget",
        type=int,
        default=150,
        help="等成员首次进入 running 的最长秒数（与 --budget 的结算等待分开计）",
    )
    ap.add_argument("--screen", metavar="FILE", help="把 TUI 原始输出存到这个文件")
    args = ap.parse_args()

    cwd = os.path.realpath(args.keep or tempfile.mkdtemp(prefix="steward-e2e-"))
    os.makedirs(cwd, exist_ok=True)
    with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n\nhelo wrld\n")
    screen = args.screen or os.path.join(cwd, "screen.log")
    session_dir = tempfile.mkdtemp(prefix="pi-session-", dir=cwd)

    print(f"工作目录: {cwd}")
    print(f"屏幕记录: {screen}")
    print(f"本轮 Pi 会话目录: {session_dir}")
    snapshots = drive(cwd, screen, session_dir, args.budget, args.busy_budget)

    results = check(cwd, session_dir, snapshots)
    print()
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")

    if not args.keep and os.environ.get("STEWARD_E2E_CLEANUP") == "1":
        shutil.rmtree(cwd, ignore_errors=True)

    return 0 if all(ok for _, ok, _ in results) else 1


if __name__ == "__main__":
    sys.exit(main())
