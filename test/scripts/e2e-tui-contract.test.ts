import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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

	it("selfcheck covers the v3 fixtures and stays green", () => {
		const output = runPython([join(root, "scripts/e2e-tui.py"), "--selfcheck"]);
		expect(output).toContain(
			"v3 create_wf(target=boss) before the first hire",
		);
		expect(output).toContain(
			"the first assignment skips self-built root tasks and takes the v3 create_wf member dispatch",
		);
		expect(output).toMatch(/69\/69 checks passed/);
	});
});
