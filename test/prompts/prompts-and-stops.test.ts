import { expect, it } from "vitest";
import * as __load3 from "../../src/extension/ordon.ts";
import { runOrdonCommand } from "../../src/index.ts";
import * as __load5 from "../../src/project/paths.ts";
import { ordonPaths } from "../../src/project/paths.ts";
import {
	BOSS_PROMPT,
	applyDirectSpanThreshold,
	buildBossPrompt,
} from "../../src/prompts/boss.ts";
import * as __load1 from "../../src/prompts/roles.ts";
import { ROLE_PROMPTS, rolePrompt } from "../../src/prompts/roles.ts";
import * as hostModule from "../../src/rack/host.ts";
import * as __load0 from "../../src/team/team.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.ts";
import { createPlanTool } from "../../src/tools/boss/plan.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.ts";
import { createMemberPlanTool } from "../../src/tools/member/plan.ts";
import * as __load4 from "../../src/workflow/inject.ts";
import * as __load2 from "../../src/workflow/report.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";
import { hireApproved } from "../helpers/team-factory.ts";
import type { Member, Team } from "../../src/team/types.ts";

// Kept in step with KEY_EN_RE at src/workflow/report.ts:361, used to check template headers stay inside the whitelist.
const KEY_EN_RE =
	/^(?:summary|conclusion|results?|verdict|changes|changed\s+files|modified|files|verification|verified|tests?|risks?|assumptions?|plan|blockers?|next\s+steps?)\s*:/i;

// The old script's Promise.withResolvers needs lib es2024, so the test side hand-writes an equivalent.
const deferred = <T = void>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";

