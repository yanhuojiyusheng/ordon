import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractTaskGoal, resolveTaskGoal } from "../../src/workflow/brief.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const runPython = (args: string[]) =>
	execFileSync("python3", ["-B", ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});

// Drives the real `scripts/e2e-tui.py` helpers against v3 session fixtures:
// boss root is `create_wf({ target: "boss" })` (details.isBossRoot) and boss dispatch is `create_wf`
// (details carries wfId only — no taskId/target/codename), so the recipient comes from the tool call
// arguments and the member task id is bound from the boss receipt in the same session.
const probe = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def call(name, call_id="", **arguments):
    block = {"type": "toolCall", "name": name, "arguments": arguments}
    if call_id:
        block["id"] = call_id
    return {"message": {"role": "assistant", "content": [block]}}

def result(name, call_id, text="", **details):
    message = {"role": "toolResult", "toolName": name, "toolCallId": call_id, "details": details}
    if text:
        message["content"] = [{"type": "text", "text": text}]
    return {"message": message}

roster = {"audit-member": {"codename": "Quinn"}}
receipt = {"message": {"role": "user", "content": "[deliver v1 from Quinn] (task t-member) (submitted for acceptance to boss)\\n## Summary\\n\\nFixed typo."}}
graph_flow = [
    call("create_wf", "c1", target="boss", goal="fix the typo in the README"),
    result("create_wf", "c1", text="Root workflow t-root created.", ok=True, wfId="t-root", wfIds=["t-root"], isBossRoot=True),
    call("hire", "c2", members=[{"name": "audit-member", "role": "worker"}]),
    result("hire", "c2", ok=True, status="admitted", requestId="hire-1"),
    call("create_wf", "c3", nodes={"work": {"target": "audit-member", "goal": "fix the typo in the README"}}),
    result("create_wf", "c3", text="[wf-demo] running\\n  ● work  audit-member · t-member", ok=True, wfId="wf-demo", wfIds=["wf-demo"], round=1),
    receipt,
]
shortcut_flow = [
    call("create_wf", "s1", target="Quinn", goal="fix the typo in the README"),
    result("create_wf", "s1", text="Created wf-demo -> Quinn.", ok=True, wfId="wf-demo", wfIds=["wf-demo"], round=1),
    receipt,
]
legacy_flow = [
    call("create_task", "l1", target="boss", goal="fix the typo in the README"),
    result("create_task", "l1", taskId="t-root", target="boss"),
    call("create_task", "l2", target="audit-member", goal="fix the typo in the README"),
    result("create_task", "l2", taskId="t-member", target="audit-member"),
]
print(json.dumps({
    "root_v3": mod.root_task_before_hire(graph_flow)[0],
    "root_v3_shortcut": mod.root_task_before_hire([call("create_wf", target="boss", goal="x"), call("hire", members=[])])[0],
    "root_reversed": mod.root_task_before_hire([call("hire", members=[]), call("create_wf", target="boss", goal="x")])[0],
    "root_only": mod.assignments(graph_flow[:2], roster),
    "graph_first": mod.first_assignment(graph_flow, roster),
    "graph_no_roster": mod.first_assignment(graph_flow),
    "shortcut_first": mod.first_assignment(shortcut_flow),
    "legacy_first": mod.first_assignment(legacy_flow),
    "codename_lookup": mod.recipient_codename(roster, mod.first_assignment(graph_flow) or {}),
    "notice_en": mod.delivered_notice_prefix("Quinn", "en"),
    "notice_zh": mod.delivered_notice_prefix("Quinn", "zh"),
    "notice_hit_en": mod.delivered_notice_seen("● Delivered to Quinn (taskId=t-member); the report will come back when done", "Quinn", "en"),
    "notice_hit_zh": mod.delivered_notice_seen("● \u5df2\u9001\u7ed9 Quinn\uff08taskId=t-member\uff09\uff0c\u5b8c\u5de5\u540e\u62a5\u544a\u4f1a\u56de\u6765", "Quinn", "zh"),
    "notice_old_lowercase": mod.delivered_notice_seen("● delivered to Quinn (taskId=t-member)", "Quinn", "en"),
    "notice_wrong_bracket_zh": mod.delivered_notice_seen("● \u5df2\u9001\u7ed9 Quinn (taskId=t-member)", "Quinn", "zh"),
    "notice_wrong_codename": mod.delivered_notice_seen("● Delivered to Max (taskId=t-member)", "Quinn", "en"),
}))
`;

describe("e2e-tui.py v3 workflow contract", () => {
	it("recognizes the v3 create_wf root and member dispatch shapes", () => {
		const out = JSON.parse(
			runPython(["-c", probe, join(root, "scripts/e2e-tui.py")]),
		) as Record<string, unknown>;
		expect(out.root_v3).toBe(true);
		expect(out.root_v3_shortcut).toBe(true);
		expect(out.root_reversed).toBe(false);
		expect(out.root_only).toEqual([]);
		expect(out.graph_first).toEqual({
			taskId: "t-member",
			wfId: "wf-demo",
			target: "audit-member",
			codename: "Quinn",
		});
		expect((out.graph_no_roster as { taskId: string }).taskId).toBe("");
		expect(out.codename_lookup).toBe("Quinn");
		expect(out.shortcut_first).toEqual({
			taskId: "t-member",
			wfId: "wf-demo",
			target: "Quinn",
			codename: "Quinn",
		});
		expect(out.legacy_first).toEqual({
			taskId: "t-member",
			target: "audit-member",
			codename: "",
		});
	});

	it("matches the production delivered-assignment notice copy in both languages", () => {
		const out = JSON.parse(
			runPython(["-c", probe, join(root, "scripts/e2e-tui.py")]),
		) as Record<string, unknown>;
		expect(out.notice_en).toBe("Delivered to Quinn (taskId=");
		expect(out.notice_zh).toBe("\u5df2\u9001\u7ed9 Quinn\uff08taskId=");
		expect(out.notice_hit_en).toBe(true);
		expect(out.notice_hit_zh).toBe(true);
		expect(out.notice_old_lowercase).toBe(false);
		expect(out.notice_wrong_bracket_zh).toBe(false);
		expect(out.notice_wrong_codename).toBe(false);
	});

	it("selfcheck covers the v3 fixtures and stays green", () => {
		const output = runPython([join(root, "scripts/e2e-tui.py"), "--selfcheck"]);
		expect(output).toContain(
			"v3 create_wf(target=boss) before the first hire",
		);
		expect(output).toContain(
			"the first assignment skips self-built root tasks and takes the v3 create_wf member dispatch",
		);
		expect(output).toContain(
			"the cost view title row is derived from production and matches the runtime regex",
		);
		expect(output).toContain(
			"the view panel thinking indicator copy is derived from production in both languages",
		);
		expect(output).toMatch(/70\/70 checks passed/);
	});
});

// Root task title fixtures: the python script mirrors `resolveTaskGoal` / `extractTaskGoal`
// (`src/workflow/brief.ts:1274/1296`) so the ledger title it screenshots never disagrees with the status bar.
const titleRecords: Array<Record<string, unknown>> = [
	{
		taskId: "t-goal",
		goal: "goal from field",
		text: "text body\n- files: a",
		brief: { goal: "brief goal" },
	},
	{
		taskId: "t-brief",
		text: "raw text\n- writeScope: a",
		brief: { goal: "goal from brief" },
	},
	{
		taskId: "t-text",
		text: "legacy goal\n- writeScope: scripts/e2e-tui.py\n",
	},
	{ taskId: "t-goal-only", goal: "goal without text" },
	{
		taskId: "t-escaped",
		text: "do X\n\\- files: not a field\nline2\n- verify: y",
	},
];

const titleProbe = `
import importlib.util, json, os, shutil, sys, tempfile
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
records = json.loads(sys.argv[2])

