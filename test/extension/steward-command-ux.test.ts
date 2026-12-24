import { expect, it } from "vitest";
import * as __load7 from "../../src/extension/command-help.js";
import * as __load6 from "../../src/extension/steward.js";
import * as __load5 from "../../src/team/types.js";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import { formatAllCommandsHelp, formatSubcommandHelp } from "../../src/extension/command-help.js";
import { evaluateHire } from "../../src/team/hire.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeCmdDeps, type CommandDeps } from "./helpers/make-command-deps.js";

/** pi-steward repo root (tests read and write in-repo files such as README and scripts). */
const root = fileURLToPath(new URL("../../", import.meta.url));


it("M12: /steward attach leaves the task title alone (and no longer clears tasks on the side)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const { deps, calls } = makeCmdDeps(dir);
	await runStewardCommand("attach", deps);
	expect(calls.attached, `attach must attach the panel exactly once, actual: ${calls.attached}`).toBe(1);
	expect(calls.title.length, `attach must not change the title, actual writes: ${JSON.stringify(calls.title)}`).toBe(0);
	// A bare /steward keeps the old "clear the title + attach the panel" semantics; this case must not be changed along with it.
	await runStewardCommand("", deps);
	expect(calls.title.length === 1 && calls.title[0] === undefined, `a bare /steward must clear the title, actual: ${JSON.stringify(calls.title)}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});


it("M12: /steward delivery uses the parsed mode (not the second character of the raw string)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const { deps, calls } = makeCmdDeps(dir);
	await runStewardCommand("delivery queue", deps);
	expect(deps.runtime.config.bossDelivery, `must switch to queue, actual: ${deps.runtime.config.bossDelivery}`).toBe("queue");
	const saved = JSON.parse(readFileSync(deps.runtime.paths.config, "utf8"));
	expect(saved.bossDelivery, `the config must be persisted as queue, actual: ${JSON.stringify(saved)}`).toBe("queue");
	// Invalid arguments: nothing is written, only the usage hint is emitted.
	await runStewardCommand("delivery bogus", deps);
	expect(deps.runtime.config.bossDelivery, `an invalid argument must not change the config, actual: ${deps.runtime.config.bossDelivery}`).toBe("queue");
	expect(JSON.parse(readFileSync(deps.runtime.paths.config, "utf8")).bossDelivery, "an invalid argument must not be written to disk either").toBe("queue");
	expect(calls.notify.some((t) => t.includes("不是合法模式") && t.includes("steer|queue")), `must print the usage hint, actual: ${calls.notify.join(" | ")}`).toBeTruthy();
	writeFileSync(deps.runtime.paths.config, "[]", "utf8");
	await runStewardCommand("delivery steer", deps);
	expect(readFileSync(deps.runtime.paths.config, "utf8"), "an invalid config format must leave the original file intact").toBe("[]");
	expect(deps.runtime.config.bossDelivery, "a failed disk write must keep the previous delivery mode").toBe("queue");
	rmSync(dir, { recursive: true, force: true });
});


it("M12: /steward switch recognises codenames; a duplicated codename errors instead of guessing", async () => {
	// This case needs a real runtime: codename resolution happens inside runtime.focusOn, so a fake runtime could only prove
	// that the argument is forwarded, not whether it is recognised or resolves to the wrong member.
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const paths = stewardPaths(dir);
	// Verbatim Chinese regression: the real runtime reads config from disk, so write zh first (the default is en).
	mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ language: "zh" }), "utf8");
	const team = loadTeam(paths);
	// Regular hiring rejects duplicate codenames (correctly), so the roster is written directly here to
	// simulate a duplicate left by legacy data or manual editing — the command layer still must not guess a member.
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	const twin = { name: "w2", codename: "duplicate", role: "worker", department: "docs", hiredAt: "", sessionFile: "" };
	team.members["w2"] = { ...twin, department: "" } as unknown as (typeof team)["members"][string];
	team.members["w3"] = { ...twin, name: "w3" } as unknown as (typeof team)["members"][string];
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const { deps, calls } = makeCmdDeps(dir);
	deps.runtime = runtime;
	await runStewardCommand("switch Alex", deps);
	expect(runtime.focus, `codename "Alex" must switch to w1, actual: ${runtime.focus}`).toBe("w1");
	expect(calls.notify.some((t) => t.includes("Alex")), `the notice must mention switching to Alex, actual: ${calls.notify.join(" | ")}`).toBeTruthy();
	await runStewardCommand("switch duplicate", deps);
	expect(runtime.focus, `a duplicate codename must not switch members (and never guess), actual: ${runtime.focus}`).toBe("w1");
	// #46: focusOn now carries `messageZh`, so under zh config the refusal must arrive in Chinese while still pointing at the internal name.
	expect(calls.notify.some((t) => t.includes("\u4ee3\u53f7") && t.includes("\u4ee3\u53f7\u300cduplicate\u300d\u88ab 2 \u540d\u6210\u5458\u4f7f\u7528") && t.includes("switch w2")), `a duplicate codename must error in zh and point the way, actual: ${calls.notify.join(" | ")}`).toBeTruthy();
	// The internal name still works.
	await runStewardCommand("switch w3", deps);
	expect(runtime.focus, `the internal name must still work, actual: ${runtime.focus}`).toBe("w3");
	await runStewardCommand("switch", deps);
	expect(calls.notify.at(-1)?.includes("▸ 2. duplicate(w3)"), "the switchable list is grouped by department and highlights the current index").toBeTruthy();
	await runStewardCommand("switch 3", deps);
	expect(runtime.focus, "index 3 must point at the third member after grouping").toBe("w2");
	await runStewardCommand("switch 1", deps);
	expect(runtime.focus, "a pure number switches by index").toBe("w1");
	team.members["1"] = { ...twin, name: "1", codename: "numeric name", department: "" } as unknown as (typeof team)["members"][string];
	saveTeam(paths, team);
	await runStewardCommand("switch name:1", deps);
	expect(runtime.focus, "a purely numeric name in a legacy roster can still be switched to explicitly").toBe("1");
	await runStewardCommand("switch 99", deps);
	expect(runtime.focus === "1" && calls.notify.at(-1)?.includes("没有编号 99"), "an invalid index must not move the focus").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ================ Approval: first batch, expansion and hard cap ================
it("doc contract: the three hire-approval threshold factors match the README description", async () => {
	const { DEFAULT_CONFIG: config } = __load5;
	const mk = (n: number) => {
		const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} } as unknown as Parameters<typeof evaluateHire>[0];
		for (let i = 0; i < n; i++) {
			(team.members as Record<string, unknown>)[`m${i}`] = { name: `m${i}`, codename: `m${i}`, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
		}
		return team;
	};
	const rows: Array<[number, number]> = [
		[0, 1],
		[0, 3],
		[3, 1],
		[3, 6],
		[8, 1],
		[9, 1],
		[9, 3],
		[10, 3],
		[11, 4],
		[7, 4],
		[config.maxTeamSize - 1, 1],
		[config.maxTeamSize - 1, 5],
	];
	for (const [current, batch] of rows) {
		const v = evaluateHire(mk(current), config, batch);
		if (current + batch > config.maxTeamSize) {
			expect(!v.allowed, `${current}+${batch} exceeds the hard cap and must be rejected`).toBeTruthy();
			continue;
		}
		expect(v.allowed, `${current}+${batch} within maxTeamSize must be allowed: ${v.reason}`).toBeTruthy();
		expect(v.needsApproval, `${current}+${batch} within maxTeamSize must join directly without approval, actual: ${v.reason}`).toBe(false);
		expect(v.smallQuota, `${current}+${batch} within maxTeamSize must mark smallQuota=true`).toBe(true);
	}
	const readme = readFileSync(join(root, "README.md"), "utf8");
	expect(/maxTeamSize/i.test(readme), "the README must state the maxTeamSize hard cap").toBeTruthy();
	expect(/no approval/i.test(readme), "the README must state that hiring within maxTeamSize needs no approval").toBeTruthy();
});


it("dedicated help: /steward -h and every subcommand -h/--help print usage with no side effects, and task bodies containing -h are not intercepted", async () => {
	const { SUBCOMMAND_LIST } = __load7;
	const { parseStewardCommand, runStewardCommand } = __load6;

	// 1) SUBCOMMANDS and the help list match exactly, so no help entry can be missing.
	const stewardSrc = readFileSync(join(root, "src/extension/steward.ts"), "utf8");
	const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(stewardSrc)?.[1] ?? "";
	const registeredSubs = [...block.matchAll(/"([a-z]+)"/g)].map((m) => m[1] ?? "");
	expect(registeredSubs.length === SUBCOMMAND_LIST.length && registeredSubs.every((s) => (SUBCOMMAND_LIST as readonly string[]).includes(s)), `SUBCOMMANDS must match the command-help.ts list: registered=${registeredSubs.join(",")} help=${SUBCOMMAND_LIST.join(",")}`).toBeTruthy();

	// 2) Build deps with side-effect probes: no -h/--help call may trigger real execution.
	const dir = mkdtempSync(join(tmpdir(), "steward-help-test-"));
	let sideEffects = 0;
	const notices: Array<{ text: string; level?: string }> = [];
	const deps = {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => { sideEffects++; return { ok: true, who: "boss" }; },
			config: { bossDelivery: "auto", language: "zh" },
			paths: { config: join(dir, "config.json"), plan: join(dir, "plan.md"), planDraft: join(dir, "plan.draft.md"), root: dir, teamName: "default" },
			blockedByDraft: () => undefined,
			hireBlock: () => undefined,
			setTask: () => { sideEffects++; },
			hire: async () => { sideEffects++; return { ok: true, message: "" }; },
			fire: async () => { sideEffects++; return { ok: true, message: "" }; },
			stopWork: async () => { sideEffects++; return { ok: true, message: "" }; },
			pauseWork: async () => { sideEffects++; return { ok: true, pausedTasks: 0, pausedMembers: [], message: "" }; },
			resumeWork: async () => { sideEffects++; return { ok: true, resumedTasks: 0, resumedMembers: [], message: "" }; },
			compactWork: async () => { sideEffects++; return { ok: true, message: "" }; },
			pendingApproval: () => undefined,
			createDepartment: async () => { sideEffects++; return { ok: true, message: "" }; },
			appointManager: async () => { sideEffects++; return { ok: true, message: "" }; },
			departmentLines: () => [],
			suspendDepartment: async () => { sideEffects++; return { ok: true, message: "" }; },
			recall: async () => { sideEffects++; return { ok: true, message: "" }; },
			recalls: () => [],
			directMembers: () => [],
			codenameOf: (n: string) => n,
			stopAndWait: async () => { sideEffects++; },
			worktreeList: () => [],
			inspectWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			mergeWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			discardWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			discardAllWorktrees: () => { sideEffects++; return { ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }; },
		},
		ui: {
			enter: () => { sideEffects++; },
			attach: () => { sideEffects++; },
			exit: () => { sideEffects++; },
			refresh: () => { sideEffects++; },
		},
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string, level?: string) => notices.push({ text, level }),
				confirm: async () => { sideEffects++; return true; },
			},
		},
		resetAll: () => { sideEffects++; },
		reviewPendingHire: async () => { sideEffects++; },
		openView: () => { sideEffects++; return true; },
		openCost: () => { sideEffects++; return true; },
	};

	try {
		// Root-command overview: -h / --help / help
		for (const input of ["-h", "--help", "help"]) {
			notices.length = 0;
			await runStewardCommand(input, deps as unknown as CommandDeps);
			// Fixture config.language = "zh": the help entry emits Chinese via `currentLang`, keeping the pre-migration copy verbatim.
			expect(notices.length === 1 && notices[0]?.level === "info" && notices[0]?.text.includes("pi-steward 专属命令总览") && notices[0]?.text.includes("/steward team"), `/steward ${input} must print the full overview help: ${JSON.stringify(notices)}`).toBeTruthy();
		}

		// Every registered subcommand supports -h and --help and produces no side effects.
		for (const sub of registeredSubs) {
			for (const flag of ["-h", "--help"]) {
				notices.length = 0;
				await runStewardCommand(`${sub} ${flag}`, deps as unknown as CommandDeps);
				expect(notices.length === 1 && notices[0]?.level === "info" && notices[0]?.text.includes(`/steward ${sub}`) && notices[0]?.text.includes("用法："), `/steward ${sub} ${flag} must print the detailed usage of that command: ${JSON.stringify(notices)}`).toBeTruthy();
			}
		}

		// Multi-level subcommands followed by -h (such as team create -h, worktree drop -h) and help [subcommand]
		for (const input of ["team create -h", "worktree drop --help", "help hire", "-h clear"]) {
			notices.length = 0;
			await runStewardCommand(input, deps as unknown as CommandDeps);
			expect(notices.length === 1 && notices[0]?.level === "info" && notices[0]?.text.includes("用法："), `/steward ${input} must show the matching help`).toBeTruthy();
		}
		expect(sideEffects, `no -h / --help / help call may trigger side effects, actual triggers: ${sideEffects}`).toBe(0);

		// Natural-language tasks containing -h must not be misread as help requests.
		const bareTask = parseStewardCommand("add a -h flag to the script");
		expect(bareTask.sub === "" && bareTask.task === "add a -h flag to the script", "a natural-language task containing -h must still be handed to boss as a task").toBeTruthy();
		notices.length = 0;
		await runStewardCommand("start add a -h flag to the script", deps as unknown as CommandDeps);
		expect(sideEffects > 0 && notices.length === 0, "a task body containing -h after start must not be intercepted as help").toBeTruthy();

		const docsHelp = execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs"), "-h"], { cwd: root, encoding: "utf8" });
		expect(docsHelp.includes("Usage:") && docsHelp.includes("--verbose"), `check-docs.mjs -h must print usage: ${docsHelp}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("view: a failed open must produce a visible receipt (notify when available, stderr without UI), success adds no extra notice", async () => {
	const notes: Array<{ text: string; level?: string }> = [];
	const base = {
		runtime: { members: () => [] },
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		resetAll() {},
		reviewPendingHire: async () => {},
	};
	const runView = async (hasUI: boolean, openView: () => boolean, lang?: "en" | "zh") => {
		notes.length = 0;
		await runStewardCommand("view", {
			...base,
			runtime: lang ? { members: () => [], config: { language: lang } } : base.runtime,
			ctx: {
				cwd: tmpdir(),
				hasUI,
				ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true },
			},
			openView,
		} as unknown as CommandDeps);
		return notes;
	};

	const okNotes = await runView(true, () => true);
	expect(okNotes.length, `a successful view open must add no extra notice: ${JSON.stringify(okNotes)}`).toBe(0);

	const rpcNotes = await runView(true, () => false);
	expect(rpcNotes.length === 1 && rpcNotes[0]?.level === "warning" && rpcNotes[0]?.text.includes("The visual view needs an interactive terminal"), `when notify is available but the host refuses to open, the command must emit a warning receipt: ${JSON.stringify(rpcNotes)}`).toBeTruthy();
	// Two paths: switching the same entry to zh must return the pre-migration Chinese verbatim, never the en source.
	const zhNotes = await runView(true, () => false, "zh");
	expect(zhNotes.length === 1 && zhNotes[0]?.text === "可视化视图需要交互终端（去掉 -p）", `under the zh fixture the view failure receipt must keep the Chinese copy verbatim: ${JSON.stringify(zhNotes)}`).toBeTruthy();

	const stderr: string[] = [];
	const originalWrite = process.stderr.write;
	process.stderr.write = ((chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		const noUiNotes = await runView(false, () => false);
		expect(noUiNotes.length, `without UI notify must still be called once (a no-op on the real host): ${JSON.stringify(noUiNotes)}`).toBe(1);
	} finally {
		process.stderr.write = originalWrite;
	}
	expect(stderr.join("").includes("The visual view needs an interactive terminal"), `in print/no-UI mode the failure must be written to stderr: ${JSON.stringify(stderr)}`).toBeTruthy();

	// plan's existing notice boundary: when the view refuses, keep one warning plus the text fallback (2 notices total, no duplicates).
	notes.length = 0;
	await runStewardCommand("plan", {
		...base,
		runtime: { ...base.runtime, getTaskText: () => "task plan body" },
		ctx: {
			cwd: tmpdir(),
			hasUI: true,
			ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true },
		},
		openView: () => false,
	} as unknown as CommandDeps);
	expect(notes.length === 2 && notes[0]?.level === "warning" && notes[0]?.text.includes("The visual view needs an interactive terminal") && notes[1]?.level === "info" && notes[1]?.text.includes("task plan body"), `a failed plan open must keep one warning and fall back to the plan body: ${JSON.stringify(notes)}`).toBeTruthy();
});

// --------- M13: non-interactive (print/JSON) plain-text report output ---------
// In print (`-p`) and JSON modes Pi has `hasUI === false` and `ui.notify` is a no-op (the real host uses noOpUIContext),
// so the report body must go to stderr while stdout belongs to the host event stream. TUI/RPC still use notify only, never stderr.
it("M13: plan/cost write to stderr without UI, only notify under TUI/RPC, and never pollute stdout", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m13-"));
	const { deps } = makeCmdDeps(dir);
	deps.runtime.costReport = () => [
		{ who: "Alex", tokens: 1200, cost: 0.25, usage: { input: 600, output: 600, cacheRead: 0, cacheWrite: 0, total: 1200 } },
	];
	const stderr: string[] = [];
	const stdout: string[] = [];
	const exits: Array<number | undefined> = [];
	const notify: string[] = [];
	const original = { err: process.stderr.write, out: process.stdout.write, exit: process.exit, notify: deps.ctx.ui.notify };
	process.stderr.write = ((chunk: unknown) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
	process.stdout.write = ((chunk: unknown) => { stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
	process.exit = ((code?: number) => { exits.push(code); throw new Error(`report commands must not exit the process directly (code=${code})`); }) as unknown as typeof process.exit;
	try {
		// print / JSON: real-host noOpUI with hasUI=false, so notify receives nothing
		deps.ctx.hasUI = false;
		deps.ctx.ui.notify = () => {};
		await runStewardCommand("plan", deps);
		await runStewardCommand("plan --plain", deps);
		await runStewardCommand("cost", deps);
		await runStewardCommand("cost --plain", deps);
		await runStewardCommand("cost detail --plain", deps);
		await runStewardCommand("cost goals", deps);
		expect(stderr.join("").includes("当前没有活跃的执行计划。") && stderr.join("").includes("Alex"), `without UI plan/cost must write the body to stderr: ${stderr.join("")}`).toBeTruthy();
		expect(stderr.join("").includes("暂无可按目标树统计的任务记录"), `cost goals must write to stderr too: ${stderr.join("")}`).toBeTruthy();
		expect(stdout.length, `the extension must not write stdout in print/JSON mode (it would pollute the event stream): ${stdout.join("")}`).toBe(0);

		// TUI / RPC: hasUI=true, notify only, stderr untouched
		const stderrBefore = stderr.length;
		deps.ctx.hasUI = true;
		deps.ctx.ui.notify = (text: string) => notify.push(text);
		await runStewardCommand("plan", deps);
		await runStewardCommand("cost --plain", deps);
		expect(notify.length === 2 && notify[0]?.includes("执行计划") && notify[1]?.includes("Alex"), `TUI/RPC must keep using notify: ${JSON.stringify(notify)}`).toBeTruthy();
		expect(stderr.length, `TUI/RPC must not write extra stderr: ${stderr.slice(stderrBefore).join("")}`).toBe(stderrBefore);
	} finally {
		process.stderr.write = original.err;
		process.stdout.write = original.out;
		process.exit = original.exit;
		deps.ctx.ui.notify = original.notify;
	}
	expect(exits.length, `report commands must not call process.exit: ${JSON.stringify(exits)}`).toBe(0);
	rmSync(dir, { recursive: true, force: true });
});

it("i18n gate: the command overview and help details differ across languages and en has no Chinese left (line-by-line checks live in command-help-i18n.test.ts)", () => {
	const cjk = /[\u4e00-\u9fff]/;
	// Overview: en by default vs an explicit zh call — the two must really differ and only swap copy, not line counts.
	const en = formatAllCommandsHelp();
	const zh = formatAllCommandsHelp("zh");
	expect(en.includes("pi-steward command overview"), `en overview title: ${en.split("\n")[0]}`).toBe(true);
	expect(zh.includes("pi-steward 专属命令总览"), `zh overview title: ${zh.split("\n")[0]}`).toBe(true);
	expect(en === zh, "the overview cannot be one shared copy across languages (an unmigrated en or an accidentally edited zh trips this)").toBe(false);
	expect(en.split("\n").length, "both overviews must have the same line count").toBe(zh.split("\n").length);
	expect(cjk.test(en), `the en overview still contains Chinese:\n${en}`).toBe(false);

	// The `help` subcommand detail: equally self-consistent bilingual (no lang means en).
	const enHelp = formatSubcommandHelp("help") ?? "";
	const zhHelp = formatSubcommandHelp("help", "zh") ?? "";
	expect(enHelp.startsWith("/steward help —— ") && zhHelp.startsWith("/steward help —— "), `/steward help detail title: en=${enHelp.split("\n")[0]} / zh=${zhHelp.split("\n")[0]}`).toBe(true);
	expect(enHelp.includes("Usage:") && zhHelp.includes("用法："), "the /steward help usage label must follow the language").toBe(true);
	expect(enHelp === zhHelp, "the /steward help details cannot be identical across languages").toBe(false);
	expect(cjk.test(enHelp), `the /steward help en details still contain Chinese:\n${enHelp}`).toBe(false);
});

// Human-facing cost-report copy goes through `renderCostReport({ lang })`: it used to be en under a dirty config,
// so zh users never saw the Chinese total line. This case guards that the real entry forwards the language.
it("cost: the report language follows the config (zh prints the Chinese total line, en prints Total, and the two differ)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cost-lang-"));
	const report = async (language: "en" | "zh") => {
		const { deps } = makeCmdDeps(dir);
		deps.runtime.config = { bossDelivery: "auto", language };
		// The total line appears only with two or more member rows (metrics.ts: `lines.length > 1 || input.boss`); a single row prints just the member line.
		const usage = { input: 600, output: 600, cacheRead: 0, cacheWrite: 0, total: 1200 };
		deps.runtime.costReport = () => [
			{ who: "yan", name: "yan", tokens: 1200, cost: 0.25, usage },
			{ who: "shen", name: "shen", tokens: 800, cost: 0.1, usage: { ...usage, total: 800 } },
		];
		const notes: string[] = [];
		deps.ctx.hasUI = true;
		deps.ctx.ui.notify = (text: string) => notes.push(text);
		await runStewardCommand("cost", deps);
		return notes.join("\n");
	};
	const zh = await report("zh");
	const en = await report("en");
	expect(zh.includes("合计"), `the cost report must print the Chinese total line under a zh config (otherwise lang was not forwarded): ${zh}`).toBeTruthy();
	expect(en.includes("Total") && !en.includes("合计"), `the cost report must not print Chinese under an en config: ${en}`).toBeTruthy();
	expect(zh === en, "the cost report cannot be one shared copy across languages").toBe(false);
});

