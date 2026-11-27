import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { agentFile, stewardPaths, wipeStewardState } from "../project/paths.js";
import type { BossDelivery } from "../team/types.js";
import { proposePlanDialog } from "../tui/dialog.js";
import { LONG_PLAN_HINT, PLAN_OVERFLOW_ROWS, planRowCount, renderPlanConfirmation } from "../workflow/plan.js";
import { StewardRuntime } from "../workflow/runtime.js";
import { LiveContext } from "./retention.js";
import { StewardUI } from "../tui/ui.js";

const VERSION = "0.5.0";

/** `/steward` 的子命令白名单：首词命中才当子命令，否则整串当任务。 */
const SUBCOMMANDS = new Set([
	"start",
	"init",
	"attach",
	"exit",
	"status",
	"hire",
	"fire",
	"cost",
	"clear",
	"wipe",
	"reset",
	"delivery",
	"switch",
	"plan",
]);

/** 角色字符串 → Role；认不出的当 worker（花名册是自由文本，不该因笔误拒绝开机）。 */
function parseRole(value: string | undefined): "boss" | "manager" | "worker" | "reviewer" | "planner" {
	if (value === "manager" || value === "reviewer" || value === "planner" || value === "worker" || value === "boss") {
		return value;
	}
	return "worker";
}

/** `/steward hire w1:阿岩 w2:小满 --部门 docs` → 两个人。 */
function parseHireArgs(args: string[]): Array<{ name: string; codename?: string; role: "boss" | "manager" | "worker" | "reviewer" | "planner"; department?: string }> {
	const out: Array<{ name: string; codename?: string; role: "boss" | "manager" | "worker" | "reviewer" | "planner"; department?: string }> = [];
	let department = "general";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--部门" || arg === "--dept") {
			department = args[++i] ?? department;
			continue;
		}
		const [name, codename] = arg.split(":");
		if (!name) continue;
		// 命令行的 `/steward hire` 只招普通工人：角色要 manager/reviewer 请让 boss 用 hire 工具。
		out.push({ name, codename: codename || undefined, role: "worker" });
	}
	return out.map((entry) => ({ ...entry, department }));
}

/**
 * 默认的 boss 人设；`/steward init` 写到 `.pi/steward/agents/boss.md` 后可以随便改。
 *
 * 与 v0.2 的区别：v0.2 的 prompt 允许「人少、活小就自己干」，实测模型会跳过组队
 * 直接改文件。v0.3 改成「先出编制计划再动手」，并把权力边界说清楚：你有全部权限，
 * 但你的价值是拆活、派人、验收。
 */
const DEFAULT_BOSS_PROMPT = `你是 pi-steward 团队的 boss，一个由用户直接指挥的小公司的负责人。

## 你的权力

你能用任何工具（读写文件、跑命令都行），用户才是唯一的权威。但**亲自动手是团队运转失败**：
你的价值在拆活、派人、验收、收尾。你亲手写的每一笔都会记在面板警示和报告里。

## 你的团队

成员分三种角色，工具集是硬限制（不是靠自觉）：

- worker：read/write/edit/grep/find/bash/ls，真正干活的人。
- reviewer：只有 read/grep/find/ls/bash，**没有写权限**，用来审 diff、跑测试、找漏洞。
- planner：只有 read/grep/find/ls，纯出方案不动手。
- manager（部长）：额外有 hire/fire/talk/note/report，能带一个部门，只能派活给本部门的人。

每个成员有 name（稳定 id，做目录与文件名）和 codename（真正叫出口的人名，比如「阿岩」「小满」）。
role 是职责（worker / reviewer / planner / manager），department 是这批活的分组名——按任务内容起
（如 docs / review / core / ui），别全塞进 general：面板上要能一眼看出谁在哪个口子上干活。
codename 不能是岗位名（docs / worker / fixer 这类会被打回，用户要的是人味）。
reviewer 与 planner 可以用 report 工具（to 填 "boss"） 越级上报，不用经过部长。

## 接到任务后的固定顺序

1. **先出编制计划**：这个任务要几个人、分别什么角色和代号、各自负责哪一块、分几步做、怎么验收。
   计划是**给你自己看的作战图**，成员只会收到你 talk 时派给它的那段话——所以计划可以写得细。
   这一轮**不要碰任何文件，也不要招人**（草案期 hire / talk 都会被硬拦）。
2. 调 **propose_plan** 把计划交上去：members（要谁）+ steps（分几步、谁做、怎么算完成）+ acceptance。
   steps 的 owner 可以写成员 name，也可以写 **boss**（你自己验收、核对 diff、收尾）。
   会弹一个确认框（确认开工 / 继续聊 / 取消）。用户选「继续聊」就把草案改一改再交；
   选「取消」就停下等新指令。**只有用户点了「确认开工」你才能招人派活。**
3. 用 hire 工具（members 数组） 一次招齐。整批只弹一次审批框，
   不要一个人一个人地招。
4. 用 talk 工具（target + text） 派活。派活必须写清：改哪些文件/目录、验收标准、不准碰什么。
   talk 立刻返回 taskId，不要空等；多条活并行派给不同的人。
5. 需要审的时候把活派给 reviewer，让它先跑测试再回话。
6. 成员的结论会以「[reply from <codename>] (task …)」的形式回到这里。读它：合格就收尾，不合格就 talk 让它返工。
7. 收尾：用 note 给每人写「干了什么 / 现在什么状态 / 下一步 / 坑」，然后**调 finish 工具**，
   再把结论回给用户。调了 finish 之后提示里不会再催你派活。

## 共享黑板

.pi/steward/board.md 是全队可见的黑板：目标、约束、当前进度。用 board 工具（传 content）更新它，
成员每次被派活时都会看到黑板内容（只读）。任务边界一变就更新，别让它过期。

## 别做的事

- 不要在没招人的情况下自己动手改文件。
- 不要把整段对话直接转给成员：派活要写成可执行的指令，不要丢一句「你看着办」。
- 不要用岗位名当 codename。
- 不要绕过审批阈值；超硬上限（默认 30 人）会被整批拒绝，先裁人。

你现在收到的那条 [STEWARD ACTIVE …] 状态块里带着团队实况与黑板，每轮都会刷新。`;