def ledger(rows):
    work = tempfile.mkdtemp(prefix="e2e-title-")
    try:
        path = os.path.join(work, ".pi/steward/teams/default/tasks.json")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"version": 2, "tasks": rows}, fh, ensure_ascii=False)
        return {"title": mod.boss_task_title(work), "titles": mod.boss_root_titles(work)}
    finally:
        shutil.rmtree(work, ignore_errors=True)

print(json.dumps({
    "write_scope": mod.extract_task_goal("fix typo in README\\n- writeScope: scripts/e2e-tui.py, test/scripts/*e2e*"),
    "escaped": mod.extract_task_goal("do X\\n\\\\- files: not a field\\nline2"),
    "first_line_marker": mod.extract_task_goal("- files: x\\nbody"),
    "goals": [ledger([{"target": "boss", "state": "active", **record}])["title"] for record in records],
    "order": ledger([
        {"taskId": "t-old", "target": "boss", "state": "done", "goal": "old goal"},
        {"taskId": "t-live", "target": "boss", "state": "active", "text": "live goal\\n- writeScope: a"},
    ])["titles"],
}))
`;

describe("e2e-tui.py root task title extraction", () => {
	it("matches production for structured goals, writeScope tails and escaped continuations", () => {
		const out = JSON.parse(
			runPython([
				"-c",
				titleProbe,
				join(root, "scripts/e2e-tui.py"),
				JSON.stringify(titleRecords),
			]),
		) as {
			write_scope: string;
			escaped: string;
			first_line_marker: string;
			goals: string[];
			order: string[];
		};
		// Production references for the same fixtures.
		expect(extractTaskGoal("fix typo in README\n- writeScope: scripts/e2e-tui.py, test/scripts/*e2e*")).toBe("fix typo in README");
		expect(extractTaskGoal("do X\n\\- files: not a field\nline2")).toBe("do X\n- files: not a field\nline2");
		expect(extractTaskGoal("- files: x\nbody")).toBe("- files: x\nbody");
		expect(out.write_scope).toBe("fix typo in README");
		expect(out.escaped).toBe("do X\n- files: not a field\nline2");
		expect(out.first_line_marker).toBe("- files: x\nbody");
		expect(out.goals).toEqual(titleRecords.map((record) => resolveTaskGoal(record)));
		expect(out.goals).toEqual(["goal from field", "goal from brief", "legacy goal", "goal without text", "do X\n- files: not a field\nline2"]);
		expect(out.order).toEqual(["live goal", "old goal"]);
	});
});
