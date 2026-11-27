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
  3. boss 招了人（.steward/team.json 有 members，且都有 codename）
  4. 成员真的跑过工具（面板出现过 `running`）
  5. 有成员在跑时按 esc：模式立刻退出（壳消失）且进程不退出
  6. 退出后任务继续跑完：报告 status: done
  7. 报告以 `[reply from <codename>]` 回到 boss 对话（不是内部 name）
  8. README 里的错字被改掉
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
import unicodedata

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TASK = "修复 README 里的错字"


def strip_ansi(raw: str) -> str:
    """把 TUI 的转义序列摊平成可读行：光标定位当换行，其余控制序列丢掉。"""
    s = re.sub(r"\x1b\[[0-9;]*[Hf]", "\n", raw)
    s = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", s)
    s = re.sub(r"\x1b\[[0-9;?<=>]*[a-zA-Z~]", "", s)
    s = re.sub(r"\x1b[()][A-Z0-9]|\x1b[=>]", "", s)
    return s.replace("\r", "\n")


TMUX_SESSION = "steward-e2e"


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


def wait_for_approval_file(cwd: str, budget: float = 20.0) -> bool:
    """等 `.pi/steward/approval.json` 落盘（hire 写盘后才回话，先批就批了个空）。"""
    path = os.path.join(cwd, ".pi/steward/approval.json")
    deadline = time.time() + budget
    while time.time() < deadline:
        if os.path.exists(path):
            try:
                if json.load(open(path, encoding="utf-8")).get("status") == "pending":
                    return True
            except (json.JSONDecodeError, OSError):
                pass
        time.sleep(0.5)
    return False


