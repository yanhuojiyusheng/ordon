import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load7 from "../../src/extension/steward.ts";
import * as __load6 from "../../src/project/config.ts";
import * as __load8 from "../../src/project/paths.ts";
import * as __load4 from "../../src/tools/boss/create-task.ts";
import * as __load0 from "../../src/tools/member/index.ts";
import * as __load1 from "../../src/tools/member/report.ts";
import * as __load2 from "../../src/workflow/brief.ts";
import * as __load3 from "../../src/workflow/facts.ts";
import * as __load9 from "../../src/workflow/handover.ts";
import * as __load10 from "../../src/workflow/metrics.ts";
import * as __load5 from "../../src/workflow/report.ts";
import { BossDeliveryRecord, MemberMessage, SentEntry, TOOL_CTX, eventOfKind, firstTool, hireStaff, internals, mustIndex, mustOwn, lastRequest, stripComments, toolText, toolViews } from "./_receipt-fixture.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bossBufferFile, memberDir, reportFile, stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";


it("M5: receipts append without triggering the model; answer slicing only honors user turns", async () => {
	const rackSource = stripComments(readFileSync(new URL("../../src/rack/rack.ts", import.meta.url), "utf8"));
	const sayCase = rackSource.slice(rackSource.indexOf('case "say":'), rackSource.indexOf('case "wait-settled":'));
	expect(sayCase.length, "cannot find the say command implementation").toBeGreaterThan(0);
	expect(!sayCase.includes("sendUserMessage"), "say still uses sendUserMessage (starts a new turn, M5 regresses)").toBeTruthy();
	expect(
		sayCase.includes("sendCustomMessage") && /triggerTurn:\s*false/.test(sayCase),
		"say should use Pi's sendCustomMessage with triggerTurn:false so a streaming turn defers it to turn_end",
	).toBeTruthy();
	expect(
		!sayCase.includes("appendCustomMessageEntry"),
		"say must not bypass Pi's streaming deferral with a direct sessionManager append (splits tool_call from tool_result)",
	).toBeTruthy();
	// The reply slice must only recognise real user messages.
	expect(/isUserTurn|role === "user"/.test(rackSource), "drainAnswers does not slice by user turns").toBeTruthy();
	expect(!sayCase.includes("source: \"extension\""), "should not guess from a source field (rack has no such concept)").toBeTruthy();
	const { withNotes } = runtimeModule;
	expect(typeof withNotes, "missing withNotes (M11: notes must ride along with the work)").toBe("function");
});

it("M11: a rejected delegation only replies \"submitted\"; management requests carry ids", async () => {
	const { createMemberTools } = __load0;
	const requests: RackEvent[] = [];
	const inputs = {
		create_task: { target: "w1", goal: "update the docs" },
		finish_task: { taskId: "t-1" },
		talk: { target: "w1", text: "add a note" },
		hire: { members: [{ name: "w2" }] },
		fire: { names: ["w1"] },
		note: { target: "w1", text: "add the link" },
	};
	const tools = toolViews(createMemberTools(Object.keys(inputs), 3, "manager", "docs", (event) => {
		requests.push(event);
		return true;
	}, () => {}));
	expect(tools.length, "six management tools should be registered").toBe(6);
	for (const tool of tools) {
		const result = await tool.execute("call", inputs[tool.name as keyof typeof inputs], undefined, undefined, TOOL_CTX);
		const event = lastRequest(requests, tool.name);
		expect(event.generation === 3 && event.requestId.startsWith(`${tool.name}-`), `${tool.name} should submit a request id and the member generation`).toBeTruthy();
		expect(result.details?.status === "submitted" && result.details.requestId === event.requestId, `${tool.name} should return the submitted status and the same request id`).toBeTruthy();
		if (tool.name === "hire") {
			expect(mustOwn(mustOwn(tool.parameters.properties, "members", "hire.members").items.properties, "role", "hire.members.role").enum?.join(), "a manager's hire only exposes staff roles").toBe("worker,reviewer,explorer");
		}
		if (tool.name === "create_task") {
			const text = toolText(result, tool.name);
			expect(text.includes("Submitted to the front-end") && !text.includes("已派给"), "create_task may only confirm the request was submitted").toBeTruthy();
		}
	}
	const { createReportTool } = __load1;
	const reportTool = createReportTool(3, "reviewer", "docs", () => false);
	expect(reportTool.parameters.properties.to.enum?.join(), "report only exposes the direct superior and the boss recipient").toBe("up,boss");
	const report = await reportTool.execute("call", { text: "found an issue", to: "boss" }, undefined, undefined, TOOL_CTX);
	expect(report.isError && report.details.status === "error", "report should fail when the connection is gone").toBeTruthy();
});

