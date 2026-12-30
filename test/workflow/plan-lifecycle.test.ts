import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/plan-entry.js";
import * as __load1 from "../../src/extension/ordon.js";
import { runOrdonCommand } from "../../src/index.js";
import { loadConfig } from "../../src/project/config.js";
import { ordonPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as __load3 from "../../src/tools/member/index.js";
import * as __load2 from "../../src/tools/member/plan.js";
import { extractTaskGoal } from "../../src/workflow/brief.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.js";
import { freshProject } from "../helpers/fixture.js";

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";

/** The old `.mjs` domain drove the extension and tools with hand-written fake objects; only the structural types were relaxed during migration — assertions and case titles never are. */
type Handler = (...args: unknown[]) => unknown;
type ToolResult = { isError?: boolean; content: Array<{ text?: string }>; details?: { taskId?: string; wfId?: string; target?: string; isBossRoot?: boolean } };
type ToolLike = { name: string; parameters: { properties: Record<string, unknown> }; execute: (...args: unknown[]) => Promise<ToolResult> };
const asApi = (api: object): ExtensionAPI => api as unknown as ExtensionAPI;
const asCtx = (ctx: object): ExtensionContext => ctx as unknown as ExtensionContext;
const asTool = (tool: unknown): ToolLike => tool as ToolLike;
const hook = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};


