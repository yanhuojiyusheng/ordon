import { expect, it } from "vitest";
import * as __load1 from "../../src/project/config.ts";
import * as __load4 from "../../src/rack/rack-protocol.ts";
import * as __load5 from "../../src/team/approval.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load8 from "../../src/team/types.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as __load7 from "../../src/tui/dialog.ts";
import * as __load6 from "../../src/workflow/clone-seed.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { vi } from "vitest";
import { freshProject } from "../helpers/fixture.ts";

type SessionEntry = {
	type?: string;
	customType?: string;
	content?: string;
	details?: { compacted?: boolean };
	message?: { role?: string };
	parentId?: string | null;
};
const asEntries = (file: string): SessionEntry[] => __load6.parseSessionJsonlEntries(file) as SessionEntry[];
type JsonlUsageEntry = {
	type?: string;
	message?: {
		role?: string;
		usage?: { input?: number; output?: number; cacheRead?: number; cost?: { total?: number } };
	};
};
const asUsageEntries = (entries: unknown[]): JsonlUsageEntry[] => entries as JsonlUsageEntry[];
const firstMessage = (ctx: { messages: unknown[] }) =>
	ctx.messages[0] as { role?: string; customType?: string; content?: unknown; usage?: unknown };
const messageContent = (message: unknown): string => {
	const content = (message as { content?: unknown } | undefined)?.content;
	return typeof content === "string" ? content : JSON.stringify(content ?? "");
};

// ---- Host degradation when the global config is corrupt (task t-20261202141107-bdd4d0015922) ----
// The global config is a user-level file: corrupting it must not stop the whole extension from starting; a corrupt project config must still throw as before.
const fsHook = vi.hoisted(() => ({
	read: null as ((path: string) => string | undefined) | null,
}));
// The old script patched this process's node:fs via `syncBuiltinESMExports()`; under Vitest this becomes a file-level mock:
// When no hook matches, always delegate to the real implementation (corrupt-config setup, fixtures and production read paths all still hit the real disk).
vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const hooked = ((...args: Parameters<typeof real.readFileSync>) => {
		const verdict = fsHook.read?.(String(args[0]));
		return verdict === undefined ? real.readFileSync(...args) : verdict;
	}) as typeof real.readFileSync;
	return { ...real, readFileSync: hooked, default: { ...real, readFileSync: hooked } };
});
const withPatchedReads = async <T>(hook: (path: string) => string | undefined, body: () => Promise<T> | T): Promise<T> => {
	fsHook.read = hook;
	try {
		return await body();
	} finally {
		fsHook.read = null;
	}
};