// ---------------------------------------------------------------- prompts: unified role prompt plus optional project supplement
it("prompts: boss built-in prompt focuses on team control; optional custom boss.md only supplements and never overrides built-in rules", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-prompt-boss-"));
	const paths = ordonPaths(dir);
	const baseline = buildBossPrompt(paths);
	expect(baseline, "without a custom boss.md it should return the unified BOSS_PROMPT directly, with no extra default persona section").toBe(BOSS_PROMPT);
	expect(baseline.includes("create_wf") && baseline.includes("update_wf") && baseline.includes("`plan`"), "default boss prompt should contain the core control primitives").toBeTruthy();

	mkdirSync(paths.agents, { recursive: true });
	writeFileSync(join(paths.agents, "boss.md"), "Speak like an old sea captain: brief and decisive.", "utf8");
	const custom = buildBossPrompt(paths);
	expect(custom.startsWith(BOSS_PROMPT), "custom boss.md must not override the built-in prompt").toBeTruthy();
	expect(custom.includes("Speak like an old sea captain: brief and decisive."), "custom boss.md should take effect as a supplement").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("prompts: members use the unified role prompt, appending a supplement only when agents/<role|name>.md exists and never duplicating it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-prompt-role-"));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);

	const def = rolePrompt(team, team.members["w1"]!, paths);
	const departmentLine = 'You are a member of the "core" department.\n';
	expect(def.startsWith(departmentLine), "member prompt should state the department on its first line").toBeTruthy();
	expect(def.includes("## Speaking Style (Hard Requirement)"), "should contain the shared member discipline").toBeTruthy();
	expect(def.includes(ROLE_PROMPTS.worker), "should contain the unified worker role prompt").toBeTruthy();
	expect(!def.includes("## Role Addendum") && !def.includes("## Member Addendum"), "no empty supplement section should be assembled without custom files").toBeTruthy();
	expect(def, "worker prompt must expand all template placeholders").not.toMatch(/\{\{(?:leadRolePrompt|rolePrompt|identity)\}\}/);

	// Manager prompt leads directly with department-manager identity and authority sections before shared member discipline (never "You are a member of ...").
	hireMembers(team, paths, [{ name: "m1", codename: "Ada", role: "manager", department: "core" }]);
	const mgrPrompt = rolePrompt(team, team.members["m1"]!, paths);
	expect(mgrPrompt.startsWith('You are the manager of the "core" department, answering to your superior:'), `manager prompt should lead with manager identity:\n${mgrPrompt.slice(0, 160)}`).toBe(true);
	expect(mgrPrompt).toContain("build and steer direct echelons");
	expect(mgrPrompt).toContain("Department lifecycle");
	expect(mgrPrompt, "manager prompt must not duplicate a generic member opening").not.toContain('You are a member of the "core" department.');
	expect(mgrPrompt, "manager prompt must expand all template placeholders").not.toMatch(/\{\{(?:leadRolePrompt|rolePrompt|identity)\}\}/);
	const authIdx = mgrPrompt.indexOf("## 1. Role and Organization");
	const isoIdx = mgrPrompt.indexOf("## 2. Workflows and Execution");
	const ctxIdx = mgrPrompt.indexOf("## Context Authority and Boundaries");
	const collabIdx = mgrPrompt.indexOf("## Collaboration Tool Discipline");
	expect(authIdx).toBeGreaterThan(0);
	expect(isoIdx).toBeGreaterThan(authIdx);
	expect(ctxIdx).toBeGreaterThan(isoIdx);
	expect(collabIdx).toBeGreaterThan(ctxIdx);

	mkdirSync(paths.agents, { recursive: true });
	writeFileSync(join(paths.agents, "worker.md"), "Prefers small incremental commits and writing assertions first.", "utf8");
	writeFileSync(join(paths.agents, "w1.md"), "Good at diagnosing TypeScript type and build issues.", "utf8");

	const layered = rolePrompt(team, team.members["w1"]!, paths);
	expect(layered.startsWith(departmentLine), "custom supplements should come after the department identity").toBeTruthy();
	expect(layered.includes(ROLE_PROMPTS.worker), "custom role supplements must not override the built-in role prompt").toBeTruthy();
	expect(layered.includes("Prefers small incremental commits and writing assertions first."), "should append the role supplement file worker.md").toBeTruthy();
	expect(layered.includes("Good at diagnosing TypeScript type and build issues."), "should append the member supplement file w1.md").toBeTruthy();

	const sameName = rolePrompt(team, { ...(team.members["w1"] as Member), name: "worker", codename: "Tess" }, paths);
	const matches = sameName.match(/Prefers small incremental commits and writing assertions first./g) ?? [];
	expect(matches.length, `member name equal to its role must not append the same file twice, got ${matches.length}`).toBe(1);

	// Compatible with old / hand-edited team.json: when a member name happens to equal another built-in role or boss (case variants included), that role's supplement must not be loaded as the member's
	writeFileSync(join(paths.agents, "boss.md"), "This is the boss supplement; it must not leak into ordinary members.", "utf8");
	writeFileSync(join(paths.agents, "reviewer.md"), "This is the reviewer role supplement.", "utf8");
	const crossRole = rolePrompt(team, { ...(team.members["w1"] as Member), name: "reviewer", codename: "Audrey" }, paths);
	expect(!crossRole.includes("This is the reviewer role supplement.") && !crossRole.includes("## Member Addendum"), `worker member named reviewer must not read reviewer.md: ${crossRole}`).toBeTruthy();
	const crossBoss = rolePrompt(team, { ...(team.members["w1"] as Member), name: "Boss", codename: "Chief" }, paths);
	expect(!crossBoss.includes("This is the boss supplement") && !crossBoss.includes("## Member Addendum"), `member named Boss (including case variants) must not read boss.md: ${crossBoss}`).toBeTruthy();

	// The write guard and hire validation must likewise reject reserved role names and boss case variants, so shared role/boss prompts cannot be overwritten
	const { validateHireMembers } = __load0;
	const { writeMemberPersona } = __load1;
	for (const reserved of ["boss", "Boss", "reviewer", "Manager", "worker", "explorer", "Explorer"]) {
		let hireRejected = false;
		try {
			validateHireMembers(team, paths, [{ name: reserved, codename: `test-${reserved}`, role: "worker" }]);
		} catch {
			hireRejected = true;
		}
		expect(hireRejected, `validateHireMembers must reject reserved name ${reserved}`).toBeTruthy();

		let writeRejected = false;
		let writeMessage = "";
		try {
			writeMemberPersona(paths, reserved, "malicious overwrite");
		} catch (error) {
			writeRejected = true;
			writeMessage = (error as Error).message;
		}
		expect(writeRejected, `writeMemberPersona must reject overwriting the reserved file ${reserved}`).toBeTruthy();
		// The refusal must be self-describing and carry the attempted name, not just throw any error.
		expect(writeMessage.includes("Refused to write a reserved role prompt file") && writeMessage.includes(reserved), `refusal reason must be readable and echo the reserved name: ${writeMessage}`).toBeTruthy();
	}
	expect(readFileSync(join(paths.agents, "boss.md"), "utf8").includes("This is the boss supplement"), "boss.md must not be overwritten").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("prompts: all roles and boss templates have no leftover placeholders; key delivery headers and receipt-summary rules align", async () => {
	const { summarizeReceipt } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "ordon-prompt-all-"));
	try {
		const paths = ordonPaths(dir);
		const boss = buildBossPrompt(paths);
		expect(!/\{\{[^}]+\}\}/.test(boss), "boss prompt should contain no unexpanded placeholders").toBeTruthy();
		for (const keyword of ["create_wf", "update_wf", "`plan`", "`wait`", "wt/<wfId>", "finish_wf"]) {
			expect(boss.includes(keyword), `boss control prompt should include key collaboration convention: ${keyword}`).toBeTruthy();
		}

		// Resident org axioms live directly in the boss and manager prompts (no separate one-shot staffing templates).
		for (const keyword of [
			"Team structure",
			"Reuse seated capacity before hiring",
			"standing functional department",
		]) {
			expect(boss.includes(keyword), `boss prompt should permanently include org axiom: ${keyword}`).toBeTruthy();
		}
		expect(boss).not.toContain("Span of control");
		expect(boss).not.toContain("8+ direct reports");

		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "r1", codename: "Riley", role: "reviewer", department: "core" },
			{ name: "e1", codename: "Echo", role: "explorer", department: "core" },
		]);
		for (const name of ["m1", "w1", "r1", "e1"]) {
			const prompt = rolePrompt(team, team.members[name]!, paths);
			expect(!/\{\{[^}]+\}\}/.test(prompt), `${name} prompt should contain no unexpanded placeholders`).toBeTruthy();
			expect(prompt.includes("[ORDON ACTIVE]"), `${name} prompt should explain the dynamic [ORDON ACTIVE] state block`).toBeTruthy();
			expect(prompt.includes('kind: "progress"'), `${name} prompt should stress proactive progress reporting on milestones`).toBeTruthy();
			expect(prompt.includes("deliver"), `${name} prompt should explain the deliver submission/acceptance flow`).toBeTruthy();
			expect(!prompt.includes('kind: "done"') && !prompt.includes('kind="done"'), `${name} prompt must not instruct calling retired report(kind="done")`).toBeTruthy();
			expect(prompt.includes("`summary`"), `${name} prompt should state that summary is required`).toBeTruthy();
			expect(prompt.includes("`reworkResponse`"), `${name} prompt should state that reworkResponse applies on v2+`).toBeTruthy();
			expect(prompt.includes("see the `deliver` schema for optional fields"), `${name} prompt should defer optional deliver fields to the deliver schema`).toBeTruthy();
			const deliverProps = Object.keys(
				(createDeliverTool(1, team.members[name]!.role, () => true).parameters as { properties: Record<string, unknown> }).properties,
			);
			for (const field of ["summary", "rootCause", "reworkResponse", "changes", "verification", "risks", "approach", "verdict"]) {
				expect(deliverProps, `deliver schema must own field ${field}`).toContain(field);
			}
			// Narrowing evidence: the four keys with no template basis must not return to the whitelist (otherwise any noisy `Evidence:` line could grab the summary budget).
			for (const h of ["Findings", "Evidence", "Approach", "Open questions"]) {
				expect(KEY_EN_RE.test(`${h}:`), `key "${h}:" with no template basis should not match KEY_EN_RE`).toBe(false);
			}
			const sample = [
				"Summary: sample content-Summary",
				"Changes: sample content-Changes",
				"Verification: sample content-Verification",
				...Array.from({ length: 30 }, (_, i) => `detail line ${i}: ${"a".repeat(25)}`),
			].join("\n");
			const summary = summarizeReceipt(sample, undefined, `t-${name}`, `t-${name}.md`, 300);
			for (const h of ["Summary", "Changes", "Verification"]) {
				expect(summary.includes(`sample content-${h}`), `${name} key "${h}:" should be extracted precisely by summarizeReceipt: ${summary}`).toBeTruthy();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("prompts: backtick-wrapped keys in templates (`Summary:`) are also extracted end-to-end by summarizeReceipt (P2-f)", () => {
	const { summarizeReceipt } = __load2;
	// In the delivery template the key is written as `` `Summary:` ``: with backticks left unstripped the old implementation only removed bold/italic, so end-to-end extraction missed entirely.
	const headers = ["Summary", "Changes", "Verification", "Risks", "Assumptions"];
	const noise = Array.from({ length: 30 }, (_, i) => `verbose trace line ${i}: ${"x".repeat(25)}`);
	const sample = [
		...headers.map((h) => `- \`${h}:\` sample content-${h}`),
		...noise,
	].join("\n");
	const summary = summarizeReceipt(sample, undefined, "t-backtick-keys", "t-backtick-keys.md", 300);
	for (const h of headers) {
		expect(summary.includes(`sample content-${h}`), `backtick key "\`${h}:\`" should be extracted precisely: ${summary}`).toBeTruthy();
	}
	expect(!summary.includes("verbose trace line"), `non-key noise lines should not crowd out the summary: ${summary}`).toBeTruthy();
	// The existing KEY_EN_RE whitelist assertion is unchanged: five template keys still match once decorations are removed.
	for (const h of headers) expect(KEY_EN_RE.test(`${h}:`), `template key "${h}:" should still be in the KEY_EN_RE whitelist`).toBeTruthy();
});

it("prompts: hiring with a persona persists it to agents/<name>.md and writes it into the member prompt; writes are atomic and read failures fall back to defaults", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-prompt-hire-"));
	const runtime = new OrdonRuntime({
		cwd: dir,
				deliverToBoss: () => {},
		onChange: () => {},
	});
	const bound: Array<{ name: string; role: string; prompt: string }> = [];
	const origBindRole = runtime.pool.bindRole.bind(runtime.pool);
	runtime.pool.bindRole = ((name: string, role: string, prompt: string, identity?: unknown) => {
		bound.push({ name, role, prompt });
		origBindRole(name, role, prompt, identity as never);
	}) as unknown as typeof runtime.pool.bindRole;
	const res = await hireApproved(runtime, [
		{ name: "r1", codename: "Riley", role: "reviewer", department: "", persona: "Focus on concurrency races and missed error handling." },
	]);
	expect(res.ok, `hire should succeed: ${res.message}`).toBeTruthy();
	const file = join(runtime.paths.agents, "r1.md");
	expect(existsSync(file), "persona should be persisted to .pi/ordon/agents/r1.md").toBeTruthy();
	expect(readFileSync(file, "utf8").trim(), "persisted content should match the supplied persona").toBe("Focus on concurrency races and missed error handling.");
	const entry = bound.find((b) => b.name === "r1");
	expect(entry && entry.prompt.includes("Focus on concurrency races and missed error handling."), "the prompt passed to bindRole should carry the member persona").toBeTruthy();

	// Atomic write: rename swaps the directory entry, so the old inode is still in use until the swap and the inode must change afterwards;
	// a plain writeFileSync truncates the same inode in place, so this assertion was red before the fix.
	const { writeMemberPersona } = __load1;
	const inoBefore = statSync(file).ino;
	writeMemberPersona(runtime.paths, "r1", "updated persona");
	expect(readFileSync(file, "utf8"), "atomic replacement should expose the complete new persona").toBe("updated persona\n");
	expect(statSync(file).ino, "member persona should swap to a new inode via tmp+rename rather than overwrite in place").not.toBe(inoBefore);
	// A new inode takes 0o644 by umask by default: a persona the user tightened to 0o600 must not be silently widened when overwritten (R-15).
	chmodSync(file, 0o600);
	writeMemberPersona(runtime.paths, "r1", "persona updated again");
	expect(readFileSync(file, "utf8"), "the persona should still write back after permissions were tightened").toBe("persona updated again\n");
	expect((statSync(file).mode & 0o777), `an existing 0o600 persona must stay 0o600 after write, got ${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o600);

	// When the supplement file becomes a directory or fails to read, it must be ignored gracefully and fall back to the built-in prompt, never breaking per-turn prompt assembly.
	const unreadableTeam = loadTeam(runtime.paths);
	rmSync(file);
	mkdirSync(file);
	mkdirSync(join(runtime.paths.agents, "reviewer.md"));
	mkdirSync(join(runtime.paths.agents, "boss.md"));
	expect(buildBossPrompt(runtime.paths), "buildBossPrompt should fall back to the built-in boss prompt when boss.md cannot be read").toBe(BOSS_PROMPT);
	const fallback = rolePrompt(unreadableTeam, unreadableTeam.members["r1"]!, runtime.paths);
	expect(fallback.includes(ROLE_PROMPTS.reviewer) && !fallback.includes("## Role Addendum"), "role/member supplement read failures should fall back to the built-in role prompt").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("request ownership: conclusions for the same request id return to their respective initiators", async () => {
	const { dir, paths, team } = freshProject("request-owner");
	hireMembers(team, paths, [
		{ name: "m1", role: "manager", department: "one" },
		{ name: "m2", role: "manager", department: "two" },
	]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const replies: Array<{ name: string; text: string }> = [];
	runtime.pool.insert = (async (name: string, text: string) => {
		replies.push({ name, text });
		return "";
	}) as unknown as typeof runtime.pool.insert;
	runtime.createWf = ((actor: string) =>
		Promise.resolve({ ok: true, wfId: `${actor}-wf`, message: `Created workflow ${actor}-wf` })) as unknown as typeof runtime.createWf;
	try {
		runtime.start();
		const handler = runtime.pool.eventHandlers[0]!;
		handler("m1", { kind: "create_wf", requestId: "same-id", target: "m2", goal: "first item", generation: 1 });
		handler("m2", { kind: "create_wf", requestId: "same-id", target: "m1", goal: "second item", generation: 1 });
		await new Promise((resolve) => setImmediate(resolve));
		expect(replies.length, "each request should receive exactly one conclusion").toBe(2);
		expect(replies.some(({ name, text }) => name === "m1" && text.includes("m1-wf")), "m1 should receive its own conclusion").toBeTruthy();
		expect(replies.some(({ name, text }) => name === "m2" && text.includes("m2-wf")), "m2 should receive its own conclusion").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("fire: a late task settlement writes no report and sends no receipt", async () => {
	const { dir, paths, team } = freshProject("late-receipt");
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: (text) => {
		receipts.push(text);
		} });
	const running = deferred();
	const settled = deferred<{ status: string; text: string }>();
	runtime.pool.runTask = (async () => {
		running.resolve();
		return settled.promise;
	}) as unknown as typeof runtime.pool.runTask;
	runtime.pool.abort = (async () => {
		settled.resolve({ status: "done", text: "stale result" });
		await new Promise((resolve) => setImmediate(resolve));
	}) as unknown as typeof runtime.pool.abort;
	try {
		const task = await runtime.talk("w1", "one task");
		await running.promise;
		expect((await runtime.fire(["w1"])).ok, "fire should complete").toBeTruthy();
		expect(!existsSync(task.reportPath) && receipts.length === 0, "a late reply after fire must not be persisted or delivered").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: cancel running and queued tasks by member or everyone, keeping sessions", async () => {
	const { dir, paths, team } = freshProject("stop-members");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "" },
		{ name: "w2", codename: "Sam", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const stripTiming = (t: Team) => ({
		...t,
		revision: undefined,
		members: Object.fromEntries(
			Object.entries(t.members).map(([k, v]) => [k, { ...v, totalActiveMs: undefined }]),
		),
	});
	const roster = JSON.stringify(stripTiming(loadTeam(paths)));
	const receipts: string[] = [];
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: (text) => {
		receipts.push(text);
		} });
	const aborts: string[] = [];
	const running = new Map<string, AbortSignal>();
	const notices: Array<{ text: string; level: string }> = [];
	let newTask = false;
	runtime.pool.abort = (async (name: string) => {
		aborts.push(name);
	}) as unknown as typeof runtime.pool.abort;
	runtime.pool.runTask = ((name: string, _text: string, _timeout?: number, signal?: AbortSignal) => {
		if (newTask) return Promise.resolve({ status: "done", text: "rejoined successfully" });
		running.set(name, signal!);
		return new Promise((resolve) => {
			signal!.addEventListener("abort", () => resolve({ status: "done", text: "late reply" }), { once: true });
		});
	}) as unknown as typeof runtime.pool.runTask;
	const command = (args: string) =>
		runOrdonCommand(args, {
			runtime,
			ui: { enter() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text: string, level: string) => {
			notices.push({ text, level });
		} } },
		} as unknown as Parameters<typeof runOrdonCommand>[1]);
	try {
		runtime.start();
		runtime.focusOn("w1");
		const session = runtime.pool.sessionOf("w1");
		const stopped = await runtime.talk("w1", "running job");
		const queued = await runtime.talk("w1", "queued job");
		const other = await runtime.talk("w2", "another member's running job");
		await new Promise((resolve) => setImmediate(resolve));
		await command("stop Alex");
		expect(aborts.join(",") === "w1" && running.get("w1")?.aborted, "stop by codename should only stop the matching member").toBeTruthy();
		expect(!running.get("w2")?.aborted && runtime.focus === "w1", "other members and the current focus stay unchanged").toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, "should return to idle after stop").toBe("idle");
		await command("stop all");
		expect(running.get("w2")?.aborted && runtime.tracker.get("w2")?.state === "idle", "stop all should stop the remaining tasks").toBeTruthy();
		expect((await runtime.settlePending(1000)).abandoned.length, "queued tasks should be cancelled").toBe(0);
		expect([stopped, queued, other].every((task) => !existsSync(task.reportPath)) && receipts.length === 0, "cancelled tasks must not send late receipts").toBeTruthy();
		expect(notices.every(({ level }) => level === "info"), "a successful stop should confirm").toBeTruthy();
		expect(JSON.stringify(stripTiming(loadTeam(paths))) === roster && runtime.pool.sessionOf("w1") === session, "roster and session must be preserved").toBeTruthy();
		newTask = true;
		const next = await runtime.talk("w1", "take another task");
		await runtime.settlePending(1000);
		expect(readFileSync(next.reportPath, "utf8").includes("rejoined successfully"), "stopped members should be able to take work again").toBeTruthy();

		const pool = new hostModule.RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, ".sessions") });
		const connecting = deferred();
		let sent = false;
		pool.ensureMember = (async () => {
			await connecting.promise;
			return { send: async () => {
				sent = true;
				return {};
			} };
		}) as unknown as typeof pool.ensureMember;
		const followUp = pool.insert("w1", "notification waiting for connection").catch((error) => error);
		await pool.abort("w1");
		connecting.resolve();
		expect((await followUp) instanceof Error && !sent, "stop should cancel a notification waiting for connection").toBeTruthy();
		await pool.insert("w1", "new notification after stop");
		expect(sent, "new notifications should still be delivered").toBeTruthy();
		await pool.shutdownAndWait();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("prompts: boss keeps stable resident org axioms across /ordon start, /ordon <task>, and roster growth while empty-team guidance flows through tail [NOW]", async () => {
	const { default: install } = __load3;
	const { buildMemberState, buildOrdonState } = __load4;
	const dir = mkdtempSync(join(tmpdir(), "ordon-staffing-hook-"));
	const paths = ordonPaths(dir);
	type BeforeResult = { message?: { customType?: string; display?: boolean; content: string }; systemPrompt?: string };
	type BeforeEv = { messageType: string; prompt: string; systemPromptOptions: { sections: Record<string, string> } };
	type BeforeStart = (ev: BeforeEv, ctx: unknown) => Promise<BeforeResult | undefined>;
	type LifecycleHook = (ev: { reason: string }, ctx: unknown) => Promise<unknown>;
	const handlers = new Map<string, (...args: never[]) => unknown>();
	const commands = new Map<string, { handler: (arg: string, ctx: unknown) => Promise<unknown> }>();
	const sentUser: string[] = [];
	const pi = {
		on: (name: string, fn: (...args: never[]) => unknown) => handlers.set(name, fn),
		registerCommand: (
			name: string,
			def: { handler: (arg: string, ctx: unknown) => Promise<unknown> },
		) => commands.set(name, def),
		registerTool: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: (text: string) => sentUser.push(text),
		setActiveTools: () => {},
		getActiveTools: () => [],
	};
	install(pi as unknown as Parameters<typeof install>[0]);
	const ctx = {
		cwd: dir,
		hasUI: false,
		mode: "tui",
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			setTitle: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: {
			getSessionId: () => "sess-staffing",
			getEntries: () => [],
			getBranch: () => [],
		},
	};
	try {
		const sessionStart = handlers.get("session_start") as unknown as LifecycleHook;
		const sessionShutdown = handlers.get("session_shutdown") as unknown as LifecycleHook;
		const beforeStart = handlers.get("before_agent_start") as unknown as BeforeStart;
		const ordonCommand = commands.get("ordon")!;
		await sessionStart({ reason: "startup" }, ctx);

		// 1) /ordon start with no task: resident boss prompt already carries full org axioms; no side-channel message
		await ordonCommand.handler("start", ctx);
		const idleEv: BeforeEv = { messageType: "user", prompt: "[from user]\njust chatting", systemPromptOptions: { sections: {} } };
		const idleRes = await beforeStart(idleEv, ctx);
		expect(!idleRes?.message, `should not inject a separate staffing message: ${JSON.stringify(idleRes)}`).toBeTruthy();
		expect(idleEv.systemPromptOptions.sections["ordon-boss"]).toBe(BOSS_PROMPT);
		expect(idleEv.systemPromptOptions.sections["ordon-boss"]).not.toContain("Span of control");
		expect(idleEv.systemPromptOptions.sections["ordon-boss"]).toContain("Reuse seated capacity before hiring");

		// Empty-team state block includes [NOW] guidance even when entered via `/ordon start` (without an initial taskText)
		const emptyStartState = buildOrdonState({ team: loadTeam(paths), statuses: [] });
		expect(emptyStartState?.state).toContain("[ORDON ACTIVE team=0]");
		expect(emptyStartState?.state).toContain("[NOW]");
		expect(emptyStartState?.state).toContain("The team is currently empty");
		expect(emptyStartState?.state).toContain("one hire batch");

		// 2) Empty team + /ordon <task>: identical system prompt section (prefix-cache safe) and no hidden staffing message
		sentUser.length = 0;
		await ordonCommand.handler("fix a complex race condition", ctx);
		expect(sentUser.at(-1), `the user message bubble should stay clean: ${sentUser.at(-1)}`).toBe("[from user]\nfix a complex race condition");

		const turn1Ev: BeforeEv = { messageType: "user", prompt: "[from user]\nfix a complex race condition", systemPromptOptions: { sections: {} } };
		const turn1Res = await beforeStart(turn1Ev, ctx);
		expect(!turn1Res?.message, `must not inject retired one-shot ordon-staffing message: ${JSON.stringify(turn1Res)}`).toBeTruthy();
		expect(turn1Res?.systemPrompt, "should not force-override systemPrompt and thereby break the prefix cache").toBe(undefined);
		expect(turn1Ev.systemPromptOptions.sections["ordon-boss"]).toBe(idleEv.systemPromptOptions.sections["ordon-boss"]);

		// 3) After members join (0 -> N): system prompt section stays byte-identical (prefix-cache preserved), while [TEAM] appears at the tail and empty [NOW] disappears
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
			{ name: "w1", codename: "Alex", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		await ordonCommand.handler("add export feature", ctx);
		const existingEv: BeforeEv = { messageType: "user", prompt: "[from user]\nadd export feature", systemPromptOptions: { sections: {} } };
		const existingRes = await beforeStart(existingEv, ctx);
		expect(!existingRes?.message).toBeTruthy();
		expect(existingEv.systemPromptOptions.sections["ordon-boss"]).toBe(BOSS_PROMPT);

		const populatedState = buildOrdonState({ team, statuses: [] });
		expect(populatedState?.state).toContain("[TEAM]");
		expect(populatedState?.state).not.toContain("The team is currently empty");

		const soloTeam = loadTeam(paths);
		hireMembers(soloTeam, paths, [{ name: "m2", codename: "Sol", role: "manager", department: "audit" }]);
		soloTeam.departments.push({ name: "audit", manager: "m2", members: ["m2"] });
		const soloMgrState = buildMemberState({
			member: soloTeam.members["m2"]!,
			team: soloTeam,
			statuses: [],
			tasks: [],
		});
		expect(soloMgrState.state).toContain(
			"Reports · audit: none yet (beyond tiny edits, recruit staff, pools, or sub-departments via hire and delegate)",
		);

		await sessionShutdown({ reason: "exit" }, ctx);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("state block: paragraph-marker indentation handles Unicode whitespace and the existing zero-width set uniformly, preserving plain body, line breaks and characters verbatim", async () => {
	const { sanitizeSectionPayload } = __load4;
	// Paragraph markers after non-visible leading whitespace are always indented by two spaces; existing zero-width characters stay verbatim, never sanitised.
	const invisibleHeads = [" ", "\t", "\u00a0", "\u3000", "\ufeff", "\u200b", "\u200c", "\u200d", "\u2060"];
	for (const ch of invisibleHeads) {
		const input = `${ch}[body]\n${ch}</note>\n普通正文`;
		expect(sanitizeSectionPayload(input), `paragraph markers after a leading ${JSON.stringify(ch)} should be uniformly indented two spaces and characters preserved verbatim: ${JSON.stringify(sanitizeSectionPayload(input))}`).toBe(`  ${ch}[body]\n  ${ch}</note>\n普通正文`);
	}

	const mixed = "第一段\r\n第二段\n  [body]\n\t</note>\n第三段 \u200b 正文";
	expect(sanitizeSectionPayload(mixed), `CRLF normalization, existing indentation preservation and line-break behavior should be stable: ${JSON.stringify(sanitizeSectionPayload(mixed))}`).toBe("第一段\n第二段\n    [body]\n  \t</note>\n第三段 \u200b 正文");
	const inline = "保留行内 [inline] 与 </x> 标记，不因缩进而破坏正文";
	expect(sanitizeSectionPayload(inline), `inline markers must not be indented: ${JSON.stringify(sanitizeSectionPayload(inline))}`).toBe(inline);
	const zeroWidthBody = "夹杂\u200b零宽的普通正文";
	expect(sanitizeSectionPayload(zeroWidthBody), "zero-width characters in the body must be preserved byte-for-byte").toBe(zeroWidthBody);
});

it("persona: a failed rename only cleans up the tmp it exclusively created, preserving the placeholder target and pre-existing sentinel", async () => {
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { ordonPaths } = __load5;
	const { writeMemberPersona } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "ordon-persona-atomic-"));
	try {
		const paths = ordonPaths(dir);
		mkdirSync(paths.agents, { recursive: true });
		const file = join(paths.agents, "w1.md");
		// Aim the target at a dir: renaming a file onto a dir always fails, so the failure is reproducible.
		mkdirSync(file, { recursive: true });
		writeFileSync(join(file, "keep.txt"), "old content in placeholder dir");
		const sentinel = `${file}.${process.pid}.tmp`;
		writeFileSync(sentinel, "pre-existing sentinel");
		let failed;
		try {
			writeMemberPersona(paths, "w1", "new persona");
		} catch (error) {
			failed = error;
		}
		expect(failed, "persona write must fail when the target is occupied by a directory").toBeTruthy();
		expect(statSync(file).isDirectory(), "a failed write must not touch the old target").toBeTruthy();
		expect(readFileSync(join(file, "keep.txt"), "utf8"), "old target content must be preserved").toBe("old content in placeholder dir");
		expect(readFileSync(sentinel, "utf8"), "a pre-existing tmp with the same name was not created this run and must be preserved").toBe("pre-existing sentinel");
		expect(readdirSync(paths.agents).every((name) => name === "w1.md" || name === `w1.md.${process.pid}.tmp`), `a failed rename must not leave this run's tmp behind: ${JSON.stringify(readdirSync(paths.agents))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("receipt summary: failure receipts and long replies both count the \"(see …)\" suffix within the 600 limit, keeping the main text and suffix readable", async () => {
	const { summarizeReceipt } = __load2;
	const reportFileName = "t-report-limit.md";
	const error = `E${"x".repeat(620)}`;
	const failure = summarizeReceipt("", error, "t-error-limit", reportFileName, 600);
	expect(failure.length, `failure receipt must not exceed 600, got ${failure.length}`).toBeLessThanOrEqual(600);
	expect(failure.includes("(see ") && failure.includes(reportFileName), `failure receipt must keep the (see …) suffix: ${failure}`).toBeTruthy();
	expect(failure.startsWith(`[task t-error-limit failed] E`), `failure receipt must keep the start of the main text: ${failure}`).toBeTruthy();

	const longReply = `结论：${"正文".repeat(305)}`;
	const long = summarizeReceipt(longReply, undefined, "t-long-limit", reportFileName, 600);
	expect(long.length, `long-reply receipt must not exceed 600, got ${long.length}`).toBeLessThanOrEqual(600);
	expect(long.includes("summarized") && long.includes(reportFileName), `long-reply receipt must keep the summarized suffix: ${long}`).toBeTruthy();
	expect(long.startsWith("结论：正文"), `long-reply receipt must keep the start of the main text: ${long}`).toBeTruthy();
});

it("M13: CLI options taking a space-separated value such as `--password/--api-key` must also be redacted and never enter timeout diagnostics verbatim", () => {
	// The timeout diagnostic (toolSummary) eventually lands in reports and receipts: M13 only recognises `KEY=value` assignments, so
	// a long option passing its value after a space (`deploy --password <plaintext>`) is written through verbatim.
	const command = "deploy --password hunter2plain --api-key AKIA1234567890 --region cn-north-1";
	const summary = hostModule.describeToolForTimeout("bash", { command }).toolSummary;
	expect(!summary.includes("hunter2plain"), `timeout summary must not contain the plaintext of --password: ${summary}`).toBeTruthy();
	expect(!summary.includes("AKIA1234567890"), `timeout summary must not contain the plaintext of --api-key: ${summary}`).toBeTruthy();
	expect(summary.includes("deploy") && summary.includes("--password"), `option names and command head should stay readable: ${summary}`).toBeTruthy();

	const redacted = hostModule.redactCommandSecrets(command);
	expect(!redacted.includes("hunter2plain") && !redacted.includes("AKIA1234567890"), `redactCommandSecrets should mask space-separated values: ${redacted}`).toBeTruthy();
	expect(redacted.includes("--region cn-north-1"), `non-sensitive options must not be touched: ${redacted}`).toBeTruthy();
});

it("M13: an adjacent flag must not be swallowed by the previous valueless sensitive option; space/equals/quote value forms and idempotency all align", () => {
	// `--no-auth --api-key <value>`: `--no-auth` itself carries the AUTH keyword but no value, so in one combined regex it swallows
	// `--api-key` as its own value and the real secret stays verbatim in the summary.
	const secret = "AKIAZXCVBNM12345678";
	const command = `deploy --no-auth --api-key ${secret} --region cn-north-1`;
	const redacted = hostModule.redactCommandSecrets(command);
	expect(!redacted.includes(secret), `the --api-key value after an adjacent flag must be redacted: ${redacted}`).toBeTruthy();
	expect(redacted.includes("--no-auth"), `the valueless sensitive option name itself is preserved: ${redacted}`).toBeTruthy();
	expect(redacted.includes("--region cn-north-1"), `non-sensitive options must not be touched: ${redacted}`).toBeTruthy();
	const summary = hostModule.describeToolForTimeout("bash", { command }).toolSummary;
	expect(!summary.includes(secret), `timeout summary must likewise not contain plaintext after an adjacent flag: ${summary}`).toBeTruthy();
	// Value forms: equals / double quotes / single quotes must all be covered, and the result must not be re-mangled (idempotent).
	const eq = hostModule.redactCommandSecrets(`--password=${secret}`);
	const quoted = hostModule.redactCommandSecrets(`--token "${secret}"`);
	const single = hostModule.redactCommandSecrets(`--secret-key '${secret}'`);
	expect(!eq.includes(secret) && !quoted.includes(secret) && !single.includes(secret), `equals/quoted value forms must all be redacted: ${eq} | ${quoted} | ${single}`).toBeTruthy();
	for (const once of [eq, quoted, single, redacted]) {
		expect(hostModule.redactCommandSecrets(once), `double redaction must be idempotent: ${once}`).toBe(once);
	}
	// A trailing flag with no value and ordinary prose are not hit by mistake.
	expect(hostModule.redactCommandSecrets("deploy --api-key"), "a sensitive option with no value stays as-is").toBe("deploy --api-key");
	expect(hostModule.redactCommandSecrets("token mentioned in docs"), "token in prose is not a CLI argument").toBe("token mentioned in docs");
	// Multi-line logs: the newline after a valueless sensitive option must not swallow the next line's error header, while a same-line tab-separated value is still masked.
	const multiline = "deploy --no-auth\nError: connection refused\nNext: retry";
	expect(hostModule.redactCommandSecrets(multiline), `a newline must not be swallowed across lines by --no-auth: ${hostModule.redactCommandSecrets(multiline)}`).toBe(multiline);
	const tabSecret = hostModule.redactCommandSecrets(`deploy --api-key\t${secret}`);
	expect(!tabSecret.includes(secret), `a same-line tab-separated sensitive value should still be redacted: ${tabSecret}`).toBeTruthy();
});

it("M13: receipts, tracker and timeline.jsonl from failed task settlement are all redacted and never leak CLI secrets", async () => {
	const { summarizeReceipt } = __load2;
	const secret = "sk-ordonleaktest987654321";
	const rawErr = `curl --token ${secret} --password=plainpass99 failed`;
	const summary = summarizeReceipt("", rawErr, "t-m13-receipt", "t-m13-receipt.md");
	expect(!summary.includes(secret) && !summary.includes("plainpass99"), `summarizeReceipt must not leak secrets from the failure reason: ${summary}`).toBeTruthy();

	const { dir, paths } = freshProject("m13-settle-viz");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Yuki", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const vizEvents: Array<{ kind?: string; messageKind?: string; taskId?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-m13-settle",
		deliverToBoss: (text) => {
		receipts.push(text);
		},
		onViz: (event) => {
			vizEvents.push(event as { kind?: string; messageKind?: string; taskId?: string });
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => ({ status: "failed", text: "", error: rawErr });
	try {
		const created = await rt.createTask("w1", "trigger failure-redaction test");
		await rt.settlePending(5_000);
		expect(receipts.length, "a failure receipt should be delivered to boss").toBeGreaterThan(0);
		const joinedReceipts = receipts.join("\n");
		expect(!joinedReceipts.includes(secret) && !joinedReceipts.includes("plainpass99"), `failure receipt must not leak secrets: ${joinedReceipts}`).toBeTruthy();
		const receiptViz = vizEvents.filter((event) => event.kind === "message" && event.messageKind === "receipt" && event.taskId === created.taskId);
		expect(receiptViz.length, `onViz should receive this failure receipt event (written to timeline.jsonl): ${JSON.stringify(vizEvents)}`).toBeGreaterThan(0);
		const serializedViz = JSON.stringify(receiptViz);
		expect(!serializedViz.includes(secret) && !serializedViz.includes("plainpass99"), `timeline.jsonl events must not leak unredacted secrets: ${serializedViz}`).toBeTruthy();
		const statusNote = rt.tracker.get("w1")?.note ?? "";
		expect(!statusNote.includes(secret) && !statusNote.includes("plainpass99"), `tracker status note must not leak secrets: ${statusNote}`).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resident boss and manager org axioms describe role/structure properties without hardcoding span thresholds", () => {
	for (const template of [BOSS_PROMPT, ROLE_PROMPTS.manager]) {
		expect(template).not.toContain("8+ direct reports");
		expect(template).not.toContain("Span of control");
		expect(template).not.toContain("80%");
		expect(template).toContain("Reuse seated capacity before hiring");
		expect(template).toContain("standing functional department");
		expect(applyDirectSpanThreshold(template, 8)).toBe(template);
		expect(applyDirectSpanThreshold(template, 0)).toBe(template);
	}
	// Helper still substitutes or strips an explicit span bullet when present in custom templates.
	const sample = "- Rule A\n- **Span of control**: At 8+ direct reports, delegate.\n- Rule B";
	expect(applyDirectSpanThreshold(sample, 4.9)).toContain("4+ direct reports");
	expect(applyDirectSpanThreshold(sample, 0)).not.toContain("Span of control");
	for (const prompt of [BOSS_PROMPT, ROLE_PROMPTS.manager]) {
		expect(prompt).not.toContain("Flat-first");
		expect(prompt).not.toContain("Land-and-Split");
		expect(prompt).not.toMatch(/\bP0\/P1\b/);
	}
});

it("prompts & tools: org axioms describe role capabilities/context properties without prescribing role-to-task assignments", () => {
	const bossHire = JSON.stringify(
		createBossHireTool(() => {
			throw new Error("unused");
		}).parameters,
	);
	const memberHire = JSON.stringify(createMemberHireTool(1, () => true).parameters);
	for (const [label, text] of [
		["BOSS_PROMPT", BOSS_PROMPT],
		["ROLE_PROMPTS.manager", ROLE_PROMPTS.manager],
	] as const) {
		expect(text, `${label} must expand shared org-axioms and wf-controls with zero leftover placeholders`).not.toMatch(/\{\{(?:orgAxioms|wfControls|goalScope|singleShortcutScope)\}\}/);
		expect(text, `${label} must define reviewer as context-aware`).toContain("context-aware");
		expect(text, `${label} must define explorer as zero-bias`).toContain("zero-bias");
		expect(text, `${label} must not keep the retired standing-explorer cap`).not.toContain("<=1 standing explorer");
		expect(text, `${label} must describe standing persistence vs temporary auto-release`).toMatch(/Standing teams\/pools persist for reuse/i);
		expect(text, `${label} must guide manager-led staffing for departments`).toContain("Manager-led staffing");
	}
	for (const [label, text] of [
		["boss hire tool", bossHire],
		["member hire tool", memberHire],
	] as const) {
		expect(text, `${label} must not keep the retired standing-explorer cap`).not.toContain("<=1 standing explorer");
		expect(text, `${label} must make manager-only department creation prominent`).toContain("omit members to let the");
		expect(text, `${label} must not duplicate org-axioms role essays (vertical SSOT)`).not.toContain("context-aware");
		expect(text, `${label} must not duplicate org-axioms role essays (vertical SSOT)`).not.toContain("zero-bias");
		expect(!text.includes("isolated deep root-cause"), `${label} must not keep the old explorer wording that invites one explorer per shard`).toBeTruthy();
	}
});

it("prompts & docs: deliver freeze wording names new round/settlement (never talk), and DESIGN lists profile/settings subcommands", () => {
	const memberTemplate = readFileSync(join(process.cwd(), "src/prompts/member.md"), "utf8");
	expect(memberTemplate).not.toMatch(/until `rework_task` or `talk`/);
	expect(memberTemplate).toMatch(/freezes any isolated task worktree read-only[^.]*new round or settlement/);
	expect(memberTemplate).toContain("does not move workflow/task state");
	expect(memberTemplate).toContain("see the `deliver` schema for optional fields");
	for (const prompt of [BOSS_PROMPT, ROLE_PROMPTS.manager]) {
		expect(prompt).toContain("before staffing or dispatching");
		expect(prompt).toContain("shared facts and boundaries on `board`");
	}
	expect(BOSS_PROMPT).not.toContain("codemode");

	const design = readFileSync(join(process.cwd(), "docs/DESIGN.md"), "utf8");
	const subcommands = design.split("\n").find((line) => line.includes("Subcommands:")) ?? "";
	expect(subcommands, "DESIGN.md must document the /ordon subcommands line").toContain("Subcommands:");
	expect(subcommands, "DESIGN.md subcommands must list profile").toContain("`profile`");
	expect(subcommands, "DESIGN.md subcommands must list settings").toContain("`settings`");
});

it("prompts & tools: plan guides the model to update alongside the next tool at phase switches, and tool descriptions contain no host-internal jargon", () => {
	const memberTemplate = readFileSync(join(process.cwd(), "src/prompts/member.md"), "utf8");
	for (const [label, text] of [["member.md", memberTemplate]] as const) {
		expect(/phase switch/i.test(text), `${label} must guide updating plan on phase switches`).toBeTruthy();
		expect(/in parallel with your next tool/i.test(text), `${label} must tell the model plan can run in parallel with the next tool`).toBeTruthy();
		expect(/go stale/i.test(text), `${label} must warn against letting plan go stale`).toBeTruthy();
	}

	const bossTool = createPlanTool(() => {
		throw new Error("unused");
	});
	const memberTool = createMemberPlanTool(1, () => [], () => true, "worker");
	for (const [label, tool] of [
		["boss plan tool", bossTool],
		["member plan tool", memberTool],
	] as const) {
		const combined = `${tool.description}\n${tool.promptSnippet ?? ""}`;
		expect(/phase transition/i.test(combined), `${label} must guide phase-transition updates`).toBeTruthy();
		expect(/in parallel with your next tool/i.test(combined), `${label} must encourage parallel invocation with the next tool`).toBeTruthy();
		expect(/batch-ticking/i.test(combined), `${label} must discourage batch-ticking at the end`).toBeTruthy();
		expect(!/re-anchor|no popups|no dialogs/i.test(combined), `${label} must not leak host-internal re-anchor/dialog jargon: ${combined}`).toBeTruthy();
	}
});

it("org axioms & wf controls distinguish single-thread leaf workers from composite department workflow nodes and guide structural escalation on repeated failures", () => {
	for (const [label, text] of [
		["BOSS_PROMPT", BOSS_PROMPT],
		["ROLE_PROMPTS.manager", ROLE_PROMPTS.manager],
	] as const) {
		expect(text, `${label} must describe department targets as composite workflow nodes`).toContain("Department targets run as composite nodes");
		expect(text, `${label} must note department manager sub-workflow & staffing capability`).toContain("run internal sub-workflows, and integrate inside `wt/<wfId>`");
		expect(text, `${label} must guide pre-wait ready concurrency check`).toContain("fill idle capacity before calling `wait`");
		expect(text, `${label} must prioritize dispatching settled work first`).toContain("Dispatch settled work first");
		expect(text, `${label} must require incremental streaming progress without global barrier stalls`).toContain(
			"never wait for everyone to return",
		);
		expect(text, `${label} must require decomposing complex work or handing it to a department`).toContain(
			"Split complex work into bounded steps/subgraphs or hand it to a department",
		);
		expect(text, `${label} must document in-flight graph amendment and target rebinding with update_wf`).toContain(
			"`update_wf` amends graphs or rebinds step targets (including to a department) keeping `wt/<wfId>`",
		);
	}
	// Shared orchestrator verify-before-merge rule across Boss & Manager; read-only explorers still see [WORKFLOW WORKTREE] vs [CWD]
	for (const text of [BOSS_PROMPT, ROLE_PROMPTS.manager]) {
		expect(text).toContain("{ nodes, edges }");
		expect(text).toContain("never merge unverified changes into your base branch just to test or review them");
	}
	expect(ROLE_PROMPTS.explorer).toContain("[WORKFLOW WORKTREE]");
	expect(ROLE_PROMPTS.explorer).toContain("session `[CWD]`");

	// wf-controls must not use function-call edge pseudocode; member.md guides finishing unblocked work before wait().
	for (const text of [BOSS_PROMPT, ROLE_PROMPTS.manager]) {
		expect(text).not.toContain("produce(<dept>)");
		expect(text).toContain("Composite steps");
		expect(text).toContain("without waking you");
	}
	const memberTemplate = readFileSync(join(process.cwd(), "src/prompts/member.md"), "utf8");
	expect(memberTemplate).toContain("Finish all unblocked work in your scope first");
});