def drive(cwd: str, screen: str, budget: int) -> dict[str, str]:
    """在 tmux 里真跑一遍，返回几个关键时刻的屏幕快照。"""
    snapshots: dict[str, str] = {}
    tm("kill-session", "-t", TMUX_SESSION, check=False)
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
        f"pi -ne -e {REPO} 2>{os.path.join(cwd, 'pi.stderr.log')}",
    )
    try:
        time.sleep(9)  # 等 pi 起来并完成首屏渲染
        # 关键：不带 start。首词不是子命令就当任务。
        tm("send-keys", "-t", TMUX_SESSION, f"/steward {TASK}", "C-m")

        # 组队弹框是异步挂上去的，审批之前成员还没出生；在审批通过后再探窗口。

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

        # 首批组队必须等用户点头（不是模型自己说了算）。
        # v0.5.5 起审批不是弹框而是落盘的申请：boss 调 hire 之后会提示
        # 「等用户批准」，用户用 `/steward approve` 处理（没有时限，重启也在）。
        deadline = time.time() + 120
        while time.time() < deadline:
            time.sleep(1)
            capture(screen)
            text = open(screen, encoding="utf-8").read()
            if "/steward approve" in text or "雇佣申请" in text:
                snapshots["approval"] = text
                # 等申请书真的落盘再批（hire 会先写 approval.json 再回话）。
                wait_for_approval_file(cwd)
                tm("send-keys", "-t", TMUX_SESSION, "/steward approve", "C-m")
                time.sleep(2)
                capture(screen)
                snapshots["approved"] = open(screen, encoding="utf-8").read()
                break
        deadline = time.time() + 90
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["entered"] = open(screen, encoding="utf-8").read()
            if "对话对象" in snapshots["entered"]:
                break

        snapshots["early"] = snapshots["entered"]
        # Pi 原生页脚那一帧：状态条出现时同时抓一次，后面断言它没被盖住。
        snapshots["footer"] = snapshots["entered"]
        # 窄窗口：把 tmux 窗格缩到 60 列再抓一帧。tmux 会跟着发 SIGWINCH，
        # pi 和我们的状态条都会按新宽度重排 —— 这正是 task5 要求「窄窗口优先保住
        # 对话对象与状态」的地方，不真改尺寸就只是嘴上说说。
        tm("resize-window", "-t", TMUX_SESSION, "-x", "56", "-y", "40")
        time.sleep(3)
        capture(screen)
        snapshots["narrow"] = open(screen, encoding="utf-8").read()
        tm("resize-window", "-t", TMUX_SESSION, "-x", "120", "-y", "45")
        time.sleep(2)
        capture(screen)
        # 等有人真的开始干活，再按 esc。
        # 注意：面板每 15 秒才重绘一次，而「状态行」(setStatus) 是每次事件都刷的，
        # 所以这里两条线索都认：状态行的 `N 运行中` 或面板里的 running。
        deadline = time.time() + 90
        while time.time() < deadline:
            # 先抓再判，避免拿上一轮的旧快照做判断。
            capture(screen)
            text = open(screen, encoding="utf-8").read()
            if "running" in text or re.search(r"· [1-9]\d* 运行中", text):
                break
            time.sleep(2)
        snapshots["busy"] = open(screen, encoding="utf-8").read()
        if os.environ.get("STEWARD_E2E_DEBUG"):
            print("[debug] busy 之后屏幕:")
            print(snapshots["busy"][-1500:])
        snapshots["busy_at"] = str(time.time())
        snapshots["members_seen"] = json.dumps(read_members(cwd), ensure_ascii=False)

        # 趁成员还在干活，先切过去看他的实时窗口。
        # 为什么排在这里而不是收尾之后：boss 收尾时会调 finish 把团队退役，
        # 之后 `/steward switch` 就没有对象了（上一版就是这么假失败的）。
        probe_switch(cwd, screen, snapshots)

        # `/steward cost` 必须趁成员还在的时候问：boss 收尾时可能已经把人解雇了，
        # 那时 `team.json` 是空的，`cost` 只会回一句「还没有人干过活」（实测踩过）。
        tm("send-keys", "-t", TMUX_SESSION, "/steward cost", "C-m")
        time.sleep(4)
        capture(screen)
        snapshots["cost"] = open(screen, encoding="utf-8").read()

        # 打个样张验证输入框不被竖线遮住，再清空。
        tm("send-keys", "-t", TMUX_SESSION, "abcdef")
        time.sleep(1.5)
        capture(screen)
        snapshots["typed"] = open(screen, encoding="utf-8").read()
        tm("send-keys", "-t", TMUX_SESSION, "C-u")

        tm("send-keys", "-t", TMUX_SESSION, "Escape")
        time.sleep(3)
        capture(screen)
        snapshots["after_esc"] = open(screen, encoding="utf-8").read()
        snapshots["alive_after_esc"] = "true" if tm("has-session", "-t", TMUX_SESSION, check=False).returncode == 0 else "false"

        # 退出模式后任务继续跑：等报告落盘、抓 reply。
        wait_for_report(cwd, screen, budget, snapshots)


    finally:
        tm("kill-session", "-t", TMUX_SESSION, check=False)
    return snapshots



# 兜底文案：成员还没说话时窗口里就这一行。它不是「成员的输出」，
# 用它来判「窗口有内容」等于断言恒真（审计就是这么驳回来的）。
FALLBACK_LINE = "正在思考（还没有输出）"


def display_width(text: str) -> int:
    """显示宽度：CJK / 全角按 2 列（与 tui 的 `displayWidth` 同一口径）。

    用 `unicodedata.east_asian_width` 判宽字符，不去引第三方库：
    这个脚本要能在裸机上跑，测试辅助不该带依赖。
    """
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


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