it("配置降级：全局配置坏了仍能启动、只报一次，按项目配置取值", async () => {
	const { loadConfigForHost } = __load1;
	const { saveApproval } = __load5;
	const { dir, paths, team } = freshProject("global-fallback");

	const badGlobal = join(dir, "global-bad-json.json");
	writeFileSync(badGlobal, '{ "rackSize": 4, }');
	const badIo = join(dir, "global-bad-io");
	mkdirSync(badIo);
	const badShape = join(dir, "global-bad-shape.json");
	writeFileSync(badShape, "[]");
	writeFileSync(paths.config, JSON.stringify({ rackSize: 3, bossDelivery: "steer" }));

	// 1. kind classification: syntax error -> json, unreadable -> io, not an object -> shape, and every path points back to the corrupt file.
	const statBefore = statSync(badGlobal);
	const bytesBefore = readFileSync(badGlobal, "utf8");
	let globalReads = 0;
	const fallback = await withPatchedReads(
		(path) => {
			if (resolve(path) === resolve(badGlobal)) globalReads += 1;
			return undefined;
		},
		() => loadConfigForHost(paths, badGlobal),
	);
	expect(fallback.config.rackSize, `降级后应取项目值：${fallback.config.rackSize}`).toBe(3);
	expect(fallback.globalError!.kind, `kind 应为 json：${JSON.stringify(fallback.globalError!)}`).toBe("json");
	expect(resolve(fallback.globalError!.path), `notice.path 应是坏路径：${fallback.globalError!.path}`).toBe(resolve(badGlobal));
	expect(/invalid JSON in config/.test(fallback.globalError!.message), `notice.message 应保留原文（路径已单独给出，去重）：${fallback.globalError!.message}`).toBeTruthy();
	expect(!fallback.globalError!.message.includes(badGlobal), `message 不该再拼一遍路径：${fallback.globalError!.message}`).toBeTruthy();
// On degradation the second read must use `""` (explicitly no global), never re-read the broken file.
	expect(globalReads, `同一启动只许读一次全局配置：globalReads=${globalReads}`).toBe(1);
	expect(statSync(badGlobal).size === statBefore.size &&
			statSync(badGlobal).mtimeMs === statBefore.mtimeMs &&
			readFileSync(badGlobal, "utf8") === bytesBefore, "降级不得改写坏掉的全局配置文件").toBeTruthy();
	for (const [globalPath, kind] of [
		[badIo, "io"],
		[badShape, "shape"],
	]) {
		const result = loadConfigForHost(paths, globalPath);
		expect(result.globalError?.kind, `${globalPath} 的 kind 应为 ${kind}：${JSON.stringify(result.globalError)}`).toBe(kind);
		expect(result.config.rackSize, `降级后仍应取项目值：${result.config.rackSize}`).toBe(3);
	}

// 2. With a stale first-batch approval but members already on the roster, startup must re-judge that approval.
	hireMembers(team, paths, [{ name: "existing", role: "worker", department: "" }]);
	saveTeam(paths, team);
	saveApproval(paths, {
		version: 1,
		id: "stale-first-batch",
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason: "first batch",
		first: true,
		members: [{ name: "proposed", role: "worker", department: "" }],
	});
	globalReads = 0;
	const runtime = await withPatchedReads(
		(path) => {
			if (resolve(path) === resolve(badGlobal)) globalReads += 1;
			return undefined;
		},
		async () => {
			const previous = process.env.PI_STEWARD_GLOBAL_CONFIG;
			process.env.PI_STEWARD_GLOBAL_CONFIG = badGlobal;
			try {
				return new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			} finally {
				if (previous === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
				else process.env.PI_STEWARD_GLOBAL_CONFIG = previous;
			}
		},
	);
	expect(runtime.config.rackSize, `runtime 应能起来并取项目值：${runtime.config.rackSize}`).toBe(3);
	expect(runtime.configNotice?.kind === "json" && resolve(runtime.configNotice.path) === resolve(badGlobal), `runtime 应留下 notice：${JSON.stringify(runtime.configNotice)}`).toBeTruthy();
	expect(runtime.approval?.status === "pending" && runtime.approval.first === false, "启动应按当前名册重判待批申请为扩编").toBeTruthy();
	runtime.stop();
	expect(globalReads, `runtime 构造也只许读一次全局配置（默认参数不许重读）：globalReads=${globalReads}`).toBe(1);

// 3. Broken global + no project: after degradation it falls back to defaults, and the extension can still be constructed.
	const bare = freshProject("global-fallback-bare");
// freshProject only creates the directory; the project config is deleted here to simulate "the user never wrote one".
	rmSync(bare.paths.config, { force: true });
	globalReads = 0;
	const bareRuntime = await withPatchedReads(
		(path) => {
			if (resolve(path) === resolve(badGlobal)) globalReads += 1;
			return undefined;
		},
		async () => {
			const previous = process.env.PI_STEWARD_GLOBAL_CONFIG;
			process.env.PI_STEWARD_GLOBAL_CONFIG = badGlobal;
			try {
				return new StewardRuntime({ cwd: bare.dir, deliverToBoss: () => {} });
			} finally {
				if (previous === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
				else process.env.PI_STEWARD_GLOBAL_CONFIG = previous;
			}
		},
	);
	expect(bareRuntime.config.rackSize, `无项目配置时应回落到默认：${bareRuntime.config.rackSize}`).toBe(DEFAULT_CONFIG.rackSize);
	expect(bareRuntime.configNotice, "无项目配置时仍要给出全局配置的 notice").not.toBe(undefined);
	bareRuntime.stop();
});

it("配置降级：项目级错误必须原样抛出、不得降级吞掉", async () => {
	const { loadConfigForHost, ConfigError } = __load1;
	const { dir, paths } = freshProject("global-fallback-project");

	const goodGlobal = join(dir, "global-good.json");
	writeFileSync(goodGlobal, JSON.stringify({ rackSize: 5 }));
	const thrownOf = (fn: () => unknown): { path?: string; name?: string; message?: string } | undefined => {
		try {
			fn();
			return undefined;
		} catch (error) {
			return error as { path?: string; name?: string; message?: string };
		}
	};

// 1. Good global + broken project: it throws, and path points at the project config (not masked by the global error, and no degradation).
	writeFileSync(paths.config, "{ bad project json }");
	const projectThrown = thrownOf(() => loadConfigForHost(paths, goodGlobal));
	expect(projectThrown instanceof ConfigError && resolve(projectThrown.path) === resolve(paths.config), `项目坏必须原样抛且 path 指向项目：${projectThrown?.path}`).toBeTruthy();

// 2. Both broken: after degradation re-reading the project still crashes, so the error reported must be the project's.
	const badGlobal = join(dir, "global-bad-json.json");
	writeFileSync(badGlobal, '{ "rackSize": 4, }');
	const bothThrown = thrownOf(() => loadConfigForHost(paths, badGlobal));
	expect(bothThrown instanceof ConfigError && resolve(bothThrown.path) === resolve(paths.config), `两者都坏时必须报项目的错：${bothThrown?.path}`).toBeTruthy();

// 3. The project file fails transiently (one-shot EACCES): still a project-level problem, must be rethrown as-is, not degraded into a global one.
	writeFileSync(paths.config, JSON.stringify({ rackSize: 5 }));
	let projectReads = 0;
	const transient = await withPatchedReads(
		(path) => {
			if (resolve(path) !== resolve(paths.config)) return undefined;
			projectReads += 1;
			if (projectReads > 1) return undefined;
			const error = new Error(`EACCES: permission denied, open '${path}'`);
			Object.assign(error, { code: "EACCES" });
			throw error;
		},
		() => thrownOf(() => loadConfigForHost(paths, goodGlobal)),
	);
	expect(transient instanceof ConfigError && resolve(transient.path) === resolve(paths.config), `项目瞬时读失败必须原样抛、不得降级吞掉：${transient?.name}:${transient?.message}`).toBeTruthy();
	expect(projectReads, `不得因降级而重读项目文件：projectReads=${projectReads}`).toBe(1);
});

// hire's "new manager fills the vacant department in place": applyHire rewrites existing members' up, so publishHireResult must refresh them too.
const hireBindingProbe = (rt: StewardRuntime, sink: Array<Record<string, unknown>>) => {
	const originalBindRole = rt.pool.bindRole.bind(rt.pool);
	rt.pool.bindRole = (
		name: string,
		role: string,
		prompt?: string,
		identity?: Parameters<typeof originalBindRole>[3],
	) => {
		sink.push({ name, up: identity?.up, parentDepartment: identity?.parentDepartment });
		originalBindRole(name, role, prompt, identity);
	};
	rt.pool.rebindRole = async () => true;
	rt.pool.say = async () => {};
	rt.pool.setContext = async () => {};
};

const vacantHireFixture = async (tag: string) => {
	const { dir, paths, team } = freshProject(tag);
	hireMembers(team, paths, [
		{ name: "w1", codename: "留守一", role: "worker", department: "d" },
		{ name: "w2", codename: "空缺处成员", role: "worker", department: "c" },
	]);
	team.departments = [
		{ name: "d", manager: "", members: ["w1"] },
		{ name: "c", parent: "d", manager: "", members: ["w2"] },
	];
	saveTeam(paths, team);
	return { dir, paths };
};

it("hire：免审入册的新部长补任空缺部门后，留守成员与空缺子部门成员绑定跟随", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir } = await vacantHireFixture("hire-bind-auto");
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const bound: Array<Record<string, unknown>> = [];
	hireBindingProbe(rt, bound);
	const latest = (name: string) => bound.filter((entry) => entry.name === name).at(-1);
	try {
		const result = await rt.hire([{ name: "m1", codename: "新部长", role: "manager", department: "d" }]);
		expect(result.ok && result.status === "admitted", `免审应直接入册：${result.message}`).toBeTruthy();
		expect(latest("w1")?.up, `新部长补任后 w1 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w1"))}`).toBe("m1");
		expect(latest("w2")?.up, `新部长补任后空缺子部门 w2 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w2"))}`).toBe("m1");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("hire：审批入册的新部长补任空缺部门后，同样刷新留守成员与空缺子部门成员", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = await vacantHireFixture("hire-bind-approval");
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
// Only 10+ members fall under the growth threshold; 8 extra direct workers push the gate into the approval tier, and growthApprovalThreshold=0 forces approval.
	const disk = loadTeam(paths);
	hireMembers(disk, paths, Array.from({ length: 8 }, (_, i) => ({ name: `f${i}`, codename: `填充${i}`, role: "worker", department: "" })));
	saveTeam(paths, disk);
	writeFileSync(join(dir, ".pi/steward/config.json"), JSON.stringify({ growthApprovalThreshold: 0 }));
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const bound: Array<Record<string, unknown>> = [];
	hireBindingProbe(rt, bound);
	const latest = (name: string) => bound.filter((entry) => entry.name === name).at(-1);
	try {
		const result = await rt.hire([{ name: "m1", codename: "新部长", role: "manager", department: "d" }]);
		expect(!result.ok && result.status === "pending", `审批档应进入待批：${result.message}`).toBeTruthy();
		const approved = await rt.approveHire(result.requestId);
		expect(approved.ok && approved.status === "admitted", `批准后应入册：${approved.message}`).toBeTruthy();
		expect(latest("w1")?.up, `审批入册后 w1 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w1"))}`).toBe("m1");
		expect(latest("w2")?.up, `审批入册后空缺子部门 w2 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w2"))}`).toBe("m1");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("clone-seed：严格剔除用户消息、思考、注入块与特殊/bili 工具，保留去重只读结果、失效脏读与近期结论，超 50k 生成待压缩标记", async () => {
	const {
		buildCompactedCloneSeed,
		CLONE_PENDING_COMPACT_TYPE,
		CLONE_SEED_TYPE,
		extractCloneKnowledge,
		finalizeCloneSeedSessionFile,
		readPendingCloneCompaction,
		writeCloneSeedSessionFile,
	} = __load6;
	const { join } = await import("node:path");
	const { dir } = freshProject("clone-seed-extract");

	const rawEntries = [
		{ type: "session", version: 3, id: "sess-boss", timestamp: "2026-12-07T00:00:00Z", cwd: dir },
// Dead branch (legacy readout from before the /tree switch; should not be inherited)
		{
			type: "message",
			id: "dead-1",
			parentId: null,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c-dead", name: "read", arguments: { path: "src/dead-branch.ts" } }],
			},
		},
		{
			type: "message",
			id: "dead-2",
			parentId: "dead-1",
			message: { role: "toolResult", toolCallId: "c-dead", content: [{ type: "text", text: "DEAD_BRANCH_CONTENT" }], isError: false },
		},
// Active branch starts: user messages, the various injected blocks, special tools, bili tools, thinking, repeated reads and dirty reads
		{
			type: "message",
			id: "e1",
			parentId: null,
			message: { role: "user", content: "SECRET_USER_PROMPT 请帮我重构成模块 B" },
		},
		{
			type: "custom_message",
			id: "e2",
			parentId: "e1",
			customType: "steward-context",
			content: "[STEWARD ACTIVE]\n[TEAM]\nSECRET_INJECTED_TEAM\n[/STEWARD ACTIVE]",
			display: false,
		},
		{
			type: "custom_message",
			id: "e3",
			parentId: "e2",
			customType: "steward-staffing",
			content: "SECRET_STAFFING_GUIDE",
			display: false,
		},
		{
			type: "custom",
			id: "e4",
			parentId: "e3",
			customType: "steward-plan",
			data: { task: "SECRET_BOSS_PLAN" },
		},
		{
			type: "message",
			id: "e5",
			parentId: "e4",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_THINKING_MONOLOGUE" },
					{ type: "toolCall", id: "c-hire", name: "hire", arguments: { members: [{ name: "x" }] } },
					{ type: "toolCall", id: "c-bili", name: "compress", arguments: { range: "1-10" } },
					{ type: "toolCall", id: "c-bash", name: "bash", arguments: { command: "echo SECRET_BASH" } },
					{ type: "toolCall", id: "c-read-old", name: "read", arguments: { path: "src/core.ts", offset: 1, limit: 20 } },
					{ type: "toolCall", id: "c-read-dirty", name: "read", arguments: { path: "src/mutated.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "e6",
			parentId: "e5",
			message: { role: "toolResult", toolCallId: "c-hire", content: [{ type: "text", text: "SECRET_HIRE_RESULT" }], isError: false },
		},
		{
			type: "message",
			id: "e7",
			parentId: "e6",
			message: { role: "toolResult", toolCallId: "c-bili", content: [{ type: "text", text: "📦 [ACP] block #99 SECRET_BILI" }], isError: false },
		},
		{
			type: "message",
			id: "e8",
			parentId: "e7",
			message: { role: "toolResult", toolCallId: "c-bash", content: [{ type: "text", text: "SECRET_BASH_OUTPUT" }], isError: false },
		},
		{
			type: "message",
			id: "e9",
			parentId: "e8",
			message: { role: "toolResult", toolCallId: "c-read-old", content: [{ type: "text", text: "OLD_PARTIAL_CORE" }], isError: false },
		},
		{
			type: "message",
			id: "e10",
			parentId: "e9",
			message: { role: "toolResult", toolCallId: "c-read-dirty", content: [{ type: "text", text: "STALE_MUTATED_CONTENT" }], isError: false },
		},
// Later: modify src/mutated.ts (should invalidate the old read), re-read src/core.ts wholesale (should override the earlier segmented read), a successful grep, a recent conclusion carrying injection residue
		{
			type: "message",
			id: "e11",
			parentId: "e10",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c-edit", name: "edit", arguments: { path: "src/mutated.ts", oldText: "a", newText: "b" } },
					{ type: "toolCall", id: "c-read-full", name: "read", arguments: { path: "src/core.ts" } },
					{ type: "toolCall", id: "c-grep", name: "grep", arguments: { pattern: "SteerBatcher", path: "src" } },
				],
			},
		},
		{
			type: "message",
			id: "e12",
			parentId: "e11",
			message: { role: "toolResult", toolCallId: "c-edit", content: [{ type: "text", text: "edited ok" }], isError: false },
		},
		{
			type: "message",
			id: "e13",
			parentId: "e12",
			message: { role: "toolResult", toolCallId: "c-read-full", content: [{ type: "text", text: "FULL_LATEST_CORE_CODE" }], isError: false },
		},
		{
			type: "message",
			id: "e14",
			parentId: "e13",
			message: { role: "toolResult", toolCallId: "c-grep", content: [{ type: "text", text: "src/workflow/followup-batch.ts:98" }], isError: false },
		},
		{
			type: "message",
			id: "e15",
			parentId: "e14",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "MORE_SECRET_THINKING" },
					{
						type: "text",
						text: "[STEWARD ACTIVE]\nSHOULD_BE_SCRUBBED\n[/STEWARD ACTIVE]\n<system-reminder>DROP_ME</system-reminder>\n📦 [ACP] folded #3\n核心结论：SteerBatcher 与 pendingSteers 负责在 turn_end 边界合并注入。",
					},
				],
			},
		},
	];

	const meta = {
		sourceName: "boss",
		sourceCodename: "boss",
		sourceRole: "boss",
		targetName: "rev1",
		targetCodename: "阿审",
		targetRole: "reviewer",
	};
	const knowledge = extractCloneKnowledge(rawEntries, meta);
	expect(!knowledge.empty && !knowledge.needsCompaction, `正常体量应直接内联继承：${JSON.stringify(knowledge)}`).toBeTruthy();
	expect(knowledge.readCount, `去重并作废脏读后应剩 2 条只读结果（full core + grep），实际 ${knowledge.readCount}`).toBe(2);
	expect(knowledge.conclusionCount, `应保留 1 条近期结论，实际 ${knowledge.conclusionCount}`).toBe(1);
	expect(knowledge.mutatedPaths.includes("src/mutated.ts"), `应标记已修改路径：${JSON.stringify(knowledge.mutatedPaths)}`).toBeTruthy();

	for (const forbidden of [
		"DEAD_BRANCH_CONTENT",
		"SECRET_USER_PROMPT",
		"SECRET_INJECTED_TEAM",
		"SECRET_STAFFING_GUIDE",
		"SECRET_BOSS_PLAN",
		"SECRET_THINKING_MONOLOGUE",
		"MORE_SECRET_THINKING",
		"SECRET_HIRE_RESULT",
		"SECRET_BILI",
		"SECRET_BASH_OUTPUT",
		"OLD_PARTIAL_CORE",
		"STALE_MUTATED_CONTENT",
		"SHOULD_BE_SCRUBBED",
		"DROP_ME",
		"folded #3",
	]) {
		expect(!knowledge.seedText.includes(forbidden), `种子正文中绝不能泄漏「${forbidden}」：${knowledge.seedText}`).toBeTruthy();
	}
	expect(knowledge.seedText.includes("FULL_LATEST_CORE_CODE") &&
		knowledge.seedText.includes("src/workflow/followup-batch.ts:98") &&
		knowledge.seedText.includes("核心结论：SteerBatcher 与 pendingSteers 负责在 turn_end 边界合并注入") &&
		knowledge.seedText.includes("[Independent review requirement]"), `种子正文缺少预期保留内容或 reviewer 独立审查声明：${knowledge.seedText}`).toBeTruthy();

// Verify that crossing inlineTokenLimit sets the pending-compaction mark and rewrites the final draft.
	const bigEntries = [
		{
			type: "message",
			id: "b1",
			parentId: null,
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/older.ts" } },
					{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/newer.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "b2",
			parentId: "b1",
			message: { role: "toolResult", toolCallId: "r1", content: [{ type: "text", text: "O".repeat(20_000) }], isError: false },
		},
		{
			type: "message",
			id: "b3",
			parentId: "b2",
			message: { role: "toolResult", toolCallId: "r2", content: [{ type: "text", text: "N".repeat(20_000) }], isError: false },
		},
	];
	const big = extractCloneKnowledge(bigEntries, { ...meta, targetRole: "worker", cloneFocus: "聚焦 newer.ts" }, {
		inlineTokenLimit: 4_000,
		summaryInputTokenCap: 7_000,
	});
	expect(big.needsCompaction === true && Boolean(big.compactionInputText), "超上限时应标记 needsCompaction 并提供压缩输入").toBeTruthy();
	expect(big.overflowPaths.includes("read src/older.ts"), `50k 兜底种子应优先保留 newer 并折叠 older：${JSON.stringify(big.overflowPaths)}`).toBeTruthy();
	expect(big.compactionOverflowPaths.includes("read src/older.ts"), `超 120k 入参封顶时也应折叠更早路径：${JSON.stringify(big.compactionOverflowPaths)}`).toBeTruthy();

	const targetFile = join(dir, "clone-big.jsonl");
	writeCloneSeedSessionFile(targetFile, dir, undefined, big, { ...meta, targetRole: "worker", cloneFocus: "聚焦 newer.ts" });
	const pending = readPendingCloneCompaction(targetFile);
	expect(pending && pending!.meta.cloneFocus === "聚焦 newer.ts", `写入后应能读出待压缩标记：${JSON.stringify(pending)}`).toBeTruthy();

	const compactedSeed = buildCompactedCloneSeed("压缩后摘要：聚焦 newer.ts 的核心接口。", pending!.meta, pending!.overflowPaths);
	finalizeCloneSeedSessionFile(targetFile, dir, compactedSeed, pending!.meta, { compacted: true, estimatedTokens: pending!.estimatedTokens });
	expect(readPendingCloneCompaction(targetFile), "压缩定稿后待压缩标记必须清除").toBe(undefined);
	const finalEntries = asEntries(targetFile);
	expect(finalEntries.length === 2 &&
		finalEntries[0]!.type === "session" &&
		finalEntries[1]!.type === "custom_message" &&
		finalEntries[1]!.customType === CLONE_SEED_TYPE &&
		finalEntries[1]!.details?.compacted === true &&
		finalEntries[1]!.content!.includes("压缩后摘要：聚焦 newer.ts 的核心接口") &&
		!finalEntries.some((e) => e.type === "custom" && e.customType === CLONE_PENDING_COMPACT_TYPE) &&
		!finalEntries.some((e) => e.type === "message" && e.message?.role === "assistant"), `定稿 JSONL 必须为干净 2 行且零 assistant usage：${JSON.stringify(finalEntries)}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("hire(cloneFrom)：支持 boss/成员/链式克隆、部长权限边界、审批落盘与源离岗降级", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { CLONE_SEED_TYPE } = __load6;
	const { loadApproval } = __load5;
	const { hireApprovalDialog } = __load7;
	const { dir, paths } = freshProject("hire-clone-e2e");

	const bossEntries = [
		{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "BOSS_PRIVATE_USER_CHAT" } },
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "t-read", name: "read", arguments: { path: "src/app.ts" } },
					{ type: "toolCall", id: "t-hire", name: "hire", arguments: { members: [{ name: "x" }] } },
				],
			},
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			message: { role: "toolResult", toolCallId: "t-read", content: [{ type: "text", text: "export const APP = 42;" }], isError: false },
		},
		{
			type: "message",
			id: "r2",
			parentId: "r1",
			message: { role: "toolResult", toolCallId: "t-hire", content: [{ type: "text", text: "BOSS_HIRE_ONLY" }], isError: false },
		},
		{
			type: "message",
			id: "a2",
			parentId: "r2",
			message: { role: "assistant", content: [{ type: "text", text: "调研结论：src/app.ts 是应用主入口，导出 APP 常量。" }] },
		},
	];

// Seed one member up front to skip first-batch approval and exercise the approval-free path.
	const seedTeam = loadTeam(paths);
	hireMembers(seedTeam, paths, [
		{ name: "m1", codename: "阿管", role: "manager", department: "研发部" },
		{ name: "other", codename: "阿外", role: "worker", department: "质量部" },
	]);
	saveTeam(paths, seedTeam);

	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onChange: () => {},
		getBossSessionEntries: () => bossEntries,
		getBossSessionFile: () => join(dir, "boss-session.jsonl"),
	});
	rt.pool.rebindRole = async () => true;
	rt.pool.say = async () => {};
	rt.pool.setContext = async () => {};
	try {
// 1) Boss clones itself as a worker (role switch + dropping user messages and hire tool history)
		const fromBoss = await rt.hire([
			{ name: "w1", codename: "阿一", role: "worker", department: "研发部", cloneFrom: "boss" },
		]);
		expect(fromBoss.ok && fromBoss.status === "admitted" && fromBoss.message.includes("[clone inherit]"), `boss 克隆为 worker 应成功并写入种子：${fromBoss.message}`).toBeTruthy();
		const w1Entries = asEntries(fromBoss.members[0]!.sessionFile);
		expect(w1Entries.length === 2 &&
			w1Entries[1]!.customType === CLONE_SEED_TYPE &&
			w1Entries[1]!.content!.includes("export const APP = 42;") &&
			w1Entries[1]!.content!.includes("调研结论：src/app.ts 是应用主入口") &&
			!w1Entries[1]!.content!.includes("BOSS_PRIVATE_USER_CHAT") &&
			!w1Entries[1]!.content!.includes("BOSS_HIRE_ONLY"), `w1 克隆种子应干净剔除用户消息与 boss 专属工具：${JSON.stringify(w1Entries)}`).toBeTruthy();

// 2) Chained clone: manager m1 clones w2 from its own department's member w1 (should inherit w1's seed knowledge)
		const chain = await rt.hire(
			[{ name: "w2", codename: "阿二", role: "worker", department: "研发部", cloneFrom: "阿一" }],
			{ name: "m1", generation: 1, department: "研发部" },
		);
		expect(chain.ok && chain.status === "admitted", `部长克隆本部门成员应成功：${chain.message}`).toBeTruthy();
		const w2Entries = asEntries(chain.members[0]!.sessionFile);
		expect(w2Entries.length === 2 && w2Entries[1]!.content!.includes("export const APP = 42;"), `链式克隆应保留上游只读知识：${JSON.stringify(w2Entries)}`).toBeTruthy();

// 3) A manager cloning boss or a sibling department's member out of bounds must be rejected
		const badBoss = await rt.hire(
			[{ name: "w3", codename: "阿三", role: "worker", department: "研发部", cloneFrom: "boss" }],
			{ name: "m1", generation: 1, department: "研发部" },
		);
		expect(!badBoss.ok && badBoss.message.includes("not boss"), `部长克隆 boss 必须被拒：${badBoss.message}`).toBeTruthy();
		const badSibling = await rt.hire(
			[{ name: "w4", codename: "阿四", role: "worker", department: "研发部", cloneFrom: "other" }],
			{ name: "m1", generation: 1, department: "研发部" },
		);
		expect(!badSibling.ok && badSibling.message.includes('is not under "研发部"'), `部长跨部门克隆必须被拒：${badSibling.message}`).toBeTruthy();

// 4) Cloning a blank source member does not error: it creates a brand-new session with the note attached
		const fromEmpty = await rt.hire([
			{ name: "w5", codename: "阿五", role: "worker", department: "质量部", cloneFrom: "other" },
		]);
		expect(fromEmpty.ok && fromEmpty.message.includes("has no inherit-able read-only research yet"), `空白源应友好提示按新会话创建：${fromEmpty.message}`).toBeTruthy();

// 5) The approval flow persists cloneFrom + popup display + graceful degradation while the source is away
		const disk = loadTeam(paths);
		hireMembers(disk, paths, Array.from({ length: 6 }, (_, i) => ({ name: `pad${i}`, codename: `补${i}`, role: "worker", department: "" })));
		saveTeam(paths, disk);
		writeFileSync(join(dir, ".pi/steward/config.json"), JSON.stringify({ growthApprovalThreshold: 0 }));
		rt.config.growthApprovalThreshold = 0;
		const pendingHire = await rt.hire([
			{ name: "w6", codename: "阿六", role: "worker", department: "研发部", cloneFrom: "w1", cloneFocus: "聚焦 APP 入口" },
		]);
		expect(!pendingHire.ok && pendingHire.status === "pending", `超阈值克隆应进入审批：${pendingHire.message}`).toBeTruthy();
		const savedReq = loadApproval(paths);
		expect(savedReq?.members[0]?.cloneFrom === "w1" && savedReq?.members[0]?.cloneFocus === "聚焦 APP 入口", `approval.json 必须持久化 cloneFrom/cloneFocus：${JSON.stringify(savedReq)}`).toBeTruthy();
		let dialogTitle = "";
		await hireApprovalDialog(
			{
				hasUI: true,
				ui: {
					select: async (title: string) => {
						dialogTitle = title;
						return undefined;
					},
				},
			} as unknown as Parameters<typeof hireApprovalDialog>[0],
			savedReq as Parameters<typeof hireApprovalDialog>[1],
			new AbortController().signal,
			"zh",
		);
		expect(dialogTitle.includes("克隆自 w1"), `审批弹窗应展示克隆来源：${dialogTitle}`).toBeTruthy();

// Simulate the source member w1 leaving while approval is pending: after approval a blank session is created without blocking enrollment.
		await rt.fire(["w1"]);
		const approved = await rt.approveHire(pendingHire.requestId);
		expect(approved.ok && approved.status === "admitted" && approved.message.includes("has left; created as a fresh blank session"), `源成员离岗后审批通过应降级为空白会话：${approved.message}`).toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("clone-seed：会话文件 rename 失败只清理本次 tmp，旧文件与原始错误都保留", async () => {
	const { join } = await import("node:path");
	const { mkdirSync, readdirSync, rmSync, statSync } = await import("node:fs");
	const { writeCloneSeedSessionFile } = __load6;
	const { dir } = freshProject("clone-seed-atomic-tmp");
	const knowledge = {
		empty: false,
		needsCompaction: false,
		seedText: "克隆种子正文",
		readCount: 2,
		conclusionCount: 1,
		estimatedTokens: 8,
		mutatedPaths: [],
		overflowPaths: [],
		compactionOverflowPaths: [],
	};
	const meta = {
		sourceName: "w1",
		sourceCodename: "阿一",
		sourceRole: "worker",
		targetName: "w2",
		targetCodename: "阿二",
		targetRole: "worker",
	};
	try {
		const file = join(dir, "clone-seed.jsonl");
		writeCloneSeedSessionFile(file, dir, undefined, knowledge, meta);
// Retarget onto a directory: renaming a file over a directory must fail, so the fault is reproducible.
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeCloneSeedSessionFile(file, dir, undefined, knowledge, meta);
		} catch (error) {
			failed = error;
		}
		expect(failed, "目标被目录占住时写会话文件必须失败（旧码 rename 抛错但留下 tmp）").toBeTruthy();
		expect(statSync(file).isDirectory(), "写失败不得动旧目标").toBeTruthy();
		expect(!readdirSync(dir).some((name) => name.endsWith(".tmp")), `rename 失败不得残留 tmp：${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cloneInlineTokenLimit：默认 50000、支持 config.json 配置与非法值回退", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { loadConfig } = __load1;
	const { DEFAULT_CONFIG } = __load8;
	const { dir, paths } = freshProject("clone-inline-limit-config");
	try {
		expect(DEFAULT_CONFIG.cloneInlineTokenLimit, `默认阈值应为 50000，实际 ${DEFAULT_CONFIG.cloneInlineTokenLimit}`).toBe(50_000);
		expect(loadConfig(paths).cloneInlineTokenLimit, "未配置时应沿用默认 50000").toBe(50_000);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: 12_000 }));
		expect(loadConfig(paths).cloneInlineTokenLimit, `合法配置应生效：${loadConfig(paths).cloneInlineTokenLimit}`).toBe(12_000);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: 500 }));
		expect(loadConfig(paths).cloneInlineTokenLimit, "低于最小下限 1000 应回退默认 50000").toBe(50_000);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: "bad" }));
		expect(loadConfig(paths).cloneInlineTokenLimit, "非数字配置应回退默认 50000").toBe(50_000);
		void join;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("role-switch 蒸馏：新根分支彻底剔除旧对话/工具/思考，同时 100% 保留历史计费且支持超阈值压缩与零知识重置", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const {
		CLONE_SEED_TYPE,
		ROLE_RESET_TYPE,
		buildCompactedCloneSeed,
		distillRoleSwitchSessionFile,
		finalizeCloneSeedSessionFile,
		readPendingCloneCompaction,
	} = __load6;
	const { dir } = freshProject("role-switch-distill");

	const sumUsage = (entries: unknown[]) => {
		let input = 0;
		let output = 0;
		let cacheRead = 0;
		let cost = 0;
		for (const e of asUsageEntries(entries)) {
			if (e?.type === "message" && e.message?.role === "assistant" && e.message.usage) {
				input += Number(e.message.usage.input ?? 0);
				output += Number(e.message.usage.output ?? 0);
				cacheRead += Number(e.message.usage.cacheRead ?? 0);
				cost += Number(e.message.usage.cost?.total ?? 0);
			}
		}
		return { input, output, cacheRead, cost };
	};

	try {
// 1) A session with dialogue + read-only research + bash/edit + billing entries: after distillation the context holds one clean seed and historical billing is 100% preserved
		const file1 = join(dir, "w1.jsonl");
		const header = { type: "session", version: 3, id: "sess-w1", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir };
		const entries1 = [
			header,
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-08T00:00:01.000Z",
				message: { role: "user", content: "[from boss] SECRET_OLD_USER_PROMPT\n[STEWARD ACTIVE]\nold injected block", timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "PRIVATE_THINKING_SHOULD_VANISH" },
						{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/core.ts" } },
						{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "rm -rf /tmp/x" } },
					],
					usage: { input: 1200, output: 300, cacheRead: 8000, cacheWrite: 0, totalTokens: 9500, cost: { input: 0.01, output: 0.02, cacheRead: 0.005, cacheWrite: 0, total: 0.035 } },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-08T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "tc-read", toolName: "read", content: [{ type: "text", text: "export function coreInit() { return 42; }" }], isError: false, timestamp: 3 },
			},
			{
				type: "message",
				id: "tr2",
				parentId: "tr1",
				timestamp: "2026-12-08T00:00:04.000Z",
				message: { role: "toolResult", toolCallId: "tc-bash", toolName: "bash", content: [{ type: "text", text: "BASH_OUTPUT_MUST_NOT_LEAK" }], isError: false, timestamp: 4 },
			},
			{
				type: "message",
				id: "a2",
				parentId: "tr2",
				timestamp: "2026-12-08T00:00:05.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "架构结论：src/core.ts 负责核心初始化并返回 42。" }],
					usage: { input: 500, output: 150, cacheRead: 9000, cacheWrite: 0, totalTokens: 9650, cost: { input: 0.004, output: 0.01, cacheRead: 0.006, cacheWrite: 0, total: 0.02 } },
					timestamp: 5,
				},
			},
		];
		writeFileSync(file1, `${entries1.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const beforeBilling1 = sumUsage(__load6.parseSessionJsonlEntries(file1));

		const k1 = distillRoleSwitchSessionFile(file1, {
			sourceName: "w1",
			sourceCodename: "阿岩",
			sourceRole: "worker",
			targetName: "w1",
			targetCodename: "阿岩",
			targetRole: "manager",
		});
		expect(k1 && !k1.empty && !k1.needsCompaction, `普通量级角色切换应产出直通种子：${JSON.stringify(k1)}`).toBeTruthy();

		const mgr1 = SessionManager.open(file1, dir, dir);
		const ctx1 = mgr1.buildSessionContext();
		expect(ctx1.messages.length, `活跃分支应仅含 1 条蒸馏种子消息，实际 ${ctx1.messages.length} 条`).toBe(1);
		const seedMsg = ctx1.messages[0] as unknown as { role?: string; customType?: string; content?: unknown };
		const seedText = messageContent(seedMsg);
		expect(seedMsg!.role === "custom" &&
			seedMsg!.customType === CLONE_SEED_TYPE &&
			seedText.includes("role-switch snapshot") &&
			seedText.includes("coreInit") &&
			seedText.includes("src/core.ts 负责核心初始化") &&
			!seedText.includes("SECRET_OLD_USER_PROMPT") &&
			!seedText.includes("PRIVATE_THINKING_SHOULD_VANISH") &&
			!seedText.includes("BASH_OUTPUT_MUST_NOT_LEAK") &&
			!seedText.includes("[STEWARD ACTIVE]"), `蒸馏种子内容不合规：${seedText}`).toBeTruthy();
		const afterBilling1 = sumUsage(mgr1.getEntries());
		expect(afterBilling1.input === beforeBilling1.input &&
			afterBilling1.output === beforeBilling1.output &&
			afterBilling1.cacheRead === beforeBilling1.cacheRead &&
			Math.abs(afterBilling1.cost - beforeBilling1.cost) < 1e-9, `历史计费必须 100% 保留：before=${JSON.stringify(beforeBilling1)} after=${JSON.stringify(afterBilling1)}`).toBeTruthy();

// 1b) Chained second switch (manager -> worker): must reuse the core knowledge inside the previous distill seed, not be truncated by head text, and still preserve 100% of historical billing
		const k1b = distillRoleSwitchSessionFile(file1, {
			sourceName: "w1",
			sourceCodename: "阿岩",
			sourceRole: "manager",
			targetName: "w1",
			targetCodename: "阿岩",
			targetRole: "worker",
		});
		expect(k1b && !k1b.empty, "链式二次角色切换不应丢失既有蒸馏认知").toBeTruthy();
		const mgr1b = SessionManager.open(file1, dir, dir);
		const ctx1b = mgr1b.buildSessionContext();
		expect(ctx1b.messages.length === 1 &&
			messageContent(ctx1b.messages[0]).includes("coreInit") &&
			messageContent(ctx1b.messages[0]).includes("manager → worker"), `链式二次切换应保留上游核心认知：${messageContent(ctx1b.messages[0])}`).toBeTruthy();
		const afterBilling1b = sumUsage(mgr1b.getEntries());
		expect(afterBilling1b.input === beforeBilling1.input &&
			Math.abs(afterBilling1b.cost - beforeBilling1.cost) < 1e-9, "链式二次切换后历史计费仍须 100% 保留").toBeTruthy();

// 2) A pure chit-chat session with no read-only research/conclusion: after distillation the active context is fully cleared (0 messages) while historical billing is still 100% preserved
		const file2 = join(dir, "w2.jsonl");
		const entries2 = [
			{ type: "session", version: 3, id: "sess-w2", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "随便聊聊", timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "好的" }],
					usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 250, cost: { input: 0.002, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.005 } },
					timestamp: 2,
				},
			},
		];
		writeFileSync(file2, `${entries2.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const k2 = distillRoleSwitchSessionFile(file2, {
			sourceName: "w2",
			sourceCodename: "阿二",
			sourceRole: "worker",
			targetName: "w2",
			targetCodename: "阿二",
			targetRole: "manager",
		});
		expect(k2 && k2.empty, "无有效只读调研/结论时应返回 empty").toBeTruthy();
		const raw2 = asEntries(file2);
		expect(raw2.at(-1)?.customType === ROLE_RESET_TYPE && raw2.at(-1)?.parentId === null, "零知识重置应追加 parentId:null 的 role-reset 条目").toBeTruthy();
		const mgr2 = SessionManager.open(file2, dir, dir);
		expect(mgr2.buildSessionContext().messages.length, `零知识重置后活跃分支应为 0 条消息，实际 ${mgr2.buildSessionContext().messages.length}`).toBe(0);
		const billing2 = sumUsage(mgr2.getEntries());
		expect(billing2.input === 200 && billing2.output === 50 && Math.abs(billing2.cost - 0.005) < 1e-9, `零知识重置必须保留历史计费：${JSON.stringify(billing2)}`).toBeTruthy();

// 3) Above the custom threshold: generates a pending mark with preserveHistory=true; once finalized it only appends a new root, keeps billing, and clears the pending mark
		const file3 = join(dir, "w3.jsonl");
		const bigBody = "export const BIG = '" + "x".repeat(6000) + "';";
		const entries3 = [
			{ type: "session", version: 3, id: "sess-w3", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "读大文件", timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-big", name: "read", arguments: { path: "src/big.ts" } }],
					usage: { input: 3000, output: 100, cacheRead: 1000, cacheWrite: 0, totalTokens: 4100, cost: { input: 0.03, output: 0.01, cacheRead: 0.001, cacheWrite: 0, total: 0.041 } },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-08T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "tc-big", toolName: "read", content: [{ type: "text", text: bigBody }], isError: false, timestamp: 3 },
			},
		];
		writeFileSync(file3, `${entries3.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const k3 = distillRoleSwitchSessionFile(
			file3,
			{ sourceName: "w3", sourceCodename: "阿三", sourceRole: "manager", targetName: "w3", targetCodename: "阿三", targetRole: "worker" },
			{ inlineTokenLimit: 1_000 },
		);
		expect(k3 && k3.needsCompaction, "超过自定义阈值 1000 应触发 needsCompaction").toBeTruthy();
		const pending = readPendingCloneCompaction(file3);
		expect(pending && pending!.preserveHistory === true && pending!.meta.mode === "role_switch", `旧分支含历史消息时，新根分支上的待压缩标记必须可被读出：${JSON.stringify(pending)}`).toBeTruthy();
		const compactedSeed = buildCompactedCloneSeed("压缩结论：src/big.ts 定义了 BIG 常量。", pending!.meta, pending!.overflowPaths);
		finalizeCloneSeedSessionFile(file3, dir, compactedSeed, pending!.meta, {
			compacted: true,
			estimatedTokens: pending!.estimatedTokens,
			preserveHistory: pending!.preserveHistory,
		});
		expect(readPendingCloneCompaction(file3), "定稿后 pending 标记应从新活跃分支消失").toBe(undefined);
		const mgr3 = SessionManager.open(file3, dir, dir);
		const ctx3 = mgr3.buildSessionContext();
		expect(ctx3.messages.length === 1 && messageContent(ctx3.messages[0]).includes("压缩结论：src/big.ts"), "定稿后活跃分支应仅含压缩后种子").toBeTruthy();
		const billing3 = sumUsage(mgr3.getEntries());
		expect(billing3.input === 3000 && Math.abs(billing3.cost - 0.041) < 1e-9, `定稿压缩后历史计费仍须 100% 保留：${JSON.stringify(billing3)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("组织变更跨角色蒸馏：建部升任与换帅降级均蒸馏原会话，同角色调动不蒸馏，运行中延后挂 pendingRoleDistill", async () => {
	const { writeFileSync } = await import("node:fs");
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { StewardRuntime } = runtimeModule;
	const { CLONE_SEED_TYPE } = __load6;
	const { dir, paths } = freshProject("dept-role-switch-distill");

	const writeMemberHistory = (
		sessionFile: string,
		idPrefix: string,
		oldUserText: string,
		readPath: string,
		readBody: string,
		costTotal: number,
	) => {
		const lines = [
			{ type: "session", version: 3, id: `sess-${idPrefix}`, timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: oldUserText, timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: readPath } }],
					usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, totalTokens: 1700, cost: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal } },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-08T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: readBody }], isError: false, timestamp: 3 },
			},
		];
		writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	};

	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "林舟", role: "worker", department: "" },
		{ name: "w2", codename: "阿岩", role: "worker", department: "" },
		{ name: "w3", codename: "陈屿", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	writeMemberHistory(team.members.w1!.sessionFile, "w1", "OLD_W1_CHAT", "src/w1.ts", "export const W1 = 1;", 0.05);
	writeMemberHistory(team.members.w2!.sessionFile, "w2", "OLD_W2_CHAT", "src/w2.ts", "export const W2 = 2;", 0.06);
	writeMemberHistory(team.members.w3!.sessionFile, "w3", "OLD_W3_CHAT", "src/w3.ts", "export const W3 = 3;", 0.07);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	type RoleChangeCall = { name: string; distill?: Parameters<typeof rt.pool.rebindRole>[1] };
	const rebindCalls: RoleChangeCall[] = [];
	const dirtyCalls: RoleChangeCall[] = [];
	rt.pool.rebindRole = async (name: string, distill?: RoleChangeCall["distill"]) => {
		rebindCalls.push({ name, distill });
		return false;
	};
	const origMarkDirty = rt.pool.markRoleDirty.bind(rt.pool);
	rt.pool.markRoleDirty = (name: string, distill?: RoleChangeCall["distill"]) => {
		dirtyCalls.push({ name, distill });
		origMarkDirty(name, distill);
	};
	rt.pool.say = async () => {};
	rt.pool.setContext = async () => {};
	try {
// 1) Building a department: w1 (worker -> manager) should be distilled; w2, enrolled in the same batch (worker -> worker), should not be
		const created = await rt.createDepartment("研发部", "w1", { members: ["w2"] });
		expect(created.ok, `建部应成功：${created.message}`).toBeTruthy();
		const w1Call = rebindCalls.find((c) => c.name === "w1");
		const w2Call = rebindCalls.find((c) => c.name === "w2");
		expect(w1Call?.distill?.fromRole === "worker" && w1Call?.distill?.toRole === "manager", `w1 应带跨角色蒸馏参数：${JSON.stringify(w1Call)}`).toBeTruthy();
		expect(w2Call && w2Call.distill === undefined, `同角色调动的 w2 不应触发蒸馏：${JSON.stringify(w2Call)}`).toBeTruthy();

		const w1Mgr = SessionManager.open(team.members.w1!.sessionFile, dir, dir);
		expect(w1Mgr.buildSessionContext().messages.length === 1 &&
			firstMessage(w1Mgr.buildSessionContext()).customType === CLONE_SEED_TYPE &&
			messageContent(firstMessage(w1Mgr.buildSessionContext())).includes("export const W1 = 1;") &&
			!messageContent(firstMessage(w1Mgr.buildSessionContext())).includes("OLD_W1_CHAT"), "w1 升任部长后活跃上下文应已蒸馏为干净种子").toBeTruthy();
		expect(asUsageEntries(w1Mgr.getEntries()).some((e) => e.type === "message" && e.message?.usage?.cost?.total === 0.05), "w1 升任部长后历史计费条目必须完整保留").toBeTruthy();
		const w2Mgr = SessionManager.open(team.members.w2!.sessionFile, dir, dir);
		expect(w2Mgr.buildSessionContext().messages.length, `同角色 w2 不应被清空对话，实际 ${w2Mgr.buildSessionContext().messages.length}`).toBe(3);

// 2) Manager swap: assume w3 is running and w1 (manager -> worker) is idle
// w1 must be distilled immediately (manager -> worker); a running w3 must not interrupt its turn and is registered via markRoleDirty for later distillation
		rt.tracker.observe("w3", { kind: "agent_start" });
		const appointed = await rt.appointManager("研发部", "w3");
		expect(appointed.ok, `换帅应成功：${appointed.message}`).toBeTruthy();
		const w1Demote = rebindCalls.filter((c) => c.name === "w1").at(-1);
		expect(w1Demote?.distill?.fromRole === "manager" && w1Demote?.distill?.toRole === "worker", `卸任部长 w1 应触发 manager->worker 蒸馏：${JSON.stringify(w1Demote)}`).toBeTruthy();
		const w3Dirty = dirtyCalls.find((c) => c.name === "w3");
		expect(w3Dirty?.distill?.fromRole === "worker" && w3Dirty?.distill?.toRole === "manager", `运行中成员 w3 应通过 markRoleDirty 延迟蒸馏：${JSON.stringify(w3Dirty)}`).toBeTruthy();
// w3 has not switched branches mid-run, so its original session stays untouched without interruption
		const w3Mgr = SessionManager.open(team.members.w3!.sessionFile, dir, dir);
		expect(w3Mgr.buildSessionContext().messages.length, "运行中成员不应在回合中途改写会话文件").toBe(3);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("memberCompaction：默认开启 bili 与 70% 原生压缩上限，支持三层合并、关闭 bili、绝对上限与 Pi shouldCompact 联动", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { loadConfig, loadConfigForHost, pickConfig } = __load1;
	const { DEFAULT_CONFIG } = __load8;
	const {
		computeCompactionReserveTokens,
		isBiliExtension,
		normalizeMemberCompaction,
	} = __load4;
	const { shouldCompact } = await import("@earendil-works/pi-coding-agent");
	const { dir, paths } = freshProject("member-compaction-config");
	const globalDir = join(dir, "fake-global-steward");
	mkdirSync(globalDir, { recursive: true });
	const globalConfigFile = join(globalDir, "config.json");

	try {
// 1) Default values
		expect(DEFAULT_CONFIG.memberCompaction.bili === true &&
			DEFAULT_CONFIG.memberCompaction.triggerRatio === 0.7 &&
			DEFAULT_CONFIG.memberCompaction.maxTokens === undefined, `默认 memberCompaction 应为 { bili: true, triggerRatio: 0.7 }：${JSON.stringify(DEFAULT_CONFIG.memberCompaction)}`).toBeTruthy();
		const defLoaded = loadConfig(paths);
		expect(defLoaded.memberCompaction.bili === true && defLoaded.memberCompaction.triggerRatio === 0.7, "未配置时应沿用默认值").toBeTruthy();

// 2) Deep merge of global + project, fallback for illegal values, and null/0 clearing maxTokens
		writeFileSync(globalConfigFile, JSON.stringify({
			memberCompaction: { bili: false, triggerRatio: 0.65, maxTokens: 140_000 },
		}));
		writeFileSync(paths.config, JSON.stringify({
			memberCompaction: { triggerRatio: 0.8, maxTokens: 0 },
		}));
		const merged = loadConfigForHost(paths, globalConfigFile).config;
		expect(merged.memberCompaction.bili === false &&
			merged.memberCompaction.triggerRatio === 0.8 &&
			merged.memberCompaction.maxTokens === undefined, `合并结果应保留全局 bili=false、采用项目 triggerRatio=0.8 并清除 maxTokens：${JSON.stringify(merged.memberCompaction)}`).toBeTruthy();

// Check that loadConfigForHost tolerates illegal project-level values (without clobbering valid values from the layer below)
		writeFileSync(paths.config, JSON.stringify({
			memberCompaction: { bili: "nope", triggerRatio: 1.5, maxTokens: 500 },
		}));
		const loadedHost = loadConfigForHost(paths, globalConfigFile);
		expect(loadedHost.config.memberCompaction.bili === false &&
			loadedHost.config.memberCompaction.triggerRatio === 0.65 &&
			loadedHost.config.memberCompaction.maxTokens === 140_000, `非法覆盖不得破坏全局有效配置：${JSON.stringify(loadedHost.config.memberCompaction)}`).toBeTruthy();

// triggerRatio=0 explicitly disables the ratio cap
		const disabled = pickConfig({ memberCompaction: { triggerRatio: 0 } }, paths.config);
		expect(disabled.memberCompaction.triggerRatio, "triggerRatio=0 应合法关闭比例上限").toBe(0);
		expect(normalizeMemberCompaction(undefined).triggerRatio === 0.7 && normalizeMemberCompaction(undefined).bili === true, "协议层默认归一化应一致").toBeTruthy();

// 3) computeCompactionReserveTokens aligns exactly with Pi's native shouldCompact
// 200k window + 70% → trigger at 140k → reserveTokens = 60k
		const r200 = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0.7 });
		expect(r200, `200k 窗口 70% 应换算 reserveTokens=60000，实际 ${r200}`).toBe(60_000);
		expect(!shouldCompact(140_000, 200_000, { enabled: true, reserveTokens: r200, keepRecentTokens: 20_000 }), "140k 临界点尚不触发").toBeTruthy();
		expect(shouldCompact(140_001, 200_000, { enabled: true, reserveTokens: r200, keepRecentTokens: 20_000 }), "超过 140k 应立刻触发 Pi 原生压缩").toBeTruthy();

// 1M window + 70% + maxTokens=140k → the tighter 140k cap wins (reserveTokens = 860k)
		const r1mCap = computeCompactionReserveTokens(1_000_000, 16_384, 20_000, { triggerRatio: 0.7, maxTokens: 140_000 });
		expect(r1mCap, `1M 窗口叠加 maxTokens=140k 应换算 reserveTokens=860000，实际 ${r1mCap}`).toBe(860_000);
		expect(shouldCompact(140_001, 1_000_000, { enabled: true, reserveTokens: r1mCap, keepRecentTokens: 20_000 }), "1M 窗口超 maxTokens 应触发压缩").toBeTruthy();

// When the user already configured something tighter in Pi settings.json (e.g. reserveTokens=80k → trigger at 120k), it must not be loosened
		const rTight = computeCompactionReserveTokens(200_000, 80_000, 20_000, { triggerRatio: 0.7 });
		expect(rTight, `不得放松用户更紧的 Pi reserveTokens，实际 ${rTight}`).toBe(80_000);

// With triggerRatio=0 and no maxTokens, Pi's original reserveTokens is kept entirely
		const rOff = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0 });
		expect(rOff, `关闭比例上限时应原样返回 baseReserveTokens，实际 ${rOff}`).toBe(16_384);

