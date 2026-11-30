import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFile, stewardPaths, wipeStewardState, worktreeArtifacts } from "../project/paths.js";
import { buildBossPrompt, DEFAULT_BOSS_PERSONA } from "../prompts/boss.js";
import { describeRequest, loadApproval, type HireRequest } from "../team/approval.js";
import { writeJsonAtomic } from "../team/team.js";
import { departmentLabel, numberedRoster } from "../team/department.js";
import type { BossDelivery } from "../team/types.js";
import { hireApprovalDialog, proposePlanDialog } from "../tui/dialog.js";
import { LONG_PLAN_HINT, PLAN_OVERFLOW_ROWS, planRowCount, renderPlanConfirmation } from "../workflow/plan.js";
import { messageFrom, StewardRuntime, type ReloadTask } from "../workflow/runtime.js";
import { readTasks } from "../workflow/task-journal.js";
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
	"stop",
	"cost",
	"clear",
	"wipe",
	"reset",
	"delivery",
	"switch",
	"dept",
	"recall",
	"plan",
	"worktree",
]);

/** 角色字符串 → Role；认不出的当 worker（花名册是自由文本，不该因笔误拒绝开机）。 */
function parseRole(value: string | undefined): "boss" | "manager" | "worker" | "reviewer" | "planner" {
	if (value === "manager" || value === "reviewer" || value === "planner" || value === "worker" || value === "boss") {
		return value;
	}
	return "worker";
}

/** `/steward hire w1:阿岩 w2:小满 --部门 docs` → 两个人。 */
/**
 * 把 argv 拼回一条单行命令（每段单引号转义）。
 *
 * 只读沙箱要把 `bash -c "<原命令>"` 换成 `bwrap … -- sh -c "<原命令>"`，
 * argv 已经分好词了，拼回去必须逐段转义，否则原命令里的引号会被外层 shell 再解释。
 */
