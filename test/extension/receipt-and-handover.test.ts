import { expect, it } from "vitest";
import type { Team } from "../../src/team/types.js";
import * as __load1 from "../../src/extension/steward.js";
import * as __load3 from "../../src/project/crash-log.js";
import * as __load4 from "../../src/project/paths.js";
import { reportFile, stewardPaths } from "../../src/project/paths.js";
import { alignDepartments } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import * as __load0 from "../../src/tools/member/report.js";
import { stripCapacityFooter } from "../../src/workflow/capacity.js";
import * as __load2 from "../../src/workflow/followup-batch.js";
import * as handoverModule from "../../src/workflow/handover.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { hireApproved } from "../helpers/team-factory.js";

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


// The legacy script used Promise.withResolvers, which needs lib es2024; tests hand-write the equivalent (same as roster-concurrency/prompts-and-stops).
const deferred = <T = void>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

// The legacy .mjs was dynamic JS: during the migration structured loose types replace any (biome forbids explicit any).
function dev<T>(value: unknown): T {
	return value as unknown as T;
}

type LooseReport = {
	execute(id: string, params: Record<string, unknown>): Promise<{ isError?: boolean; content?: Array<{ text?: string }> }>;
};
type ReloadItem = { text: string; kind?: string; from?: string; to?: string; taskId?: string };
type Handler = (...args: unknown[]) => unknown;
interface LooseRuntime {
	config: { stallTimeoutMs: number; bossDelivery: string };
	options: { sessionId?: string; deliverToBoss?: (text: string, delivery?: string) => unknown };
	pool: {
		insert(name: string, text: string): Promise<string>;
		runTask(name: string, text: string): Promise<{ status: string; text: string }>;
		onMemberEvent(fn: (...args: unknown[]) => void): void;
		eventHandlers: Array<(...args: unknown[]) => unknown>;
		rebindRole(...args: unknown[]): unknown;
	};
	tracker: {
		get(name: string): { lastEventAt: number; taskId: string };
		begin(name: string, taskId: string): { lastEventAt: number };
		tick(at: number): void;
	};
	followUpBatcher: { enqueue(target: string, item: ReloadItem): void; count(target: string): number };
	steerBatcher: { count(target: string): number };
	delivery: { deliverBossDirect(text: string, urgent: boolean): void };
	members(): string[];
	fire(names: string[]): Promise<unknown>;
	start(): unknown;
	stop(): void;
	stopAndWait(): Promise<void>;
	settlePending(): Promise<unknown>;
	appointManager(department: string, name: string): Promise<{ ok: boolean; message: string }>;
	handoverBacklog(): Array<{ count: number; department?: string }>;
	departmentLines(): Array<{ name: string; vacancy?: boolean }>;
	memberContextOf(name: string): { state: string };
	flushFollowUps(target: string): boolean;
	flushSteers(target: string): boolean;
	setBossState(state: string): void;
	restoreBossBuffer(items: ReloadItem[]): void;
	restoreReplayedBoss(items: ReloadItem[]): void;
	takeReplayedBoss(): ReloadItem[];
	createTask(target: string, text: string, assigner?: string, source?: unknown, brief?: unknown): Promise<unknown>;
	handleDelegate(who: unknown, payload: unknown): Promise<unknown>;
	deliverReceipt(route: string, text: string, meta?: { from?: string; taskId?: string; department?: string }): void;
	executeTask(taskId: string, target: string, text: string, reportFile: string): Promise<unknown>;
}
// The extension's reload handoff hangs off globalThis; add a local type declaration to silence the missing-index-signature warning.
const reloadHandoff = globalThis as unknown as { __piStewardReload?: { sessionId?: string; bossBuffer?: ReloadItem[] } };
// The legacy script was dynamic JS: array indexing and at(-1) tighten under noUncheckedIndexedAccess, so these helpers take the values back.
const idx = <T,>(list: T[], i: number): T => dev<T>(list[i]);
const last = <T,>(list: T[]): T => dev<T>(list.at(-1));
const lastStarted = (list: LooseRuntime[]): LooseRuntime => last(list);
type HandoverBook = { departments: Record<string, { items: ReloadItem[]; vacated?: Record<string, unknown> }> };
const handoverOf = (paths: Parameters<typeof handoverModule.loadHandover>[0]): HandoverBook =>
	dev<HandoverBook>(handoverModule.loadHandover(paths));
// Under noUncheckedIndexedAccess, departments[...] carries undefined; the tests always take an existing department.
const deptOf = (book: HandoverBook, name: string): { items: ReloadItem[]; vacated?: Record<string, unknown> } =>
	dev<{ items: ReloadItem[]; vacated?: Record<string, unknown> }>(book.departments[name]);
const reloadSnapshot = (): { sessionId?: string; bossBuffer?: ReloadItem[] } | undefined =>
	dev<{ sessionId?: string; bossBuffer?: ReloadItem[] } | undefined>(reloadHandoff.__piStewardReload);
// Hook table of the fake pi: keys are hook names, values are callable handlers.
const H = (handlers: Map<string, Handler>, key: string): Handler => {
	const fn = handlers.get(key);
	if (!fn) throw new Error(`unregistered extension hook: ${key}`);
	return fn;
};

// ---------------------------------------------------------------- Level-by-level receipts: whoever dispatched the work gets the receipt first
it("receipt routing: manager-dispatched work replies to the manager, boss-dispatched to the boss, and a vanished assigner falls back to the boss", () => {
	const { replyRoute } = runtimeModule;
	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "docs", manager: "m1" }],
		members: {
			m1: { name: "m1", codename: "Ada", role: "manager", department: "docs" },
			w1: { name: "w1", codename: "Alex", role: "worker", department: "docs" },
		},
	});
	// Dispatched by boss directly: dispatcher unset / explicitly boss.
	expect(replyRoute({ target: "w1", text: "a" }, team), "without a recorded assigner it should reply to the boss").toBe("boss");
	expect(replyRoute({ target: "w1", text: "a", assigner: "boss" }, team), "boss-dispatched work should reply to the boss").toBe("boss");
	// Dispatched by a manager: returns to the manager (name, not codename).
	expect(replyRoute({ target: "w1", text: "a", assigner: "m1" }, team), "manager-dispatched work should reply to that manager").toBe("m1");
	// The dispatcher was fired mid-flight: no dangling receipt is left behind.
	expect(replyRoute({ target: "w1", text: "a", assigner: "gone" }, team), "an assigner missing from the roster should fall back to the boss").toBe("boss");
});

