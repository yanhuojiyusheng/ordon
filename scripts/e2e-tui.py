#!/usr/bin/env python3
"""端到端验收：在真 TUI 里跑 `/steward 修复 README 里的错字`，检查闭环。

用法：
    python3 scripts/e2e-tui.py            # 临时目录里跑，跑完保留现场并打印路径
    python3 scripts/e2e-tui.py --keep DIR # 在 DIR 下的全新子目录里跑，不碰 DIR 自身文件
    python3 scripts/e2e-tui.py --selfcheck # 只跑离线确定性探针（不启 tmux/pi，不调用模型）

为什么用 tmux 而不是裸 pty：
  裸 pty 只能拿到「终端写入了什么」，退出模式后重绘的画面会混在历史输出里，
  分不清某个边框是「现在还在」还是「刚刚被擦掉」。tmux capture-pane 拿的是
  整个屏幕的当前快照，能真正断言「esc 之后壳没了」。

检查项（任一不满足则退出码非 0）：
  1. 不带 start 也能进模式：编辑器上方出现 `steward · 对话对象 …` 状态条
  2. Pi 原生页脚（路径 + token/上下文/模型）始终可见
  3. 真实审批弹窗出现后才批准，审批终态与 `.pi/steward/team.json` 批次一致
  4. 成员真的跑过工具（状态条出现过 `N 运行`，N ≥ 1）
  5. boss 空闲时按 esc：模式退出（壳消失）且进程不退出；boss 忙时按 esc 只中断本轮
     （src/tui/ui.ts:70-74 的 decideEscape 在 busy 时返回 let-host-handle），
     故探针先记下按下那一刻状态条右侧是「esc 中断」还是「esc 退出」，再按
  6. 退出后任务继续跑完：报告 status: done
  7. 报告以 `[report/done from <codename>]`（历史为 `[reply from …]`）回到 boss 对话（不是内部 name）
  8. README 演示文件的错字被改掉，且运行目录之外的 README 一个字节没动
     （不需要模型凭证的判据可单独跑：`python3 scripts/e2e-tui.py --selfcheck`）
"""

import argparse
import hashlib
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

# `--keep` 与临时目录共用同一份演示现场：一个带错字的小 README。
DEMO_README = "# demo\n\nhelo wrld\n"


def seed_workdir(cwd: str) -> tuple[bool, str]:
    """在全新的运行目录里铺演示 README；已存在则不动。返回 (是否铺过, sha256)。"""
    path = os.path.join(cwd, "README.md")
    if os.path.exists(path):
        return False, file_sha(path)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(DEMO_README)
    return True, file_sha(path)


def file_sha(path: str | None) -> str | None:
    """文件 sha256；不存在返回 None（用来断言目录外的文件一个字节没动）。"""
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except (OSError, TypeError):
        return None


def isolate_workdir(base: str) -> str:
    """在 base 下开一个全新子目录跑：模型会改文件，绝不能落在用户目录上。"""
    cwd = os.path.join(base, f"steward-e2e-{uuid.uuid4().hex[:8]}")
    os.makedirs(cwd)
    return cwd


# SGR 序列（`\x1b[…m`）：`capture()` 用 `tmux capture-pane -p`（无 `-e`）本就不带，
# 这里只用来抹掉夹具残留的内嵌 reset，避免它把代号与状态词割开。
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

# 面板不再常驻成员名单：输入框上方最下面恒为一行状态条
# `── steward · 对话对象 … · N 人 · M 运行 · 任务 ──── esc 中断 ─`（boss 有计划或聚焦成员时左端是 `├─`），
# 上面按需挂 boss 计划框或聚焦成员的实时日志（左侧 `╭─` / `│` 竖线）。
STATUS_BAR_LINE = re.compile(r"^\s*(?:──|├─) steward · 对话对象 [^\n]*$", re.MULTILINE)
STATUS_BAR_RUNNING = re.compile(r"· [1-9]\d* 运行\b")
# 旧版常驻名单的成员行（`1. ● 阿岩 · worker · running`）：新面板里**不该**再出现。
ROW_ICONS = "[●◐!◌×○■?]"
OLD_ROSTER_ROW = re.compile(
    rf"^\s*\d+\.\s*{ROW_ICONS}\s+\S+.*? · (?:manager|worker|reviewer|planner) · \w+", re.MULTILINE
)
# 聚焦块头部：`╭─ ● 阿岩 · worker/docs · running`。
FOCUS_HEAD = re.compile(rf"^\s*╭─ {ROW_ICONS} \S+ · ")


def status_bar_lines(text: str) -> list[str]:
    """屏幕上所有状态条行（去掉 SGR 残留）。"""
    return STATUS_BAR_LINE.findall(ANSI_RE.sub("", text))


def sees_member_running(text: str) -> bool:
    """状态条里出现 `· N 运行`（N ≥ 1）才算成员在干活。

    只认以 `── steward · 对话对象` / `├─ steward · 对话对象` 起头的整行：
    对话正文里提到「1 运行」不会被当成命中。本函数不读盘，纯字符串谓词。
    """
    return any(STATUS_BAR_RUNNING.search(line) for line in status_bar_lines(text))


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def capture(screen: str, check: bool = True) -> bool:
    """把当前屏幕整屏快照写进 screen（不追加，覆盖式取最后一次）。

    `check=False` 给「等成员吐字」这种长采样用：pi 可能已经自己退出
    （进程崩溃或会话结束），那一刻 capture-pane 会返回非 0，
    以前这会把整个 e2e 抛成 Traceback，真正该报的 FAIL 反而看不到。
    """
    out = tm("capture-pane", "-p", "-t", TMUX_SESSION, check=check)
    if out.returncode != 0:
        return False
    with open(screen, "w", encoding="utf-8") as fh:
        fh.write(out.stdout)
    return True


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


