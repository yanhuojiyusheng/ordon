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
import { dirname, join, resolve } from "node:path";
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
	const fdPaths = new Map<number, string>();
	// The non-blocking state readers open a descriptor first and read it afterwards, so a path hook must follow the descriptor too.
	const hookedOpenSync = ((...args: Parameters<typeof real.openSync>) => {
		const fd = real.openSync(...args);
		if (typeof fd === "number") fdPaths.set(fd, String(args[0]));
		return fd;
	}) as typeof real.openSync;
	const hookedCloseSync = ((fd: number) => {
		fdPaths.delete(fd);
		return real.closeSync(fd);
	}) as typeof real.closeSync;
	const hooked = ((...args: Parameters<typeof real.readFileSync>) => {
		const target = args[0];
		const path = typeof target === "number" ? fdPaths.get(target) : String(target);
		const verdict = path === undefined ? undefined : fsHook.read?.(path);
		return verdict === undefined ? real.readFileSync(...args) : verdict;
	}) as typeof real.readFileSync;
	return {
		...real,
		openSync: hookedOpenSync,
		closeSync: hookedCloseSync,
		readFileSync: hooked,
		default: { ...real, openSync: hookedOpenSync, closeSync: hookedCloseSync, readFileSync: hooked },
	};
});
const withPatchedReads = async <T>(hook: (path: string) => string | undefined, body: () => Promise<T> | T): Promise<T> => {
	fsHook.read = hook;
	try {
		return await body();
	} finally {
		fsHook.read = null;
	}
};

it("config fallback: a broken global config still boots, is reported once, and project values are used", async () => {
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
	expect(fallback.config.rackSize, `after fallback the project value should be used: ${fallback.config.rackSize}`).toBe(3);
	expect(fallback.globalError!.kind, `kind should be json: ${JSON.stringify(fallback.globalError!)}`).toBe("json");
	expect(resolve(fallback.globalError!.path), `notice.path should be the broken path: ${fallback.globalError!.path}`).toBe(resolve(badGlobal));
	expect(/invalid JSON in config/.test(fallback.globalError!.message), `notice.message should keep the original text (the path is given separately and deduped): ${fallback.globalError!.message}`).toBeTruthy();
	expect(!fallback.globalError!.message.includes(badGlobal), `message should not repeat the path: ${fallback.globalError!.message}`).toBeTruthy();
// On degradation the second read must use `""` (explicitly no global), never re-read the broken file.
	expect(globalReads, `one boot may read the global config only once: globalReads=${globalReads}`).toBe(1);
	expect(statSync(badGlobal).size === statBefore.size &&
			statSync(badGlobal).mtimeMs === statBefore.mtimeMs &&
			readFileSync(badGlobal, "utf8") === bytesBefore, "a fallback must not rewrite the broken global config file").toBeTruthy();
	for (const [globalPath, kind] of [
		[badIo, "io"],
		[badShape, "shape"],
	]) {
		const result = loadConfigForHost(paths, globalPath);
		expect(result.globalError?.kind, `${globalPath} should give kind ${kind}: ${JSON.stringify(result.globalError)}`).toBe(kind);
		expect(result.config.rackSize, `after fallback the project value should still be used: ${result.config.rackSize}`).toBe(3);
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
	expect(runtime.config.rackSize, `runtime should boot and use the project value: ${runtime.config.rackSize}`).toBe(3);
	expect(runtime.configNotice?.kind === "json" && resolve(runtime.configNotice.path) === resolve(badGlobal), `runtime should leave a notice: ${JSON.stringify(runtime.configNotice)}`).toBeTruthy();
	expect(runtime.approval?.status === "pending" && runtime.approval.first === false, "on boot a pending request should be re-judged against the current roster as a growth").toBeTruthy();
	runtime.stop();
	expect(globalReads, `runtime construction may also read the global config only once (defaults must not re-read it): globalReads=${globalReads}`).toBe(1);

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
	expect(bareRuntime.config.rackSize, `without a project config it should fall back to the default: ${bareRuntime.config.rackSize}`).toBe(DEFAULT_CONFIG.rackSize);
	expect(bareRuntime.configNotice, "without a project config the global config notice should still be given").not.toBe(undefined);
	bareRuntime.stop();
});

it("config fallback: a project-level error must be thrown as-is instead of being swallowed by the fallback", async () => {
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
	expect(projectThrown instanceof ConfigError && resolve(projectThrown.path) === resolve(paths.config), `a broken project config must throw as-is with path pointing at the project: ${projectThrown?.path}`).toBeTruthy();

// 2. Both broken: after degradation re-reading the project still crashes, so the error reported must be the project's.
	const badGlobal = join(dir, "global-bad-json.json");
	writeFileSync(badGlobal, '{ "rackSize": 4, }');
	const bothThrown = thrownOf(() => loadConfigForHost(paths, badGlobal));
	expect(bothThrown instanceof ConfigError && resolve(bothThrown.path) === resolve(paths.config), `when both are broken the project error must be reported: ${bothThrown?.path}`).toBeTruthy();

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
	expect(transient instanceof ConfigError && resolve(transient.path) === resolve(paths.config), `a transient project read failure must throw as-is instead of being swallowed by the fallback: ${transient?.name}:${transient?.message}`).toBeTruthy();
	expect(projectReads, `the fallback must not re-read the project file: projectReads=${projectReads}`).toBe(1);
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
		{ name: "w1", codename: "Keeper", role: "worker", department: "d" },
		{ name: "w2", codename: "Vacancy", role: "worker", department: "c" },
	]);
	team.departments = [
		{ name: "d", manager: "", members: ["w1"] },
		{ name: "c", parent: "d", manager: "", members: ["w2"] },
	];
	saveTeam(paths, team);
	return { dir, paths };
};

