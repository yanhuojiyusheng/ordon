import { expect, it } from "vitest";
import * as __load3 from "../../src/extension/steward.ts";
import { runStewardCommand } from "../../src/index.ts";
import * as __load5 from "../../src/project/paths.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import {
	BOSS_PROMPT,
	STAFFING_EMPTY_PROMPT,
	STAFFING_EXISTING_TEMPLATE,
	applyDirectSpanThreshold,
	buildBossPrompt,
	buildTaskStaffingPrompt,
} from "../../src/prompts/boss.ts";
import * as __load1 from "../../src/prompts/roles.ts";
import { ROLE_PROMPTS, rolePrompt } from "../../src/prompts/roles.ts";
import * as hostModule from "../../src/rack/host.ts";
import * as __load0 from "../../src/team/team.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createPlanTool } from "../../src/tools/boss/plan.ts";
import { createMemberPlanTool } from "../../src/tools/member/plan.ts";
import * as __load4 from "../../src/workflow/inject.ts";
import * as __load2 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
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
it("prompts：boss 内置提示词聚焦团队控制，可选自定义 boss.md 仅作补充追加且不覆盖内置规则", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-boss-"));
	const paths = stewardPaths(dir);
	const baseline = buildBossPrompt(paths);
	expect(baseline, "无自定义 boss.md 时应直接返回统一内置 BOSS_PROMPT，不再额外拼默认性格段").toBe(BOSS_PROMPT);
	expect(baseline.includes("create_task") && baseline.includes("update_task") && baseline.includes("`plan`"), "默认 boss 提示应包含核心控制原语").toBeTruthy();

	mkdirSync(paths.agents, { recursive: true });
	writeFileSync(join(paths.agents, "boss.md"), "说话像老船长，简短果断。", "utf8");
	const custom = buildBossPrompt(paths);
	expect(custom.startsWith(BOSS_PROMPT), "自定义 boss.md 不能覆盖掉内置提示词").toBeTruthy();
	expect(custom.includes("说话像老船长，简短果断。"), "自定义 boss.md 应作为补充生效").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("prompts：成员使用统一角色提示词，仅在存在 agents/<role|name>.md 时追加补充且不重复", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-role-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
	]);

	const def = rolePrompt(team, team.members["w1"]!, paths);
	const departmentLine = 'You are a member of the "core" department.\n';
	expect(def.startsWith(departmentLine), "成员提示词第一行应写明所属部门").toBeTruthy();
	expect(def.includes("## Speaking Style (Hard Requirement)"), "应包含成员共用纪律").toBeTruthy();
	expect(def.includes(ROLE_PROMPTS.worker), "应包含统一的 worker 角色提示词").toBeTruthy();
	expect(!def.includes("## Role Addendum") && !def.includes("## Member Addendum"), "无自定义文件时不应拼空补充段落").toBeTruthy();

	mkdirSync(paths.agents, { recursive: true });
	writeFileSync(join(paths.agents, "worker.md"), "偏爱小步提交和先写断言。", "utf8");
	writeFileSync(join(paths.agents, "w1.md"), "擅长排查 TypeScript 类型与构建问题。", "utf8");

	const layered = rolePrompt(team, team.members["w1"]!, paths);
	expect(layered.startsWith(departmentLine), "自定义补充应排在部门身份之后").toBeTruthy();
	expect(layered.includes(ROLE_PROMPTS.worker), "自定义角色补充不应覆盖内置角色提示词").toBeTruthy();
	expect(layered.includes("偏爱小步提交和先写断言。"), "应追加角色补充文件 worker.md").toBeTruthy();
	expect(layered.includes("擅长排查 TypeScript 类型与构建问题。"), "应追加成员补充文件 w1.md").toBeTruthy();

	const sameName = rolePrompt(team, { ...(team.members["w1"] as Member), name: "worker", codename: "阿铁" }, paths);
	const matches = sameName.match(/偏爱小步提交和先写断言。/g) ?? [];
	expect(matches.length, `成员名与角色同名时不应重复拼同一文件，实际 ${matches.length} 次`).toBe(1);

	// Compatible with old / hand-edited team.json: when a member name happens to equal another built-in role or boss (case variants included), that role's supplement must not be loaded as the member's
	writeFileSync(join(paths.agents, "boss.md"), "这是 boss 补充，不应混入普通成员。", "utf8");
	writeFileSync(join(paths.agents, "reviewer.md"), "这是 reviewer 角色补充。", "utf8");
	const crossRole = rolePrompt(team, { ...(team.members["w1"] as Member), name: "reviewer", codename: "阿审" }, paths);
	expect(!crossRole.includes("这是 reviewer 角色补充。") && !crossRole.includes("## Member Addendum"), `worker 成员名撞 reviewer 时不应串读 reviewer.md：${crossRole}`).toBeTruthy();
	const crossBoss = rolePrompt(team, { ...(team.members["w1"] as Member), name: "Boss", codename: "阿总" }, paths);
	expect(!crossBoss.includes("这是 boss 补充") && !crossBoss.includes("## Member Addendum"), `成员名撞 boss（含大写）时不应串读 boss.md：${crossBoss}`).toBeTruthy();

	// The write guard and hire validation must likewise reject reserved role names and boss case variants, so shared role/boss prompts cannot be overwritten
	const { validateHireMembers } = __load0;
	const { writeMemberPersona } = __load1;
	for (const reserved of ["boss", "Boss", "reviewer", "Manager", "worker", "planner"]) {
		let hireRejected = false;
		try {
			validateHireMembers(team, paths, [{ name: reserved, codename: `测试${reserved}`, role: "worker" }]);
		} catch {
			hireRejected = true;
		}
		expect(hireRejected, `validateHireMembers 必须拒绝保留名 ${reserved}`).toBeTruthy();

		let writeRejected = false;
		let writeMessage = "";
		try {
			writeMemberPersona(paths, reserved, "恶意覆盖");
		} catch (error) {
			writeRejected = true;
			writeMessage = (error as Error).message;
		}
		expect(writeRejected, `writeMemberPersona 必须拒绝覆写保留文件 ${reserved}`).toBeTruthy();
		// The refusal must be self-describing and carry the attempted name, not just throw any error.
		expect(writeMessage.includes("Refused to write a reserved role prompt file") && writeMessage.includes(reserved), `拒写理由必须可读且回显保留名：${writeMessage}`).toBeTruthy();
	}
	expect(readFileSync(join(paths.agents, "boss.md"), "utf8").includes("这是 boss 补充"), "boss.md 不得被覆写").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("prompts：全角色与 boss 模板无残留占位符，关键交付标题与回执摘要规则对齐", async () => {
	const { summarizeReceipt } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-all-"));
	try {
		const paths = stewardPaths(dir);
		const boss = buildBossPrompt(paths);
		expect(!/\{\{[^}]+\}\}/.test(boss), "boss 提示词不应包含未展开占位符").toBeTruthy();
		for (const keyword of ["create_task", "update_task", "`plan`", "isolate: true", 'mode: "any"', 'mode: "all"', "worktree", "rework_task", "finish_task"]) {
			expect(boss.includes(keyword), `boss 控制提示词应包含关键协作约定：${keyword}`).toBeTruthy();
		}

		// The on-demand staffing guidance for an empty team and for an existing team leaves no placeholder behind and contains the key staffing rules
		const emptyTeam = loadTeam(paths);
		const emptyStaffing = buildTaskStaffingPrompt(emptyTeam);
		expect(emptyStaffing === STAFFING_EMPTY_PROMPT && !/\{\{[^}]+\}\}/.test(emptyStaffing), "空团队建制指引不应有未展开占位符").toBeTruthy();
		for (const keyword of ["Simple task", "Medium task", "Hard task", "standing departments", 'dept({ action: "create"', "hire"]) {
			expect(emptyStaffing.includes(keyword), `空团队招募指引应包含：${keyword}`).toBeTruthy();
		}

		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
			{ name: "r1", codename: "林清", role: "reviewer", department: "core" },
			{ name: "p1", codename: "知微", role: "planner", department: "core" },
		]);
		const existingStaffing = buildTaskStaffingPrompt(team);
		expect(!/\{\{[^}]+\}\}/.test(existingStaffing), "已有团队建制评估指引不应有未展开占位符").toBeTruthy();
				expect(
					existingStaffing.includes("currently has 4 members") &&
						existingStaffing.includes("Reuse idle members first"),
					`已有团队建制指引应含现状与复用评估：${existingStaffing}`,
				).toBeTruthy();
		for (const name of ["m1", "w1", "r1", "p1"]) {
			const prompt = rolePrompt(team, team.members[name]!, paths);
			expect(!/\{\{[^}]+\}\}/.test(prompt), `${name} 提示词不应包含未展开占位符`).toBeTruthy();
			expect(prompt.includes("[STEWARD ACTIVE]"), `${name} 提示词应说明动态状态块 [STEWARD ACTIVE] 语义`).toBeTruthy();
			expect(prompt.includes('kind: "progress"'), `${name} 提示词应强调阶段性发现或进展主动上报`).toBeTruthy();
			expect(prompt.includes('kind: "done"'), `${name} 提示词应说明交卷验收流程`).toBeTruthy();
			expect(prompt.includes("Fixed Delivery Template") || prompt.includes("Fixed Upward Summary Template"), `${name} 提示词应给出明确交付模板`).toBeTruthy();
			// Verifies the key headers declared in the template can be extracted exactly by summarizeReceipt.
			const headers = [...prompt.matchAll(/`([A-Z][A-Za-z ]+):`/g)].map((m) => m[1]);
			expect(headers.length, `${name} 模板应包含至少 3 个结构化要点头，实际：${headers.join(", ")}`).toBeGreaterThanOrEqual(3);
			for (const h of headers) {
				expect(KEY_EN_RE.test(`${h}:`), `${name} 模板要点头「${h}:」不在 report.ts KEY_EN_RE 白名单内`).toBeTruthy();
			}
			// Narrowing evidence: the four keys with no template basis must not return to the whitelist (otherwise any noisy `Evidence:` line could grab the summary budget).
			for (const h of ["Findings", "Evidence", "Approach", "Open questions"]) {
				expect(KEY_EN_RE.test(`${h}:`), `无模板依据的键「${h}:」不应命中 KEY_EN_RE`).toBe(false);
			}
			const sample = [
				...headers.map((h) => `${h}: 示例内容-${h}`),
				...Array.from({ length: 30 }, (_, i) => `细节过程行 ${i}: ${"a".repeat(25)}`),
			].join("\n");
			const summary = summarizeReceipt(sample, undefined, `t-${name}`, `t-${name}.md`, 300);
			for (const h of headers.slice(0, 3)) {
				expect(summary.includes(`示例内容-${h}`), `${name} 模板要点头「${h}:」应被 summarizeReceipt 精准抽取：${summary}`).toBeTruthy();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("prompts：模板里反引号包裹的键（`Summary:`）也能被 summarizeReceipt 端到端抽取（P2-f）", () => {
	const { summarizeReceipt } = __load2;
	// In the delivery template the key is written as `` `Summary:` ``: with backticks left unstripped the old implementation only removed bold/italic, so end-to-end extraction missed entirely.
	const headers = ["Summary", "Changes", "Verification", "Risks", "Assumptions"];
	const noise = Array.from({ length: 30 }, (_, i) => `verbose trace line ${i}: ${"x".repeat(25)}`);
	const sample = [
		...headers.map((h) => `- \`${h}:\` 示例内容-${h}`),
		...noise,
	].join("\n");
	const summary = summarizeReceipt(sample, undefined, "t-backtick-keys", "t-backtick-keys.md", 300);
	for (const h of headers) {
		expect(summary.includes(`示例内容-${h}`), `反引号键「\`${h}:\`」应被精准抽取：${summary}`).toBeTruthy();
	}
	expect(!summary.includes("verbose trace line"), `非要点噪声行不应挤占摘要：${summary}`).toBeTruthy();
	// The existing KEY_EN_RE whitelist assertion is unchanged: five template keys still match once decorations are removed.
	for (const h of headers) expect(KEY_EN_RE.test(`${h}:`), `模板键「${h}:」应仍在 KEY_EN_RE 白名单内`).toBeTruthy();
});

it("prompts：hire 传入 persona 会落盘到 agents/<name>.md 并写入成员 prompt；落盘原子、读取故障回退默认", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-hire-"));
	const runtime = new StewardRuntime({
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
		{ name: "r1", codename: "林清", role: "reviewer", department: "review", persona: "专盯并发竞态和错误处理遗漏。" },
	]);
	expect(res.ok, `hire 应该成功：${res.message}`).toBeTruthy();
	const file = join(runtime.paths.agents, "r1.md");
	expect(existsSync(file), "persona 应落盘到 .pi/steward/agents/r1.md").toBeTruthy();
	expect(readFileSync(file, "utf8").trim(), "落盘内容应与传入 persona 一致").toBe("专盯并发竞态和错误处理遗漏。");
	const entry = bound.find((b) => b.name === "r1");
	expect(entry && entry.prompt.includes("专盯并发竞态和错误处理遗漏。"), "bindRole 传入的 prompt 应带上成员人设").toBeTruthy();

	// Atomic write: rename swaps the directory entry, so the old inode is still in use until the swap and the inode must change afterwards;
	// a plain writeFileSync truncates the same inode in place, so this assertion was red before the fix.
	const { writeMemberPersona } = __load1;
	const inoBefore = statSync(file).ino;
	writeMemberPersona(runtime.paths, "r1", "改后的人设");
	expect(readFileSync(file, "utf8"), "原子替换后应读到完整新人设").toBe("改后的人设\n");
	expect(statSync(file).ino, "成员人设应通过 tmp+rename 换新 inode，而非原地覆盖").not.toBe(inoBefore);
	// A new inode takes 0o644 by umask by default: a persona the user tightened to 0o600 must not be silently widened when overwritten (R-15).
	chmodSync(file, 0o600);
	writeMemberPersona(runtime.paths, "r1", "再改一次的人设");
	expect(readFileSync(file, "utf8"), "收紧权限后人设仍应能写回").toBe("再改一次的人设\n");
	expect((statSync(file).mode & 0o777), `已存在的 0o600 人设写入后必须仍为 0o600，实际 ${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o600);

	// When the supplement file becomes a directory or fails to read, it must be ignored gracefully and fall back to the built-in prompt, never breaking per-turn prompt assembly.
	const unreadableTeam = loadTeam(runtime.paths);
	rmSync(file);
	mkdirSync(file);
	mkdirSync(join(runtime.paths.agents, "reviewer.md"));
	mkdirSync(join(runtime.paths.agents, "boss.md"));
	expect(buildBossPrompt(runtime.paths), "boss.md 读取失败时应回退内置 boss 提示词").toBe(BOSS_PROMPT);
	const fallback = rolePrompt(unreadableTeam, unreadableTeam.members["r1"]!, runtime.paths);
	expect(fallback.includes(ROLE_PROMPTS.reviewer) && !fallback.includes("## Role Addendum"), "角色/成员补充文件读取失败时应回退内置角色提示词").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("请求归属：同请求号的结论分别回到各自发起人", async () => {
	const { dir, paths, team } = freshProject("request-owner");
	hireMembers(team, paths, [
		{ name: "m1", role: "manager", department: "one" },
		{ name: "m2", role: "manager", department: "two" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const replies: Array<{ name: string; text: string }> = [];
	runtime.pool.insert = (async (name: string, text: string) => {
		replies.push({ name, text });
		return "";
	}) as unknown as typeof runtime.pool.insert;
	runtime.createTask = ((_target: string, _task: string, assigner: string) =>
		Promise.resolve({ ok: true, taskId: `${assigner}-task` })) as unknown as typeof runtime.createTask;
	try {
		runtime.start();
		const handler = runtime.pool.eventHandlers[0]!;
		handler("m1", { kind: "delegate", requestId: "same-id", target: "m2", task: "第一项", generation: 1 });
		handler("m2", { kind: "delegate", requestId: "same-id", target: "m1", task: "第二项", generation: 1 });
		await new Promise((resolve) => setImmediate(resolve));
		expect(replies.length, "每个请求应收到一次结论").toBe(2);
		expect(replies.some(({ name, text }) => name === "m1" && text.includes("task m1-task")), "m1 应收到自己的结论").toBeTruthy();
		expect(replies.some(({ name, text }) => name === "m2" && text.includes("task m2-task")), "m2 应收到自己的结论").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("暂离：晚到的任务结算不写报告也不回执", async () => {
	const { dir, paths, team } = freshProject("late-receipt");
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => {
		receipts.push(text);
		} });
	const running = deferred();
	const settled = deferred<{ status: string; text: string }>();
	runtime.pool.runTask = (async () => {
		running.resolve();
		return settled.promise;
	}) as unknown as typeof runtime.pool.runTask;
	runtime.pool.abort = (async () => {
		settled.resolve({ status: "done", text: "旧结果" });
		await new Promise((resolve) => setImmediate(resolve));
	}) as unknown as typeof runtime.pool.abort;
	try {
		const task = await runtime.talk("w1", "一单任务");
		await running.promise;
		expect((await runtime.fire(["w1"])).ok, "暂离应完成").toBeTruthy();
		expect(!existsSync(task.reportPath) && receipts.length === 0, "叫停后晚到的答复不应落盘或投递").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停止：按成员或全员取消在跑和排队的任务，保留会话", async () => {
	const { dir, paths, team } = freshProject("stop-members");
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "" },
		{ name: "w2", codename: "小满", role: "worker", department: "" },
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
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => {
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
		if (newTask) return Promise.resolve({ status: "done", text: "重新接活成功" });
		running.set(name, signal!);
		return new Promise((resolve) => {
			signal!.addEventListener("abort", () => resolve({ status: "done", text: "迟到的答复" }), { once: true });
		});
	}) as unknown as typeof runtime.pool.runTask;
	const command = (args: string) =>
		runStewardCommand(args, {
			runtime,
			ui: { enter() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text: string, level: string) => {
			notices.push({ text, level });
		} } },
		} as unknown as Parameters<typeof runStewardCommand>[1]);
	try {
		runtime.start();
		runtime.focusOn("w1");
		const session = runtime.pool.sessionOf("w1");
		const stopped = await runtime.talk("w1", "在跑的活");
		const queued = await runtime.talk("w1", "排队的活");
		const other = await runtime.talk("w2", "另外一人正在跑");
		await new Promise((resolve) => setImmediate(resolve));
		await command("stop 阿岩");
		expect(aborts.join(",") === "w1" && running.get("w1")?.aborted, "按代号应只停止对应成员").toBeTruthy();
		expect(!running.get("w2")?.aborted && runtime.focus === "w1", "其他成员和当前焦点保持原样").toBeTruthy();
		expect(runtime.tracker.get("w1")?.state, "停止后应回到 idle").toBe("idle");
		await command("stop all");
		expect(running.get("w2")?.aborted && runtime.tracker.get("w2")?.state === "idle", "stop all 应停止剩余任务").toBeTruthy();
		expect((await runtime.settlePending(1000)).abandoned.length, "排队的任务应取消").toBe(0);
		expect([stopped, queued, other].every((task) => !existsSync(task.reportPath)) && receipts.length === 0, "取消的任务不能发迟到回执").toBeTruthy();
		expect(notices.every(({ level }) => level === "info"), "成功停止应给出确认").toBeTruthy();
		expect(JSON.stringify(stripTiming(loadTeam(paths))) === roster && runtime.pool.sessionOf("w1") === session, "花名册和会话必须保留").toBeTruthy();
		newTask = true;
		const next = await runtime.talk("w1", "再接一单");
		await runtime.settlePending(1000);
		expect(readFileSync(next.reportPath, "utf8").includes("重新接活成功"), "停止的成员应能再次接活").toBeTruthy();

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
		const followUp = pool.insert("w1", "等待连接的通知").catch((error) => error);
		await pool.abort("w1");
		connecting.resolve();
		expect((await followUp) instanceof Error && !sent, "停止应取消等待连接后才发出的通知").toBeTruthy();
		await pool.insert("w1", "停活之后收到的新通知");
		expect(sent, "新通知应能正常发出").toBeTruthy();
		await pool.shutdownAndWait();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("prompts：/steward 下发任务时按花名册单次隐藏注入建制指引（空团队招募 / 已有团队评估 / 回执不误消费）", async () => {
	const { default: install } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-staffing-hook-"));
	const paths = stewardPaths(dir);
	type StaffingMessage = { customType?: string; display?: boolean; content: string };
	type BeforeResult = { message?: StaffingMessage; systemPrompt?: string };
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
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			setTitle: () => {},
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
		const stewardCommand = commands.get("steward")!;
		await sessionStart({ reason: "startup" }, ctx);

		// 1) /steward start with no task: no staffing guidance is triggered
		await stewardCommand.handler("start", ctx);
		const idleEv: BeforeEv = { messageType: "user", prompt: "[from user]\n随便聊聊", systemPromptOptions: { sections: {} } };
		const idleRes = await beforeStart(idleEv, ctx);
		expect(!idleRes?.message, `无任务的 /steward start 不应注入建制指引：${JSON.stringify(idleRes)}`).toBeTruthy();
		expect(idleEv.systemPromptOptions.sections["steward-boss"], "系统提示词 section 应仅注入控制提示词").toBe(BOSS_PROMPT);

		// 2) Empty team + /steward <task>: the user message stays clean and before_agent_start injects the empty-team recruiting guidance exactly once
		sentUser.length = 0;
		await stewardCommand.handler("修一个复杂竞态", ctx);
		expect(sentUser.at(-1), `用户消息气泡不应混入建制指引：${sentUser.at(-1)}`).toBe("[from user]\n修一个复杂竞态");

		// A member receipt arriving mid-flight (not [from user]) must not consume pendingTaskStaffing by mistake
		const receiptEv: BeforeEv = { messageType: "user", prompt: "[reply from 阿岩]\n已完成", systemPromptOptions: { sections: {} } };
		const receiptRes = await beforeStart(receiptEv, ctx);
		expect(!receiptRes?.message, "成员回执不得误消费或收到建制指引").toBeTruthy();

		const turn1Ev: BeforeEv = { messageType: "user", prompt: "[from user]\n修一个复杂竞态", systemPromptOptions: { sections: {} } };
		const turn1Res = await beforeStart(turn1Ev, ctx);
		expect(turn1Res?.message?.customType === "steward-staffing" &&
				turn1Res.message.display === false &&
				turn1Res.message.content.includes("roster is currently empty") &&
				turn1Res!.message.content.includes("Simple task") &&
				turn1Res.message.content.includes("Hard task"), `空团队首轮应隐藏注入三档招募指引：${JSON.stringify(turn1Res)}`).toBeTruthy();
		expect(turn1Res!.systemPrompt, "不应强制覆盖 systemPrompt 以保住前缀缓存").toBe(undefined);

		// The next turn does not inject it again (one-shot)
		const turn2Res = await beforeStart(
			{ messageType: "user", prompt: "[from user]\n补充一句", systemPromptOptions: { sections: {} } },
			ctx,
		);
		expect(!turn2Res?.message, "建制指引应仅在下发任务的当轮单次注入，后续轮次不重复").toBeTruthy();

		// 3) Existing team + /steward <new task>: switches to the staffing-assessment guidance for existing teams (with current headcount and department digest)
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		await stewardCommand.handler("新增导出功能", ctx);
		const existingRes = await beforeStart(
			{ messageType: "user", prompt: "[from user]\n新增导出功能", systemPromptOptions: { sections: {} } },
			ctx,
		);
		expect(existingRes?.message?.customType === "steward-staffing" &&
				existingRes.message.display === false &&
				existingRes.message.content.includes("currently has 2 members") &&
				existingRes.message.content.includes("研发部") &&
				existingRes.message.content.includes("Reuse idle members first"), `已有团队下发新任务应注入编制评估指引：${JSON.stringify(existingRes)}`).toBeTruthy();

		await sessionShutdown({ reason: "exit" }, ctx);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("状态块：段落标记缩进统一识别 Unicode 空白与既有零宽集合，普通正文、断行与字符逐字保持", async () => {
	const { sanitizeSectionPayload } = __load4;
	// Paragraph markers after non-visible leading whitespace are always indented by two spaces; existing zero-width characters stay verbatim, never sanitised.
	const invisibleHeads = [" ", "\t", "\u00a0", "\u3000", "\ufeff", "\u200b", "\u200c", "\u200d", "\u2060"];
	for (const ch of invisibleHeads) {
		const input = `${ch}[body]\n${ch}</note>\n普通正文`;
		expect(sanitizeSectionPayload(input), `行首 ${JSON.stringify(ch)} 后的段落标记应统一缩进两格且字符逐字保留：${JSON.stringify(sanitizeSectionPayload(input))}`).toBe(`  ${ch}[body]\n  ${ch}</note>\n普通正文`);
	}

	const mixed = "第一段\r\n第二段\n  [body]\n\t</note>\n第三段 \u200b 正文";
	expect(sanitizeSectionPayload(mixed), `CRLF 归一、既有缩进保留与断行行为应稳定：${JSON.stringify(sanitizeSectionPayload(mixed))}`).toBe("第一段\n第二段\n    [body]\n  \t</note>\n第三段 \u200b 正文");
	const inline = "保留行内 [inline] 与 </x> 标记，不因缩进而破坏正文";
	expect(sanitizeSectionPayload(inline), `行内标记不得被缩进：${JSON.stringify(sanitizeSectionPayload(inline))}`).toBe(inline);
	const zeroWidthBody = "夹杂\u200b零宽的普通正文";
	expect(sanitizeSectionPayload(zeroWidthBody), "正文中的零宽字符必须逐字节保留").toBe(zeroWidthBody);
});

it("Persona：rename 失败只清本次独占的 tmp，占位目标与临时哨兵都原样保留", async () => {
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { stewardPaths } = __load5;
	const { writeMemberPersona } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-persona-atomic-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.agents, { recursive: true });
		const file = join(paths.agents, "w1.md");
		// Aim the target at a dir: renaming a file onto a dir always fails, so the failure is reproducible.
		mkdirSync(file, { recursive: true });
		writeFileSync(join(file, "keep.txt"), "占位目录里的旧内容");
		const sentinel = `${file}.${process.pid}.tmp`;
		writeFileSync(sentinel, "预存哨兵");
		let failed;
		try {
			writeMemberPersona(paths, "w1", "新人设");
		} catch (error) {
			failed = error;
		}
		expect(failed, "目标被目录占住时人设写入必须失败").toBeTruthy();
		expect(statSync(file).isDirectory(), "写失败不得动旧目标").toBeTruthy();
		expect(readFileSync(join(file, "keep.txt"), "utf8"), "旧目标内容必须原样保留").toBe("占位目录里的旧内容");
		expect(readFileSync(sentinel, "utf8"), "预存同名 tmp 不是本次创建，必须原样保留").toBe("预存哨兵");
		expect(readdirSync(paths.agents).every((name) => name === "w1.md" || name === `w1.md.${process.pid}.tmp`), `rename 失败不得残留本次 tmp：${JSON.stringify(readdirSync(paths.agents))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("回执摘要：失败回执与长答复都把「(see …)」后缀算进 600 上限，主文本与后缀仍可读", async () => {
	const { summarizeReceipt } = __load2;
	const reportFileName = "t-report-limit.md";
	const error = `E${"x".repeat(620)}`;
	const failure = summarizeReceipt("", error, "t-error-limit", reportFileName, 600);
	expect(failure.length, `失败回执不得超过 600，实际 ${failure.length}`).toBeLessThanOrEqual(600);
	expect(failure.includes("(see ") && failure.includes(reportFileName), `失败回执必须保留 (see …) 后缀：${failure}`).toBeTruthy();
	expect(failure.startsWith(`[task t-error-limit failed] E`), `失败回执必须保留主文本开头：${failure}`).toBeTruthy();

	const longReply = `结论：${"正文".repeat(305)}`;
	const long = summarizeReceipt(longReply, undefined, "t-long-limit", reportFileName, 600);
	expect(long.length, `长答复回执不得超过 600，实际 ${long.length}`).toBeLessThanOrEqual(600);
	expect(long.includes("summarized") && long.includes(reportFileName), `长答复回执必须保留 summarized 后缀：${long}`).toBeTruthy();
	expect(long.startsWith("结论：正文"), `长答复回执必须保留主文本开头：${long}`).toBeTruthy();
});

it("M13：`--password/--api-key` 这类空格取值的命令行参数也要脱敏，不得原样进超时诊断", () => {
	// The timeout diagnostic (toolSummary) eventually lands in reports and receipts: M13 only recognises `KEY=value` assignments, so
	// a long option passing its value after a space (`deploy --password <plaintext>`) is written through verbatim.
	const command = "deploy --password hunter2plain --api-key AKIA1234567890 --region cn-north-1";
	const summary = hostModule.describeToolForTimeout("bash", { command }).toolSummary;
	expect(!summary.includes("hunter2plain"), `超时摘要不得含 --password 的明文：${summary}`).toBeTruthy();
	expect(!summary.includes("AKIA1234567890"), `超时摘要不得含 --api-key 的明文：${summary}`).toBeTruthy();
	expect(summary.includes("deploy") && summary.includes("--password"), `参数名与命令头要保留可读性：${summary}`).toBeTruthy();

	const redacted = hostModule.redactCommandSecrets(command);
	expect(!redacted.includes("hunter2plain") && !redacted.includes("AKIA1234567890"), `redactCommandSecrets 应遮蔽空格取值：${redacted}`).toBeTruthy();
	expect(redacted.includes("--region cn-north-1"), `非敏感选项不该被误伤：${redacted}`).toBeTruthy();
});

it("M13：相邻 flag 不得被前一个无值敏感选项吞掉，值型空格/等号/引号与幂等一并对齐", () => {
	// `--no-auth --api-key <value>`: `--no-auth` itself carries the AUTH keyword but no value, so in one combined regex it swallows
	// `--api-key` as its own value and the real secret stays verbatim in the summary.
	const secret = "AKIAZXCVBNM12345678";
	const command = `deploy --no-auth --api-key ${secret} --region cn-north-1`;
	const redacted = hostModule.redactCommandSecrets(command);
	expect(!redacted.includes(secret), `相邻 flag 之后的 --api-key 值必须脱敏：${redacted}`).toBeTruthy();
	expect(redacted.includes("--no-auth"), `无值的敏感选项名本身原样保留：${redacted}`).toBeTruthy();
	expect(redacted.includes("--region cn-north-1"), `非敏感选项不该被误伤：${redacted}`).toBeTruthy();
	const summary = hostModule.describeToolForTimeout("bash", { command }).toolSummary;
	expect(!summary.includes(secret), `超时摘要同样不得含相邻 flag 后的明文：${summary}`).toBeTruthy();
	// Value forms: equals / double quotes / single quotes must all be covered, and the result must not be re-mangled (idempotent).
	const eq = hostModule.redactCommandSecrets(`--password=${secret}`);
	const quoted = hostModule.redactCommandSecrets(`--token "${secret}"`);
	const single = hostModule.redactCommandSecrets(`--secret-key '${secret}'`);
	expect(!eq.includes(secret) && !quoted.includes(secret) && !single.includes(secret), `等号/引号形取值都要脱敏：${eq} | ${quoted} | ${single}`).toBeTruthy();
	for (const once of [eq, quoted, single, redacted]) {
		expect(hostModule.redactCommandSecrets(once), `二次脱敏必须幂等：${once}`).toBe(once);
	}
	// A trailing flag with no value and ordinary prose are not hit by mistake.
	expect(hostModule.redactCommandSecrets("deploy --api-key"), "没有取值的敏感选项保持原样").toBe("deploy --api-key");
	expect(hostModule.redactCommandSecrets("token 说明见文档"), "散文里的 token 不是命令行参数").toBe("token 说明见文档");
	// Multi-line logs: the newline after a valueless sensitive option must not swallow the next line's error header, while a same-line tab-separated value is still masked.
	const multiline = "deploy --no-auth\nError: connection refused\nNext: retry";
	expect(hostModule.redactCommandSecrets(multiline), `换行不得被 --no-auth 跨行吞并：${hostModule.redactCommandSecrets(multiline)}`).toBe(multiline);
	const tabSecret = hostModule.redactCommandSecrets(`deploy --api-key\t${secret}`);
	expect(!tabSecret.includes(secret), `同行 Tab 分隔的敏感参数值仍应脱敏：${tabSecret}`).toBeTruthy();
});

it("M13：任务失败结算的回执、tracker 与 timeline.jsonl 一律脱敏，不得泄露命令行密钥", async () => {
	const { summarizeReceipt } = __load2;
	const secret = "sk-stewardleaktest987654321";
	const rawErr = `curl --token ${secret} --password=plainpass99 failed`;
	const summary = summarizeReceipt("", rawErr, "t-m13-receipt", "t-m13-receipt.md");
	expect(!summary.includes(secret) && !summary.includes("plainpass99"), `summarizeReceipt 不得泄露失败原因中的密钥：${summary}`).toBeTruthy();

	const { dir, paths } = freshProject("m13-settle-viz");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "乙一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const vizEvents: Array<{ kind?: string; messageKind?: string; taskId?: string }> = [];
	const rt = new StewardRuntime({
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
		const created = await rt.createTask("w1", "触发失败脱敏测试");
		await rt.settlePending(5_000);
		expect(receipts.length, "应向 boss 投递失败回执").toBeGreaterThan(0);
		const joinedReceipts = receipts.join("\n");
		expect(!joinedReceipts.includes(secret) && !joinedReceipts.includes("plainpass99"), `失败回执不得泄露密钥：${joinedReceipts}`).toBeTruthy();
		const receiptViz = vizEvents.filter((event) => event.kind === "message" && event.messageKind === "receipt" && event.taskId === created.taskId);
		expect(receiptViz.length, `onViz 应收到本次失败回执事件（将写入 timeline.jsonl）：${JSON.stringify(vizEvents)}`).toBeGreaterThan(0);
		const serializedViz = JSON.stringify(receiptViz);
		expect(!serializedViz.includes(secret) && !serializedViz.includes("plainpass99"), `timeline.jsonl 落盘事件不得泄露未脱敏密钥：${serializedViz}`).toBeTruthy();
		const statusNote = rt.tracker.get("w1")?.note ?? "";
		expect(!statusNote.includes(secret) && !statusNote.includes("plainpass99"), `tracker 状态备注不得泄露密钥：${statusNote}`).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("prompts：直属规模阈值默认 7 不改写、设 0 整段剔除提醒、非默认阈值只换数字", () => {
	// Template contract: the translated staffing-*.md all say `7+ direct reports`.
	const enEmpty = "- **High difficulty**: multi-round rework / cross-module coordination / 7+ direct reports) use `hire`.";
	const enExisting = "- **Dept setup**: When 7+ direct reports exist, a large-scale multi-round refactor is planned, or multiple independent function lines appear, directly use `hire`.";

	// 1) Default 7 (or unconfigured): byte-for-byte unchanged.
	expect(applyDirectSpanThreshold(enEmpty)).toBe(enEmpty);
	expect(applyDirectSpanThreshold(enEmpty, 7)).toBe(enEmpty);

	// 2) Set to 0 to disable: the whole reminder sentence is removed, with no half sentence left.
	const zeroEmpty = applyDirectSpanThreshold(enEmpty, 0);
	const zeroExisting = applyDirectSpanThreshold(enExisting, 0);
	expect(!zeroEmpty.includes("direct reports") && zeroEmpty.includes("cross-module coordination)"), `阈值 0 只剔除提醒：${zeroEmpty}`).toBeTruthy();
	expect(
		!zeroExisting.includes("7+ direct reports") && zeroExisting.includes("When multiple independent function lines appear, "),
		`阈值 0 只剔除提醒且余句完整：${zeroExisting}`,
	).toBeTruthy();
	expect(
		!zeroEmpty.includes("At or") && !zeroExisting.includes("At or"),
		`阈值 0 不得出现残缺半句 "At or"：${zeroEmpty} | ${zeroExisting}`,
	).toBeTruthy();
	expect(!/ or ,/g.test(zeroEmpty) && !/ or ,/g.test(zeroExisting), `阈值 0 不得残留 " or ,"：${zeroEmpty} | ${zeroExisting}`).toBeTruthy();
	expect(!/\/\s*\)/.test(zeroEmpty) && !/ or\b.*call for/.test(zeroExisting), `阈值 0 不得残留半句：${zeroEmpty} | ${zeroExisting}`).toBeTruthy();

	// Regression: applied to both real templates, turning it off at 0 leaves the syntax complete and no default threshold behind.
	const zeroRealEmpty = applyDirectSpanThreshold(STAFFING_EMPTY_PROMPT, 0);
	const zeroRealExisting = applyDirectSpanThreshold(STAFFING_EXISTING_TEMPLATE, 0);
	for (const out of [zeroEmpty, zeroExisting, zeroRealEmpty, zeroRealExisting]) {
		expect(!out.includes("7+ direct reports"), `阈值 0 不得残留默认阈值：${out}`).toBeTruthy();
		expect(!out.includes("At or") && !/ or ,/.test(out), `阈值 0 不得出现残缺英文：${out}`).toBeTruthy();
	}
	expect(zeroRealExisting.includes("When multiple independent function lines appear, ")).toBeTruthy();

	// 3) Non-default threshold: only the number is replaced and the remaining wording stays put.
	const fourEmpty = applyDirectSpanThreshold(enEmpty, 4);
	const fourExisting = applyDirectSpanThreshold(enExisting, 4.9);
	expect(fourEmpty.includes("cross-module coordination / 4+ direct reports) use `hire`."), `阈值 4 只换数字：${fourEmpty}`).toBeTruthy();
	expect(
		fourExisting.includes("When 4+ direct reports exist, a large-scale multi-round refactor is planned, or multiple independent function lines appear"),
		`阈值 4.9 向下取整为 4：${fourExisting}`,
	).toBeTruthy();
	expect(!fourEmpty.includes("7+") && !fourExisting.includes("7+"), "替换后不得残留默认阈值字面").toBeTruthy();
});

it("prompts & tools：plan 引导模型在阶段切换时与下一步工具并行更新，且工具描述不含宿主内部术语", () => {
	const memberTemplate = readFileSync(join(process.cwd(), "src/prompts/member.md"), "utf8");
	const managerTemplate = readFileSync(join(process.cwd(), "src/prompts/manager.md"), "utf8");
	for (const [label, text] of [
		["boss.md", BOSS_PROMPT],
		["member.md", memberTemplate],
		["manager.md", managerTemplate],
	] as const) {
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