def send_enter() -> None:
    """审批框出现后发送 Enter：选择器默认停在「同意雇佣」。缺了这一步审批永远停在 pending。"""
    time.sleep(APPROVAL_ENTER_DELAY)  # 弹框异步挂载，抓屏那一瞬可能只渲染了一半
    tm("send-keys", "-t", TMUX_SESSION, "Enter")


def await_hire_approval(cwd: str, screen: str) -> dict[str, str]:
    """等首批雇佣审批框 → 钉住根任务标题 → 发 Enter 选「同意雇佣」→ 等审批入册。

    返回的快照带上 `approval`（命中帧）与 `approval_saved`（终态）；
    没等到框或发了 Enter 仍未入册时带 `hire_wait_timeout` / `approval_timeout`，由 check 判红。
    """
    out: dict[str, str] = {}
    saw_plan_dialog = False
    deadline = time.time() + HIRE_DIALOG_TIMEOUT
    while time.time() < deadline:
        time.sleep(0.5)
        if not capture(screen, check=False):
            out["hire_wait_timeout"] = "等待审批时 tmux 窗格已不可读"
            return out
        text = open(screen, encoding="utf-8").read()
        if REMOVED_PLAN_DIALOG in text:
            saw_plan_dialog = True
        pending = read_approval(cwd)
        request_id = pending.get("id")
        if pending.get("status") == "pending" and request_id and f"雇佣审批 · {request_id}" in text and "同意雇佣" in text:
            out["approval"] = text
            out["request_id"] = request_id
            out["members_before_approval"] = json.dumps(read_members(cwd), ensure_ascii=False)
            break
    else:
        out["saw_plan_dialog"] = "true" if saw_plan_dialog else "false"
        out["hire_wait_timeout"] = f"{HIRE_DIALOG_TIMEOUT}s 内没等到雇佣审批框"
        return out
    out["saw_plan_dialog"] = "true" if saw_plan_dialog else "false"
    print("已直接进入首批雇佣审批（无计划确认框）", flush=True)
    # 根任务标题在审批帧就钉住：结单后根任务归档，事后再读只能拿到归档后的样子。
    out["root_titles"] = json.dumps(boss_root_titles(cwd), ensure_ascii=False)
    send_enter()
    deadline = time.time() + APPROVAL_ADMIT_TIMEOUT
    while time.time() < deadline:
        approval = read_approval(cwd)
        if approved_batch(request_id, approval, read_members(cwd)):
            out["approval_saved"] = json.dumps(approval, ensure_ascii=False)
            print(f"申请 {request_id} 已批准并入册", flush=True)
            return out
        time.sleep(0.25)
    out["approval_timeout"] = f"Enter 后 {APPROVAL_ADMIT_TIMEOUT}s 内审批未转 approved"
    return out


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

        # 新流程（932386f）：立项由 boss 自己 `create_task({ target: "boss" })` 完成，
        # 没有前置的计划确认框；首批 hire 审批仍是必须人工点头的那一道。
        approval_snap = await_hire_approval(cwd, screen)
        snapshots.update(approval_snap)
        if "approval" not in approval_snap:
            return snapshots
        request_id = approval_snap["request_id"]
        titles = json.loads(approval_snap.get("root_titles", "[]"))

        deadline = time.time() + 20
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["entered"] = open(screen, encoding="utf-8").read()
            if "对话对象" in snapshots["entered"]:
                break

        snapshots["early"] = snapshots["entered"]
        # 状态条这一帧再记一次标题：两处取并集，归档前后都不会漏。
        titles.extend(boss_root_titles(cwd))
        snapshots["root_titles"] = json.dumps(list(dict.fromkeys(titles)), ensure_ascii=False)
        # Pi 原生页脚那一帧：状态条出现时同时抓一次，后面断言它没被盖住。
        snapshots["footer"] = snapshots["entered"]
        # 真正缩窄窗格，验证 56 列时页脚、状态条的对话对象和计数仍可见。
        tm("resize-window", "-t", TMUX_SESSION, "-x", "56", "-y", "40")
        time.sleep(3)
        capture(screen)
        snapshots["narrow"] = open(screen, encoding="utf-8").read()
        tm("resize-window", "-t", TMUX_SESSION, "-x", "120", "-y", "45")
        time.sleep(2)
        capture(screen)
        # 等成员实际开始接单：状态条行里出现 `· N 运行`（N ≥ 1）才算数。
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
        cost_names = [re.escape(m["codename"]) for m in read_members(cwd).values() if isinstance(m, dict) and m.get("codename")] + [r"boss\(前台\)"]
        cost_pattern = re.compile(rf"({'|'.join(cost_names)})\s+(\d+)\s+tok")
        deadline = time.time() + 20
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["cost"] = open(screen, encoding="utf-8").read()
            if cost_pattern.search(snapshots["cost"]):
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
# 等首批雇佣审批框出现的上限（含 boss 立项调研与 hire 落盘的时间）。
HIRE_DIALOG_TIMEOUT = 120
# 审批框出现后到发 Enter 的间隔：弹框是异步挂上去的，抓屏那一瞬可能只渲染了一半。
APPROVAL_ENTER_DELAY = 1.5
# 发了 Enter 之后等审批转 approved、成员入册的上限。
APPROVAL_ADMIT_TIMEOUT = 30
# 932386f 已移除的前置计划确认框。只用来断言它**没有**出现，不能拿来等。
REMOVED_PLAN_DIALOG = "编制计划 · 待确认"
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