it("hire: after an approval-free manager fills a vacant department, the bindings of remaining members and vacant sub-department members follow", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir } = await vacantHireFixture("hire-bind-auto");
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const bound: Array<Record<string, unknown>> = [];
	hireBindingProbe(rt, bound);
	const latest = (name: string) => bound.filter((entry) => entry.name === name).at(-1);
	try {
		const result = await rt.hire([{ name: "m1", codename: "NewLead", role: "manager", department: "d" }]);
		expect(result.ok && result.status === "admitted", `an approval-free hire should join directly: ${result.message}`).toBeTruthy();
		expect(latest("w1")?.up, `after the new manager fills it, w1's superior binding should be m1, got ${JSON.stringify(latest("w1"))}`).toBe("m1");
		expect(latest("w2")?.up, `after the new manager fills it, the superior binding of the vacant sub-department member w2 should be m1, got ${JSON.stringify(latest("w2"))}`).toBe("m1");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("hire: after an approval-gated manager fills a vacant department, remaining members and vacant sub-department members are refreshed the same way", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = await vacantHireFixture("hire-bind-approval");
	const { saveApproval } = __load5;
	const disk = loadTeam(paths);
	hireMembers(disk, paths, Array.from({ length: 8 }, (_, i) => ({ name: `f${i}`, codename: `Pad${i}`, role: "worker", department: "" })));
	saveTeam(paths, disk);
	saveApproval(paths, {
		version: 1,
		id: "hire-bind-approval-1",
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason: "legacy pending request",
		first: false,
		members: [{ name: "m1", codename: "NewLead", role: "manager", department: "d" }],
	});
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const bound: Array<Record<string, unknown>> = [];
	hireBindingProbe(rt, bound);
	const latest = (name: string) => bound.filter((entry) => entry.name === name).at(-1);
	try {
		const approved = await rt.approveHire("hire-bind-approval-1");
		expect(approved.ok && approved.status === "admitted", `after approval it should join: ${approved.message}`).toBeTruthy();
		expect(latest("w1")?.up, `after the approval-gated hire, w1's superior binding should be m1, got ${JSON.stringify(latest("w1"))}`).toBe("m1");
		expect(latest("w2")?.up, `after the approval-gated hire, the superior binding of the vacant sub-department member w2 should be m1, got ${JSON.stringify(latest("w2"))}`).toBe("m1");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("clone-seed: user messages, thinking, injected blocks and special/bili tools are strictly stripped; deduped read-only results, stale reads and recent conclusions are kept, and over 50k emits a compaction marker", async () => {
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
			message: { role: "user", content: "SECRET_USER_PROMPT please refactor this into module B" },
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
						text: "[STEWARD ACTIVE]\nSHOULD_BE_SCRUBBED\n[/STEWARD ACTIVE]\n<system-reminder>DROP_ME</system-reminder>\n📦 [ACP] folded #3\nCore conclusion: SteerBatcher and pendingSteers merge injections at the turn_end boundary.",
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
		targetCodename: "Reviewer",
		targetRole: "reviewer",
	};
	const knowledge = extractCloneKnowledge(rawEntries, meta);
	expect(!knowledge.empty && !knowledge.needsCompaction, `a normal size should be inherited inline: ${JSON.stringify(knowledge)}`).toBeTruthy();
	expect(knowledge.readCount, `after dedupe and invalidating stale reads, 2 read-only results should remain (full core + grep), got ${knowledge.readCount}`).toBe(2);
	expect(knowledge.conclusionCount, `1 recent conclusion should be kept, got ${knowledge.conclusionCount}`).toBe(1);
	expect(knowledge.mutatedPaths.includes("src/mutated.ts"), `mutated paths should be marked: ${JSON.stringify(knowledge.mutatedPaths)}`).toBeTruthy();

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
		expect(!knowledge.seedText.includes(forbidden), `the seed body must never leak "${forbidden}": ${knowledge.seedText}`).toBeTruthy();
	}
	expect(knowledge.seedText.includes("FULL_LATEST_CORE_CODE") &&
		knowledge.seedText.includes("src/workflow/followup-batch.ts:98") &&
		knowledge.seedText.includes("Core conclusion: SteerBatcher and pendingSteers merge injections at the turn_end boundary.") &&
		knowledge.seedText.includes("[Independent review requirement]"), `the seed body is missing expected content or the reviewer's independent-review statement: ${knowledge.seedText}`).toBeTruthy();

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
	const big = extractCloneKnowledge(bigEntries, { ...meta, targetRole: "worker", cloneFocus: "focus on newer.ts" }, {
		inlineTokenLimit: 4_000,
		summaryInputTokenCap: 7_000,
	});
	expect(big.needsCompaction === true && Boolean(big.compactionInputText), "over the limit it should set needsCompaction and provide compaction input").toBeTruthy();
	expect(big.overflowPaths.includes("read src/older.ts"), `the 50k fallback seed should prefer newer and fold older: ${JSON.stringify(big.overflowPaths)}`).toBeTruthy();
	expect(big.compactionOverflowPaths.includes("read src/older.ts"), `when the 120k input cap is hit the older path should also be folded: ${JSON.stringify(big.compactionOverflowPaths)}`).toBeTruthy();

	const targetFile = join(dir, "clone-big.jsonl");
	writeCloneSeedSessionFile(targetFile, dir, undefined, big, { ...meta, targetRole: "worker", cloneFocus: "focus on newer.ts" });
	const pending = readPendingCloneCompaction(targetFile);
	expect(pending && pending!.meta.cloneFocus === "focus on newer.ts", `the compaction marker should read back after writing: ${JSON.stringify(pending)}`).toBeTruthy();

	const compactedSeed = buildCompactedCloneSeed("compacted summary: focus on newer.ts core interfaces.", pending!.meta, pending!.overflowPaths);
	finalizeCloneSeedSessionFile(targetFile, dir, compactedSeed, pending!.meta, { compacted: true, estimatedTokens: pending!.estimatedTokens });
	expect(readPendingCloneCompaction(targetFile), "the compaction marker must be cleared once compaction is finalized").toBe(undefined);
	const finalEntries = asEntries(targetFile);
	expect(finalEntries.length === 2 &&
		finalEntries[0]!.type === "session" &&
		finalEntries[1]!.type === "custom_message" &&
		finalEntries[1]!.customType === CLONE_SEED_TYPE &&
		finalEntries[1]!.details?.compacted === true &&
		finalEntries[1]!.content!.includes("compacted summary: focus on newer.ts core interfaces") &&
		!finalEntries.some((e) => e.type === "custom" && e.customType === CLONE_PENDING_COMPACT_TYPE) &&
		!finalEntries.some((e) => e.type === "message" && e.message?.role === "assistant"), `the finalized JSONL must be 2 clean lines with zero assistant usage: ${JSON.stringify(finalEntries)}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("hire(cloneFrom): boss/member/chained clones work, manager authority boundaries hold, approval is persisted and a departed source degrades gracefully", async () => {
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { CLONE_SEED_TYPE } = __load6;
	const { loadApproval, saveApproval } = __load5;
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
			message: { role: "assistant", content: [{ type: "text", text: "research conclusion: src/app.ts is the app entry, exporting the APP constant." }] },
		},
	];

// Seed one member up front to skip first-batch approval and exercise the approval-free path.
	const seedTeam = loadTeam(paths);
	hireMembers(seedTeam, paths, [
		{ name: "m1", codename: "Lead", role: "manager", department: "dev" },
		{ name: "other", codename: "Outer", role: "worker", department: "qa" },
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
			{ name: "w1", codename: "Abe", role: "worker", department: "dev", cloneFrom: "boss" },
		]);
		expect(fromBoss.ok && fromBoss.status === "admitted" && fromBoss.message.includes("[clone inherit]"), `a boss clone into a worker should succeed and write the seed: ${fromBoss.message}`).toBeTruthy();
		const w1Entries = asEntries(fromBoss.members[0]!.sessionFile);
		expect(w1Entries.length === 2 &&
			w1Entries[1]!.customType === CLONE_SEED_TYPE &&
			w1Entries[1]!.content!.includes("export const APP = 42;") &&
			w1Entries[1]!.content!.includes("research conclusion: src/app.ts is the app entry") &&
			!w1Entries[1]!.content!.includes("BOSS_PRIVATE_USER_CHAT") &&
			!w1Entries[1]!.content!.includes("BOSS_HIRE_ONLY"), `the w1 clone seed should cleanly strip user messages and boss-only tools: ${JSON.stringify(w1Entries)}`).toBeTruthy();

// 2) Chained clone: manager m1 clones w2 from its own department's member w1 (should inherit w1's seed knowledge)
		const chain = await rt.hire(
			[{ name: "w2", codename: "Bo", role: "worker", department: "dev", cloneFrom: "Abe" }],
			{ name: "m1", generation: 1, department: "dev" },
		);
		expect(chain.ok && chain.status === "admitted", `a manager cloning a member of its own department should succeed: ${chain.message}`).toBeTruthy();
		const w2Entries = asEntries(chain.members[0]!.sessionFile);
		expect(w2Entries.length === 2 && w2Entries[1]!.content!.includes("export const APP = 42;"), `a chained clone should keep upstream read-only knowledge: ${JSON.stringify(w2Entries)}`).toBeTruthy();

// 3) A manager cloning boss or a sibling department's member out of bounds must be rejected
		const badBoss = await rt.hire(
			[{ name: "w3", codename: "Cy", role: "worker", department: "dev", cloneFrom: "boss" }],
			{ name: "m1", generation: 1, department: "dev" },
		);
		expect(!badBoss.ok && badBoss.message.includes("not boss"), `a manager cloning boss must be refused: ${badBoss.message}`).toBeTruthy();
		const badSibling = await rt.hire(
			[{ name: "w4", codename: "Di", role: "worker", department: "dev", cloneFrom: "other" }],
			{ name: "m1", generation: 1, department: "dev" },
		);
		expect(!badSibling.ok && badSibling.message.includes('is not under "dev"'), `a cross-department clone by a manager must be refused: ${badSibling.message}`).toBeTruthy();

// 4) Cloning a blank source member does not error: it creates a brand-new session with the note attached
		const fromEmpty = await rt.hire([
			{ name: "w5", codename: "Ed", role: "worker", department: "qa", cloneFrom: "other" },
		]);
		expect(fromEmpty.ok && fromEmpty.message.includes("has no inherit-able read-only research yet"), `a blank source should politely suggest creating a fresh session: ${fromEmpty.message}`).toBeTruthy();

// 5) Legacy persisted approval preserves cloneFrom + popup display + graceful degradation when the source leaves before approval
		saveApproval(paths, {
			version: 1,
			id: "hire-clone-legacy-1",
			kind: "hire",
			status: "pending",
			requestedAt: Date.now(),
			reason: "legacy pending clone request",
			first: false,
			members: [
				{ name: "w6", codename: "Fi", role: "worker", department: "dev", cloneFrom: "w1", cloneFocus: "focus on the APP entry" },
			],
		});
		const savedReq = loadApproval(paths);
		expect(savedReq?.members[0]?.cloneFrom === "w1" && savedReq?.members[0]?.cloneFocus === "focus on the APP entry", `approval.json must persist cloneFrom/cloneFocus: ${JSON.stringify(savedReq)}`).toBeTruthy();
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
		expect(dialogTitle.includes("克隆自 w1"), `the approval dialog should show the clone source: ${dialogTitle}`).toBeTruthy();

// Simulate the source member w1 leaving while approval is pending: after approval a blank session is created without blocking enrollment.
		await rt.fire(["w1"]);
		const approved = await rt.approveHire("hire-clone-legacy-1");
		expect(approved.ok && approved.status === "admitted" && approved.message.includes("has left; created as a fresh blank session"), `after the source member leaves, an approved hire should degrade to a blank session: ${approved.message}`).toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("clone-seed: when the session-file rename fails only this round's tmp is cleaned up, the old file and the original error are kept", async () => {
	const { join } = await import("node:path");
	const { mkdirSync, readdirSync, rmSync, statSync } = await import("node:fs");
	const { writeCloneSeedSessionFile } = __load6;
	const { dir } = freshProject("clone-seed-atomic-tmp");
	const knowledge = {
		empty: false,
		needsCompaction: false,
		seedText: "clone seed body",
		readCount: 2,
		conclusionCount: 1,
		estimatedTokens: 8,
		mutatedPaths: [],
		overflowPaths: [],
		compactionOverflowPaths: [],
	};
	const meta = {
		sourceName: "w1",
		sourceCodename: "Abe",
		sourceRole: "worker",
		targetName: "w2",
		targetCodename: "Bo",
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
		expect(failed, "writing the session file must fail when the target is occupied by a directory (the rename throws but leaves tmp behind)").toBeTruthy();
		expect(statSync(file).isDirectory(), "a failed write must not touch the old target").toBeTruthy();
		expect(!readdirSync(dir).some((name) => name.endsWith(".tmp")), `a failed rename must not leave tmp behind: ${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cloneInlineTokenLimit: defaults to 50000, honors config.json and falls back for invalid values", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { loadConfig } = __load1;
	const { DEFAULT_CONFIG } = __load8;
	const { dir, paths } = freshProject("clone-inline-limit-config");
	try {
		expect(DEFAULT_CONFIG.cloneInlineTokenLimit, `the default threshold should be 50000, got ${DEFAULT_CONFIG.cloneInlineTokenLimit}`).toBe(50_000);
		expect(loadConfig(paths).cloneInlineTokenLimit, "when unset it should keep the default 50000").toBe(50_000);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: 12_000 }));
		expect(loadConfig(paths).cloneInlineTokenLimit, `a valid setting should take effect: ${loadConfig(paths).cloneInlineTokenLimit}`).toBe(12_000);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: 500 }));
		expect(loadConfig(paths).cloneInlineTokenLimit, "below the minimum floor of 1000 it should fall back to 50000").toBe(50_000);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: "bad" }));
		expect(loadConfig(paths).cloneInlineTokenLimit, "a non-numeric setting should fall back to 50000").toBe(50_000);
		void join;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("role-switch distillation: a new root branch fully drops the old conversation/tools/thinking while keeping 100% of historical billing, and supports over-threshold compaction and a zero-knowledge reset", async () => {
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
					content: [{ type: "text", text: "architecture conclusion: src/core.ts handles core init and returns 42." }],
					usage: { input: 500, output: 150, cacheRead: 9000, cacheWrite: 0, totalTokens: 9650, cost: { input: 0.004, output: 0.01, cacheRead: 0.006, cacheWrite: 0, total: 0.02 } },
					timestamp: 5,
				},
			},
		];
		writeFileSync(file1, `${entries1.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const beforeBilling1 = sumUsage(__load6.parseSessionJsonlEntries(file1));

		const k1 = distillRoleSwitchSessionFile(file1, {
			sourceName: "w1",
			sourceCodename: "Yan",
			sourceRole: "worker",
			targetName: "w1",
			targetCodename: "Yan",
			targetRole: "manager",
		});
		expect(k1 && !k1.empty && !k1.needsCompaction, `a normal-size role switch should yield a pass-through seed: ${JSON.stringify(k1)}`).toBeTruthy();

		const mgr1 = SessionManager.open(file1, dir, dir);
		const ctx1 = mgr1.buildSessionContext();
		expect(ctx1.messages.length, `the active branch should hold only 1 distilled seed message, got ${ctx1.messages.length}`).toBe(1);
		const seedMsg = ctx1.messages[0] as unknown as { role?: string; customType?: string; content?: unknown };
		const seedText = messageContent(seedMsg);
		expect(seedMsg!.role === "custom" &&
			seedMsg!.customType === CLONE_SEED_TYPE &&
			seedText.includes("role-switch snapshot") &&
			seedText.includes("coreInit") &&
			seedText.includes("src/core.ts handles core init") &&
			!seedText.includes("SECRET_OLD_USER_PROMPT") &&
			!seedText.includes("PRIVATE_THINKING_SHOULD_VANISH") &&
			!seedText.includes("BASH_OUTPUT_MUST_NOT_LEAK") &&
			!seedText.includes("[STEWARD ACTIVE]"), `the distilled seed content is malformed: ${seedText}`).toBeTruthy();
		const afterBilling1 = sumUsage(mgr1.getEntries());
		expect(afterBilling1.input === beforeBilling1.input &&
			afterBilling1.output === beforeBilling1.output &&
			afterBilling1.cacheRead === beforeBilling1.cacheRead &&
			Math.abs(afterBilling1.cost - beforeBilling1.cost) < 1e-9, `historical billing must be kept 100%: before=${JSON.stringify(beforeBilling1)} after=${JSON.stringify(afterBilling1)}`).toBeTruthy();

// 1b) Chained second switch (manager -> worker): must reuse the core knowledge inside the previous distill seed, not be truncated by head text, and still preserve 100% of historical billing
		const k1b = distillRoleSwitchSessionFile(file1, {
			sourceName: "w1",
			sourceCodename: "Yan",
			sourceRole: "manager",
			targetName: "w1",
			targetCodename: "Yan",
			targetRole: "worker",
		});
		expect(k1b && !k1b.empty, "a chained second role switch should not lose existing distilled knowledge").toBeTruthy();
		const mgr1b = SessionManager.open(file1, dir, dir);
		const ctx1b = mgr1b.buildSessionContext();
		expect(ctx1b.messages.length === 1 &&
			messageContent(ctx1b.messages[0]).includes("coreInit") &&
			messageContent(ctx1b.messages[0]).includes("manager → worker"), `a chained second switch should keep upstream core knowledge: ${messageContent(ctx1b.messages[0])}`).toBeTruthy();
		const afterBilling1b = sumUsage(mgr1b.getEntries());
		expect(afterBilling1b.input === beforeBilling1.input &&
			Math.abs(afterBilling1b.cost - beforeBilling1.cost) < 1e-9, "after a chained second switch the historical billing must still be kept 100%").toBeTruthy();

// 2) A pure chit-chat session with no read-only research/conclusion: after distillation the active context is fully cleared (0 messages) while historical billing is still 100% preserved
		const file2 = join(dir, "w2.jsonl");
		const entries2 = [
			{ type: "session", version: 3, id: "sess-w2", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "just chatting", timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 250, cost: { input: 0.002, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.005 } },
					timestamp: 2,
				},
			},
		];
		writeFileSync(file2, `${entries2.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const k2 = distillRoleSwitchSessionFile(file2, {
			sourceName: "w2",
			sourceCodename: "Bo",
			sourceRole: "worker",
			targetName: "w2",
			targetCodename: "Bo",
			targetRole: "manager",
		});
		expect(k2 && k2.empty, "without valid read-only research or conclusions it should return empty").toBeTruthy();
		const raw2 = asEntries(file2);
		expect(raw2.at(-1)?.customType === ROLE_RESET_TYPE && raw2.at(-1)?.parentId === null, "a zero-knowledge reset should append a role-reset entry with parentId:null").toBeTruthy();
		const mgr2 = SessionManager.open(file2, dir, dir);
		expect(mgr2.buildSessionContext().messages.length, `after a zero-knowledge reset the active branch should hold 0 messages, got ${mgr2.buildSessionContext().messages.length}`).toBe(0);
		const billing2 = sumUsage(mgr2.getEntries());
		expect(billing2.input === 200 && billing2.output === 50 && Math.abs(billing2.cost - 0.005) < 1e-9, `a zero-knowledge reset must keep historical billing: ${JSON.stringify(billing2)}`).toBeTruthy();

// 3) Above the custom threshold: generates a pending mark with preserveHistory=true; once finalized it only appends a new root, keeps billing, and clears the pending mark
		const file3 = join(dir, "w3.jsonl");
		const bigBody = "export const BIG = '" + "x".repeat(6000) + "';";
		const entries3 = [
			{ type: "session", version: 3, id: "sess-w3", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "read a large file", timestamp: 1 } },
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
			{ sourceName: "w3", sourceCodename: "Cy", sourceRole: "manager", targetName: "w3", targetCodename: "Cy", targetRole: "worker" },
			{ inlineTokenLimit: 1_000 },
		);
		expect(k3 && k3.needsCompaction, "crossing the custom threshold of 1000 should trigger needsCompaction").toBeTruthy();
		const pending = readPendingCloneCompaction(file3);
		expect(pending && pending!.preserveHistory === true && pending!.meta.mode === "role_switch", `when the old branch holds history, the compaction marker on the new root branch must read back: ${JSON.stringify(pending)}`).toBeTruthy();
		const compactedSeed = buildCompactedCloneSeed("compacted conclusion: src/big.ts defines the BIG constant.", pending!.meta, pending!.overflowPaths);
		finalizeCloneSeedSessionFile(file3, dir, compactedSeed, pending!.meta, {
			compacted: true,
			estimatedTokens: pending!.estimatedTokens,
			preserveHistory: pending!.preserveHistory,
		});
		expect(readPendingCloneCompaction(file3), "after finalizing the pending marker should disappear from the new active branch").toBe(undefined);
		const mgr3 = SessionManager.open(file3, dir, dir);
		const ctx3 = mgr3.buildSessionContext();
		expect(ctx3.messages.length === 1 && messageContent(ctx3.messages[0]).includes("compacted conclusion: src/big.ts"), "after finalizing the active branch should hold only the compacted seed").toBeTruthy();
		const billing3 = sumUsage(mgr3.getEntries());
		expect(billing3.input === 3000 && Math.abs(billing3.cost - 0.041) < 1e-9, `after finalizing, historical billing must still be kept 100%: ${JSON.stringify(billing3)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cross-role distillation on org changes: department creation promotes and manager replacement demotes both distill the old session, a same-role move does not, and a running member defers via pendingRoleDistill", async () => {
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
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	};

	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "LinZhou", role: "worker", department: "" },
		{ name: "w2", codename: "Yan", role: "worker", department: "" },
		{ name: "w3", codename: "ChenYu", role: "worker", department: "" },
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
		const created = await rt.createDepartment("dev", "w1", { members: ["w2"] });
		expect(created.ok, `creating the department should succeed: ${created.message}`).toBeTruthy();
		const w1Call = rebindCalls.find((c) => c.name === "w1");
		const w2Call = rebindCalls.find((c) => c.name === "w2");
		expect(w1Call?.distill?.fromRole === "worker" && w1Call?.distill?.toRole === "manager", `w1 should carry cross-role distillation params: ${JSON.stringify(w1Call)}`).toBeTruthy();
		expect(w2Call && w2Call.distill === undefined, `a same-role move (w2) should not trigger distillation: ${JSON.stringify(w2Call)}`).toBeTruthy();

		const w1Mgr = SessionManager.open(team.members.w1!.sessionFile, dir, dir);
		expect(w1Mgr.buildSessionContext().messages.length === 1 &&
			firstMessage(w1Mgr.buildSessionContext()).customType === CLONE_SEED_TYPE &&
			messageContent(firstMessage(w1Mgr.buildSessionContext())).includes("export const W1 = 1;") &&
			!messageContent(firstMessage(w1Mgr.buildSessionContext())).includes("OLD_W1_CHAT"), "after w1 is promoted the active context should be distilled to a clean seed").toBeTruthy();
		expect(asUsageEntries(w1Mgr.getEntries()).some((e) => e.type === "message" && e.message?.usage?.cost?.total === 0.05), "after w1 is promoted every historical billing entry must be kept").toBeTruthy();
		const w2Mgr = SessionManager.open(team.members.w2!.sessionFile, dir, dir);
		expect(w2Mgr.buildSessionContext().messages.length, `a same-role w2 should not have its conversation cleared, got ${w2Mgr.buildSessionContext().messages.length}`).toBe(3);

// 2) Manager swap: assume w3 is running and w1 (manager -> worker) is idle
// w1 must be distilled immediately (manager -> worker); a running w3 must not interrupt its turn and is registered via markRoleDirty for later distillation
		rt.tracker.observe("w3", { kind: "agent_start" });
		const appointed = await rt.appointManager("dev", "w3");
		expect(appointed.ok, `replacing the manager should succeed: ${appointed.message}`).toBeTruthy();
		const w1Demote = rebindCalls.filter((c) => c.name === "w1").at(-1);
		expect(w1Demote?.distill?.fromRole === "manager" && w1Demote?.distill?.toRole === "worker", `the demoted manager w1 should trigger manager->worker distillation: ${JSON.stringify(w1Demote)}`).toBeTruthy();
		const w3Dirty = dirtyCalls.find((c) => c.name === "w3");
		expect(w3Dirty?.distill?.fromRole === "worker" && w3Dirty?.distill?.toRole === "manager", `a running member w3 should defer distillation via markRoleDirty: ${JSON.stringify(w3Dirty)}`).toBeTruthy();
// w3 has not switched branches mid-run, so its original session stays untouched without interruption
		const w3Mgr = SessionManager.open(team.members.w3!.sessionFile, dir, dir);
		expect(w3Mgr.buildSessionContext().messages.length, "a running member must not have its session file rewritten mid-turn").toBe(3);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("memberCompaction: defaults to bili on with a 70% native-compaction cap, supports three-layer merge, bili off, an absolute cap and Pi shouldCompact interplay", async () => {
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
			DEFAULT_CONFIG.memberCompaction.maxTokens === undefined, `the default memberCompaction should be { bili: true, triggerRatio: 0.7 }: ${JSON.stringify(DEFAULT_CONFIG.memberCompaction)}`).toBeTruthy();
		const defLoaded = loadConfig(paths);
		expect(defLoaded.memberCompaction.bili === true && defLoaded.memberCompaction.triggerRatio === 0.7, "when unset the defaults should be kept").toBeTruthy();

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
			merged.memberCompaction.maxTokens === undefined, `the merged result should keep the global bili=false, take the project triggerRatio=0.8 and clear maxTokens: ${JSON.stringify(merged.memberCompaction)}`).toBeTruthy();

// Check that loadConfigForHost tolerates illegal project-level values (without clobbering valid values from the layer below)
		writeFileSync(paths.config, JSON.stringify({
			memberCompaction: { bili: "nope", triggerRatio: 1.5, maxTokens: 500 },
		}));
		const loadedHost = loadConfigForHost(paths, globalConfigFile);
		expect(loadedHost.config.memberCompaction.bili === false &&
			loadedHost.config.memberCompaction.triggerRatio === 0.65 &&
			loadedHost.config.memberCompaction.maxTokens === 140_000, `an invalid override must not break the valid global config: ${JSON.stringify(loadedHost.config.memberCompaction)}`).toBeTruthy();

// triggerRatio=0 explicitly disables the ratio cap
		const disabled = pickConfig({ memberCompaction: { triggerRatio: 0 } }, paths.config);
		expect(disabled.memberCompaction.triggerRatio, "triggerRatio=0 should legitimately disable the ratio cap").toBe(0);
		expect(normalizeMemberCompaction(undefined).triggerRatio === 0.7 && normalizeMemberCompaction(undefined).bili === true, "the protocol-layer default normalization should agree").toBeTruthy();

// 3) computeCompactionReserveTokens aligns exactly with Pi's native shouldCompact
// 200k window + 70% → trigger at 140k → reserveTokens = 60k
		const r200 = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0.7 });
		expect(r200, `70% of a 200k window should convert to reserveTokens=60000, got ${r200}`).toBe(60_000);
		expect(!shouldCompact(140_000, 200_000, { enabled: true, reserveTokens: r200, keepRecentTokens: 20_000 }), "the 140k boundary should not trigger yet").toBeTruthy();
		expect(shouldCompact(140_001, 200_000, { enabled: true, reserveTokens: r200, keepRecentTokens: 20_000 }), "over 140k should trigger Pi native compaction immediately").toBeTruthy();

// 1M window + 70% + maxTokens=140k → the tighter 140k cap wins (reserveTokens = 860k)
		const r1mCap = computeCompactionReserveTokens(1_000_000, 16_384, 20_000, { triggerRatio: 0.7, maxTokens: 140_000 });
		expect(r1mCap, `a 1M window with maxTokens=140k should convert to reserveTokens=860000, got ${r1mCap}`).toBe(860_000);
		expect(shouldCompact(140_001, 1_000_000, { enabled: true, reserveTokens: r1mCap, keepRecentTokens: 20_000 }), "a 1M window over maxTokens should trigger compaction").toBeTruthy();

// When the user already configured something tighter in Pi settings.json (e.g. reserveTokens=80k → trigger at 120k), it must not be loosened
		const rTight = computeCompactionReserveTokens(200_000, 80_000, 20_000, { triggerRatio: 0.7 });
		expect(rTight, `a tighter user-set Pi reserveTokens must not be relaxed, got ${rTight}`).toBe(80_000);

// With triggerRatio=0 and no maxTokens, Pi's original reserveTokens is kept entirely
		const rOff = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0 });
		expect(rOff, `with the ratio cap disabled baseReserveTokens should be returned as-is, got ${rOff}`).toBe(16_384);

// A tiny maxTokens below keepRecentTokens + 4000 falls back to a safe floor, preventing a compaction dead loop
		const rFloor = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0.7, maxTokens: 10_000 });
		expect(rFloor, `it should floor at keepRecentTokens+4000=24000 to prevent a loop (reserve=176000), got ${rFloor}`).toBe(176_000);

// 4) isBiliExtension detection (path match, signature-tool match, ordinary extensions untouched)
		expect(isBiliExtension({ resolvedPath: "/home/u/.pi/agent/extensions/billion-context/index.ts" }), "the standard directory name should match bili").toBeTruthy();
		expect(isBiliExtension({ resolvedPath: "/custom/my-ctx.js", tools: new Map([["compress", {}], ["search_context", {}]]) }), "the characteristic tool set should match bili").toBeTruthy();
		expect(isBiliExtension({ resolvedPath: "/custom/acp.js", tools: new Map([["acp_status", {}]]) }), "acp_status should match bili").toBeTruthy();
		expect(!isBiliExtension({ resolvedPath: "/home/u/.pi/agent/extensions/other/index.ts", tools: new Map([["read", {}]]) }), "an ordinary extension must not be mistaken for bili").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("team/clone-seed seed-header stripping: both legacy Chinese and new English headers are stripped while the steward-handover machine prefix is kept", () => {
	const meta = {
		sourceName: "w1",
		sourceCodename: "Yan",
		sourceRole: "manager" as const,
		targetName: "w1",
		targetCodename: "Yan",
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
	expect(zh.seedText.includes("ZH_INHERITED_CORE"), "core content after the Chinese header must be kept").toBeTruthy();
	expect(zh.seedText.includes("[steward-handover h-42]"), "the machine prefix [steward-handover <id>] is never stripped").toBeTruthy();
	expect(!zh.seedText.includes("[steward 继承认知快照"), "the legacy Chinese seed header should be stripped").toBeTruthy();
	expect(!zh.seedText.includes("说明：仅继承事实。") && !zh.seedText.includes("【独立审查要求】"), "the legacy Chinese note/review headers should be stripped").toBeTruthy();

	const en = __load6.extractCloneKnowledge(
		build([
			"[steward role-switch snapshot · Yan(manager → worker)]",
			"Note: inherited facts only.",
			"[Independent review requirement] verify everything yourself.",
		], "EN_INHERITED_CORE"),
		meta,
	);
	expect(en.seedText.includes("EN_INHERITED_CORE"), "core content after the English header must be kept").toBeTruthy();
	expect(en.seedText.includes("[steward-handover h-42]"), "the machine prefix [steward-handover <id>] is never stripped").toBeTruthy();
	expect(!en.seedText.includes("· Yan(manager → worker)]"), "the English role-switch seed header should be stripped").toBeTruthy();
	expect(!en.seedText.includes("Note: inherited facts only.") && !en.seedText.includes("[Independent review requirement]"), "the English Note/review headers should be stripped").toBeTruthy();
});