it("quoted space-bearing member arguments work for stop, recall, switch, and profile", async () => {
	const calls: string[] = [];
	const notices: string[] = [];
	const deps = {
		runtime: {
			lines: () => [{ name: "w1", codename: "Ada Lovelace", role: "worker", department: "", state: "idle" }],
			departmentLines: () => [],
			config: { bossDelivery: "steer", language: "en" },
			stopWork: async (target: string) => {
				calls.push(`stop:${target}`);
				return { ok: true, message: "stopped" };
			},
			recall: async (target: string, opts?: { department?: boolean }) => {
				calls.push(`recall:${target}:${opts?.department === true}`);
				return { ok: true, message: "recalled" };
			},
			recalls: () => [],
			focus: undefined,
			focusOn: (target?: string) => {
				calls.push(`focus:${target ?? "boss"}`);
				return { ok: true, who: target ?? "boss" };
			},
			getMemberProfilesText: (opts: { member?: string; module?: string }) => {
				calls.push(`profile:${opts.member ?? ""}:${opts.module ?? ""}`);
				return "profiles";
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, hasUI: true, ui: { notify: (text: string) => notices.push(text), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};

	await runStewardCommand('stop "Ada Lovelace"', deps as unknown as CommandDeps);
	await runStewardCommand('recall "Ada Lovelace"', deps as unknown as CommandDeps);
	await runStewardCommand('switch "Ada Lovelace"', deps as unknown as CommandDeps);
	await runStewardCommand('switch name:"w1"', deps as unknown as CommandDeps);
	await runStewardCommand('profile "Ada Lovelace" --module workflow', deps as unknown as CommandDeps);
	expect(
		calls.join("|"),
		`quoted codenames must reach every single-target command: ${calls.join("|")}`,
	).toBe("stop:w1|recall:w1:false|focus:w1|focus:w1|profile:w1:workflow");

	notices.length = 0;
	const before = calls.length;
	await runStewardCommand('stop "Ada Lovelace', deps as unknown as CommandDeps);
	expect(calls.length === before && notices.length === 1, `an unclosed quote must not stop anyone: ${JSON.stringify(notices)}`).toBe(true);
});

it("broken team.json: switch boss does not read runtime.lines, and other CLI parsers degrade instead of throwing early", async () => {
	let linesCalls = 0;
	const calls: string[] = [];
	const notices: Array<{ text: string; level?: string }> = [];
	const deps = {
		runtime: {
			lines: () => {
				linesCalls += 1;
				throw new Error("invalid JSON in team.json");
			},
			departmentLines: () => [],
			config: { bossDelivery: "steer", language: "en" },
			focus: "w1",
			focusOn: (target?: string) => {
				calls.push(`focus:${target ?? "boss"}`);
				return { ok: true, who: target ?? "boss" };
			},
			stopWork: async (target: string) => {
				calls.push(`stop:${target}`);
				return { ok: true, message: "stopped" };
			},
			recall: async (target: string) => {
				calls.push(`recall:${target}`);
				return { ok: true, message: "recalled" };
			},
			recalls: () => [],
			getMemberProfilesText: (opts: { member?: string }) => {
				calls.push(`profile:${opts.member ?? ""}`);
				return "profiles";
			},
			compactWork: async (target: string, instructions?: string) => {
				calls.push(`compact:${target}:${instructions ?? ""}`);
				return { ok: true, message: "compacted" };
			},
			fire: async (names: string[]) => {
				calls.push(`fire:${names.join(",")}`);
				return { ok: true, message: "fired" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, hasUI: true, ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	const run = (command: string) => runStewardCommand(command, deps as unknown as CommandDeps);

	await run("switch boss");
	expect(linesCalls, "switch boss must not read runtime.lines").toBe(0);
	expect(calls.at(-1), `switch boss must still focus boss: ${JSON.stringify(calls)}`).toBe("focus:boss");

	await run('stop "Ada Lovelace"');
	await run('recall "Ada Lovelace"');
	await run('profile "Ada Lovelace"');
	await run('compact "Ada Lovelace" keep notes');
	await run('fire "Ada Lovelace"');
	await run("switch w1");
	expect(
		calls.slice(-6).join("|"),
		`commands must degrade to the original identifier when lines() fails: ${calls.join("|")}`,
	).toBe(
		"stop:Ada Lovelace|recall:Ada Lovelace|profile:Ada Lovelace|compact:Ada Lovelace:keep notes|fire:Ada Lovelace|focus:w1",
	);

	notices.length = 0;
	await expect(run("switch name:w1"), "a name lookup on a broken roster must warn instead of throwing").resolves.toBeUndefined();
	expect(notices.at(-1)?.level === "error" && (notices.at(-1)?.text ?? "").includes("No such member"), `broken roster name lookup must degrade to an error notice: ${JSON.stringify(notices)}`).toBeTruthy();
});