# 状态条里的任务名不是用户原文，而是 boss 根任务的 goal
# （`src/workflow/runtime.ts:2221 runtime.currentTask` → `assignedTasksOf("boss")` 里 active 那条的
# `text`，再经 `src/workflow/brief.ts:113 extractTaskGoal` 剥掉 files/context/boundaries/verify 尾巴），
# boss 会改写措辞（`修复 README 里的错字` 写成 `修复 README.md 里的错字`），
# 所以判据不能拿固定的 `TASK` 去子串匹配，只能拿账本里的根任务 goal 核对屏幕上剩下什么；
# 结单后根任务会归档，因此要在审批帧就把标题快照下来。
#
# 旧脚本读的是 `.pi/steward/plan.md` 的 `- 任务：` 行 —— 那个文件在 932386f 之后全仓没人写了，
# 返回值恒为空串，于是「任务名仍然可见」永远判红。
BRIEF_META_TAIL = re.compile(r"\n(?:- (?:files|context|boundaries|verify):|\[派活契约\]|<steward-map>)[\s\S]*$")


def extract_task_goal(task_text: str) -> str:
    """与 `src/workflow/brief.ts:113 extractTaskGoal` 同口径：剥掉尾随契约字段后的纯 goal。"""
    stripped = BRIEF_META_TAIL.sub("", task_text).strip()
    return stripped or task_text.strip()