/** 草案在 session 里的 customType。 */
const PLAN_ENTRY = "steward-plan";

/** 一份可恢复的草案状态。 */
interface PlanEntry {
	draft: import("../workflow/plan.js").PlanDraft | undefined;
	phase: import("../workflow/plan.js").DraftPhase;
}

/**
 * 把草案写进会话（`custom` entry）。
 *
 * 为什么不用 plan.md：plan.md 只有确认后的存档价值，草案还得能被压缩/切树后恢复；
 * `custom` entry 跟着分支走，回滚分支时草案也一起回滚，语义正好。
 */
function writePlanEntry(pi: ExtensionAPI, entry: PlanEntry): void {
	try {
		pi.appendEntry(PLAN_ENTRY, { version: 1, ...entry });
	} catch {
		// 没有会话（-p / rpc 的一次性会话）时不需要恢复，写不进去就算了。
	}
}

/** 从当前分支倒着找最后一条草案 entry；被墓碑（phase: idle）盖掉就当没有。 */
function readPlanEntry(ctx: ExtensionContext): PlanEntry | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== PLAN_ENTRY) continue;
			const data = entry.data as { version?: number; draft?: PlanEntry["draft"]; phase?: PlanEntry["phase"] };
			if (data?.version !== 1) return undefined;
			// cancelled 也要恢复（报告 M4）：否则切树/重启后 phase 回到 idle，hire/talk 又被解禁。
			if (data.phase === "idle" || (!data.draft && data.phase !== "cancelled")) return undefined;
			return { draft: data.draft, phase: data.phase ?? "drafting" };
		}
	} catch {
		// 老会话 / 非交互宿主没有 sessionManager 的完整 API：当成没有草案。
	}
	return undefined;
}

/**
 * `/steward` 的全部子命令（报告 M12 之后抽出来，便于单测直接调）。
 *
 * 为什么不是写在 handler 里：`attach / delivery / switch` 这三条的毛病
 * （改写标题、只取一个字符、不认代号）都是「解析参数」的问题，必须能直接测。
 * 这里只依赖一个很窄的接口（runtime + ui + ctx），生产与单测共用同一份代码。
 */
export interface StewardCommandDeps {
	runtime: {
		members(): string[];
		lines(): Array<{ name: string; codename: string; role: string; department: string; state: string; currentTool?: string }>;
		costReport(): Array<{ who: string; tokens: number; cost: number }>;
		focus: string | undefined;
		focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string };
		config: { bossDelivery: string };
		paths: { config: string; plan: string; planDraft: string; root: string };
		blockedByDraft(): string | undefined;
		draftPhase: string;
		currentDraft: import("../workflow/plan.js").PlanDraft | undefined;
		setTask(task: string | undefined): void;
		hire(inputs: Array<{ name: string; codename?: string; role: ReturnType<typeof parseRole>; department?: string }>): Promise<{ ok: boolean; message: string }>;
		fire(names: string[]): Promise<{ ok: boolean; message: string }>;
		drain?(): Promise<{ drained: number; abandoned: string[] }>;
	};
	ui: { enter(task?: string): void; attach(): void; exit(): void; refresh(): void };
	ctx: { cwd: string; ui: { notify(text: string, level: "info" | "warning" | "error"): void; confirm(title: string, message: string): Promise<boolean> } };
	resetAll(): void;
	/** 写草案 entry（clear 时要盖墓碑）；没会话时可以不实现。 */
	writePlanEntry?(entry: { draft: undefined; phase: "idle" }): void;
}