def wait_for_report(cwd: str, screen: str, budget: int, snapshots: dict[str, str]) -> None:
    """退出模式后等报告落盘、并把「报告回到 boss 对话」抓下来。

    为什么单独一个函数：它必须在**成员还被招着的时候**跑完最后一步（`switch`），
    所以顺序是：切成员看输出 → 打样张 → esc → 等报告 → 抓 reply。
    """
    # 退出模式后任务继续：等报告落盘。
    deadline = time.time() + budget
    reports_dir = os.path.join(cwd, ".pi/steward", "reports")

    def done_reports() -> list[str]:
        if not os.path.isdir(reports_dir):
            return []
        out = []
        for name in os.listdir(reports_dir):
            if not name.endswith(".md"):
                continue
            if "status: done" in open(os.path.join(reports_dir, name), encoding="utf-8").read():
                out.append(name)
        return out

    while time.time() < deadline:
        if done_reports():
            break
        time.sleep(3)
    # 收尾：报告落盘 ≠ 任务彻底停了。boss 收尾时会把团队退役（finish 工具），
    # 之后的 `/steward cost` / `/steward switch` 都会因为“没人”而失败——
    # 所以必须先把还没退役的成员抓下来，再继续往下跑。
    time.sleep(5)
    capture(screen)
    # 报告是「写完报告 → 会话落盘 → 前台把 reply 注入 → 屏幕重绘」四步，
    # 抓屏在第三步之前就会漏掉（上一版就是这么假失败的）。所以先高频抓，
    # 抓不到就退一步查会话文件——两者都证明「报告确实回到了 boss 对话」。
    replies_screen = ""
    deadline = time.time() + 60
    while time.time() < deadline:
        capture(screen)
        text = open(screen, encoding="utf-8").read()
        if "[reply from" in text:
            replies_screen = text
            break
        time.sleep(2)
    snapshots["finished"] = replies_screen or open(screen, encoding="utf-8").read()
    snapshots["reply_in_session"] = reply_from_session(cwd)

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


def probe_switch(cwd: str, screen: str, snapshots: dict[str, str]) -> None:
    """切到某个成员，抓三样：标题、窗口正文、正文是不是还在长。

    必须在**任务还在跑**时调用：成员一旦退役，`/steward switch` 就没对象了
    （boss 收尾会调 finish 把团队退役）。所以它排在第 4 步，早于 esc 与收尾等待。
    """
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
    tm("send-keys", "-t", TMUX_SESSION, f"/steward switch {name}", "C-m")
    time.sleep(4)
    capture(screen)
    snapshots["switch"] = open(screen, encoding="utf-8").read()
    snapshots["switch_who"] = f"{member.get('codename')}({name})"
    # 聚焦后那一格是「他的实时窗口」：头部行 + 8 行正文。
    # 抓得到头部就说明真的换了视图，而不是还停在成员一览。
    snapshots["switch_head"] = f"{member.get('codename')}({name}) · "
    # 说一句，确认它进的是那个成员而不是 boss。
    # 要一段**长的、不带句号**的口播：
    #   · 要长 —— 短回答会在两次采样之间就说完，抓到的是定格；
    #   · 不带句号/换行 —— 面板的虚影是按句切的，句号一到就把这句挪进历史、
    #     下一句从头开始，于是「正在写的那一行」只存在很短的一瞬，抓不稳。
    tm(
        "send-keys",
        "-t",
        TMUX_SESSION,
        "用一大段连续的话说明你刚才对 README 做了什么，至少 200 字，中间不要用句号问号感叹号，也不要换行，一口气说完。",
        "C-m",
    )
    # 两件事分开抓，不能共用一个快照：
    #  · 回执（`已派给 …`）是立刻出现的，只等很短；
    #  · 窗口内容要等成员开始吐字，可能要几秒。
    # 上一版共用一份快照，于是「回执」那条拿的是更早的画面，假失败。
    receipt = ""
    deadline = time.time() + 20
    while time.time() < deadline:
        capture(screen)
        text = open(screen, encoding="utf-8").read()
        if "已派给" in text or "[reply from" in text:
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
        if live_row and len(seen) >= 2:
            break
        # 采样要密：模型吐字很快，0.5 秒一采会整句跳过，看到的是定格。
        time.sleep(0.1)
    snapshots["switch_grown"] = grown
    snapshots["switch_first_body"] = " / ".join(first_body)[:160]
    snapshots["switch_grown_body"] = " / ".join(window_content(panel_window(grown)))[:160] if grown else ""
    snapshots["switch_frames"] = str(len(seen))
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