def read_tasks(cwd: str) -> list[dict]:
    """读 `.pi/steward/tasks.json`（v1/v2 都含 `taskId`/`target`/`text`）；不在就是空表。"""
    try:
        with open(os.path.join(cwd, ".pi/steward/tasks.json"), encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return []
    tasks = raw.get("tasks") if isinstance(raw, dict) else None
    return [
        task for task in tasks or [] if isinstance(task, dict) and isinstance(task.get("taskId"), str) and isinstance(task.get("text"), str)
    ]


def boss_root_task(cwd: str) -> dict | None:
    """boss 的根任务：与 `runtime.currentTask` 同序（active 优先，否则第一条）。"""
    roots = [task for task in read_tasks(cwd) if task.get("target") == "boss"]
    return next((task for task in roots if task.get("state") == "active"), roots[0] if roots else None)


def boss_root_titles(cwd: str) -> list[str]:
    """boss 根任务的 goal 列表（active 优先）；结单后 archived，所以要在审批帧就取。"""
    roots = [task for task in read_tasks(cwd) if task.get("target") == "boss"]
    roots.sort(key=lambda task: task.get("state") != "active")
    return [extract_task_goal(task["text"]) for task in roots]


def boss_task_title(cwd: str) -> str:
    """屏幕上应当出现的任务名：boss 根任务的 goal（没根任务就是空串，调用方判红）。"""
    root = boss_root_task(cwd)
    return extract_task_goal(root["text"]) if root else ""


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


def status_fill(frame: str) -> int | None:
    """状态行 `N 运行` 与右侧提示之间那段填充横线的长度；拼了任务段时返回 None。

    `src/tui/ui.ts:471-514` 的 statusBar 是 `left + " " + "─"*fill + " " + right + " ─"`，
    任务段 ` · ` + 标题（3 + 标题宽）从这段 fill 里扣；产品放不下时**整段让位**而不是截断，
    所以这段 fill 就是判「真放不下」的实测量。
    """
    for line in frame.splitlines():
        if "对话对象" not in line:
            continue
        match = re.search(r"\d+\s*运行 (─+)", line)
        if match:
            return len(match.group(1))
    return None


def title_on_status(title: str, frames: dict[str, str]) -> tuple[bool, str]:
    """标题是否真的在状态条上：完整/产品截断算命中；整段让位只在「确实放不下」时算通过。

    product 拼任务名时会从填充横线里扣 ` · `（3 列）+ 标题，所以「剩余横线 ≥ 需宽 + 1 却没拼任务名」
    就是真回归；否则是宽屏放不下的正常降级（不算红，也不放弃这条断言）。
    """
    segments = {f"{name} 状态行": status_task_segment(frame) for name, frame in frames.items()}
    ok, note = title_visible(title, segments)
    if ok:
        return True, note
    if any(seg for seg in segments.values()):
        return False, note
    fills = [f for f in (status_fill(frame) for frame in frames.values()) if f is not None]
    if not fills:
        return False, f"{note}（既没任务段、也没可量的填充横线）"
    need = 3 + display_width(title)  # ` · ` + 标题
    if min(fills) >= need + 1:
        return False, f"状态条还剩 {min(fills)} 列填充，标题只需 {need} 列却没拼任务名（{note}）"
    return True, f"标题需 {need} 列 > 状态条剩 {min(fills)} 列填充，产品整段让位"


def title_visible(title: str, segments: dict[str, str | None]) -> tuple[bool, str]:
    """标题是否真的在屏幕上：任一状态条来源命中即可（entered / early 两帧）。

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
            seen.append(f"{name}：空（状态行没拼任务名，窄屏就是这样）")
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
    return False, "；".join(seen) or "屏幕上没有状态条"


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
    start = next((i for i, line in enumerate(lines) if FOCUS_HEAD.match(line)), None)
    if start is None:
        return None
    end = next((i for i in range(start + 1, len(lines)) if "─" * 20 in lines[i]), None)
    if end is None:
        return None
    out = []
    for i in range(start + 1, end):
        # 聚焦块左侧是 `│ ` 竖线，其后是 `▸ ` 或两个空格的缩进。
        out.append(lines[i].strip().strip("┃│").rstrip())
    return out


def window_content(rows: list[str] | None) -> list[str]:
    """窗口里的「真正文」：去掉空行、兜底文案、卷走计数前缀与 ▸ 标记。"""
    out: list[str] = []
    for row in rows or []:
        body = row.strip().strip("┃│")
        if not body or FALLBACK_LINE in body:
            continue
        # 三态步骤行（`✓ / ● / ○ 步骤`）属于计划，不算成员输出。
        if re.match(r"^[✓●○] ", body):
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
    bars = [line.strip() for line in status_bar_lines(frame)]
    tail = f"；帧里最后看到的状态条：{bars[-1][:100]}" if bars else "；帧里没有状态条"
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
    snapshots["switch_who"] = f"{member.get('codename')}"
    # 聚焦后那一格是「他的实时窗口」：头部行 + 8 行正文。
    # 抓得到头部就说明真的换了视图，而不是还停在成员一览。
    snapshots["switch_head"] = f"{member.get('codename')} · "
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


def tool_calls(entry: dict) -> list[dict]:
    """assistant 消息里的 toolCall 块（带 `id` 与 `arguments`）。"""
    message = entry.get("message") or {}
    if message.get("role") != "assistant":
        return []
    return [b for b in message.get("content") or [] if isinstance(b, dict) and b.get("type") == "toolCall"]


def assignments(entries: list[dict]) -> list[dict]:
    """会话里所有「派给成员」的工单，按派活顺序。

    必须 toolCall 与 toolResult 按 `toolCallId` 配对：真 Pi 的第一条 `create_task` 结果是
    boss 自建的根任务（`target=boss`），只按 toolResult 顺序取第一条会把它当成派给成员的首单，
    后续报告/回执/代号三连红。收件人是 boss/self 的一律不算派活。
    只看工具结果是否成功，不要求报告已存在、不按花名册过滤。
    """
    calls: dict[str, dict] = {}
    out: list[dict] = []
    for entry in entries:
        for block in tool_calls(entry):
            key = str(block.get("id") or "")
            if key:
                calls[key] = block
        message = entry.get("message") or {}
        if message.get("role") != "toolResult" or message.get("isError"):
            continue
        if message.get("toolName") not in ASSIGN_TOOLS:
            continue
        details = message.get("details") or {}
        task_id = details.get("taskId") or ""
        if not re.fullmatch(r"[\w-]+", task_id):
            continue
        block = calls.get(str(message.get("toolCallId") or "")) or {}
        target = str(details.get("target") or tool_call_target(block)).strip()
        if not target or target.casefold() in SELF_TARGETS:
            continue
        out.append({"taskId": task_id, "target": target, "codename": details.get("codename") or ""})
    return out


def first_assignment(entries: list[dict]) -> dict | None:
    """第一条真正派给**成员**的工单；boss 自建根任务不算。"""
    found = assignments(entries)
    return found[0] if found else None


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
    """返回成员首单的 ID、报告完成状态及收到的 boss 回执。"""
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


# 立项工具：`create_task({ target: "boss" })`（也兼容旧写法 self/me）。
SELF_TARGETS = {"boss", "self", "me"}


def tool_call_target(block: dict) -> str:
    """工具调用的 `target` 参数：会话里 `arguments` 可能是已解析的对象或 JSON 串。"""
    raw = block.get("arguments") or block.get("args") or block.get("input")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return ""
    if not isinstance(raw, dict):
        return ""
    target = raw.get("target")
    return target.strip() if isinstance(target, str) else ""


def root_task_before_hire(entries: list[dict]) -> tuple[bool, str]:
    """核对「boss 先自建根任务，再提交首次招聘」的实际会话顺序。

    932386f 把前置的计划确认框换成了 boss 自己 `create_task({ target: "boss" })`，
    所以旧脚本的 `propose_plan` / `steward-plan` 确认条目已经无人写入（恒判红）。
    这里只认会话里真实发生过的两次工具调用顺序。
    """
    root = hire = None
    for line, entry in enumerate(entries, 1):
        message = entry.get("message") or {}
        if message.get("role") != "assistant":
            continue
        for block in message.get("content") or []:
            if block.get("type") != "toolCall":
                continue
            name = block.get("name")
            if name == "create_task" and root is None and tool_call_target(block).casefold() in SELF_TARGETS:
                root = line
            if name == "hire" and hire is None:
                hire = line
    ordered = root is not None and hire is not None and root < hire
    return ordered, f"create_task(target=boss) 第 {root} 行，首次 hire 第 {hire} 行"


def check(cwd: str, session_dir: str, snapshots: dict[str, str]) -> list[tuple[str, bool, str]]:
    results: list[tuple[str, bool, str]] = []

    def add(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    # 932386f 移除了前置的计划确认弹窗：boss 自己 `create_task({ target: "boss" })` 立项后
    # 直接进首批 hire 审批。这条断言因此换了口径 —— 证明「不弹框也能立项」。
    # 根任务标题用 drive 在审批帧记下的快照：结单后根任务会归档，现读会假红。
    titles = json.loads(snapshots.get("root_titles", "[]"))
    no_dialog = snapshots.get("saw_plan_dialog") != "true"
    add(
        "立项不弹计划确认框（create_task 自建根任务）",
        no_dialog and bool(titles),
        f"根任务『{titles[0][:40]}』，全程未出现计划确认框"
        if no_dialog and titles
        else f"计划确认框闪现={not no_dialog}；运行中记下的根任务标题={titles or '无'}"
        f"；等待结果={snapshots.get('hire_wait_timeout', '已等到审批框')}",
    )

    request_id = snapshots.get("request_id", "")
    approval = snapshots.get("approval", "")
    asked = bool(request_id) and "同意雇佣" in approval and snapshots.get("members_before_approval") == "{}"
    add("首批雇佣自动弹窗，批准前无人入册", asked, f"待批申请 {request_id}" if asked else "未同时看到弹窗、待批申请和空花名册")
    saved = read_approval(cwd)
    admitted = bool(request_id) and "approval_saved" in snapshots and approved_batch(request_id, saved, read_members(cwd))
    add(
        "选择同意后审批和入册批次持久化",
        admitted,
        f"申请 {saved.get('id')} 终态 {saved.get('status')}；{snapshots.get('approval_timeout', 'Enter 后已入册')}",
    )

    entered = snapshots.get("entered", "")
    head = next((ln.strip() for ln in entered.splitlines() if "对话对象" in ln), "")
    early = snapshots.get("early", "")
    add("不带 start 也能进模式（状态条出现）", bool(head), head[:100] or "没找到 `steward · 对话对象 …` 状态条")
    # 任务名来自 boss 根任务的 goal（tasks.json），可以出现在宽屏状态条上。
    # 判据拿审批帧记下的**当时**标题核对屏幕，允许产品用 `…` 截断（`status.ts:234`），
    # 但不接受被改写成另一个标题（那等于用户看不见自己的任务）。
    titled, title_note = False, "运行中没记下 boss 根任务标题（判红，不跳过）"
    for title in titles:
        titled, title_note = title_on_status(title, {"entered": entered, "early": early})
        title_note = f"标题 {title!r}：{title_note}"
        if titled:
            break
    add(
        "任务名仍然可见（状态行）",
        titled,
        f"屏幕上能找到任务名（{title_note}）" if titled else f"屏幕上没有任务名：{title_note}；状态条={head[:100]}",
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

    # 面板不再常驻成员名单：宽窄两帧里都不该出现旧版 `1. ● 阿岩 · worker · running` 成员行，
    # 状态条仍是一行且落在宽度以内。
    stale_rows = [m.group(0).strip() for frame in (foot, narrow) for m in OLD_ROSTER_ROW.finditer(ANSI_RE.sub("", frame))]
    bars = status_bar_lines(foot)
    add(
        "面板不再常驻成员名单",
        not stale_rows and len(bars) == 1,
        f"状态条：{bars[0].strip()[:100]}" if bars and not stale_rows
        else f"仍有名单行：{stale_rows[:2]}" if stale_rows
        else f"状态条行数 {len(bars)}（应为 1）",
    )

    busy = snapshots.get("busy", "")
    seen_running = sees_member_running(busy)
    detail = (
        f"状态条里有 N 运行（第一段等待 {snapshots.get('busy_wait', '?')}，"
        f"命中 at_ms={snapshots.get('busy_at_ms', '?')}）"
        if seen_running
        else f"第一段（等首次 running）{snapshots.get('busy_wait', '?')} 未命中：{snapshots.get('busy_miss', '状态条里没有 N 运行')}"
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
    planned_ok, planned_detail = root_task_before_hire(entries)
    add("本轮先建根任务再首次招聘", planned_ok, planned_detail if entries else session_path)

    # 输入的第一个字符不能被左侧竖线盖住（v0.4 的真 bug：输入 abcdef 只显示 bcdef）。
    typed = snapshots.get("typed", "")
    typed_ok = "abcdef" in typed
    add(
        "输入的第一个字符可见",
        typed_ok,
        "输入 abcdef 完整显示" if typed_ok else "输入 abcdef 时首字符被盖住",
    )

    cost = snapshots.get("cost", "")
    # 成本总览成员列表仅显示中文名字或 boss(前台)，不再带英文 ID；
    # 屏幕刚好没截到、但磁盘用量里能证明真的有记账时不误杀（在 detail 里说清）。
    usage = [m for m in members.values() if (m.get("usage") or {}).get("total")]
    cost_names = [re.escape(m["codename"]) for m in members.values() if isinstance(m, dict) and m.get("codename")] + [r"boss\(前台\)"]
    cost_hit = re.search(rf"({'|'.join(cost_names)})\s+(\d+)\s+tok", cost)
    add(
        "/steward cost 打印每成员 token 与费用",
        bool(cost_hit) or bool(usage),
        f"{cost_hit.group(1)} {cost_hit.group(2)} tok"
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
    # 同时核对运行目录外的 README 一个字节没动：--keep 指向用户项目时模型只能改子目录。
    readme = open(os.path.join(cwd, "README.md"), encoding="utf-8").read()
    low = readme.lower()
    fixed = "recieve" not in low and "helo" not in low and "hello" in low
    untouched = file_sha(snapshots.get("base_readme_path")) == snapshots.get("base_readme_sha")
    add(
        "README 错字已修，且未改到运行目录之外",
        fixed and untouched,
        f"{readme.strip().replace(chr(10), ' ⏎ ')}；外层 README 未变={untouched}",
    )

    return results


def selfcheck() -> int:
    """离线确定性探针：不启 pi、不碰 tmux、不调用任何模型。

    只覆盖易退化成「恒红/恒空转」的纯判据（目录隔离、根任务标题、会话顺序、成员首单、状态条宽度），
    外加用假 tmux 跑真驱动函数的审批入册回归（含 Enter 无效的负控）。
    真实模型链路（boss 是否先 `create_task` 再 `hire`、是否真去改 README）只能靠 `pnpm e2e` 验。
    """
    results: list[tuple[str, bool, str]] = []

    def expect(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    work = tempfile.mkdtemp(prefix="steward-e2e-selfcheck-")
    try:
        # 1) --keep 指向用户项目：只能在它里面开全新子目录跑，外层 README 不许动。
        base_readme = os.path.join(work, "README.md")
        with open(base_readme, "w", encoding="utf-8") as fh:
            fh.write("# 我自己的项目\n\n别动我\n")
        before = file_sha(base_readme)
        cwd = isolate_workdir(work)
        seeded, _ = seed_workdir(cwd)
        expect(
            "--keep 在子目录里跑，外层 README 不动",
            os.path.dirname(cwd) == work and seeded and file_sha(base_readme) == before,
            f"cwd={os.path.relpath(cwd, work)} 铺了演示 README={seeded}",
        )

        # 2) 任务名取 boss 根任务（active 那条）的 goal，剥掉 files/context/… 尾巴；v1 账本同样可读。
        proj = os.path.join(work, "proj")
        os.makedirs(os.path.join(proj, ".pi/steward"))
        with open(os.path.join(proj, ".pi/steward/tasks.json"), "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "version": 2,
                    "tasks": [
                        {"taskId": "t-old", "target": "boss", "text": "旧任务\n", "state": "done"},
                        {
                            "taskId": "t-live",
                            "target": "boss",
                            "text": "修复 README 里的错字\n- files: README.md\n- verify: 看文件\n",
                            "state": "active",
                        },
                        {"taskId": "t-sub", "target": "worker", "text": "子任务\n", "state": "active"},
                    ],
                },
                fh,
                ensure_ascii=False,
            )
        expect(
            "根任务取 active 那条的 goal",
            boss_task_title(proj) == "修复 README 里的错字" and boss_root_titles(proj)[0] == "修复 README 里的错字",
            repr(boss_root_titles(proj)),
        )
        with open(os.path.join(proj, ".pi/steward/tasks.json"), "w", encoding="utf-8") as fh:
            json.dump({"tasks": [{"taskId": "t-v1", "target": "boss", "text": "v1 任务\n", "state": "active"}]}, fh)
        expect("v1 账本也能读出根任务", boss_task_title(proj) == "v1 任务", repr(boss_task_title(proj)))

        def call(name: str, call_id: str = "", **arguments) -> dict:
            block = {"type": "toolCall", "name": name, "arguments": arguments}
            if call_id:
                block["id"] = call_id
            return {"message": {"role": "assistant", "content": [block]}}

        def result(name: str, call_id: str, **details) -> dict:
            return {
                "message": {"role": "toolResult", "toolName": name, "toolCallId": call_id, "details": details}
            }

        current_flow = [
            {"type": "message", "message": {"role": "user", "content": "修 README"}},
            call("read", path="README.md"),
            call("create_task", target="boss", goal="修复 README 里的错字"),
            call("hire", members=[{"name": "小满", "role": "worker"}]),
        ]

        # 3) 新口径：自建根任务早于首次招聘；颠倒与 target=self 都各自判对。
        expect("新流程判定：create_task 早于首次 hire", *root_task_before_hire(current_flow))
        relaxed = root_task_before_hire([call("create_task", target="self", goal="x"), call("hire", members=[])])
        expect("create_task(target=self) 也认作自建根任务", *relaxed)
        reversed_flow = root_task_before_hire([call("hire", members=[]), call("create_task", target="boss", goal="x")])
        expect("顺序颠倒判红", not reversed_flow[0], reversed_flow[1])

        # 3') 真 Pi 的会话形状：先 create_task(target=boss) 立根单，再派给成员；首单不能被根单顶包。
        real_flow = [
            call("create_task", "c1", target="boss", goal="修复 README 里的错字"),
            result("create_task", "c1", taskId="t-root", target="boss"),
            call("hire", "c2", members=[{"name": "audit-member", "role": "worker"}]),
            result("hire", "c2", ok=True, status="admitted", requestId="hire-1"),
            call("create_task", "c3", target="audit-member", goal="修复 README 里的错字"),
            result("create_task", "c3", taskId="t-member", target="audit-member"),
            {"message": {"role": "user", "content": "[reply from 小泉] (task t-member, report t-member.md)\n已完成。"}},
        ]
        first = first_assignment(real_flow)
        expect(
            "首单筛掉自建根单，取派给成员那单",
            bool(first) and first["taskId"] == "t-member" and first["target"] == "audit-member",
            repr(first),
        )
        expect("只有根单时没有首单", first_assignment(real_flow[:2]) is None, repr(first_assignment(real_flow[:2])))
        tid, _, delivered = first_task_result(proj, real_flow)
        expect("成员单的 boss 回执配对正确", tid == "t-member" and bool(delivered), repr((tid, delivered)))
        expect(
            "回执代号绑到首单成员",
            recipient_codename({"audit-member": {"codename": "小泉"}}, first or {}) == "小泉",
            repr(recipient_codename({"audit-member": {"codename": "小泉"}}, first or {})),
        )

        # 4) 状态条判据：完整/截断算可见，改写判红，窄屏无任务段。
        title = "修复 README 里的错字"
        wide = f"── steward · 对话对象 boss [1/3] · 3 人 · 1 运行 · {title} ──── esc 中断 ─"
        narrow = "── steward · 对话对象 boss [1/4] · 3 人 · 1 运行 ──── esc 中断 ─"
        expect("状态条任务段可解析", status_task_segment(wide) == title, repr(status_task_segment(wide)))
        expect("标题完整可见即通过", *title_visible(title, {"entered": status_task_segment(wide)}))
        expect("产品截断到标题前缀仍算可见", *title_visible("修复 README 里的错字并跑通 e2e", {"entered": "修复 README 里的错字并跑通…"}))
        expect("标题被改写判红", not title_visible(title, {"entered": "改一改别的"})[0], "换成别的标题不通过")
        expect("窄屏状态行没有任务段", status_task_segment(narrow) == "", repr(status_task_segment(narrow)))

        # 5) 填充横线按 src/tui/ui.ts:471-514 真实格式量：`left + " " + "─"*fill + " " + right + " ─"`，
        #    任务分隔符 ` · ` 宽 3；真实标题宽度也要算对（emoji 不能按 1 列）。
        def bar(fill: int, right: str = "esc 中断") -> str:
            return "── steward · 对话对象 boss [1/3] · 3 人 · 1 运行" + " " + "─" * fill + f" {right} ─"

        long_title = "修复终端端到端测试仍等待已移除编制计划弹窗及其衍生旧断言的问题"
        expect("填充横线按真实格式量得准", status_fill(bar(4)) == 4, repr(status_fill(bar(4))))
        expect("无右侧提示时同样量得准", status_fill(bar(7, "")) == 7, repr(status_fill(bar(7, ""))))
        expect("任务名真放不下时整段让位算通过", *title_on_status(long_title, {"entered": bar(4)}))
        roomy = title_on_status(title, {"entered": bar(40)})
        expect("放得下却没拼任务名判红", not roomy[0], roomy[1])

        # 6) 驱动层：假 tmux 跑真 `await_hire_approval`（不是只匹配屏幕文字）。
        driver_layer_checks(expect, work)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")
    passed = sum(1 for _, ok, _ in results if ok)
    print(f"{passed}/{len(results)} 项通过")
    return 0 if passed == len(results) else 1


def driver_layer_checks(expect, work: str) -> None:
    """用假 tmux 验证发送 Enter 与审批入册。"""
    from unittest.mock import patch

    root = os.path.join(work, "drive")
    bin_dir, state, cwd = (os.path.join(root, d) for d in ("bin", "state", "proj"))
    for path in (bin_dir, state, cwd):
        os.makedirs(path)
    screen = os.path.join(root, "screen.log")
    with open(os.path.join(state, "frame"), "w", encoding="utf-8") as fh:
        fh.write(
            "── steward · 对话对象 boss [1/3] · 0 人 · 0 运行 ──── esc 中断 ─\n"
            "● 雇佣审批 · hire-test\n"
            "  团队还是空的，先批一批人\n"
            "  同意雇佣\n  拒绝雇佣\n"
        )
    fake_tmux = os.path.join(bin_dir, "tmux")
    with open(fake_tmux, "w", encoding="utf-8") as fh:
        fh.write(
            "#!/usr/bin/env bash\n"
            "set -u\n"
            'state="${FAKE_STATE}"\n'
            "printf '%s\\n' \"$*\" >> \"$state/tmux.log\"\n"
            'case "${1:-}" in\n'
            '  capture-pane) cat "$state/frame" ;;\n'
            "  send-keys)\n"
            '    for a in "$@"; do last="$a"; done\n'
            '    if [ "$last" = "Enter" ] && [ "${FAKE_IGNORE_ENTER:-0}" != "1" ]; then\n'
            '      cwd=$(cat "$state/cwd-path")\n'
            "      sed -i 's/\"pending\"/\"approved\"/' \"$cwd/.pi/steward/approval.json\"\n"
            "      printf '%s' '{\"members\":{\"小满\":{\"name\":\"小满\",\"codename\":\"小满\",\"role\":\"worker\",\"status\":\"idle\",\"hireRequestId\":\"hire-test\"}}}' > \"$cwd/.pi/steward/team.json\"\n"
            "    fi ;;\n"
            "  has-session) ;;\n"
            "esac\n"
            "exit 0\n"
        )
    os.chmod(fake_tmux, 0o755)

    def reset() -> None:
        os.makedirs(os.path.join(cwd, ".pi/steward"), exist_ok=True)
        with open(os.path.join(state, "cwd-path"), "w", encoding="utf-8") as fh:
            fh.write(cwd)
        with open(os.path.join(cwd, ".pi/steward/approval.json"), "w", encoding="utf-8") as fh:
            fh.write('{"id":"hire-test","status":"pending","members":[{"name":"小满"}]}')
        with open(os.path.join(cwd, ".pi/steward/team.json"), "w", encoding="utf-8") as fh:
            fh.write('{"members":{}}')
        with open(os.path.join(cwd, ".pi/steward/tasks.json"), "w", encoding="utf-8") as fh:
            fh.write('{"version":2,"tasks":[{"taskId":"t-root","target":"boss","text":"修错字\\n","state":"active"}]}')

    def run(ignore_enter: bool) -> tuple[dict, str]:
        log_path = os.path.join(state, "tmux.log")
        if os.path.exists(log_path):
            os.remove(log_path)
        reset()
        environment = {
            "PATH": os.pathsep.join((bin_dir, os.environ.get("PATH", ""))),
            "FAKE_STATE": state,
            "FAKE_IGNORE_ENTER": "1" if ignore_enter else "0",
        }
        with patch.dict(os.environ, environment), patch.multiple(
            sys.modules[__name__],
            TMUX_SESSION="e2e-drive-test",
            APPROVAL_ENTER_DELAY=0,
            APPROVAL_ADMIT_TIMEOUT=1,
        ):
            snap = await_hire_approval(cwd, screen)
        log = open(log_path, encoding="utf-8").read() if os.path.exists(log_path) else ""
        return snap, log

    snap, log = run(ignore_enter=False)
    approval = json.loads(snap.get("approval_saved", "{}"))
    members = json.loads(open(os.path.join(cwd, ".pi/steward/team.json"), encoding="utf-8").read())["members"]
    expect(
        "驱动层：命中审批框后真发 Enter 并转入册终态",
        "approval" in snap
        and "send-keys" in log
        and "Enter" in log
        and approval.get("status") == "approved"
        and all(members.get(m["name"], {}).get("hireRequestId") == "hire-test" for m in approval.get("members", []))
        and snap.get("root_titles") not in (None, "[]"),
        f"snap={sorted(snap)}；Enter={'Enter' in log}",
    )
    snap, _ = run(ignore_enter=True)
    expect(
        "驱动层：Enter 不生效必须判出未入册（负控）",
        "approval" in snap and "approval_saved" not in snap and "approval_timeout" in snap,
        f"snap={sorted(snap)}",
    )
    with patch(f"{__name__}.tm", return_value=subprocess.CompletedProcess(["tmux"], 1)):
        snap = await_hire_approval(cwd, screen)
    expect(
        "驱动层：窗格消失时报告审批不可用",
        "approval" not in snap and "hire_wait_timeout" in snap,
        repr(snap),
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", metavar="DIR", help="在指定目录下创建独立的演示项目")
    ap.add_argument("--budget", type=int, default=180, help="等 boss 干活的最长秒数")
    ap.add_argument(
        "--busy-budget",
        type=int,
        default=150,
        help="等成员首次进入 running 的最长秒数（与 --budget 的结算等待分开计）",
    )
    ap.add_argument("--screen", metavar="FILE", help="把 TUI 原始输出存到这个文件")
    ap.add_argument("--selfcheck", action="store_true", help="只跑离线确定性探针（不启 tmux/pi，不调用模型）")
    args = ap.parse_args()

    if args.selfcheck:
        return selfcheck()

    base = os.path.realpath(args.keep or tempfile.mkdtemp(prefix="steward-e2e-"))
    os.makedirs(base, exist_ok=True)
    base_readme = os.path.join(base, "README.md")
    base_sha = file_sha(base_readme)
    cwd = isolate_workdir(base)
    seeded, _ = seed_workdir(cwd)
    screen = args.screen or os.path.join(cwd, "screen.log")
    session_dir = tempfile.mkdtemp(prefix="pi-session-", dir=cwd)

    print(f"工作目录: {cwd}")
    print(f"README 演示文件: {'已铺设' if seeded else '已存在，未覆盖'}")
    print(f"屏幕记录: {screen}")
    print(f"本轮 Pi 会话目录: {session_dir}")
    snapshots = drive(cwd, screen, session_dir, args.budget, args.busy_budget)
    snapshots["base_readme_path"] = base_readme
    snapshots["base_readme_sha"] = base_sha

    results = check(cwd, session_dir, snapshots)
    print()
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")

    if not args.keep and os.environ.get("STEWARD_E2E_CLEANUP") == "1":
        shutil.rmtree(base, ignore_errors=True)

    return 0 if all(ok for _, ok, _ in results) else 1


if __name__ == "__main__":
    sys.exit(main())