function shellJoin(argv: string[]): string {
	return argv.map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** 草案期会改仓库的三类工具（shell 另走沙箱判定）。 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SELF_EDIT_TOOLS = new Set(["write", "edit", "bash", "powershell"]);

/** `tool_call` 事件里我们用到的最小形状（pi 的输入是 mutable 的，钩子会就地改写命令）。 */
export interface ToolCallRecord {
	toolName?: string;
	/** pi 的 `ToolCallEvent.input`：**可变**，就地改就能改掉这次调用的参数。 */
	input?: Record<string, unknown>;
	/** 老版本/测试桩用的别名，只在 `input` 缺失时兜底。 */
	args?: Record<string, unknown>;
}

/** 草案期门禁的判定输入；抽成参数是为了让单测能打到真钩子的同一段逻辑。 */
export interface DraftGateDeps {
	/** 非空 = 现在处在草案期/取消后，要拦改文件。 */
	blocked?: string;
	/** 这条 shell 命令能不能跑（`runtime.shellGate()`）；undefined 表示没接运行时。 */
	shellGate?: (command: string | undefined) => { allow: boolean; argv?: string[] };
}

/**
 * 草案期的 `tool_call` 门禁：返回 `{ block: true, reason }` 就拦，返回 `undefined` 就放行。
 *
 * 三种结局：
 * - `write` / `edit` → 拦（返回 block，模型看得到原因，会改走 `propose_plan`）；
 * - `bash` / `powershell` → 交给 `shellGate()`：沙箱可用时把命令改写成沙箱版本（就地改
 *   `record.args.command`）再放行；沙箱不可用时只有白名单命令放行；
 * - 计划已确认 → 不拦（自干是计划内的干法，警示由调用方按 `shouldWarnSelfEdit()` 判）。
 */
export function draftToolGate(record: ToolCallRecord, deps: DraftGateDeps): { block: true; reason: string } | undefined {
	const name = record.toolName ?? "";
	if (!SELF_EDIT_TOOLS.has(name)) return undefined;
	if (!deps.blocked) return undefined;
	const args = toolCallArgs(record);
	if (SHELL_TOOLS.has(name)) {
		const command = typeof args?.command === "string" ? args.command : undefined;
		const gate = deps.shellGate?.(command) ?? { allow: false };
		if (gate.allow) {
			if (gate.argv && args) {
				// 改写参数：模型写的命令不变，只是套进沙箱里跑（每个 argv 都单独转义，
				// 否则命令里的引号/空格会被外层 shell 再解释一遍）。
				args.command = shellJoin(gate.argv);
			}
			return undefined;
		}
	}
	return { block: true, reason: deps.blocked };
}

/** `tool_call` 事件里那个可变的参数对象：pi 1.6 起叫 `input`，老桩子可能是 `args`。 */
export function toolCallArgs(record: ToolCallRecord): Record<string, unknown> | undefined {
	return record.input ?? record.args;
}

function parseHireArgs(args: string[]): Array<{ name: string; codename?: string; role: "boss" | "manager" | "worker" | "reviewer" | "planner"; department?: string }> {
	const out: Array<{ name: string; codename?: string; role: "boss" | "manager" | "worker" | "reviewer" | "planner"; department?: string }> = [];
	// 默认直属 boss（空部门）；要进部门就显式写 --dept（那个部门得先由 boss 建起来）。
	let department = "";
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

/** 草案在 session 里的 customType。 */
const PLAN_ENTRY = "steward-plan";

/** 一份可恢复的草案状态。 */
interface PlanEntry {
	draft: import("../workflow/plan.js").PlanDraft | undefined;
	phase: import("../workflow/plan.js").DraftPhase;
	task?: string;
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

/** 从当前分支倒着找最后一条计划状态，包括尚未交草案的新任务。 */
function readPlanEntry(ctx: ExtensionContext): PlanEntry | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== PLAN_ENTRY) continue;
			const data = entry.data as (Partial<PlanEntry> & { version?: number }) | undefined;
			if (data?.version !== 1) return undefined;
			return { draft: data.draft, phase: data.phase ?? "drafting", task: data.task ?? data.draft?.task };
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
		hireBlock(): string | undefined;
		draftPhase: string;
		currentDraft: import("../workflow/plan.js").PlanDraft | undefined;
		setTask(task: string | undefined): void;
		hire(inputs: Array<{ name: string; codename?: string; role: ReturnType<typeof parseRole>; department?: string }>): Promise<{ ok: boolean; message: string }>;
		fire(names: string[]): Promise<{ ok: boolean; message: string }>;
		stopWork(target: string): Promise<{ ok: boolean; message: string }>;
		pendingApproval(): HireRequest | undefined;
		// 部门：只有 boss 能建部、换部长（部长必须已在岗）。
		createDepartment(name: string, manager: string): Promise<{ ok: boolean; message: string }>;
		appointManager(department: string, manager: string): Promise<{ ok: boolean; message: string }>;
		departmentLines(): Array<{ name: string; manager: string; members: string[]; vacancy: boolean }>;
		// 暂离与召回：解散部门返回归档路径，召回只校验在岗硬上限。
		suspendDepartment(department: string, note?: string): Promise<{ ok: boolean; message: string; archive?: string }>;
		recall(target: string, options?: { department?: boolean }): Promise<{ ok: boolean; message: string }>;
		recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }>;
		directMembers(): string[];
		codenameOf(name: string): string;
		stopAndWait(): Promise<void>;
		// 并行写任务的隔离 checkout（list / show / merge / drop）。
		worktreeList(): Array<import("../workflow/worktree.js").WorktreeRecord>;
		inspectWorktree(taskId: string): { ok: boolean; message: string; diff?: string };
		mergeWorktree(taskId: string): { ok: boolean; message: string };
		discardWorktree(taskId: string): { ok: boolean; message: string };
	};
	ui: { enter(task?: string): void; attach(): void; exit(): void; refresh(): void };
	ctx: { cwd: string; ui: { notify(text: string, level: "info" | "warning" | "error"): void; confirm(title: string, message: string): Promise<boolean> } };
	resetAll(): void;
	reviewPendingHire(): Promise<void>;
	/** 把计划状态记录到当前会话分支。 */
	writePlanEntry?(entry: PlanEntry): void;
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

function renderRoster(rows: ReturnType<StewardRuntime["lines"]>, focus?: string): string[] {
	return [...numberedRoster(rows)].flatMap(([department, group]) => [
		departmentLabel({ department }),
		...group.map(({ member, number }) => {
			const marker = member.name === focus ? "▸ " : "  ";
			const tool = member.currentTool ? ` · ${member.currentTool}` : "";
			return `${marker}${number}. ${member.codename}(${member.name}) · ${member.role} · ${member.state}${tool}`;
		}),
	]);
}

/**
 * 当前分支没有草案时的只读兜底：把落盘的已确认计划打印出来。
 *
 * 只读，不恢复 draft/phase——打印一份历史计划不能等于用户重新确认，
 * 也不能把取消掉的草案拽回已确认。
 */