// A tiny maxTokens below keepRecentTokens + 4000 falls back to a safe floor, preventing a compaction dead loop
		const rFloor = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0.7, maxTokens: 10_000 });
		expect(rFloor, `应按 keepRecentTokens+4000=24000 托底防死循环（reserve=176000），实际 ${rFloor}`).toBe(176_000);

// 4) isBiliExtension detection (path match, signature-tool match, ordinary extensions untouched)
		expect(isBiliExtension({ resolvedPath: "/home/u/.pi/agent/extensions/billion-context/index.ts" }), "标准目录名应命中 bili").toBeTruthy();
		expect(isBiliExtension({ resolvedPath: "/custom/my-ctx.js", tools: new Map([["compress", {}], ["search_context", {}]]) }), "特征工具组合应命中 bili").toBeTruthy();
		expect(isBiliExtension({ resolvedPath: "/custom/acp.js", tools: new Map([["acp_status", {}]]) }), "acp_status 应命中 bili").toBeTruthy();
		expect(!isBiliExtension({ resolvedPath: "/home/u/.pi/agent/extensions/other/index.ts", tools: new Map([["read", {}]]) }), "普通扩展不得误判为 bili").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("team/clone-seed 种子头剥离：旧中文与新英文头部均剥离且保留 steward-handover 机器前缀", () => {
	const meta = {
		sourceName: "w1",
		sourceCodename: "阿岩",
		sourceRole: "manager" as const,
		targetName: "w1",
		targetCodename: "阿岩",
		targetRole: "worker" as const,
		mode: "role_switch" as const,
	};
	const build = (headers: readonly string[], core: string) => [
		{
			type: "custom_message",
			id: "seed",
			parentId: null,
			customType: __load6.CLONE_SEED_TYPE,
			content: [...headers, "[steward-handover h-42]", core].join("\n"),
		},
	];
	const zh = __load6.extractCloneKnowledge(
		build(["[steward 继承认知快照 · 来源：boss]", "说明：仅继承事实。", "【独立审查要求】必须亲自核实。"], "ZH_INHERITED_CORE"),
		meta,
	);
	expect(zh.seedText.includes("ZH_INHERITED_CORE"), "中文头之后的核心内容必须保留").toBeTruthy();
	expect(zh.seedText.includes("[steward-handover h-42]"), "机器前缀 [steward-handover <id>] 绝不剥离").toBeTruthy();
	expect(!zh.seedText.includes("[steward 继承认知快照"), "旧中文种子头应被剥离").toBeTruthy();
	expect(!zh.seedText.includes("说明：仅继承事实。") && !zh.seedText.includes("【独立审查要求】"), "旧中文说明/审查头应被剥离").toBeTruthy();

	const en = __load6.extractCloneKnowledge(
		build([
			"[steward role-switch snapshot · 阿岩(manager → worker)]",
			"Note: inherited facts only.",
			"[Independent review requirement] verify everything yourself.",
		], "EN_INHERITED_CORE"),
		meta,
	);
	expect(en.seedText.includes("EN_INHERITED_CORE"), "英文头之后的核心内容必须保留").toBeTruthy();
	expect(en.seedText.includes("[steward-handover h-42]"), "机器前缀 [steward-handover <id>] 绝不剥离").toBeTruthy();
	expect(!en.seedText.includes("· 阿岩(manager → worker)]"), "英文 role-switch 种子头应被剥离").toBeTruthy();
	expect(!en.seedText.includes("Note: inherited facts only.") && !en.seedText.includes("[Independent review requirement]"), "英文 Note/审查头应被剥离").toBeTruthy();
});
