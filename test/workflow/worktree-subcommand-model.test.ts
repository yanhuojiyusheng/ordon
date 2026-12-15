import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load3 from "../../src/tools/boss/create-task.ts";
import * as __load1 from "../../src/tools/boss/worktree.ts";
import * as __load2 from "../../src/workflow/facts.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	contentText,
	detailOf,
	freshProject,
	freshRepo,
	hireApproved,
	poolInternals,
	rackInternals,
	toolCtx,
	withResolvers,
} from "./_worktree-fixture.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("worktree: the /steward worktree subcommand is parsed (list/show/merge/drop)", async () => {
	const { parseStewardCommand } = __load0;
	expect(parseStewardCommand("worktree").sub, "worktree should be recognized as a subcommand").toBe("worktree");
	expect(parseStewardCommand("worktree merge t-1").rest.join(" "), "the arguments should be handed to the subcommand").toBe("merge t-1");
	// A whole sentence that does not fall inside a subcommand is still treated as a task.
	expect(parseStewardCommand("fix the worktree").sub, "a first word that is not a subcommand is treated as a task").toBe("");
});

it("worktree: boss worktree tools support list/show/merge/drop with the draft gate and sync the fact state", async () => {
	const { createWorktreeTool } = __load1;
	const { recordFact, readFacts } = __load2;
	const dir = freshRepo("wt-boss-tool");
	const paths = stewardPaths(dir);
	try {
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			runtime.setTask("acceptance worktree");

		const recMerge = wt.createWorktree({ root: dir, taskId: "t-wt-merge", allowDirty: true });
		const recDrop = wt.createWorktree({ root: dir, taskId: "t-wt-drop", allowDirty: true });
		writeFileSync(join(recMerge.path, "feature.txt"), "ready to merge\n", "utf8");
		writeFileSync(join(recDrop.path, "scratch.txt"), "discard me\n", "utf8");

		recordFact(paths, {
			taskId: "t-wt-merge",
			member: "w1",
				codename: "Abe",
				goal: "implement the feature",
				summary: "added feature.txt",
			report: "t-wt-merge.md",
			worktreeBranch: recMerge.branch,
			at: 1,
		});
		recordFact(paths, {
			taskId: "t-wt-drop",
			member: "w1",
				codename: "Abe",
				goal: "experimental change",
				summary: "added scratch.txt",
			report: "t-wt-drop.md",
			worktreeBranch: recDrop.branch,
			at: 2,
		});

		const tool = createWorktreeTool(() => runtime);
		const ctx = toolCtx(dir);

		// During the empty-team first-build period, list / show may be read for consultation while merge / drop are stopped by the gate
		const listDraft = await tool.execute("1", { action: "list" }, undefined, undefined, ctx);
			expect(!listDraft.isError && contentText(listDraft).includes("t-wt-merge") && contentText(listDraft).includes("t-wt-drop"), "list should enumerate worktrees awaiting acceptance").toBeTruthy();
		const showDraft = await tool.execute("2", { action: "show", taskId: "t-wt-merge" }, undefined, undefined, ctx);
			expect(!showDraft.isError && contentText(showDraft).includes("feature.txt"), "show should display the diff").toBeTruthy();
		const blockedMerge = await tool.execute("3", { action: "merge", taskId: "t-wt-merge" }, undefined, undefined, ctx);
			expect(blockedMerge.isError && detailOf(blockedMerge).blocked === true, "merge should be blocked during the empty-team bootstrap").toBeTruthy();
		const blockedDrop = await tool.execute("4", { action: "drop", taskId: "t-wt-drop" }, undefined, undefined, ctx);
			expect(blockedDrop.isError && detailOf(blockedDrop).blocked === true, "drop should be blocked during the empty-team bootstrap").toBeTruthy();

		// Once the first batch of members is on the roster boss may accept with merge and drop directly
			const hired = await hireApproved(runtime, [{ name: "w1", codename: "Abe", role: "worker", department: "" }]);
			expect(hired.ok, `registration should succeed: ${hired.message}`).toBeTruthy();

		const merged = await tool.execute("5", { action: "merge", taskId: "t-wt-merge" }, undefined, undefined, ctx);
			expect(!merged.isError && detailOf(merged).ok === true, `after confirmation merge should succeed: ${contentText(merged)}`).toBeTruthy();
			expect(readFileSync(join(dir, "feature.txt"), "utf8").trim(), "after merge the change should land in the main-directory baseline").toBe("ready to merge");
			expect(!existsSync(recMerge.path), "after merge the isolated directory should be cleaned up").toBeTruthy();

		const safeBlockedDrop = await tool.execute("6a", { action: "drop", taskId: "t-wt-drop" }, undefined, undefined, ctx);
			expect(safeBlockedDrop.isError && detailOf(safeBlockedDrop).ok === false && existsSync(recDrop.path), `a default drop must not delete uncommitted changes by accident: ${contentText(safeBlockedDrop)}`).toBeTruthy();

		const dropped = await tool.execute("6", { action: "drop", taskId: "t-wt-drop", force: true }, undefined, undefined, ctx);
			expect(!dropped.isError && detailOf(dropped).ok === true, `after confirming with force: true the drop should succeed: ${contentText(dropped)}`).toBeTruthy();
			expect(!existsSync(join(dir, "scratch.txt")) && !existsSync(recDrop.path), "after drop both the change and the isolated directory should be cleared").toBeTruthy();

		const factsAfter = readFacts(paths);
		const mergeFact = factsAfter.find((f) => f.taskId === "t-wt-merge");
			expect(mergeFact && !mergeFact.worktreeBranch, `after merge the fact should no longer carry a pending-merge branch marker: ${JSON.stringify(mergeFact)}`).toBeTruthy();
			expect(!factsAfter.some((f) => f.taskId === "t-wt-drop"), "after drop the discarded shared fact should be removed").toBeTruthy();

		const listAfter = await tool.execute("7", { action: "list" }, undefined, undefined, ctx);
			expect(contentText(listAfter).includes("No task has an isolated worktree"), "after everything is handled list should be empty").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("model layering: a real rack resolves different models and thinking levels by role and per-member override, and a missing model falls back to the default with a warning", async () => {
	const { dir, paths } = freshProject("rack-model-tier");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const seenModels: string[] = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		seenModels.push(body.model);
		const frame = (data: Record<string, unknown>, finish: string | null): string =>
			`data: ${JSON.stringify({ id: "tier-probe", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", content: `from:${body.model}` }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const warnings: string[] = [];
	let runtime;
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [
						{ id: "default-model", reasoning: true },
						{ id: "fast-worker", reasoning: true },
						{ id: "deep-reviewer", reasoning: true },
					],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "default-model" }));
		writeFileSync(paths.config, JSON.stringify({
			roleModels: { worker: "stub/fast-worker", reviewer: "stub/deep-reviewer" },
			roleThinking: { worker: "low", reviewer: "high" },
		}));
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Quick", role: "worker", department: "" },
			{ name: "r1", codename: "Rev", role: "reviewer", department: "" },
			{ name: "w2", codename: "Echo", role: "worker", department: "", model: "stub/nonexistent-model" },
		]);
		saveTeam(paths, team);

		process.env.PI_CODING_AGENT_DIR = agentDir;
		runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => {},
			onWarning: (msg) => warnings.push(msg),
		});
		runtime.start();

		const rackW1 = await runtime.pool.ensureMember("w1");
		const statusW1 = await rackW1.send({ type: "status", name: "w1" }, 10_000);
			expect(statusW1.model === "stub/fast-worker" && statusW1.thinkingLevel === "low", `a worker should hit the role model and low thinking: ${JSON.stringify(statusW1)}`).toBeTruthy();

		const rackR1 = await runtime.pool.ensureMember("r1");
		const statusR1 = await rackR1.send({ type: "status", name: "r1" }, 10_000);
			expect(statusR1.model === "stub/deep-reviewer" && statusR1.thinkingLevel === "high", `a reviewer should hit the role model and high thinking: ${JSON.stringify(statusR1)}`).toBeTruthy();

		const rackW2 = await runtime.pool.ensureMember("w2");
		const statusW2 = await rackW2.send({ type: "status", name: "w2" }, 10_000);
			expect(statusW2.model, `a nonexistent model should fall back to the Pi default model: ${JSON.stringify(statusW2)}`).toBe("stub/default-model");
			expect(warnings.some((w) => w.includes("nonexistent-model") && w.includes("fallback")), `a fallback should raise a warning: ${JSON.stringify(warnings)}`).toBeTruthy();

		const out1 = await runtime.pool.runTask("w1", "ping", 15_000);
		const out2 = await runtime.pool.runTask("r1", "ping", 15_000);
			expect(out1.text.includes("from:fast-worker") && out2.text.includes("from:deep-reviewer"), `real requests should hit their own models: ${JSON.stringify({ out1, out2, seenModels })}`).toBeTruthy();
	} finally {
		await runtime?.stopAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("model following: members without a configured model follow the boss's current model and sync smoothly when the boss switches models", async () => {
	const { dir, paths } = freshProject("rack-follow-boss");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const seenModels: string[] = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		seenModels.push(body.model);
		const frame = (data: Record<string, unknown>, finish: string | null): string =>
			`data: ${JSON.stringify({ id: "follow-probe", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", content: `from:${body.model}` }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	let runtime;
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [
						{ id: "settings-default", reasoning: true },
						{ id: "boss-model-a", reasoning: true },
						{ id: "boss-model-b", reasoning: true },
						{ id: "pinned-reviewer", reasoning: true },
					],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "settings-default" }));
		writeFileSync(paths.config, JSON.stringify({
			roleModels: { reviewer: "stub/pinned-reviewer" },
		}));
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Follow", role: "worker", department: "" },
			{ name: "r1", codename: "Pin", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		process.env.PI_CODING_AGENT_DIR = agentDir;
		runtime = new StewardRuntime({
			cwd: dir,
			defaultModel: { model: "stub/boss-model-a", thinkingLevel: "high" },
			deliverToBoss: () => {},
		});
		runtime.start();

		// 1. A worker without a model follows boss's current model (boss-model-a), not settings-default; a reviewer with a role config stays pinned-reviewer.
		const out1 = await runtime.pool.runTask("w1", "first", 15_000);
		const outR = await runtime.pool.runTask("r1", "review", 15_000);
			expect(out1.text.includes("from:boss-model-a"), `members without a configured model should follow the boss's current model: ${JSON.stringify(out1)}`).toBeTruthy();
			expect(outR.text.includes("from:pinned-reviewer"), `members with a configured role model should keep their own configuration: ${JSON.stringify(outR)}`).toBeTruthy();

		// 2. When boss switches to boss-model-b / low, a worker without a model rebinds automatically on its next dispatch.
		runtime.setDefaultModel({ model: "stub/boss-model-b", thinkingLevel: "low" });
		const out2 = await runtime.pool.runTask("w1", "second", 15_000);
		const rackW1 = await runtime.pool.ensureMember("w1");
		const statusW1 = await rackW1.send({ type: "status", name: "w1" }, 10_000);
			expect(out2.text.includes("from:boss-model-b") && statusW1.thinkingLevel === "low", `members should sync smoothly after the boss switches models: ${JSON.stringify({ out2, statusW1, seenModels })}`).toBeTruthy();
	} finally {
		await runtime?.stopAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: lazily exiting the isolated directory goes through a release-dir frame to release the session and locks instead of eagerly cold-starting a main-directory session", async () => {
	const { RackProcess, RackPool } = hostModule;
	const dir = freshRepo("wt-lazy-release");
	try {
		const rack = new RackProcess("rack-lazy", dir);
		const frames: Array<{ type: string; name?: string; cwd?: string }> = [];
		rack.send = (cmd) => {
			frames.push(cmd as { type: string; name?: string; cwd?: string });
			return Promise.resolve({ ok: true });
		};
		// Already spawned inside an isolated dir -> releaseDir only sends release-dir and never a cwd that rebuilds a main-dir session.
		await rack.setDir("w1", join(dir, "wt-1"));
		await rack.spawnMember("w1");
			expect(frames.length === 1 && frames[0]?.type === "spawn", `the first time a spawn should be sent: ${JSON.stringify(frames)}`).toBeTruthy();
		await rack.releaseDir("w1");
			expect(frames.length === 2 && frames[1]?.type === "release-dir" && frames[1]?.name === "w1", `a lazy release-dir should be sent: ${JSON.stringify(frames)}`).toBeTruthy();
			expect(rack.dirOf("w1") === dir && rack.spawnedNames.length === 0, "after release the directory and spawned marker should be cleared, waiting for the next lazy start on the target directory").toBeTruthy();
		// Entering another isolated dir and spawning again needs no cold start through the main dir.
		await rack.setDir("w1", join(dir, "wt-2"));
			expect(frames.length, "without a spawn, setDir only records the directory and sends no cwd frame").toBe(2);
		await rack.spawnMember("w1");
			expect(frames.length === 3 && frames[2]?.type === "spawn" && frames[2]?.cwd === join(dir, "wt-2"), `next time it spawns directly in the new isolated directory: ${JSON.stringify(frames)}`).toBeTruthy();
		// Calling releaseDir while in the main dir is a no-op and does not release the warm session by mistake.
		rackInternals(rack).dirs.delete("w1");
		await rack.releaseDir("w1");
			expect(frames.length === 3 && rack.spawnedNames.includes("w1"), "when already in the main directory releaseDir should not release a warm session").toBeTruthy();

		// RackPool.setMemberDir(member, undefined) delegates to rack.releaseDir.
		const pool = new RackPool({ cwd: dir, rackSize: 4, sessionsDir: stewardPaths(dir).members });
		const r = poolInternals(pool).rackFor("w1");
		let released = 0;
		r.releaseDir = async () => { released += 1; };
		await pool.setMemberDir("w1", join(dir, "wt-3"));
		await pool.setMemberDir("w1", undefined);
			expect(released === 1 && pool.memberDir("w1") === undefined, "pool.setMemberDir(undefined) should release lazily through releaseDir").toBeTruthy();
		rack.shutdown();
		pool.shutdown();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: talk with an explicit isolate=true skips the main-directory writer queue and allocates an isolated worktree directly", async () => {
	const dir = freshRepo("wt-explicit-isolate");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
			{ name: "w1", codename: "Abe", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const soloEntered = withResolvers();
	const releaseSolo = withResolvers();
	const isolatedEntered = withResolvers();
	const seen = new Map();
	try {
		runtime.pool.runTask = async (name, text) => {
			seen.set(name, runtime.pool.memberDir(name));
			if (name === "w1") {
				soloEntered.resolve();
				await releaseSolo.promise;
			} else if (name === "w2") {
				isolatedEntered.resolve();
			}
			return { status: "done", text: `done:${name}:${text.slice(-4)}` };
		};
		// First dispatch w1 alone to start in the main dir.
			await runtime.talk("w1", "single-member main-directory task");
		await soloEntered.promise;
			expect(seen.get("w1"), "the first single-writer task should run in the main directory").toBe(undefined);

		// Then dispatch w2 across turns with an explicit isolate: true -- without waiting for w1 to finish it starts and completes in its own worktree at once.
			const isoTask = await runtime.talk("w2", "interleaved parallel task", false, undefined, undefined, { isolate: true });
		await Promise.race([
			isolatedEntered.promise,
				new Promise((_, reject) => setTimeout(() => reject(new Error("isolate=true must not be blocked by the main-directory writer")), 2000)),
		]);
		const wtPath = runtime.worktreeOf(isoTask.taskId)?.path;
			expect(wtPath && seen.get("w2") === wtPath, `w2 should enter an independent worktree directly: ${JSON.stringify({ wtPath, seen: seen.get("w2") })}`).toBeTruthy();

		releaseSolo.resolve();
		await runtime.settlePending(3000);
			expect(existsSync(isoTask.reportPath), "an interleaved isolated task should deliver its report normally").toBeTruthy();
	} finally {
		releaseSolo.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dispatch warning: parallel write tasks declaring overlapping writeScope paths or parent/child directories return a non-blocking warning, while pure files pointers, same-member serial tasks, and read-only members do not", async () => {
	const { createCreateTaskTool } = __load3;
	const dir = freshRepo("wt-file-overlap");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
			{ name: "w1", codename: "Abe", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
			{ name: "r1", codename: "Rev", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const hold = withResolvers();
	try {
		runtime.pool.runTask = async () => {
			await hold.promise;
			return { status: "done", text: "ok" };
		};
		// w1 declares writeScope on src/workflow/runtime.ts (line-suffix normalized).
		const first = await runtime.createTask("w1", "modify the runtime", undefined, undefined, {
			files: ["./src/workflow/runtime.ts:750-820"],
			writeScope: ["./src/workflow/runtime.ts:750-820"],
		});
		expect(!first.warnings?.length, "the first write task should not raise an overlap warning").toBeTruthy();

		// Pure `files` reference pointers without `writeScope` never trigger write-overlap warnings (A1).
		const filesOnly = await runtime.createTask("w2", "inspect workflow references", undefined, undefined, {
			files: ["src/workflow/runtime.ts"],
		});
		expect(!filesOnly.warnings?.length, "pure files pointers without writeScope must never trigger write-overlap warnings").toBeTruthy();

		// The same member w1 queues another task on the same writeScope: serialized, so it must not be reported as a conflict.
		const sameMember = await runtime.createTask("w1", "append comments", undefined, undefined, {
			writeScope: ["src/workflow/runtime.ts#L10-L20"],
		});
		expect(!sameMember.warnings?.length, "serial tasks of the same member should not false-positive as overlapping").toBeTruthy();

		// A read-only reviewer reads the same file: no file changes, so no false report.
		const reader = await runtime.createTask("r1", "review the runtime", undefined, undefined, {
			files: ["src/workflow/runtime.ts:12"],
		});
		expect(!reader.warnings?.length, "read-only members should not trigger the write-overlap warning").toBeTruthy();

		// Another writing member w2 declares the parent dir src/workflow/ (overlapping w1's writeScope) -> a non-blocking warning comes back.
		const createTaskTool = createCreateTaskTool(() => runtime);
		const toolRes = await createTaskTool.execute("t-ov", {
			target: "w2",
			goal: "refactor the workflow directory",
			writeScope: ["src/workflow/"],
			isolate: true,
		}, undefined, undefined, toolCtx(dir));
		expect(!toolRes.isError && detailOf(toolRes).status === "accepted", `the overlap warning should be a non-blocking acceptance: ${JSON.stringify(toolRes)}`).toBeTruthy();
		expect(
			(detailOf(toolRes).warnings as string[] | undefined)?.length === 2
			&& contentText(toolRes).includes("Potential write overlap")
			&& contentText(toolRes).includes("src/workflow")
			&& contentText(toolRes).includes(first.taskId),
			`the tool return should include the overlapping paths and the in-flight member hint: ${contentText(toolRes)}`,
		).toBeTruthy();

		// Another writing member declares an unrelated writeScope docs/README.md -> no warning.
		const disjoint = await runtime.createTask("w2", "update the docs", undefined, undefined, { writeScope: ["docs/README.md"] });
		expect(!disjoint.warnings?.length, `unrelated paths should not warn: ${JSON.stringify(disjoint.warnings)}`).toBeTruthy();
	} finally {
		hold.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