function persistedPlan(paths: { plan: string }): string {
	try {
		const text = readFileSync(paths.plan, "utf8").trimEnd();
		if (text) return `当前分支还没有草案。已确认的 plan.md（${paths.plan}）：\n\n${text}`;
	} catch {
		// 没有计划文件就走下面的默认提示。
	}
	return "当前会话分支还没有草案。";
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
						// 不带任务的 /steward 清空当前任务，attach 则保留。
						runtime.setTask(undefined);
						deps.writePlanEntry?.({ draft: undefined, phase: "idle" });
						ui.attach();
						ctx.ui.notify(`steward: ${runtime.members().length} 名成员在线；用法 /steward <任务>`, "info");
						return;
					}
					// 整串当任务：进入模式并把这句话交给 boss（焦点先回到 boss，
					// 否则任务会被送进上次 switch 的那个成员）。
					runtime.focusOn(undefined);
					runtime.setTask(task);
					deps.writePlanEntry?.({ draft: undefined, phase: "drafting", task });
					ui.enter(task);
					return;
				}
				case "start": {
					runtime.focusOn(undefined);
					const task = restText || undefined;
					runtime.setTask(task);
					deps.writePlanEntry?.({ draft: undefined, phase: task ? "drafting" : "idle", task });
					ui.enter(task);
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
					writeFileSync(file, `${DEFAULT_BOSS_PERSONA}\n`, "utf8");
					ctx.ui.notify(`写入 ${file}`, "info");
					return;
				}
				case "exit": {
					ui.exit();
					return;
				}
				case "status": {
					await deps.reviewPendingHire();
					const pending = runtime.pendingApproval();
					if (pending) ctx.ui.notify(`待审批：${describeRequest(pending)}`, "warning");
					const rows = runtime.lines();
					if (rows.length === 0) {
						if (!pending) ctx.ui.notify("团队为空", "info");
						return;
					}
					ctx.ui.notify(renderRoster(rows).join("\n"), "info");
					return;
				}
				case "dept": {
					// /steward dept                     → 列部门
					// /steward dept new <名> <部长>     → 建部（唯 boss 能做）
					// /steward dept lead <名> <部长>    → 部长离任后补任
					const action = rest[0] ?? "";
					if (!action) {
						const depts = runtime.departmentLines();
						const direct = runtime.directMembers();
						const lines = depts.map(
							(d) =>
								`「${d.name}」· ${d.vacancy ? "（部长空缺，用 /steward dept lead " + d.name + " <成员> 补任）" : `部长 ${d.manager}`} · ${d.members.join("、") || "（无成员）"}`,
						);
						lines.push(`boss 直属 · ${direct.length ? direct.map((n) => runtime.codenameOf(n) + `(${n})`).join("、") : "（无）"}`);
						ctx.ui.notify(lines.join("\n"), "info");
						return;
					}
					if (action === "suspend" || action === "dissolve") {
						const [, name, ...note] = rest;
						if (!name) {
							ctx.ui.notify("用法：/steward dept suspend <部门名> [说明]", "warning");
							return;
						}
						const ok = await ctx.ui.confirm(
							`解散「${name}」`,
							"整部门成员会一起暂离（手上的活停下、现场归档），30 分钟内可以整部门召回。继续？",
						);
						if (!ok) {
							ctx.ui.notify("已取消", "info");
							return;
						}
						const result = await runtime.suspendDepartment(name, note.join(" ").trim());
						ctx.ui.notify(result.message, result.ok ? "info" : "error");
						return;
					}
					if (action === "new" || action === "lead") {
						const [, name, who] = rest;
						if (!name || !who) {
							ctx.ui.notify(`用法：/steward dept ${action} <部门名> <成员名>`, "warning");
							return;
						}
						const result = action === "new" ? await runtime.createDepartment(name, who) : await runtime.appointManager(name, who);
						ctx.ui.notify(result.message, result.ok ? "info" : "error");
						return;
					}
					ctx.ui.notify(`不认识的子命令：dept ${action}（用 new / lead，或不带参数看列表）`, "warning");
					return;
				}
				case "recall": {
					// /steward recall <name|codename>      → 召回一个人
					// /steward recall --dept <部门>        → 整部门召回
					// /steward recall                      → 列出还能召回的人与剩余时间
					const deptIndex = rest.findIndex((arg) => arg === "--dept" || arg === "--部门");
					if (deptIndex >= 0) {
						const name = rest.slice(deptIndex + 1).join(" ");
						if (!name) {
							ctx.ui.notify("用法：/steward recall --dept <部门名>", "warning");
							return;
						}
						const result = await runtime.recall(name, { department: true });
						ctx.ui.notify(result.message, result.ok ? "info" : "error");
						return;
					}
					const target = restText.trim();
					if (!target) {
						const list = runtime.recalls();
						if (list.length === 0) {
							ctx.ui.notify("没有待召回的成员（暂离窗口 30 分钟，过期的已自动离职）", "info");
							return;
						}
						const now = Date.now();
						ctx.ui.notify(
							list
								.map((entry) => {
									const left = Math.max(0, Math.round((entry.deadline - now) / 60000));
									const where = entry.department || "boss 直属";
									return `${entry.codename}(${entry.name}) · ${where} · ${entry.reason === "suspend" ? "部门解散" : "个人解雇"} · 还剩 ${left} 分钟`;
								})
								.join("\n"),
							"info",
						);
						return;
					}
					const result = await runtime.recall(target);
					ctx.ui.notify(result.message, result.ok ? "info" : "error");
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
					let raw: Record<string, unknown> = {};
					try {
						const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
						if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("配置必须是 JSON 对象");
						raw = parsed as Record<string, unknown>;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
							ctx.ui.notify(`无法读取 ${path}：${(error as Error).message}`, "error");
							return;
						}
					}
					try {
						writeJsonAtomic(path, { ...raw, bossDelivery: want });
					} catch (error) {
						ctx.ui.notify(`回执方式写入失败：${(error as Error).message}`, "error");
						return;
					}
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
					const retainWorktrees = () => {
						const artifacts = worktreeArtifacts(ctx.cwd);
						if (!artifacts.length) return false;
						ctx.ui.notify(`有待验收的隔离目录，请先用 /steward worktree list 查看并处理：\n${artifacts.join("\n")}`, "warning");
						return true;
					};
					if (retainWorktrees()) return;
					const ok = await ctx.ui.confirm(
						"清除全部 steward 设定？",
						`将停止所有成员的任务，然后删除 ${root}：团队成员、会话记录、报告、笔记、黑板、编制计划。`,
					);
					if (!ok) {
						ctx.ui.notify("已取消，什么都没删", "info");
						return;
					}
					if (retainWorktrees()) return;
					try {
						await runtime.stopAndWait();
						deps.resetAll();
						const { removed } = wipeStewardState(ctx.cwd);
						deps.writePlanEntry?.({ draft: undefined, phase: "idle" });
						ctx.ui.notify(removed.length > 0 ? `已清除：${removed.join("、")}` : "没有可清的状态", "info");
					} catch (error) {
						ctx.ui.notify(`清理失败：${(error as Error).message}`, "error");
					}
					return;
				}
				case "worktree": {
					// 并行写任务的隔离 checkout：list / show / merge / drop。
					// 合并与丢弃都是不可逆的仓库动作，一律显式给 taskId，不做批量猜测。
					const [action, taskId] = rest;
					if (!action || action === "list") {
						const records = runtime.worktreeList();
						ctx.ui.notify(
							records.length === 0
								? "没有隔离中的任务：并行写才会建临时 worktree，串行/非 git 仓库一直在主目录跑"
								: records.map((r) => `${r.taskId}  ${r.branch}  基线 ${r.base || "未知"}  ${r.path}`).join("\n"),
							"info",
						);
						return;
					}
					if (!taskId) {
						ctx.ui.notify("用法：/steward worktree list | show <taskId> | merge <taskId> | drop <taskId>", "warning");
						return;
					}
					if (action === "show") {
						const result = runtime.inspectWorktree(taskId);
						ctx.ui.notify(result.diff ? `${result.message}\n\n${result.diff}` : result.message, result.ok ? "info" : "error");
						return;
					}
					if (action === "merge" || action === "drop") {
						const verb = action === "merge" ? "合并回登记的基线分支" : "丢弃（改动不要了）";
						const ok = await ctx.ui.confirm("处理隔离任务", `任务 ${taskId}：${verb}？`);
						if (!ok) {
							ctx.ui.notify("已取消", "info");
							return;
						}
						const result = action === "merge" ? runtime.mergeWorktree(taskId) : runtime.discardWorktree(taskId);
						ctx.ui.notify(result.message, result.ok ? "info" : "warning");
						return;
					}
					ctx.ui.notify(`不认识的子命令：worktree ${action}`, "warning");
					return;
				}
				case "plan": {
					// 报告 M10：审批框装不下时，这就是「真能看正文的入口」。
					// 输出到 notify（可滚动），不截断；草案还在的话顺手把当前版也打印出来。
					const draft = runtime.currentDraft;
					const phase = runtime.draftPhase;
					const parts: string[] = [`草案阶段：${phase}`];
					if (draft) parts.push("", renderPlanConfirmation(draft).join("\n"));
					else parts.push("", persistedPlan(runtime.paths));
					ctx.ui.notify(parts.join("\n"), phase === "confirmed" ? "info" : "warning");
					return;
				}
				case "switch": {
					const want = restText.trim();
					let target = want;
					if (!want) {
						const rows = runtime.lines();
						const current = runtime.focus;
						const who = rows.find((row) => row.name === current)?.codename ?? current ?? "boss";
						const body = renderRoster(rows, current);
						ctx.ui.notify([`对话对象：${who}`, ...body, "用法：/steward switch <编号|代号|name|boss>"].join("\n"), "info");
						return;
					}
					if (/^\d+$/.test(want) || want.startsWith("name:")) {
						const roster = [...numberedRoster(runtime.lines()).values()].flat();
						const exact = want.startsWith("name:");
						const selected = exact ? roster.find(({ member }) => member.name === want.slice(5)) : roster[Number(want) - 1];
						if (!selected) {
							ctx.ui.notify(exact ? `没有这个成员：${want.slice(5)}` : `没有编号 ${want} 的成员，用 /steward status 查看当前编号。`, "error");
							return;
						}
						target = selected.member.name;
					}
					const result = runtime.focusOn(target);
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
				case "stop": {
					if (!restText) {
						ctx.ui.notify("用法：/steward stop <成员名|代号|all>", "warning");
						return;
					}
					const result = await runtime.stopWork(restText);
					ctx.ui.notify(result.message, result.ok ? "info" : "error");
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

const reloadState = globalThis as typeof globalThis & {
	__piStewardReload?: { cwd: string; sessionId: string; tasks: ReloadTask[]; inMode: boolean; focus?: string; plan: PlanEntry };
};

export default function (pi: ExtensionAPI) {
	let runtime: StewardRuntime | undefined;
	let runtimeSessionId: string | undefined;
	let ui: StewardUI | undefined;
	let lastCtx: ExtensionContext | undefined;
	let bossWait: { deadline: number; timer?: ReturnType<typeof setTimeout> } | undefined;

	const cancelBossWait = (): void => {
		clearTimeout(bossWait?.timer);
		bossWait = undefined;
	};

	/** 停掉当前会话的等待并恢复界面。rack 退出由调用方收尾。 */
	const detachRuntime = (): StewardRuntime | undefined => {
		cancelBossWait();
		const previous = runtime;
		ui?.exit();
		runtime = undefined;
		runtimeSessionId = undefined;
		ui = undefined;
		return previous;
	};
	const resetAll = (): void => detachRuntime()?.stop();

	const savedSessionId = (ctx: ExtensionContext): string | undefined => {
		return ctx.sessionManager?.getSessionFile?.() ? ctx.sessionManager.getSessionId() : undefined;
	};

	const ensureRuntime = (ctx: ExtensionContext): StewardRuntime => {
		if (!runtime) {
			runtimeSessionId = savedSessionId(ctx);
			runtime = new StewardRuntime({
				cwd: ctx.cwd,
				sessionId: runtimeSessionId,
				requestHireApproval: (request, signal) => hireApprovalDialog(lastCtx ?? ctx, request, signal),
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
			});
			runtime.start();
		}
		return runtime;
	};

	const reviewPendingHire = async (activeRuntime: StewardRuntime, ctx: ExtensionContext): Promise<void> => {
		const result = await activeRuntime.reviewHireApproval();
		if (!result) return;
		ctx.ui.notify(result.message, result.ok ? "info" : "warning");
		if (activeRuntime === runtime && ui?.inMode && activeRuntime.draftPhase === "confirmed") {
			activeRuntime.announceToBoss(messageFrom("steward", `[雇佣审批] ${result.message}`));
		}
	};

	const restoreSessionPlan = (ctx: ExtensionContext): void => {
		const restored = readPlanEntry(ctx);
		if (restored || runtime) {
			const phase = restored?.phase ?? (ui?.inMode ? "drafting" : "idle");
			ensureRuntime(ctx).restoreDraft(restored?.draft, phase, restored?.task);
		}
	};

	pi.on("session_start", async (event, ctx) => {
		const sessionId = savedSessionId(ctx);
		if (runtime && (runtime.cwd !== ctx.cwd || runtimeSessionId !== sessionId)) {
			await detachRuntime()?.stopAndWait();
		}
		lastCtx = ctx;
		const handoff = reloadState.__piStewardReload;
		delete reloadState.__piStewardReload;
		if (event?.reason === "reload" && handoff?.cwd === ctx.cwd && handoff.sessionId === ctx.sessionManager?.getSessionId?.()) {
			const active = ensureRuntime(ctx);
			active.restoreDraft(handoff.plan.draft, handoff.plan.phase, handoff.plan.task);
			if (handoff.inMode) {
				ui = new StewardUI(pi, active, () => lastCtx);
				if (handoff.focus) active.focusOn(handoff.focus);
				ui.attach();
			}
			active.resumeTasks(handoff.tasks);
		} else {
			restoreSessionPlan(ctx);
		}
		if (ctx.hasUI && sessionId && (runtime?.hasPausedTasks() ?? readTasks(stewardPaths(ctx.cwd)).some((task) => task.sessionId === sessionId))) {
			ctx.ui.notify("本会话还有暂停的任务。对 boss 说「继续」即可恢复。", "info");
		}
		if (ctx.hasUI && loadApproval(stewardPaths(ctx.cwd))?.status === "pending") {
			void reviewPendingHire(ensureRuntime(ctx), ctx).catch((error) => {
				ctx.ui.notify(`打开雇佣审批失败：${(error as Error).message}`, "error");
			});
		}
	});

	// boss 有全部的权限（用户才是唯一权威），但「亲自动手」必须分两种情况：
	// - 草案期（还没拿到用户确认）→ **硬拦写文件**：计划都没点头就改仓库，等于跳过了「先调研再计划」；
	//   但调研本身走 bash（git log / rg / pnpm typecheck），那些只读命令要放行；
	// - 计划已确认 → boss 可以亲自执行步骤，属于正常分工。
	// 没人有权限的第三种：cancelled（用户取消了）同样拦写。
	pi.on("tool_call", async (event) => {
		if (!ui?.inMode) return;
		// 不给 `as` 留口子：pi 哪天把 `input` 改名，这里直接编译不过（审计抓到过一次）。
		const record: ToolCallRecord = event;
		const name = record.toolName ?? "";
		if (!SELF_EDIT_TOOLS.has(name)) return;
		const fileArgs = toolCallArgs(record);
		const path =
			typeof fileArgs?.path === "string"
				? fileArgs.path
				: typeof fileArgs?.file_path === "string"
					? fileArgs.file_path
					: undefined;
		// 草案期/取消后：拦。返回 block 让模型看到原因并改走 propose_plan。
		// 判定逻辑在 `draftToolGate()`（导出给单测，免得钩子本身没人测）。
		const blocked = runtime?.blockedFromEditing();
		if (blocked) {
			// 沙箱只对 bash 有意义（`bwrap … -- sh -c`）：powershell 在 Windows 上，
			// 那边既没 bwrap 也不能套 posix shell，所以只走白名单那一档。
			const gate = draftToolGate(record, {
				blocked,
				shellGate: (command) => runtime?.shellGate(command, name === "bash" && runtime.sandboxed) ?? { allow: false },
			});
			if (gate) return gate;
			return undefined;
		}
		// 记录没有已确认计划时发生的零散修改，供 boss 的运行状态使用。
		if (runtime?.shouldWarnSelfEdit()) runtime.noteSelfEdit(name, path);
		return undefined;
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const sessionId = event?.reason === "reload" ? ctx?.sessionManager?.getSessionId?.() : undefined;
		const handoff = runtime && sessionId ? {
			cwd: runtime.cwd, sessionId, tasks: runtime.snapshotReloadTasks(), inMode: ui?.inMode === true,
			focus: runtime.focus, plan: { draft: runtime.currentDraft, phase: runtime.draftPhase, task: runtime.currentTask },
		} : undefined;
		const previous = detachRuntime();
		lastCtx = undefined;
		await previous?.stopAndWait();
		if (handoff) reloadState.__piStewardReload = handoff;
	});

	pi.registerCommand("steward", {
		description:
			"进入 steward 模式 / 管理团队：start|init|attach|exit|status|hire|fire|cost|delivery|switch|plan|worktree|clear；其余文字整串当任务",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const runtime = ensureRuntime(ctx);
			ui ??= new StewardUI(pi, runtime, () => lastCtx);
			await runStewardCommand(args, {
				runtime,
				ui,
				ctx,
				resetAll,
				reviewPendingHire: () => reviewPendingHire(runtime, ctx),
				writePlanEntry: (entry) => writePlanEntry(pi, entry),
			});
		},
	});

	pi.registerTool({
		name: "wait",
		label: "Wait",
		description: "单独调用。立即结束本轮，收到新消息或到达等待时限时继续。退出 Pi 会取消等待。",
		parameters: Type.Object({ seconds: Type.Number({ exclusiveMinimum: 0, maximum: 2_147_483 }) }),
		async execute(_id, { seconds }, signal) {
			signal?.throwIfAborted();
			cancelBossWait();
			bossWait = { deadline: performance.now() + seconds * 1000 };
			return {
				content: [{ type: "text", text: `等待消息，最久 ${seconds} 秒。` }],
				details: {},
				terminate: true,
			};
		},
	});

	pi.registerTool({
		name: "hire",
		label: "Hire",
		description: "批量招募团队成员。首批必须审批，已有团队扩至少于 10 人时直接入册，达到 10 人后按阈值审批；超过硬上限会被拒绝。",
		parameters: Type.Object({
			members: Type.Array(
				Type.Object({
					name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
					codename: Type.Optional(Type.String({ description: "叫得出口的人名，如 阿岩/小满/老陈；不能是岗位名" })),
					role: Type.Optional(Type.String({ description: "manager / worker / reviewer / planner，默认 worker" })),
					department: Type.Optional(
						Type.String({
							description:
								"常驻部门名（跨任务保留，如 docs / core）。部门成员由部长管理，部长只能派活给本部门；留空 = 直属 boss。进一个新部门时这一批里必须带 role: \"manager\" 的部长，否则整批被拒",
						}),
					),
					persona: Type.Optional(
						Type.String({
							description: "可选：成员专属的简短性格、风格或专长描述，写入 .pi/steward/agents/<name>.md",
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
			// 首批未入册时 hire 必须放行 —— 它正是「去申请组队」的那个动作。
			const blocked = runtime.hireBlock();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false, blocked: true } };
			const result = await runtime.hire(
				params.members.map((m) => ({
					name: m.name,
					codename: m.codename,
					role: parseRole(m.role),
					department: m.department,
					persona: m.persona,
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
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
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
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
			const path = runtime.writeBoard(params.content);
			return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
		},
	});

	/**
	 * 交编制计划：草案期里唯一能「往前推」的动作。
	 *
	 * 仿 pi-goal-x 的 propose_goal_draft：工具一被调用就弹确认框，
	 * confirm 才落盘 plan.md 并解锁改文件 / hire / talk；refine/cancel 都停在草案期。
	 */
	pi.registerTool({
		name: "propose_plan",
		label: "Propose Plan",
		description:
			"交编制计划（成员、分步计划和验收）供用户确认。确认后才可改文件、hire 或 talk。花名册为空时，列出首批拟聘成员，确认后先走 hire 审批组队。已有团队可以复用，步骤可由 boss 亲自执行。",
		parameters: Type.Object({
			task: Type.Optional(Type.String({ description: "用户原话；不传则用 /steward 时的任务" })),
			approach: Type.Optional(Type.String({ description: "一段话说明怎么拆这个任务" })),
			// 参与本次任务的现有成员和拟聘成员。
			members: Type.Optional(
				Type.Array(
					Type.Object({
						name: Type.String({ description: "稳定 id（字母数字 . _ -）" }),
						codename: Type.String({ description: "叫出口的人名，别用岗位名" }),
						role: Type.Optional(Type.String({ description: "worker / reviewer / planner / manager，默认 worker" })),
						department: Type.Optional(Type.String({ description: "常驻部门名（跨任务保留，部长管理本部门）；留空 = 直属 boss" })),
						responsibility: Type.String({ description: "这个人负责什么（写边界，别写「协助」）" }),
					}),
				),
			),
			// 分步计划；只有 boss 自己看，成员不会收到。
			steps: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String({ description: "这一步做什么" }),
						owner: Type.Optional(Type.String({ description: "负责人为计划中的成员 name 或亲自执行该步骤的 boss" })),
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
							text: `计划已确认并写入 ${applied.path}。按计划推进，花名册为空时先调用 hire 组队。\n\n${renderPlanConfirmation(draft).join("\n")}`,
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
			// 首批没入册（或连计划都还没交）时不许收尾：审批还在等用户，
			// 这时「收尾」等于把申请留在磁盘上没人管、或把没做过的活记成完成。
			const blocked = runtime.finishBlock();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false, blocked: true } };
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

	// 进入 steward 模式后，把 boss 硬规则与人设追加到系统提示里；退出即消失（每次 run 重新拼）。
	pi.on("before_agent_start", async (event, ctx) => {
		cancelBossWait();
		if (!ui?.inMode) return;
		const paths = stewardPaths(ctx.cwd);
		const extra = buildBossPrompt(paths);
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
		// 回执和报告来自扩展，直接交给 boss，避免触发恢复或被转发给聚焦成员。
		if (event.source !== "interactive" && event.source !== "rpc") return;
		if (event.text.trim() === "继续") {
			const sessionId = savedSessionId(ctx);
			const plan = readPlanEntry(ctx);
			const paused = runtime?.hasPausedTasks() ?? Boolean(sessionId && readTasks(stewardPaths(ctx.cwd)).some((task) => task.sessionId === sessionId));
			const bossHasPlan = plan?.phase === "drafting" || plan?.phase === "confirmed";
			if (paused || (!ui?.inMode && bossHasPlan)) {
				try {
					lastCtx = ctx;
					const active = ensureRuntime(ctx);
					if (!ui?.inMode) restoreSessionPlan(ctx);
					const resumed = active.resumeTasks();
					ui ??= new StewardUI(pi, active, () => lastCtx);
					ui.attach();
					active.focusOn(undefined);
					const note = resumed ? `\n\n[steward] 已恢复 ${resumed} 条未完成的成员任务。` : "";
					return { action: "transform", text: `${messageFrom("user", event.text)}${note}` };
				} catch (error) {
					ctx.ui.notify(`恢复任务失败：${(error as Error).message}`, "error");
					return { action: "handled" };
				}
			}
		}
		// 聚焦成员只重定向交互编辑器的输入。
		if (event.source !== "interactive" || !ui?.inMode) return;
		const focus = runtime?.focus;
		if (!focus) {
			// Pi 先执行扩展命令，剩下的 / 输入在此钩子之后展开技能和提示词模板。
			if (event.text.startsWith("/")) return;
			return { action: "transform", text: messageFrom("user", event.text) };
		}
		// 聚焦成员已不可用时，让这句话回到 boss。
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
		void (async () => {
			try {
				const result = await runtime!.sayFocused(event.text);
				ctx.ui.notify(`已送给 ${runtime!.codenameOf(focus)}（taskId=${result.taskId}），完工后报告会回来`, "info");
			} catch (error) {
				ctx.ui.notify(`派给 ${focus} 失败：${(error as Error).message}`, "error");
			}
		})();
		return { action: "handled" as const };
	});

	// 面板数据要新鲜，但顶层不能开定时器（扩展工厂阶段禁止启动后台资源）。
	pi.on("tool_execution_end", () => ui?.refresh());
	pi.on("turn_start", cancelBossWait);
	pi.on("agent_settled", (event, ctx) => {
		ui?.refresh();
		// 一个 run 结束：下一个请求按最新状态重新锚定。
		live.clear();
		if (event.aborted || ctx.hasPendingMessages?.()) cancelBossWait();
		const wait = bossWait;
		if (!wait || wait.timer) return;
		wait.timer = setTimeout(() => {
			if (bossWait !== wait) return;
			cancelBossWait();
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
			pi.sendMessage(
				{ customType: "steward-wait", content: "[steward] 等待到期，请检查当前进度并继续。", display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}, Math.max(0, wait.deadline - performance.now()));
		wait.timer.unref();
	});
	// 历史被改写（压缩 / 切换会话树）后旧锚点失效，直接丢掉。
	pi.on("session_compact", () => live.clear());
	pi.on("session_tree", (_event, ctx) => {
		cancelBossWait();
		live.clear();
		lastCtx = ctx;
		restoreSessionPlan(ctx);
	});
	// 成员吐字时面板右边的「虚影」要动，所以流式文本也得触发重绘。
	pi.on("message_update", (event) => {
		if (event.message.role === "assistant") ui?.refresh();
	});

	void VERSION;
}
