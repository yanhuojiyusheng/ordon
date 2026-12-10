#!/usr/bin/env python3
"""端到端验收：在真 TUI 里跑 `/steward 修复 README 里的错字`，检查闭环。

用法：
    python3 scripts/e2e-tui.py            # 临时目录里跑，跑完保留现场并打印路径
    python3 scripts/e2e-tui.py --keep DIR # 在 DIR 下的全新子目录里跑，不碰 DIR 自身文件
    python3 scripts/e2e-tui.py --selfcheck # 只跑离线确定性探针（不启 tmux/pi，不调用模型）

`STEWARD_E2E_CLEANUP=1`（nightly workflow 用）：只在全部断言通过时清理运行目录；
失败时保留运行目录原样，并（设了 `STEWARD_E2E_ARTIFACTS` 时）把脱敏后的
screen.log 与 pi.stderr.log 副本写进该目录，由 workflow 上传。

为什么用 tmux 而不是裸 pty：
  裸 pty 只能拿到「终端写入了什么」，退出模式后重绘的画面会混在历史输出里，
  分不清某个边框是「现在还在」还是「刚刚被擦掉」。tmux capture-pane 拿的是
  整个屏幕的当前快照，能真正断言「esc 之后壳没了」。

检查项（任一不满足则退出码非 0）：
  1. 不带 start 也能进模式：编辑器上方出现 `steward · 对话对象 …` / `steward · talking to …` 状态条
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
import contextlib
import hashlib
import io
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


def pin_language(cwd: str, lang: str = "en") -> str:
    """把运行目录的项目级配置钉成 `lang`（`.pi/steward/config.json`）。

    真实默认是 en（配置不写 `language` ⇒ `DEFAULT_CONFIG.language = "en"`）；
    脚本显式钉死，判据语言才确定，也不会被机器上的全局 `~/.pi/steward/config.json` 带偏。
    """
    path = os.path.join(cwd, ".pi/steward/config.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data: dict = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    data["language"] = lang
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    return path


def isolate_workdir(base: str) -> str:
    """在 base 下开一个全新子目录跑：模型会改文件，绝不能落在用户目录上。"""
    cwd = os.path.join(base, f"steward-e2e-{uuid.uuid4().hex[:8]}")
    os.makedirs(cwd)
    pin_language(cwd, E2E_LANG)
    return cwd


# SGR 序列（`\x1b[…m`）：`capture()` 用 `tmux capture-pane -p`（无 `-e`）本就不带，
# 这里只用来抹掉夹具残留的内嵌 reset，避免它把代号与状态词割开。
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

# ── 界面语言（本脚本唯一语言开关）────────────────────────────────────────
# `config.json` 不写 language 时真实默认是 **en**（`DEFAULT_CONFIG.language = "en"`）。
# 脚本在运行目录写项目级 `.pi/steward/config.json` 把语言钉成 `E2E_LANG`（默认 `en`，
# 与真实默认一致；`--lang zh` 可整轮切回中文判据），判据语言因此确定、不受机器全局配置影响；
# 同时所有「TUI 人类可见文案」判据都写成 en/zh 双语枚举 —— 两个方向都能判。
E2E_LANG = "en"
TALKING_TO_LABELS = ("对话对象", "talking to")
MEMBERS_UNIT = ("人", "members")
RUNNING_UNIT = ("运行", "running")
ESC_HINTS = ("esc 中断", "esc interrupt", "esc 退出", "esc exit")
HIRE_APPROVAL_TITLE = ("雇佣审批", "Hire approval")
APPROVE_HIRE = ("同意雇佣", "Approve hire")
# cost 视图的 boss 展示代号（`src/tui/cost/render.ts` 的 `BOSS_CODENAME`）：zh 前台 / en front desk。
BOSS_COST_LABEL_RE = r"boss\((?:前台|front desk)\)"
_ALT = lambda labels: "|".join(re.escape(label) for label in labels)  # noqa: E731

# 面板不再常驻成员名单：输入框上方最下面恒为一行状态条
# zh: `── steward · 对话对象 … · N 人 · M 运行 · 任务 ──── esc 中断 ─`
# en: `── steward · talking to … · N members · M running · task ──── esc interrupt ─`
# （boss 有计划或聚焦成员时左端是 `├─`），上面按需挂 boss 计划框或聚焦成员的实时日志。
STATUS_BAR_LINE = re.compile(rf"^\s*(?:──|├─) steward · (?:{_ALT(TALKING_TO_LABELS)}) [^\n]*$", re.MULTILINE)
STATUS_BAR_RUNNING = re.compile(rf"· [1-9]\d* (?:{_ALT(RUNNING_UNIT)})\b")
STATUS_MEMBERS_COUNT = re.compile(rf"\d+ (?:{_ALT(MEMBERS_UNIT)})")
STATUS_RUNNING_COUNT = re.compile(rf"\d+ (?:{_ALT(RUNNING_UNIT)})")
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

    只认以 `── steward · 对话对象|talking to` / `├─ steward · …` 起头的整行：
    对话正文里提到「1 运行」不会被当成命中。本函数不读盘，纯字符串谓词。
    """
    return any(STATUS_BAR_RUNNING.search(line) for line in status_bar_lines(text))


def has_talking_to(text: str) -> bool:
    """屏幕上是否有状态条（`对话对象` / `talking to` 任一语言）。"""
    return any(label in text for label in TALKING_TO_LABELS)


def esc_hint_of(text: str) -> str:
    """状态条右侧的 esc 提示原文（en/zh 任一）；都没有返回 `（未识别）`。"""
    return next((hint for hint in ESC_HINTS if hint in text), "（未识别）")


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
        with open(os.path.join(cwd, ".pi/steward/teams/default/approval.json"), encoding="utf-8") as fh:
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


def hire_dialog_hit(text: str, request_id: str | None) -> bool:
    """屏幕里是否有雇佣审批框（标题 `雇佣审批 · <id>` / `Hire approval · <id>` + 同意按钮）。"""
    if not request_id:
        return False
    title_hit = any(f"{label} · {request_id}" in text for label in HIRE_APPROVAL_TITLE)
    approve_hit = any(label in text for label in APPROVE_HIRE)
    return title_hit and approve_hit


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
        if pending.get("status") == "pending" and hire_dialog_hit(text, request_id):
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
            if has_talking_to(snapshots["entered"]):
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
        cost_names = [re.escape(m["codename"]) for m in read_members(cwd).values() if isinstance(m, dict) and m.get("codename")] + [BOSS_COST_LABEL_RE]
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
        while time.time() < idle_deadline and esc_hint_of(before).endswith(("中断", "interrupt")):
            time.sleep(0.5)
            capture(screen)
            before = open(screen, encoding="utf-8").read()
        snapshots["before_esc"] = before
        hint = esc_hint_of(before)
        snapshots["before_esc_hint"] = hint
        # 提示是 `esc 中断`/`esc interrupt` ⇒ boss 还忙；否则已空闲（只允许按一次）。
        snapshots["esc_idle_wait"] = "still-busy" if hint.endswith(("中断", "interrupt")) else "idle"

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
                if not has_talking_to(snapshots["after_esc"]):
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
BRIEF_META_TAIL = re.compile(r"\n(?:- (?:files|context|boundaries|verify):|\[\s*(?:派活契约|Task brief)\]|<steward-map>)[\s\S]*$")


def extract_task_goal(task_text: str) -> str:
    """与 `src/workflow/brief.ts:113 extractTaskGoal` 同口径：剥掉尾随契约字段后的纯 goal。"""
    stripped = BRIEF_META_TAIL.sub("", task_text).strip()
    return stripped or task_text.strip()