it("M4: validate before writing — an invalid plan input never pollutes the ledger, while a valid plan updates and archives into the report on close", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-m4-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		// Calling plan before any root task exists errors out immediately and leaves no dirty record
		const noRoot = runtime.updatePlan("boss", {
			steps: [
				{ title: "step one", status: "pending" },
				{ title: "step two", status: "pending" },
			],
		});
		expect(!noRoot.ok && /No active root workflow/.test(noRoot.message), `it must be rejected when there is no root task: ${JSON.stringify(noRoot)}`).toBeTruthy();

		const rootTask = await runtime.createTask("boss", "rebuild the plan system", undefined, undefined, {
			files: ["src/workflow/task-plan.ts"],
			verify: "pnpm unit",
		});

		// An illegal plan (two in_progress) does not pollute the original snapshot
		const bad = runtime.updatePlan("boss", {
			steps: [
				{ title: "step one", status: "in_progress" },
				{ title: "step two", status: "in_progress" },
			],
		});
		expect(!bad.ok && runtime.bossActivePlan() === undefined, "an invalid plan must not pollute the ledger").toBeTruthy();

		// A valid plan is written to the ledger, does not block settling when checkmarks are missing, and block ## Plan is written into the report at settle time
		const good = runtime.updatePlan("boss", {
			note: "core refactor complete",
			steps: [
				{ title: "map the dependencies", status: "done" },
				{ title: "migrate the unit tests", status: "in_progress" },
			],
		});
		expect(good.ok && runtime.bossActivePlan()?.plan.steps.length === 2, `a valid plan must take effect: ${JSON.stringify(good)}`).toBeTruthy();

		const closed = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done", summary: "everything complete" });
		expect(closed.ok && runtime.bossActivePlan() === undefined, `closing the root task must clear the active plan: ${JSON.stringify(closed)}`).toBeTruthy();
		if (!closed.ok) throw new Error(`closing the root task must succeed: ${closed.message}`);
		const reportPath = closed.reportPath;
		if (reportPath === undefined) throw new Error("closing the root task must write a report");
		expect(existsSync(reportPath), "closing the root task must write a report").toBeTruthy();
		const reportText = readFileSync(reportPath, "utf8");
		expect(reportText.includes("## Plan") &&
				reportText.includes("Progress: 2/2") &&
				reportText.includes("- [x] map the dependencies") &&
				reportText.includes("- [x] migrate the unit tests") &&
				reportText.indexOf("## Plan") < reportText.indexOf("## Result"), `the report must archive the final plan snapshot (with final step auto-closed on done) before ## Result: \n${reportText}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M4: tree-switch rollback and reload restore the Boss PlanEntry (legacy version:1 session records stay compatible)", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { writePlanEntry, readPlanEntry } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "ordon-m4b-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType: string, data: unknown) => sm.appendCustomEntry(customType, data) };
		const fakeCtx = { sessionManager: sm };

		const rootTask = await runtime.createTask("boss", "branch rollback test");
		runtime.updatePlan("boss", {
			note: "first version",
			steps: [
				{ title: "first step", status: "in_progress" },
				{ title: "second step", status: "pending" },
			],
		});
		writePlanEntry(asApi(fakePi), {
			taskId: rootTask.taskId,
			task: runtime.currentTask,
			bossPlan: runtime.bossActivePlan()?.plan ?? null,
		});
		const leafV1 = sm.getLeafId();

		// Advance to step two and record into a new branch node
		runtime.updatePlan("boss", {
			note: "second version",
			steps: [
				{ title: "first step", status: "done" },
				{ title: "second step", status: "in_progress" },
			],
		});
		writePlanEntry(asApi(fakePi), {
			taskId: rootTask.taskId,
			task: runtime.currentTask,
			bossPlan: runtime.bossActivePlan()?.plan ?? null,
		});
		expect(runtime.bossActivePlan()?.plan.steps[0]?.status, "the first step of the new branch is done").toBe("done");

		// /tree switches back to an old leaf: boss's Plan snapshot rolls back with it to the initial version
		if (leafV1 === null) throw new Error("the session already has a leaf node");
		sm.branch(leafV1);
		const restored = readPlanEntry(asCtx(fakeCtx));
		runtime.restoreBossBranchPlan(restored);
		const afterRollback = runtime.bossActivePlan()?.plan;
		expect(afterRollback?.note === "first version" && afterRollback.steps[0]?.status === "in_progress", `the tree-switch rollback must restore the old branch plan snapshot: ${JSON.stringify(afterRollback)}`).toBeTruthy();

		// Compatible with a legacy version:1 entry: task is extracted read-only and nothing throws
		const smLegacy = SessionManager.inMemory(dir);
		smLegacy.appendCustomEntry("ordon-plan", { version: 1, phase: "confirmed", draft: { task: "legacy task from an old session" } });
		const legacyRestored = readPlanEntry(asCtx({ sessionManager: smLegacy }));
		expect(legacyRestored?.task === "legacy task from an old session" && legacyRestored.bossPlan === undefined, `version:1 records must extract the task smoothly: ${JSON.stringify(legacyRestored)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M10: /ordon plan opens the view \"Execution plan\" tab first, falling back to the full plain-text step tree when non-interactive or with --plain", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-m10-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await runtime.createTask("boss", "multi-step architecture upgrade");
		runtime.updatePlan("boss", {
			note: "in progress",
			steps: Array.from({ length: 8 }, (_, i) => ({
				title: `key action for step ${i + 1}`,
				status: i === 0 ? "done" : i === 1 ? "in_progress" : "pending",
			})),
		});

		const openedTabs: string[] = [];
		const notes: string[] = [];
		await runOrdonCommand("plan", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t: string) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: (tab?: string): boolean => {
				if (tab !== undefined) openedTabs.push(tab);
				return true;
			},
		});
		expect(openedTabs.length === 1 && openedTabs[0] === "plans" && notes.length === 0, `/ordon plan in an interactive environment must go straight to the plans tab: ${JSON.stringify({ openedTabs, notes })}`).toBeTruthy();

		// Explicit --plain or a non-interactive environment (openView returns false) prints the full step-tree text
		await runOrdonCommand("plan --plain", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t: string) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: () => true,
		});
		expect(notes.length === 1 && notes[0]?.includes("1/8 steps · in progress") && notes[0]?.includes("key action for step 8"), `--plain must print the full 8-step plan tree: \n${notes[0]}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M10b: /ordon plan --plain localizes zh CLI copy while model get_wf stays English and user text is preserved", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-m10b-"));
	const paths = ordonPaths(dir);
	mkdirSync(join(dir, ".pi/ordon/teams/default"), { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ language: "zh" }), "utf8");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const notes: string[] = [];
		const deps = {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t: string) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: () => true,
		};
		// Empty state under zh: the CLI copy is Chinese while the model-facing get_wf query stays English.
		await runOrdonCommand("plan --plain", deps);
		const zhActivePlans = "[\u6d3b\u8dc3\u8ba1\u5212]";
		const zhEmptyPlan = "\u5f53\u524d\u6ca1\u6709\u6d3b\u8dc3\u7684\u6267\u884c\u8ba1\u5212\u3002";
		expect(
			notes[0]?.includes(zhActivePlans) &&
				notes[0]?.includes(zhEmptyPlan) &&
				!notes[0]?.includes("[ACTIVE PLANS]") &&
				!notes[0]?.includes("No active plans registered."),
			`zh /ordon plan --plain must localize the empty plan copy: \n${notes[0]}`,
		).toBeTruthy();
		const emptyModel = runtime.getWfText("boss", { section: "plan" });
		expect(
			emptyModel.includes("[ACTIVE PLANS]") &&
				emptyModel.includes("No active plans registered.") &&
				!emptyModel.includes(zhActivePlans),
			`model get_wf({ section: "plan" }) must stay English under a zh UI config: \n${emptyModel}`,
		).toBeTruthy();

		// Non-empty plan: generated labels are localized, but user goal/note/step titles stay verbatim.
		const userGoal = "No active plans registered. [ACTIVE PLANS] \u7528\u6237\u76ee\u6807";
		await runtime.createTask("boss", userGoal);
		const planRes = runtime.updatePlan("boss", {
			note: "in progress · steps",
			steps: [
				{ title: "updated 1m ago", status: "done" },
				{ title: "No active plans registered.", status: "in_progress" },
			],
		});
		expect(planRes.ok, `the plan must be accepted: ${JSON.stringify(planRes)}`).toBeTruthy();
		notes.length = 0;
		await runOrdonCommand("plan --plain", deps);
		const zhText = notes[0] ?? "";
		expect(
			zhText.includes("[\u6d3b\u8dc3\u8ba1\u5212 1]") &&
				zhText.includes("1/2 \u6b65") &&
				zhText.includes("\uff08\u66f4\u65b0\u4e8e ") &&
				!zhText.includes("[ACTIVE PLANS 1]") &&
				!zhText.includes("1/2 steps") &&
				!zhText.includes("(updated "),
			`zh /ordon plan --plain must localize generated plan labels: \n${zhText}`,
		).toBeTruthy();
		expect(
			zhText.includes(userGoal) &&
				zhText.includes("in progress · steps") &&
				zhText.includes("updated 1m ago") &&
				zhText.includes("No active plans registered."),
			`localization must not rewrite user goal/note/step text: \n${zhText}`,
		).toBeTruthy();
		const modelPlan = runtime.getWfText("boss", { section: "plan" });
		expect(
			modelPlan.includes("[ACTIVE PLANS 1]") &&
				modelPlan.includes("1/2 steps") &&
				modelPlan.includes(userGoal),
			`model get_wf({ section: "plan" }) must keep the English plan contract: \n${modelPlan}`,
		).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("L2: approvalTimeoutMs in an old config is still readable and no longer part of the current config shape", async () => {
	const { paths } = freshProject("config-legacy");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ approvalTimeoutMs: 1000, rackSize: 2 }), "utf8");
	expect(loadConfig(paths).rackSize, "valid fields in an old config must still be read").toBe(2);
	expect(!("approvalTimeoutMs" in DEFAULT_CONFIG), "approvals have no time limit, so this field must be gone from the config shape").toBeTruthy();
});

it("real extension hooks: after Boss create_task + plan + update_task + reload the root task and step tree survive intact", async () => {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const notes: string[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asApi(fakePi));
	expect(!handlers.has("tool:propose_plan") && !handlers.has("tool:finish"), "the propose_plan and finish tools are completely removed").toBeTruthy();
	expect(handlers.has("tool:plan") && handlers.has("tool:update_wf"), "the plan and update_wf tools must be registered").toBeTruthy();

	const dir = mkdtempSync(join(tmpdir(), "ordon-ext-plan-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: (text: string) => notes.push(text),
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-plan", getEntries: () => branch },
	};
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:ordon")("start login refactor", ctx);

		const createWfTool = asTool(hook(handlers, "tool:create_wf"));
		const planTool = asTool(hook(handlers, "tool:plan"));
		const updateWfTool = asTool(hook(handlers, "tool:update_wf"));
		const finishWfTool = asTool(hook(handlers, "tool:finish_wf"));

		const created = await createWfTool.execute("c1", { target: "boss", goal: "complete login refactor v1", context: "verify via pnpm unit" }, undefined, undefined, ctx);
		expect(!created.isError && created.details?.isBossRoot === true, `the Boss-created root workflow must succeed: ${JSON.stringify(created)}`).toBeTruthy();
		const rootId = String(created.details?.wfId);

		const planned = await planTool.execute("p1", {
			note: "fix backend auth first",
			steps: [
				{ title: "audit the auth middleware", status: "done" },
				{ title: "adjust the requirement contract", status: "in_progress" },
				{ title: "acceptance wrap-up", status: "pending" },
			],
		}, undefined, undefined, ctx);
		expect(!planned.isError && planned.content[0]?.text === "Plan updated", `the plan tool must return the zero-token constant receipt: ${JSON.stringify(planned)}`).toBeTruthy();

		const patched = await updateWfTool.execute("u1", { wfId: rootId, goal: "complete login refactor v2 (with SSO)" }, undefined, undefined, ctx);
		expect(!patched.isError && /updated/.test(patched.content[0]?.text ?? ""), `update_wf must amend the root workflow: ${JSON.stringify(patched)}`).toBeTruthy();

		// Trigger a session reload: neither the root task nor the step tree is lost
		await hook(handlers, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await hook(handlers, "session_start")({ type: "session_start", reason: "reload" }, ctx);
		notes.length = 0;
		await hook(handlers, "cmd:ordon")("plan --plain", ctx);
		expect(notes[0]?.includes("complete login refactor v2 (with SSO)") && notes[0]?.includes("1/3 steps · fix backend auth first"), `after reload the updated root task title and plan tree must be kept: \n${notes[0]}`).toBeTruthy();

		const finished = await finishWfTool.execute("f1", { wfId: rootId, outcome: "done" }, undefined, undefined, ctx);
		expect(!finished.isError, `finish_wf must be able to close its own root workflow: ${JSON.stringify(finished)}`).toBeTruthy();
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M6: with several root tasks the main plan reads only the Current steps, a plan without taskId writes Current, and closing A switches to B", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-m5-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const a = await runtime.createTask("boss", "root task A: login refactor");
		const b = await runtime.createTask("boss", "root task B: export refactor");

		// Only B has a plan: Current is A, so the main plan must stay empty and B's step tree must not be paired with A's title.
		const planB = runtime.updatePlan("boss", {
			taskId: b.taskId,
			steps: [
				{ title: "B-inventory export points", status: "in_progress" },
				{ title: "B-add regression tests", status: "pending" },
			],
		});
		expect(planB.ok && planB.taskId === b.taskId, `an explicit taskId must still write a non-Current root task: ${JSON.stringify(planB)}`).toBeTruthy();
		expect(runtime.bossActivePlan(), `when Current(A) has no plan the steps of B must not be borrowed: ${JSON.stringify(runtime.bossActivePlan())}`).toBe(undefined);

		// taskId omitted: the target must follow the view's `[TASKS] Current` (A, created first), not the later B.
		const planA = runtime.updatePlan("boss", {
			steps: [
				{ title: "A-locate the legacy callback", status: "in_progress" },
				{ title: "A-add regression tests", status: "pending" },
			],
		});
		expect(planA.ok && planA.taskId === a.taskId, `a plan without taskId must land on Current(A): ${JSON.stringify(planA)}`).toBeTruthy();
		const main = runtime.bossActivePlan();
		expect(main?.taskId === a.taskId && main?.plan.steps[0]?.title === "A-locate the legacy callback", `the main plan must belong to the same root task as Current: ${JSON.stringify(main)}`).toBeTruthy();

		// Settle A: Current and the main plan switch to B together, and a plan omitting taskId follows that switch too.
		const closed = await runtime.finishTask("boss", a.taskId, { outcome: "done" });
		expect(closed.ok, `closing A must succeed: ${JSON.stringify(closed)}`).toBeTruthy();
		const switched = runtime.bossActivePlan();
		expect(switched?.taskId === b.taskId && switched?.plan.steps[0]?.title === "B-inventory export points", `after closing A the main plan must switch to the steps of B: ${JSON.stringify(switched)}`).toBeTruthy();
		const planB2 = runtime.updatePlan("boss", {
			steps: [
				{ title: "B-inventory export points", status: "done" },
				{ title: "B-add regression tests", status: "in_progress" },
			],
		});
		expect(planB2.ok && planB2.taskId === b.taskId, `after closing A a plan without taskId must land on B: ${JSON.stringify(planB2)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("real extension hooks: with two root tasks a plan without taskId follows [TASKS] Current, and closing A switches to B", async () => {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asApi(fakePi));
	const dir = mkdtempSync(join(tmpdir(), "ordon-ext-multiroot-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = {
		cwd: dir,
		hasUI: false,
		mode: "tui",
		ui: {
			inMode: true,
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-multiroot", getEntries: () => branch },
	};
	// Real injection point: what `context_with_system` returns is exactly the dynamic state block boss sees next round.
	const liveBlock = async (): Promise<string> => {
		const applied = (await hook(handlers, "context_with_system")({ messages: [{ role: "user", content: "continue" }] }, ctx)) as
			| { messages?: Array<{ content?: unknown }> }
			| undefined;
		const list = applied?.messages ?? [];
		const hit = list.find((m) => typeof m.content === "string" && m.content.includes("[ORDON ACTIVE"));
		return typeof hit?.content === "string" ? hit.content : "";
	};
	const steps = (prefix: string) => [
		{ title: `${prefix}-locate`, status: "in_progress" },
		{ title: `${prefix}-wrap up`, status: "pending" },
	];
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:ordon")("start multi-root ordering", ctx);
		const create = asTool(hook(handlers, "tool:create_wf"));
		const plan = asTool(hook(handlers, "tool:plan"));
		const finish = asTool(hook(handlers, "tool:finish_wf"));
		const a = await create.execute("c1", { target: "boss", goal: "root task A: login refactor" }, undefined, undefined, ctx);
		const b = await create.execute("c2", { target: "boss", goal: "root task B: export refactor" }, undefined, undefined, ctx);
		const idA = String(a.details?.wfId ?? "");
		const idB = String(b.details?.wfId ?? "");
		expect(idA && idB && idA !== idB, `both root workflows must be created: ${JSON.stringify([a.details, b.details])}`).toBeTruthy();

		const p1 = await plan.execute("p1", { steps: steps("A") }, undefined, undefined, ctx);
		expect(!p1.isError && p1.details?.taskId === idA, `a plan without taskId must land on Current(A) inside the block: ${JSON.stringify(p1.details)}`).toBeTruthy();
		const block1 = await liveBlock();
		expect(block1.includes(`Current: ${idA}`) && block1.includes("A-locate") && !block1.includes("B-"), `the status block must show A as Current and carry only its steps: \n${block1}`).toBeTruthy();

		const closed = await finish.execute("f1", { wfId: idA, outcome: "done" }, undefined, undefined, ctx);
		expect(!closed.isError, `closing A must succeed: ${JSON.stringify(closed)}`).toBeTruthy();
		const p2 = await plan.execute("p2", { steps: steps("B") }, undefined, undefined, ctx);
		expect(!p2.isError && p2.details?.taskId === idB, `after closing A a plan without taskId must switch to B: ${JSON.stringify(p2.details)}`).toBeTruthy();
		// Boss's own root-task changes land in lazyScope: while this round does not catch the compaction/TTL ride it stays frozen in place to preserve the cache; after triggering the compaction ride it re-anchors to the latest B.
		const frozen = await liveBlock();
		expect(frozen.includes(`Current: ${idA}`), `before the piggyback window the old block must stay frozen in place to preserve the cache: \n${frozen}`).toBeTruthy();
		await hook(handlers, "session_compact")({}, ctx);
		const block2 = await liveBlock();
		expect(block2.includes(`Current: ${idB}`) && block2.includes("B-locate") && !block2.includes("A-"), `after closing A the re-anchored status block must show B as Current and carry only its steps: \n${block2}`).toBeTruthy();
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("real extension hooks: create_task → reload → update_task changing only goal keeps the structured contract intact (comma+space file names, context with field-prefix lines)", async () => {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asApi(fakePi));
	const dir = mkdtempSync(join(tmpdir(), "ordon-ext-brief-"));
	const paths = ordonPaths(dir);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-brief", getEntries: () => branch },
	};
	const ledgerRecord = (taskId: string) => {
		const raw = JSON.parse(readFileSync(paths.tasks, "utf8"));
		return raw.tasks.find((task: { taskId?: string }) => task.taskId === taskId);
	};
	// Two hard defects of irreversible body parsing: a filename carrying "comma + space" is split into two entries; a `- verify:` line in context is read as a new field.
	const context = "Read this note\n- verify: literal example\nEnd of note";
	const files = ["src/part, draft.ts", "src/a.ts"];
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:ordon")("start contract integrity check", ctx);
		const created = await asTool(hook(handlers, "tool:create_wf")).execute(
			"c1",
			{ target: "boss", goal: "migrate the export pipeline", files, context },
			undefined,
			undefined,
			ctx,
		);
		expect(!created.isError, `create_wf must succeed: ${JSON.stringify(created)}`).toBeTruthy();
		const rootId = String(created.details?.wfId);
		const createdRec = ledgerRecord(rootId);
		expect(JSON.stringify(createdRec?.brief), `a new ticket must persist the structured contract (goal verbatim): ${JSON.stringify(createdRec?.brief)}`).toBe(JSON.stringify({ goal: "migrate the export pipeline", files, context }));

		// A real reload: after restarting the session the ledger is read back from tasks.json.
		await hook(handlers, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await hook(handlers, "session_start")({ type: "session_start", reason: "reload" }, ctx);
		expect(JSON.stringify(ledgerRecord(rootId)?.brief?.files), "a reload must not lose the structured contract").toBe(JSON.stringify(files));

		const updated = await asTool(hook(handlers, "tool:update_wf")).execute(
			"u1",
			{ wfId: rootId, goal: "migrate the export pipeline v2" },
			undefined,
			undefined,
			ctx,
		);
		expect(!updated.isError && /updated/.test(updated.content[0]?.text ?? ""), `update_wf must succeed: ${JSON.stringify(updated)}`).toBeTruthy();
		const merged = ledgerRecord(rootId);
		expect(merged.text.startsWith("migrate the export pipeline v2\n"), `changing only goal: \n${merged.text}`).toBeTruthy();
		expect(JSON.stringify(merged.brief?.files), `file names containing \"comma+space\" must not be split: ${JSON.stringify(merged.brief?.files)}`).toBe(JSON.stringify(files));
		expect(merged.brief?.context, `a context with field-prefix lines must be kept verbatim: ${JSON.stringify(merged.brief?.context)}`).toBe(context);
		// The flat line-oriented body format cannot distinguish an unescaped `- verify:` continuation from a real field without
		// corrupting legacy round-trips, so formatTaskBrief escapes only field-shaped continuation lines with a leading backslash.
		// The structured brief above stays verbatim; the rendered body carries that same content in its unambiguous escaped form.
		const escapedContext = context.replace(/\n(?=- (?:files|writeScope|context|boundaries|verify):)/g, "\n\\");
		expect(merged.text.includes(`- context: ${escapedContext}`), `the rendered body must carry the full context compactly and unambiguously (field-prefix lines escaped): \n${merged.text}`).toBeTruthy();

		// goal carries its own newlines + a `- verify:`-style line and no optional entry at all: body parsing stops at the first line,
		// so when context is changed locally the goal must be preserved wholesale (which is why goal is part of the structured contract).
		const trickyGoal = "migrate the export pipeline (in two steps)\n- verify: check the export samples by hand";
		const tricky = await asTool(hook(handlers, "tool:create_wf")).execute(
			"c2",
			{ target: "boss", goal: trickyGoal },
			undefined,
			undefined,
			ctx,
		);
		expect(!tricky.isError, `a create_wf without optional fields must also succeed: ${JSON.stringify(tricky)}`).toBeTruthy();
		const trickyId = String(tricky.details?.wfId);
		const trickyCreated = ledgerRecord(trickyId);
		expect(trickyCreated?.brief?.goal, `a ticket without optional fields must still persist the goal verbatim: ${JSON.stringify(trickyCreated?.brief)}`).toBe(trickyGoal);
		await hook(handlers, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await hook(handlers, "session_start")({ type: "session_start", reason: "reload" }, ctx);
		const trickyUpdated = await asTool(hook(handlers, "tool:update_wf")).execute(
			"u2",
			{ wfId: trickyId, context: "add one background note" },
			undefined,
			undefined,
			ctx,
		);
		expect(!trickyUpdated.isError, `update_wf must succeed: ${JSON.stringify(trickyUpdated)}`).toBeTruthy();
		const trickyRec = ledgerRecord(trickyId);
		const escapedTrickyGoal = trickyGoal.replace(/\n(?=- (?:files|writeScope|context|boundaries|verify):)/g, "\n\\");
		expect(trickyRec.text.startsWith(`${escapedTrickyGoal}\n`), `changing only context must not truncate the goal newline or field-style lines: \n${trickyRec.text}`).toBeTruthy();
		expect(extractTaskGoal(trickyRec.text), `the rendered goal must decode back to the original text: ${JSON.stringify(trickyRec.text)}`).toBe(trickyGoal);
		expect(trickyRec.brief?.goal === trickyGoal && trickyRec.brief?.context === "add one background note", "the contract must keep both the goal and the new field").toBeTruthy();
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worker with several active plans: reactivation outside git is reachable, an explicit taskId hint is actionable and ownership validation holds", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-worker-plan-probe-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "reviewer", department: "docs" }]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	const entered = deferred<void>();
	const hold = deferred<void>();
	let calls = 0;
	rt.pool.runTask = async () => {
		calls += 1;
		if (calls === 1) entered.resolve();
		await hold.promise;
		return { status: "failed", text: "" };
	};
	try {
		const b = await rt.createTask("w1", "task B");
		await entered.promise;
		const a = await rt.createTask("w1", "task A");
		const upd = await rt.updateTask("boss", b.taskId, { goal: "amend B" });
		expect(upd.ok, `in-flight update on active task B must succeed: ${JSON.stringify(upd)}`).toBeTruthy();
		const states = rt.assignedTasksOf("w1").filter((r) => r.taskId === a.taskId || r.taskId === b.taskId).map((r) => r.state);
		expect(states.filter((state) => state === "active").length, `concurrent non-writing tasks must yield two active tasks: ${states.join(",")}`).toBe(2);

		const { createMemberPlanTool } = __load2;
		const emitted: Array<{ taskId?: string }> = [];
		const tool = asTool(createMemberPlanTool(
			1,
			() => rt.assignedTasksOf("w1").map((r) => ({ taskId: r.taskId, ...(r.state ? { state: r.state } : {}) })),
			(event: unknown) => {
				emitted.push(event as { taskId?: string });
				return true;
			},
			"reviewer",
		));
		expect("taskId" in tool.parameters.properties, "with several active tasks the plan tool must expose an optional taskId").toBeTruthy();

		const steps = [
			{ title: "decompose", status: "in_progress" },
			{ title: "aggregate", status: "pending" },
		];
		const ambiguous = await tool.execute("p0", { steps });
		expect(ambiguous.isError && ambiguous.content[0]?.text?.includes(a.taskId) && ambiguous.content[0]?.text?.includes(b.taskId)
				&& ambiguous.content[0]?.text?.includes("taskId"), `omitting taskId must be rejected with an actionable taskId hint: ${JSON.stringify(ambiguous)}`).toBeTruthy();
		const chosen = await tool.execute("p1", { taskId: b.taskId, steps });
		expect(!chosen.isError && emitted.at(-1)?.taskId === b.taskId, `an explicit taskId must write to the named ticket: ${JSON.stringify(chosen)}`).toBeTruthy();
		const foreign = await tool.execute("p2", { taskId: "t-foreign", steps });
		expect(foreign.isError && foreign.content[0]?.text?.includes("No unfinished task of yours matches"), `a taskId owned by someone else must be rejected: ${JSON.stringify(foreign)}`).toBeTruthy();
		const foreignRuntime = rt.updatePlan("w1", { taskId: "t-foreign", steps });
		expect(!foreignRuntime.ok, "the runtime entry point must not write a plan for another owner either").toBeTruthy();
		const planB = rt.updatePlan("w1", { taskId: b.taskId, steps });
		expect(planB.ok && rt.getTaskText({ taskId: b.taskId }).includes("decompose"), "a valid taskId must write to the matching ticket").toBeTruthy();
		hold.resolve();
		await rt.stopAndWait();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("boss get_wf plan JSON covers the same visible plans as the text tree for level-two and boss-dispatched work", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-plan-json-scope-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mgr", role: "manager", department: "eng" },
		{ name: "w1", codename: "Wkr", role: "worker", department: "eng" },
		{ name: "l1", codename: "Leaf", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	const hold = deferred<void>();
	rt.pool.runTask = async () => {
		await hold.promise;
		return { status: "failed", text: "" };
	};
	try {
		await rt.createTask("boss", "root task");
		const rootPlan = rt.updatePlan("boss", {
			steps: [
				{ title: "root step", status: "in_progress" },
				{ title: "root check", status: "pending" },
			],
		});
		expect(rootPlan.ok, rootPlan.message).toBeTruthy();
		const levelTwoTask = await rt.createTask("w1", "level-two task", "m1");
		const levelTwoPlan = rt.updatePlan("w1", {
			taskId: levelTwoTask.taskId,
			steps: [
				{ title: "level-two step", status: "in_progress" },
				{ title: "level-two verify", status: "pending" },
			],
		});
		expect(levelTwoPlan.ok, levelTwoPlan.message).toBeTruthy();

		const directTask = await rt.createTask("l1", "boss direct task");
		const directPlan = rt.updatePlan("l1", {
			taskId: directTask.taskId,
			steps: [
				{ title: "direct step", status: "in_progress" },
				{ title: "direct verify", status: "pending" },
			],
		});
		expect(directPlan.ok, directPlan.message).toBeTruthy();

		const singleRootJson = JSON.parse(rt.getWfText("boss", { section: "plan", format: "json" })) as GetWfJsonSnapshot;
		expect(singleRootJson.plan?.root?.steps.map((s) => s.title)).toEqual(["root step", "root check"]);
		expect(singleRootJson.plan && "roots" in singleRootJson.plan, "roots is only emitted when several root plans are visible").toBe(false);

		const secondRoot = await rt.createTask("boss", "second root task");
		const secondRootPlan = rt.updatePlan("boss", {
			taskId: secondRoot.taskId,
			steps: [
				{ title: "second root step", status: "in_progress" },
				{ title: "second root check", status: "pending" },
			],
		});
		expect(secondRootPlan.ok, secondRootPlan.message).toBeTruthy();

		const text = rt.getWfText("boss", { section: "plan" });
		expect(
			text.includes("root step") &&
				text.includes("second root step") &&
				text.includes("level-two step") &&
				text.includes("direct step"),
			text,
		).toBeTruthy();

		const json = JSON.parse(rt.getWfText("boss", { section: "plan", format: "json" })) as GetWfJsonSnapshot;
		expect(json.plan?.root?.steps.map((s) => s.title)).toEqual(["root step", "root check"]);
		expect(json.plan?.roots?.map((r) => r.steps.map((s) => s.title))).toEqual([
			["root step", "root check"],
			["second root step", "second root check"],
		]);
		const memberPlans = json.plan?.members ?? [];
		expect(memberPlans.map((m) => m.member).sort()).toEqual(["l1", "w1"]);
		expect(memberPlans.find((m) => m.member === "w1")?.steps.map((s) => s.title)).toEqual(["level-two step", "level-two verify"]);
		expect(memberPlans.find((m) => m.member === "l1")?.steps.map((s) => s.title)).toEqual(["direct step", "direct verify"]);
	} finally {
		hold.resolve();
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("wrap-up cache safety: after report(done) a late all-done plan returns a gentle error-free receipt, and finish_task(done) neither forces a re-anchor nor wakes an extra round through pool.insert", async () => {
	const { createMemberTools } = __load3;
	const { dir, paths } = freshProject("post-report-plan-and-finish-done");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "r1", codename: "Mia", role: "reviewer", department: "" }]);
	saveTeam(paths, team);

	// 1) Tool layer: the report(done) receipt says plainly no need to call plan again; even if the model habitually calls an all-done plan (whether pending_review or already settled by finish_task)
	//     it returns a gentle, error-free idempotent receipt, while foreign/unknown taskIds are still rejected strictly.
	let openTasks: Array<{ taskId: string; state: string }> = [{ taskId: "t-rev-1", state: "active" }];
	const emitted: unknown[] = [];
	const tools = createMemberTools(
		["deliver", "report", "plan"],
		1,
		"reviewer",
		"",
		(ev) => {
			emitted.push(ev);
			return true;
		},
		() => undefined,
		() => "",
		() => openTasks,
	);
	const deliverTool = asTool(tools.find((t) => t.name === "deliver"));
	const planTool = asTool(tools.find((t) => t.name === "plan"));
	expect(deliverTool && planTool, "a reviewer must hold both the deliver and plan tools").toBeTruthy();

	const delRes = await deliverTool.execute("r-1", { taskId: "t-rev-1", summary: "Accepted: ready for acceptance" });
	expect(!delRes.isError && delRes.content[0]?.text?.includes("plan is archived automatically"), `the deliver receipt must say plan is archived automatically: ${delRes.content[0]?.text}`).toBeTruthy();

	// Scene A: just delivered into pending_review, the model calls an all-done plan => gentle and error-free
	openTasks = [{ taskId: "t-rev-1", state: "pending_review" }];
	const planPending = await planTool.execute("p-1", {
		taskId: "t-rev-1",
		steps: [
			{ title: "audit the source", status: "done" },
			{ title: "submit the deliverable", status: "done" },
		],
	});
	expect(!planPending.isError && planPending.content[0]?.text === "Plan already archived on deliver", `an all-done late tick under pending_review must stay gentle and error-free: ${JSON.stringify(planPending)}`).toBeTruthy();

	// Scene B: the manager already settled it with finish_task(done), removing it from the ledger, and the model omits taskId when calling an all-done plan => gentle and error-free
	openTasks = [];
	const planClosed = await planTool.execute("p-2", {
		steps: [
			{ title: "audit the source", status: "done" },
			{ title: "submit the deliverable", status: "done" },
		],
	});
	expect(!planClosed.isError && planClosed.content[0]?.text === "Plan already archived on deliver", `an all-done late tick without taskId after close must stay gentle and error-free: ${JSON.stringify(planClosed)}`).toBeTruthy();

	// Scene C: an unknown/foreign taskId is still rejected strictly (the cross-ownership safety boundary stays intact)
	const planForeign = await planTool.execute("p-3", {
		taskId: "t-other-999",
		steps: [
			{ title: "audit the source", status: "done" },
			{ title: "submit the report", status: "done" },
		],
	});
	expect(planForeign.isError, `an unknown taskId that is not a just-submitted task of yours must still be rejected: ${JSON.stringify(planForeign)}`).toBe(true);

	// 2) Runtime layer: syncing context for report(done) and finish_task(done) uses reanchor=false, and finish_task(done) goes through the silent pool.say instead of waking the member with pool.insert
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.start();
	const contextCalls: Array<{ name: string; reanchor: boolean; scope?: unknown }> = [];
	const insertCalls: Array<{ name: string; text: string }> = [];
	const sayCalls: Array<{ name: string; text: string }> = [];
	rt.pool.setContext = async (name, ctx) => {
		contextCalls.push({ name, reanchor: ctx?.reanchor === true, scope: ctx?.scope });
	};
	rt.pool.insert = async (name, text) => {
		insertCalls.push({ name, text });
		return "";
	};
	rt.pool.say = async (name, text) => {
		sayCalls.push({ name, text });
	};
	try {
		const now = Date.now();
		const rtInternals = rt as unknown as {
			tasks: { mutateAssignedTasks: (fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void, opts: { strict: boolean }) => void };
			delivery: { deliverReport: (member: unknown, report: Record<string, unknown>) => void };
		};
		rtInternals.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-done-1", {
				taskId: "t-done-1",
				target: "r1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "review task 1",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-done-1.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-cancel-1", {
				taskId: "t-cancel-1",
				target: "r1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "task to cancel",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-cancel-1.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });
		rt.tracker.begin("r1", "t-done-1");

		// Delivering t-done-1: syncMemberContext must not carry reanchor=true
		contextCalls.length = 0;
		rtInternals.delivery.deliverReport(rt.team.members.r1, { kind: "report", reportKind: "done", escalate: false, taskId: "t-done-1", text: "Conclusion: ready for acceptance" });
		await new Promise((r) => setTimeout(r, 20));
		const reportCtx = contextCalls.filter((c) => c.name === "r1");
		expect(reportCtx.length > 0 && reportCtx.every((c) => !c.reanchor), `report(done) must not force a reanchor: ${JSON.stringify(reportCtx)}`).toBeTruthy();

		// The manager settles instantly with finish_task(done) (r1 is still running): no forced re-anchor, and it uses pool.say rather than pool.insert
		contextCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		const finDone = await rt.finishTask("boss", "t-done-1", { outcome: "done" });
		expect(finDone.ok, `finish_task(done) must succeed: ${finDone.message}`).toBeTruthy();
		expect(contextCalls.filter((c) => c.name === "r1").every((c) => !c.reanchor), `finish_task(done) must not force a reanchor: ${JSON.stringify(contextCalls)}`).toBeTruthy();
		expect(insertCalls.length, `finish_task(done) must not wake an extra member round through pool.insert: ${JSON.stringify(insertCalls)}`).toBe(0);
		expect(sayCalls.some((c) => c.name === "r1" && c.text.includes("t-done-1")), `finish_task(done) must use the silent pool.say: ${JSON.stringify(sayCalls)}`).toBeTruthy();

		// Control: finish_task(cancelled) still needs a forced re-anchor plus a notice to stop the running member
		contextCalls.length = 0;
		insertCalls.length = 0;
		const finCancel = await rt.finishTask("boss", "t-cancel-1", { outcome: "cancelled", summary: "requirement dropped" });
		expect(finCancel.ok, `finish_task(cancelled) must succeed: ${finCancel.message}`).toBeTruthy();
		expect(contextCalls.some((c) => c.name === "r1" && c.reanchor === true), `finish_task(cancelled) must carry reanchor=true: ${JSON.stringify(contextCalls)}`).toBeTruthy();
		expect(insertCalls.some((c) => c.name === "r1" && c.text.includes("t-cancel-1")), `finish_task(cancelled) must wake the running member: ${JSON.stringify(insertCalls)}`).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