it("M11: a rejected delegation's conclusion never uses the legacy delegated wording", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m11-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireStaff(team, paths, [
		{ name: "m1", codename: "Ada", role: "manager", department: "docs" },
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);
	const toManager: MemberMessage[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		requestHireApproval: async () => true,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	// A supervisor tries to dispatch to a member of a department it does not control (out of bounds) -> the verdict must be a refusal, never "dispatched to".
	runtime.pool.insert = async (name, text) => {
		toManager.push({ name, text });
		return "";
	};
	await internals(runtime).handleDelegate({ name: "m1", generation: 1 }, { kind: "delegate", requestId: "talk-42", generation: 1, target: "w1", task: "update the README" });
	const reply = toManager.map((r) => r.text).join("\n");
	expect(!reply.includes("已派给"), `a rejected delegation used the legacy delegated wording: ${reply}`).toBeTruthy();
	expect(reply.includes("Refused"), `the conclusion should state the refusal reason: ${reply}`).toBeTruthy();
	expect(toManager.length === 1 && toManager[0]?.name === "m1", "should proactively deliver the conclusion once to the initiator's session").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("M11: notes really ride along with the next task (not just persisted)", async () => {
	const { withNotes } = runtimeModule;
	const withNote = withNotes("this area bit us before: update the README but leave the first two lines alone", "fix the typos");
	expect(withNote.startsWith("<steward-notes>"), "notes must be wrapped in a tag section").toBeTruthy();
	expect(withNote.includes("leave the first two lines alone") && withNote.endsWith("fix the typos"), `notes and task were composed wrong: ${withNote}`).toBeTruthy();
	expect(withNotes(undefined, "fix the typos"), "no empty tag when there are no notes").toBe("fix the typos");
	expect(withNotes("   ", "fix the typos"), "blank notes should not add a tag either").toBe("fix the typos");
});

it("structured delegation: formatTaskBrief composes a compact key-value contract (no steward-map); boss/manager params align and pass through", async () => {
	const { formatTaskBrief } = __load2;
	const { buildSharedFact } = __load3;
	const { createCreateTaskTool } = __load4;
	const { createMemberTools } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-brief-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/api.ts"), "export function fetchUser() {}\n", "utf8");

		expect(formatTaskBrief("only fix the typos", undefined, dir), "keeps the original text when there is no contract").toBe("only fix the typos");
		const briefText = formatTaskBrief("add validation", {
			files: ["src/api.ts:1-12"],
			context: "verified the entry point is fetchUser",
			boundaries: ["only change src/api.ts", "do not touch the tests"],
			verify: "pnpm typecheck",
		}, dir);
		expect(briefText.startsWith("add validation\n- files: src/api.ts:1-12\n"), `should compose the compact key-value header: ${briefText}`).toBeTruthy();
		expect(briefText.includes("- context: verified the entry point is fetchUser"), "should compose context").toBeTruthy();
		expect(briefText.includes("- boundaries: only change src/api.ts | do not touch the tests") && briefText.includes("- verify: pnpm typecheck"), `should compose array boundaries and acceptance: ${briefText}`).toBeTruthy();
		expect(!briefText.includes("<steward-map>") && !briefText.includes("[派活契约]"), `should no longer attach steward-map or the old heading: ${briefText}`).toBeTruthy();

		const fact = buildSharedFact({
			taskId: "t-fact-goal",
			member: "w1",
			codename: "Alex",
			taskText: briefText,
			reply: "Conclusion: validation added",
			reportFileName: "t-fact-goal.md",
		});
		expect(fact.goal, `shared facts should extract only the bare goal, actual: ${fact.goal}`).toBe("add validation");

		const bossCreate = createCreateTaskTool(() => {
			throw new Error("unused");
		});
		const events: RackEvent[] = [];
		const createTaskTool = firstTool(toolViews(createMemberTools(["create_task"], 2, "manager", "core", (event) => { events.push(event); return true; }, () => {})), "create_task");
		const sharedKeys = "target,title,goal,parentTaskId,reviewOf,followUpOf,findingRef,closeSource,dependsOn,acceptance,files,writeScope,context,boundaries,verify,isolate,readOnly,independent,contextMode";
		const memberExpectedKeys = `${sharedKeys},tasks`;
		const bossExpectedKeys = `${sharedKeys},overrideManager,tasks`;
		expect(Object.keys(bossCreate.parameters.properties).join(","), `boss create_task fields should match the template: ${Object.keys(bossCreate.parameters.properties)}`).toBe(bossExpectedKeys);
		expect(Object.keys(createTaskTool.parameters.properties).join(","), `manager create_task fields should match the template: ${Object.keys(createTaskTool.parameters.properties)}`).toBe(memberExpectedKeys);
		expect(bossCreate.parameters.properties.boundaries.type === "array" && mustOwn(createTaskTool.parameters.properties, "boundaries", "boundaries").type === "array", "boundaries should be a string array").toBeTruthy();

		await createTaskTool.execute("c1", {
			target: "w1",
			title: "fix API validation",
			goal: "fix the API",
			files: ["src/api.ts:1"],
			writeScope: ["src/api.ts"],
			context: "confirmed the parameter is a string",
			boundaries: ["do not change return values", "no commit"],
			verify: "pnpm unit",
		}, undefined, undefined, TOOL_CTX);
		const created = eventOfKind(events[0], "delegate", "manager create_task");
		expect(created.title === "fix API validation" &&
				created.goal === "fix the API" &&
				created.files?.[0] === "src/api.ts:1" &&
				created.writeScope?.[0] === "src/api.ts" &&
				created.boundaries?.length === 2 &&
				created.verify === "pnpm unit", "manager create_task should pass through structured fields (including title and writeScope)").toBeTruthy();
		await createTaskTool.execute("c2", {
			target: "w1",
			goal: "explicit parent task pass-through",
			parentTaskId: "t-parent-1",
		}, undefined, undefined, TOOL_CTX);
		expect(eventOfKind(events[1], "delegate", "the second create_task").parentTaskId, "manager create_task should pass through parentTaskId").toBe("t-parent-1");

		const team = loadTeam(stewardPaths(dir));
		hireStaff(team, stewardPaths(dir), [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(stewardPaths(dir), team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent: string[] = [];
		let activeW1State = "";
		runtime.pool.runTask = async (name, text) => {
			sent.push(text);
			if (name === "w1") activeW1State = runtime.memberContextOf("w1")?.state ?? "";
			return { status: "done", text: "ok" };
		};
		runtime.pool.insert = async () => "";
		await internals(runtime).handleDelegate({ name: "m1", generation: 1 }, eventOfKind(events[0], "delegate", "the manager delegates"));
		await runtime.settlePending(1000);
		expect(sent[0]?.includes("New task "), `a manager delegation should send a compact trigger message: ${sent[0]}`).toBeTruthy();
		expect(activeW1State.includes("- files: src/api.ts:1") && activeW1State.includes("- boundaries: do not change return values | no commit") && !activeW1State.includes("<steward-map>"), `a manager delegation should deliver the compact contract to the worker state block: ${activeW1State}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("receipt summary: long replies yield structured highlights pointing at the report, short replies are kept verbatim", async () => {
	const { summarizeReceipt } = __load5;
	expect(summarizeReceipt("done, one-line diff", undefined, "t-1", "t-1.md"), "a short reply should stay verbatim").toBe("done, one-line diff");
	expect(summarizeReceipt("", "timeout", "t-1", "t-1.md").includes("[task t-1 failed] timeout"), "failures should carry the taskId and the error").toBeTruthy();
	const longReply = [
		"Conclusion: fixed the concurrency lock issue",
		"Changed files: src/workflow/runtime.ts",
		"Verification: pnpm typecheck passed",
		...Array.from({ length: 40 }, (_, i) => `detail log line ${i + 1}: ${"x".repeat(20)}`),
	].join("\n");
	const summary = summarizeReceipt(longReply, undefined, "t-2", "t-2.md", 200);
	expect(summary.includes("Conclusion: fixed the concurrency lock issue") && summary.includes("t-2.md"), `a long reply should extract highlights and point at the report: ${summary}`).toBeTruthy();
	expect(summary.length, `the receipt summary should not be too long: ${summary.length}`).toBeLessThan(300);
});

it("tiered delivery: auto mode sends normal completions via queue while failures and explicit reports steer", async () => {
	const { loadConfig } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "steward-auto-delivery-"));
	try {
		const paths = stewardPaths(dir);
		expect(loadConfig(paths).bossDelivery, "the default delivery mode should be auto").toBe("auto");
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
				return true;
			},
		});
		let nextOutcome: TaskOutcome = { status: "done", text: "completed normally" };
		runtime.pool.runTask = async () => nextOutcome;

		await runtime.executeTask("t-ok", "w1", "do the task", reportFile(paths, "t-ok", "w1"));
		expect(delivered.at(-1)?.delivery, `a normal completion should go through queue: ${JSON.stringify(delivered.at(-1))}`).toBe("queue");

		nextOutcome = { status: "failed", text: "", error: "boom" };
		await runtime.executeTask("t-err", "w1", "do the task", reportFile(paths, "t-err", "w1"));
		expect(delivered.at(-1)?.delivery, `a failed receipt should steer: ${JSON.stringify(delivered.at(-1))}`).toBe("steer");

		runtime.start();
		const handler = mustIndex(runtime.pool.eventHandlers, 0, "the rack event handler");
		handler("w1", { kind: "report", generation: 1, text: "missing the API key, cannot continue", escalate: false });
		expect(delivered.at(-1)?.delivery, `a blocking report should steer: ${JSON.stringify(delivered.at(-1))}`).toBe("steer");

		const { runStewardCommand } = __load7;
		const notices: string[] = [];
		const cmdDeps = {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text: string) => notices.push(text), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};
		await runStewardCommand("delivery queue", cmdDeps);
		expect(runtime.config.bossDelivery, "delivery queue should take effect").toBe("queue");
		await runStewardCommand("delivery auto", cmdDeps);
		expect(runtime.config.bossDelivery === "auto" && notices.at(-1)?.includes("auto"), "delivery auto should take effect").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("boss-buffer persistence: persisted receipts really land in boss-buffer.json and a fresh runtime replays them from disk exactly once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-buffer-disk-"));
	try {
		const paths = stewardPaths(dir);
		const bufferFile = bossBufferFile(paths);

		// Persist: the buffered receipt must become a real JSON file on disk, not stay only in replayedBoss memory.
		const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => false });
		rt1.restoreBossBuffer([{ text: "disk-persisted receipt", kind: "receipt", from: "w1", taskId: "t-disk" }]);
		expect(rt1.persistBossBuffer(), "the buffered receipt should be persisted").toBe(1);
		rt1.stop();
		expect(existsSync(bufferFile), `boss-buffer.json should exist on disk: ${bufferFile}`).toBeTruthy();
		const onDisk = JSON.parse(readFileSync(bufferFile, "utf8")) as { version?: number; updatedAt?: number; items?: Array<{ text?: string; persistedId?: string }> };
		expect(onDisk.version === 1 && typeof onDisk.updatedAt === "number" && Array.isArray(onDisk.items) && onDisk.items.length === 1, `the file should carry the versioned buffer envelope: ${readFileSync(bufferFile, "utf8")}`).toBeTruthy();
		expect(onDisk.items?.[0]?.text, "the persisted entry should keep its text").toBe("disk-persisted receipt");
		expect(typeof onDisk.items?.[0]?.persistedId === "string" && (onDisk.items?.[0]?.persistedId?.length ?? 0) > 0, "each persisted entry needs a stable persistedId for acknowledgement").toBeTruthy();

		// A failed replay keeps the file intact (crash safety) and puts the entry back into the in-memory queue without duplicating it.
		const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => false });
		expect(rt2.flushReplayedBoss(), "delivery returning false must report failure").toBe(false);
		expect(existsSync(bufferFile), "a failed delivery must never delete the persisted buffer").toBeTruthy();
		expect(rt2.takeBossBuffer().some((i) => i.text === "disk-persisted receipt"), "a failed replay must return the entry to the in-memory queue").toBeTruthy();
		rt2.stop();

		// A brand-new runtime hydrates from the disk file (no handoff in memory), delivers exactly once and acknowledges by removing the file.
		const delivered: string[] = [];
		const rt3 = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				delivered.push(text);
				return true;
			},
		});
		expect(rt3.flushReplayedBoss(), `a fresh runtime should replay the receipt loaded from disk: ${JSON.stringify(delivered)}`).toBe(true);
		expect(delivered.length === 1 && delivered[0]?.includes("disk-persisted receipt"), `the disk receipt should be delivered exactly once: ${JSON.stringify(delivered)}`).toBeTruthy();
		expect(!existsSync(bufferFile), "after the acknowledged delivery the persisted buffer file should be removed").toBeTruthy();
		rt3.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shared facts: member completion auto-deposits facts, later delegations inject them and a new task clears them", async () => {
	const { formatFacts, readFacts } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-facts-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker" },
			{ name: "w2", codename: "Blair", role: "worker" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent: SentEntry[] = [];
		runtime.pool.runTask = async (member, prompt) => {
			sent.push({ member, prompt });
			if (member === "w1") {
				return {
					status: "done",
					text: "Conclusion: moved the auth logic into verifyToken\nChanged files: src/auth.ts\nVerification: pnpm typecheck passed",
				};
			}
			return { status: "done", text: "got it and used verifyToken" };
		};

		await runtime.executeTask("t-fact-1", "w1", "extract the auth module\n[Task brief]\n- entry path: src/auth.ts", reportFile(paths, "t-fact-1", "w1"));
		const stored = readFacts(paths);
		expect(stored.length === 1 && stored[0]?.taskId === "t-fact-1" && stored[0]?.codename === "Alex", `should write shared facts: ${JSON.stringify(stored)}`).toBeTruthy();
		expect(stored[0]?.summary.includes("verifyToken") && stored[0]?.goal === "extract the auth module", `fact goal and summary should stay compact: ${JSON.stringify(stored[0])}`).toBeTruthy();

		await runtime.executeTask("t-fact-2", "w2", "wire up the auth middleware", reportFile(paths, "t-fact-2", "w2"));
		const w2State = runtime.memberContextOf("w2")?.state ?? "";
		expect(w2State.includes("[FACTS]") && w2State.includes("[Alex · t-fact-1]") && w2State.includes("verifyToken"), `a later member state block should carry shared facts automatically: ${w2State}`).toBeTruthy();

		// Entry-count and closing-tag protection
		const many = Array.from({ length: 8 }, (_, idx) => ({
			taskId: `t-${idx}`,
			member: "w1",
			codename: "Alex",
			goal: `goal ${idx}`,
			summary: idx === 7 ? "contains a </steward-facts> closing tag" : `result ${idx}`,
			report: `t-${idx}.md`,
			at: idx,
		}));
		const formatted = formatFacts(many, "t-6");
		expect(!formatted.includes("t-0") && !formatted.includes("t-6") && formatted.includes("t-7"), `should keep only recent entries and exclude itself: ${formatted}`).toBeTruthy();
		expect(!formatted.includes("</steward-facts>"), `should neutralize closing tags to prevent early closing: ${formatted}`).toBeTruthy();

		// Starting a brand-new task clears the previous task's shared facts
		runtime.setTask("start the second task");
		expect(readFacts(paths).length, "starting a new task via setTask should clear the old task's shared facts").toBe(0);
		await runtime.executeTask("t-fact-3", "w2", "new task step", reportFile(paths, "t-fact-3", "w2"));
		const freshPrompt = sent.at(-1)?.prompt ?? "";
		expect(!freshPrompt.includes("t-fact-1"), `a new-task delegation should not leak old task facts: ${freshPrompt}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dedup injection: consecutive jobs reuse lightweight placeholders for unchanged board/notes/facts and re-inject on change, failure or generation switch", async () => {
	const { BOARD_UNCHANGED_MARKER, NOTES_UNCHANGED_MARKER, FACTS_UNCHANGED_MARKER, composeMemberContext } = __load5;
	const { notesFile } = __load8;
	const dir = mkdtempSync(join(tmpdir(), "steward-dedup-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);
		mkdirSync(memberDir(paths, "w1"), { recursive: true });
		writeFileSync(paths.board, "board v1: keep compatibility", "utf8");
		writeFileSync(notesFile(paths, "w1"), "notes v1: do not touch export names", "utf8");

		const pushedContexts: Array<{ member: string; state: string; reanchor: boolean }> = [];
		const sent: string[] = [];
		let failNext = false;
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const origSetContext = runtime.pool.setContext.bind(runtime.pool);
		runtime.pool.setContext = async (member, ctx) => {
			pushedContexts.push({ member, state: ctx?.state ?? "", reanchor: Boolean(ctx?.reanchor) });
			return origSetContext(member, ctx);
		};
		runtime.pool.runTask = async (_member, prompt) => {
			sent.push(prompt);
			if (failNext) {
				failNext = false;
				return { status: "failed", text: "", error: "boom" };
			}
			return { status: "done", text: "Conclusion: completed one round of changes" };
		};

		// 1st dispatch: message slimming is triggered, board/notes are carried by the dynamic state block [STEWARD ACTIVE].
		await runtime.executeTask("t-d1", "w1", "step 1", reportFile(paths, "t-d1", "w1"));
		expect((sent[0] ?? "").includes("New task t-d1") && !(sent[0] ?? "").includes("board v1"), `the delegation trigger message should stay compact: ${sent[0]}`).toBeTruthy();
		const state1 = runtime.memberContextOf("w1")?.state ?? "";
		expect(state1.includes("board v1: keep compatibility") && state1.includes("notes v1: do not touch export names"), `the state block should inject the full board and notes: ${state1}`).toBeTruthy();

		// 2nd dispatch: the new fact written by t-d1 enters the state block [FACTS] automatically.
		await runtime.executeTask("t-d2", "w1", "step 2", reportFile(paths, "t-d2", "w1"));
		const state2 = runtime.memberContextOf("w1")?.state ?? "";
		expect(state2.includes("[FACTS]") && state2.includes("t-d1"), `new facts should enter the state block [FACTS]: ${state2}`).toBeTruthy();

		// 3rd dispatch: after a board change the dynamic state block reads the latest board, so it need not be repeated inside the task body.
		writeFileSync(paths.board, "board v2: new constraints", "utf8");
		failNext = true;
		await runtime.executeTask("t-d3", "w1", "step 3", reportFile(paths, "t-d3", "w1"));
		expect(pushedContexts.some((c) => c.state.includes("board v2: new constraints")), "after a board change the state block should sync the latest board").toBeTruthy();

		// 4th dispatch: still carries the latest board.
		await runtime.executeTask("t-d4", "w1", "step 4", reportFile(paths, "t-d4", "w1"));
		expect(runtime.memberContextOf("w1")?.state ?? "".includes("board v2: new constraints"), "later state blocks keep reading the latest board").toBeTruthy();

		// Direct pure-function test: composeMemberContext's dedupe placeholder and generation re-injection logic still work.
		const first = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "task A", generation: 1 });
		const second = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "task B", generation: 1, previous: first.next });
		expect(second.text.includes(BOARD_UNCHANGED_MARKER) && second.text.includes(NOTES_UNCHANGED_MARKER), `unchanged board/notes should use lightweight placeholders: ${second.text}`).toBeTruthy();
		expect(second.text.includes(FACTS_UNCHANGED_MARKER) && !second.text.includes("F1"), `unchanged facts should use a lightweight placeholder: ${second.text}`).toBeTruthy();
		const nextGen = composeMemberContext({ board: "B1", notes: "N1", facts: "F1", task: "task C", generation: 2, previous: second.next });
		expect(nextGen.text.includes("B1") && nextGen.text.includes("N1") && nextGen.text.includes("F1"), `after a generation switch all context should be re-injected: ${nextGen.text}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shared facts: collect real changed files from git in both the worktree and the main dir and inject them via <steward-facts>", async () => {
	const { readFacts } = __load3;
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-facts-git-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker" },
			{ name: "w2", codename: "Blair", role: "worker" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const sent: SentEntry[] = [];
		runtime.pool.runTask = async (member, prompt) => {
			sent.push({ member, prompt });
			const cwd = runtime.pool.memberDir(member) ?? dir;
			if (member === "w1") {
				mkdirSync(join(cwd, "src"), { recursive: true });
				writeFileSync(join(cwd, "src/feature.ts"), "export const x = 1;\n", "utf8");
				return { status: "done", text: "finished the core feature" };
			}
			return { status: "done", text: "got it" };
		};

		// Single-writer task in the main dir: the git-measured changed file src/feature.ts is collected automatically.
		await runtime.executeTask("t-git-main", "w1", "add a feature file", reportFile(paths, "t-git-main", "w1"));
		const mainFact = readFacts(paths).find((f) => f.taskId === "t-git-main");
		expect(mainFact?.touchedFiles?.includes("src/feature.ts"), `a main-dir task should record the real changed files: ${JSON.stringify(mainFact)}`).toBeTruthy();

		// When the next task goes to w2, the member state block [FACTS] should carry the changed-file list directly.
		await runtime.executeTask("t-git-next", "w2", "write tests", reportFile(paths, "t-git-next", "w2"));
		const w2State = runtime.memberContextOf("w2")?.state ?? "";
		expect(w2State.includes("Changed files: src/feature.ts"), `shared facts should inject the changed-files list into later member state blocks: ${w2State}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("receipt summary: summarizeReceipt handles Markdown bold and English highlight headings", async () => {
	const { summarizeReceipt } = __load5;
	const boldZh = [
		"- **Conclusion**: finished the cache refactor",
		"**Changed files**: src/workflow/retention.ts",
		"**Verification**: pnpm unit passed",
		...Array.from({ length: 30 }, (_, i) => `redundant debug output ${i}: ${"y".repeat(25)}`),
	].join("\n");
	const zhSummary = summarizeReceipt(boldZh, undefined, "t-zh", "t-zh.md", 240);
	expect(zhSummary.includes("finished the cache refactor") && zhSummary.includes("src/workflow/retention.ts") && zhSummary.includes("pnpm unit"), `should extract the bold highlight lines: ${zhSummary}`).toBeTruthy();

	const enReply = [
		"**Summary**: Migrated session compaction to rack IPC",
		"- **Changed files**: src/rack/rack.ts, src/rack/host.ts",
		"Tests: 189 unit checks passed",
		...Array.from({ length: 30 }, (_, i) => `verbose trace line ${i}: ${"z".repeat(25)}`),
	].join("\n");
	const enSummary = summarizeReceipt(enReply, undefined, "t-en", "t-en.md", 260);
	expect(enSummary.includes("Migrated session compaction") && enSummary.includes("src/rack/rack.ts") && enSummary.includes("189 unit checks"), `should extract English and bold highlight lines: ${enSummary}`).toBeTruthy();
});

it("no silent history loss: a corrupt facts.json is backed up before writing, a corrupt handover.json refuses overwrite, non-ENOENT metrics.jsonl errors throw", async () => {
	const { readdirSync } = await import("node:fs");
	const { readFacts, recordFact } = __load3;
	const { loadHandover, push: pushHandover, handoverFile } = __load9;
	const { readTaskMetrics } = __load10;
	const dir = mkdtempSync(join(tmpdir(), "steward-corrupt-guard-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });

		// 1. facts.json is corrupt: readFacts throws; recordFact backs it up to .corrupt-* and then writes, never silently destroying it.
		writeFileSync(paths.facts, "{broken json", "utf8");
		let factsThrew = false;
		try { readFacts(paths); } catch { factsThrew = true; }
		expect(factsThrew, "readFacts should throw on a corrupt facts.json").toBeTruthy();
		recordFact(paths, {
			taskId: "t-new",
			member: "w1",
			codename: "Alex",
			goal: "new task",
			summary: "finished",
			report: "t-new.md",
			at: Date.now(),
		});
		const backups = readdirSync(paths.root).filter((name) => name.startsWith("facts.json.corrupt-"));
		expect(backups.length, `the corrupt facts.json should be quarantined as a backup, actual dir: ${readdirSync(paths.root).join(", ")}`).toBe(1);
		expect(readFileSync(join(paths.root, mustIndex(backups, 0, "corrupt backup")), "utf8"), "the backup should keep the original corrupt content").toBe("{broken json");
		expect(readFacts(paths).length === 1 && readFacts(paths)[0]?.taskId === "t-new", "new facts should be written normally after the backup").toBeTruthy();

		// 2. handover.json is corrupt: loadHandover and push both throw, never overwriting the original file with an empty ledger.
		const hFile = handoverFile(paths);
		writeFileSync(hFile, "{corrupt handover", "utf8");
		let handoverLoadThrew = false;
		try { loadHandover(paths); } catch { handoverLoadThrew = true; }
		expect(handoverLoadThrew, "loadHandover should throw on a corrupt handover.json").toBeTruthy();
		let handoverPushThrew = false;
		try { pushHandover(paths, "docs", { kind: "report", from: "w1", to: "m1", text: "msg" }); } catch { handoverPushThrew = true; }
		expect(handoverPushThrew, "push should throw and refuse to overwrite a corrupt handover.json").toBeTruthy();
		expect(readFileSync(hFile, "utf8"), "the original handover.json must not be silently overwritten").toBe("{corrupt handover");

		// 3. A non-ENOENT read error on metrics.jsonl (e.g. the path is occupied by a directory) must throw instead of silently returning empty.
		mkdirSync(paths.metrics, { recursive: true });
		let metricsThrew = false;
		try { readTaskMetrics(paths); } catch { metricsThrew = true; }
		expect(metricsThrew, "a non-ENOENT metrics.jsonl read error should throw").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
