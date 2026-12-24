#!/usr/bin/env python3
"""End-to-end acceptance: run `TASK` (the demo "fix README typo" prompt) in the real TUI and check the full loop.

Usage:
    python3 scripts/e2e-tui.py            # run in a temp dir, keep the scene afterwards and print the path
    python3 scripts/e2e-tui.py --keep DIR # run in a fresh subdirectory of DIR without touching DIR's own files
    python3 scripts/e2e-tui.py --selfcheck # offline deterministic probes only (no tmux/pi, no model calls)

`STEWARD_E2E_CLEANUP=1` (used by the nightly workflow): clean the run directory only when every assertion passed;
on failure the run directory is kept as-is and (when `STEWARD_E2E_ARTIFACTS` is set) redacted copies of
screen.log and pi.stderr.log are written into that directory for the workflow to upload.

Why tmux instead of a bare pty:
  a bare pty only captures "what the terminal wrote", so repainted frames after leaving the mode blend into the
  scrollback and a border can no longer be told apart as "still there" or "just erased". tmux capture-pane gives the
  current snapshot of the whole screen, which really can assert "the shell is gone after esc".

Checks (any failure makes the exit code non-zero):
  1. entering the mode without a bare `start` works: the `steward · talking to …` status bar appears above the editor
  2. the native Pi footer (path + token/context/model) stays visible
  3. the first hire batch joins the roster directly without an approval dialog, and the roster matches `.pi/steward/teams/default/team.json`
  4. members really ran tools (the status bar showed `N running`, N >= 1)
  5. esc while boss is idle leaves the mode (shell disappears) without exiting the process; esc while busy only interrupts this turn
     (decideEscape at src/tui/ui.ts:70-74 returns let-host-handle while busy),
     so the probe first records whether the right side of the status bar said "esc interrupt" or "esc exit" at the moment of the press, then presses
  6. after exit the task runs to completion: the report says status: done
  7. the report comes back to the boss conversation as `[report/done from <codename>]` (historically `[reply from …]`), not as the internal name
  8. the typo in the demo README is fixed and the README outside the run directory is unchanged byte for byte
     (the model-credential-free part can also run alone: `python3 scripts/e2e-tui.py --selfcheck`)
"""

import argparse
import ast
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
TASK = "fix the typo in the README"
SWITCH_TASK = "In one long unbroken stretch of prose describe what you just did to the README, at least 200 characters, no periods question marks or exclamation marks, and no line breaks: say it all in one go."


def strip_ansi(raw: str) -> str:
    """Flatten TUI escape sequences into readable lines: cursor addressing becomes a newline, other control sequences are dropped."""
    s = re.sub(r"\x1b\[[0-9;]*[Hf]", "\n", raw)
    s = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", s)
    s = re.sub(r"\x1b\[[0-9;?<=>]*[a-zA-Z~]", "", s)
    s = re.sub(r"\x1b[()][A-Z0-9]|\x1b[=>]", "", s)
    return s.replace("\r", "\n")


TMUX_SESSION = f"steward-e2e-{uuid.uuid4().hex[:12]}"

# `--keep` and the temp directory share the same demo scene: a small README containing a typo.
DEMO_README = "# demo\n\nhelo wrld\n"


def seed_workdir(cwd: str) -> tuple[bool, str]:
    """Seed the demo README in a fresh run directory; leave it alone if it already exists. Returns (seeded, sha256)."""
    path = os.path.join(cwd, "README.md")
    if os.path.exists(path):
        return False, file_sha(path)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(DEMO_README)
    return True, file_sha(path)


def file_sha(path: str | None) -> str | None:
    """sha256 of a file; returns None when it does not exist (used to assert files outside the directory are untouched)."""
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except (OSError, TypeError):
        return None


def pin_language(cwd: str, lang: str = "en") -> str:
    """Pin the run directory's project-level config to `lang` (`.pi/steward/config.json`).

    The real default is en (a config without `language` means `DEFAULT_CONFIG.language = "en"`);
    the script pins it explicitly so the assertion language is deterministic and cannot be pulled off by a machine-wide `~/.pi/steward/config.json`.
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
    """Open a fresh subdirectory under base to run in: the model edits files, so it must never land on the user's directory."""
    cwd = os.path.join(base, f"steward-e2e-{uuid.uuid4().hex[:8]}")
    os.makedirs(cwd)
    pin_language(cwd, E2E_LANG)
    return cwd


# SGR sequences (`\x1b[…m`): `capture()` uses `tmux capture-pane -p` (no `-e`) and never gets them,
# so this only erases embedded resets left by fixtures that would otherwise split codenames from state words.
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

# ── UI language (the only language switch of this script) ───────────────
# when `config.json` has no language the real default is **en** (`DEFAULT_CONFIG.language = "en"`).
# The script writes project-level `.pi/steward/config.json` in the run directory to pin the language to `E2E_LANG` (default `en`,
# matching the real default; `--lang zh` switches the whole run back to the Chinese assertions), so the assertion language is fixed
# and independent of machine-global config; every "human-visible TUI text" assertion is written as an en/zh dual enum, so both directions can pass.
E2E_LANG = "en"
# the CLI default must stay identical to the module contract above (`DEFAULT_CONFIG.language = "en"`).
DEFAULT_LANG = E2E_LANG
TALKING_TO_LABELS = ("对话对象", "talking to")
# production `src/tui/ui.ts:722`: en says `no members` (0), `1 member` (1) or `N members`; zh keeps one numeric counter with its Chinese unit.
MEMBERS_COUNT_PATTERN = r"(?:\d+ 人|no members|\d+ members?)"
RUNNING_UNIT = ("运行", "running")
ESC_HINTS = ("esc 中断", "esc interrupt", "esc 退出", "esc exit")
HIRE_APPROVAL_TITLE = ("雇佣审批", "Hire approval")
APPROVE_HIRE = ("同意雇佣", "Approve hire")
# boss codename shown by the cost view (`BOSS_CODENAME` in `src/tui/cost/render.ts`): zh front desk / en front desk.
BOSS_COST_LABEL_RE = r"boss\((?:前台|front desk)\)"
# Token counts in the cost view go through `fmtTok` (`src/tui/cost/render-format.ts:36-67`): an exact integer under 10k,
# compact `45.7k` / `1.23M` / `2.5B` / `1.00T` above, always followed by ` tok` (src/tui/cost/render-overview.ts:287).
COST_TOK_RE = r"\d+(?:\.\d+)?[kMBT]?"
# The cost column of a ranking row is `fmtUsd` (`src/tui/cost/render-format.ts:23-33`): `$0.00`, `$0.012`, `$1.23`, `$12.3`.
COST_USD_RE = r"\$\d+(?:\.\d+)?"
# `/steward cost` title row: `Steward Cost & Efficiency` (en) or its localized zh title, matched at runtime while waiting for the view to paint.
COST_VIEW_TITLE = re.compile(r"Steward (Cost|成本)")
# `/steward switch` dispatch confirmation from `src/extension/steward.ts`:
# en `Delivered to <who> (taskId=<id>); the report will come back when done`, plus the localized zh variant interpolated below.
DELIVERED_NOTICE_PREFIX = {
    "en": "Delivered to {who} (taskId=",
    "zh": "已送给 {who}（taskId=",
}
_ALT = lambda labels: "|".join(re.escape(label) for label in labels)  # noqa: E731

# the panel no longer keeps a member roster: the bottom line above the input is always one status bar
# (en: `── steward · talking to … · N members · M running · task ──── esc interrupt ─`; a one-member roster says `1 member`,
# an empty one `no members`)
# (the left end is `├─` when boss has a plan or a focused member), and the boss plan box or the focused member's live log hangs above it.
STATUS_BAR_LINE = re.compile(rf"^\s*(?:──|├─) steward · (?:{_ALT(TALKING_TO_LABELS)}) [^\n]*$", re.MULTILINE)
STATUS_BAR_RUNNING = re.compile(rf"· [1-9]\d* (?:{_ALT(RUNNING_UNIT)})\b")
STATUS_MEMBERS_COUNT = re.compile(MEMBERS_COUNT_PATTERN)
STATUS_RUNNING_COUNT = re.compile(rf"\d+ (?:{_ALT(RUNNING_UNIT)})")
# member rows of the old permanent roster (`1. ● <name> · worker · running`) must **not** appear in the new panel.
ROW_ICONS = "[●◐!◌×○■?]"
OLD_ROSTER_ROW = re.compile(
    rf"^\s*\d+\.\s*{ROW_ICONS}\s+\S+.*? · (?:manager|worker|reviewer|explorer) · \w+", re.MULTILINE
)
# focus block header: `╭─ ● <name> · worker/docs · running`.
FOCUS_HEAD = re.compile(rf"^\s*╭─ {ROW_ICONS} \S+ · ")


def status_bar_lines(text: str) -> list[str]:
    """All status-bar lines on screen (SGR leftovers removed)."""
    return STATUS_BAR_LINE.findall(ANSI_RE.sub("", text))


def members_count_of(line: str) -> int | None:
    """The roster size shown on a status-bar line: en `no members`=0 / `1 member`=1 / `N members`, zh `N 人`; None when absent."""
    match = STATUS_MEMBERS_COUNT.search(line)
    if not match:
        return None
    token = match.group(0)
    return 0 if token.startswith("no ") else int(token.split(" ", 1)[0])


def cost_row_names(members: dict) -> list[str]:
    """Regex alternatives for the cost ranking row label: every roster codename plus the boss label."""
    return [re.escape(m["codename"]) for m in members.values() if isinstance(m, dict) and m.get("codename")] + [BOSS_COST_LABEL_RE]


def cost_row_pattern(names: list[str]) -> re.Pattern[str]:
    """One `/steward cost` ranking row: `<name> <fmtTok> tok … <fmtUsd>` (token column plus the cost column on that row).

    `fmtTok` compacts at >= 10k (`45.7k`, `1.23M`, `2.5B`, `1.00T`), so a bare `\\d+ tok` pattern misses every real
    large-team row; the cost column (`fmtUsd`) sits right of pct/bar/out on the same row and is part of the contract too.
    """
    return re.compile(rf"(?P<who>{'|'.join(names)})\s+(?P<tok>{COST_TOK_RE})\s+tok\b[^\n]*?(?P<cost>{COST_USD_RE})")


def sees_member_running(text: str) -> bool:
    """A member counts as working only when the status bar shows `· N running` (N >= 1).

    Only whole lines starting with `── steward · talking to` / `├─ steward · …` count:
    a message body mentioning "1 running" is not a hit. This function reads no disk, it is a pure string predicate.
    """
    return any(STATUS_BAR_RUNNING.search(line) for line in status_bar_lines(text))


def has_talking_to(text: str) -> bool:
    """Whether the screen has a status bar (`talking to` in either language)."""
    return any(label in text for label in TALKING_TO_LABELS)


def delivered_notice_prefix(codename: str, lang: str | None = None) -> str:
    """The production assignment-notice prefix for `lang` (defaults to the pinned `E2E_LANG`)."""
    template = DELIVERED_NOTICE_PREFIX["zh" if (E2E_LANG if lang is None else lang) == "zh" else "en"]
    return template.format(who=codename)


def delivered_notice_seen(text: str, codename: str, lang: str | None = None) -> bool:
    """Whether `text` carries the production `/steward switch` assignment notice for `codename`."""
    return delivered_notice_prefix(codename, lang) in text


# ── production copy read from source (keeps `--selfcheck` offline and honest) ──────────────────
# selfcheck must assert against the strings the TUI really renders. The two TS sources are parsed directly instead of
# importing build output, so `--selfcheck` stays offline/pre-build while a hand-written fixture can no longer rot into
# a false green (it did: the obsolete title fixture only ever existed in the test, not in production).
COST_RENDER_SOURCE = "src/tui/cost/render.ts"
VIEW_TEXT_SOURCE = "src/tui/view/text.ts"


def production_source(rel_path: str) -> str:
    with open(os.path.join(REPO, rel_path), encoding="utf-8") as fh:
        return fh.read()


def production_bi_after(rel_path: str, anchor: str) -> tuple[str, str] | None:
    """First `bi(\"<en>\", \"<zh>\")` literal after `anchor` in a TS source; None when the shape moved."""
    source = production_source(rel_path)
    at = source.find(anchor)
    if at < 0:
        return None
    match = re.search(r'bi\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)', source[at:])
    return (match.group(1), match.group(2)) if match else None


def production_text_entry(key: str) -> tuple[str, str] | None:
    """The `{ en: \"<en>\", zh: \"<zh>\" }` literal of a `TXT` entry in `src/tui/view/text.ts`."""
    match = re.search(
        rf'\b{re.escape(key)}:\s*\{{\s*en:\s*"((?:[^"\\]|\\.)*)"\s*,\s*zh:\s*"((?:[^"\\]|\\.)*)"\s*\}}',
        production_source(VIEW_TEXT_SOURCE),
    )
    return (match.group(1), match.group(2)) if match else None


def production_cost_badge_template() -> str | None:
    """The `const badge = `...`` template rendered next to the cost view title; None when the shape moved."""
    match = re.search(r"const badge = `([^`]*)`;", production_source(COST_RENDER_SOURCE))
    return match.group(1) if match else None


def production_view_thinking_hint(lang: str = "en") -> str | None:
    """`TXT.boss.thinkingHint` for `lang`, i.e. the hint the view panel paints while boss is running."""
    pair = production_text_entry("thinkingHint")
    if not pair:
        return None
    return pair[1] if lang == "zh" else pair[0]


def normal_driver_frame() -> str:
    """Fake tmux frame for the driver-layer checks; the busy row uses the production thinking hint."""
    return (
        "── steward · talking to boss [1/3] · 0 members · 0 running ──── esc interrupt ─\n"
        f"● boss · {production_view_thinking_hint('en') or ''}\n"
    )


def esc_hint_of(text: str) -> str:
    """Raw esc hint on the right side of the status bar (either language); returns `(unrecognized)` when neither matches."""
    return next((hint for hint in ESC_HINTS if hint in text), "(unrecognized)")


def tm(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["tmux", *args], check=check, capture_output=True, text=True)


def capture(screen: str, check: bool = True) -> bool:
    """Write a full-screen snapshot into screen (overwrite, keep only the last capture).

    `check=False` is for long samples such as "wait for members to speak": pi may already have exited on its own
    (crash or session end), capture-pane then returns non-zero, and that used to turn the whole e2e into a Traceback
    that hid the FAIL that actually mattered.
    """
    out = tm("capture-pane", "-p", "-t", TMUX_SESSION, check=check)
    if out.returncode != 0:
        return False
    with open(screen, "w", encoding="utf-8") as fh:
        fh.write(out.stdout)
    return True


def hire_dialog_hit(text: str, request_id: str | None) -> bool:
    """Whether the screen shows a hire approval box (title `Hire approval · <id>` plus an approve button)."""
    if not request_id:
        return False
    title_hit = any(f"{label} · {request_id}" in text for label in HIRE_APPROVAL_TITLE)
    approve_hit = any(label in text for label in APPROVE_HIRE)
    return title_hit and approve_hit


def hire_dialog_visible(text: str) -> bool:
    """Whether any legacy hire approval box is on screen (title plus approve action), regardless of request id."""
    title_hit = any(label in text for label in HIRE_APPROVAL_TITLE)
    approve_hit = any(label in text for label in APPROVE_HIRE)
    return title_hit and approve_hit


def await_direct_hire(cwd: str, screen: str) -> dict[str, str]:
    """Wait for the first hire batch to enter the roster directly → pin the root task title at that frame.

    The current flow enlists batches within maxTeamSize without an approval dialog or an on-disk approval request.
    The returned snapshot carries `members_after_hire` and `hire_frame`; timeout or an unreadable pane carries
    `hire_wait_timeout`, and a legacy approval dialog seen meanwhile is recorded in `saw_approval_dialog`.
    """
    out: dict[str, str] = {}
    saw_plan_dialog = False
    saw_approval_dialog = False
    deadline = time.time() + HIRE_ENROLL_TIMEOUT
    while time.time() < deadline:
        time.sleep(HIRE_POLL_INTERVAL)
        if not capture(screen, check=False):
            out["saw_plan_dialog"] = "true" if saw_plan_dialog else "false"
            out["saw_approval_dialog"] = "true" if saw_approval_dialog else "false"
            out["hire_wait_timeout"] = "the tmux pane became unreadable while waiting for direct roster enlistment"
            return out
        text = open(screen, encoding="utf-8").read()
        if REMOVED_PLAN_DIALOG in text:
            saw_plan_dialog = True
        if hire_dialog_visible(text):
            saw_approval_dialog = True
        members = read_members(cwd)
        if members:
            out["hire_frame"] = text
            out["members_after_hire"] = json.dumps(members, ensure_ascii=False)
            break
    else:
        out["saw_plan_dialog"] = "true" if saw_plan_dialog else "false"
        out["saw_approval_dialog"] = "true" if saw_approval_dialog else "false"
        out["hire_wait_timeout"] = f"no member entered the roster directly within {HIRE_ENROLL_TIMEOUT}s"
        return out
    out["saw_plan_dialog"] = "true" if saw_plan_dialog else "false"
    out["saw_approval_dialog"] = "true" if saw_approval_dialog else "false"
    print("went straight into the first-batch hire enlistment (no approval dialog)", flush=True)
    # pin the root task title at the hire frame: the root task is archived after closing, later reads only see the archive.
    out["root_titles"] = json.dumps(boss_root_titles(cwd), ensure_ascii=False)
    return out