it("receipt routing: a manager-dispatched job's completion receipt lands in the manager session, not the boss conversation", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-route-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
		{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text: string) => {
			toBoss.push(text);
		},
		onChange: () => {},
	}));
	const underway = deferred<string>();
	const completion = deferred<{ status: string; text: string }>();
	runtime.pool.runTask = async (_name: string, text: string) => {
		underway.resolve(text);
		return completion.promise;
	};
	// The receipt goes through insert (a followUp that wakes an idle manager to summarise), not through a write-only say.
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	// A manager dispatches work via member_rpc create_wf (which attaches assigner m1 to createTask).
	const sent: Array<{ target: string; assigner?: string }> = [];
	const originalCreateTask = runtime.createTask.bind(runtime) as (...args: unknown[]) => Promise<unknown>;
	runtime.createTask = async (
		target: string,
		text: string,
		assigner: string,
		source: unknown,
		brief: unknown,
		actorGen?: unknown,
		workflowMeta?: unknown,
	) => {
		sent.push({ target, assigner });
		return originalCreateTask(target, text, assigner, source, brief, actorGen, workflowMeta);
	};
	const rpcRes = await dev<{ handleMemberRpc(member: string, payload: unknown): Promise<{ ok: boolean; text: string }> }>(runtime).handleMemberRpc(
		"m1",
		{ kind: "create_wf", requestId: "create_wf-7", generation: 1, target: "w1", goal: "update README" },
	);
	expect(rpcRes.ok, `manager create_wf should succeed: ${rpcRes.text}`).toBe(true);
	expect(sent.length === 1 && idx(sent, 0).assigner === "m1", `manager dispatch should carry assigner m1: ${JSON.stringify(sent)}`).toBeTruthy();

	const prompt = await underway.promise;
	const { lastEventAt, taskId } = runtime.tracker.get("w1");
	const checkAt = lastEventAt + runtime.config.stallTimeoutMs + 1;
	try {
		expect(prompt.startsWith(`[from Ada]\nNew task ${taskId}`), `manager dispatch should use the manager codename as the message prefix: ${prompt}`).toBeTruthy();
		expect(runtime.memberContextOf("w1").state.includes("update README"), "the member state block should carry the manager's original dispatch text").toBeTruthy();
		runtime.tracker.tick(checkAt);
		runtime.tracker.tick(checkAt + 5_000);
		const alerts = toMember.filter((r) => r.name === "m1" && r.text.includes("may be stuck") && r.text.includes(taskId));
		expect(alerts.length, "when stuck, exactly one message should wake the dispatching manager").toBe(1);
		await dev<{ handleMemberRpc(member: string, payload: unknown): Promise<{ ok: boolean; text: string }> }>(runtime).handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "del-w1-7",
			generation: 1,
			taskId,
			fields: { summary: "finished, one-line diff" },
			body: "## Summary\n\nfinished, one-line diff",
		});
	} finally {
		completion.resolve({ status: "done", text: "finished, one-line diff" });
		await runtime.settlePending();
	}
	expect(toBoss.length, `manager-dispatched work must not report straight to the boss: ${JSON.stringify(toBoss)}`).toBe(0);
	const receipt = toMember.find((r) => r.name === "m1" && (r.text.includes("[WF DONE]") || r.text.includes("[WF COMPLETED]")));
	expect(receipt, `the workflow completion receipt should land in the manager session: ${JSON.stringify(toMember)}`).toBeTruthy();
	expect(dev<{ text: string }>(receipt).text, "the receipt should carry the worker's delivery summary").toContain("finished, one-line diff");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("receipt routing: boss-dispatched work goes to the boss conversation; a vanished recipient falls back to the boss", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-route2-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text: string) => {
			toBoss.push(text);
		},
		onChange: () => {},
	}));
	runtime.pool.runTask = async () => ({ status: "done", text: "done" });
	// The receipt goes through insert (a followUp that wakes an idle manager to summarise), not through a write-only say.
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	await runtime.executeTask("t-boss-1", "w1", "look into README", reportFile(paths, "t-boss-1", "w1"));
	expect(toBoss.some((t) => /^\[reply from Alex\] \(task t-boss-1, report /.test(t)), `boss-dispatched work should land in the boss conversation: ${JSON.stringify(toBoss)}`).toBeTruthy();
	expect(toMember.length, "boss-dispatched work must not push receipts into member sessions").toBe(0);
	toBoss.length = 0;
	const { lastEventAt } = runtime.tracker.begin("w1", "t-stuck-boss");
	runtime.tracker.tick(lastEventAt + runtime.config.stallTimeoutMs + 1);
	expect(toBoss.length === 1 && idx(toBoss, 0).includes("Alex") && idx(toBoss, 0).includes("t-stuck-boss"), "the alert should be pushed to the boss conversation as a message").toBeTruthy();
	// The recipient (the dispatching manager) was already fired: deliverReceipt falls back to boss instead of dropping it silently.
	toBoss.length = 0;
	runtime.deliverReceipt("gone", "[reply from Alex]\ndone");
	expect(toBoss.length, `a missing recipient with no department to hand over to should fall back to the boss: ${JSON.stringify(toBoss)}`).toBe(1);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("escalation: only reviewer reaches the boss directly; a worker passing to:\"boss\" still walks level by level", async () => {
	const { createReportTool } = __load0;
	for (const role of ["manager", "worker", "reviewer"]) {
		const events: Array<{ escalate?: boolean }> = [];
		const report = createReportTool(1, role, (event) => {
			events.push(dev<{ escalate?: boolean }>(event));
			return true;
		});
		await dev<LooseReport>(report).execute("call", { text: "result", kind: "blocker", to: "boss" });
		await dev<LooseReport>(report).execute("call", { text: "result", kind: "blocker" });
		expect(idx(events, 0)?.escalate, `${role} has the wrong escalation permission`).toBe(role === "reviewer");
		expect(idx(events, 1)?.escalate, `${role} should escalate level by level by default`).toBe(false);
	}
	// A department manager passing to:"boss": it must not be quietly accepted through serving (neither a cross-level marker nor a direct delivery), so it is refused explicitly with instructions on how to send it (R-11).
	const managerEvents: Array<{ escalate?: boolean }> = [];
	const managerReport = dev<LooseReport>(createReportTool(1, "manager", "docs", (event) => {
		managerEvents.push(dev<{ escalate?: boolean }>(event));
		return true;
	}));
	const managerRes = await managerReport.execute("call", { text: "result", kind: "blocker", to: "boss" });
	expect(managerEvents.length, `a manager with to:"boss" must not emit an event, actual ${JSON.stringify(managerEvents)}`).toBe(0);
	expect(managerRes.isError, `a manager with to:"boss" should be rejected, actual ${JSON.stringify(managerRes)}`).toBe(true);
	expect(/need not pass/.test(managerRes.content?.[0]?.text ?? ""), `the rejection text should say how to send, actual ${JSON.stringify(managerRes.content)}`).toBeTruthy();
	const managerText = managerRes.content?.[0]?.text ?? "";
	// This branch returns first: the copy must not promise the severity/reason path any more, or the manager retries with critical and is refused again.
	expect(!/severity|reason/.test(managerText), `the manager rejection text must not promise a severity/reason path, actual ${JSON.stringify(managerText)}`).toBeTruthy();
	const managerRetry = await managerReport.execute("call", { text: "result", kind: "blocker", to: "boss", severity: "critical", reason: "manager unreachable" });
	expect(managerRetry.isError === true && managerEvents.length === 0, "retrying with critical+reason should still be rejected by the same branch (the text must not mislead)").toBeTruthy();
	const managerDefault = await managerReport.execute("call", { text: "result", kind: "blocker" });
	expect(managerEvents.length === 1 && idx(managerEvents, 0)?.escalate === false, "a regular manager report without to should still escalate level by level").toBeTruthy();
	expect(managerDefault.isError, "a regular manager report without to must not be rejected").not.toBe(true);
});

it("handover: after a manager departs, receipts and reports addressed to its department are persisted first and never lost", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (t: string) => {
			toBoss.push(t);
		},
		onChange: () => {},
	}));
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	// Manager leaves office: the handover book records m1 as the manager of the docs department.
	await runtime.fire(["m1"]);
	expect(runtime.members().join(","), "the manager should have departed").toBe("w1");
	const vacated = deptOf(handoverOf(paths), "docs");
	expect(vacated && Object.hasOwn(dev<Record<string, unknown>>(vacated.vacated), "m1"), `docs should record m1's departure: ${JSON.stringify(vacated)}`).toBeTruthy();
	// A receipt addressed to the former manager is not lost: it lands in the docs handover file.
	runtime.deliverReceipt("m1", "[reply from Alex] (task t-1, report t-1.md)\nfinished", { from: "Alex", taskId: "t-1", department: "docs" });
	const items = deptOf(handoverOf(paths), "docs").items;
	expect(items.length, `the receipt should land in the handover file, actual ${items.length}`).toBe(1);
	expect(idx(items, 0).kind === "receipt" && idx(items, 0).taskId === "t-1", "the persisted entry should carry kind and taskId").toBeTruthy();
	expect(toBoss.some((t) => /handover/.test(t)), `the boss side must get a "holding it for now" note instead of silence`).toBeTruthy();
	// The same holds for a member's own report.
	runtime.pool.onMemberEvent(() => {});
	expect(handoverModule.backlog(paths).some((b) => b.department === "docs" && b.count === 1), "the backlog count should show 1").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("handover: after a manager is re-appointed, items are delivered in arrival order and survive a restart", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
			{ name: "m2", codename: "Ada Jr", role: "manager", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	// Part one: simulate the previous process where the manager left office and two messages piled up (timestamps staggered by hand to verify ordering).
	handoverModule.vacate(paths, "docs", "m1");
	const first = handoverModule.push(paths, "docs", { kind: "report", from: "Alex", to: "m1", text: "the first job is done" });
	await new Promise((r) => setTimeout(r, 5));
	const second = handoverModule.push(paths, "docs", { kind: "receipt", from: "Alex", to: "m1", taskId: "t-2", text: "the second job's receipt" });
	expect(first && second && first.at <= second.at, "the two messages should be ordered").toBeTruthy();
	// "Restart": a brand-new runtime reads the same state.
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	// Re-appointment: m2 takes over and the piled-up messages enter its session in order.
	runtime.pool.rebindRole = async () => {};
	const deliver = runtime.pool.insert;
	runtime.pool.insert = async () => { throw new Error("rack temporarily unavailable"); };
	const firstAttempt = await runtime.appointManager("docs", "m2");
	expect(firstAttempt.ok && /pending handover/.test(firstAttempt.message), `it should keep the appointment and report the pending handover: ${firstAttempt.message}`).toBeTruthy();
	expect(runtime.handoverBacklog()[0]?.count, "a failed delivery must stay in the handover book").toBe(2);
	runtime.pool.insert = deliver;
	const result = await runtime.appointManager("docs", "m2");
	expect(result.ok, `the appointment should succeed: ${result.message}`).toBeTruthy();
	expect(/Handed over 2 item/.test(result.message), `the reply should report the count: ${result.message}`).toBeTruthy();
	expect(toMember.length, `both items should be handed over, actual ${toMember.length}`).toBe(2);
	expect(toMember.every((m) => m.name === "m2"), "the recipient should be the new manager").toBeTruthy();
	expect(idx(toMember, 0).text.includes("the first job is done"), `the order was scrambled: ${toMember.map((m) => m.text).join(" | ")}`).toBeTruthy();
	expect(idx(toMember, 1).text.includes("the second job's receipt"), "the second message is out of order").toBeTruthy();
	expect(/\[Handover · previous manager departed/.test(idx(toMember, 0).text), "the handover message should say it comes from a re-appointment handover").toBeTruthy();
	// Cleared once handed over: no double delivery.
	expect(deptOf(handoverOf(paths), "docs").items.length, "should be empty after delivery").toBe(0);
	expect(runtime.handoverBacklog().length, "no backlog should remain after delivery").toBe(0);
	expect(runtime.departmentLines().find((d) => d.name === "docs")?.vacancy, "after re-appointment the seat should no longer be vacant").toBe(false);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("handover: after a manager departs, member reports land in the handover file instead of a void", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho3-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (t: string) => {
			toBoss.push(t);
		},
		onChange: () => {},
	}));
	runtime.pool.insert = async () => "";
	await runtime.fire(["m1"]);
	runtime.start();
	// Uses the real event channel: start() subscribes to pool events (event -> deliverReport).
	const handler = dev<Handler>(runtime.pool.eventHandlers.find((fn) => typeof fn === "function" && fn.length >= 2));
	expect(handler, "runtime should have subscribed to member events").toBeTruthy();
	handler("w1", { kind: "report", generation: 1, from: "Alex", to: "m1", text: "I'm stuck here", escalate: false, department: "docs" });
	await new Promise((r) => setTimeout(r, 20));
	const items = deptOf(handoverOf(paths), "docs").items;
	expect(items.length, `the report should land in the handover file, actual ${items.length} : ${JSON.stringify(items)}`).toBe(1);
	expect(idx(items, 0).kind, "the kind should be report").toBe("report");
	expect(toBoss.some((t) => /handover/.test(t)), `the boss side should also see "holding it for now"`).toBeTruthy();
	const recipients: Array<{ name: string; text: string }> = [];
	runtime.pool.rebindRole = async () => {};
	runtime.pool.insert = async (name: string, text: string) => { recipients.push({ name, text }); return ""; };
	expect((await runtime.appointManager("docs", "w1")).ok, "the appointment should succeed").toBeTruthy();
	expect((await hireApproved(dev<Parameters<typeof hireApproved>[0]>(runtime), [{ name: "w2", role: "worker", department: "docs" }])).ok, "a new member should be hired").toBeTruthy();
	handler("w2", { kind: "report", generation: 1, from: "OldCallsign", to: "m1", text: "a new report", escalate: false });
	await new Promise((r) => setImmediate(r));
	expect(recipients.some(({ name, text }) => name === "w1" && text.includes("a new report")), "the report destination should follow the current manager").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- Shutdown-time follow-up buffering: storage and replay are separate (F ticket)
it("F: on shutdown a manager buffer lands in the real department handover book, while the boss buffer replays only with the same session, exactly once", async () => {
	const { StewardRuntime } = runtimeModule;
	const install = (__load1).default;
	// Replayed entries share the same merged delivery as regular ones; assertions reuse the product's merge function instead of hand-written joined strings.
	const { mergeFollowUpTexts } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-f-buffer-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(
			team,
			paths,
			[
				{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
				{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
			],
		);
		alignDepartments(team);
		saveTeam(paths, team);

		// Capture the runtime instance the extension builds internally: ensureRuntime only fires on command/tool paths, so session_start alone never yields it.
		const started: LooseRuntime[] = [];
		const originalStart = StewardRuntime.prototype.start;
		StewardRuntime.prototype.start = function patched(...args) {
			started.push(dev<LooseRuntime>(this));
			return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
		};

		const ctxFor = (sessionId: string) => ({
			cwd: dir,
			hasUI: false,
			ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: unknown, t: string) => t } },
			sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
		});
		// Build a fake pi that only registers hooks; with `dead` set, sendUserMessage throws = the foreground is unreachable.
		// Wait for the two-level microtask settlement the extension schedules itself (the `queueMicrotask` callback awaits delivery inside).
		const microtaskBoundary = async () => {
			for (let round = 0; round < 3; round += 1) await new Promise((r) => setImmediate(r));
		};
		const makePi = (sent: string[], dead: { value: boolean }) => {
			const handlers = new Map<string, Handler>();
			const pi = {
				on: (name: string, fn: Handler) => {
					handlers.set(name, fn);
				},
				registerCommand: (name: string, def: { handler: Handler }) => {
					handlers.set(`cmd:${name}`, def.handler);
				},
				registerTool: (def: { name: string }) => {
					handlers.set(`tool:${def.name}`, dev<Handler>(def));
				},
				registerShortcut: () => {},
				appendEntry: () => {},
				sendUserMessage: (text: string) => {
					if (dead.value) throw new Error("no active session");
					sent.push(text);
				},
			};
			return { handlers, pi };
		};

		try {
			// ---- 1) Manager buffering: on shutdown the entries land verbatim in the docs handover ledger and must not be delivered opportunistically ----
			// @segment-1
			const sent1: string[] = [];
			const { handlers: h1, pi: pi1 } = makePi(sent1, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi1));
			await H(h1, "session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await H(h1, "cmd:steward")("status", ctxFor("sess-f"));
			const rt1 = lastStarted(started);
			expect(rt1, "the extension's internal runtime instance should be reachable").toBeTruthy();
			rt1.followUpBatcher.enqueue("m1", { text: "pending receipt for the manager", kind: "receipt", from: "Alex", to: "m1" });
			await H(h1, "session_shutdown")({ reason: "quit" }, ctxFor("sess-f"));
			const docsItems = deptOf(handoverOf(paths), "docs")?.items ?? [];
			expect(docsItems.length, `on shutdown the manager buffer must land in the docs handover book, actual ${docsItems.length}`).toBe(1);
			expect(idx(docsItems, 0).text, `the persisted body must be unchanged: ${JSON.stringify(idx(docsItems, 0).text)}`).toBe("pending receipt for the manager");
			expect(idx(docsItems, 0).to === "m1" && idx(docsItems, 0).from === "Alex", `persistence should keep both sender and recipient: ${JSON.stringify(idx(docsItems, 0))}`).toBeTruthy();
			expect(sent1.length, `nothing may be delivered while persisting: ${JSON.stringify(sent1)}`).toBe(0);

			// ---- 2) Boss buffering: leaves only through the same-session reload handoff, never into the handover ledger ----
			// @segment-2
			const sent2: string[] = [];
			const { handlers: h2, pi: pi2 } = makePi(sent2, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi2));
			await H(h2, "session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await H(h2, "cmd:steward")("status", ctxFor("sess-f"));
			const rt2 = lastStarted(started);
			rt2.followUpBatcher.enqueue("boss", { text: "pending receipt: w1 done" });
			rt2.followUpBatcher.enqueue("boss", { text: "pending receipt: w2 done" });
			expect(rt2.followUpBatcher.count("boss"), "the boss buffer should hold 2 items first").toBe(2);
			await H(h2, "session_shutdown")({ reason: "reload" }, ctxFor("sess-f"));
			const handoff = reloadSnapshot();
			expect(handoff && Array.isArray(dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer) && dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer.length === 2, `the reload handoff should carry the boss buffer: ${JSON.stringify(handoff?.bossBuffer)}`).toBeTruthy();
			expect(dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer.map((item) => item.text).join("|"), "the handoff bodies must be unchanged and ordered").toBe("pending receipt: w1 done|pending receipt: w2 done");
			expect(!(dev<{ items: ReloadItem[] } | undefined>(handoverOf(paths).departments["@boss"])?.items.length ?? 0), "the boss buffer must not land in the handover book").toBeTruthy();

			// ---- 3) Rebuilding the same session: the real reload alone delivers once, even with no follow-up event (B) ----
			// @segment-3
			const sent3: string[] = [];
			const { handlers: h3, pi: pi3 } = makePi(sent3, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi3));
			await H(h3, "session_start")({ reason: "reload" }, ctxFor("sess-f"));
			// Only wait for the one microtask the extension scheduled; do **not** call agent_settled and feed no input.
			await microtaskBoundary();
			const rt3 = lastStarted(started);
			expect(sent3.length, `after a reload it must deliver exactly once even with no follow-up event, actual ${sent3.length} : ${JSON.stringify(sent3)}`).toBe(1);
			// Replayed entries go through the same merged delivery as regular ones (`followup-batch.ts` keeps that merge contract).
			expect(stripCapacityFooter(idx(sent3, 0)), `the replay must deliver the originals per the merge contract: ${JSON.stringify(idx(sent3, 0))}`).toBe(mergeFollowUpTexts([{ text: "pending receipt: w1 done" }, { text: "pending receipt: w2 done" }]));
			expect(!/\[Handover|previous manager departed/.test(idx(sent3, 0)), "the boss replay must not reuse the handover header").toBeTruthy();
			expect(rt3.followUpBatcher.count("boss"), "the regular buffer should be empty after delivery").toBe(0);
			expect(rt3.takeReplayedBoss().length, "the replay queue should be empty after delivery").toBe(0);
			// Settle for real one more time: with both queues empty it must return false and must not deliver a second time.
			await H(h3, "agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await microtaskBoundary();
			expect(sent3.length, `with both queues empty at settlement nothing may be delivered twice, actual ${sent3.length}`).toBe(1);

			// ---- 2b) The replay queue must survive until `session_shutdown` calls takeBossBuffer: stopScheduling must not clear it ----
			// @segment-2b
			const sent2b: string[] = [];
			const { handlers: h2b, pi: pi2b } = makePi(sent2b, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi2b));
			await H(h2b, "session_start")({ reason: "startup" }, ctxFor("sess-f-2b"));
			await H(h2b, "cmd:steward")("status", ctxFor("sess-f-2b"));
			const rt2b = lastStarted(started);
			rt2b.followUpBatcher.enqueue("boss", { text: "regular pending A" });
			rt2b.followUpBatcher.enqueue("boss", { text: "regular pending B" });
			rt2b.restoreBossBuffer([{ text: "replayed pending" }]);
			// Simulate "the replay microtask has not run yet / delivery failed": entries are still sitting in the replay queue.
			expect(rt2b.takeReplayedBoss().length, "setup: the replay queue should hold 1 item").toBe(1);
			rt2b.restoreBossBuffer([{ text: "replayed pending" }]);
			await H(h2b, "session_shutdown")({ reason: "reload" }, ctxFor("sess-f-2b"));
			const handoff2b = reloadSnapshot();
			expect(handoff2b && Array.isArray(dev<{ bossBuffer: ReloadItem[] }>(handoff2b).bossBuffer), `2b reload handoff should carry bossBuffer: ${JSON.stringify(handoff2b?.bossBuffer)}`).toBeTruthy();
			// Order: the replay queue is earlier in time, so `takeBossBuffer()` puts it ahead of the regular buffer.
			expect(dev<{ bossBuffer: ReloadItem[] }>(handoff2b).bossBuffer.map((item) => item.text).join("|"), `2b stopScheduling must not clear the replay queue, actual ${JSON.stringify(dev<{ bossBuffer: ReloadItem[] }>(handoff2b).bossBuffer.map((item) => item.text))}`).toBe("replayed pending|regular pending A|regular pending B");
			expect(sent2b.length, `2b nothing may be delivered during shutdown: ${JSON.stringify(sent2b)}`).toBe(0);
			delete reloadHandoff.__piStewardReload;

			// ---- 4) Foreground unreachable: entries must go back to the buffer and wait, never be dropped silently ----
			// @segment-4
			const dead = { value: true };
			const wait = () => new Promise((r) => setTimeout(r, 30));
			const { handlers: h5, pi: pi5 } = makePi(sent3, dead);
			install(dev<Parameters<typeof install>[0]>(pi5));
			await H(h5, "session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await H(h5, "cmd:steward")("status", ctxFor("sess-f"));
			const rt5 = lastStarted(started);
			rt5.followUpBatcher.enqueue("boss", { text: "an undeliverable receipt" });
			await H(h5, "agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await wait();
			expect(rt5.followUpBatcher.count("boss"), `on delivery failure the item must stay buffered, actual ${rt5.followUpBatcher.count("boss")}`).toBe(1);
			dead.value = false;
			await H(h5, "agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await wait();
			// Stage 3 already delivered one (merged); the extra delivery here is entry number two.
			expect(rt5.followUpBatcher.count("boss") === 0 && sent3.length === 2, `once reachable again the redelivery should succeed: buffered ${rt5.followUpBatcher.count("boss")} / received ${sent3.length}`).toBeTruthy();

			// ---- 5) A same-cwd reload of a different session must not consume someone else's buffer ----
			// @segment-5
			rt5.followUpBatcher.enqueue("boss", { text: "must not be consumed by another session" });
			await H(h5, "session_shutdown")({ reason: "reload" }, ctxFor("sess-f"));
			delete reloadHandoff.__piStewardReload;
			const sent4: string[] = [];
			const { handlers: h6, pi: pi6 } = makePi(sent4, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi6));
			await H(h6, "session_start")({ reason: "reload" }, ctxFor("sess-f-other"));
			await H(h6, "cmd:steward")("status", ctxFor("sess-f-other"));
			const rt6 = lastStarted(started);
			await H(h6, "agent_settled")({ aborted: false }, ctxFor("sess-f-other"));
			await wait();
			expect(rt6.followUpBatcher.count("boss"), `another session must not consume someone else's buffer, actual ${rt6.followUpBatcher.count("boss")}`).toBe(0);
			expect(sent4.length, `another session should receive no replay, actual ${JSON.stringify(sent4)}`).toBe(0);

			// ---- 5b) Regression for the earlier delete-first bug: another session starting first must not eat the handoff, and the original session still gets it ----
			// @segment-5b
			const sentOwnerBefore: string[] = [];
			const { handlers: hA1, pi: piA1 } = makePi(sentOwnerBefore, { value: false });
			install(dev<Parameters<typeof install>[0]>(piA1));
			await H(hA1, "session_start")({ reason: "startup" }, ctxFor("sess-owner"));
			await H(hA1, "cmd:steward")("status", ctxFor("sess-owner"));
			const rtOwner = lastStarted(started);
			rtOwner.followUpBatcher.enqueue("boss", { text: "ordered A" });
			rtOwner.followUpBatcher.enqueue("boss", { text: "ordered B" });
			await H(hA1, "session_shutdown")({ reason: "reload" }, ctxFor("sess-owner"));
			expect(reloadSnapshot()?.sessionId, `setup: reload must write this session's handoff, actual ${JSON.stringify(reloadSnapshot()?.sessionId)}`).toBe("sess-owner");

			// A foreground with the same cwd but another sessionId starts first: it must not consume (before the fix this deleted the whole batch).
			const sentIntruder: string[] = [];
			const { handlers: hB1, pi: piB1 } = makePi(sentIntruder, { value: false });
			install(dev<Parameters<typeof install>[0]>(piB1));
			await H(hB1, "session_start")({ reason: "reload" }, ctxFor("sess-intruder"));
			await H(hB1, "cmd:steward")("status", ctxFor("sess-intruder"));
			await microtaskBoundary();
			expect(reloadSnapshot()?.sessionId, `another session's start must not consume the handoff of others (a mismatch must be preserved), actual ${JSON.stringify(reloadSnapshot()?.sessionId)}`).toBe("sess-owner");
			expect(sentIntruder.length, `another session must not receive a replay, actual ${JSON.stringify(sentIntruder)}`).toBe(0);

			// The original session returns: delivered exactly once, per the merge contract and in order.
			const sentOwner: string[] = [];
			const { handlers: hA2, pi: piA2 } = makePi(sentOwner, { value: false });
			install(dev<Parameters<typeof install>[0]>(piA2));
			await H(hA2, "session_start")({ reason: "reload" }, ctxFor("sess-owner"));
			await microtaskBoundary();
			expect(sentOwner.length, `the original session returning must deliver exactly once, actual ${sentOwner.length} : ${JSON.stringify(sentOwner)}`).toBe(1);
			expect(stripCapacityFooter(idx(sentOwner, 0)), `the replay must stay ordered per the merge contract: ${JSON.stringify(idx(sentOwner, 0))}`).toBe(mergeFollowUpTexts([{ text: "ordered A" }, { text: "ordered B" }]));
			expect(reloadHandoff.__piStewardReload, "once matched and delivered the handoff must be consumed").toBe(undefined);

			// Start once more (same session): no double delivery.
			const sentOwnerAgain: string[] = [];
			const { handlers: hA3, pi: piA3 } = makePi(sentOwnerAgain, { value: false });
			install(dev<Parameters<typeof install>[0]>(piA3));
			await H(hA3, "session_start")({ reason: "reload" }, ctxFor("sess-owner"));
			await microtaskBoundary();
			expect(sentOwnerAgain.length, `the handoff is consumed, a repeated start must not deliver again, actual ${JSON.stringify(sentOwnerAgain)}`).toBe(0);

			// ---- 5c) Concurrent start: two instances receive the same session's reload => exactly one delivery in total ----
			// @segment-5c
			const { handlers: hR0, pi: piR0 } = makePi([], { value: false });
			install(dev<Parameters<typeof install>[0]>(piR0));
			await H(hR0, "session_start")({ reason: "startup" }, ctxFor("sess-race"));
			await H(hR0, "cmd:steward")("status", ctxFor("sess-race"));
			lastStarted(started).followUpBatcher.enqueue("boss", { text: "concurrent once only" });
			await H(hR0, "session_shutdown")({ reason: "reload" }, ctxFor("sess-race"));
			expect(reloadSnapshot()?.sessionId, "setup: the race-scenario handoff should be written").toBe("sess-race");
			const sentRaceX: string[] = [];
			const sentRaceY: string[] = [];
			const { handlers: hRX, pi: piRX } = makePi(sentRaceX, { value: false });
			const { handlers: hRY, pi: piRY } = makePi(sentRaceY, { value: false });
			install(dev<Parameters<typeof install>[0]>(piRX));
			install(dev<Parameters<typeof install>[0]>(piRY));
			// Two instances receive the same session's reload at once: do not await the first, so they really interleave.
			await Promise.all([
				H(hRX, "session_start")({ reason: "reload" }, ctxFor("sess-race")),
				H(hRY, "session_start")({ reason: "reload" }, ctxFor("sess-race")),
			]);
			await microtaskBoundary();
			expect(sentRaceX.length + sentRaceY.length, `concurrent starts together may deliver once, actual ${sentRaceX.length + sentRaceY.length} : ${JSON.stringify([...sentRaceX, ...sentRaceY])}`).toBe(1);
			delete reloadHandoff.__piStewardReload;
			// ---- 6) Replayed entries must join the regular queue's **same** merged delivery, never be delivered one by one ----
			// @segment-6
			const sent6: string[] = [];
			const { handlers: h7, pi: pi7 } = makePi(sent6, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi7));
			await H(h7, "session_start")({ reason: "startup" }, ctxFor("sess-f-merge"));
			await H(h7, "cmd:steward")("status", ctxFor("sess-f-merge"));
			const rt7 = lastStarted(started);
			rt7.restoreBossBuffer([{ text: "replay one" }, { text: "replay two" }]);
			rt7.followUpBatcher.enqueue("boss", { text: "regular three" });
			expect(rt7.flushFollowUps("boss"), "with both replay and regular items it should deliver and return true").toBe(true);
			await wait();
			expect(sent6.length, `replay and regular must merge into one delivery, actual ${sent6.length} : ${JSON.stringify(sent6)}`).toBe(1);
			expect(stripCapacityFooter(idx(sent6, 0)), `must merge in original order: ${JSON.stringify(idx(sent6, 0))}`).toBe(mergeFollowUpTexts([{ text: "replay one" }, { text: "replay two" }, { text: "regular three" }]));
			expect(rt7.followUpBatcher.count("boss") === 0 && rt7.takeReplayedBoss().length === 0, "both queues should be empty after delivery").toBeTruthy();

			// 6b) When the foreground is unreachable both queues must be refilled in their original order, and recovery still yields one merged delivery.
			const deadMerge = { value: true };
			const { handlers: h8, pi: pi8 } = makePi(sent6, deadMerge);
			install(dev<Parameters<typeof install>[0]>(pi8));
			await H(h8, "session_start")({ reason: "startup" }, ctxFor("sess-f-merge"));
			await H(h8, "cmd:steward")("status", ctxFor("sess-f-merge"));
			const rt8 = lastStarted(started);
			rt8.restoreBossBuffer([{ text: "replay A" }, { text: "replay B" }]);
			rt8.followUpBatcher.enqueue("boss", { text: "regular C" });
			expect(rt8.flushFollowUps("boss"), "it must return false when the front-end is unreachable").toBe(false);
			expect(rt8.takeReplayedBoss().length === 2 && rt8.followUpBatcher.count("boss") === 1, "both queues should be refilled after failure").toBeTruthy();
			rt8.restoreBossBuffer([{ text: "replay A" }, { text: "replay B" }]);
			deadMerge.value = false;
			const sent6Before = sent6.length;
			expect(rt8.flushFollowUps("boss"), "once reachable again it should deliver").toBe(true);
			await wait();
			expect(sent6.length, `once reachable again it should redeliver once, actual +${sent6.length - sent6Before}`).toBe(sent6Before + 1);
			expect(stripCapacityFooter(last(sent6)), `after refilling it must merge in order: ${JSON.stringify(last(sent6))}`).toBe(mergeFollowUpTexts([{ text: "replay A" }, { text: "replay B" }, { text: "regular C" }]));
			// ---- 7) Merged delivery: 3 regular + 2 replayed entries are delivered once; a failed refill does not cross-contaminate ----
			// Count real calls with a `deliverToBoss` stub, asserting "called once" rather than only inspecting the body.
			const delivered7: string[] = [];
			const sent7: string[] = [];
			const dead7 = { value: true };
			const { handlers: h9, pi: pi9 } = makePi(sent7, dead7);
			install(dev<Parameters<typeof install>[0]>(pi9));
			await H(h9, "session_start")({ reason: "startup" }, ctxFor("sess-f-ratio"));
			await H(h9, "cmd:steward")("status", ctxFor("sess-f-ratio"));
			const rt9 = lastStarted(started);
			const countDeliver = () => {
				const original = dev<(text: string, delivery?: string) => unknown>(rt9.options.deliverToBoss);
				let calls = 0;
				rt9.options.deliverToBoss = (text, delivery) => {
					calls += 1;
					delivered7.push(text);
					return dead7.value ? false : original.call(rt9.options, text, delivery);
				};
				return () => calls;
			};
			const readCalls = countDeliver();
			const regular7 = [{ text: "regular one" }, { text: "regular two" }, { text: "regular three" }];
			const replayed7 = [{ text: "replay one" }, { text: "replay two" }];
			rt9.restoreBossBuffer(replayed7);
			for (const item of regular7) rt9.followUpBatcher.enqueue("boss", item);
			const payload7 = mergeFollowUpTexts([...replayed7, ...regular7]);
			expect(rt9.flushFollowUps("boss"), "it must return false when the front-end is unreachable").toBe(false);
			expect(readCalls(), `both sources must call deliverToBoss once, actual ${readCalls()}`).toBe(1);
			expect(stripCapacityFooter(idx(delivered7, 0)), `the payload must put replays first, regulars after, joined by ---: ${JSON.stringify(idx(delivered7, 0))}`).toBe(payload7);
			expect(idx(delivered7, 0).split("\n\n---\n\n").length, "the payload should hold 5 bodies").toBe(5);
			// Failed refill: replayed entries return to the replay queue and regular ones to the regular queue, each keeping its order.
			// (`takeReplayedBoss` empties it, so store the value once and assert on that.)
			const keptReplayed7 = rt9.takeReplayedBoss();
			expect(keptReplayed7.length === 2 && rt9.followUpBatcher.count("boss") === 3, `after failure both queues must refill: replay ${keptReplayed7.length} / regular ${rt9.followUpBatcher.count("boss")}`).toBeTruthy();
			expect(keptReplayed7.map((item) => item.text).join("|"), `replay items must refill in order: ${JSON.stringify(keptReplayed7.map((item) => item.text))}`).toBe("replay one|replay two");
			rt9.restoreReplayedBoss(keptReplayed7);
			dead7.value = false;
			expect(rt9.flushFollowUps("boss"), "once reachable again it should deliver").toBe(true);
			expect(readCalls(), `after recovery it should call once more, actual ${readCalls()}`).toBe(2);
			expect(idx(delivered7, 1), `after refilling the payload must be identical to the failed one: ${JSON.stringify(idx(delivered7, 1))}`).toBe(idx(delivered7, 0));
			expect(rt9.followUpBatcher.count("boss") === 0 && rt9.takeReplayedBoss().length === 0, "both queues should be empty after delivery").toBeTruthy();
		} finally {
			// Every constructed runtime carries timers (status heartbeat/poll), and one left running keeps the whole test process alive.
			for (const rt of started) {
				try { rt.stop(); } catch { /* stopping again is a no-op */ }
			}
			StewardRuntime.prototype.start = originalStart;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- Corrupt ledger: reload recovery only degrades, it does not block buffered replay
it("reload: when the ledger is corrupt, interrupted-recovery only warns while the boss buffer replay still completes", async () => {
	const { StewardRuntime } = runtimeModule;
	const registerSteward = (__load1).default;
	const { mergeFollowUpTexts } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-reload-corrupt-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	alignDepartments(team);
	saveTeam(paths, team);
	ensureDirs(paths);
	const notices: Array<{ text: string; level?: string }> = [];
	const started: LooseRuntime[] = [];
	const originalStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	const ctxFor = (sessionId: string) => ({
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const microtaskBoundary = async () => {
		for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		const sent: string[] = [];
		const { handlers: h1, pi: pi1 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi1));
		await H(h1, "session_start")({ reason: "startup" }, ctxFor("sess-corrupt-reload"));
		await H(h1, "cmd:steward")("status", ctxFor("sess-corrupt-reload"));
		const rt1 = lastStarted(started);
		expect(rt1, "the extension's internal runtime instance should be reachable").toBeTruthy();
		rt1.followUpBatcher.enqueue("boss", { text: "pending receipt: must arrive even with a corrupt ledger" });
		await H(h1, "session_shutdown")({ reason: "reload" }, ctxFor("sess-corrupt-reload"));
		const handoff = reloadSnapshot();
		expect(handoff && handoff.sessionId === "sess-corrupt-reload" && dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer?.length === 1, `the reload handoff should carry this session and 1 boss-buffer item: ${JSON.stringify(handoff)}`).toBeTruthy();
		// Crash window: the ledger was truncated to 0 bytes and the old code threw inside resumeTasks, cutting the whole buffered replay.
		writeFileSync(paths.tasks, "", "utf8");
		notices.length = 0;
		const { handlers: h2, pi: pi2 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi2));
		await H(h2, "session_start")({ reason: "reload" }, ctxFor("sess-corrupt-reload"));
		await microtaskBoundary();
		expect(sent.length, `a corrupt ledger must not block the boss buffer replay, actually received ${sent.length}: ${JSON.stringify(sent)}`).toBe(1);
		expect(idx(sent, 0), `the replayed body must be unchanged: ${JSON.stringify(idx(sent, 0))}`).toBe(mergeFollowUpTexts([{ text: "pending receipt: must arrive even with a corrupt ledger" }]));
		expect(notices.some((notice) => notice.level === "warning" && notice.text.includes("ledger") && (notice.text.includes("unreadable") || notice.text.includes("corrupt"))), `a corrupt ledger must warn the user that recovery is degraded: ${JSON.stringify(notices)}`).toBeTruthy();
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// Stopping again is a no-op.
			}
		}
		StewardRuntime.prototype.start = originalStart;
		delete reloadHandoff.__piStewardReload;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- headless: a corrupt-ledger warning does not depend on the UI
it("headless: a corrupt-ledger reload warning must be persisted, queryable and redacted, the UI prompts only once, and the buffer still replays once", async () => {
	const { StewardRuntime } = runtimeModule;
	const extension = __load1;
	const registerSteward = extension.default;
	const { logRuntimeWarning } = extension;
	const { clearCrashLog } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-headless-warn-"));
	const paths = stewardPaths(dir);
	const crashFile = join(dir, "crash", "crash.log");
	// Tests default the global crash log to none (see lib/context.mjs); this points it at a temp dir so the production env config is exercised.
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	alignDepartments(team);
	saveTeam(paths, team);
	ensureDirs(paths);
	const started: LooseRuntime[] = [];
	const originalStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const ctxFor = (sessionId: string, hasUI: boolean, notices: Array<{ text: string; level?: string }>) => ({
		cwd: dir,
		hasUI,
		ui: {
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	// Crash logs are chunked per `===== <ts> [source]`: only the runtime-warning block written by this task is taken, and the team context is parsed out of it.
	const warningBlocks = (file = crashFile) => {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"))
			.map((block) => ({
				raw: `===== ${block}`,
				cwd: /^cwd: (.*)$/m.exec(block)?.[1] ?? "",
				summary: /^summary: (.*)$/m.exec(block)?.[1] ?? "",
			}));
	};
	const microtaskBoundary = async () => {
		for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		// ---- Phase 1: a foreground with a UI toasts only once, and the body must already be on disk ----
		const uiNotices: Array<{ text: string; level?: string }> = [];
		const sent: string[] = [];
		const { handlers: h1, pi: pi1 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi1));
		await H(h1, "session_start")({ reason: "startup" }, ctxFor("sess-headless-warn", true, uiNotices));
		await H(h1, "cmd:steward")("status", ctxFor("sess-headless-warn", true, uiNotices));
		const rt1 = lastStarted(started);
		expect(rt1, "the extension's internal runtime instance should be reachable").toBeTruthy();
		rt1.followUpBatcher.enqueue("boss", { text: "replayed exactly once" });
		await H(h1, "session_shutdown")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		writeFileSync(paths.tasks, "", "utf8");
		uiNotices.length = 0;
		const { handlers: h2, pi: pi2 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi2));
		await H(h2, "session_start")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		await microtaskBoundary();
		expect(sent.length, `a corrupt ledger must not block the replay, actually delivered ${sent.length}`).toBe(1);
		const uiLedger = uiNotices.filter((notice) => notice.text.includes("Task ledger"));
		const loggedLedger = warningBlocks().filter((block) => block.summary.includes("Task ledger"));
		expect(uiLedger.length, `a corrupt ledger must warn the UI first: ${JSON.stringify(uiNotices)}`).toBeGreaterThan(0);
		expect(loggedLedger.length, `each UI warning must persist exactly once and logging must not add toasts back: ui=${uiLedger.length}, log=${loggedLedger.length}`).toBe(uiLedger.length);
		expect(uiLedger.length, `the UI must not pop the same warning twice: ${JSON.stringify(uiNotices)}`).toBe(new Set(uiLedger.map((notice) => notice.text)).size);
		expect(loggedLedger.some((block) => block.summary.includes("skipping orphaned worktree claim cleanup") || block.summary.includes("skipping published-report reconciliation") || block.summary.includes("treating it as no tasks awaiting recovery")), `the recovery entry's degradation must be locatable in logs: ${JSON.stringify(warningBlocks())}`).toBeTruthy();
		expect(loggedLedger.every((block) => block.cwd === dir && block.summary.startsWith("[team:default] ")), `warnings must carry project and team context: ${JSON.stringify(warningBlocks())}`).toBeTruthy();

		// ---- Phase 2: the same recovery entry with a headless foreground locates it purely from disk ----
		lastStarted(started).followUpBatcher.enqueue("boss", { text: "headless replay exactly once" });
		await H(h2, "session_shutdown")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		sent.length = 0;
		const headlessNotices: Array<{ text: string; level?: string }> = [];
		const beforeHeadless = warningBlocks().length;
		const { handlers: h3, pi: pi3 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi3));
		await H(h3, "session_start")({ reason: "reload" }, ctxFor("sess-headless-warn", false, headlessNotices));
		await microtaskBoundary();
		expect(sent.length, `headless must still replay the buffer exactly once, actual ${sent.length}`).toBe(1);
		expect(headlessNotices.length, `headless must not attempt a toast: ${JSON.stringify(headlessNotices)}`).toBe(0);
		const headlessBlocks = warningBlocks().slice(beforeHeadless);
		expect(headlessBlocks.some((block) => block.summary.includes("Task ledger")), `the headless recovery warning must be readable from logs: ${JSON.stringify(warningBlocks())}`).toBeTruthy();
		expect(headlessBlocks.every((block) => block.cwd === dir && block.summary.startsWith("[team:default] ")), `headless warnings must also locate the project and team: ${JSON.stringify(headlessBlocks)}`).toBeTruthy();

		// ---- Phase 3: rotate/cleanup on the crash log, verifying redaction and failure isolation ----
		// The token is concatenated at runtime: the source never stores the full form, so the test stub itself is not a leak point.
		const secret = ["sk", "abcdefgh", "12345678"].join("-");
		const rotating = join(dir, "rotating", "crash.log");
		const padding = "x".repeat(400);
		// A small threshold synthesises the environment: the second entry must rotate the first to `.1` (appendCrashLog has the same 2 MiB rotation).
		logRuntimeWarning(paths, `rotation A ${secret}`, { path: rotating, maxBytes: 300, detail: padding });
		logRuntimeWarning(paths, `rotation B ${secret}`, { path: rotating, maxBytes: 300, detail: padding });
		expect(existsSync(`${rotating}.1`), "exceeding maxBytes must rotate out .1 so logs never grow unbounded").toBeTruthy();
		for (const file of [rotating, `${rotating}.1`]) {
			const text = readFileSync(file, "utf8");
			expect(!text.includes(secret), `${file} must not persist the raw token`).toBeTruthy();
			expect(text.includes("[REDACTED]"), `${file} must keep the redaction marker`).toBeTruthy();
		}
		// ---- Boundary regression: redaction must precede truncation, so a cut through the middle of a credential leaks no prefix ----
		const boundary = join(dir, "boundary", "crash.log");
		// summary 900: place the cut exactly inside a URL password (clip-first would leave `https://user:s3`).
		logRuntimeWarning(paths, `${"A".repeat(860)} https://user:s3cr3tpass@host/x`, {
			path: boundary,
			maxBytes: 64 * 1024 * 1024,
		});
		// detail 8000: place the cut inside a `token=` assignment (clip-first would leave a bare value fragment).
		logRuntimeWarning(paths, "boundary detail redaction", {
			path: boundary,
			maxBytes: 64 * 1024 * 1024,
			detail: `${"B".repeat(7980)} token=s3cr3tvalue1234567890 and more padding here`,
		});
		const boundaryText = readFileSync(boundary, "utf8");
		// Cut inside a credential: only "redact first" yields a prefix of [REDACTED] instead of the raw credential.
		expect(boundaryText.includes("https://[REDACTED]@hos") && !boundaryText.includes("https://user:"), `the truncated URL credential must already be replaced with [REDACTED]: ${boundaryText.match(/https:\/\/[^…]*/) ?? "(none)"}`).toBeTruthy();
		expect(boundaryText.includes("token=[REDACTED] ") && !boundaryText.includes("token=s3cr3tvalue1234567890"), `the truncated token= assignment must already be replaced with [REDACTED]: ${boundaryText.match(/token=[^ ]*/) ?? "(none)"}`).toBeTruthy();

		// Failure isolation: disabled (none) and an unwritable path both return undefined and never throw.
		process.env.PI_STEWARD_CRASH_LOG = "none";
		expect(logRuntimeWarning(paths, `disabled config ${secret}`), "it must silently skip when PI_STEWARD_CRASH_LOG=none").toBe(undefined);
		process.env.PI_STEWARD_CRASH_LOG = crashFile;
		const blocked = join(dir, "blocked");
		mkdirSync(blocked, { recursive: true });
		// Point path at a directory: appendFileSync must fail (EISDIR) and the existing exception isolation returns undefined.
		expect(logRuntimeWarning(paths, "unwritable path", { path: blocked }), "a log persistence failure must be silently isolated").toBe(undefined);
		// Existing cleanup: the same clearCrashLog used by /steward logs clear removes the main file and the rotated backup.
		expect(clearCrashLog(crashFile), "the existing cleanup entry should clear the crash log").not.toBe(undefined);
		expect(!existsSync(crashFile), "the main log must disappear after cleanup").toBeTruthy();
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// Stopping again is a no-op.
			}
		}
		StewardRuntime.prototype.start = originalStart;
		delete reloadHandoff.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- stopAndWait: the warning gap when shutdown fails
it("stopAndWait: a stop failure on session switch/team switch/close must leave a redacted warning and still wrap up, while normal start-stop logs nothing", async () => {
	const { StewardRuntime } = runtimeModule;
	const { createTeamDir, teamExists } = __load4;
	const extension = __load1;
	const registerSteward = extension.default;
	const dir = mkdtempSync(join(tmpdir(), "steward-stop-warn-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	// The token is concatenated at runtime: the source never stores the full form, so the test stub itself is not a leak point.
	const leak = ["sk", "deadbeef", "cafe"].join("-");
	const originalStart = StewardRuntime.prototype.start;
	const originalStopAndWait = StewardRuntime.prototype.stopAndWait;
	const started: LooseRuntime[] = [];
	let rejectStop = false;
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	StewardRuntime.prototype.stopAndWait = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		if (rejectStop) return Promise.reject(new Error(`rack did not confirm exit within 4s, leftover token=${leak}`));
		return dev<Promise<void>>((originalStopAndWait as (...a: unknown[]) => unknown).apply(this, args));
	};
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const notices: Array<{ text: string; level?: string }> = [];
	const ctxFor = (sessionId: string, reason = "startup") => ({
		reason,
		cwd: dir,
		hasUI: true,
		mode: "tui",
		ui: {
			getEditorComponent: () => undefined,
			setEditorComponent: (component: unknown) => {
				if (typeof component !== "function") throw new TypeError("setEditorComponent is not a function");
			},
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		const sent: string[] = [];
		const { handlers: h, pi } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi));
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-a"));
		await H(h, "cmd:steward")("status", ctxFor("sess-stop-a"));
		expect(lastStarted(started), "setup: the instance should be started first").toBeTruthy();

		// ---- 1) session_start detaches the old instance (same cwd, new session) and its shutdown fails: the recovery chain continues ----
		rejectStop = true;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-b"));
		const afterDetach = warningBlocks();
		expect(afterDetach.some((block) => block.includes("the old runtime on session/cwd switch")), `a session-switch stop failure must leave a warning: ${JSON.stringify(afterDetach)}`).toBeTruthy();
		const detachBlock = afterDetach.find((block) => block.includes("the old runtime on session/cwd switch"));
		expect(detachBlock?.includes("Old session: sess-stop-a") && detachBlock?.includes("new session: sess-stop-b"), `the warning must carry session context: ${detachBlock}`).toBeTruthy();
		expect(detachBlock?.includes("[REDACTED]") && !detachBlock?.includes(leak), `stop-failure warnings must go through M13 redaction: ${detachBlock}`).toBeTruthy();

		// ---- 2) A team switch whose shutdown fails: the switch still completes ----
		createTeamDir(dir, "beta");
		expect(teamExists(dir, "beta"), "setup: the named team should already exist").toBeTruthy();
		await H(h, "cmd:steward")("status", ctxFor("sess-stop-b"));
		notices.length = 0;
		await H(h, "cmd:steward")("team use beta", ctxFor("sess-stop-b"));
		expect(notices.some((notice) => notice.text.includes(`Switched to team "beta"`)), `a stop failure must not block the team switch: ${JSON.stringify(notices)}`).toBeTruthy();
		const switchBlock = warningBlocks().find((block) => block.includes(`switching to team "beta" continues`));
		expect(switchBlock, `a team-switch stop failure must leave a warning: ${JSON.stringify(warningBlocks())}`).toBeTruthy();
		expect(dev<string>(switchBlock).includes("Team before switch: default") && dev<string>(switchBlock).includes("target team: beta"), `the team-switch warning must carry both teams: ${switchBlock}`).toBeTruthy();

		// ---- 3) A session close whose shutdown fails: closing and the reload snapshot still complete ----
		rejectStop = true;
		const beforeClose = warningBlocks().length;
		await H(h, "session_shutdown")({ reason: "shutdown" }, ctxFor("sess-stop-b"));
		const closeBlock = warningBlocks().slice(beforeClose).find((block) => block.includes("session close and reload continue"));
		expect(closeBlock, `a shutdown stop failure must leave a warning: ${JSON.stringify(warningBlocks().slice(beforeClose))}`).toBeTruthy();
		expect(dev<string>(closeBlock).includes("Close reason: shutdown") && dev<string>(closeBlock).includes("session: sess-stop-b"), `the close warning must carry the reason and session: ${closeBlock}`).toBeTruthy();

		// ---- 3b) detach itself throws (a UI cleanup exception): it must stay inside the guard, the old instance must still stop, and the recovery must not be cut ----
		// The test stub's ctx.ui throws when restoring the previous editor: after attach, detachRuntime's ui.exit always throws.
		rejectStop = false;
		await H(h, "cmd:steward")("attach", ctxFor("sess-stop-b"));
		const beforeDetachThrow = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-e"));
		const detachBlocks = warningBlocks().slice(beforeDetachThrow);
		const detachThrowBlock = detachBlocks.find((block) => block.includes("the old runtime's UI"));
		expect(detachThrowBlock, `a detach cleanup exception must leave a warning: ${JSON.stringify(detachBlocks)}`).toBeTruthy();
		expect(dev<string>(detachThrowBlock).includes("setEditorComponent") || dev<string>(detachThrowBlock).includes("is not a function"), `the detach exception must carry the real error: ${detachThrowBlock}`).toBeTruthy();
		expect(dev<string>(detachThrowBlock).includes("Old session: sess-stop-b") && dev<string>(detachThrowBlock).includes("old cwd:"), `the UI-cleanup warning must carry the old session/old cwd: ${detachThrowBlock}`).toBeTruthy();
		expect(!detachBlocks.some((block) => block.includes("the old runtime on session/cwd switch")), `a successful stop must not be reported as a stop failure: ${JSON.stringify(detachBlocks)}`).toBeTruthy();
		notices.length = 0;
		await H(h, "cmd:steward")("status", ctxFor("sess-stop-e"));
		expect(notices.some((notice) => notice.text.includes("Team is empty") || notice.text.includes("member(s) online") || notice.text.includes("steward")), `after a detach throw the recovery chain must still proceed: ${JSON.stringify(notices)}`).toBeTruthy();

		// ---- 4) Normal repeated start/stop: no gratuitous warnings (only real failures are written to disk) ----
		rejectStop = false;
		const beforeNormal = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-c"));
		await H(h, "session_shutdown")({ reason: "shutdown" }, ctxFor("sess-stop-c"));
		expect(warningBlocks().length, `normal start-stop must add no stop warnings: ${JSON.stringify(warningBlocks().slice(beforeNormal))}`).toBe(beforeNormal);
	} finally {
		rejectStop = false;
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// Stopping again is a no-op.
			}
		}
		StewardRuntime.prototype.start = originalStart;
		StewardRuntime.prototype.stopAndWait = originalStopAndWait;
		delete reloadHandoff.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- detach exceptions: a UI cleanup throw must not leave the old instance behind
it("detach error: a throwing UI cleanup must still release the old instance and stop exactly once, and the handover binds the new session identity", async () => {
	const { StewardRuntime } = runtimeModule;
	const extension = __load1;
	const registerSteward = extension.default;
	const dir = mkdtempSync(join(tmpdir(), "steward-detach-ui-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	const originalStart = StewardRuntime.prototype.start;
	const originalStopAndWait = StewardRuntime.prototype.stopAndWait;
	const started: LooseRuntime[] = [];
	const stopped: LooseRuntime[] = [];
	let stopStub = "off";
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	StewardRuntime.prototype.stopAndWait = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		if (stopStub !== "off") {
			stopped.push(dev<LooseRuntime>(this));
			return stopStub === "reject" ? Promise.reject(new Error("rack did not confirm exit")) : Promise.resolve();
		}
		return dev<Promise<void>>((originalStopAndWait as (...a: unknown[]) => unknown).apply(this, args));
	};
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const notices: Array<{ text: string; level?: string }> = [];
	// The stub's setEditorComponent installs the factory but throws when restoring the previous editor: attach enters the mode and ui.exit throws.
	const ctxFor = (sessionId: string) => ({
		reason: "startup",
		cwd: dir,
		hasUI: true,
		mode: "tui",
		ui: {
			getEditorComponent: () => undefined,
			setEditorComponent: (component: unknown) => {
				if (typeof component !== "function") throw new TypeError("setEditorComponent is not a function");
			},
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		const sent: string[] = [];
		const { handlers: h, pi } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi));
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-ui-old"));
		await H(h, "cmd:steward")("attach", ctxFor("sess-ui-old"));
		const old = lastStarted(started);
		expect(old, "setup: attach should start the old instance first").toBeTruthy();
		stopStub = "resolve";
		const before = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-ui-new"));
		const blocks = warningBlocks().slice(before);
		expect(stopped.length === 1 && idx(stopped, 0) === old, `after a UI-cleanup throw the old instance must stop exactly once: ${stopped.length}`).toBeTruthy();
		const uiBlock = blocks.find((block) => block.includes("clean up the old runtime's UI"));
		expect(uiBlock, `a UI-cleanup exception must leave its own diagnostic: ${JSON.stringify(blocks)}`).toBeTruthy();
		expect(dev<string>(uiBlock).includes("setEditorComponent") || dev<string>(uiBlock).includes("is not a function"), `the UI diagnostic must carry the real error: ${uiBlock}`).toBeTruthy();
		expect(!blocks.some((block) => block.includes("the old runtime on session/cwd switch")), `a successful stop must not be reported as a stop failure: ${JSON.stringify(blocks)}`).toBeTruthy();
		// After the handover the new identity must be bound: ensureRuntime must not reuse the old instance.
		await H(h, "cmd:steward")("status", ctxFor("sess-ui-new"));
		expect(lastStarted(started), "the old instance is reused: the handover still hits the old runtime").not.toBe(old);
		expect(lastStarted(started).options.sessionId, `the new instance must bind the new session: ${lastStarted(started).options.sessionId}`).toBe("sess-ui-new");
		expect(stopped.length, `after the handover the old instance must not be stopped again: ${stopped.length}`).toBe(1);

		// Double failure: the UI cleanup throws and stopAndWait rejects. There must be one diagnosis each, and the UI log must not predict the shutdown outcome.
		await H(h, "cmd:steward")("attach", ctxFor("sess-ui-new"));
		const old2 = lastStarted(started);
		stopStub = "reject";
		const beforeDouble = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-ui-new2"));
		const doubleBlocks = warningBlocks().slice(beforeDouble);
		const uiOnly = doubleBlocks.find((block) => block.includes("the old runtime's UI"));
		const stopOnly = doubleBlocks.find((block) => block.includes("the old runtime on session/cwd switch"));
		expect(uiOnly && stopOnly, `a double failure must produce one diagnostic of each kind: ${JSON.stringify(doubleBlocks)}`).toBeTruthy();
		expect(!dev<string>(uiOnly).includes("stop") && !dev<string>(uiOnly).includes("stop"), `the UI log must not pre-announce the stop outcome: ${uiOnly}`).toBeTruthy();
		expect(dev<string>(stopOnly).includes("Old session: sess-ui-new") && dev<string>(stopOnly).includes("new session: sess-ui-new2"), `the stop-failure diagnostic must carry both sessions: ${stopOnly}`).toBeTruthy();
		expect(stopped.length === 2 && last(stopped) === old2, `under a double failure the old instance must still stop exactly once: ${stopped.length}`).toBeTruthy();
		await H(h, "cmd:steward")("status", ctxFor("sess-ui-new2"));
		expect(lastStarted(started).options.sessionId, `after a double failure the handover must still bind the new session: ${lastStarted(started)?.options.sessionId}`).toBe("sess-ui-new2");
	} finally {
		stopStub = "off";
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// Stopping again is a no-op.
			}
		}
		StewardRuntime.prototype.start = originalStart;
		StewardRuntime.prototype.stopAndWait = originalStopAndWait;
		delete reloadHandoff.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- Boss direct delivery fails: none of the three paths may swallow the receipt
it("deliverBossDirect: when front-end delivery fails, all three paths must keep the receipt buffered and deliver it merged in order once reachable", async () => {
	const { StewardRuntime } = runtimeModule;
	const { mergeFollowUpTexts } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-direct-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const sent: Array<{ text: string; delivery?: string }> = [];
	const dead = { value: false };
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-direct",
		deliverToBoss: (text, delivery) => {
			sent.push({ text, delivery });
			return dead.value ? false : true;
		},
	}));
	try {
		const segments = (text: string) => text.split("\n\n---\n\n");

		// A) Boss idle with 2 buffered entries and a failing delivery: the whole segment (this one included) stays buffered, order unchanged.
		runtime.config.bossDelivery = "queue";
		runtime.followUpBatcher.enqueue("boss", { text: "A" });
		runtime.followUpBatcher.enqueue("boss", { text: "B" });
		const mergedABC = mergeFollowUpTexts([{ text: "A" }, { text: "B" }, { text: "C" }]);
		dead.value = true;
		runtime.delivery.deliverBossDirect("C", false);
		expect(sent.length === 1 && last(sent).text === mergedABC, `the failed attempt should merge "existing + this one" into one delivery: ${JSON.stringify(sent)}`).toBeTruthy();
		expect(runtime.followUpBatcher.count("boss"), `after failure the buffer should hold one merged payload, actual ${runtime.followUpBatcher.count("boss")}`).toBe(1);

		// B) Flush once the boss is reachable again: one synthesised payload goes out verbatim and never stacks a second `---`.
		dead.value = false;
		expect(runtime.flushFollowUps("boss"), "once reachable again it should deliver and return true").toBe(true);
		expect(sent.length, `after recovery it should redeliver once, actual ${sent.length} : ${JSON.stringify(sent)}`).toBe(2);
		expect(last(sent).text, `after refilling the body must match the failed one verbatim: ${JSON.stringify(last(sent).text)}`).toBe(mergedABC);
		expect(segments(last(sent).text).length, `refilling must not stack extra separators: ${JSON.stringify(last(sent).text)}`).toBe(3);
		expect(runtime.followUpBatcher.count("boss"), "the buffer should be empty after delivery").toBe(0);

		// C-1) Configured as steer it cannot deliver: degrade by keeping it buffered rather than losing it (better to go through queue next round).
		runtime.config.bossDelivery = "steer";
		dead.value = true;
		runtime.delivery.deliverBossDirect("urgent item one", false);
		expect(last(sent).delivery, `it should first try steer: ${JSON.stringify(last(sent))}`).toBe("steer");
		expect(runtime.followUpBatcher.count("boss"), `after a steer failure it must degrade and stay buffered, actual ${runtime.followUpBatcher.count("boss")}`).toBe(1);
		dead.value = false;
		expect(runtime.flushFollowUps("boss"), "a degraded item should deliver once reachable again").toBe(true);
		expect(last(sent).text === "urgent item one" && last(sent).delivery === "queue", `a degraded item should go through queue with its original text: ${JSON.stringify(last(sent))}`).toBeTruthy();
		expect(runtime.followUpBatcher.count("boss"), "the buffer should be empty after a degraded item delivers").toBe(0);

		// C-2) Boss running plus sends up to the threshold: the segment `enqueue` hands over moves into steerBatcher, and a turn_end flush that cannot deliver must refill it whole.
		runtime.config.bossDelivery = "auto";
		runtime.setBossState("running");
		dead.value = true;
		const five = ["filler one", "filler two", "filler three", "filler four", "filler five"];
		for (const text of five.slice(0, 4)) runtime.delivery.deliverBossDirect(text, false);
		expect(runtime.followUpBatcher.count("boss"), `below the threshold it should buffer as usual, actual ${runtime.followUpBatcher.count("boss")}`).toBe(4);
		const mergedFive = mergeFollowUpTexts(five.map((text) => ({ text })));
		runtime.delivery.deliverBossDirect(last(five), false);
		expect(runtime.followUpBatcher.count("boss") === 0 && runtime.steerBatcher.count("boss") === 5, `the 5th should move the whole batch into steerBatcher for turn_end merge injection: fu=${runtime.followUpBatcher.count("boss")}, steer=${runtime.steerBatcher.count("boss")}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "flushSteers should return false when the front-end is unreachable").toBe(false);
		expect(last(sent).text === mergedFive && last(sent).delivery === "steer", `turn_end should attempt one steer delivery: ${JSON.stringify(last(sent))}`).toBeTruthy();
		expect(runtime.followUpBatcher.count("boss") === 1 && runtime.steerBatcher.count("boss") === 0, `after a steer failure the whole batch must refill as one item into followUpBatcher: fu=${runtime.followUpBatcher.count("boss")}, steer=${runtime.steerBatcher.count("boss")}`).toBeTruthy();
		dead.value = false;
		runtime.setBossState("idle");
		expect(runtime.flushFollowUps("boss"), "once reachable again it should deliver").toBe(true);
		expect(last(sent).text, `after refilling the 5 items must stay in order, verbatim: ${JSON.stringify(last(sent).text)}`).toBe(mergedFive);
		expect(segments(last(sent).text).length, "it should still be 5 bodies after refilling").toBe(5);
		expect(runtime.followUpBatcher.count("boss"), "the buffer should be empty after delivery").toBe(0);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- Leave and recall: firing means leaving, a 30-minute window, whole-department dissolution ----
