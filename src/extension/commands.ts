import { existsSync, readFileSync } from "node:fs";
import { stewardPaths, wipeStewardState, worktreeArtifacts } from "../project/paths.js";
import { departmentLabel, numberedRoster } from "../team/department.js";
import { writeJsonAtomic } from "../team/team.js";
import type { Role } from "../team/types.js";
import { withDialogGuard } from "../tui/dialog.js";
import type { StewardRuntime } from "../workflow/runtime.js";
import type { StewardCommandDeps } from "./steward.js";

/** 解析 `/steward hire w1:阿岩 w2:小满 --部门 docs`。 */
export function parseHireArgs(
	args: string[],
): Array<{ name: string; codename?: string; role: Role; department?: string }> {
	const out: Array<{ name: string; codename?: string; role: Role; department?: string }> = [];
	let department = "";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--部门" || arg === "--dept") {
			department = args[++i] ?? department;
			continue;
		}
		const [name, codename] = arg.split(":");
		if (!name) continue;
		out.push({ name, codename: codename || undefined, role: "worker" });
	}
	return out.map((entry) => ({ ...entry, department }));
}

export function renderRoster(rows: ReturnType<StewardRuntime["lines"]>, focus?: string): string[] {
	return [...numberedRoster(rows)].flatMap(([department, group]) => [
		departmentLabel({ department }),
		...group.map(({ member, number }) => {
			const marker = member.name === focus ? "▸ " : "  ";
			const tool = member.currentTool ? ` · ${member.currentTool}` : "";
			return `${marker}${number}. ${member.codename}(${member.name}) · ${member.role} · ${member.state}${tool}`;
		}),
	]);
}

export async function handleDeptCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const action = rest[0] ?? "";
	if (!action) {
		const depts = runtime.departmentLines();
		const direct = runtime.directMembers();
		const lines = depts.map(
			(d) =>
				`「${d.name}」· ${d.vacancy ? `（部长空缺，用 /steward dept lead ${d.name} <成员> 补任）` : `部长 ${d.manager}`} · ${d.members.join("、") || "（无成员）"}`,
		);
		lines.push(`boss 直属 · ${direct.length ? direct.map((n) => `${runtime.codenameOf(n)}(${n})`).join("、") : "（无）"}`);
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
}

export async function handleRecallCommand(rest: string[], restText: string, deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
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
}

export function handleDeliveryCommand(want: string, deps: StewardCommandDeps): void {
	const { runtime, ctx } = deps;
	if (want !== "auto" && want !== "steer" && want !== "queue") {
		const bad = want ? `「${want}」不是合法模式；` : "";
		ctx.ui.notify(`${bad}当前回执方式：${runtime.config.bossDelivery}（用法：/steward delivery auto|steer|queue）`, "info");
		return;
	}
	const path = runtime.paths.config;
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
	(runtime.config as { bossDelivery: string }).bossDelivery = want;
	ctx.ui.notify(
		want === "auto"
			? "回执改成 auto：正常完工排队汇总，失败与阻塞告警立刻插入"
			: want === "steer"
				? "回执改成 steer：boss 干活时也会立刻插入（当场看到）"
				: "回执改成 queue：等 boss 这一轮结束再给（不再是 Follow-up 提示）",
		"info",
	);
}

export async function handleClearCommand(deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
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
	const ok = await withDialogGuard(() =>
		ctx.ui.confirm(
			"清除全部 steward 设定？",
			`将停止所有成员的任务，然后删除 ${root}：团队成员、会话记录、报告、笔记、黑板、编制计划。`,
		),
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
}

export async function handleWorktreeCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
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
}

export function handleSwitchCommand(restText: string, deps: StewardCommandDeps): void {
	const { runtime, ui, ctx } = deps;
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
}