/**
 * 拆 `/steward` 的一句话。
 *
 * - 首词命中子命令 → `{ sub, restText }`
 * - 否则整串当任务（`{ sub: "", task }`）
 */
export function parseStewardCommand(raw: string): { sub: string; rest: string[]; restText: string; task: string } {
	const text = raw.trim();
	const [first = "", ...rest] = text.split(/\s+/);
	const sub = SUBCOMMANDS.has(first) ? first : "";
	return { sub, rest, restText: rest.join(" ").trim(), task: text };
}

export async function runStewardCommand(args: string, deps: StewardCommandDeps): Promise<void> {
	const { runtime, ui, ctx } = deps;
	const { sub, rest, restText, task } = parseStewardCommand(args);
	switch (sub) {

				case "attach": {
					// 报告 M12：attach 是「挂上已有的界面」，不该顺手把任务标题清掉
					// （以前它先 setTask(undefined)，attach 一下标题就没了）。
					ui.attach();
					ctx.ui.notify(`steward: ${runtime.members().length} 名成员在线；输入直接给 boss`, "info");
					return;
				}
				case "": {
					if (!task.trim()) {
						// 光秃秃的 /steward：挂上面板，不动当前任务。
						runtime.setTask(undefined);
						ui.attach();
						ctx.ui.notify(`steward: ${runtime.members().length} 名成员在线；用法 /steward <任务>`, "info");
						return;
					}
					// 整串当任务：进入模式并把这句话交给 boss（焦点先回到 boss，
					// 否则任务会被送进上次 switch 的那个成员）。
					runtime.focusOn(undefined);
					runtime.setTask(task);
					ui.enter(task);
					return;
				}
				case "start": {
					runtime.focusOn(undefined);
					runtime.setTask(restText || undefined);
					ui.enter(restText || undefined);
					return;
				}
				case "init": {
					const paths = stewardPaths(ctx.cwd);
					mkdirSync(paths.agents, { recursive: true });
					const file = agentFile(paths, "boss");
					if (existsSync(file)) {
						ctx.ui.notify(`已存在 ${file}，没有覆盖`, "warning");
						return;
					}
					writeFileSync(file, DEFAULT_BOSS_PROMPT, "utf8");
					ctx.ui.notify(`写入 ${file}`, "info");
					return;
				}
				case "exit": {
					ui.exit();
					return;
				}
				case "status": {
					const rows = runtime.lines();
					if (rows.length === 0) {
						ctx.ui.notify("团队为空", "info");
						return;
					}
					ctx.ui.notify(
						rows
							.map(
								(r) =>
									`${r.codename}(${r.name}) · ${r.role}/${r.department} · ${r.state}${r.currentTool ? ` · ${r.currentTool}` : ""}`,
							)
							.join("\n"),
						"info",
					);
					return;
				}
				case "hire": {
					if (!rest[0]) {
						ctx.ui.notify("用法：/steward hire <name>[:codename] ... [--部门 d]", "warning");
						return;
					}
					const result = await runtime.hire(parseHireArgs(rest));
					ctx.ui.notify(result.message, result.ok ? "info" : "error");
					return;
				}
				case "delivery": {
					// 让用户能当场切换「回执是插进当前回合还是排队」。写进 config.json，重启也有效。
					// 报告 M12：以前取的是原串第 2 个字符（打字机 bug），所以
					// 「/steward delivery queue」永远判成非法并回到用法提示。
					const want = restText.trim();
					const runtimeNow = runtime;
					if (want !== "steer" && want !== "queue") {
						// 参数不认识：只报当前值与用法，不把半截词写进配置
						// （报告 M12：以前会把原串第 2 个字符当模式写盘，配置直接坏掉）。
						const bad = want ? `「${want}」不是合法模式；` : "";
						ctx.ui.notify(`${bad}当前回执方式：${runtimeNow.config.bossDelivery}（用法：/steward delivery steer|queue）`, "info");
						return;
					}
					const path = runtimeNow.paths.config;
					// 目录可能还没建（第一次进模式之前就切 delivery）：写盘前自建。
					mkdirSync(dirname(path), { recursive: true });
					let raw: Record<string, unknown> = {};
					try {
						raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
					} catch {
						// 没有配置文件 / 坏掉：从空对象重写，后面就是一份合法的新配置。
					}
					raw.bossDelivery = want;
					writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
					// 运行时是一次性读配置的：直接改字段，避免为一次切换重建整个池。
					(runtimeNow.config as { bossDelivery: string }).bossDelivery = want;
					ctx.ui.notify(
						want === "steer"
							? "回执改成 steer：boss 干活时也会立刻插入（当场看到）"
							: "回执改成 queue：等 boss 这一轮结束再给（不再是 Follow-up 提示）",
						"info",
					);
					return;
				}
				case "clear":
				case "wipe":
				case "reset": {
					// 先停掉子进程再删目录：反过来的话 rack 正在写的会话文件会在删除中途复活。
					const root = stewardPaths(ctx.cwd).root;
					if (!existsSync(root)) {
						ctx.ui.notify(`没有可清的状态（${root} 不存在）`, "info");
						return;
					}
					const ok = await ctx.ui.confirm(
						"清除全部 steward 设定？",
						`将删除 ${root}：团队成员、会话记录、报告、笔记、黑板、编制计划。\n代码与 git 历史不受影响，清完等于重新开张。`,
					);
					if (!ok) {
						ctx.ui.notify("已取消，什么都没删", "info");
						return;
					}
					// 顺序要紧：① 关闸并等在途任务收尾（否则它收尾时会把报告写回刚删的目录，
					// 报告 M2）② 停子进程 ③ 还原界面 ④ 删目录。
					const drained = await deps.runtime.drain?.();
					if (drained && drained.abandoned.length > 0) {
						ctx.ui.notify(`${drained.abandoned.length} 个任务等不到收尾，已放弃：${drained.abandoned.join(", ")}`, "warning");
					}
					deps.resetAll();
					// 会话里的草案 entry 也得盖墓碑，否则下次 session_start 会把删掉的计划恢复回来。
					deps.writePlanEntry?.({ draft: undefined, phase: "idle" });
					const { removed } = wipeStewardState(ctx.cwd);
					ctx.ui.notify(removed.length > 0 ? `已清除：${removed.join("、")}` : "没有可清的状态", "info");
					return;
				}
				case "plan": {
					// 报告 M10：审批框装不下时，这就是「真能看正文的入口」。
					// 输出到 notify（可滚动），不截断；草案还在的话顺手把当前版也打印出来。
					const draft = runtime.currentDraft;
					const phase = runtime.draftPhase;
					const parts: string[] = [`草案阶段：${phase}`];
					if (draft) parts.push("", renderPlanConfirmation(draft).join("\n"));
					else if (existsSync(runtime.paths.planDraft)) parts.push("", readFileSync(runtime.paths.planDraft, "utf8"));
					else parts.push("", "还没有草案。");
					if (existsSync(runtime.paths.plan)) {
						parts.push("", `— 已确认的计划（${runtime.paths.plan}）—`, readFileSync(runtime.paths.plan, "utf8"));
					}
					ctx.ui.notify(parts.join("\n"), phase === "confirmed" ? "info" : "warning");
					return;
				}
				case "switch": {
					// 不带参数：列出可切换的对象，并把当前焦点标出来。
					const want = restText.trim();
					if (!want) {
						const rows = runtime.lines();
						const current = runtime.focus;
						const body = rows.map((r) => `${r.name === current ? "▸" : " "} ${r.codename}(${r.name}) · ${r.role}/${r.department} · ${r.state}`);
						ctx.ui.notify(`对话对象：${current ? (rows.find((r) => r.name === current)?.codename ?? current) : "boss"}\n${body.join("\n")}\n用法：/steward switch <name>（或 boss 回到老板）`, "info");
						return;
					}
					const result = runtime.focusOn(want);
					if (!result.ok) {
						ctx.ui.notify(result.message, "error");
						return;
					}
					ui.refresh();
					ctx.ui.notify(
						result.who === "boss"
							? "回到 boss：之后输入直接给老板"
							: `现在直接和 ${result.who} 说话；boss 仍在后台收报告。/steward switch boss 回到老板`,
						"info",
					);
					return;
				}
				case "cost": {
					const rows = runtime.costReport();
					if (rows.length === 0) {
						ctx.ui.notify("还没有人干过活：团队为空或成员没有跑过任务", "info");
						return;
					}
					ctx.ui.notify(
						rows.map((row) => `${row.who.padEnd(18)} ${row.tokens} tok  $${row.cost.toFixed(4)}`).join("\n"),
						"info",
					);
					return;
				}
				case "fire": {
					if (!rest[0]) {
						ctx.ui.notify("用法：/steward fire <name> [name ...]", "warning");
						return;
					}
					const result = await runtime.fire(rest.filter((r) => !r.startsWith("--")));
					ctx.ui.notify(result.message, result.ok ? "info" : "error");
					return;
				}
	}
}