def drive(cwd: str, screen: str, session_dir: str, budget: int, busy_budget: int) -> dict[str, str]:
    """Drive the real Pi through a dedicated tmux session, saving key screens and the direct-hire roster state."""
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
        # keep pi's stderr: when pi crashes while switching views the tmux session vanishes and
        # this file is the only evidence left (otherwise all we get is a failed capture-pane).
        f"{command} 2>{stderr}",
    )
    try:
        time.sleep(9)  # wait for pi to boot and finish first-screen rendering
        # key point: no bare `start`. A non-subcommand first word is treated as a task.
        tm("send-keys", "-t", TMUX_SESSION, f"/steward {TASK}: assign one executor to handle it and accept it.", "C-m")

        # new flow: boss itself creates the root task via `create_wf({ target: "boss" })` (legacy `create_task`),
        # so there is no upfront plan confirmation dialog; within maxTeamSize the first hire batch joins the roster directly.
        hire_snap = await_direct_hire(cwd, screen)
        snapshots.update(hire_snap)
        if "members_after_hire" not in hire_snap:
            return snapshots
        titles = json.loads(hire_snap.get("root_titles", "[]"))

        deadline = time.time() + 20
        while time.time() < deadline:
            time.sleep(2)
            capture(screen)
            snapshots["entered"] = open(screen, encoding="utf-8").read()
            if has_talking_to(snapshots["entered"]):
                break

        snapshots["early"] = snapshots["entered"]
        # record the title again on the status-bar frame: taking the union of both places never misses it around archiving.
        titles.extend(boss_root_titles(cwd))
        snapshots["root_titles"] = json.dumps(list(dict.fromkeys(titles)), ensure_ascii=False)
        # the native Pi footer frame: capture it together with the status bar and assert later it was not covered.
        snapshots["footer"] = snapshots["entered"]
        # really shrink the pane to verify the footer, the talking-to label and the counters remain visible at 56 columns.
        tm("resize-window", "-t", TMUX_SESSION, "-x", "56", "-y", "40")
        time.sleep(3)
        capture(screen)
        snapshots["narrow"] = open(screen, encoding="utf-8").read()
        tm("resize-window", "-t", TMUX_SESSION, "-x", "120", "-y", "45")
        time.sleep(2)
        capture(screen)
        # wait for a member to actually pick up work: only `· N running` (N >= 1) on the status-bar line counts.
        # the window starts after the hire is registered and is independent of the `--budget` settle wait, so the two budgets never stack.
        busy_since = time.time()
        deadline = busy_since + busy_budget
        frame = ""
        while time.time() < deadline:
            # capture first and decide afterwards, never judge on a stale snapshot of the previous round.
            # check=False: when pi crashed or the session was killed this must not turn the whole e2e into a Traceback (same as capture's docstring).
            capture(screen, check=False)
            frame = open(screen, encoding="utf-8").read()
            if sees_member_running(frame):
                break
            if tm("has-session", "-t", TMUX_SESSION, check=False).returncode != 0:
                break
            time.sleep(1)
        snapshots["busy"] = frame  # the very frame that triggered the break; the file is not re-read
        snapshots["busy_at"] = str(time.time())
        # absolute milliseconds at hit time: subtracting the first assignment's ts in timeline.jsonl yields
        # "seconds from dispatch to actually running", instead of trusting only this process's relative clock.
        snapshots["busy_at_ms"] = str(int(time.time() * 1000))
        snapshots["busy_wait"] = f"{time.time() - busy_since:.1f}s/{busy_budget}s"
        if not sees_member_running(frame):
            snapshots["busy_miss"] = busy_miss_reason(frame, session_dir, cwd)
        if os.environ.get("STEWARD_E2E_DEBUG"):
            print("[debug] screen after busy:")
            print(frame[-1500:])
        snapshots["members_seen"] = json.dumps(read_members(cwd), ensure_ascii=False)

        probe_switch(cwd, screen, snapshots)

        # read real member usage after speaking in the focus view. boss may still be running a turn, so the command queues:
        # poll for the cost view's title *and* a real member token line for up to 60s. 20s proved too tight under rack
        # load (a merely late frame looked like a broken cost view), so the wait is explicit instead of a silent pass.
        tm("send-keys", "-t", TMUX_SESSION, "/steward cost", "C-m")
        cost_pattern = cost_row_pattern(cost_row_names(read_members(cwd)))
        cost_title = COST_VIEW_TITLE
        started = time.time()
        deadline = started + 60
        while time.time() < deadline:
            time.sleep(1.5)
            capture(screen)
            snapshots["cost"] = open(screen, encoding="utf-8").read()
            if cost_title.search(snapshots["cost"]) and cost_pattern.search(snapshots["cost"]):
                break
        snapshots["cost_wait"] = f"{time.time() - started:.1f}s/60s"
        # return to the main input box after closing the full-screen cost window.
        tm("send-keys", "-t", TMUX_SESSION, "q")
        time.sleep(0.5)

        # type a sample to verify the input box is not covered by the vertical line, then clear it.
        tm("send-keys", "-t", TMUX_SESSION, "abcdef")
        time.sleep(1.5)
        capture(screen)
        snapshots["typed"] = open(screen, encoding="utf-8").read()
        tm("send-keys", "-t", TMUX_SESSION, "C-u")

        # "esc leaves the mode immediately while a member is running" is the wrong expectation: decideEscape at src/tui/ui.ts:70-74
        # returns let-host-handle while busy (the host interrupts this turn instead of leaving the mode).
        # so first **wait for boss to go idle** (the right side of the status bar goes from "esc interrupt" back to "esc exit"),
        # then press esc: the assertion is the real need "one key exits once the user is idle".
        # the hint at the busy moment is recorded too, so a red run tells whether the probe criterion or a real hang is at fault.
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
        # a hint of `esc interrupt` means boss is still busy; otherwise idle (only one press allowed).
        snapshots["esc_idle_wait"] = "still-busy" if hint.endswith(("中断", "interrupt")) else "idle"

        # while idle only one press is allowed: a swallowed first press (no exit) must fail,
        # never mask a real defect like "the first esc did nothing" with an extra press.
        # a second press is allowed only when idle never came (still-busy).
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
        # check() only sees snapshots and cannot read drive()'s local screen; pass the frame path along with the snapshot,
        # otherwise the red branch's `frame see …` raises NameError and turns a real regression into a probe crash.
        snapshots["screen_path"] = screen
        snapshots["alive_after_esc"] = "true" if tm("has-session", "-t", TMUX_SESSION, check=False).returncode == 0 else "false"

        # wait for both the report and the receipt to land in this turn's files before exiting Pi.
        snapshots["report_wait"] = f"{wait_for_report(cwd, session_dir, screen, budget):.1f}s/{budget}s"
    finally:
        tm("kill-session", "-t", TMUX_SESSION, check=False)
    return snapshots



# fallback text: the only line in the window while a member has not spoken yet. It is not "member output",
# so judging "the window has content" with it is a tautology (that is exactly how the audit rejected it).
# production `TEXT.thinking` (`src/tui/ui.ts:52`): en `… thinking (no output yet)`, zh the frozen Chinese `TEXT.thinking.zh` copy.
FALLBACK_LINES = ("正在思考（还没有输出）", "thinking (no output yet)")
# scroll counter above the window body (`src/tui/ui.ts:827-828`): en `↑ N lines · <text>`, zh the frozen Chinese `↑ N … · <text>` form.
SCROLL_HINT_RE = re.compile(r"^↑ \d+ (?:行|lines)(?: · )?")
# upper bound for the first hire batch to enter the roster directly (includes boss research and the hire write).
HIRE_ENROLL_TIMEOUT = 120
# poll interval while waiting for the direct roster enlistment.
HIRE_POLL_INTERVAL = 0.5
# the upfront plan confirmation dialog removed in 932386f. Only used to assert it does **not** appear, never to wait on it.
REMOVED_PLAN_DIALOG = "编制计划 · 待确认"
# upper bound for boss going idle: on timeout press esc anyway and mark still-busy (never let the probe wait forever).
ESC_IDLE_TIMEOUT = 10
# upper bound for the mode to disappear after each esc press (includes the 16ms renderTimer throttle margin).
ESC_EXIT_TIMEOUT = 4


def display_width(text: str) -> int:
    """Display width: CJK / full width counts as 2 columns (same rule as the tui's `displayWidth`).

    Wide chars are decided with `unicodedata.east_asian_width`, no third-party library:
    this script must run on a bare machine and test helpers should not carry dependencies.
    """
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


# the task name in the status bar is not the user's text but the goal of boss's root task
# (src/workflow/runtime.ts:5902 runtime.currentTask → `resolveTaskGoal` of the active `text` among `assignedTasksOf("boss")`),
# `src/workflow/brief.ts:1274 resolveTaskGoal` prefers the structured `goal` / `brief.goal` fields and falls back to
# `src/workflow/brief.ts:1296 extractTaskGoal`, which strips the files/writeScope/context/boundaries/verify tail
# (`src/workflow/brief.ts:1163/1167/1177/1225`) and decodes escaped continuation lines (`src/workflow/brief.ts:1213`),
# boss may reword it (writing "fix the typo in README.md" for "fix the typo in README"),
# so the assertion cannot substring-match the fixed `TASK`; it compares the ledger's root goal with what remains on screen;
# the root task is archived after closing, so snapshot the title at the hire admission frame.
#
# the old script read the `- task:` line of `.pi/steward/plan.md` — nobody writes that file since 932386f,
# so the return value was always empty and "the task name is still visible" was permanently red.
BRIEF_FIELD_HEAD_SOURCE = r"- (?:files|writeScope|context|boundaries|verify):"
BRIEF_LEGACY_SECTION_SOURCE = r"\[\s*(?:派活契约|Task brief)\]|<steward-map>"
BRIEF_FIELD_HEAD_RE = re.compile(rf"^{BRIEF_FIELD_HEAD_SOURCE}")
BRIEF_LEGACY_SECTION_HEAD_RE = re.compile(rf"^(?:{BRIEF_LEGACY_SECTION_SOURCE})")
BRIEF_META_TAIL = re.compile(rf"\n(?:{BRIEF_FIELD_HEAD_SOURCE}|{BRIEF_LEGACY_SECTION_SOURCE})[\s\S]*$")


def _is_brief_marker_line(line: str) -> bool:
    """Whether a line would start a contract field / legacy section (`src/workflow/brief.ts:1183 isBriefMarkerLine`)."""
    return bool(BRIEF_FIELD_HEAD_RE.match(line) or BRIEF_LEGACY_SECTION_HEAD_RE.match(line))


def _is_escaped_brief_continuation(line: str) -> bool:
    """Only marker-shaped lines carrying our leading escape(s) decode (`src/workflow/brief.ts:1205 isEscapedBriefContinuation`)."""
    if not line.startswith("\\"):
        return False
    start = 0
    while start < len(line) and line[start] == "\\":
        start += 1
    return _is_brief_marker_line(line[start:])


def _decode_brief_continuation_lines(value: str) -> str:
    """Decode goal lines escaped by `formatTaskBrief` (`src/workflow/brief.ts:1213 decodeBriefContinuationLines`)."""
    return "\n".join(
        line[1:] if index > 0 and _is_escaped_brief_continuation(line) else line
        for index, line in enumerate(value.split("\n"))
    )


def extract_task_goal(task_text: str) -> str:
    """Same rule as `src/workflow/brief.ts:1296 extractTaskGoal`: the bare goal with the trailing contract tail cut."""
    match = BRIEF_META_TAIL.search(task_text)
    if match is None:
        return _decode_brief_continuation_lines(task_text).strip()
    head = task_text[: match.start()]
    if not head.strip():
        return task_text.strip()
    return _decode_brief_continuation_lines(head).strip()


def resolve_task_goal(record: dict) -> str:
    """Same rule as `src/workflow/brief.ts:1274 resolveTaskGoal`: structured `goal` / `brief.goal` first, legacy text last."""
    goal = record.get("goal")
    if isinstance(goal, str) and goal.strip():
        return goal.strip()
    brief = record.get("brief")
    if isinstance(brief, dict):
        brief_goal = brief.get("goal")
        if isinstance(brief_goal, str) and brief_goal.strip():
            return brief_goal.strip()
    text = record.get("text")
    return extract_task_goal(text) if isinstance(text, str) else ""


