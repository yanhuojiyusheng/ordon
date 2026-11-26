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
  1. 不带 start 也能进模式：出现 `┏ steward · <任务>` 上边框
  2. 底框 `┗ steward · … ┛` 出现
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


def capture(screen: str) -> None:
    """把当前屏幕整屏快照写进 screen（不追加，覆盖式取最后一次）。"""
    out = tm("capture-pane", "-p", "-t", TMUX_SESSION)
    with open(screen, "w", encoding="utf-8") as fh:
        fh.write(out.stdout)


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
        f"pi -ne -e {REPO}",
    )
    try:
        time.sleep(9)  # 等 pi 起来并完成首屏渲染
        # 关键：不带 start。首词不是子命令就当任务。
        tm("send-keys", "-t", TMUX_SESSION, f"/steward {TASK}", "C-m")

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

        # 初始团队组建必须弹框让用户点头（不是模型自己说了算）。
        # 选择器默认停在 Yes，Enter 即同意。
        deadline = time.time() + 90
        while time.time() < deadline:
            time.sleep(1)
            capture(screen)
            text = open(screen, encoding="utf-8").read()
            if "组建团队" in text or "招 " in text and "人？" in text:
                snapshots["approval"] = text
                tm("send-keys", "-t", TMUX_SESSION, "C-m")
                break
        deadline = time.time() + 90
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["entered"] = open(screen, encoding="utf-8").read()
            if "┏ steward ·" in snapshots["entered"]:
                break

        snapshots["early"] = snapshots["entered"]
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
        snapshots["busy_at"] = str(time.time())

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
        time.sleep(5)
        capture(screen)
        # `/steward cost` 走的是 notify，会在对话区留一条可读的消息。
        tm("send-keys", "-t", TMUX_SESSION, "/steward cost", "C-m")
        time.sleep(4)
        capture(screen)
        snapshots["cost"] = open(screen, encoding="utf-8").read()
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
        snapshots["finished"] = replies_screen or snapshots["cost"]
        snapshots["reply_in_session"] = reply_from_session(cwd)

        # switch：换成直接跟某个成员说话，标题应变成 `steward › 代号(name)`。
        team_path = os.path.join(cwd, ".pi/steward", "team.json")
        if os.path.exists(team_path):
            members = json.load(open(team_path, encoding="utf-8")).get("members", {})
            if members:
                name, member = next(iter(members.items()))
                # 前面测 esc 时已经退出模式了：先挂回来，否则没有外壳可断言。
                tm("send-keys", "-t", TMUX_SESSION, "/steward attach", "C-m")
                time.sleep(4)
                tm("send-keys", "-t", TMUX_SESSION, f"/steward switch {name}", "C-m")
                time.sleep(4)
                capture(screen)
                snapshots["switch"] = open(screen, encoding="utf-8").read()
                snapshots["switch_who"] = f"{member.get('codename')}({name})"
                # 聚焦后那一格是「他的实时窗口」：头部行 + 至多 6 行 `┃ ▸ `。
                # 抓得到头部就说明真的换了视图，而不是还停在成员一览。
                snapshots["switch_head"] = f"{member.get('codename')}({name}) · "
                # 说一句，确认它进的是那个成员而不是 boss。
                tm("send-keys", "-t", TMUX_SESSION, "报一下你刚才做了什么", "C-m")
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

                # 成员回话时，面板那格要能看到内容：高频抓，抓到有 ▸ 或填满的窗口就存。
                got_live = ""
                deadline = time.time() + 45
                while time.time() < deadline:
                    capture(screen)
                    text = open(screen, encoding="utf-8").read()
                    if "┃▸ " in text or "$ " in text:
                        got_live = text
                        break
                    time.sleep(0.4)
                if not got_live:
                    time.sleep(6)
                    capture(screen)
                    got_live = open(screen, encoding="utf-8").read()
                snapshots["switch_live"] = got_live
                snapshots["switch_said"] = snapshots.get("switch_receipt", "") + got_live
    finally:
        tm("kill-session", "-t", TMUX_SESSION, check=False)
    return snapshots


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
    asked = "组建团队" in approval or bool(re.search(r"招 \d+ 人？", approval))
    add("初始团队组建弹框等用户同意", asked, "抓到审批框" if asked else "没弹框就自己招人了")

    entered = snapshots.get("entered", "")
    header = next((ln.strip() for ln in entered.splitlines() if "┏ steward ·" in ln), "")
    add("不带 start 也能进模式", bool(header), header[:100] or "没找到 `┏ steward · …` 上边框")
    add(
        "上边框带任务名",
        TASK in header,
        header[:100] if TASK in header else f"边框里没有任务名：{header[:100]}",
    )
    # 整屏框：聊天区左右两侧也必须有竖线（v0.4 修的是「框只围住编辑器」）。
    body = [ln for ln in entered.splitlines() if ln.strip()]
    railed = [ln for ln in body if ln.lstrip().startswith("┃")]
    add(
        "整屏框：聊天区左右都有竖线",
        len(railed) >= 3,
        f"{len(railed)} 行带左侧竖线" if railed else "没有看到 `┃`，框没包住聊天区",
    )
    footer = next((ln.strip() for ln in entered.splitlines() if "┗ steward ·" in ln), "")
    add("底框 `┗ steward · … ┛` 出现", bool(footer), footer[:100] or "没找到下边框")

    steward = os.path.join(cwd, ".pi/steward")
    team_path = os.path.join(steward, "team.json")
    members = {}
    if os.path.exists(team_path):
        members = json.load(open(team_path, encoding="utf-8")).get("members", {})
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
    shell_gone = "┏ steward ·" not in after_esc and "┗ steward ·" not in after_esc
    add("esc 立刻退出模式", shell_gone, "按 esc 后壳消失" if shell_gone else "按 esc 后边框还在")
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
    titled = bool(who) and f"steward › {who}" in switch
    add(
        "/steward switch 换对话对象（标题跟着变）",
        titled,
        f"标题里出现 steward › {who}" if titled else f"没看到 `steward › {who}`",
    )
    said = snapshots.get("switch_said", "")
    routed = bool(who) and ("已派给" in said or "[reply from" in said)
    add(
        "switch 后的话真的派给了那个成员",
        routed,
        "看到 `已派给 …` 或成员回执" if routed else "没看到派活回执",
    )

    # 聚焦视图：头部换成这个成员 + 下面是他的输出窗口（`┃ ▸ `）。
    head = snapshots.get("switch_head", "")
    live = snapshots.get("switch_live", "")
    head_hit = bool(head) and head in live
    add(
        "switch 后面板展开该成员的实时窗口",
        head_hit and "┃▸ " in live,
        f"头部 `{head}` + ▸ 输出行" if head_hit and "┃▸ " in live else f"缺头部或 ▸ 行（head={bool(head_hit)}）",
    )
    # 只认「面板窗口里」的 ▸：编辑器那一行也是 `┃▸ 正在和 …`，
    # 全局搜索会把它当成成员输出（上一版就是这么假通过的）。
    window: list[str] = []
    in_panel = False
    for line in live.splitlines():
        if re.match(r"^┃[●○◐!] \S+\(.+\) · ", line):
            in_panel = True
            continue
        if in_panel and "─" * 20 in line:
            break
        if in_panel:
            window.append(line)
    live_line = next((l.strip() for l in window if l.startswith("┃▸ ")), "")
    filled = [l.strip("┃ ") for l in window if l.strip("┃ ").strip()]
    blank_window = bool(window) and not filled
    # 窗口里必须有内容：`┃▸` 是「正在写的那一句」，`┃  ` 是已经说完的。
    # 成员恰好在休息时最后一行不会是 ▸（不是 bug），所以这里断言「有几行真内容」，
    # 并把抓到的最后一句当证据打出来。
    add(
        "窗口里能看到成员的输出（不是 8 行空白）",
        len(filled) >= 1,
        (live_line or filled[-1])[:70] if filled else "窗口 8 行全空",
    )
    if live_line:
        print(f"      （抓到了正在写的那一句：{live_line[:60]}）")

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