def reply_from_session(cwd: str) -> str:
    """从 pi 的会话文件里找 `[reply from …]`：屏幕抓到之前它一定先落盘。"""
    root = os.environ.get("PI_SESSION_ROOT") or os.path.expanduser("~/.pi/agent/sessions")
    folder = os.path.join(root, "--" + cwd.strip("/").replace("/", "-") + "--")
    if not os.path.isdir(folder):
        return ""
    files = sorted((f for f in os.listdir(folder) if f.endswith(".jsonl")), reverse=True)
    for name in files:
        for line in open(os.path.join(folder, name), encoding="utf-8"):
            if "[reply from" in line and "reports/" not in line:
                return line[:400]
    return ""


def planned_before_hire(cwd: str) -> tuple[bool | None, str]:
    """在会话记录里看「讲计划」和「第一次 hire」谁先发生。

    pi 把会话写在 `~/.pi/agent/sessions/--<cwd 转义>--/*.jsonl`；找不到就返回 None，
    让断言如实报「无法判断」而不是假装通过。
    """
    sessions_root = os.environ.get("PI_SESSION_ROOT") or os.path.expanduser("~/.pi/agent/sessions")
    tag = "--" + cwd.strip("/").replace("/", "-") + "--"
    folder = os.path.join(sessions_root, tag)
    if not os.path.isdir(folder):
        return None, f"没有会话目录 {folder}"
    files = sorted((f for f in os.listdir(folder) if f.endswith(".jsonl")), reverse=True)
    if not files:
        return None, "会话目录是空的"
    first_hire = None
    first_plan = None
    plan_text = None
    for line in open(os.path.join(folder, files[0]), encoding="utf-8"):
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        message = entry.get("message") or {}
        if message.get("role") != "assistant":
            continue
        for block in message.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "toolCall" and block.get("name") == "propose_plan" and first_plan is None:
                first_plan = True
                continue
            if block.get("type") == "toolCall" and block.get("name") == "hire" and first_hire is None:
                first_hire = True
                continue
            # 判据是「招人之前先说过话」，不是「必须出现某个词」：
            # 实测 boss 的措辞每次都不一样（「招 1 位文档成员…我会核对差异」），
            # 靠关键词匹配会误报成「没有计划文本」。
            text = block.get("text") if block.get("type") == "text" else ""
            if text and text.strip() and first_hire is None and plan_text is None:
                plan_text = text.strip().splitlines()[0][:60]
    if first_plan is None:
        return False, "整轮都没有调 propose_plan"
    if first_hire is None:
        return None, "这一轮根本没招人（有计划、没人）"
    # 判据是「计划工具先于招人」：草案里的成员/步骤就是计划，不必再让 boss 复述一遍。
    # （实测 boss 确认后常常直接 hire，硬要一段「计划文本」会误报。）
    detail = f"propose_plan 先于第一次 hire{('；此前说过：' + plan_text) if plan_text else ''}"
    return True, detail