def read_tasks(cwd: str) -> list[dict]:
    """Read `.pi/steward/teams/default/tasks.json` (v1/v2 both carry `taskId`/`target`; the goal may also live in `goal`/`brief.goal`); empty table when missing."""
    try:
        with open(os.path.join(cwd, ".pi/steward/teams/default/tasks.json"), encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return []
    tasks = raw.get("tasks") if isinstance(raw, dict) else None
    return [
        task
        for task in tasks or []
        if isinstance(task, dict)
        and isinstance(task.get("taskId"), str)
        and (isinstance(task.get("text"), str) or bool(resolve_task_goal(task)))
    ]


def boss_root_task(cwd: str) -> dict | None:
    """boss's root task: same order as `runtime.currentTask` (active first, else the first entry)."""
    roots = [task for task in read_tasks(cwd) if task.get("target") == "boss"]
    return next((task for task in roots if task.get("state") == "active"), roots[0] if roots else None)


def boss_root_titles(cwd: str) -> list[str]:
    """Goal list of boss's root task (active first); archived after closing, so read it at the hire admission frame."""
    roots = [task for task in read_tasks(cwd) if task.get("target") == "boss"]
    roots.sort(key=lambda task: task.get("state") != "active")
    return [resolve_task_goal(task) for task in roots]


def boss_task_title(cwd: str) -> str:
    """Task name expected on screen: boss's root task goal (empty without a root task; the caller flags it)."""
    root = boss_root_task(cwd)
    return resolve_task_goal(root) if root else ""


def status_task_segment(frame: str) -> str | None:
    """Measure the task segment of the status bar from a frame: after `N running`, before `─` (assembled at `src/tui/ui.ts:456`).

    How many columns remain is decided by `ui.ts:15/455` (no task name on narrow screens) + `frame.ts:26 fitEnds`
    + `status.ts:234 clipDisplay`; this never hardcodes columns, it reads what actually remains on screen:
    None = no status bar in this frame; "" = status bar present without a task segment (that is the narrow screen).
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
    """Length of the filler line between `N running` and the right hint; None when a task segment was appended.

    statusBar in `src/tui/ui.ts:471-514` is `left + " " + "─"*fill + " " + right + " ─"`,
    the task segment ` · ` + title (3 + title width) is deducted from this fill; when the product cannot fit it, the **whole segment yields**
    instead of truncating, so this fill is the real measurement of "it genuinely does not fit".
    """
    for line in frame.splitlines():
        if not has_talking_to(line):
            continue
        match = re.search(rf"\d+\s*(?:{_ALT(RUNNING_UNIT)}) (─+)", line)
        if match:
            return len(match.group(1))
    return None


def title_on_status(title: str, frames: dict[str, str]) -> tuple[bool, str]:
    """Whether the title really is on the status bar: full or product-truncated counts; a whole-segment yield passes only when it truly does not fit.

    The product deducts ` · ` (3 columns) + title from the filler, so "filler remaining >= needed width + 1 yet no task name"
    is a real regression; otherwise it is a normal downgrade on a wide screen (not red, but the assertion is not dropped either).
    """
    segments = {f"{name} status row": status_task_segment(frame) for name, frame in frames.items()}
    ok, note = title_visible(title, segments)
    if ok:
        return True, note
    if any(seg for seg in segments.values()):
        return False, note
    fills = [f for f in (status_fill(frame) for frame in frames.values()) if f is not None]
    if not fills:
        return False, f"{note} (neither a task segment nor measurable filler dashes)"
    need = 3 + display_width(title)  # ` · ` + title
    if min(fills) >= need + 1:
        return False, f"the status bar still has {min(fills)} filler columns while the title only needs {need}, yet no task name was laid in ({note})"
    return True, f"the title needs {need} columns > {min(fills)} filler columns left, so the product yields the whole segment"


def title_visible(title: str, segments: dict[str, str | None]) -> tuple[bool, str]:
    """Whether the title really is on screen: any status-bar source hitting is enough (entered / early frames).

    **Exact match first**: what is on screen is the title (even if the title itself contains `…`) counts as visible;
    only then judge truncation — accepting only the product's own `…` (`src/workflow/status.ts:234 clipDisplay`):
    `…` must only appear at the end and removing it must leave a **strict prefix** of the title.
    No width threshold at all — a legitimate title may well be very short.
    """
    seen = []
    for name, seg in segments.items():
        if seg is None:
            continue
        if not seg:
            seen.append(f"{name}: empty (the status row carries no task name, as intended on a narrow screen)")
            continue
        if seg == title:
            return True, f"{name} shows it in full {seg!r}"
        if "…" in seg:
            if not seg.endswith("…"):
                seen.append(f"{name}: the ellipsis is not at the end {seg!r}")
                continue
            body = seg[:-1]
            if body and title.startswith(body):
                return True, f"{name} truncated to {body!r} ({display_width(body)} columns) + `…`"
            seen.append(f"{name}: the truncated form {body!r} is not a prefix of the title")
            continue
        seen.append(f"{name}: the screen shows {seg!r}")
    return False, "; ".join(seen) or "no status bar on screen"


# the host footer's usage line is **conditionally rendered**: `dist/modes/interactive/components/footer.js:151-154`
# pushes `↑…`/`↓…` only when `usageTotals.input/output` is non-zero, while the context segment at `:185` is unconditional
# (`contextPercentDisplay` = `<p>%/<context>` or `?/<context>`, possibly with ` (auto)`).
# So the "status bar just appeared" frame often only has `0.6%/960k`; matching `↑…↓…` alone would fail such normal frames.
_USAGE_UP_DOWN = re.compile(r"↑\S+.*↓\S+")
_USAGE_CONTEXT = re.compile(r"(?:\d+(?:\.\d+)?%|\?)/\d+(?:\.\d+)?[kM]?(?: \(auto\))?")


def usage_line_index(lines: list[str]) -> int | None:
    """Locate the host footer's usage line and return its index, None when absent (last one wins: the footer sits at the bottom).

    Two shapes are recognized: `↑… … ↓…` with tokens, and `<p>%/<ctx>` / `?/<ctx>` still rendered without tokens
    (`<ctx>` goes through the host `formatTokens`: bare number, `9.6k`, `960k`, `1.5M`, `960M`).
    Only decides "which line is the usage line"; the positional contract (the previous line must be cwd) is checked by the caller.
    """
    for index in range(len(lines) - 1, -1, -1):
        line = lines[index]
        if _USAGE_UP_DOWN.search(line) or _USAGE_CONTEXT.search(line):
            return index
    return None


def panel_window(text: str) -> list[str] | None:
    """Extract the panel focus window rows: below the header row, above the status bar.

    None means there is no focus window on screen (no member switched to, or the mode never entered).
    The status bar is recognized by its content (`├─ steward · talking to …`, `src/tui/ui.ts:714`), never by a run of
    `─`: its filler width varies with the terminal width (`fill >= 1` at `src/tui/ui.ts:739-740`, as low as 15 columns
    on a 120-column screen) and a body row may itself carry a long dash run. The row shape check (`│` body rows) matches
    `scripts/probe_screen.py:38-47`, so an old `┃` frame is never mistaken for a window.
    """
    lines = [ANSI_RE.sub("", line) for line in text.splitlines()]
    start = next((i for i, line in enumerate(lines) if FOCUS_HEAD.match(line)), None)
    if start is None:
        return None
    end = next((i for i in range(start + 1, len(lines)) if STATUS_BAR_LINE.match(lines[i])), None)
    if end is None:
        return None
    rows: list[str] = []
    for line in lines[start + 1 : end]:
        # every row of the focus block starts with the gutter bar (`│ `, or a trimmed `│` for padding rows).
        body = line.lstrip()
        if not body.startswith("│"):
            return None
        rows.append(body[1:].lstrip().rstrip())
    return rows


def window_content(rows: list[str] | None) -> list[str]:
    """The window's real text: blank lines, fallback text, scroll counters and ▸ markers removed."""
    out: list[str] = []
    for row in rows or []:
        body = row.strip().strip("┃│")
        if not body or any(fallback in body for fallback in FALLBACK_LINES):
            continue
        # tri-state step rows (`✓ / ● / ○ step`) belong to the plan, not member output.
        if re.match(r"^[✓●○] ", body):
            continue
        body = SCROLL_HINT_RE.sub("", body)
        body = re.sub(r"^[▸$] ", "", body)
        if body.strip():
            out.append(body.strip())
    return out


def wait_for_report(cwd: str, session_dir: str, screen: str, budget: int) -> float:
    """Wait for the task dispatched by boss to settle until the receipt enters this turn's session record. Returns elapsed seconds.

    Why return the duration: a `done` boolean alone cannot tell "the product is slow" from "the sample window was too short" —
    waiting the full budget must be distinguishable from hitting it at second N in the detail text, or the next red run is another guess.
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
    """The "sentence being written right now" row in the window (`▸ ` prefix). Empty string when absent.

    This is the only signal proving "a streaming tail sentence was fed in": `▸` is added only when
    `focusWindow(..., live)` has a non-empty live; fallback text (`$ tool`, `… thinking`)
    and finished sentences all use a two-space prefix. Feed it empty and this assertion turns red.
    """
    for row in rows or []:
        body = row.lstrip("┃│ ")
        if body.startswith("▸"):
            return body
    return ""


def read_members(cwd: str) -> dict[str, dict]:
    """Read the roster from `.pi/steward/teams/default/team.json` (empty table when missing)."""
    path = os.path.join(cwd, ".pi/steward/teams/default", "team.json")
    if not os.path.exists(path):
        return {}
    try:
        return json.load(open(path, encoding="utf-8")).get("members", {})
    except (json.JSONDecodeError, OSError):
        return {}


def read_timeline(cwd: str) -> list[dict]:
    """Read `.pi/steward/teams/default/logs/timeline.jsonl` for the absolute dispatch time."""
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
    """Absolute milliseconds of the first `assign` (`{"id","ts","from","to","kind","taskId","summary"}`).

    Called once for timeout diagnostics; bound by the exact taskId from `first_assignment()`, not by recipient
    (a member fired or regenerated may no longer be on the roster).
    """
    for event in read_timeline(cwd):
        if event.get("kind") == "assign" and event.get("taskId") == task_id:
            ts = event.get("ts")
            if isinstance(ts, int):
                return ts
    return None


def busy_miss_reason(frame: str, session_dir: str, cwd: str) -> str:
    """Explain in one sentence where the first phase got stuck, reusing session facts, not classifying the last frame.

    The diagnostic primitives are the existing two: `read_session()` → `first_assignment()` for the exact taskId,
    then the `assign` moment of that task in `timeline.jsonl`, giving "how long since dispatch without running".
    Three tiers only: session dead / not dispatched yet / dispatched but not running for long.
    Called once after the busy-wait phase times out (it reads disk) and never inside the 1s sampling loop.
    """
    if not frame:
        return "the session already exited: not a single frame captured"
    entries, note = read_session(session_dir, cwd)
    if not entries:
        # `read_session()` yields the session file path as the second item on success and the reason on failure; empty entries can only be a failure.
        return f"session unavailable: {note}"
    assignment = first_assignment(entries, read_members(cwd))
    if not assignment:
        return "nothing assigned yet: no successful create_wf/create_task/talk result in the session"
    task_id = assignment["taskId"]
    assign_ms = first_assign_ms(cwd, task_id)
    if assign_ms is None:
        elapsed = "assignment time unknown (the timeline has no assign record for this taskId)"
    else:
        elapsed = f"{(time.time() * 1000 - assign_ms) / 1000:.1f}s since assignment "
    bars = [line.strip() for line in status_bar_lines(frame)]
    tail = f"; last status bar seen in the frames: {bars[-1][:100]}" if bars else "; no status bar in the frames"
    return f"{elapsed}still no running (task {task_id} → {assignment['target'] or '?'}){tail}"


def probe_switch(cwd: str, screen: str, snapshots: dict[str, str]) -> None:
    """Switch to a member and capture the title plus the continuously changing window text."""
    members = read_members(cwd)
    if not members:
        return
    name, member = next(iter(members.items()))
    # switch: talk straight to a member, so the status bar's "talking to" must become that member.
    # still in the mode here (esc never pressed), so a plain switch works; attach once if it somehow is not.
    capture(screen)
    if not has_talking_to(open(screen, encoding="utf-8").read()):
        tm("send-keys", "-t", TMUX_SESSION, "/steward attach", "C-m")
        time.sleep(4)
    tm("send-keys", "-t", TMUX_SESSION, "/steward switch 1", "C-m")
    time.sleep(4)
    capture(screen)
    snapshots["switch"] = open(screen, encoding="utf-8").read()
    snapshots["switch_who"] = f"{member.get('codename')}"
    # after focusing, that cell is "his live window": a header row + 8 body rows.
    # getting the header proves the view really changed instead of staying on the member overview.
    snapshots["switch_head"] = f"{member.get('codename')} · "
    # say something to confirm the input goes to that member, not to boss.
    # use a long reply to observe the live window updating across several samples.
    tm(
        "send-keys",
        "-t",
        TMUX_SESSION,
        SWITCH_TASK,
        "C-m",
    )
    # the focused input is confirmed by notifications; boss's earlier dispatch result must not count as its receipt.
    notice = delivered_notice_prefix(f"{member.get('codename')}")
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

    # while a member speaks, the panel cell must show **the sentence growing right now**.
    # two criteria, both required:
    #   ① the window really has text (not fallback text, not the editor hint line);
    #   ② two captures differ ⇒ it is still growing, not frozen on the previous sentence.
    #
    # Why compare the whole joined sentence with `seen` instead of "two adjacent frames differ":
    # while typing character by character the next frame has only one more character — the **strongest** growth evidence;
    # but when the model starts with a long paragraph, both frames may differ without being "the same sentence growing".
    # Both count as growth, but the comparison must be **cumulative**: adjacent-frame-only comparison also misreads
    # cursor blinking and the scrolling `↑ N lines` counter changing as "growing".
    got_live = ""        # the first frame in which real body text showed up
    grown = ""           # the later frame in which the content really grew / changed
    live_row = ""        # the whole screen of the first frame that showed `▸`
    live_row_text = ""
    trail: list[str] = []  # body text of the window's bottom row per frame (for printing)
    # time series of `▸` lines: "content changed within 0.2s" = really streaming, not frozen.
    live_samples: list[tuple[float, str]] = []
    seen: list[str] = []  # body text per frame, used to judge "getting longer"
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
                # longer text (char by char) or a completely different text (next sentence started) both mean growing.
                if len(" ".join(body)) > len(" ".join(seen[-1])) or body != seen[-1]:
                    grown = text
            seen.append(body)
        # do not stop at the first "content got longer": the fallback tool lines (`$ bash …`) grow too,
        # breaking early would never reach `▸` (measured: 34 frames all in the tool phase, ▸ never sampled).
        # convergence = a ▸ line seen + at least two different window bodies.
        if live_row and grown:
            break
        # sample densely: the model types fast and a 0.5s sample skips whole sentences, showing a frozen frame.
        time.sleep(0.1)
    snapshots["switch_grown"] = grown
    snapshots["switch_first_body"] = " / ".join(first_body)[:160]
    snapshots["switch_grown_body"] = " / ".join(window_content(panel_window(grown)))[:160] if grown else ""
    snapshots["switch_frames"] = str(len({tuple(body) for body in seen}))
    snapshots["switch_live_row"] = live_row_text[:120]
    snapshots["switch_trail"] = " | ".join(trail[-40:])
    # adjacent frames (<=0.25s apart) with different ▸ content ⇒ the screen was streaming at that moment.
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
        print(f"[debug] switch sampled {len(seen)} frames, ▸ rows {len(live_samples)}, tail {len(trail)} frames")
    if not got_live:
        time.sleep(6)
        capture(screen)
        got_live = open(screen, encoding="utf-8").read()
    snapshots["switch_live"] = got_live
    snapshots["switch_said"] = snapshots.get("switch_receipt", "") + got_live

def read_session(session_dir: str, cwd: str) -> tuple[list[dict], str]:
    """Read only the dedicated directory given at startup and verify the single session's project path."""
    files = sorted(name for name in os.listdir(session_dir) if name.endswith(".jsonl"))
    if len(files) != 1:
        return [], f"this round should have exactly one JSONL, found {len(files)}: {session_dir}"
    path = os.path.join(session_dir, files[0])
    try:
        with open(path, encoding="utf-8") as fh:
            entries = [json.loads(line) for line in fh if line.strip()]
    except (OSError, json.JSONDecodeError) as error:
        return [], f"cannot read this round's session {path}: {error}"
    header = entries[0] if entries else {}
    if header.get("type") != "session" or header.get("cwd") != cwd:
        return [], f"the session project path does not match this round: {path}"
    return entries, path


def message_texts(entry: dict, *roles: str) -> list[str]:
    message = entry.get("message") or {}
    if message.get("role") not in roles:
        return []
    content = message.get("content")
    if isinstance(content, str):
        return [content]
    return [part["text"] for part in content or [] if part.get("type") == "text"]


# dispatch tool whitelist: v3 boss dispatch is `create_wf` (1-node shortcut `{target, goal}` or graph `{nodes}`);
# legacy sessions dispatched with `create_task`, and the historical path was talk (conversation/rework only in v3).
# filter by tool name only, not by roster target — the first recipient may be fired or regenerated later and is still the first.
ASSIGN_TOOLS = {"talk", "create_task", "create_wf"}
# codename at the `from` position of a receipt header: `[deliver v1 from <codename>] …` / `[report/done from <codename>] …` / `[reply from <codename>] (task …)`.
RECEIPT_LABEL = re.compile(r"^\[(?:deliver(?:\s+v\d+)?|report/done|reply) from ([^\n]+?)\]")
# task id at the `(task <id>)` position of any receipt header (v3 deliver/report and the legacy `(task <id>, report …)` form).
RECEIPT_TASK_ID = re.compile(r"^\[(?:deliver(?:\s+v\d+)?|report/done|reply) from ([^\n]+?)\] \(task ([\w-]+)")
RECEIPT_HEAD_PREFIXES = ("[deliver ", "[report/done from", "[reply from")
# v3 single-shortcut `create_wf` result text: `Created wf-… -> <codename> …` (src/workflow/graph-engine.ts).
CREATED_CODENAME = re.compile(r"^Created \S+(?: \([^)]*\))? -> ([^\s.\[]+)")


def message_content_text(message: dict) -> str:
    """Plain text of a message: a string content, or the joined `text` parts of a structured content list."""
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "\n".join(
        part.get("text", "") for part in content or [] if isinstance(part, dict) and part.get("type") == "text"
    )


def tool_calls(entry: dict) -> list[dict]:
    """toolCall blocks in assistant messages (with `id` and `arguments`)."""
    message = entry.get("message") or {}
    if message.get("role") != "assistant":
        return []
    return [b for b in message.get("content") or [] if isinstance(b, dict) and b.get("type") == "toolCall"]


def dispatch_codename(message: dict, targets: list[str]) -> str:
    """Codename printed by a v3 single-shortcut `create_wf` result (`Created wf-… -> <codename>`); empty for graphs."""
    if len(targets) != 1:
        return ""
    for line in message_content_text(message).splitlines():
        match = CREATED_CODENAME.match(line.strip())
        if match:
            return match.group(1)
    return ""


def receipt_task_id(entries: list[dict], codename: str, after: int = -1) -> str:
    """Member task id of the first boss receipt from `codename` after entry index `after` (empty when none)."""
    if not codename:
        return ""
    for entry in entries[after + 1 :]:
        for text in message_texts(entry, "user"):
            match = RECEIPT_TASK_ID.match(text)
            if match and match.group(1) == codename:
                return match.group(2)
    return ""


def assignments(entries: list[dict], members: dict[str, dict] | None = None) -> list[dict]:
    """Every task dispatched to a member in the session, in dispatch order.

    toolCall and toolResult must be paired by `toolCallId`: the first root-building result in a real Pi is the
    task boss creates for itself (`create_task({ target: "boss" })` / v3 `create_wf({ target: "boss" })` with
    `details.isBossRoot`); taking the first toolResult blindly treats it as the first dispatch, turning the following
    report/receipt/codename checks red three times over. Recipients of boss/self never count as a dispatch.
    v3 boss dispatch is `create_wf`: its result details are `{ ok, wfId, wfIds, round }` with no `taskId`/`target`/
    `codename` (`src/tools/boss/create-wf.ts`), so the recipient is read from the paired tool call arguments and the
    member task id is bound from the boss receipt (`[deliver v1 from <codename>] (task <id>) …`) in the same session.
    Only the tool result's success is inspected: no requirement that a report exists, no roster filtering.
    """
    calls: dict[str, dict] = {}
    out: list[dict] = []
    for index, entry in enumerate(entries):
        for block in tool_calls(entry):
            key = str(block.get("id") or "")
            if key:
                calls[key] = block
        message = entry.get("message") or {}
        if message.get("role") != "toolResult" or message.get("isError"):
            continue
        name = message.get("toolName")
        if name not in ASSIGN_TOOLS:
            continue
        details = message.get("details") or {}
        block = calls.get(str(message.get("toolCallId") or "")) or {}
        if name == "create_wf":
            # Boss's own root objective (`create_wf({ target: "boss" })`, details.isBossRoot) is never a dispatch.
            if details.get("isBossRoot"):
                continue
            targets = [t for t in tool_call_targets(block) if t.casefold() not in SELF_TARGETS]
            if not targets:
                continue
            text_codename = dispatch_codename(message, targets)
            wf_id = str(details.get("wfId") or "").strip()
            for target in targets:
                codename = str(details.get("codename") or "").strip() or text_codename
                if not codename:
                    codename = recipient_codename(members or {}, {"target": target})
                task_id = str(details.get("taskId") or "").strip()
                if not re.fullmatch(r"[\w-]+", task_id):
                    task_id = receipt_task_id(entries, codename, index)
                out.append({"taskId": task_id, "wfId": wf_id, "target": target, "codename": codename})
            continue
        task_id = details.get("taskId") or ""
        if not re.fullmatch(r"[\w-]+", task_id):
            continue
        target = str(details.get("target") or tool_call_target(block)).strip()
        if not target or target.casefold() in SELF_TARGETS:
            continue
        out.append({"taskId": task_id, "target": target, "codename": details.get("codename") or ""})
    return out


def first_assignment(entries: list[dict], members: dict[str, dict] | None = None) -> dict | None:
    """The first task really dispatched to a **member**; boss's self-created root task does not count."""
    found = assignments(entries, members)
    return found[0] if found else None


def receipt_patterns(task_id: str) -> tuple[re.Pattern[str], re.Pattern[str]]:
    """(boss receipt, legacy receipt), both bound to the exact taskId.

    Only a `submitted for acceptance to boss` (or explorer `auto-closed`) header counts as a boss receipt;
    `(submitted for acceptance to <member>)` only proves delivery to that member, not a boss receipt.
    Legacy `[reply from …] (task <id>, report <id>.md)` requires the report file name to be `<id>.md` (or `<id>.v<N>.md`).
    """
    tid = re.escape(task_id)
    boss = re.compile(
        rf"^\[(?:deliver(?:\s+v\d+)?|report/done) from [^\n]+?\] \(task {tid}\) \((?:submitted for acceptance to boss|investigation complete · auto-closed|提交验收给 boss)\b[^\n)]*\)"
    )
    legacy = re.compile(rf"^\[reply from [^\n]+?\] \(task {tid}, report {tid}(?:\.v\d+)?\.md\)")
    return boss, legacy


def find_task_artifacts(cwd: str, task_id: str) -> list[Path]:
    """Locate versioned deliverables (`members/<dir>/deliverables/<id>.v<N>.md`) or fallback reports for `task_id`."""
    team_root = Path(cwd) / ".pi/steward/teams/default"
    candidates: list[Path] = []
    members_root = team_root / "members"
    if members_root.is_dir():
        candidates.extend(sorted(members_root.glob(f"*/deliverables/{task_id}.v*.md")))
        candidates.extend(sorted(members_root.glob(f"*/deliverables/{task_id}.md")))
    for folder in ("deliverables", "reports"):
        direct = team_root / folder / f"{task_id}.md"
        if direct.is_file():
            candidates.append(direct)
    return candidates


def task_artifact_status(cwd: str, task_id: str) -> tuple[bool, str]:
    """Inspect on-disk deliverable/report artifacts for `task_id` and return `(is_done, detail_line)`."""
    if not task_id:
        return False, ""
    last_detail = ""
    for artifact in find_task_artifacts(cwd, task_id):
        try:
            body = artifact.read_text(encoding="utf-8")
        except OSError:
            continue
        if re.search(r"^# Deliverable:\s+", body, re.MULTILINE):
            return True, f"deliverable {artifact.name}"
        status_line = next((line.strip() for line in body.splitlines() if line.startswith("- status:")), "")
        if status_line:
            last_detail = status_line
        if re.search(r"^- status: done$", body, re.MULTILINE) is not None:
            return True, status_line or "- status: done"
    return False, last_detail


def first_task_result(cwd: str, entries: list[dict]) -> tuple[str, bool, list[str]]:
    """Return the member's first task ID, the deliverable/report completion status and the boss receipt it got."""
    roster = read_members(cwd)
    assignment = first_assignment(entries, roster)
    if not assignment:
        return "", False, []
    task_id = assignment["taskId"]
    if not task_id:
        # v3 create_wf results carry the wfId, not the member task id: bind it from the first boss receipt of that member.
        task_id = receipt_task_id(entries, recipient_codename(roster, assignment))
    if not task_id:
        return "", False, []

    status_done, _ = task_artifact_status(cwd, task_id)
    boss, legacy = receipt_patterns(task_id)
    texts = [
        text
        for entry in entries
        for text in message_texts(entry, "user")
        if text.startswith(RECEIPT_HEAD_PREFIXES)
    ]
    delivered = [text for text in texts if boss.match(text) or legacy.match(text)]
    return task_id, status_done, delivered


def recipient_codename(members: dict[str, dict], assignment: dict) -> str:
    """Codename of the first dispatch's recipient: `details.codename` first, else looked up by name/codename in the roster; empty when unknown."""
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
    # The person is not on the roster and the tool result recorded no codename: without evidence return empty and let the assertion FAIL;
    # never pass the raw recipient as the codename (that is exactly what lets an internal name leak through a receipt).
    return ""


# Root-building tools: v3 `create_wf({ target: "boss" })` and legacy `create_task({ target: "boss" })` (self/me accepted too).
SELF_TARGETS = {"boss", "self", "me"}


def tool_call_args(block: dict) -> dict:
    """Parsed `arguments` of a tool call: in the session it is either a parsed object or a JSON string."""
    raw = block.get("arguments") or block.get("args") or block.get("input")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def tool_call_target(block: dict) -> str:
    """The `target` argument of a tool call (empty when absent)."""
    target = tool_call_args(block).get("target")
    return target.strip() if isinstance(target, str) else ""


def tool_call_targets(block: dict) -> list[str]:
    """Recipients of a dispatch tool call: `target`, or every agent node's `target` in `create_wf({ nodes })`."""
    args = tool_call_args(block)
    out: list[str] = []
    target = args.get("target")
    if isinstance(target, str) and target.strip():
        out.append(target.strip())
    nodes = args.get("nodes")
    if isinstance(nodes, dict):
        for node in nodes.values():
            if isinstance(node, dict) and isinstance(node.get("target"), str) and node["target"].strip():
                out.append(node["target"].strip())
    return out


def root_task_before_hire(entries: list[dict]) -> tuple[bool, str]:
    """Verify the real session order of "boss builds the root task for itself, then submits the first hire".

    The upfront plan confirmation box is gone: boss builds its own root with `create_wf({ target: "boss" })` (v3;
    legacy `create_task({ target: "boss" })` and the self/me spellings are accepted too) and goes straight to the first
    hire, so the old `propose_plan` / `steward-plan` confirmation entries are written by nobody (permanently red).
    Only the order of the two tool calls that really happened in the session is checked here.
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
            if root is None and name in ("create_task", "create_wf"):
                args = tool_call_args(block)
                # v3 root is the 1-node shortcut `create_wf({ target: "boss" })`; a graph `{ nodes }` call is a dispatch.
                graph_call = any(args.get(key) is not None for key in ("nodes", "edges", "output"))
                if tool_call_target(block).casefold() in SELF_TARGETS and (name == "create_task" or not graph_call):
                    root = line
            if name == "hire" and hire is None:
                hire = line
    ordered = root is not None and hire is not None and root < hire
    return ordered, f"root create_wf/create_task(target=boss) at line {root}, first hire at line {hire}"


# Every assertion must register exactly once through `add(...)`. The runtime result count and this registry are compared
# both in `main()` (executed results) and in `preflight()` (source registration points), so deleting a registration or
# short-circuiting the list cannot silently shrink the gate.
EXPECTED_CHECKS = 29


def registry_problems(source: str) -> tuple[int, list[str]]:
    r"""Count `add(...)` registration points through the AST and reject non-derivable predicates.

    AST counting (not a `\n\s+add(` text regex) means a docstring or string literal that merely mentions `add(` cannot
    inflate the count and red the suite. Every `add(...)` call is checked structurally: its predicate may not be a literal
    `True`, a bare lambda, or a call whose callee is a constant/lambda (so `(lambda *a, **k: True)()` is rejected too).
    """
    tree = ast.parse(source)
    calls = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "add"
    ]
    problems: list[str] = []
    for call in calls:
        predicate = call.args[1] if len(call.args) > 1 else next(
            (kw.value for kw in call.keywords if kw.arg == "ok"), None
        )
        if predicate is not None:
            if isinstance(predicate, ast.Constant) and predicate.value is True:
                problems.append(f"literal True predicate: {ast.unparse(call)[:120]}")
            elif isinstance(predicate, ast.Lambda):
                problems.append(f"lambda predicate is not derived from output: {ast.unparse(call)[:120]}")
            elif isinstance(predicate, ast.Call) and isinstance(predicate.func, (ast.Lambda, ast.Constant)):
                problems.append(f"lambda/constant call predicate is not derived from output: {ast.unparse(predicate)[:120]}")
        for arg in [*call.args, *(kw.value for kw in call.keywords)]:
            if isinstance(arg, ast.Constant) and arg.value is True:
                problems.append(f"literal True argument: {ast.unparse(call)[:120]}")
                break
    return len(calls), problems


def preflight(source: str | None = None) -> int:
    """Verify the assertion registry without tmux/pi/model calls (used by check-docs for the README count).

    Prints the registered count so the docs check compares prose against the script's registry rather than against a raw
    `add(` text count. A registration whose predicate is not derived from the observed output is rejected, otherwise a
    permanently green check could be planted.
    """
    source = open(os.path.abspath(__file__), encoding="utf-8").read() if source is None else source
    registrations, problems = registry_problems(source)
    print(f"e2e preflight: registered {registrations} checks (expected {EXPECTED_CHECKS})")
    if registrations != EXPECTED_CHECKS:
        print(f"FAIL  assertion registry mismatch: {registrations} add(...) registration points, expected {EXPECTED_CHECKS}")
        return 1
    if problems:
        print(f"FAIL  {len(problems)} assertion(s) use a non-derived predicate; pass/fail must derive from the observed output")
        for problem in problems:
            print(f"      {problem}")
        return 1
    return 0


def check(cwd: str, session_dir: str, snapshots: dict[str, str]) -> list[tuple[str, bool, str]]:
    results: list[tuple[str, bool, str]] = []

    def add(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    # v3 boss builds the root workflow via `create_wf({ target: "boss" })` (legacy `create_task({ target: "boss" })`)
    # and goes straight to the first hire. This assertion therefore changed its criterion — proving "a root task without a dialog".
    # The root task title comes from the snapshot drive took at the hire admission frame: the root task is archived after closing, a live read is falsely red.
    titles = json.loads(snapshots.get("root_titles", "[]"))
    no_dialog = snapshots.get("saw_plan_dialog") != "true"
    add(
        "no plan confirmation dialog when starting the task (create_wf builds the root task)",
        no_dialog and bool(titles),
        f"root task '{titles[0][:40]}', no plan confirmation dialog throughout"
        if no_dialog and titles
        else f"plan confirmation dialog flashed={not no_dialog}; root task title captured at runtime={titles or 'none'}"
        f"; wait result={snapshots.get('hire_wait_timeout', 'direct hire admitted')}",
    )

    admitted_members = json.loads(snapshots.get("members_after_hire", "{}"))
    hire_frame = snapshots.get("hire_frame", "")
    direct = bool(admitted_members) and snapshots.get("saw_approval_dialog") != "true" and not hire_dialog_visible(hire_frame)
    add(
        "first-batch hire joins the roster directly without an approval dialog",
        direct,
        f"direct roster batch {sorted(admitted_members)}; no approval dialog seen"
        if direct
        else f"members at admission={sorted(admitted_members)}; approval dialog seen={snapshots.get('saw_approval_dialog')}; frame has dialog={hire_dialog_visible(hire_frame)}",
    )
    live = read_members(cwd)
    approval_path = os.path.join(cwd, ".pi/steward/teams/default/approval.json")
    admitted = (
        bool(admitted_members)
        and bool(live)
        and set(admitted_members) <= set(live)
        and not os.path.exists(approval_path)
        and snapshots.get("saw_approval_dialog") != "true"
    )
    add(
        "the directly admitted roster batch is persisted without an approval request",
        admitted,
        f"roster batch {sorted(admitted_members)} persisted; active members={sorted(live)}; approval file present={os.path.exists(approval_path)}; {snapshots.get('hire_wait_timeout', 'joined directly')}",
    )

    entered = snapshots.get("entered", "")
    head = next((ln.strip() for ln in entered.splitlines() if has_talking_to(ln)), "")
    early = snapshots.get("early", "")
    add(
        "entering the mode without `start` also works (the status bar shows up)",
        bool(head),
        head[:100] or "no `steward · talking to …` status bar found",
    )
    # The task name comes from boss's root task goal (tasks.json) and may appear on a wide status bar.
    # The criterion checks the screen against the title **as it was** at the hire admission frame, accepting product truncation with `…` (`status.ts:234`),
    # but never accepting a rewrite into another title (that would mean the user cannot see their own task).
    titled, title_note = False, "no boss root task title captured at runtime (red, not skipped)"
    for title in titles:
        titled, title_note = title_on_status(title, {"entered": entered, "early": early})
        title_note = f"title {title!r}: {title_note}"
        if titled:
            break
    add(
        "the task name is still visible (status row)",
        titled,
        f"the task name is on screen ({title_note})" if titled else f"no task name on screen: {title_note}; status bar={head[:100]}",
    )
    # As soon as the status bar appears, store that frame as the baseline ("entered" reused by every assertion below).
    add(
        "the status bar spells out the dialog target / member count / running count",
        has_talking_to(head) and bool(STATUS_MEMBERS_COUNT.search(head)) and bool(STATUS_RUNNING_COUNT.search(head)),
        head[:120] or "the status bar is incomplete",
    )
    # The full-screen heavy border must be gone: it carries no information and covers pi's own footer.
    railed = [ln for ln in entered.splitlines() if ln.strip().startswith("┃")]
    add("no full-screen heavy frame any more", not railed, "no rails" if not railed else f"{len(railed)} rows still carry the `┃` rail")
    # The native Pi footer: a path line plus a token/context/model line, which must stay visible at all times.
    # Narrow window (56 columns): the status bar and member rows survive, the title is clipped by display width.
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
        "the status bar still fits and stays non-overwide in a narrow (56-column) window",
        narrow_ok,
        f"width {display_width(narrow_head)} columns: {narrow_head.strip()[:90]}" if narrow_head else "no status bar in the narrow window",
    )
    foot = snapshots.get("footer", "")
    # Look for the native path and usage lines at both widths and check there is no Steward status near the footer.
    # The positional contract is not relaxed: the line **immediately above** the usage line must be the cwd basename (no searching upwards for pwd,
    # or a fake footer would slip through). Only "how the usage line is recognized" is relaxed — frames without tokens only have the context segment.
    footer_lines, footer_miss = [], []
    for label, frame in (("wide frame", foot), ("narrow frame", narrow)):
        lines = [line.strip() for line in frame.splitlines() if line.strip()]
        usage = usage_line_index(lines)
        if usage is None:
            footer_miss.append(f"{label} has no usage row")
        elif usage == 0:
            footer_miss.append(f"{label} has no path row above the usage row")
        elif os.path.basename(cwd) not in lines[usage - 1]:
            footer_miss.append(f"{label} previous row is not {os.path.basename(cwd)}: {lines[usage - 1][:60]}")
        elif any("steward ·" in line for line in lines[usage + 1 :]):
            footer_miss.append(f"{label} still has a steward status row below the usage row")
        else:
            footer_lines.append(lines[usage][:100])
    footer_note = " / ".join(footer_lines) or "no native footer found"
    if footer_miss:
        footer_note += "; " + "; ".join(footer_miss)
    add("Pi native footer is visible with no extra status row", len(footer_lines) == 2, footer_note)

    # Check the roster and the receipt spelling both while running and when wrapping up.
    members: dict[str, dict] = {}
    seen_members = snapshots.get("members_seen", "{}")
    try:
        members = json.loads(seen_members)
    except json.JSONDecodeError:
        members = {}
    live = read_members(cwd)
    if live:
        members = {**members, **live}
    named = {name: m.get("codename") for name, m in members.items()}
    add("boss hired members", bool(members), f"members={list(members)}" if members else "team.json missing or empty")
    add(
        "every member carries a codename",
        bool(members) and all(named.values()),
        f"codename={named}" if members else "no members",
    )

    # The panel no longer keeps a member roster: no legacy `1. ● <name> · worker · running` member row in either width,
    # and the status bar is still one line within the width.
    stale_rows = [m.group(0).strip() for frame in (foot, narrow) for m in OLD_ROSTER_ROW.finditer(ANSI_RE.sub("", frame))]
    bars = status_bar_lines(foot)
    add(
        "the panel no longer keeps a permanent member roster",
        not stale_rows and len(bars) == 1,
        f"status bar: {bars[0].strip()[:100]}" if bars and not stale_rows
        else f"roster rows still present: {stale_rows[:2]}" if stale_rows
        else f"status bar rows {len(bars)} (expected 1)",
    )

    busy = snapshots.get("busy", "")
    seen_running = sees_member_running(busy)
    detail = (
        f"the status bar shows N running (first stage wait {snapshots.get('busy_wait', '?')}, "
        f"matched at_ms={snapshots.get('busy_at_ms', '?')})"
        if seen_running
        else f"first stage (waiting for the first running) {snapshots.get('busy_wait', '?')} missed: {snapshots.get('busy_miss', 'no N running in the status bar')}"
    )
    add("running shows up (a member is working)", seen_running, detail)

    after_esc = snapshots.get("after_esc", "")
    state_gone = not has_talking_to(after_esc)
    # Explicit regression criterion (not implicitly covered by the leftover "presses allowed" budget):
    # when idle was already reached before the press (hint says "esc exit"), **only one press** is allowed and a first press that does not exit must be red.
    idle_first_press_missed = (
        snapshots.get("esc_idle_wait") == "idle" and snapshots.get("esc_gone_after") != "press#1"
    )
    esc_ok = state_gone and not idle_first_press_missed
    if esc_ok:
        esc_note = (
            f"the status bar disappeared after esc (hint when pressed={snapshots.get('before_esc_hint', '?')}, "
            f"wait result={snapshots.get('esc_idle_wait', '?')}, pressed {snapshots.get('esc_presses', '?')} times, "
            f"gone after={snapshots.get('esc_gone_after', '?')})"
        )
    elif idle_first_press_missed:
        esc_note = (
            f"pressed esc once in the idle state yet did not leave (hint when pressed={snapshots.get('before_esc_hint', '?')}, "
            f"result={snapshots.get('esc_gone_after', '?')}, pressed {snapshots.get('esc_presses', '?')} times) -- "
            f"this is a real product regression, no extra presses to make it green; frames at {snapshots.get('screen_path', '?')}"
        )
    else:
        esc_note = (
            f"after {snapshots.get('esc_presses', '?')} esc presses the status bar is still there"
            f"(hint when pressed={snapshots.get('before_esc_hint', '?')}, "
            f"wait result={snapshots.get('esc_idle_wait', '?')}) -- "
            f"never reaching idle and never leaving is a real defect, judged red; frames at {snapshots.get('screen_path', '?')}"
        )
    add("esc leaves the mode immediately", esc_ok, esc_note)
    add(
        "esc did not kill pi (it keeps running in the background)",
        snapshots.get("alive_after_esc") == "true",
        f"has-session={snapshots.get('alive_after_esc')}",
    )

    entries, session_path = read_session(session_dir, cwd)
    task_id, done, delivered = first_task_result(cwd, entries)
    _, status_line = task_artifact_status(cwd, task_id)
    report_wait = snapshots.get("report_wait", "")
    waited = f"; settle wait {report_wait}" if report_wait else ""
    add(
        "after exiting the task finishes (report status: done)",
        done,
        (f"task {task_id}: {status_line or 'report missing'}" if task_id else "no boss assignment result found") + waited,
    )
    add("the report gets back to the boss conversation", bool(delivered), delivered[0].splitlines()[0] if delivered else f"this round's session has no boss receipt for task {task_id} (heads addressed to other members do not count): {session_path}")

    # Inspect only the receipt's actual first line, allowing a codename identical to the internal name.
    everyone = {n: m.get("codename") for n, m in members.items()}
    # Deliver/report/legacy reply header prefixes are accepted,
    # while the codename/internal-name criterion is not relaxed: the `from` position may only hold a member's codename.
    bad = [
        n
        for n, code in everyone.items()
        if code != n
        and any(
            re.match(rf"^\[(?:deliver(?:\s+v\d+)?|report/done|reply) from {re.escape(n)}\]", text)
            for text in delivered
        )
    ]
    # Recipient binding: the receipt's `from` must be the codename of **that** member the first task went to,
    # not any roster member's codename (especially after a member was fired or replaced).
    assignment = first_assignment(entries, members)
    wanted = recipient_codename(members, assignment) if assignment else ""
    heads = {m.group(1) for text in delivered if (m := RECEIPT_LABEL.match(text))}
    where = f"recipient {assignment.get('target')}" if assignment else "no first assignment"
    add(
        "receipts use the codename, not the internal name",
        bool(wanted) and heads == {wanted} and not bad,
        f"receipt codenames: {sorted(heads)}, expected: {wanted or 'unknown'} ({where}), leaked internal names: {bad}",
    )

    persisted = sum(
        any(text.lstrip().startswith("[STEWARD ACTIVE") for text in message_texts(entry, "user", "assistant"))
        for entry in entries
    )
    add(
        "injected blocks are not persisted (replay only, never into history)",
        bool(entries) and persisted == 0,
        f"{persisted} injected blocks, checked {session_path}" if entries else session_path,
    )
    planned_ok, planned_detail = root_task_before_hire(entries)
    add("this round builds the root task before the first hire", planned_ok, planned_detail if entries else session_path)

    # The first typed character must not be covered by the left bar (a real v0.4 bug: typing abcdef showed only bcdef).
    typed = snapshots.get("typed", "")
    typed_ok = "abcdef" in typed
    add(
        "the first typed character is visible",
        typed_ok,
        "typing abcdef shows it in full" if typed_ok else "the first character is covered while typing abcdef",
    )

    cost = snapshots.get("cost", "")
    # The cost overview's member list shows only Chinese names or boss (front desk), without English IDs.
    # The gate must be the rendered screen: on-disk usage rows must never stand in for a missing/broken cost view
    # (a member with usage made this pass with no screen evidence at all -- a fake green).
    usage = [m for m in members.values() if (m.get("usage") or {}).get("total")]
    cost_hit = cost_row_pattern(cost_row_names(members)).search(cost)
    add(
        "/steward cost prints per-member tokens and cost",
        bool(cost_hit),
        f"{cost_hit.group('who')} {cost_hit.group('tok')} tok {cost_hit.group('cost')} (after {snapshots.get('cost_wait', 'unknown wait')})"
        if cost_hit
        else f"no member token+cost row on screen after {snapshots.get('cost_wait', 'unknown wait')}; on disk {len(usage)} members have token records",
    )

    # switch: the title must follow, and this sentence must go to that member (no longer boss's).
    switch = snapshots.get("switch", "")
    who = snapshots.get("switch_who", "")
    titled = bool(who) and any(f"{label} {who}" in switch for label in TALKING_TO_LABELS)
    add(
        "/steward switch changes the dialog target (the status bar follows)",
        titled,
        f"the status bar shows talking to {who}" if titled else f"no `talking to {who}` status bar",
    )
    said = snapshots.get("switch_said", "")
    notice = snapshots.get("switch_notice", "")
    member = snapshots.get("switch_member", "")
    routed = bool(notice and notice in said)
    if not routed and member:
        # The notification may vanish between two captures: reconcile by the dispatch text and the reporting member.
        team_root = Path(cwd) / ".pi/steward/teams/default"
        report_candidates = [
            *team_root.glob("members/*/deliverables/*.md"),
            *team_root.glob("deliverables/*.md"),
            *team_root.glob("reports/*.md"),
        ]
        for report in report_candidates:
            raw = report.read_text(encoding="utf-8")
            body, _, _ = raw.partition("\n## Result\n")
            if f"\n- member: {member}\n" in body and f"\n## Task\n\n{SWITCH_TASK}\n" in body:
                routed = True
                break
            if f"({member}," in raw and SWITCH_TASK in raw:
                routed = True
                break
    add(
        "after the switch the message really went to that member",
        routed,
        "matched that member's assignment notice or its report" if routed else "no matching assignment notice and report found",
    )

    # Focus view: the header switches to this member plus his **scroll window** underneath.
    # The criterion must not be a global `┃▸` search: the editor focus hint line itself is `┃▸ talking to …`,
    # which would let "not a single character in the window" pass (the audit rejected that once). All three checks below
    # use `panel_window()` to confine the judgement to the real window between the header row and the separator.
    head = snapshots.get("switch_head", "")
    live = snapshots.get("switch_live", "")
    head_hit = bool(head) and head in live
    rows = panel_window(live)
    add(
        "after the switch the panel expands that member's live window",
        head_hit and rows is not None and len(rows) == 8,
        f"header `{head}` + a fixed 8-row window" if head_hit and rows is not None and len(rows) == 8 else f"missing header or wrong window row count (head={head_hit}, rows={len(rows or [])})",
    )

    # The window must have **body text**: the fallback text (`… thinking (no output yet)`) does not count.
    first_body = snapshots.get("switch_first_body", "")
    add(
        "the window shows the member's real text (not the fallback copy or blank)",
        bool(first_body),
        first_body if first_body else "the window only has the fallback copy or is entirely blank",
    )

    # The decisive one: a `▸` row must have appeared in the window.
    # Why it is stronger than "two captures differ": `▸` exists only when `focusWindow(live)` has a non-empty live,
    # while fallback text (`$ tool` / `… thinking`) and finished sentences all use a two-space prefix.
    # Feeding live as undefined (measured) keeps the other two green and turns only this one red.
    live_row = snapshots.get("switch_live_row", "")
    add(
        "the row of the sentence being written (`▸`) showed up in the window",
        bool(live_row),
        live_row if live_row else "no ▸ row captured (only fallback copy or an already finished sentence)",
    )

    # The window content moves (not frozen on one frame): at least two different body versions were captured.
    # Complementary to the previous check: that one proves "a line is being written", this one proves "the screen updates".
    frames = int(snapshots.get("switch_frames", "0") or 0)
    add(
        "the window content keeps changing (not frozen on one frame)",
        frames >= 2,
        f"captured {frames} distinct window contents" if frames >= 2 else f"only captured {frames}, the screen looks stuck",
    )
    # Stronger evidence (not part of the assertions): print it when a ▸ line happened to change within 0.25s.
    live_changed = snapshots.get("switch_live_changed", "")
    if live_changed:
            print(f"      (extra evidence: ▸ rows {live_changed})")

    # The typo must be fixed, but "fixed into what" must not be pinned (the model may write `Hello, World!`).
    # Also verify the README outside the run directory is untouched byte for byte: with --keep on a user project the model may only touch the subdirectory.
    readme = open(os.path.join(cwd, "README.md"), encoding="utf-8").read()
    low = readme.lower()
    fixed = "recieve" not in low and "helo" not in low and "hello" in low
    untouched = file_sha(snapshots.get("base_readme_path")) == snapshots.get("base_readme_sha")
    add(
        "the README typo is fixed and nothing outside the run directory changed",
        fixed and untouched,
        f"{readme.strip().replace(chr(10), ' ⏎ ')}; outer README untouched={untouched}",
    )

    return results


def registry_checks(expect) -> None:
    """Selfcheck the AST registry guard itself: normal 29 green, docstring `add(` text not counted, lambda-True red.

    These are mutation tests for the gate: they inject synthetic source into `registry_problems` so the guard's own
    failure modes stay pinned without needing a full tmux/model run.
    """
    source = open(os.path.abspath(__file__), encoding="utf-8").read()
    registrations, problems = registry_problems(source)
    expect(
        "the real registry has 29 derived add(...) checks",
        registrations == EXPECTED_CHECKS and not problems,
        f"registered={registrations} problems={problems[:1]}",
    )

    with_docstring = source + '\n"""\nadd("fake", True, "documented example")\n"""\n'
    doc_registrations, doc_problems = registry_problems(with_docstring)
    expect(
        "a docstring mentioning add(...) does not inflate the count",
        doc_registrations == EXPECTED_CHECKS and not doc_problems,
        f"registered={doc_registrations} problems={doc_problems[:1]}",
    )

    mutated = source.replace(
        'add("boss hired members", bool(members),',
        'add("boss hired members", (lambda *a, **k: True)(),',
    )
    assert mutated != source, "the mutation anchor for the lambda-True predicate is missing"
    mutated_registrations, mutated_problems = registry_problems(mutated)
    expect(
        "a lambda-True predicate is rejected as non-derived",
        mutated_registrations == EXPECTED_CHECKS and bool(mutated_problems),
        f"registered={mutated_registrations} problems={mutated_problems[:1]}",
    )


def selfcheck() -> int:
    """Offline deterministic probes: no pi, no tmux, no model call.

    Covers only the pure criteria that easily degrade into "permanently red / permanently spinning" (directory isolation, root task title,
    session order, member first task, status-bar width), plus a real-driver direct-hire regression on fake tmux (including a stale approval-dialog negative control).
    The real model path (whether boss calls `create_wf({ target: "boss" })` before `hire`, whether it really edits the README) can only be verified by `pnpm e2e`.
    """
    results: list[tuple[str, bool, str]] = []

    def expect(name: str, ok: bool, detail: str) -> None:
        results.append((name, ok, detail))

    work = tempfile.mkdtemp(prefix="steward-e2e-selfcheck-")
    try:
        # 1) --keep points at a user project: only a fresh subdirectory inside it may run, the outer README must not change.
        base_readme = os.path.join(work, "README.md")
        with open(base_readme, "w", encoding="utf-8") as fh:
            fh.write("# my own project\n\ndo not touch me\n")
        before = file_sha(base_readme)
        cwd = isolate_workdir(work)
        seeded, _ = seed_workdir(cwd)
        expect(
            "--keep runs in a subdirectory and leaves the outer README alone",
            os.path.dirname(cwd) == work and seeded and file_sha(base_readme) == before,
            f"cwd={os.path.relpath(cwd, work)} seeded demo README={seeded}",
        )

        # 2) The task name comes from boss's root task (the active one) goal with the files/context/… tail stripped; v1 ledgers read the same.
        proj = os.path.join(work, "proj")
        os.makedirs(os.path.join(proj, ".pi/steward/teams/default"))
        with open(os.path.join(proj, ".pi/steward/teams/default/tasks.json"), "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "version": 2,
                    "tasks": [
                        {"taskId": "t-old", "target": "boss", "text": "old task\n", "state": "done"},
                        {
                            "taskId": "t-live",
                            "target": "boss",
                            "text": "fix the typo in the README\n- files: README.md\n- verify: read the file\n",
                            "state": "active",
                        },
                        {"taskId": "t-sub", "target": "worker", "text": "subtask\n", "state": "active"},
                    ],
                },
                fh,
                ensure_ascii=False,
            )
        expect(
            "the root task takes the goal of the active entry",
            boss_task_title(proj) == "fix the typo in the README" and boss_root_titles(proj)[0] == "fix the typo in the README",
            repr(boss_root_titles(proj)),
        )
        with open(os.path.join(proj, ".pi/steward/teams/default/tasks.json"), "w", encoding="utf-8") as fh:
            json.dump({"tasks": [{"taskId": "t-v1", "target": "boss", "text": "v1 task\n", "state": "active"}]}, fh)
        expect("the v1 ledger also yields the root task", boss_task_title(proj) == "v1 task", repr(boss_task_title(proj)))

        def call(name: str, call_id: str = "", **arguments) -> dict:
            block = {"type": "toolCall", "name": name, "arguments": arguments}
            if call_id:
                block["id"] = call_id
            return {"message": {"role": "assistant", "content": [block]}}

        def result(name: str, call_id: str, text: str = "", **details) -> dict:
            message = {"role": "toolResult", "toolName": name, "toolCallId": call_id, "details": details}
            if text:
                message["content"] = [{"type": "text", "text": text}]
            return {"message": message}

        # v3 session shape: boss builds its root workflow with `create_wf({ target: "boss" })` (details.isBossRoot).
        current_flow = [
            {"type": "message", "message": {"role": "user", "content": "fix the README"}},
            call("read", path="README.md"),
            call("create_wf", target="boss", goal="fix the typo in the README"),
            call("hire", members=[{"name": "Max", "role": "worker"}]),
        ]
        legacy_root_flow = [
            call("create_task", target="boss", goal="fix the typo in the README"),
            call("hire", members=[{"name": "Max", "role": "worker"}]),
        ]

        # 3) The self-built root task precedes the first hire; inverted order and target=self each fail on their own.
        v3_root_ok, v3_root_detail = root_task_before_hire(current_flow)
        legacy_root_ok, legacy_root_detail = root_task_before_hire(legacy_root_flow)
        expect(
            "v3 create_wf(target=boss) before the first hire (legacy create_task still accepted)",
            v3_root_ok and legacy_root_ok,
            f"v3: {v3_root_detail}; legacy: {legacy_root_detail}",
        )
        relaxed = root_task_before_hire([call("create_wf", target="self", goal="x"), call("hire", members=[])])
        expect("create_wf(target=self) also counts as a self-built root task", *relaxed)
        reversed_flow = root_task_before_hire([call("hire", members=[]), call("create_wf", target="boss", goal="x")])
        expect("a reversed order is red", not reversed_flow[0], reversed_flow[1])

        # 3') Real Pi v3 session shape: create_wf({ target: "boss" }) builds the root workflow (details.isBossRoot),
        #     then create_wf dispatches a member (details carries wfId only — no taskId/target/codename) and the boss
        #     receipt binds the member task id; the first task must not be shadowed by the root workflow.
        roster = {"audit-member": {"codename": "Quinn"}}
        with open(os.path.join(proj, ".pi/steward/teams/default/team.json"), "w", encoding="utf-8") as fh:
            json.dump({"members": roster}, fh)
        v3_flow = [
            call("create_wf", "c1", target="boss", goal="fix the typo in the README"),
            result(
                "create_wf",
                "c1",
                text="Root workflow t-root created (fix the typo in the README).",
                ok=True,
                wfId="t-root",
                wfIds=["t-root"],
                isBossRoot=True,
            ),
            call("hire", "c2", members=[{"name": "audit-member", "role": "worker"}]),
            result("hire", "c2", ok=True, status="admitted", requestId="hire-1"),
            call("create_wf", "c3", nodes={"work": {"target": "audit-member", "goal": "fix the typo in the README"}}),
            result(
                "create_wf",
                "c3",
                text="[wf-demo] running · wt:wf-demo\n  entry → work\n  ● work  audit-member · t-member\n      └──→ return",
                ok=True,
                wfId="wf-demo",
                wfIds=["wf-demo"],
                round=1,
            ),
            {"message": {"role": "user", "content": "[reply from Quinn] (task t-member, report t-member.md)\nDone."}},
        ]
        # Legacy create_task session shape stays compatible.
        real_flow = [
            call("create_task", "c1", target="boss", goal="fix the typo in the README"),
            result("create_task", "c1", taskId="t-root", target="boss"),
            call("hire", "c2", members=[{"name": "audit-member", "role": "worker"}]),
            result("hire", "c2", ok=True, status="admitted", requestId="hire-1"),
            call("create_task", "c3", target="audit-member", goal="fix the typo in the README"),
            result("create_task", "c3", taskId="t-member", target="audit-member"),
            {"message": {"role": "user", "content": "[reply from Quinn] (task t-member, report t-member.md)\nDone."}},
        ]
        first = first_assignment(v3_flow, roster)
        legacy_first = first_assignment(real_flow)
        expect(
            "the first assignment skips self-built root tasks and takes the v3 create_wf member dispatch (legacy create_task still accepted)",
            bool(first)
            and first["taskId"] == "t-member"
            and first["target"] == "audit-member"
            and first["wfId"] == "wf-demo"
            and bool(legacy_first)
            and legacy_first["taskId"] == "t-member"
            and legacy_first["target"] == "audit-member",
            f"v3={first!r} legacy={legacy_first!r}",
        )
        expect(
            "no first assignment when only a root task exists (v3 create_wf root and legacy create_task root)",
            first_assignment(v3_flow[:2], roster) is None and first_assignment(real_flow[:2]) is None,
            repr((first_assignment(v3_flow[:2], roster), first_assignment(real_flow[:2]))),
        )
        # v3 1-node shortcut form: `Created wf-… -> <codename>` names the recipient without a roster,
        # and the member task id is bound from the boss receipt (create_wf details never carry a taskId).
        shortcut_flow = [
            call("create_wf", "s1", target="Quinn", goal="fix the typo in the README"),
            result("create_wf", "s1", text="Created wf-demo -> Quinn.", ok=True, wfId="wf-demo", wfIds=["wf-demo"], round=1),
            {
                "message": {
                    "role": "user",
                    "content": "[deliver v1 from Quinn] (task t-member) (submitted for acceptance to boss)\n## Summary\n\nFixed typo.",
                }
            },
        ]
        shortcut_first = first_assignment(shortcut_flow)
        tid, _, delivered = first_task_result(proj, v3_flow)
        expect(
            "the member task's boss receipt pairs correctly (v3 create_wf wfId binds the task id from the receipt)",
            tid == "t-member"
            and bool(delivered)
            and bool(shortcut_first)
            and shortcut_first["target"] == "Quinn"
            and shortcut_first["codename"] == "Quinn"
            and shortcut_first["taskId"] == "t-member",
            repr((tid, delivered, shortcut_first)),
        )
        unresolved = first_assignment(v3_flow)
        expect(
            "the receipt codename binds to the first-assignment member",
            recipient_codename(roster, unresolved or {}) == "Quinn"
            and first["codename"] == "Quinn"
            and unresolved["taskId"] == "",
            repr((recipient_codename(roster, unresolved or {}), first, unresolved)),
        )
        deliv_dir = os.path.join(proj, ".pi/steward/teams/default/members/audit-member/deliverables")
        os.makedirs(deliv_dir, exist_ok=True)
        with open(os.path.join(deliv_dir, "t-member.v1.md"), "w", encoding="utf-8") as fh:
            fh.write("# Deliverable: t-member (v1)\n\n## Summary\n\nFixed typo.\n")
        deliver_flow = [
            *v3_flow[:-1],
            {
                "message": {
                    "role": "user",
                    "content": "[deliver v1 from Quinn] (task t-member) (submitted for acceptance to boss)\n## Summary\n\nFixed typo.",
                }
            },
        ]
        d_tid, d_done, d_delivered = first_task_result(proj, deliver_flow)
        d_heads = {m.group(1) for text in d_delivered if (m := RECEIPT_LABEL.match(text))}
        expect(
            "versioned deliver receipt and per-member deliverable file are recognized end to end",
            d_tid == "t-member" and d_done and bool(d_delivered) and d_heads == {"Quinn"},
            repr((d_tid, d_done, d_delivered, d_heads)),
        )

        # 4) Status-bar criteria: full/truncated counts as visible, a rewrite fails, a narrow screen has no task segment.
        title = "fix the typo in the README"
        wide = f"── steward · 对话对象 boss [1/3] · 3 人 · 1 运行 · {title} ──── esc 中断 ─"
        narrow = "── steward · 对话对象 boss [1/4] · 3 人 · 1 运行 ──── esc 中断 ─"
        expect("the status-bar task segment parses", status_task_segment(wide) == title, repr(status_task_segment(wide)))
        expect("a fully visible title passes", *title_visible(title, {"entered": status_task_segment(wide)}))
        expect("the product truncating to a title prefix still counts as visible", *title_visible("fix the typo in the README and get e2e green", {"entered": "fix the typo in the README and get…"}))
        expect("a rewritten title is red", not title_visible(title, {"entered": "change some other thing"})[0], "a different title does not pass")
        expect("a narrow status row has no task segment", status_task_segment(narrow) == "", repr(status_task_segment(narrow)))

        # 4b) Minimal coverage of the en default path (`config.json` without language ⇒ en):
        #      status bar / esc hint / legacy hire approval box detection / cost view boss label are all judgeable in both languages.
        en_title = "Fix the typo in README"
        en_wide = f"── steward · talking to boss [1/3] · 3 members · 1 running · {en_title} ──── esc interrupt ─"
        en_narrow = "── steward · talking to boss [1/4] · 3 members · 1 running ──── esc interrupt ─"
        expect("the en status bar task segment parses", status_task_segment(en_wide) == en_title, repr(status_task_segment(en_wide)))
        expect("an en narrow status row has no task segment", status_task_segment(en_narrow) == "", repr(status_task_segment(en_narrow)))
        expect("the en status bar counts as a member working", sees_member_running(en_wide), en_wide)
        expect(
            "the en status bar member/running counts are detectable",
            bool(STATUS_MEMBERS_COUNT.search(en_wide)) and bool(STATUS_RUNNING_COUNT.search(en_wide)),
            en_wide,
        )
        expect(
            "the esc hint is recognized in both en and zh",
            esc_hint_of(en_wide) == "esc interrupt" and esc_hint_of(wide) == "esc 中断",
            f"en={esc_hint_of(en_wide)} zh={esc_hint_of(wide)}",
        )
        en_bar = "── steward · talking to boss [1/3] · 3 members · 1 running" + " " + "─" * 4 + " esc interrupt ─"
        expect("en filler dashes are measured exactly", status_fill(en_bar) == 4, repr(status_fill(en_bar)))
        zh_dialog = "● 雇佣审批 · hire-test\n  同意雇佣\n  拒绝雇佣\n"
        en_dialog = "● Hire approval · hire-test\n  Approve hire\n  Refuse hire\n"
        expect(
            "the legacy hire approval box is detectable in both en and zh",
            hire_dialog_hit(zh_dialog, "hire-test")
            and hire_dialog_hit(en_dialog, "hire-test")
            and hire_dialog_visible(zh_dialog)
            and hire_dialog_visible(en_dialog),
            f"zh={hire_dialog_visible(zh_dialog)} en={hire_dialog_visible(en_dialog)}",
        )
        expect(
            "an approval box without an id or approve action is not a hit (negative control)",
            not hire_dialog_hit(en_dialog, None)
            and not hire_dialog_hit(en_dialog, "other-id")
            and not hire_dialog_visible("● Hire approval · hire-test\n  Refuse hire\n"),
            "a missing id, a mismatched id, or a missing approve action must not hit",
        )
        expect(
            "the cost view boss label is detectable in both en and zh",
            bool(re.search(BOSS_COST_LABEL_RE, "boss(前台)")) and bool(re.search(BOSS_COST_LABEL_RE, "boss(front desk)")),
            BOSS_COST_LABEL_RE,
        )
        zh_notice = "● 已送给 Quinn（taskId=t-member），完工后报告会回来"
        en_notice = "● Delivered to Quinn (taskId=t-member); the report will come back when done"
        expect(
            "the delivered assignment notice matches production copy in both en and zh",
            delivered_notice_seen(en_notice, "Quinn", "en")
            and delivered_notice_seen(zh_notice, "Quinn", "zh")
            and not delivered_notice_seen("delivered to Quinn (taskId=t-member)", "Quinn", "en")
            and not delivered_notice_seen("已送给 Quinn (taskId=t-member)", "Quinn", "zh"),
            f"en={delivered_notice_seen(en_notice, 'Quinn', 'en')} zh={delivered_notice_seen(zh_notice, 'Quinn', 'zh')}",
        )
        # `/steward cost` / `/steward view` copy is derived from the production sources (`src/tui/cost/render.ts` /
        # `src/tui/view/text.ts`) instead of a hand-written fixture, so a production copy drift that breaks the runtime
        # matcher (`COST_VIEW_TITLE`) or removes a `TXT` entry turns this red instead of staying falsely green.
        cost_title_pair = production_bi_after(COST_RENDER_SOURCE, "const title =")
        cost_badge = production_cost_badge_template()
        expect(
            "the cost view title row is derived from production and matches the runtime regex",
            bool(cost_title_pair)
            and bool(COST_VIEW_TITLE.search(cost_title_pair[0]))
            and bool(COST_VIEW_TITLE.search(cost_title_pair[1]))
            and cost_title_pair[0].strip() != cost_title_pair[1].strip()
            and bool(cost_badge)
            and " tok · " in cost_badge,
            f"title={cost_title_pair!r} badge={cost_badge!r}",
        )
        thinking_hint_pair = production_text_entry("thinkingHint")
        thinking_pair = production_text_entry("thinking")
        en_thinking_hint = production_view_thinking_hint("en")
        expect(
            "the view panel thinking indicator copy is derived from production in both languages",
            bool(thinking_hint_pair)
            and bool(thinking_pair)
            and bool(thinking_hint_pair[0])
            and bool(thinking_hint_pair[1])
            and thinking_hint_pair[0] != thinking_hint_pair[1]
            and "{icon}" in thinking_pair[0]
            and "{dur}" in thinking_pair[0]
            and bool(en_thinking_hint)
            and f"● boss · {en_thinking_hint}\n" in normal_driver_frame(),
            f"hint={thinking_hint_pair!r} thinking={thinking_pair!r}",
        )

        # 5) The filler line is measured against the real format at src/tui/ui.ts:471-514: `left + " " + "─"*fill + " " + right + " ─"`,
        #    the task separator ` · ` is 3 columns wide; the real title width must be computed correctly too (emoji are not 1 column).
        def bar(fill: int, right: str = "esc 中断") -> str:
            return "── steward · 对话对象 boss [1/3] · 3 人 · 1 运行" + " " + "─" * fill + f" {right} ─"

        long_title = "the terminal end-to-end test still waits for the removed plan dialog and its derived legacy assertions"
        expect("filler dashes are measured exactly on the real format", status_fill(bar(4)) == 4, repr(status_fill(bar(4))))
        expect("measured exactly without a right-hand hint too", status_fill(bar(7, "")) == 7, repr(status_fill(bar(7, ""))))
        expect("when the task name truly does not fit, yielding the whole segment passes", *title_on_status(long_title, {"entered": bar(4)}))
        roomy = title_on_status(title, {"entered": bar(40)})
        expect("fits but no task name laid in is red", not roomy[0], roomy[1])

        # 6) Wrap-up: on failure keep an uploadable scene (with secrets redacted), only success honours STEWARD_E2E_CLEANUP,
        #    and --keep never deletes anything.
        registry_checks(expect)
        retention_checks(expect, work)

        # 7) Driver layer: run the real `await_direct_hire` on fake tmux (not just matching screen text).
        driver_layer_checks(expect, work)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")
    passed = sum(1 for _, ok, _ in results if ok)
    print(f"{passed}/{len(results)} checks passed")
    return 0 if passed == len(results) else 1


def retention_checks(expect, work: str) -> None:
    """Run the three wrap-up states through the real `main()`: failure keeps redacted evidence, success cleans up, `--keep` never deletes.

    The fixture really runs main (only drive/check are replaced by synthetic implementations); what is asserted is end-to-end wrap-up behaviour,
    not string matching against the workflow YAML.
    """
    from unittest.mock import patch

    secret = "sk-test-redaction-canary"
    root = os.path.join(work, "retain")

    def fake_drive(cwd, screen, session_dir, budget, busy_budget):
        # Like the real drive: the screen snapshot lands in screen, stderr lands in cwd/pi.stderr.log.
        with open(screen, "w", encoding="utf-8") as fh:
            fh.write(f"FAIL some assertion\napi_key={secret}\n")
        with open(os.path.join(cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write(f"Authorization: Bearer {secret}\nstack\n")
        os.makedirs(os.path.join(cwd, "pi-session-fixture"), exist_ok=True)
        with open(os.path.join(cwd, "pi-session-fixture", "session.jsonl"), "w", encoding="utf-8") as fh:
            fh.write("private session\n")
        os.makedirs(os.path.join(cwd, ".pi/steward/teams/default"), exist_ok=True)
        with open(os.path.join(cwd, ".pi/steward/teams/default/team.json"), "w", encoding="utf-8") as fh:
            fh.write("{}\n")
        return {"screen_path": screen}

    # The synthetic results must still satisfy main()'s executed-count gate (EXPECTED_CHECKS), otherwise every fixture run would be
    # rejected for "results fewer than registered checks" instead of exercising the wrap-up branch it is meant to pin.
    failing = lambda *a, **k: [  # noqa: E731
        ("synthetic assertion", i != 0, "deliberately red" if i == 0 else "deliberately green")
        for i in range(EXPECTED_CHECKS)
    ]
    passing = lambda *a, **k: [("synthetic assertion", True, "deliberately green")] * EXPECTED_CHECKS  # noqa: E731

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
        # Failure/crash pins the directory with `--keep` for assertions; the success branch deliberately omits --keep to verify automatic cleanup.
        # `pin_keep` can force whether --keep is passed: the empty-result case must be able to not pin, to prove the scene is not deleted.
        pinned = (keep_dir is not None or check_impl is not passing) if pin_keep is None else pin_keep
        argv = ["e2e-tui.py", "--keep", base] if pinned else ["e2e-tui.py"]
        # A nested main() prints its own PASS/FAIL lines to stdout: capture them and drop them as fixture noise,
        # so an all-green selfcheck output does not mix in the deliberately red synthetic assertions; capture again when asserting diagnostic text.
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
        except BaseException as err:  # noqa: BLE001 — the fixture only collects, never swallows; handed over explicitly via error_sink
            raised = err
        finally:
            # On the exception path main()'s `finish_run` "debug scene kept" notice must be captured too,
            # otherwise only "the exception still propagates" can be asserted, not "both the scene and the copy are there"; hence the finally.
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
        "keeps the run directory and both evidence copies on failure",
        code == 1 and os.path.isfile(screened) and os.path.isfile(stderr_log),
        f"exit={code} dir={'present' if os.path.isdir(base) else 'gone'}",
    )
    expect("the artifact holds only the screen snapshot and Pi stderr", exposed == ["pi.stderr.log", "screen.log"], f"artifact={exposed}")
    leaked = [p for p in exposed if secret in open(os.path.join(artifacts, p), encoding="utf-8").read()]
    expect("the uploaded copy redacts the raw API key", not leaked, f"leaked files={leaked}")
    expect(
        "local raw logs stay untouched (only copies are redacted)",
        secret in open(screened, encoding="utf-8").read() and "FAIL some assertion" in open(screened, encoding="utf-8").read(),
        "the local original was rewritten in place or lost content",
    )

    pass_said: list[str] = []
    code, _, artifacts = run("pass", passing, capture=pass_said, pin_keep=False)
    pass_log = pass_said[0] if pass_said else ""
    pass_field = next((line.split(":", 1)[1].strip() for line in pass_log.splitlines() if line.startswith("working directory:")), "")
    pass_run = os.path.dirname(pass_field) if pass_field else ""
    expect(
        "success respects STEWARD_E2E_CLEANUP for cleanup",
        code == 0 and bool(pass_run) and not os.path.exists(pass_run),
        f"exit={code} real run dir={pass_run!r} leftover={bool(pass_run) and os.path.exists(pass_run)}",
    )
    expect("the success branch creates no artifact directory", not os.path.exists(artifacts), f"leftover={os.path.exists(artifacts)}")

    # Without --keep but with STEWARD_E2E_CLEANUP=1, a failure must still keep the real run directory.
    unpinned_fail_said: list[str] = []
    uf_code, _, uf_artifacts = run("unpinned-fail", failing, capture=unpinned_fail_said, pin_keep=False)
    uf_log = unpinned_fail_said[0] if unpinned_fail_said else ""
    uf_field = next((line.split(":", 1)[1].strip() for line in uf_log.splitlines() if line.startswith("working directory:")), "")
    uf_run = os.path.dirname(uf_field) if uf_field else ""
    try:
        expect(
            "on failure without --keep, STEWARD_E2E_CLEANUP=1 must not delete the real run directory",
            uf_code == 1 and bool(uf_run) and os.path.isdir(uf_run) and os.path.isfile(os.path.join(uf_field, "screen.log")),
            f"exit={uf_code} run dir={uf_run!r}",
        )
    finally:
        if uf_run and os.path.isdir(uf_run):
            shutil.rmtree(uf_run, ignore_errors=True)

    # No assertion ran: `all([])` is always True, so the old implementation went green, exited 0 and cleaned up as success, deleting the only failure scene,
    # leaving Nightly nothing to upload. Runs the real main() with a stub check returning [] (same construction as the audit department).
    # This one deliberately passes no --keep (pin_keep=False) and sets STEWARD_E2E_CLEANUP=1: the old implementation rmtree'd
    # the mkdtemp run directory, the new one must keep the scene. Because without --keep the directory name is decided by mkdtemp,
    # take the real path from main()'s own "working directory" line rather than the base assembled by run().
    empty = lambda *a, **k: []  # noqa: E731
    empty_said: list[str] = []
    code, empty_base, artifacts = run("empty", empty, capture=empty_said, pin_keep=False)
    empty_log = empty_said[0] if empty_said else ""
    field = next((line.split(":", 1)[1].strip() for line in empty_log.splitlines() if line.startswith("working directory:")), "")
    empty_run = os.path.dirname(field) if field else ""
    empty_exposed = sorted(os.listdir(artifacts)) if os.path.isdir(artifacts) else []
    expect(
        "no assertion executed must be red, exit 1 and keep the scene",
        code == 1 and bool(empty_run) and os.path.isdir(empty_run) and os.path.isfile(os.path.join(field, "screen.log")),
        f"exit={code} run dir={'present' if empty_run and os.path.isdir(empty_run) else 'gone'}",
    )
    expect(
        "an empty result also takes the failure-artifact branch (redacted copies are still written)",
        empty_exposed == ["pi.stderr.log", "screen.log"],
        f"artifact={empty_exposed}",
    )
    expect(
        "an empty result yields a readable diagnostic and still prints the scene path",
        "no assertion was executed" in empty_log and "troubleshooting scene kept" in empty_log,
        f"diagnostic={'yes' if 'no assertion was executed' in empty_log else 'no'} scene hint={'yes' if 'troubleshooting scene kept' in empty_log else 'no'}",
    )
    # This one deliberately goes through mkdtemp (no --keep) and deletes the kept scene afterwards,
    # so every --selfcheck does not leak a steward-e2e-* directory into /tmp.
    if empty_run:
        shutil.rmtree(empty_run, ignore_errors=True)
    # One result fewer than the registry: the executed-vs-registered gate must reject it instead of letting a short-circuit
    # shrink the check list (the failure branch keeps the scene for evidence, so it is removed here too).
    short = lambda *a, **k: [("synthetic assertion", True, "deliberately green")] * (EXPECTED_CHECKS - 1)  # noqa: E731
    short_said: list[str] = []
    short_code, _, _ = run("short", short, capture=short_said, pin_keep=False)
    short_log = short_said[0] if short_said else ""
    short_field = next((line.split(":", 1)[1].strip() for line in short_log.splitlines() if line.startswith("working directory:")), "")
    short_run = os.path.dirname(short_field) if short_field else ""
    expect(
        "fewer executed results than registered checks must be red with a count diagnostic",
        short_code == 1 and "assertion count mismatch" in short_log and "registered 29" in short_log,
        f"exit={short_code} has_diagnostic={'assertion count mismatch' in short_log}",
    )
    if short_run:
        shutil.rmtree(short_run, ignore_errors=True)

    # An exception during result handling: the old implementation had gather outside the protection block, so an exception skipped `finish_run` —
    # local raw screen.log / pi.stderr.log stayed in place simply because the cleanup branch was skipped, but nobody printed "debug scene kept"
    # and there was no downloadable redacted copy, leaving Nightly with an evidence-free Traceback.
    # Both throw sites are checked once: `list(results)` not iterable (read phase) and an entry that is not a triple (unpack phase);
    # the `run()` fixture is used directly (not another nested patch) and the exception is caught by `error_sink`.
    class Uniterable:
        def __iter__(self):
            raise TypeError("result object is not iterable")

    for case, check_impl, expectation in (
        ("uniterable", lambda *a, **k: Uniterable(), (TypeError, "result object is not iterable")),
        ("malformed", lambda *a, **k: [("only two items", False)], (ValueError, "not enough values to unpack")),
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
        # Both copies must really be redacted: only checking "the file exists" would green an empty or unredacted copy.
        copies = [open(os.path.join(raised_artifacts, n), encoding="utf-8", errors="replace").read() for n in uploaded]
        expect(
            f"the result {'read' if case == 'uniterable' else 'unpack'} stage raised: the original exception still propagates and the scene plus both redacted copies survive",
            code is None
            and isinstance(err, expectation[0])
            and expectation[1] in str(err)
            and local
            and uploaded == ["pi.stderr.log", "screen.log"]
            and all(secret not in body and REDACTED in body for body in copies)
            and "troubleshooting scene kept" in (said[0] if said else ""),
            f"exception={type(err).__name__ if err else 'none'} local scene={'present' if local else 'gone'} copies={uploaded} redacted={'yes' if uploaded and all(REDACTED in b for b in copies) else 'no'}",
        )

    code, base, artifacts = run("keep", passing, keep_dir=os.path.join(root, "keep"))
    expect("success with an explicit --keep does not clean up", code == 0 and os.path.isdir(base), f"exit={code}")

    # Real screen wrapping: in an 80-column pane a long credential is soft-wrapped by the terminal into several segments (2 here); no residue may remain in the copy.
    wide = "sk-proj-" + "".join(chr(0x30 + i % 10) + chr(0x61 + i % 26) for i in range(56))

    def wrap_drive(cwd, screen, session_dir, budget, busy_budget):
        # Wrapped at 80 columns: prefix + 38 characters per line, line breaks as newline + continuation indent (the actual shape of terminal wrapping).
        chunks = [wide[i : i + 38] for i in range(0, len(wide), 38)]
        with open(screen, "w", encoding="utf-8") as fh:
            fh.write("FAIL hand the failure up to the network layer\n")
            fh.write("OPENAI_API_KEY=" + chunks[0] + "\n")
            for chunk in chunks[1:]:
                fh.write("  " + chunk + "\n")
        with open(os.path.join(cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write("request failed: 401\nAuthorization: Bearer " + "\n".join(chunks) + "\n")
        return {"screen_path": screen}

    code, base, artifacts = run("wrap", failing, drive_impl=wrap_drive, api_key=wide)
    wrap_cwd = os.path.join(base, os.listdir(base)[0])
    wrap_screen = os.path.join(wrap_cwd, "screen.log")
    # Expected values and normalization are hand-written in this case: deriving them from the production functions `_secret_fragments` / `_compact_for_match`
    # would break the assertion together with the implementation (a P1 flagged by the audit department).
    probes = [wide[i : i + 8] for i in (0, 13, 27, 38, 44)]

    def unfold(body: str) -> str:
        """Test-local wrap normalization: strip newlines, line-indent and border characters (no production helper call)."""
        return "".join(ch for ch in body if ch not in "\r\n \u2500\u2501\u2502\u2503\u256d\u2570\u2571\u2572")

    uploaded = ["screen.log", "pi.stderr.log"]
    residual: list[str] = []
    for name in uploaded:
        path = os.path.join(artifacts, name)
        if not os.path.isfile(path):
            residual.append(f"{name} missing")
            continue
        body = open(path, encoding="utf-8").read()
        flat = unfold(body)
        residual += [f"{name}:{probe}" for probe in probes if probe in body or probe in flat]
    # The fixture must really wrap (at least 3 lines: header + first segment + continuation); wrapping itself needs the unredacted local scene,
    # because the copy merges the cross-line range into one `[redacted]` and the wrap trace naturally disappears from it.
    local_body = open(wrap_screen, encoding="utf-8").read()
    local_stderr = open(os.path.join(wrap_cwd, "pi.stderr.log"), encoding="utf-8").read()
    wrapped_lines = max(len(local_body.splitlines()), len(local_stderr.splitlines())) >= 3
    expect(
        "credential fragments after line-wrapping never reach the uploaded copy",
        code == 1 and not residual and wrapped_lines,
        f"exit={code} wrapped={'yes' if wrapped_lines else 'no'} residual={residual[:3] or 'none'}",
    )
    expect(
        "in the wrapped case the local original stays untouched and the error text is unchanged",
        "401" in local_stderr
        and "FAIL hand the failure up to the network layer" in local_body
        and wide in _compact_for_match(local_body)[0]
        and wide in _compact_for_match(local_stderr)[0],
        f"stderr401={'401' in local_stderr} stitched={'yes' if wide in _compact_for_match(local_body)[0] else 'no'}",
    )

    # Short synthetic credential (<8 characters, shorter than the fragment window): the whole string must be masked, with surrounding text untouched.
    short_key = "s3cr37"
    short_body = f"OPENAI_API_KEY={short_key}\nreason=invalid_api_key ({short_key})\n"

    def short_drive(cwd, screen, session_dir, budget, busy_budget):
        with open(screen, "w", encoding="utf-8") as fh:
            fh.write("FAIL authentication rejected\n" + short_body)
        with open(os.path.join(cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write(short_body)
        return {"screen_path": screen}

    code, base, artifacts = run("short", failing, drive_impl=short_drive, api_key=short_key)
    short_cwd = os.path.join(base, os.listdir(base)[0])
    short_uploaded = [open(os.path.join(artifacts, n), encoding="utf-8").read() for n in uploaded]
    expect(
        "a short synthetic credential is masked wholesale without touching surrounding text",
        code == 1 and all(short_key not in body for body in short_uploaded) and "reason=invalid_api_key" in short_uploaded[1],
        f"exit={code} residual={[n for n, b in zip(uploaded, short_uploaded) if short_key in b] or 'none'} surrounding text intact={'reason=invalid_api_key' in short_uploaded[1]}",
    )
    expect(
        "short credentials are redacted only in copies (local originals untouched)",
        short_key in open(os.path.join(short_cwd, "screen.log"), encoding="utf-8").read(),
        "the credential inside the local screen.log was erased in place",
    )

    # The fragment table is the hand-written sequence of 8-character windows (expected values hard-coded in this case, not derived from production).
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
        "the fragment table equals the hand-written 8-character window sequence",
        actual_windows == expected_windows,
        f"actual={len(actual_windows)} expected={len(expected_windows)}",
    )

    # Deduplicate repeated windows: the same 8-character fragment of a fixed credential enters the table only once, avoiding repeated entries at one position.
    repetitive = "abababab" * 4
    fragments_of = _secret_fragments(repetitive)
    expect(
        "repeated windows deduplicate (each fragment enters the table once)",
        len(fragments_of) == len(set(fragments_of)),
        f"entries={len(fragments_of)} deduped={len(set(fragments_of))}",
    )

    # The redaction step itself throws: no plaintext may remain in the upload directory (the old copy-then-redact version fails here).
    raise_dir = os.path.join(root, "redact-raise")
    os.makedirs(raise_dir, exist_ok=True)
    raise_src = os.path.join(root, "raise-src")
    os.makedirs(raise_src, exist_ok=True)
    raise_screen = os.path.join(raise_src, "screen.log")
    with open(raise_screen, "w", encoding="utf-8") as fh:
        fh.write(f"FAIL some assertion api_key={secret}\n")
    with open(os.path.join(raise_src, "pi.stderr.log"), "w", encoding="utf-8") as fh:
        fh.write(f"Authorization: Bearer {secret}\n")

    def boom(text, s=None):
        raise OSError("simulated redaction write failure")

    with (
        patch.dict(os.environ, {"OPENAI_API_KEY": secret}),
        patch.object(sys.modules[__name__], "redact_text", boom),
    ):
        raised = write_artifacts(raise_screen, os.path.join(raise_src, "pi.stderr.log"), raise_dir)
    leftovers = sorted(os.listdir(raise_dir))
    plain = [n for n in leftovers if secret in open(os.path.join(raise_dir, n), encoding="utf-8", errors="replace").read()]
    expect(
        "no raw text in the upload dir when redaction throws",
        plain == [] and raised == [],
        f"reported={raised} written={leftovers} contains raw={plain}",
    )

    def read_or_empty(path: str) -> str:
        return open(path, encoding="utf-8", errors="replace").read() if os.path.isfile(path) else ""

    # Cleaning stale copies on the missing-source branch hits "old location occupied by a directory": IsADirectoryError must not escape finish_run,
    # only warn, keep collecting the following pi.stderr.log, and the original E2E failure message must survive.
    run_occupied = os.path.join(root, "occupied")
    run_occupied_cwd = os.path.join(run_occupied, "run")
    os.makedirs(run_occupied_cwd, exist_ok=True)
    occupied_artifacts = os.path.join(run_occupied, "artifacts")
    os.makedirs(occupied_artifacts, exist_ok=True)
    # The previous round's screen.log copy location is occupied by a directory (unlinking it raises IsADirectoryError).
    os.makedirs(os.path.join(occupied_artifacts, "screen.log"))
    with open(os.path.join(occupied_artifacts, "screen.log", "old-content"), "w", encoding="utf-8") as fh:
        fh.write("left over from the previous run\n")
    # This round's screen.log source is missing, but pi.stderr.log is produced as usual.
    occupied_stderr = os.path.join(run_occupied_cwd, "pi.stderr.log")
    with open(occupied_stderr, "w", encoding="utf-8") as fh:
        fh.write(f"original failure: handed up to the network layer api_key={secret}\n")
    warnings = io.StringIO()
    cleared: list[bool] = []
    # Mutation-verification anchor: catch the exception here and fail (do not raise), so moving the missing-source branch back outside the try reports a FAIL.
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
        warnings.write(f"::warning::exception escaped finish_run (it would mask the original E2E failure): {err}\n")
    said = warnings.getvalue()
    occupied_uploaded = sorted(n for n in os.listdir(occupied_artifacts) if n != "screen.log")
    expect(
        "when the old copy is blocked by a directory only warn, never throw, and keep collecting the later evidence",
        cleared == [True]
        and occupied_uploaded == ["pi.stderr.log"]
        and "::warning::" in said
        and "troubleshooting scene kept" in said,
        f"exception escaped={'yes' if cleared != [True] else 'no'} reported={occupied_uploaded} warned={'::warning::' in said} original failure line={'troubleshooting scene kept' in said}",
    )
    # Upload copies are still redacted, and the original E2E failure message survives (not hidden by the collection failure).
    occupied_copy = read_or_empty(os.path.join(occupied_artifacts, "pi.stderr.log"))
    expect(
        "with the directory occupied the stderr copy is still redacted and carries the original failure",
        occupied_copy != "" and secret not in occupied_copy and "original failure" in occupied_copy,
        f"copy={'present' if occupied_copy else 'none'} raw leaked={secret in occupied_copy} failure text={'original failure' in occupied_copy}",
    )

    # Empty secret (the script does not run at all without a configured secret; this only guarantees the redaction path neither throws nor rewrites text):
    # with nothing to mask `redact_text` returns the input unchanged, and the log is not altered by mistake.
    plain_text = "FAIL demo failure\nTraceback ...\napi_key=<empty>\n"
    expect(
        "an empty key leaves the text unchanged and raises nothing",
        redact_text(plain_text, secret="") == plain_text and redact_text(plain_text, secret=None) == plain_text,
        f"empty={redact_text(plain_text, secret='') == plain_text} none={redact_text(plain_text, secret=None) == plain_text}",
    )

    # The same-source branch is only a defence: nightly.yml opens a new evidence directory per run (with run_id/run_attempt),
    # and the script's mkdtemp / --keep run directory is a different tree, so the normal flow never reaches it.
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
        "the Nightly upload dir and run dir never overlap (the same-root branch is unreachable)",
        len(workflow_paths) == 2
        and names_ok
        and len(under_root) == 2
        and overlaps == []
        and e2e_artifacts_env == "${{ runner.temp }}/e2e-artifacts/${{ github.run_id }}-${{ github.run_attempt }}",
        f"upload paths={len(workflow_paths)} matches the list={names_ok} same root={len(under_root)} overlaps={overlaps or 'none'} env={e2e_artifacts_env or 'missing'}",
    )

    # Two Nightly runs (same runner.temp, different run_id/attempt): the new directory must not pick up the previous round's stale copies.
    first_run = _nightly_artifact_paths(run_id="1001", run_attempt="1")
    second_run = _nightly_artifact_paths(run_id="1002", run_attempt="1")
    rerun_same = _nightly_artifact_paths(run_id="1001", run_attempt="2")
    expect(
        "two Nightly runs keep independent evidence dirs (reruns included)",
        len(first_run) == 2
        and second_run != first_run
        and rerun_same != first_run
        and all(os.path.dirname(p) != os.path.dirname(q) for p in first_run for q in second_run)
        and all(os.path.dirname(p) != os.path.dirname(q) for p in first_run for q in rerun_same),
        f"first run dir={len(set(os.path.dirname(p) for p in first_run))} second={os.path.dirname(second_run[0]) if second_run else 'missing'} rerun={os.path.dirname(rerun_same[0]) if rerun_same else 'missing'}",
    )
    # Real isolation: the previous round's directory holds two stale copies (including `.part`), this round wraps up in another directory,
    # so the old content must not be taken as this round's evidence and the old directory must not be rewritten.
    iso_root = os.path.join(root, "runs")
    iso_run1 = os.path.join(iso_root, "artifacts-1001-1")
    iso_run2 = os.path.join(iso_root, "artifacts-1002-1")
    os.makedirs(iso_run1, exist_ok=True)
    for stub in ("screen.log", "pi.stderr.log.part"):
        with open(os.path.join(iso_run1, stub), "w", encoding="utf-8") as fh:
            fh.write(f"previous-run old copy api_key={secret}\n")
    iso_run1_before = sorted(os.listdir(iso_run1))
    iso_cwd = os.path.join(iso_root, "run")
    os.makedirs(iso_cwd, exist_ok=True)
    with open(os.path.join(iso_cwd, "pi.stderr.log"), "w", encoding="utf-8") as fh:
            fh.write(f"this-run failure api_key={secret}\n")
    with (
        patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": iso_run2}),
        contextlib.redirect_stdout(io.StringIO()),
    ):
        finish_run(iso_root, os.path.join(iso_cwd, "screen.log"), iso_cwd, passed=False, keep=True)
    iso_fresh = sorted(os.listdir(iso_run2)) if os.path.isdir(iso_run2) else []
    iso_fresh_body = read_or_empty(os.path.join(iso_run2, "pi.stderr.log")) if iso_fresh else ""
    expect(
        "two synthetic Nightly runs stay independent and a new dir never picks up an old copy",
        iso_fresh == ["pi.stderr.log"]
        and "this-run failure" in iso_fresh_body
        and secret not in iso_fresh_body
        and sorted(os.listdir(iso_run1)) == iso_run1_before,
        f"new dir={iso_fresh} this-run content={'present' if 'this-run failure' in iso_fresh_body else 'missing'} previous run dir changed={sorted(os.listdir(iso_run1)) != iso_run1_before}",
    )

    # The source produced nothing this round: the previous round's leftover copies must be removed, not uploaded as this round's evidence (the whole wrap-up path, not just the helper).
    stale_root = os.path.join(root, "stale")
    stale_cwd = os.path.join(stale_root, "run")
    os.makedirs(stale_cwd, exist_ok=True)
    stale_artifacts = os.path.join(stale_root, "artifacts")
    os.makedirs(stale_artifacts, exist_ok=True)
    stale_screen = os.path.join(stale_artifacts, "screen.log")
    with open(stale_screen, "w", encoding="utf-8") as fh:
            fh.write(f"previous run's old scene api_key={secret}\n")
    with open(f"{stale_screen}.part", "w", encoding="utf-8") as fh:
            fh.write("half an old copy\n")
    # This round produced no evidence at all (the source files do not exist).
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": stale_artifacts}):
        finish_run(stale_root, os.path.join(stale_cwd, "screen.log"), stale_cwd, passed=False, keep=True)
    leftovers = sorted(os.listdir(stale_artifacts))
    expect(
        "a missing source clears the leftover upload copy",
        leftovers == [] and not os.path.exists(os.path.join(stale_cwd, "pi.stderr.log")),
        f"leftovers={leftovers or 'none'}",
    )

    # Source and upload target share a path: never rewrite in place, keep only the local raw log and report explicitly that nothing is uploaded.
    same_dir = os.path.join(root, "same-path")
    os.makedirs(same_dir, exist_ok=True)
    same_log = os.path.join(same_dir, "screen.log")
    with open(same_log, "w", encoding="utf-8") as fh:
            fh.write(f"local raw log api_key={secret}\n")
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_ARTIFACTS": same_dir}):
        written = write_artifacts(same_log, os.path.join(root, "nowhere", "pi.stderr.log"), same_dir)
    same_after = read_or_empty(same_log)
    expect(
        "same source and target keeps the local raw log and uploads nothing",
        written == [] and f"api_key={secret}" in same_after,
        f"reported={written} scene rewritten={'yes' if f'api_key={secret}' not in same_after else 'no'}",
    )

    # Symlink alias: when the upload directory is a symlink to the run directory the two paths differ by abspath but point at the same raw log.
    # Judging same-source by abspath made the old implementation delete the local scene as a "stale copy"; it must be recognized by realpath/samefile.
    alias_run = os.path.join(root, "alias", "run")
    os.makedirs(alias_run, exist_ok=True)
    alias_screen = os.path.join(alias_run, "screen.log")
    with open(alias_screen, "w", encoding="utf-8") as fh:
            fh.write(f"FAIL real scene api_key={secret}\n")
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
    # Mutation anchor: the old "compare abspath" implementation deletes the scene as a stale copy; this must not surface as a bare Traceback.
    alias_exists = os.path.isfile(alias_screen)
    alias_after = (
        (os.path.getsize(alias_screen), hashlib.sha256(open(alias_screen, "rb").read()).hexdigest())
        if alias_exists
        else (0, "")
    )
    alias_files = sorted(os.listdir(alias_run))
    expect(
        "when the upload dir symlinks the run dir the original evidence stays byte-identical",
        alias_raised == [True]
        and os.path.islink(alias_artifacts)
        and alias_exists
        and alias_after == alias_before,
        f"exception={'none' if alias_raised == [True] else 'raised'} symlink={'present' if os.path.islink(alias_artifacts) else 'gone'} scene={'present' if alias_exists else 'deleted'} bytes identical={alias_after == alias_before} dir={alias_files}",
    )

    # The probe crashing itself (Traceback) also keeps the scene on failure, instead of throwing the directory and its evidence away.
    with patch.dict(os.environ, {"OPENAI_API_KEY": secret, "STEWARD_E2E_CLEANUP": "1"}):
        try:
            run("crash", failing, drive_impl=lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
        except RuntimeError:
            pass
        else:
            raise AssertionError("main() must keep propagating when drive() throws")
    expect(
        "the run directory survives a crash",
        os.path.isdir(os.path.join(root, "crash")),
        f"base={'present' if os.path.isdir(os.path.join(root, 'crash')) else 'gone'}",
    )

    # I/O failure halfway through writing the redacted copy: warn only, do not raise (never hide the original E2E failure), and leave no plaintext.
    # Build a scene where the artifacts path is occupied by a regular file: the directory cannot be created and the write must fail.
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
            raise AssertionError("a collection failure must not throw upstream (it would mask the original E2E failure)")
    stray = secret in open(broken, encoding="utf-8").read()
    untouched = not os.path.isfile(crash_screen) or open(crash_screen, encoding="utf-8").read() == raw_before
    expect(
        "a collection failure does not mask the original failure and uploads no raw text",
        not stray and untouched,
        f"raw text in the upload path={stray} local scene rewritten={not untouched}",
    )


def driver_layer_checks(expect, work: str) -> None:
    """Verify direct roster enlistment detection on fake tmux without sending Enter."""
    from unittest.mock import patch

    root = os.path.join(work, "drive")
    bin_dir, state, cwd = (os.path.join(root, d) for d in ("bin", "state", "proj"))
    for path in (bin_dir, state, cwd):
        os.makedirs(path)
    screen = os.path.join(root, "screen.log")
    fake_tmux = os.path.join(bin_dir, "tmux")
    with open(fake_tmux, "w", encoding="utf-8") as fh:
        fh.write(
            "#!/usr/bin/env bash\n"
            "set -u\n"
            'state="${FAKE_STATE}"\n'
            "printf '%s\\n' \"$*\" >> \"$state/tmux.log\"\n"
            'case "${1:-}" in\n'
            "  capture-pane)\n"
            '    count=0\n'
            '    if [ -f "$state/capture-count" ]; then count=$(cat "$state/capture-count"); fi\n'
            '    count=$((count + 1))\n'
            '    printf "%s" "$count" > "$state/capture-count"\n'
            '    if [ "${FAKE_ADMIT:-1}" = "1" ] && [ "$count" -ge "${FAKE_ADMIT_AFTER:-2}" ]; then\n'
            '      cwd=$(cat "$state/cwd-path")\n'
            "      printf '%s' '{\"members\":{\"Max\":{\"name\":\"Max\",\"codename\":\"Max\",\"role\":\"worker\",\"status\":\"idle\"}}}' > \"$cwd/.pi/steward/teams/default/team.json\"\n"
            "    fi\n"
            '    cat "$state/frame" ;;\n'
            "  send-keys) exit 99 ;;\n"
            "  has-session) ;;\n"
            "esac\n"
            "exit 0\n"
        )
    os.chmod(fake_tmux, 0o755)
    normal_frame = normal_driver_frame()
    stale_dialog = (
        "── steward · talking to boss [1/3] · 0 members · 0 running ──── esc interrupt ─\n"
        "● Hire approval · hire-test\n"
        "  the team is still empty, approve a first batch\n"
        "  Approve hire\n  Refuse hire\n"
    )

    def reset(frame: str) -> None:
        os.makedirs(os.path.join(cwd, ".pi/steward/teams/default"), exist_ok=True)
        with open(os.path.join(state, "cwd-path"), "w", encoding="utf-8") as fh:
            fh.write(cwd)
        with open(os.path.join(state, "frame"), "w", encoding="utf-8") as fh:
            fh.write(frame)
        with open(os.path.join(cwd, ".pi/steward/teams/default/team.json"), "w", encoding="utf-8") as fh:
            fh.write('{"members":{}}')
        with open(os.path.join(cwd, ".pi/steward/teams/default/tasks.json"), "w", encoding="utf-8") as fh:
            fh.write('{"version":2,"tasks":[{"taskId":"t-root","target":"boss","text":"fix typo\\n","state":"active"}]}')
        approval_path = os.path.join(cwd, ".pi/steward/teams/default/approval.json")
        if os.path.exists(approval_path):
            os.remove(approval_path)
        count_path = os.path.join(state, "capture-count")
        if os.path.exists(count_path):
            os.remove(count_path)

    def run(admit: bool, frame: str = normal_frame, timeout: float = 1.0) -> tuple[dict[str, str], str]:
        log_path = os.path.join(state, "tmux.log")
        if os.path.exists(log_path):
            os.remove(log_path)
        reset(frame)
        environment = {
            "PATH": os.pathsep.join((bin_dir, os.environ.get("PATH", ""))),
            "FAKE_STATE": state,
            "FAKE_ADMIT": "1" if admit else "0",
            "FAKE_ADMIT_AFTER": "2",
        }
        with patch.dict(os.environ, environment), patch.multiple(
            sys.modules[__name__],
            TMUX_SESSION="e2e-drive-test",
            HIRE_ENROLL_TIMEOUT=timeout,
            HIRE_POLL_INTERVAL=0.05,
        ):
            snap = await_direct_hire(cwd, screen)
        log = open(log_path, encoding="utf-8").read() if os.path.exists(log_path) else ""
        return snap, log

    snap, log = run(admit=True)
    members = json.loads(snap.get("members_after_hire", "{}"))
    expect(
        "drive layer: direct roster enlistment is detected without sending Enter or showing a dialog",
        "Max" in members
        and snap.get("saw_approval_dialog") == "false"
        and snap.get("root_titles") not in (None, "[]")
        and "hire_wait_timeout" not in snap
        and "send-keys" not in log
        and "Enter" not in log,
        f"snap={sorted(snap)}; tmux={log.strip().replace(os.linesep, ' | ')[:160]}",
    )
    snap, log = run(admit=False, frame=stale_dialog, timeout=0.25)
    expect(
        "drive layer: a stale approval dialog is recorded but judged not-admitted (negative control)",
        "members_after_hire" not in snap
        and "hire_wait_timeout" in snap
        and snap.get("saw_approval_dialog") == "true"
        and "send-keys" not in log,
        f"snap={sorted(snap)}; dialog={snap.get('saw_approval_dialog')}",
    )
    with patch(f"{__name__}.tm", return_value=subprocess.CompletedProcess(["tmux"], 1)):
        snap = await_direct_hire(cwd, screen)
    expect(
        "drive layer: an unreadable pane reports the direct hire as unavailable",
        "members_after_hire" not in snap and "hire_wait_timeout" in snap,
        repr(snap),
    )


# The evidence list nightly uploads: only these two (the synthetic fixture's screen snapshot and Pi stderr);
# credentials, the session ledger and team.json are never copied into the artifact directory.
ARTIFACT_EVIDENCE = ("screen.log", "pi.stderr.log")

# The fixed evidence list of the upload step in nightly.yml: the script reads it back to assert "upload directory and run directory do not overlap".
NIGHTLY_WORKFLOW = os.path.join(REPO, ".github", "workflows", "nightly.yml")


def _nightly_env(name: str) -> str:
    """Read the raw expression of one env in nightly.yml's E2E step (empty string when missing)."""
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
    """Extract the evidence list from the `path:` block of the upload step in nightly.yml (runner.temp and run expressions replaced by given values)."""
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
        # The `path:` block only holds lines indented deeper than the key and ends at the first line with equal or shallower indentation.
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


# When a terminal wraps a long credential it only inserts newlines, and some views add `│`/`─` border characters before the continuation;
# normalization removes these "join characters" and the leading spaces before continuations, so fragments can be reassembled into the full secret before matching.
WRAP_JOIN_CHARS = "\r\n\u2500\u2501\u2502\u2503\u2570\u256d\u2571\u2572"
# Fragment window length: any wrapped fragment of >=8 characters must contain an 8-character sliding window, so this one step is enough.
FRAGMENT_MIN = 8
REDACTED = "[redacted]"


def _compact_for_match(text: str) -> tuple[str, list[int]]:
    """Remove wrap join characters (newlines, borders and the leading spaces after them); returns (compact string, index of each character in the original)."""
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
    """The secret's 8-character sliding windows; repeated windows deduplicated (the same fragment of a fixed credential enters the table once)."""
    if len(secret) < FRAGMENT_MIN:
        return [secret]
    return list(dict.fromkeys(secret[i : i + FRAGMENT_MIN] for i in range(len(secret) - FRAGMENT_MIN + 1)))


def redact_text(text: str, secret: str | None = None) -> str:
    """Strip the model credential from the text, including fragments split across wraps.

    First remove the wrap join characters to get a compact string and search the credential's 8-character sliding windows in it;
    merge the hit ranges (including the removed join characters) and replace each merged range with `[redacted]`,
    keeping all other log text (including normal error messages) as-is. The full secret is not required to match; short credentials match as a whole string.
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
    """Whether two paths point at the same file/location.

    Compare `realpath` first (resolving symlink aliases: when the upload directory is a symlink to the run directory the two paths resolve to the same
    raw log), then layer `samefile` when both files exist (resolving hard links etc.). abspath alone would treat a symlink as two different files
    and delete the local scene as a "stale copy".
    """
    if os.path.realpath(a) == os.path.realpath(b):
        return True
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def _discard_stale(dst: str) -> bool:
    """Delete the previous round's leftover upload copies (including `.part` fragments); returns whether at least one was really deleted.

    Only "it did not exist anyway" is ignored; other OSErrors (e.g. a stale copy location occupied by a directory) propagate to the caller's
    per-file `try/except OSError` (never silently treated as "already cleaned").
    """
    removed = False
    for path in (dst, f"{dst}.part"):
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
            removed = True
    return removed


def write_artifacts(screen: str, stderr_log: str, artifacts: str) -> list[str]:
    """Write **redacted copies** of the screen snapshot and Pi stderr into the artifact directory; returns the paths actually written.

    Read into memory and redact before writing: an I/O failure at any step never leaves unredacted plaintext in the upload directory
    (the old code did copyfile first and redacted in place, so a failed redaction write left the plaintext sitting in the upload directory).
    When the source produced nothing this round, remove the previous round's stale copies so no expired scene is left behind.
    The same-source branch is a defensive fallback only: when source and this round's target resolve to the same file (including symlink aliases) it is left alone —
    the file is only excluded from the returned list and never modified; every Nightly upload directory is newly opened and never overlaps the
    `mkdtemp` (or `--keep`) run directory, so the normal flow never reaches this point.
    Collection is best effort: any per-file I/O failure (including a directory occupying a stale copy) only warns, never raises,
    so the E2E's own failure is not hidden and one bad file does not skip the evidence still to be collected after it.
    """
    written: list[str] = []
    sources = {"screen.log": screen, "pi.stderr.log": stderr_log}
    try:
        os.makedirs(artifacts, exist_ok=True)
    except OSError as err:
        print(f"::warning::artifact directory unusable ({err}); uploading no evidence")
        return written
    for name in ARTIFACT_EVIDENCE:
        src = sources[name]
        dst = os.path.join(artifacts, name)
        tmp = f"{dst}.part"
        # Defensive fallback: when source and this round's target really are the same file, never redact and never clean up,
        # only exclude that file from the returned list (no upload) and leave it byte for byte. The decision uses `_same_file`
        # (realpath + samefile): when the upload directory is a symlink to the run directory abspath cannot tell, and the local
        # raw evidence would be deleted through the symlink.
        # Every Nightly upload directory is newly opened (nightly.yml carries `github.run_id`/`run_attempt`), while the run directory is a separate
        # tree from `mkdtemp` (or `--keep`); the two never overlap ⇒ the normal flow never reaches this branch.
        if _same_file(src, dst):
            print(f"::warning::evidence {name} shares its path with the upload target; keeping the local raw log and not uploading it")
            continue
        try:
            # This round produced no such file: the previous round's copy must not be kept and uploaded as this round's evidence.
            if not os.path.isfile(src):
                stale = _discard_stale(dst)
                print(
                    f"::warning::evidence {name} was not produced this round ({src}); {'cleared a leftover copy' if stale else 'no leftover copy'}, not uploading"
                )
                continue
            # Remove a same-named stale copy from the last attempt first, so a failure now does not leave old plaintext in the upload directory.
            _discard_stale(dst)
            with open(src, encoding="utf-8", errors="replace") as fh:
                safe = redact_text(fh.read())
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(safe)
            os.replace(tmp, dst)
        except OSError as err:
            # Cleaning the stale copy may fail too (e.g. the old location is occupied by a directory → IsADirectoryError):
            # handled here as well, warning and continuing with the next file.
            print(f"::warning::evidence {name} could not be collected into the artifact directory ({err}); not uploading unredacted raw text")
            continue
        finally:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
        written.append(dst)
    return written


def finish_run(base: str, screen: str, cwd: str, passed: bool, keep: bool) -> None:
    """Wrap up: on failure keep the scene in place and print the uploadable path; only on success clean up per `STEWARD_E2E_CLEANUP=1`.

    `--keep` is a user-specified directory and is never deleted. Cleanup only happens after success, so a failed assertion does not
    rmtree the run directory together with its only evidence, screen.log and pi.stderr.log.
    The local raw logs are never touched; with `STEWARD_E2E_ARTIFACTS` set, redacted copies are additionally written for upload.
    """
    if not passed:
        stderr_log = os.path.join(cwd, "pi.stderr.log")
        artifacts = os.environ.get("STEWARD_E2E_ARTIFACTS")
        exposed: list[str] = [screen, stderr_log]
        if artifacts:
            exposed = write_artifacts(screen, stderr_log, artifacts)
        print()
        print(f"troubleshooting scene kept: {base}")
        for path in exposed:
            print(f"evidence: {path}")
        return
    if not keep and os.environ.get("STEWARD_E2E_CLEANUP") == "1":
        shutil.rmtree(base, ignore_errors=True)


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", metavar="DIR", help="create the isolated demo project under this directory")
    ap.add_argument("--budget", type=int, default=180, help="longest wait in seconds for boss to get to work")
    ap.add_argument(
        "--busy-budget",
        type=int,
        default=150,
        help="longest wait in seconds for a member to first enter running (counted separately from the --budget settle wait)",
    )
    ap.add_argument("--screen", metavar="FILE", help="write the raw TUI output to this file")
    ap.add_argument("--selfcheck", action="store_true", help="run only the offline deterministic probes (no tmux/pi, no model calls)")
    ap.add_argument(
        "--preflight",
        action="store_true",
        help="verify the assertion registry (count + literal-True predicates) and print the registered count, no tmux/pi/model calls",
    )
    ap.add_argument(
        "--lang",
        choices=("zh", "en"),
        default=DEFAULT_LANG,
        help="pin the run directory's project-level config to that UI language (default en, matching the real DEFAULT_CONFIG; --lang zh switches the assertions to Chinese)",
    )
    return ap


def main() -> int:
    args = build_parser().parse_args()

    if args.preflight:
        return preflight()

    if args.selfcheck:
        return selfcheck()

    # A full run also refuses to start when the assertion registry is inconsistent (deleted registration or a literal-True
    # predicate), so `pnpm e2e` cannot go green on a weakened check list either.
    if preflight() != 0:
        return 1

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

    print(f"working directory: {cwd}")
    print(f"demo README: {'seeded' if seeded else 'already present, not overwritten'}")
    print(f"screen log: {screen}")
    print(f"this round's Pi session directory: {session_dir}")
    try:
        snapshots = drive(cwd, screen, session_dir, args.budget, args.busy_budget)
        snapshots["base_readme_path"] = base_readme
        snapshots["base_readme_sha"] = base_sha
        results = check(cwd, session_dir, snapshots)
        print()
        # Result handling and the pass decision live inside this same protection block too: `results` not iterable, or an entry that is not a triple
        # failing while printing the unpack, would — if the exception escaped the try — skip `finish_run` entirely. The raw local
        # screen.log / pi.stderr.log would still be in place because the cleanup branch was never reached, but nobody prints "debug scene
        # kept" and there is no downloadable redacted copy, leaving Nightly with only an evidence-free Traceback.
        items = list(results)
        for name, ok, detail in items:
            print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")
        passed = all(ok for _, ok, _ in items) if items else False
    except BaseException:
        # When the probe crashes itself (or result handling throws), wrap up as a failure too: keep the scene in place, copy the redacted
        # copies into the artifact directory, then re-raise as before so the original Traceback stays visible.
        finish_run(base, screen, cwd, passed=False, keep=bool(args.keep))
        raise

    # When not a single assertion ran, `all([])` is always True: the old implementation went green, exited 0 and cleaned up as success,
    # deleting the only failure scene together with its directory and leaving Nightly no evidence to upload.
    # An empty result itself means the probe is broken (criteria replaced or short-circuited) and must be handled as a failure with the scene kept.
    if not items:
        print("FAIL  no assertion was executed: probe criteria missing, treated as failure (scene kept)")
        finish_run(base, screen, cwd, passed=False, keep=bool(args.keep))
        return 1

    # The executed results must cover every registered assertion: a deleted `add(...)` call (or a results list that was
    # replaced/short-circuited) would otherwise leave the gate green with fewer checks than the README and registry claim.
    if len(items) != EXPECTED_CHECKS:
        print(
            f"FAIL  assertion count mismatch: executed {len(items)} results, registered {EXPECTED_CHECKS} checks "
            f"({len(items) - EXPECTED_CHECKS:+d}); probe criteria were removed or short-circuited (scene kept)"
        )
        finish_run(base, screen, cwd, passed=False, keep=bool(args.keep))
        return 1

    finish_run(base, screen, cwd, passed, keep=bool(args.keep))

    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