def read_tasks(cwd: str) -> list[dict]:
    """读 `.pi/steward/teams/default/tasks.json`（v1/v2 都含 `taskId`/`target`/`text`）；不在就是空表。"""
    try:
        with open(os.path.join(cwd, ".pi/steward/teams/default/tasks.json"), encoding="utf-8") as fh:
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
        if not has_talking_to(line):
            continue
        match = re.search(rf"\d+\s*(?:{_ALT(RUNNING_UNIT)})(?: · (?P<task>[^─]*?))?\s*─", line)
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
        if not has_talking_to(line):
            continue
        match = re.search(rf"\d+\s*(?:{_ALT(RUNNING_UNIT)}) (─+)", line)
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
    """读 `.pi/steward/teams/default/logs/timeline.jsonl`，拿派活的绝对时刻。"""
    for path in (
        os.path.join(cwd, ".pi/steward/teams/default/logs", "timeline.jsonl"),
        os.path.join(cwd, ".pi/steward/teams/default", "timeline.jsonl"),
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
    if not has_talking_to(open(screen, encoding="utf-8").read()):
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
    report = os.path.join(cwd, ".pi/steward/teams/default/reports", f"{task_id}.md")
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
    asked = bool(request_id) and any(label in approval for label in APPROVE_HIRE) and snapshots.get("members_before_approval") == "{}"
    add("首批雇佣自动弹窗，批准前无人入册", asked, f"待批申请 {request_id}" if asked else "未同时看到弹窗、待批申请和空花名册")
    saved = read_approval(cwd)
    admitted = bool(request_id) and "approval_saved" in snapshots and approved_batch(request_id, saved, read_members(cwd))
    add(
        "选择同意后审批和入册批次持久化",
        admitted,
        f"申请 {saved.get('id')} 终态 {saved.get('status')}；{snapshots.get('approval_timeout', 'Enter 后已入册')}",
    )

    entered = snapshots.get("entered", "")
    head = next((ln.strip() for ln in entered.splitlines() if has_talking_to(ln)), "")
    early = snapshots.get("early", "")
    add(
        "不带 start 也能进模式（状态条出现）",
        bool(head),
        head[:100] or "没找到 `steward · 对话对象 …` / `steward · talking to …` 状态条",
    )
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
        has_talking_to(head) and bool(STATUS_MEMBERS_COUNT.search(head)) and bool(STATUS_RUNNING_COUNT.search(head)),
        head[:120] or "状态条没写全",
    )
    # 整屏粗框必须消失：它不仅没信息，还盖住了 pi 自己的页脚。
    railed = [ln for ln in entered.splitlines() if ln.strip().startswith("┃")]
    add("不再画整屏粗框", not railed, "没有护栏" if not railed else f"{len(railed)} 行还带着护栏 `┃`")
    # Pi 原生页脚：路径一行 + token/上下文/模型一行，必须始终可见。
    # 窄窗口（56 列）：状态条和成员行保留，标题按显示宽度裁剪。
    narrow = snapshots.get("narrow", "")
    narrow_head = next((ln for ln in narrow.splitlines() if has_talking_to(ln)), "")
    narrow_ok = (
        bool(narrow_head)
        and has_talking_to(narrow_head)
        and bool(STATUS_MEMBERS_COUNT.search(narrow_head))
        and bool(STATUS_RUNNING_COUNT.search(narrow_head))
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
    state_gone = not has_talking_to(after_esc)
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
        with open(os.path.join(cwd, ".pi/steward/teams/default/reports", f"{task_id}.md"), encoding="utf-8") as fh:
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
    cost_names = [re.escape(m["codename"]) for m in members.values() if isinstance(m, dict) and m.get("codename")] + [BOSS_COST_LABEL_RE]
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
    titled = bool(who) and any(f"{label} {who}" in switch for label in TALKING_TO_LABELS)
    add(
        "/steward switch 换对话对象（状态条跟着变）",
        titled,
        f"状态条里出现 对话对象/talking to {who}" if titled else f"没看到 `对话对象 {who}` / `talking to {who}`",
    )
    said = snapshots.get("switch_said", "")
    notice = snapshots.get("switch_notice", "")
    member = snapshots.get("switch_member", "")
    routed = bool(notice and notice in said)
    if not routed and member:
        # 通知可能在两次抓屏之间消失，按派活原文和报告所属成员对账。
        for report in (Path(cwd) / ".pi/steward/teams/default/reports").glob("*.md"):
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
        os.makedirs(os.path.join(proj, ".pi/steward/teams/default"))
        with open(os.path.join(proj, ".pi/steward/teams/default/tasks.json"), "w", encoding="utf-8") as fh:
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
        with open(os.path.join(proj, ".pi/steward/teams/default/tasks.json"), "w", encoding="utf-8") as fh:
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

        # 4b) en 默认路径（`config.json` 不写 language ⇒ en）的最小覆盖：
        #     状态条 / esc 提示 / 雇佣审批框 / cost 视图 boss 标签在两种语言下都判得动。
        en_title = "Fix the typo in README"
        en_wide = f"── steward · talking to boss [1/3] · 3 members · 1 running · {en_title} ──── esc interrupt ─"
        en_narrow = "── steward · talking to boss [1/4] · 3 members · 1 running ──── esc interrupt ─"
        expect("en 状态条可解析任务段", status_task_segment(en_wide) == en_title, repr(status_task_segment(en_wide)))
        expect("en 窄屏状态行没有任务段", status_task_segment(en_narrow) == "", repr(status_task_segment(en_narrow)))
        expect("en 状态条算成员在干活", sees_member_running(en_wide), en_wide)
        expect(
            "en 状态条人数/运行数可判",
            bool(STATUS_MEMBERS_COUNT.search(en_wide)) and bool(STATUS_RUNNING_COUNT.search(en_wide)),
            en_wide,
        )
        expect(
            "esc 提示 en/zh 都认得出",
            esc_hint_of(en_wide) == "esc interrupt" and esc_hint_of(wide) == "esc 中断",
            f"en={esc_hint_of(en_wide)} zh={esc_hint_of(wide)}",
        )
        en_bar = "── steward · talking to boss [1/3] · 3 members · 1 running" + " " + "─" * 4 + " esc interrupt ─"
        expect("en 填充横线量得准", status_fill(en_bar) == 4, repr(status_fill(en_bar)))
        zh_dialog = "● 雇佣审批 · hire-test\n  同意雇佣\n  拒绝雇佣\n"
        en_dialog = "● Hire approval · hire-test\n  Approve hire\n  Refuse hire\n"
        expect(
            "雇佣审批框 en/zh 都判得出",
            hire_dialog_hit(zh_dialog, "hire-test") and hire_dialog_hit(en_dialog, "hire-test"),
            f"zh={hire_dialog_hit(zh_dialog, 'hire-test')} en={hire_dialog_hit(en_dialog, 'hire-test')}",
        )
        expect(
            "审批框没 id 不算命中（负控）",
            not hire_dialog_hit(en_dialog, None) and not hire_dialog_hit(en_dialog, "other-id"),
            "缺 id / id 不符都不许命中",
        )
        expect(
            "cost 视图 boss 标签 en/zh 都判得出",
            bool(re.search(BOSS_COST_LABEL_RE, "boss(前台)")) and bool(re.search(BOSS_COST_LABEL_RE, "boss(front desk)")),
            BOSS_COST_LABEL_RE,
        )
        # `/steward view` 与 `/steward cost` 的英文字面（`src/tui/view/text.ts` / `src/tui/cost/render.ts`）：
        # 上面两条状态条/标签断言之外，这里再钉住 e2e 依赖的那几个 en 关键行不漂移。
        en_cost_view = " Steward Cost & Token Analysis   $0.0000 · 0 tok · cache 0%"
        en_view = "● boss · thinking… · esc interrupt"
        expect(
            "cost 视图 en 标题行可判",
            "Steward Cost & Token Analysis" in en_cost_view and "Steward 成本与 Token 追踪分析" not in en_cost_view,
            en_cost_view,
        )
        expect(
            "view 面板 en 关键行可判",
            "thinking…" in en_view and "正在思考" not in en_view,
            en_view,
        )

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

        # 6) 收尾：失败保留可上传现场（含凭证遮盖），成功才按 STEWARD_E2E_CLEANUP 清理，
        #    --keep 任何情况下都不删。
        retention_checks(expect, work)

        # 7) 驱动层：假 tmux 跑真 `await_hire_approval`（不是只匹配屏幕文字）。
        driver_layer_checks(expect, work)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")
    passed = sum(1 for _, ok, _ in results if ok)
    print(f"{passed}/{len(results)} 项通过")
    return 0 if passed == len(results) else 1


def retention_checks(expect, work: str) -> None:
    """用真实 `main()` 跑收尾三态：失败保留+脱敏证据、成功清理、`--keep` 不删。

    夹具里真跑一遍 main（只把 drive/check 换成合成实现），断言的是端到端收尾行为，
    不是对 workflow YAML 的字符串匹配。
    """
    from unittest.mock import patch

    secret = "sk-test-redaction-canary"
    root = os.path.join(work, "retain")

    def fake_drive(cwd, screen, session_dir, budget, busy_budget):
        # 和真 drive 一样：屏幕快照落在 screen，stderr 落在 cwd/pi.stderr.log。
        with open(screen, "w", encoding="utf-8") as fh:
            fh.write(f"FAIL 某断言\napi_key={secret}\n")
        with open(os.path.join(cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write(f"Authorization: Bearer {secret}\nstack\n")
        os.makedirs(os.path.join(cwd, "pi-session-fixture"), exist_ok=True)
        with open(os.path.join(cwd, "pi-session-fixture", "session.jsonl"), "w", encoding="utf-8") as fh:
            fh.write("private session\n")
        os.makedirs(os.path.join(cwd, ".pi/steward/teams/default"), exist_ok=True)
        with open(os.path.join(cwd, ".pi/steward/teams/default/team.json"), "w", encoding="utf-8") as fh:
            fh.write("{}\n")
        return {"screen_path": screen}

    failing = lambda *a, **k: [("合成断言", False, "故意判红")]  # noqa: E731
    passing = lambda *a, **k: [("合成断言", True, "故意判绿")]  # noqa: E731

    def run(
        tag: str,
        check_impl,
        keep_dir: str | None = None,
        drive_impl=fake_drive,
        api_key: str = secret,
        capture: list[str] | None = None,
        pin_keep: bool | None = None,
        error_sink: list[BaseException] | None = None,
    ) -> tuple[int | None, str, str]:
        base = os.path.join(root, tag) if keep_dir is None else keep_dir
        artifacts = os.path.join(root, f"{tag}-artifacts")
        environment = {"OPENAI_API_KEY": api_key, "STEWARD_E2E_CLEANUP": "1", "STEWARD_E2E_ARTIFACTS": artifacts}
        # 失败/崩溃用 `--keep` 钉住目录便于断言现场；成功分支刻意不传 --keep，验证自动清理。
        # `pin_keep` 可显式指定是否传 --keep：空结果用例要能不钉住，才能证明现场不会被清掉。
        pinned = (keep_dir is not None or check_impl is not passing) if pin_keep is None else pin_keep
        argv = ["e2e-tui.py", "--keep", base] if pinned else ["e2e-tui.py"]
        # 嵌套跑的 main() 会把它自己的 PASS/FAIL 行印到 stdout：截进来当夹具噪声丢掉，
        # 免得全绿的 selfcheck 输出里混进「故意判红」的合成断言；要断言诊断文案时再用 `capture` 收一份。
        sink = io.StringIO()
        code: int | None = None
        raised: BaseException | None = None
        try:
            with (
                patch.dict(os.environ, environment),
                patch.multiple(sys.modules[__name__], drive=drive_impl, check=check_impl),
                patch.object(sys, "argv", argv),
                contextlib.redirect_stdout(sink),
            ):
                code = main()
        except BaseException as err:  # noqa: BLE001 —— 夹具只收不乱接，用 error_sink 显式转手
            raised = err
        finally:
            # 异常路径下 main() 里 `finish_run` 的「排障现场已保留」提示同样要收到 capture，
            # 否则只能断言「异常仍上抛」，核不了「现场与副本都在」这句；故放 finally。
            if capture is not None:
                capture.append(sink.getvalue())
        if raised is not None:
            if error_sink is None:
                raise raised
            error_sink.append(raised)
        return code, base, artifacts

    code, base, artifacts = run("fail", failing)
    cwd = os.path.join(base, os.listdir(base)[0])
    screened = os.path.join(cwd, "screen.log")
    stderr_log = os.path.join(cwd, "pi.stderr.log")
    exposed = sorted(os.listdir(artifacts)) if os.path.isdir(artifacts) else []
    expect(
        "失败时保留运行目录与两份证据",
        code == 1 and os.path.isfile(screened) and os.path.isfile(stderr_log),
        f"退出码={code} 目录={'在' if os.path.isdir(base) else '没了'}",
    )
    expect("artifact 只含屏幕快照与 Pi stderr", exposed == ["pi.stderr.log", "screen.log"], f"artifact={exposed}")
    leaked = [p for p in exposed if secret in open(os.path.join(artifacts, p), encoding="utf-8").read()]
    expect("上传副本里抹掉 API key 原文", not leaked, f"泄漏文件={leaked}")
    expect(
        "本地原始日志保持不动（只在副本脱敏）",
        secret in open(screened, encoding="utf-8").read() and "FAIL 某断言" in open(screened, encoding="utf-8").read(),
        "现场原文被就地改写或丢内容",
    )

    pass_said: list[str] = []
    code, _, artifacts = run("pass", passing, capture=pass_said, pin_keep=False)
    pass_log = pass_said[0] if pass_said else ""
    pass_field = next((line.split(":", 1)[1].strip() for line in pass_log.splitlines() if line.startswith("工作目录:")), "")
    pass_run = os.path.dirname(pass_field) if pass_field else ""
    expect(
        "成功后按 STEWARD_E2E_CLEANUP 清理",
        code == 0 and bool(pass_run) and not os.path.exists(pass_run),
        f"退出码={code} 真实运行目录={pass_run!r} 残留={bool(pass_run) and os.path.exists(pass_run)}",
    )
    expect("成功分支不产生 artifact 目录", not os.path.exists(artifacts), f"残留={os.path.exists(artifacts)}")

    # 未传 --keep 但开启 STEWARD_E2E_CLEANUP=1 时，失败也必须保留真实运行目录。
    unpinned_fail_said: list[str] = []
    uf_code, _, uf_artifacts = run("unpinned-fail", failing, capture=unpinned_fail_said, pin_keep=False)
    uf_log = unpinned_fail_said[0] if unpinned_fail_said else ""
    uf_field = next((line.split(":", 1)[1].strip() for line in uf_log.splitlines() if line.startswith("工作目录:")), "")
    uf_run = os.path.dirname(uf_field) if uf_field else ""
    try:
        expect(
            "未传 --keep 失败时 STEWARD_E2E_CLEANUP=1 不得误删真实运行目录",
            uf_code == 1 and bool(uf_run) and os.path.isdir(uf_run) and os.path.isfile(os.path.join(uf_field, "screen.log")),
            f"退出码={uf_code} 运行目录={uf_run!r}",
        )
    finally:
        if uf_run and os.path.isdir(uf_run):
            shutil.rmtree(uf_run, ignore_errors=True)

    # 一条断言都没执行：`all([])` 恒为 True，旧实现判绿、退出 0 并按成功清理，把唯一的失败现场删了，
    # Nightly 也就没东西可上传。用替身 check 返回 [] 跑真 main()（同审查部的构造）。
    # 这条刻意不传 --keep（pin_keep=False）且开着 STEWARD_E2E_CLEANUP=1：旧实现会把 mkdtemp 的运行目录
    # 直接 rmtree 掉，新实现必须把现场留住。因为不传 --keep 时目录名由 mkdtemp 决定，
    # 从 main() 自己的「工作目录」行取真实路径，而不是用 run() 拼的 base。
    empty = lambda *a, **k: []  # noqa: E731
    empty_said: list[str] = []
    code, empty_base, artifacts = run("empty", empty, capture=empty_said, pin_keep=False)
    empty_log = empty_said[0] if empty_said else ""
    field = next((line.split(":", 1)[1].strip() for line in empty_log.splitlines() if line.startswith("工作目录:")), "")
    empty_run = os.path.dirname(field) if field else ""
    empty_exposed = sorted(os.listdir(artifacts)) if os.path.isdir(artifacts) else []
    expect(
        "一条断言都没执行时必须判红、退出 1 并保留现场",
        code == 1 and bool(empty_run) and os.path.isdir(empty_run) and os.path.isfile(os.path.join(field, "screen.log")),
        f"退出码={code} 运行目录={'在' if empty_run and os.path.isdir(empty_run) else '没了'}",
    )
    expect(
        "空结果也走失败产物分支（脱敏副本照旧写出）",
        empty_exposed == ["pi.stderr.log", "screen.log"],
        f"artifact={empty_exposed}",
    )
    expect(
        "空结果给出可读诊断，且仍打印现场路径",
        "一条断言都没有执行" in empty_log and "排障现场已保留" in empty_log,
        f"诊断={'有' if '一条断言都没有执行' in empty_log else '无'} 现场提示={'有' if '排障现场已保留' in empty_log else '无'}",
    )
    # 这条刻意走 mkdtemp（不带 --keep），断言完自己把保留的现场删干净，
    # 免得每次 --selfcheck 都在 /tmp 漏一个 steward-e2e-* 目录。
    if empty_run:
        shutil.rmtree(empty_run, ignore_errors=True)

    # 结果处理阶段抛异常：旧实现把 gather 放在保护块之外，异常一冒就跳过 `finish_run`——
    # 本地原始 screen.log / pi.stderr.log 虽因没走清理分支而仍在原地，但没人打印「排障现场已保留」，
    # 也没有可下载的脱敏副本，Nightly 只剩一条无证据的 Traceback。
    # 两个抛点各验一次：`list(results)` 不可遍历（读取阶段）与某条不是三元组（解包阶段）；
    # 直用 `run()` 夹具（不是另建一套嵌套 patch），异常由 `error_sink` 接住。
    class Uniterable:
        def __iter__(self):
            raise TypeError("结果对象不可遍历")

    for case, check_impl, expectation in (
        ("uniterable", lambda *a, **k: Uniterable(), (TypeError, "结果对象不可遍历")),
        ("malformed", lambda *a, **k: [("只两项", False)], (ValueError, "not enough values to unpack")),
    ):
        said: list[str] = []
        raised: list[BaseException] = []
        code, raised_base, raised_artifacts = run(
            case, check_impl, capture=said, error_sink=raised, keep_dir=os.path.join(root, case)
        )
        err = raised[0] if raised else None
        run_cwd = os.path.join(raised_base, os.listdir(raised_base)[0]) if os.path.isdir(raised_base) and os.listdir(raised_base) else ""
        local = bool(run_cwd) and os.path.isfile(os.path.join(run_cwd, "screen.log")) and os.path.isfile(os.path.join(run_cwd, "pi.stderr.log"))
        uploaded = sorted(os.listdir(raised_artifacts)) if os.path.isdir(raised_artifacts) else []
        # 两份副本必须真的脱过敏：只验「文件存在」会让空副本 / 未脱敏副本假绿。
        copies = [open(os.path.join(raised_artifacts, n), encoding="utf-8", errors="replace").read() for n in uploaded]
        expect(
            f"结果{('读取' if case == 'uniterable' else '解包')}阶段抛异常：原异常仍上抛、现场与两份脱敏副本都在",
            code is None
            and isinstance(err, expectation[0])
            and expectation[1] in str(err)
            and local
            and uploaded == ["pi.stderr.log", "screen.log"]
            and all(secret not in body and REDACTED in body for body in copies)
            and "排障现场已保留" in (said[0] if said else ""),
            f"异常={type(err).__name__ if err else '无'} 本地现场={'在' if local else '没了'} 副本={uploaded} 脱敏={'是' if uploaded and all(REDACTED in b for b in copies) else '否'}",
        )

    code, base, artifacts = run("keep", passing, keep_dir=os.path.join(root, "keep"))
    expect("成功且显式 --keep 时不清理", code == 0 and os.path.isdir(base), f"退出码={code}")

    # 真实屏宽折行：80 列窗格里长凭证被终端软折成多段（此处 2 段），副本里不得留下任何残片。
    wide = "sk-proj-" + "".join(chr(0x30 + i % 10) + chr(0x61 + i % 26) for i in range(56))

    def wrap_drive(cwd, screen, session_dir, budget, busy_budget):
        # 按 80 列折算：前缀 + 每行 38 字符，行间断行处是换行 + 续行缩进（终端折行的实际形态）。
        chunks = [wide[i : i + 38] for i in range(0, len(wide), 38)]
        with open(screen, "w", encoding="utf-8") as fh:
            fh.write("FAIL 抬手到网络层\n")
            fh.write("OPENAI_API_KEY=" + chunks[0] + "\n")
            for chunk in chunks[1:]:
                fh.write("  " + chunk + "\n")
        with open(os.path.join(cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write("request failed: 401\nAuthorization: Bearer " + "\n".join(chunks) + "\n")
        return {"screen_path": screen}

    code, base, artifacts = run("wrap", failing, drive_impl=wrap_drive, api_key=wide)
    wrap_cwd = os.path.join(base, os.listdir(base)[0])
    wrap_screen = os.path.join(wrap_cwd, "screen.log")
    # 期望值与归一化都由本用例手写：从生产函数 `_secret_fragments` / `_compact_for_match`
    # 推导，会让实现坏掉时断言跟着一起坏（苏禾判过的 P1）。
    probes = [wide[i : i + 8] for i in (0, 13, 27, 38, 44)]

    def unfold(body: str) -> str:
        """测试自备的折行归一：去掉换行、行首缩进与框线字符（不调用生产 helper）。"""
        return "".join(ch for ch in body if ch not in "\r\n \u2500\u2501\u2502\u2503\u256d\u2570\u2571\u2572")

    uploaded = ["screen.log", "pi.stderr.log"]
    residual: list[str] = []
    for name in uploaded:
        path = os.path.join(artifacts, name)
        if not os.path.isfile(path):
            residual.append(f"{name} 缺失")
            continue
        body = open(path, encoding="utf-8").read()
        flat = unfold(body)
        residual += [f"{name}:{probe}" for probe in probes if probe in body or probe in flat]
    # 夹具必须真折行（至少 3 行：抬头 + 首段 + 续段）；折行本身得看未脱敏的本地现场，
    # 因为副本把跨行区间合成一个 `[redacted]`，折行痕迹在副本里自然消失了。
    local_body = open(wrap_screen, encoding="utf-8").read()
    local_stderr = open(os.path.join(wrap_cwd, "pi.stderr.log"), encoding="utf-8").read()
    wrapped_lines = max(len(local_body.splitlines()), len(local_stderr.splitlines())) >= 3
    expect(
        "折行后的凭证残片不进上传副本",
        code == 1 and not residual and wrapped_lines,
        f"退出码={code} 折行={'是' if wrapped_lines else '否'} 残留={residual[:3] or '无'}",
    )
    expect(
        "折行场景本地原文保持不动、报错信息照旧",
        "401" in local_stderr
        and "FAIL 抬手到网络层" in local_body
        and wide in _compact_for_match(local_body)[0]
        and wide in _compact_for_match(local_stderr)[0],
        f"stderr401={'401' in local_stderr} 拼回={'是' if wide in _compact_for_match(local_body)[0] else '否'}",
    )

    # 短合成凭证（<8 字符，比残片窗口还短）：只能整串遮盖，且不得改动周边文本。
    short_key = "s3cr37"
    short_body = f"OPENAI_API_KEY={short_key}\nreason=invalid_api_key ({short_key})\n"

    def short_drive(cwd, screen, session_dir, budget, busy_budget):
        with open(screen, "w", encoding="utf-8") as fh:
            fh.write("FAIL 认证被拒\n" + short_body)
        with open(os.path.join(cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write(short_body)
        return {"screen_path": screen}

    code, base, artifacts = run("short", failing, drive_impl=short_drive, api_key=short_key)
    short_cwd = os.path.join(base, os.listdir(base)[0])
    short_uploaded = [open(os.path.join(artifacts, n), encoding="utf-8").read() for n in uploaded]
    expect(
        "短合成凭证整串遮盖且不动周边文本",
        code == 1 and all(short_key not in body for body in short_uploaded) and "reason=invalid_api_key" in short_uploaded[1],
        f"退出码={code} 残留={[n for n, b in zip(uploaded, short_uploaded) if short_key in b] or '无'} 周边文本完整={'reason=invalid_api_key' in short_uploaded[1]}",
    )
    expect(
        "短凭证也只在副本脱敏（本地原文不动）",
        short_key in open(os.path.join(short_cwd, "screen.log"), encoding="utf-8").read(),
        "本地 screen.log 里的凭证被就地抹掉了",
    )

    # 残片表就是手写的 8 字符窗口序列（期望值在本用例里写死，不由生产函数推导）。
    windowed = "abcdefghijklmnop"
    expected_windows = [
        "abcdefgh",
        "bcdefghi",
        "cdefghij",
        "defghijk",
        "efghijkl",
        "fghijklm",
        "ghijklmn",
        "hijklmno",
        "ijklmnop",
    ]
    actual_windows = _secret_fragments(windowed)
    expect(
        "残片表等于手写的 8 字符窗口序列",
        actual_windows == expected_windows,
        f"实际={len(actual_windows)} 项 期望={len(expected_windows)} 项",
    )

    # 重复窗口去重：固定制凭证里同一 8 字符片段只入表一次，避免同一位置反复入表。
    repetitive = "abababab" * 4
    fragments_of = _secret_fragments(repetitive)
    expect(
        "重复窗口去重（同一片段只入表一次）",
        len(fragments_of) == len(set(fragments_of)),
        f"入表={len(fragments_of)} 去重后={len(set(fragments_of))}",
    )

    # 脱敏步骤本身抛错：上传目录里不得留任何原文（先复制再脱敏的旧写法会在此报红）。
    raise_dir = os.path.join(root, "redact-raise")
    os.makedirs(raise_dir, exist_ok=True)
    raise_src = os.path.join(root, "raise-src")
    os.makedirs(raise_src, exist_ok=True)
    raise_screen = os.path.join(raise_src, "screen.log")
    with open(raise_screen, "w", encoding="utf-8") as fh:
        fh.write(f"FAIL 某断言 api_key={secret}\n")
    with open(os.path.join(raise_src, "pi.stderr.log"), "w", encoding="utf-8") as fh:
        fh.write(f"Authorization: Bearer {secret}\n")

    def boom(text, s=None):
        raise OSError("模拟脱敏写盘失败")

    with (
        patch.dict(os.environ, {"OPENAI_API_KEY": secret}),
        patch.object(sys.modules[__name__], "redact_text", boom),
    ):
        raised = write_artifacts(raise_screen, os.path.join(raise_src, "pi.stderr.log"), raise_dir)
    leftovers = sorted(os.listdir(raise_dir))
    plain = [n for n in leftovers if secret in open(os.path.join(raise_dir, n), encoding="utf-8", errors="replace").read()]
    expect(
        "脱敏抛错时上传目录不留原文",
        plain == [] and raised == [],
        f"上报={raised} 落盘={leftovers} 含原文={plain}",
    )

    def read_or_empty(path: str) -> str:
        return open(path, encoding="utf-8", errors="replace").read() if os.path.isfile(path) else ""

    # 缺源分支清理旧副本时遇到「旧位置被目录占住」：IsADirectoryError 不得穿出 finish_run，
    # 只报警、继续收集后面的 pi.stderr.log，且 E2E 原始失败信息仍在。
    run_occupied = os.path.join(root, "occupied")
    run_occupied_cwd = os.path.join(run_occupied, "run")
    os.makedirs(run_occupied_cwd, exist_ok=True)
    occupied_artifacts = os.path.join(run_occupied, "artifacts")
    os.makedirs(occupied_artifacts, exist_ok=True)
    # 上一轮的 screen.log 副本位置被一个目录占住（unlink 它会抛 IsADirectoryError）。
    os.makedirs(os.path.join(occupied_artifacts, "screen.log"))
    with open(os.path.join(occupied_artifacts, "screen.log", "旧内容"), "w", encoding="utf-8") as fh:
        fh.write("上一轮塞进去的东西\n")
    # 本轮 screen.log 源缺失，但 pi.stderr.log 照常产出。
    occupied_stderr = os.path.join(run_occupied_cwd, "pi.stderr.log")
    with open(occupied_stderr, "w", encoding="utf-8") as fh:
        fh.write(f"原始失败: 脱手到网络层 api_key={secret}\n")
    warnings = io.StringIO()
    cleared: list[bool] = []
    # 变异验证锚点：这里捕获异常并判红（不抛），确保「缺源分支被挪回 try 外」时报一条 FAIL。
    try:
        with (
            patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": occupied_artifacts}),
            contextlib.redirect_stdout(warnings),
        ):
            finish_run(
                run_occupied,
                os.path.join(run_occupied_cwd, "screen.log"),
                run_occupied_cwd,
                passed=False,
                keep=True,
            )
        cleared.append(True)
    except OSError as err:
        cleared.append(False)
        warnings.seek(0)
        warnings.write(f"::warning::异常逃出 finish_run（会盖掉 E2E 原失败）: {err}\n")
    said = warnings.getvalue()
    occupied_uploaded = sorted(n for n in os.listdir(occupied_artifacts) if n != "screen.log")
    expect(
        "旧副本被目录占住时只报警、不抛，并继续收集后面的证据",
        cleared == [True]
        and occupied_uploaded == ["pi.stderr.log"]
        and "::warning::" in said
        and "排障现场已保留" in said,
        f"异常逃出={'是' if cleared != [True] else '否'} 上报={occupied_uploaded} 有告警={'::warning::' in said} 原始失败行={'排障现场已保留' in said}",
    )
    # 上传副本照旧脱敏，原始 E2E 失败信息仍在（不被收集失败盖掉）。
    occupied_copy = read_or_empty(os.path.join(occupied_artifacts, "pi.stderr.log"))
    expect(
        "目录占用时 stderr 副本仍脱敏且原始失败信息在",
        occupied_copy != "" and secret not in occupied_copy and "原始失败" in occupied_copy,
        f"副本={'有' if occupied_copy else '无'} 原文混入={secret in occupied_copy} 失败信息={'原始失败' in occupied_copy}",
    )

    # 空密钥（未配 secret 时脚本压根不跑，这里只保证脱敏路径不炸不改文本）：
    # 无凭证可遮时 `redact_text` 原样返回，日志不被误改。
    plain_text = "FAIL 演示失败\nTraceback ...\napi_key=<空>\n"
    expect(
        "空密钥时脱敏不改文本也不报错",
        redact_text(plain_text, secret="") == plain_text and redact_text(plain_text, secret=None) == plain_text,
        f"空串={redact_text(plain_text, secret='') == plain_text} None={redact_text(plain_text, secret=None) == plain_text}",
    )

    # 同源分支只是防御：nightly.yml 每次运行都新开一个证据目录（带 run_id/run_attempt），
    # 脚本的 mkdtemp / --keep 运行目录在另一棵树，正常流程永不走到同源分支。
    workflow_paths = _nightly_artifact_paths()
    e2e_artifacts_env = _nightly_env("STEWARD_E2E_ARTIFACTS")
    upload_root = os.path.join("/tmp/gha-runner-temp", "e2e-artifacts", "1001-1")
    run_dir = tempfile.mkdtemp(prefix="steward-e2e-")
    try:
        overlaps = [
            p
            for p in workflow_paths
            if os.path.commonpath([os.path.realpath(p), os.path.realpath(run_dir)]) == os.path.realpath(run_dir)
            or os.path.commonpath([os.path.realpath(p), os.path.realpath(run_dir)]) == os.path.realpath(p)
        ]
        names_ok = [os.path.basename(p) for p in workflow_paths] == list(ARTIFACT_EVIDENCE)
        under_root = [p for p in workflow_paths if os.path.dirname(p) == upload_root]
    finally:
        shutil.rmtree(run_dir, ignore_errors=True)
    expect(
        "Nightly 上传目录与运行目录互不重叠（走不到同源分支）",
        len(workflow_paths) == 2
        and names_ok
        and len(under_root) == 2
        and overlaps == []
        and e2e_artifacts_env == "${{ runner.temp }}/e2e-artifacts/${{ github.run_id }}-${{ github.run_attempt }}",
        f"上传路径={len(workflow_paths)} 项 清单吻合={names_ok} 同根={len(under_root)} 重叠={overlaps or '无'} env={e2e_artifacts_env or '缺'}",
    )

    # 两次 Nightly 运行（同一 runner.temp、不同 run_id/attempt）：新目录不得拾取上一轮的旧副本。
    first_run = _nightly_artifact_paths(run_id="1001", run_attempt="1")
    second_run = _nightly_artifact_paths(run_id="1002", run_attempt="1")
    rerun_same = _nightly_artifact_paths(run_id="1001", run_attempt="2")
    expect(
        "两次 Nightly 运行的证据目录互相独立（含重跑）",
        len(first_run) == 2
        and second_run != first_run
        and rerun_same != first_run
        and all(os.path.dirname(p) != os.path.dirname(q) for p in first_run for q in second_run)
        and all(os.path.dirname(p) != os.path.dirname(q) for p in first_run for q in rerun_same),
        f"首轮目录={len(set(os.path.dirname(p) for p in first_run))} 次轮={os.path.dirname(second_run[0]) if second_run else '缺'} 重跑={os.path.dirname(rerun_same[0]) if rerun_same else '缺'}",
    )
    # 真正的隔离：上一轮目录里留两份旧副本（含 `.part`），本轮在另一目录跑收尾，
    # 不得把旧内容当本轮证据，旧目录也不得被本轮改写。
    iso_root = os.path.join(root, "runs")
    iso_run1 = os.path.join(iso_root, "artifacts-1001-1")
    iso_run2 = os.path.join(iso_root, "artifacts-1002-1")
    os.makedirs(iso_run1, exist_ok=True)
    for stub in ("screen.log", "pi.stderr.log.part"):
        with open(os.path.join(iso_run1, stub), "w", encoding="utf-8") as fh:
            fh.write(f"上一轮旧副本 api_key={secret}\n")
    iso_run1_before = sorted(os.listdir(iso_run1))
    iso_cwd = os.path.join(iso_root, "run")
    os.makedirs(iso_cwd, exist_ok=True)
    with open(os.path.join(iso_cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
        fh.write(f"本轮失败 api_key={secret}\n")
    with (
        patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": iso_run2}),
        contextlib.redirect_stdout(io.StringIO()),
    ):
        finish_run(iso_root, os.path.join(iso_cwd, "screen.log"), iso_cwd, passed=False, keep=True)
    iso_fresh = sorted(os.listdir(iso_run2)) if os.path.isdir(iso_run2) else []
    iso_fresh_body = read_or_empty(os.path.join(iso_run2, "pi.stderr.log")) if iso_fresh else ""
    expect(
        "两次合成 Nightly 运行各自独立、新目录不拾取旧副本",
        iso_fresh == ["pi.stderr.log"]
        and "本轮失败" in iso_fresh_body
        and secret not in iso_fresh_body
        and sorted(os.listdir(iso_run1)) == iso_run1_before,
        f"新目录={iso_fresh} 本轮内容={'在' if '本轮失败' in iso_fresh_body else '缺'} 上轮目录变动={sorted(os.listdir(iso_run1)) != iso_run1_before}",
    )

    # 源本轮没产出：上一轮遗留的副本必须清掉，不能当本轮证据上传（整条收尾路径，不单测 helper）。
    stale_root = os.path.join(root, "stale")
    stale_cwd = os.path.join(stale_root, "run")
    os.makedirs(stale_cwd, exist_ok=True)
    stale_artifacts = os.path.join(stale_root, "artifacts")
    os.makedirs(stale_artifacts, exist_ok=True)
    stale_screen = os.path.join(stale_artifacts, "screen.log")
    with open(stale_screen, "w", encoding="utf-8") as fh:
        fh.write(f"上一轮的旧现场 api_key={secret}\n")
    with open(f"{stale_screen}.part", "w", encoding="utf-8") as fh:
        fh.write("半个旧副本\n")
    # 本轮一个证据都没产出（源文件根本不存在）。
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": stale_artifacts}):
        finish_run(stale_root, os.path.join(stale_cwd, "screen.log"), stale_cwd, passed=False, keep=True)
    leftovers = sorted(os.listdir(stale_artifacts))
    expect(
        "源缺失时清掉遗留的上传副本",
        leftovers == [] and not os.path.exists(os.path.join(stale_cwd, "pi.stderr.log")),
        f"遗留={leftovers or '无'}",
    )

    # 源与上传目标同路径：绝不就地改写，只保留本地原日志并明确报告不上传。
    same_dir = os.path.join(root, "same-path")
    os.makedirs(same_dir, exist_ok=True)
    same_log = os.path.join(same_dir, "screen.log")
    with open(same_log, "w", encoding="utf-8") as fh:
        fh.write(f"本地原日志 api_key={secret}\n")
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": same_dir}):
        written = write_artifacts(same_log, os.path.join(root, "nowhere", "pi.stderr.log"), same_dir)
    same_after = read_or_empty(same_log)
    expect(
        "同源同目标时保留本地原日志且不上传",
        written == [] and f"api_key={secret}" in same_after,
        f"上报={written} 现场被改写={'是' if f'api_key={secret}' not in same_after else '否'}",
    )

    # 软链别名：上传目录是运行目录的软链时，两条路径 abspath 不同但指向同一份原始日志。
    # 旧实现按 abspath 判同源会把本地现场当「旧副本」删掉，必须按 realpath/samefile 认出来。
    alias_run = os.path.join(root, "alias", "run")
    os.makedirs(alias_run, exist_ok=True)
    alias_screen = os.path.join(alias_run, "screen.log")
    with open(alias_screen, "w", encoding="utf-8") as fh:
        fh.write(f"FAIL 真实现场 api_key={secret}\n")
    alias_artifacts = os.path.join(root, "alias", "artifacts")
    os.symlink(alias_run, alias_artifacts, target_is_directory=True)
    alias_before = os.path.getsize(alias_screen), hashlib.sha256(open(alias_screen, "rb").read()).hexdigest()
    alias_raised: list[bool] = []
    try:
        with (
            patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": alias_artifacts}),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            finish_run(os.path.join(root, "alias"), alias_screen, alias_run, passed=False, keep=True)
        alias_raised.append(True)
    except OSError:
        alias_raised.append(False)
    # 变异锚点：旧「abspath 判同源」实现会把现场当旧副本删掉，这里不能直接抛 Traceback。
    alias_exists = os.path.isfile(alias_screen)
    alias_after = (
        (os.path.getsize(alias_screen), hashlib.sha256(open(alias_screen, "rb").read()).hexdigest())
        if alias_exists
        else (0, "")
    )
    alias_files = sorted(os.listdir(alias_run))
    expect(
        "上传目录是运行目录软链时原始证据逐字节不变",
        alias_raised == [True]
        and os.path.islink(alias_artifacts)
        and alias_exists
        and alias_after == alias_before,
        f"异常={'无' if alias_raised == [True] else '有'} 软链={'在' if os.path.islink(alias_artifacts) else '没了'} 现场={'在' if alias_exists else '被删'} 字节一致={alias_after == alias_before} 目录={alias_files}",
    )

    # 探针自身崩溃（Traceback）同样按失败保留现场，而不是把目录连带证据一起丢掉。
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_CLEANUP": "1"}):
        try:
            run("crash", failing, drive_impl=lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
        except RuntimeError:
            pass
        else:
            raise AssertionError("drive 抛错时 main() 必须继续上抛")
    expect(
        "崩溃时也保留运行目录",
        os.path.isdir(os.path.join(root, "crash")),
        f"base={'在' if os.path.isdir(os.path.join(root, 'crash')) else '没了'}",
    )

    # 脱敏落盘中途 I/O 失败：只报警、不抛（不掩盖 E2E 原始失败），且不留原文。
    # 造一个「artifacts 路径被普通文件占住」的现场：目录建不出来，写入必然失败。
    broken = os.path.join(root, "broken-artifacts")
    with open(broken, "w", encoding="utf-8") as fh:
        fh.write("occupied\n")
    crash_cwd = os.path.join(root, "crash", os.listdir(os.path.join(root, "crash"))[0])
    crash_screen = os.path.join(crash_cwd, "screen.log")
    raw_before = open(crash_screen, encoding="utf-8").read() if os.path.isfile(crash_screen) else ""
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": broken}):
        try:
            finish_run(os.path.join(root, "crash"), crash_screen, crash_cwd, passed=False, keep=False)
        except OSError:
            raise AssertionError("收集失败不得抛给上游（会掩盖 E2E 的原始失败）")
    stray = secret in open(broken, encoding="utf-8").read()
    untouched = not os.path.isfile(crash_screen) or open(crash_screen, encoding="utf-8").read() == raw_before
    expect(
        "收集失败不掩盖原始失败且不上传原文",
        not stray and untouched,
        f"原文混进上传路径={stray} 本地现场被改写={not untouched}",
    )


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
            "      sed -i 's/\"pending\"/\"approved\"/' \"$cwd/.pi/steward/teams/default/approval.json\"\n"
            "      printf '%s' '{\"members\":{\"小满\":{\"name\":\"小满\",\"codename\":\"小满\",\"role\":\"worker\",\"status\":\"idle\",\"hireRequestId\":\"hire-test\"}}}' > \"$cwd/.pi/steward/teams/default/team.json\"\n"
            "    fi ;;\n"
            "  has-session) ;;\n"
            "esac\n"
            "exit 0\n"
        )
    os.chmod(fake_tmux, 0o755)

    def reset() -> None:
        os.makedirs(os.path.join(cwd, ".pi/steward/teams/default"), exist_ok=True)
        with open(os.path.join(state, "cwd-path"), "w", encoding="utf-8") as fh:
            fh.write(cwd)
        with open(os.path.join(cwd, ".pi/steward/teams/default/approval.json"), "w", encoding="utf-8") as fh:
            fh.write('{"id":"hire-test","status":"pending","members":[{"name":"小满"}]}')
        with open(os.path.join(cwd, ".pi/steward/teams/default/team.json"), "w", encoding="utf-8") as fh:
            fh.write('{"members":{}}')
        with open(os.path.join(cwd, ".pi/steward/teams/default/tasks.json"), "w", encoding="utf-8") as fh:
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
    members = json.loads(open(os.path.join(cwd, ".pi/steward/teams/default/team.json"), encoding="utf-8").read())["members"]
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


# nightly 上传的证据清单：只有这两份（合成夹具的屏幕快照与 Pi stderr），
# 凭证、会话账本、team.json 一律不拷进 artifact 目录。
ARTIFACT_EVIDENCE = ("screen.log", "pi.stderr.log")

# nightly.yml 里上传步骤的固定证据清单：脚本侧读回来做「上传目录与运行目录互不重叠」的断言。
NIGHTLY_WORKFLOW = os.path.join(REPO, ".github", "workflows", "nightly.yml")


def _nightly_env(name: str) -> str:
    """读 nightly.yml E2E 步骤里某个 env 的表达式原文（找不到返回空串）。"""
    with open(NIGHTLY_WORKFLOW, encoding="utf-8") as fh:
        lines = fh.read().split("\n")
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(f"{name}:"):
            return stripped.split(":", 1)[1].strip()
    return ""


def _nightly_artifact_paths(
    runner_temp: str = "/tmp/gha-runner-temp", run_id: str = "1001", run_attempt: str = "1"
) -> list[str]:
    """从 nightly.yml 上传步骤的 `path:` 块里提取证据清单（把 runner.temp 与 run 相关的表达式换成给定值）。"""
    with open(NIGHTLY_WORKFLOW, encoding="utf-8") as fh:
        lines = fh.read().split("\n")
    in_upload = False
    found: list[str] = []
    indent = -1
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("uses: actions/upload-artifact"):
            in_upload = True
            continue
        if not in_upload:
            continue
        if indent < 0:
            if stripped == "path: |":
                indent = len(line) - len(line.lstrip())
            continue
        # `path:` 块只含比键更深缩进的行，遇到第一行等/更浅缩进就结束。
        if not stripped:
            continue
        if len(line) - len(line.lstrip()) <= indent:
            break
        found.append(
            stripped.replace("${{ runner.temp }}", runner_temp)
            .replace("${{ github.run_id }}", run_id)
            .replace("${{ github.run_attempt }}", run_attempt)
        )
    return found


# 终端把长凭证折行时只是插入换行，有的视图还会在续行前补 `│`/`─` 之类框线；
# 归一化时把这些「拼接字符」和续行前的行首空格删掉，碎片才能重新拼回完整密钥再匹配。
WRAP_JOIN_CHARS = "\r\n\u2500\u2501\u2502\u2503\u2570\u256d\u2571\u2572"
# 残片窗口长度：任意 ≥8 字符的折行残片必含一个 8 字符滑动窗口，扫这一档足够。
FRAGMENT_MIN = 8
REDACTED = "[redacted]"


def _compact_for_match(text: str) -> tuple[str, list[int]]:
    """删掉折行拼接字符（换行、框线、其后的行首空格），返回 (紧凑串, 每个字符在原文中的下标)。"""
    parts: list[str] = []
    indices: list[int] = []
    strip_leading_space = False
    for i, ch in enumerate(text):
        if ch in WRAP_JOIN_CHARS:
            strip_leading_space = True
            continue
        if strip_leading_space and ch == " ":
            continue
        strip_leading_space = False
        parts.append(ch)
        indices.append(i)
    return "".join(parts), indices


def _secret_fragments(secret: str) -> list[str]:
    """密钥的 8 字符滑动窗口；重复窗口去重（固定制凭证的同一片段只入表一次）。"""
    if len(secret) < FRAGMENT_MIN:
        return [secret]
    return list(dict.fromkeys(secret[i : i + FRAGMENT_MIN] for i in range(len(secret) - FRAGMENT_MIN + 1)))


def redact_text(text: str, secret: str | None = None) -> str:
    """把模型凭证原文从文本里抹掉，含被折行拆成多段的碎片。

    先把折行拼接字符剔掉得到紧凑串，在其中逐一查找凭证的 8 字符滑动窗口；
    命中区间（含被剔掉的那几个拼接字符）合并后整段替换为 `[redacted]`，
    其余日志（含正常报错文本）原样保留。不匹配完整密钥，短凭证按整串匹配。
    """
    secret = os.environ.get("OPENAI_API_KEY") if secret is None else secret
    if not secret:
        return text
    compact, indices = _compact_for_match(text)
    spans: list[tuple[int, int]] = []
    for fragment in _secret_fragments(secret):
        cursor = 0
        while (hit := compact.find(fragment, cursor)) >= 0:
            spans.append((indices[hit], indices[hit + len(fragment) - 1] + 1))
            cursor = hit + 1
    if not spans:
        return text
    merged: list[tuple[int, int]] = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    out: list[str] = []
    prev = 0
    for start, end in merged:
        out.append(text[prev:start])
        out.append(REDACTED)
        prev = end
    out.append(text[prev:])
    return "".join(out)


def _same_file(a: str, b: str) -> bool:
    """两个路径是否指向同一份文件/同一位置。

    先比对 `realpath`（消解软链别名：上传目录是运行目录的软链时，两条路径拼回来是同一份
    原始日志），文件都存在时再叠一层 `samefile`（消解硬链等）。单看 `abspath` 会把软链
    当成两份不同文件，进而把本地现场当「旧副本」删掉。
    """
    if os.path.realpath(a) == os.path.realpath(b):
        return True
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def _discard_stale(dst: str) -> bool:
    """删掉上一轮遗留的上传副本（含 `.part` 残片），返回是否真的删掉了至少一个。

    只忽略「本来就不存在」这一类；旧副本位置被目录占住等其余 OSError 向上报，
    由调用方的逐文件 `try/except OSError` 处理（不静默当作「已清理」）。
    """
    removed = False
    for path in (dst, f"{dst}.part"):
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
            removed = True
    return removed


def write_artifacts(screen: str, stderr_log: str, artifacts: str) -> list[str]:
    """把屏幕快照与 Pi stderr 的**脱敏副本**写进 artifact 目录，返回实际写出的路径。

    先读进内存、脱敏后才落盘：任何一步 I/O 失败都不会把未脱敏的原文留在上传目录
    （原先先 copyfile 再就地脱敏，脱敏写失败时原文已经躺在待上传目录里）。
    源本轮没产出时清掉上一轮的旧副本，不留过期现场。
    同源分支只是防御性兜底：源与本轮目标解析后是同一份文件（含软链别名）时不碰它，
    只把该文件排除出返回列表、原文件一字不改；Nightly 的每次上传目录都是新开的，与
    `mkdtemp`（或 `--keep`）的运行目录互不重叠，正常流程走不到这里。
    收集是尽力而为：逐文件的任何 I/O 失败（含清理旧副本时遇到目录占用）只报警、不抛，
    免得掩盖 E2E 本身的失败，也免得一个文件出错就跳过后面还没收集的证据。
    """
    written: list[str] = []
    sources = {"screen.log": screen, "pi.stderr.log": stderr_log}
    try:
        os.makedirs(artifacts, exist_ok=True)
    except OSError as err:
        print(f"::warning::artifact 目录不可用（{err}）；不上传任何证据")
        return written
    for name in ARTIFACT_EVIDENCE:
        src = sources[name]
        dst = os.path.join(artifacts, name)
        tmp = f"{dst}.part"
        # 防御性兜底：源与本轮要写的目标实际上是同一份文件时绝不脱敏、绝不清理，
        # 只把该文件排除出返回列表（不上传），原文件一个字都不改。判定用 `_same_file`
        # （realpath + samefile）：上传目录是运行目录的软链时 abspath 看不出来，
        # 会通过软链把本地原始证据删掉。
        # Nightly 的上传目录每次运行都是新开的（nightly.yml 带 `github.run_id`/`run_attempt`），
        # 运行目录是 `mkdtemp`（或 `--keep`）另开的树，两者互不重叠 ⇒ 正常流程走不到这条分支。
        if _same_file(src, dst):
            print(f"::warning::证据 {name} 与上传目标同路径；保留本地原日志，不上传该文件")
            continue
        try:
            # 本轮没产出该文件：不能留着上一轮的副本当本轮证据上传。
            if not os.path.isfile(src):
                stale = _discard_stale(dst)
                print(
                    f"::warning::证据 {name} 本轮未生成（{src}）；{'已清理遗留副本' if stale else '无遗留副本'}，不上传"
                )
                continue
            # 先清掉上一次可能残留的同名副本，免得本次失败时把旧原文留在待上传目录。
            _discard_stale(dst)
            with open(src, encoding="utf-8", errors="replace") as fh:
                safe = redact_text(fh.read())
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(safe)
            os.replace(tmp, dst)
        except OSError as err:
            # 清理旧副本也可能失败（例如旧位置被目录占住 → IsADirectoryError）：
            # 一并落在这里，只报警并继续收集下一个文件。
            print(f"::warning::证据 {name} 未能收集进 artifact 目录（{err}）；不上传未脱敏原文")
            continue
        finally:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
        written.append(dst)
    return written


def finish_run(base: str, screen: str, cwd: str, passed: bool, keep: bool) -> None:
    """收尾：失败就地保留现场并打印可上传路径；成功才按 `STEWARD_E2E_CLEANUP=1` 清理。

    `--keep` 是用户指定的目录，任何情况下都不删。清理只在成功后做，避免断言失败时
    把 screen.log 与 pi.stderr.log 这条唯一证据连同运行目录一起 rmtree 掉。
    本地原始日志始终不动；设了 `STEWARD_E2E_ARTIFACTS` 时另行写出脱敏副本供上传。
    """
    if not passed:
        stderr_log = os.path.join(cwd, "pi.stderr.log")
        artifacts = os.environ.get("STEWARD_E2E_ARTIFACTS")
        exposed: list[str] = [screen, stderr_log]
        if artifacts:
            exposed = write_artifacts(screen, stderr_log, artifacts)
        print()
        print(f"排障现场已保留: {base}")
        for path in exposed:
            print(f"证据: {path}")
        return
    if not keep and os.environ.get("STEWARD_E2E_CLEANUP") == "1":
        shutil.rmtree(base, ignore_errors=True)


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
    ap.add_argument(
        "--lang",
        choices=("zh", "en"),
        default="zh",
        help="把运行目录的项目级配置钉成该界面语言（默认 zh；真实默认 en 由 --lang en 覆盖）",
    )
    args = ap.parse_args()

    if args.selfcheck:
        return selfcheck()

    global E2E_LANG
    E2E_LANG = args.lang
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
    try:
        snapshots = drive(cwd, screen, session_dir, args.budget, args.busy_budget)
        snapshots["base_readme_path"] = base_readme
        snapshots["base_readme_sha"] = base_sha
        results = check(cwd, session_dir, snapshots)
        print()
        # 结果处理与通过判定也在这同一个保护块里：`results` 不可遍历、或某一条不是三元组
        # 而在打印解包时报错，异常若冒到 try 外，`finish_run` 就被整段跳过—本地原始
        # screen.log / pi.stderr.log 虽因没走到清理分支而仍在原地，却没人打印「排障现场
        # 已保留」，也没有任何可下载的脱敏副本，Nightly 只能看到一条无证据的 Traceback。
        items = list(results)
        for name, ok, detail in items:
            print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")
        passed = all(ok for _, ok, _ in items) if items else False
    except BaseException:
        # 探针自己崩溃（或结果处理阶段抛错）时同样按失败收尾：就地保留现场并把脱敏
        # 副本复制进 artifact 目录，然后照旧上抛，原始 Traceback 仍可见。
        finish_run(base, screen, cwd, passed=False, keep=bool(args.keep))
        raise

    # 一条断言都没执行时 `all([])` 恒为 True：旧实现会判绿、退出 0 并按成功清理，
    # 把唯一的失败现场连目录一起删掉，Nightly 也就没有证据可上传。
    # 空结果本身说明探针失效（判据被替身或短路掉），必须按失败处理并保留现场。
    if not items:
        print("FAIL  一条断言都没有执行：探针判据缺失，按失败处理（不清理现场）")
        finish_run(base, screen, cwd, passed=False, keep=bool(args.keep))
        return 1

    finish_run(base, screen, cwd, passed, keep=bool(args.keep))

    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