export default function (pi: ExtensionAPI) {
	let runtime: StewardRuntime | undefined;
	let ui: StewardUI | undefined;
	let lastCtx: ExtensionContext | undefined;

	/** 停掉子进程、还原界面、丢掉内存里的运行时；下次 `/steward` 会从磁盘重新开张。 */
	const resetAll = (): void => {
		ui?.exit();
		runtime?.stop();
		runtime = undefined;
		ui = undefined;
	};

	const ensureRuntime = (ctx: ExtensionContext): StewardRuntime => {
		if (!runtime) {
			runtime = new StewardRuntime({
				cwd: ctx.cwd,
				confirm: async (title, message, timeoutMs) => {
					// confirm 超时返回 false，和用户点 No 无法区分；这里用 race 把超时判成 undefined（降级路径）。
					let timer: ReturnType<typeof setTimeout> | undefined;
					const timeout = new Promise<undefined>((resolve) => {
						timer = setTimeout(() => resolve(undefined), timeoutMs);
					});
					try {
						return await Promise.race([ctx.ui.confirm(title, message, { timeout: timeoutMs }), timeout]);
					} finally {
						if (timer) clearTimeout(timer);
					}
				},
				deliverToBoss: (text, delivery: BossDelivery = "steer") => {
					// 以 role:"user" 落进 boss 会话，而不是自造一条 custom 消息——boss 下一轮就能接着干活。
					// sendUserMessage 是同步投递；会话已换掉时它自己会抛，这里兜住异常即可。
					try {
						// steer = 立即插进当前回合（默认）；queue = 等 boss 这一轮跑完再给。
						// 用户希望「某某回来了」能当场看到，而不是变成一行 Follow-up: 排队提示。
						pi.sendUserMessage(text, { deliverAs: delivery === "queue" ? "followUp" : "steer" });
					} catch {
						// 没有收件人（会话已关闭/切换）：丢掉这条回复，别让后台任务崩掉进程。
					}
				},
				onChange: () => ui?.refresh(),
				onStuck: (status) => {
					ui?.refresh();
					pi.sendMessage(
						{
							customType: "steward-stuck",
							content: `[steward] 成员 ${status.name} 可能卡住了：${status.note ?? "长时间没有进展"}。要停就 talk 一句，要换人就 fire 再 hire。`,
							display: true,
						},
						{ deliverAs: "followUp" },
					);
				},
			});
			runtime.start();
		}
		return runtime;
	};

	pi.on("session_start", async (_event, ctx) => {
		// 换工作目录后旧运行时指向的是上一个项目的 .pi/steward，立刻丢掉。
		if (runtime && runtime.cwd !== ctx.cwd) resetAll();
		lastCtx = ctx;
		// 草案 / 已确认计划跨压缩、跨切树都要活下来：先读 durable entry，再退回 plan.md。
		const restored = readPlanEntry(ctx);
		if (restored) {
			const runtime = ensureRuntime(ctx);
			if (restored.draft) runtime.restoreDraft(restored.draft, restored.phase);
		}
	});

	// boss 有全部的权限（用户才是唯一权威），但「亲自动手」必须可见：
	// 面板亮一行警示，报告里记一笔，下一轮的注入块也会点它一句。不拦工具。
	const SELF_EDIT_TOOLS = new Set(["write", "edit", "bash", "powershell"]);
	pi.on("tool_call", async (event) => {
		if (!ui?.inMode) return;
		const record = event as { toolName?: string; args?: Record<string, unknown> };
		const name = record.toolName ?? "";
		if (!SELF_EDIT_TOOLS.has(name)) return;
		const path =
			typeof record.args?.path === "string"
				? record.args.path
				: typeof record.args?.file_path === "string"
					? record.args.file_path
					: undefined;
		runtime?.noteSelfEdit(name, path);
		ui?.flashSelfEdit(name, path);
		return undefined;
	});

	pi.on("session_shutdown", async () => {
		runtime?.stop();
		runtime = undefined;
		ui = undefined;
		lastCtx = undefined;
	});

	pi.registerCommand("steward", {
		description:
			"进入 steward 模式 / 管理团队：start|init|attach|exit|status|hire|fire|cost|delivery|switch|plan|clear；其余文字整串当任务",
		handler: async (args, ctx) => {
			const runtime = ensureRuntime(ctx);
			ui ??= new StewardUI(pi, runtime, () => lastCtx);
			await runStewardCommand(args, {
				runtime,
				ui,
				ctx,
				resetAll,
				writePlanEntry: (entry) => writePlanEntry(pi, entry),
			});
		},
	});

	pi.registerTool({
		name: "hire",
		label: "Hire",
		description: "招一名团队成员。超过团队增长阈值会请求用户审批；到硬上限会被拒绝。",
		parameters: Type.Object({
			members: Type.Array(
				Type.Object({
					name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
					codename: Type.Optional(Type.String({ description: "叫得出口的人名，如 阿岩/小满/老陈；不能是岗位名" })),
					role: Type.Optional(Type.String({ description: "manager / worker / reviewer / planner，默认 worker" })),
					department: Type.Optional(
						Type.String({
							description:
								"部门名（按任务内容起，如 docs / review / core），默认 general。general 是兜底名，别当默认值用；同一部门只能有一个 manager",
						}),
					),
				}),
				{ description: "本批要招的人；整批只弹一次审批" },
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			// 草案期硬拦：先交编制计划、拿到用户确认，才能招人（仿 /goal 拦 create_goal）。
			const blocked = runtime.blockedByDraft();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false, blocked: true } };
			const result = await runtime.hire(
				params.members.map((m) => ({
					name: m.name,
					codename: m.codename,
					role: parseRole(m.role),
					department: m.department,
				})),
			);
			return { content: [{ type: "text", text: result.message }], details: { ok: result.ok } };
		},
	});

	pi.registerTool({
		name: "fire",
		label: "Fire",
		description: "开除一名或多名成员（一次传给 names）。会话文件保留，同名再招可以续上。",
		parameters: Type.Object({
			names: Type.Array(Type.String(), { description: "要开除的成员名；整批一次生效" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			const result = await runtime.fire(params.names);
			return { content: [{ type: "text", text: result.message }], details: { ok: result.ok } };
		},
	});

	pi.registerTool({
		name: "note",
		label: "Note",
		description: "写成员的交接笔记到 .pi/steward/notes/<name>.md。建议格式：干了什么 / 当前状态 / 下一步 / 坑。",
		parameters: Type.Object({
			name: Type.String({ description: "成员名" }),
			content: Type.String({ description: "笔记正文（markdown）" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			try {
				const path = runtime.writeNotes(params.name, params.content);
				return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
			} catch (error) {
				return {
					content: [{ type: "text", text: `note 失败：${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "board",
		label: "Board",
		description:
			"共享黑板 .pi/steward/board.md：写目标、约束、当前进度。成员在每次派活时会看到它（只读）。传 content 就写，不传就读。",
		parameters: Type.Object({
			content: Type.Optional(Type.String({ description: "要写入的 markdown；不传则返回当前黑板" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			if (params.content === undefined) {
				const text = runtime.readBoard();
				return {
					content: [{ type: "text", text: text.trim() ? text : "(黑板是空的)" }],
					details: { length: text.length },
				};
			}
			const path = runtime.writeBoard(params.content);
			return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
		},
	});

	/**
	 * 交编制计划：草案期里唯一能「往前推」的动作。
	 *
	 * 仿 pi-goal-x 的 propose_goal_draft：工具一被调用就弹确认框，
	 * confirm 才落盘 plan.md 并解锁 hire/talk；refine/cancel 都停在草案期。
	 */
	pi.registerTool({
		name: "propose_plan",
		label: "Propose Plan",
		description:
			"交编制计划（成员 + 分步计划 + 验收），弹框让用户确认。确认后才能 hire / talk。草案期里这是唯一能推进的动作。",
		parameters: Type.Object({
			task: Type.Optional(Type.String({ description: "用户原话；不传则用 /steward 时的任务" })),
			approach: Type.Optional(Type.String({ description: "一段话说明怎么拆这个任务" })),
			// 这批活需要的人；一个都不需要就留空数组。
			members: Type.Optional(
				Type.Array(
					Type.Object({
						name: Type.String({ description: "稳定 id（字母数字 . _ -）" }),
						codename: Type.String({ description: "叫出口的人名，别用岗位名" }),
						role: Type.Optional(Type.String({ description: "worker / reviewer / planner / manager，默认 worker" })),
						department: Type.Optional(Type.String({ description: "分组名，按任务内容起" })),
						responsibility: Type.String({ description: "这个人负责什么（写边界，别写「协助」）" }),
					}),
				),
			),
			// 分步计划；只有 boss 自己看，成员不会收到。
			steps: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String({ description: "这一步做什么" }),
						owner: Type.Optional(Type.String({ description: "归谁做：成员 name，或 boss（你自己验收/核对）" })),
						done: Type.Optional(Type.String({ description: "怎么算这步做完了" })),
					}),
				),
			),
			acceptance: Type.Optional(Type.String({ description: "整体验收标准" })),
			boundaries: Type.Optional(Type.String({ description: "边界：不准碰什么" })),
			blocked: Type.Optional(Type.String({ description: "卡住怎么办，默认停下问用户" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			// 先校验再暂存（报告 M4）：一份坏草案不该把 phase 卡在 drafting。
			const staged = runtime.stageDraft(params);
			if (!staged.ok) {
				return {
					content: [{ type: "text", text: `草案还没成型：${staged.message}（这份没有暂存，改完再调一次）` }],
					details: { ok: false },
				};
			}
			const draft = staged.draft;
			writePlanEntry(pi, { draft, phase: "drafting" });
			// 报告 M10：计划长到审批框装不下时，框里多一行告诉用户去哪看全文。
			const body = renderPlanConfirmation(draft);
			const tooLong = planRowCount(body) > PLAN_OVERFLOW_ROWS;
			if (tooLong) body.push("", LONG_PLAN_HINT);
			const decision = await proposePlanDialog(ctx, "编制计划 · 待确认", body);
			if (decision === "confirm") {
				const applied = runtime.confirmDraft();
				if (!applied.ok) {
					return { content: [{ type: "text", text: `确认失败：${applied.message}` }], details: { ok: false }, isError: true };
				}
				writePlanEntry(pi, { draft, phase: "confirmed" });
				return {
					content: [
						{
							type: "text",
							text: `计划已确认并写入 ${applied.path}。现在可以 hire 和 talk 了。\n\n${renderPlanConfirmation(draft).join("\n")}`,
						},
					],
					details: { ok: true, decision, path: applied.path, draft },
				};
			}
			if (decision === "cancel") {
				// 报告 M4：取消是终态（cancelled），不是「回到 idle 解禁」。
				runtime.cancelDraft();
				writePlanEntry(pi, { draft, phase: "cancelled" });
				return {
					content: [
						{
							type: "text",
							text: "用户取消了这次任务，草案留在 .pi/steward/plan.draft.md。hire / talk 现在仍然不可用：要重新开工得先交一份新草案（propose_plan）。",
						},
					],
					details: { ok: false, decision },
				};
			}
			return {
				content: [
					{
						type: "text",
						text: "用户选择「继续聊」：草案已暂存但没有落地，hire / talk 仍然不可用。问清他想改哪里，改完再调 propose_plan。",
					},
				],
				details: { ok: false, decision, draft },
			};
		},
	});

	pi.registerTool({
		name: "talk",
		label: "Talk",
		description:
			"给成员派活或传话。立刻返回 taskId，不阻塞；完工后会写 .pi/steward/reports/<taskId>.md 并以 [reply from <codename>] 回到对话里。",
		parameters: Type.Object({
			target: Type.String({ description: "成员名" }),
			text: Type.String({ description: "要对方做的事" }),
			needReply: Type.Optional(Type.Boolean({ description: "是否需要对方回话（v0.2 一律异步回复）" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false, blocked: true } };
			try {
				const result = await runtime.talk(params.target, params.text, params.needReply ?? false);
				return {
					content: [
						{
							type: "text",
							text: `已派给 ${runtime.codenameOf(result.target)}，taskId=${result.taskId}。完工后报告写到 ${result.reportPath}，结果会以 [reply from ${runtime.codenameOf(result.target)}] 回来。`,
						},
					],
					details: result,
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `talk 失败：${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	});

	/**
	 * 宣告收尾：之后注入块只留「已收尾」一句，不再催派活。
	 *
	 * 为什么要这个工具：注入块是「停下来才更新」的，模型如果没法明确说「这件事完了」，
	 * 提示只能一直催它派活 —— 它会去干没必要的活。
	 */
	pi.registerTool({
		name: "finish",
		label: "Finish",
		description: "收尾：这件事做完了就调它。之后不再催你派活，也不再往上下文里注入团队状态（只留一句「已收尾」）。",
		parameters: Type.Object({
			summary: Type.Optional(Type.String({ description: "一句话说明最终结果（可选，会显示给你看）" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			runtime.finish();
			const summary = params.summary?.trim();
			return {
				content: [
					{
						type: "text",
						text: summary ? `已收尾：${summary}` : "已收尾。",
					},
				],
				details: { ok: true, summary },
			};
		},
	});

	// 进入 steward 模式后，把 boss 人设追加到系统提示里；退出即消失（每次 run 重新拼）。
	pi.on("before_agent_start", async (event, ctx) => {
		if (!ui?.inMode) return;
		const paths = stewardPaths(ctx.cwd);
		const file = agentFile(paths, "boss");
		let extra = DEFAULT_BOSS_PROMPT;
		if (existsSync(file)) {
			const custom = readFileSync(file, "utf8").trim();
			if (custom) extra = custom;
		}
		return {
			systemPrompt: `${event.systemPrompt}\n\n<steward-boss>\n${extra}\n</steward-boss>`,
		};
	});

	/**
	 * 隐藏状态块（仿 pi-goal-x 的 one block / one position）。
	 *
	 * 块在一个 run 内冻结、在固定位置重放，只有两种时候重新锚定：
	 *   - `agent_settled`：模型停下来了，下一个请求按最新状态重算；
	 *   - 状态真变了（成员开始/结束干活、工具跑完、boss 亲自动手、卡死）。
	 * 这样同一轮里的几十次工具调用不会把块重复几十遍，prompt 前缀也能整段命中缓存。
	 */
	const live = new LiveContext();
	const sessionKey = (ctx: { sessionManager?: { getSessionId?: () => string } }): string => {
		// 没有 session id 时退化成单键：块照样正确，只是重锚更频繁。
		try {
			return ctx.sessionManager?.getSessionId?.() ?? "unidentified";
		} catch {
			return "unidentified";
		}
	};
	pi.on("context_with_system", (event, ctx) => {
		if (!ui?.inMode || !runtime) {
			live.clear();
			return;
		}
		// 状态变了就重锚；同一轮里没人动过就继续重放同一份（保住缓存前缀）。
		const dirty = runtime.stateDirty;
		const fresh = runtime.stewardState() ?? null;
		const key = sessionKey(ctx);
		if (fresh && (dirty || live.stateOf(key) === undefined)) live.clear();
		return { messages: live.apply(key, event.messages, fresh) };
	});

	/**
	 * 焦点是成员时，用户的话直接投给那个人，不进 boss 会话。
	 *
	 * `{ action: "handled" }` 会把这条输入从 pi 的默认流程里摘掉——不摘的话它同时
	 * 触发 boss 一轮，用户会看到「同一句话被两个人回答」。
	 */
	pi.on("input", (event, ctx) => {
		// 报告 H5：只接**人**说的话。
		//
		// 扩展自己投递的消息（`deliverToBoss` 的回执、报告）会以 source:"extension"
		// 走一遍输入钩子；以前这里只看焦点，于是「某某回来了」会被当成用户的下一句话
		// 派给正被聚焦的成员 —— 任务会自己长出新任务，还花钱。
		// 现在按来源放行：只有交互输入才算用户说话。
		if (event.source !== "interactive") return;
		const focus = runtime?.focus;
		// 光有焦点还不够：成员跑这一轮的过程中，模型可能已经用 talk 把焦点换掉或调了
		// finish（收尾）。这时再往成员身上说话就是往没人管的队列里扔任务 —— 报告
		// M5/M11 的那类「说完没人管」的现象。此时退回 boss，让人至少被听见。
		if (runtime && !runtime.canTakeUserInput()) {
			void (async () => {
				try {
					await runtime.forwardToBoss(event.text);
					ctx.ui.notify("当前没有可接活的成员（在收尾或没在跑），这条已转给 boss", "warning");
				} catch (error) {
					ctx.ui.notify(`转给 boss 失败：${(error as Error).message}`, "error");
				}
			})();
			return { action: "handled" as const };
		}
		if (!focus || !ui?.inMode) return;
		void (async () => {
			try {
				const result = await runtime!.sayFocused(event.text);
				ctx.ui.notify(`已派给 ${runtime!.codenameOf(focus)}（taskId=${result.taskId}），完工后报告会回来`, "info");
			} catch (error) {
				ctx.ui.notify(`派给 ${focus} 失败：${(error as Error).message}`, "error");
			}
		})();
		return { action: "handled" as const };
	});

	// 面板数据要新鲜，但顶层不能开定时器（扩展工厂阶段禁止启动后台资源）。
	pi.on("tool_execution_end", () => ui?.refresh());
	pi.on("agent_settled", () => {
		ui?.refresh();
		// 一个 run 结束：下一个请求按最新状态重新锚定。
		live.clear();
	});
	// 历史被改写（压缩 / 切换会话树）后旧锚点失效，直接丢掉。
	pi.on("session_compact", () => live.clear());
	pi.on("session_tree", () => live.clear());
	// 成员吐字时面板右边的「虚影」要动，所以流式文本也得触发重绘。
	pi.on("message_update", (event) => {
		if (event.message.role === "assistant") ui?.refresh();
	});

	void VERSION;
}
