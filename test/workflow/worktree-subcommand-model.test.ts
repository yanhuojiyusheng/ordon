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

it("worktree：/steward worktree 子命令能被解析（list/show/merge/drop）", async () => {
	const { parseStewardCommand } = __load0;
	expect(parseStewardCommand("worktree").sub, "worktree 应识为子命令").toBe("worktree");
	expect(parseStewardCommand("worktree merge t-1").rest.join(" "), "应把参数交给子命令").toBe("merge t-1");
	// A whole sentence that does not fall inside a subcommand is still treated as a task.
	expect(parseStewardCommand("修一下 worktree").sub, "首词不是子命令就当任务").toBe("");
});

it("worktree：boss worktree 工具支持 list/show/merge/drop 与草案门禁且同步事实状态", async () => {
	const { createWorktreeTool } = __load1;
	const { recordFact, readFacts } = __load2;
	const dir = freshRepo("wt-boss-tool");
	const paths = stewardPaths(dir);
	try {
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.setTask("验收工作树");

		const recMerge = wt.createWorktree({ root: dir, taskId: "t-wt-merge", allowDirty: true });
		const recDrop = wt.createWorktree({ root: dir, taskId: "t-wt-drop", allowDirty: true });
		writeFileSync(join(recMerge.path, "feature.txt"), "ready to merge\n", "utf8");
		writeFileSync(join(recDrop.path, "scratch.txt"), "discard me\n", "utf8");

		recordFact(paths, {
			taskId: "t-wt-merge",
			member: "w1",
			codename: "阿一",
			goal: "实现特性",
			summary: "新增 feature.txt",
			report: "t-wt-merge.md",
			worktreeBranch: recMerge.branch,
			at: 1,
		});
		recordFact(paths, {
			taskId: "t-wt-drop",
			member: "w1",
			codename: "阿一",
			goal: "实验改动",
			summary: "新增 scratch.txt",
			report: "t-wt-drop.md",
			worktreeBranch: recDrop.branch,
			at: 2,
		});

		const tool = createWorktreeTool(() => runtime);
		const ctx = toolCtx(dir);

		// During the empty-team first-build period, list / show may be read for consultation while merge / drop are stopped by the gate
		const listDraft = await tool.execute("1", { action: "list" }, undefined, undefined, ctx);
		expect(!listDraft.isError && contentText(listDraft).includes("t-wt-merge") && contentText(listDraft).includes("t-wt-drop"), "list 应列出待验收 worktree").toBeTruthy();
		const showDraft = await tool.execute("2", { action: "show", taskId: "t-wt-merge" }, undefined, undefined, ctx);
		expect(!showDraft.isError && contentText(showDraft).includes("feature.txt"), "show 应展示差异").toBeTruthy();
		const blockedMerge = await tool.execute("3", { action: "merge", taskId: "t-wt-merge" }, undefined, undefined, ctx);
		expect(blockedMerge.isError && detailOf(blockedMerge).blocked === true, "空团队首建期应拦截 merge").toBeTruthy();
		const blockedDrop = await tool.execute("4", { action: "drop", taskId: "t-wt-drop" }, undefined, undefined, ctx);
		expect(blockedDrop.isError && detailOf(blockedDrop).blocked === true, "空团队首建期应拦截 drop").toBeTruthy();

		// Once the first batch of members is on the roster boss may accept with merge and drop directly
		const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
		expect(hired.ok, `入册应成功：${hired.message}`).toBeTruthy();

		const merged = await tool.execute("5", { action: "merge", taskId: "t-wt-merge" }, undefined, undefined, ctx);
		expect(!merged.isError && detailOf(merged).ok === true, `确认后 merge 应成功：${contentText(merged)}`).toBeTruthy();
		expect(readFileSync(join(dir, "feature.txt"), "utf8").trim(), "merge 后改动应合入主目录基线").toBe("ready to merge");
		expect(!existsSync(recMerge.path), "merge 后应清理隔离目录").toBeTruthy();

		const safeBlockedDrop = await tool.execute("6a", { action: "drop", taskId: "t-wt-drop" }, undefined, undefined, ctx);
		expect(safeBlockedDrop.isError && detailOf(safeBlockedDrop).ok === false && existsSync(recDrop.path), `默认 drop 不得误删未提交改动：${contentText(safeBlockedDrop)}`).toBeTruthy();

		const dropped = await tool.execute("6", { action: "drop", taskId: "t-wt-drop", force: true }, undefined, undefined, ctx);
		expect(!dropped.isError && detailOf(dropped).ok === true, `确认并传 force: true 后 drop 应成功：${contentText(dropped)}`).toBeTruthy();
		expect(!existsSync(join(dir, "scratch.txt")) && !existsSync(recDrop.path), "drop 后改动与隔离目录均应清除").toBeTruthy();

		const factsAfter = readFacts(paths);
		const mergeFact = factsAfter.find((f) => f.taskId === "t-wt-merge");
		expect(mergeFact && !mergeFact.worktreeBranch, `merge 后应移除该事实的待合并分支标注：${JSON.stringify(mergeFact)}`).toBeTruthy();
		expect(!factsAfter.some((f) => f.taskId === "t-wt-drop"), "drop 后应移出废弃的共享事实").toBeTruthy();

		const listAfter = await tool.execute("7", { action: "list" }, undefined, undefined, ctx);
		expect(contentText(listAfter).includes("No task has an isolated worktree"), "全部处理后 list 应为空").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("模型分层：真 rack 按角色和单人覆盖命中不同模型与思考强度，缺失模型回退默认并告警", async () => {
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
			{ name: "w1", codename: "阿快", role: "worker", department: "" },
			{ name: "r1", codename: "阿审", role: "reviewer", department: "" },
			{ name: "w2", codename: "阿回", role: "worker", department: "", model: "stub/nonexistent-model" },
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
		expect(statusW1.model === "stub/fast-worker" && statusW1.thinkingLevel === "low", `worker 应命中角色模型与 low 思考：${JSON.stringify(statusW1)}`).toBeTruthy();

		const rackR1 = await runtime.pool.ensureMember("r1");
		const statusR1 = await rackR1.send({ type: "status", name: "r1" }, 10_000);
		expect(statusR1.model === "stub/deep-reviewer" && statusR1.thinkingLevel === "high", `reviewer 应命中角色模型与 high 思考：${JSON.stringify(statusR1)}`).toBeTruthy();

		const rackW2 = await runtime.pool.ensureMember("w2");
		const statusW2 = await rackW2.send({ type: "status", name: "w2" }, 10_000);
		expect(statusW2.model, `不存在的模型应回退到 Pi 默认模型：${JSON.stringify(statusW2)}`).toBe("stub/default-model");
		expect(warnings.some((w) => w.includes("nonexistent-model") && w.includes("fallback")), `回退时应发 warning：${JSON.stringify(warnings)}`).toBeTruthy();

		const out1 = await runtime.pool.runTask("w1", "ping", 15_000);
		const out2 = await runtime.pool.runTask("r1", "ping", 15_000);
		expect(out1.text.includes("from:fast-worker") && out2.text.includes("from:deep-reviewer"), `真实请求应命中各自模型：${JSON.stringify({ out1, out2, seenModels })}`).toBeTruthy();
	} finally {
		await runtime?.stopAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("模型跟随：未配置模型的成员默认跟随 boss 当前模型并在 boss 切换模型后平滑同步", async () => {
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
			{ name: "w1", codename: "阿跟", role: "worker", department: "" },
			{ name: "r1", codename: "阿定", role: "reviewer", department: "" },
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
		expect(out1.text.includes("from:boss-model-a"), `未配模型的成员应跟随 boss 当前模型：${JSON.stringify(out1)}`).toBeTruthy();
		expect(outR.text.includes("from:pinned-reviewer"), `已配角色模型的成员应保持自身配置：${JSON.stringify(outR)}`).toBeTruthy();

		// 2. When boss switches to boss-model-b / low, a worker without a model rebinds automatically on its next dispatch.
		runtime.setDefaultModel({ model: "stub/boss-model-b", thinkingLevel: "low" });
		const out2 = await runtime.pool.runTask("w1", "second", 15_000);
		const rackW1 = await runtime.pool.ensureMember("w1");
		const statusW1 = await rackW1.send({ type: "status", name: "w1" }, 10_000);
		expect(out2.text.includes("from:boss-model-b") && statusW1.thinkingLevel === "low", `boss 切模型后成员应平滑同步：${JSON.stringify({ out2, statusW1, seenModels })}`).toBeTruthy();
	} finally {
		await runtime?.stopAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：惰性退出隔离目录走 release-dir 帧释放会话与锁，不急切冷启主目录会话", async () => {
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
		expect(frames.length === 1 && frames[0]?.type === "spawn", `首次应发 spawn：${JSON.stringify(frames)}`).toBeTruthy();
		await rack.releaseDir("w1");
		expect(frames.length === 2 && frames[1]?.type === "release-dir" && frames[1]?.name === "w1", `应发 release-dir 惰性释放：${JSON.stringify(frames)}`).toBeTruthy();
		expect(rack.dirOf("w1") === dir && rack.spawnedNames.length === 0, "释放后应清掉目录与 spawned 标记，等待下次按目标目录惰性启动").toBeTruthy();
		// Entering another isolated dir and spawning again needs no cold start through the main dir.
		await rack.setDir("w1", join(dir, "wt-2"));
		expect(frames.length, "未 spawn 时 setDir 仅记目录不发 cwd 帧").toBe(2);
		await rack.spawnMember("w1");
		expect(frames.length === 3 && frames[2]?.type === "spawn" && frames[2]?.cwd === join(dir, "wt-2"), `下次直接在新隔离目录 spawn：${JSON.stringify(frames)}`).toBeTruthy();
		// Calling releaseDir while in the main dir is a no-op and does not release the warm session by mistake.
		rackInternals(rack).dirs.delete("w1");
		await rack.releaseDir("w1");
		expect(frames.length === 3 && rack.spawnedNames.includes("w1"), "已在主目录时 releaseDir 不应释放暖会话").toBeTruthy();

		// RackPool.setMemberDir(member, undefined) delegates to rack.releaseDir.
		const pool = new RackPool({ cwd: dir, rackSize: 4, sessionsDir: stewardPaths(dir).sessions });
		const r = poolInternals(pool).rackFor("w1");
		let released = 0;
		r.releaseDir = async () => { released += 1; };
		await pool.setMemberDir("w1", join(dir, "wt-3"));
		await pool.setMemberDir("w1", undefined);
		expect(released === 1 && pool.memberDir("w1") === undefined, "pool.setMemberDir(undefined) 应通过 releaseDir 惰性释放").toBeTruthy();
		rack.shutdown();
		pool.shutdown();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：talk 显式传 isolate=true 时跳过主目录写者排队并直接分配隔离 worktree", async () => {
	const dir = freshRepo("wt-explicit-isolate");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "" },
		{ name: "w2", codename: "阿二", role: "worker", department: "" },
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
		await runtime.talk("w1", "主目录单人任务");
		await soloEntered.promise;
		expect(seen.get("w1"), "首个单人写任务应在主目录执行").toBe(undefined);

		// Then dispatch w2 across turns with an explicit isolate: true -- without waiting for w1 to finish it starts and completes in its own worktree at once.
		const isoTask = await runtime.talk("w2", "交错并行任务", false, undefined, undefined, { isolate: true });
		await Promise.race([
			isolatedEntered.promise,
			new Promise((_, reject) => setTimeout(() => reject(new Error("isolate=true 不应被主目录写者阻塞")), 2000)),
		]);
		const wtPath = runtime.worktreeOf(isoTask.taskId)?.path;
		expect(wtPath && seen.get("w2") === wtPath, `w2 应直接进入独立 worktree：${JSON.stringify({ wtPath, seen: seen.get("w2") })}`).toBeTruthy();

		releaseSolo.resolve();
		await runtime.settlePending(3000);
		expect(existsSync(isoTask.reportPath), "交错隔离任务应正常交付报告").toBeTruthy();
	} finally {
		releaseSolo.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("派活预警：并行写任务声明重叠文件或父子目录时返回非阻断警告，同成员或只读成员不误报", async () => {
	const { createCreateTaskTool } = __load3;
	const dir = freshRepo("wt-file-overlap");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "" },
		{ name: "w2", codename: "阿二", role: "worker", department: "" },
		{ name: "r1", codename: "阿审", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const hold = withResolvers();
	try {
		runtime.pool.runTask = async () => {
			await hold.promise;
			return { status: "done", text: "ok" };
		};
		// w1 is editing src/workflow/runtime.ts (with a file:line reference).
		const first = await runtime.createTask("w1", "修改运行时", undefined, undefined, { files: ["./src/workflow/runtime.ts:750-820"] });
		expect(!first.warnings?.length, "首个写任务不应有重叠警告").toBeTruthy();

		// The same member w1 queues another task on the same file: serialised, so it must not be reported as a conflict.
		const sameMember = await runtime.createTask("w1", "追加注释", undefined, undefined, { files: ["src/workflow/runtime.ts#L10-L20"] });
		expect(!sameMember.warnings?.length, "同一成员串行任务不应误报重叠").toBeTruthy();

		// A read-only reviewer reads the same file: no file changes, so no false report.
		const reader = await runtime.createTask("r1", "审查运行时", undefined, undefined, { files: ["src/workflow/runtime.ts:12"] });
		expect(!reader.warnings?.length, "只读成员不应触发写重叠预警").toBeTruthy();

		// Another writing member w2 declares the parent dir src/workflow/ (overlapping the line-stripped src/workflow/runtime.ts) -> a non-blocking warning comes back.
		const createTaskTool = createCreateTaskTool(() => runtime);
		const toolRes = await createTaskTool.execute("t-ov", {
			target: "w2",
			goal: "重构工作流目录",
			files: ["src/workflow/"],
			isolate: true,
		}, undefined, undefined, toolCtx(dir));
		expect(!toolRes.isError && detailOf(toolRes).status === "accepted", `重叠预警应为非阻断受理：${JSON.stringify(toolRes)}`).toBeTruthy();
		expect((detailOf(toolRes).warnings as string[] | undefined)?.length === 2
			&& contentText(toolRes).includes("file boundaries overlap")
			&& contentText(toolRes).includes("src/workflow")
			&& contentText(toolRes).includes(first.taskId), `工具返回应包含重叠路径与在途成员提示：${contentText(toolRes)}`).toBeTruthy();

		// Another writing member declares an unrelated path docs/README.md -> no warning.
		const disjoint = await runtime.createTask("w2", "更新文档", undefined, undefined, { files: ["docs/README.md"] });
		expect(!disjoint.warnings?.length, `无关路径不应预警：${JSON.stringify(disjoint.warnings)}`).toBeTruthy();
	} finally {
		hold.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