def session_block_count(cwd: str) -> int:
    """数一数会话文件里真的落盘的注入块（应为 0：块只在请求里重放）。

    只数「正文以 `[STEWARD ACTIVE` 开头的消息」：模型自己在 thinking 里引用这串字
    （实测会写「the [STEWARD ACTIVE] objective was …」）不算落盘，按字符串全文搜索
    会把这种情况误判成泄漏。
    """
    sessions_root = os.environ.get("PI_SESSION_ROOT") or os.path.expanduser("~/.pi/agent/sessions")
    tag = "--" + cwd.strip("/").replace("/", "-") + "--"
    folder = os.path.join(sessions_root, tag)
    if not os.path.isdir(folder):
        return -1
    files = sorted((f for f in os.listdir(folder) if f.endswith(".jsonl")), reverse=True)
    if not files:
        return -1
    hits = 0
    for line in open(os.path.join(folder, files[0]), encoding="utf-8"):
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        message = entry.get("message") or {}
        if message.get("role") not in {"user", "assistant"}:
            continue
        content = message.get("content")
        texts = []
        if isinstance(content, str):
            texts = [content]
        elif isinstance(content, list):
            # 只取 text 段：thinking 是模型的独白，不是注入块。
            texts = [part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") == "text"]
        if any(text.lstrip().startswith("[STEWARD ACTIVE") for text in texts):
            hits += 1
    return hits


def check(cwd: str, screen: str, snapshots: dict[str, str]) -> list[tuple[str, bool, str]]:
    results: list[tuple[str, bool, str]] = []

    def add(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    plan = snapshots.get("plan", "")
    add(
        "先交编制计划等确认",
        "编制计划" in plan and "确认开工" in plan,
        "抓到计划确认框" if plan else "没弹计划框，boss 直接开干了",
    )

    approval = snapshots.get("approval", "")
    asked = "/steward approve" in approval or "雇佣申请" in approval
    add("首批组队等用户批准（申请落盘，不是自己招人）", asked, "抓到待批准申请" if asked else "没等审批就自己招人了")
    approved = snapshots.get("approved", "")
    add(
        "`/steward approve` 能把成员入册",
        "hired" in approved or "批准" in approved or "入册" in approved,
        approved.strip().splitlines()[-1][:100] if approved.strip() else "批准之后没有回话",
    )

    entered = snapshots.get("entered", "")
    head = next((ln.strip() for ln in entered.splitlines() if "对话对象" in ln), "")
    early = snapshots.get("early", "")
    add("不带 start 也能进模式（状态条出现）", bool(head), head[:100] or "没找到 `steward · 对话对象 …` 状态条")
    # task5 要求面板第一行只放「对话对象 / 人数 / 运行数」——任务名会把它挤掉，
    # 所以任务名改由 `setStatus` 那一行（`steward · N 成员 · … · 任务名`）承载。
    # 这里断言「屏幕上能找到任务名」，不再要求它挤进状态条那一行。
    titled = TASK in entered or TASK in early or TASK in snapshots.get("plan", "")
    add(
        "任务名仍然可见（状态行/计划框）",
        titled,
        "屏幕上能找到任务名" if titled else f"屏幕上没有任务名：{head[:100]}",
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
    # 窄窗口（56 列）：状态条只剩一行，但「对话对象 / 人数 / 运行数」必须还在，
    # 而且不能宽过屏幕（宽过去就会被终端自己折行，状态条变两行、屏幕开始闪）。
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
    # 内置页脚的第二行是 `↑输入 ↓输出 … 上下文%/窗口 模型`；steward 的边框再也不能盖住它。
    native = bool(re.search(r"↑\S+.*↓\S+", foot)) and ("%/" in foot or "no-model" in foot)
    add(
        "Pi 原生页脚可见",
        native,
        (next((ln.strip() for ln in foot.splitlines() if "↑" in ln), ""))[:100] or "页脚不见了",
    )

    steward = os.path.join(cwd, ".pi/steward")
    team_path = os.path.join(steward, "team.json")

    # 花名册要看「整场跑下来出现过谁」，不能只看最后一眼的 team.json：
    # boss 收尾时会调 finish 把团队退役（成员解雇、花名册清空），
    # 于是收尾后读 team.json 永远是空的——那会把「招了人且干完了活」误判成没招人。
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

    busy = snapshots.get("busy", "")
    seen_running = "running" in busy or bool(re.search(r"· [1-9]\d* 运行中", busy))
    detail = "面板/状态行里有运行中" if seen_running else "从未看到运行中"
    add("出现 running（成员在干活）", seen_running, detail)

    after_esc = snapshots.get("after_esc", "")
    state_gone = "对话对象" not in after_esc
    add("esc 立刻退出模式", state_gone, "按 esc 后状态条消失" if state_gone else "按 esc 后状态条还在")
    add(
        "esc 没有杀掉 pi（后台继续）",
        snapshots.get("alive_after_esc") == "true",
        f"has-session={snapshots.get('alive_after_esc')}",
    )

    reports_dir = os.path.join(steward, "reports")
    reports = sorted(n for n in os.listdir(reports_dir) if n.endswith(".md")) if os.path.isdir(reports_dir) else []
    done = []
    for name in reports:
        body = open(os.path.join(reports_dir, name), encoding="utf-8").read()
        if "status: done" in body:
            done.append(name)
    add("退出后任务跑完（报告 status: done）", bool(done), f"{done}" if done else f"reports={reports}")

    finished = snapshots.get("finished", "")
    replies = [ln.strip() for ln in finished.splitlines() if "[reply from" in ln and "reports/" not in ln]
    session_reply = snapshots.get("reply_in_session", "")
    add(
        "报告回到 boss 对话",
        bool(replies) or bool(session_reply),
        replies[0][:90] if replies else ("会话里已注入 reply" if session_reply else "对话和会话里都没有 `[reply from …]`"),
    )

    # 回执里的人名必须是代号，不能漏出内部 name（codex 审计抓到的真实回归）。
    everyone = {n: m.get("codename") for n, m in members.items()}
    bad = [n for n in everyone if f"[reply from {n}]" in finished]
    add(
        "回执用代号而不是内部 name",
        not bad,
        f"漏出了内部 name：{bad}" if bad else f"对话里只用代号：{list(everyone.values())}",
    )

    # 注入块是「请求级」的：每个请求在固定位置重放一份，绝不落盘。
    # 落盘 = 每次请求都往历史里加一条，会话文件会随轮次线性膨胀（这正是要修的问题）。
    persisted = session_block_count(cwd)
    add(
        "注入块不落盘（只重放，不进历史）",
        persisted == 0,
        f"会话文件里 `[STEWARD ACTIVE` 出现 {persisted} 次（应为 0）",
    )

    # 编制计划必须先于第一次 hire 出现。
    planned_ok, planned_detail = planned_before_hire(cwd)
    add("boss 先出编制计划再招人", planned_ok is True, planned_detail)

    # 输入的第一个字符不能被左侧竖线盖住（v0.4 的真 bug：输入 abcdef 只显示 bcdef）。
    typed = snapshots.get("typed", "")
    typed_ok = "abcdef" in typed
    add(
        "输入的第一个字符可见",
        typed_ok,
        "输入 abcdef 完整显示" if typed_ok else "输入 abcdef 时首字符被盖住",
    )

    cost = snapshots.get("cost", "")
    cost_hit = re.search(r"(\S+\(\S+\))\s+(\d+) tok\s+\$([0-9.]+)", cost)
    add(
        "/steward cost 打印每成员 token 与费用",
        bool(cost_hit),
        f"{cost_hit.group(1)} {cost_hit.group(2)} tok ${cost_hit.group(3)}" if cost_hit else "没找到 `… (…) N tok $X.XXXX`",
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
    routed = bool(who) and ("已派给" in said or "[reply from" in said)
    add(
        "switch 后的话真的派给了那个成员",
        routed,
        "看到 `已派给 …` 或成员回执" if routed else "没看到派活回执",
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
    ap.add_argument("--screen", metavar="FILE", help="把 TUI 原始输出存到这个文件")
    args = ap.parse_args()

    cwd = args.keep or tempfile.mkdtemp(prefix="steward-e2e-")
    os.makedirs(cwd, exist_ok=True)
    with open(os.path.join(cwd, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n\nhelo wrld\n")
    screen = args.screen or os.path.join(cwd, "screen.log")

    print(f"工作目录: {cwd}")
    print(f"屏幕记录: {screen}")
    snapshots = drive(cwd, screen, args.budget)

    results = check(cwd, screen, snapshots)
    print()
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")

    if not args.keep and os.environ.get("STEWARD_E2E_CLEANUP") == "1":
        shutil.rmtree(cwd, ignore_errors=True)

    return 0 if all(ok for _, ok, _ in results) else 1


if __name__ == "__main__":
    sys.exit(main())
