/**
 * `/steward view` 任务面板（`k`）的树形数据构造器：
 * - `buildInflightTaskTreeRows`: 在途任务树（按 `parentTaskId` 展开，已结单父节点以灰色占位保血缘）；
 * - `buildWaitingTreeRows`: 等待阻塞树（以等待方为根，递归展开「在等谁 / 哪条任务 → 对方在跑/待验收/也在等谁」）；
 * - `buildHistoryTaskTreeRows`: 历史交付树（按 `rootTaskId` 聚合所有含历史记录的目标树，
 *   并把仍在途的父任务或同树在途子任务一并纳入并标为 `live-in-history` 特殊高亮）。
 */

import { deriveTaskTitle, taskDisplayTitle } from "../../workflow/brief.js";
import { type StewardLanguage, fill, pickLang, TXT } from "./text.js";
import type { MemberView, ViewSnapshot, ViewTaskHistoryItem, ViewTaskItem } from "./types.js";

export interface TaskAncestorRef {
	taskId: string;
	title: string;
	targetLabel: string;
	live: boolean;
}

export interface TaskChildRef {
	taskId: string;
	title: string;
	targetLabel: string;
	stateLabel: string;
}

export interface TaskTreeRow {
	kind: "inflight" | "history";
	/** `ghost-closed` = 在途树里的灰色已结父占位；`live-in-history` = 历史树里纳入的仍在途节点。 */
	highlight?: "ghost-closed" | "live-in-history";
	taskId: string;
	/** ≤20 字短标题（供祖先面包屑、子任务列表等紧凑上下文使用）。 */
	title: string;
	/** UI 列表/详情主展示文本（有显式 title 用 title，否则保留完整 goal 首行按终端宽度动态裁切）。 */
	displayTitle: string;
	depth: number;
	branchPrefix: string;
	branchPrefixAscii: string;
	inflight?: ViewTaskItem;
	history?: ViewTaskHistoryItem;
	ancestors: TaskAncestorRef[];
	children: TaskChildRef[];
}

export interface WaitingTreeRow {
	nodeId: string;
	label: string;
	role?: string;
	department?: string;
	state: string;
	depth: number;
	branchPrefix: string;
	branchPrefixAscii: string;
	task?: ViewTaskItem;
	statusNote: string;
	chain: string[];
	isWarning?: boolean;
}

interface UnifiedTreeNode {
	taskId: string;
	kind: "inflight" | "history";
	title: string;
	displayTitle: string;
	parentTaskId?: string;
	rootTaskId: string;
	target: string;
	targetLabel: string;
	assigner: string;
	assignerLabel: string;
	createdAt: number;
	activityAt: number;
	inflight?: ViewTaskItem;
	history?: ViewTaskHistoryItem;
}

function stateLabelOf(node: UnifiedTreeNode, lang: StewardLanguage = "en"): string {
	if (node.kind === "inflight" && node.inflight) {
		if (node.inflight.state === "pending_review") return pickLang(lang, TXT.tree.toVerify);
		if (node.inflight.state === "queued") return pickLang(lang, TXT.tree.queued);
		return pickLang(lang, TXT.tree.inProgress);
	}
	const outcome = node.history?.outcome ?? "done";
	if (outcome === "cancelled") return pickLang(lang, TXT.tree.cancelled);
	if (outcome === "stopped") return pickLang(lang, TXT.tree.stopped);
	return pickLang(lang, TXT.tree.done);
}

function makeBranchPrefixes(ancestorsHasNext: readonly boolean[], isLast: boolean): { unicode: string; ascii: string } {
	if (ancestorsHasNext.length === 0) return { unicode: "", ascii: "" };
	let unicode = "";
	let ascii = "";
	for (let i = 0; i < ancestorsHasNext.length - 1; i += 1) {
		const hasNext = ancestorsHasNext[i];
		unicode += hasNext ? "│  " : "   ";
		ascii += hasNext ? "|  " : "   ";
	}
	unicode += isLast ? "└─ " : "├─ ";
	ascii += isLast ? "`- " : "|- ";
	return { unicode, ascii };
}

function toUnifiedNodes(snapshot: ViewSnapshot): Map<string, UnifiedTreeNode> {
	const map = new Map<string, UnifiedTreeNode>();
	for (const h of snapshot.taskHistory) {
		map.set(h.taskId, {
			taskId: h.taskId,
			kind: "history",
			title: deriveTaskTitle(h.title, h.text) || h.taskId,
			displayTitle: taskDisplayTitle(h.title, h.text) || h.taskId,
			...(h.parentTaskId ? { parentTaskId: h.parentTaskId } : {}),
			rootTaskId: h.rootTaskId || h.taskId,
			target: h.target,
			targetLabel: h.targetLabel,
			assigner: h.assigner,
			assignerLabel: h.assignerLabel,
			createdAt: h.createdAt,
			activityAt: Math.max(h.finishedAt, h.createdAt),
			history: h,
		});
	}
	// 在途优先覆盖同 ID 记录，保证最新实时态不丢。
	for (const t of snapshot.tasks) {
		map.set(t.taskId, {
			taskId: t.taskId,
			kind: "inflight",
			title: deriveTaskTitle(t.title, t.text) || t.taskId,
			displayTitle: taskDisplayTitle(t.title, t.text) || t.taskId,
			...(t.parentTaskId ? { parentTaskId: t.parentTaskId } : {}),
			rootTaskId: t.rootTaskId || t.taskId,
			target: t.target,
			targetLabel: t.targetLabel,
			assigner: t.assigner,
			assignerLabel: t.assignerLabel,
			createdAt: t.createdAt,
			activityAt: Math.max(t.startedAt ?? t.createdAt, t.createdAt),
			inflight: t,
		});
	}
	return map;
}

function buildRowsFromSubset(
	includedIds: ReadonlySet<string>,
	allNodes: ReadonlyMap<string, UnifiedTreeNode>,
	mode: "inflight" | "history",
	lang: StewardLanguage = "en",
): TaskTreeRow[] {
	const childrenMap = new Map<string, UnifiedTreeNode[]>();
	const roots: UnifiedTreeNode[] = [];

	for (const id of includedIds) {
		const node = allNodes.get(id);
		if (!node) continue;
		const pid = node.parentTaskId && node.parentTaskId !== node.taskId && includedIds.has(node.parentTaskId)
			? node.parentTaskId
			: undefined;
		if (pid) {
			const list = childrenMap.get(pid) ?? [];
			list.push(node);
			childrenMap.set(pid, list);
		} else {
			roots.push(node);
		}
	}

	const maxActivityOf = (id: string, seen = new Set<string>()): number => {
		if (seen.has(id)) return 0;
		seen.add(id);
		const node = allNodes.get(id);
		let best = node?.activityAt ?? 0;
		for (const child of childrenMap.get(id) ?? []) {
			best = Math.max(best, maxActivityOf(child.taskId, seen));
		}
		return best;
	};

	if (mode === "history") {
		roots.sort((a, b) => maxActivityOf(b.taskId) - maxActivityOf(a.taskId) || b.createdAt - a.createdAt);
	} else {
		roots.sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId));
	}
	for (const list of childrenMap.values()) {
		list.sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId));
	}

	const rows: TaskTreeRow[] = [];
	const visited = new Set<string>();

	const visit = (
		node: UnifiedTreeNode,
		depth: number,
		ancestorsHasNext: boolean[],
		isLast: boolean,
		ancestors: TaskAncestorRef[],
	): void => {
		if (visited.has(node.taskId)) return;
		visited.add(node.taskId);
		const kids = childrenMap.get(node.taskId) ?? [];
		const prefix = makeBranchPrefixes(ancestorsHasNext, isLast);
		const highlight: TaskTreeRow["highlight"] =
			mode === "inflight" && node.kind === "history"
				? "ghost-closed"
				: mode === "history" && node.kind === "inflight"
					? "live-in-history"
					: undefined;
		rows.push({
			kind: node.kind,
			...(highlight ? { highlight } : {}),
			taskId: node.taskId,
			title: node.title,
			displayTitle: node.displayTitle,
			depth,
			branchPrefix: prefix.unicode,
			branchPrefixAscii: prefix.ascii,
			...(node.inflight ? { inflight: node.inflight } : {}),
			...(node.history ? { history: node.history } : {}),
			ancestors: [...ancestors],
			children: kids.map((c) => ({
				taskId: c.taskId,
				title: c.title,
				targetLabel: c.targetLabel,
				stateLabel: stateLabelOf(c, lang),
			})),
		});
		const nextAncestors: TaskAncestorRef[] = [
			...ancestors,
			{ taskId: node.taskId, title: node.title, targetLabel: node.targetLabel, live: node.kind === "inflight" },
		];
		kids.forEach((child, idx) => {
			const childIsLast = idx === kids.length - 1;
			visit(child, depth + 1, [...ancestorsHasNext, !childIsLast], childIsLast, nextAncestors);
		});
	};

	roots.forEach((root, idx) => {
		visit(root, 0, [], idx === roots.length - 1, []);
	});
	// 兜底：若存在环导致未访问节点，按根补齐，绝不静默丢行。
	for (const id of includedIds) {
		if (visited.has(id)) continue;
		const node = allNodes.get(id);
		if (node) visit(node, 0, [], true, []);
	}
	return rows;
}

/** 构造「1: 任务树」（在途任务树）：包含全部在途任务及其已结单祖先占位。 */
export function buildInflightTaskTreeRows(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): TaskTreeRow[] {
	if (snapshot.tasks.length === 0) return [];
	const allNodes = toUnifiedNodes(snapshot);
	const included = new Set<string>();
	for (const t of snapshot.tasks) {
		included.add(t.taskId);
		// 沿 parentTaskId 向上补入已结单的父/祖先占位，防止子任务在树中孤立。
		const seen = new Set<string>([t.taskId]);
		let cur = t.parentTaskId;
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const parent = allNodes.get(cur);
			if (!parent) break;
			included.add(parent.taskId);
			cur = parent.parentTaskId;
		}
	}
	return buildRowsFromSubset(included, allNodes, "inflight", lang);
}

/**
 * 构造「4: 历史树」：
 * - 选出所有包含至少 1 条历史记录的根目标树；
 * - 树中仍在途的父任务、兄弟任务或子任务一并纳入并标记为 `live-in-history` 特殊高亮，
 *   让用户一眼看清每个大目标已完成的功能与仍在推进的部分。
 */
export function buildHistoryTaskTreeRows(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): TaskTreeRow[] {
	if (snapshot.taskHistory.length === 0) return [];
	const allNodes = toUnifiedNodes(snapshot);

	// 为每个节点解析真实顶层根 ID（兼容旧数据无 rootTaskId 时沿 parentTaskId 向上找）。
	const resolvedRoot = new Map<string, string>();
	const findRoot = (id: string): string => {
		const cached = resolvedRoot.get(id);
		if (cached) return cached;
		const seen = new Set<string>();
		let cur: string | undefined = id;
		let root = id;
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const node = allNodes.get(cur);
			if (!node) break;
			root = node.taskId;
			if (node.parentTaskId && allNodes.has(node.parentTaskId)) {
				cur = node.parentTaskId;
			} else if (node.rootTaskId && node.rootTaskId !== node.taskId && allNodes.has(node.rootTaskId)) {
				cur = node.rootTaskId;
			} else {
				break;
			}
		}
		resolvedRoot.set(id, root);
		return root;
	};

	const activeHistoryRoots = new Set<string>();
	for (const h of snapshot.taskHistory) {
		activeHistoryRoots.add(findRoot(h.taskId));
	}
	const included = new Set<string>();
	for (const id of allNodes.keys()) {
		if (activeHistoryRoots.has(findRoot(id))) included.add(id);
	}
	return buildRowsFromSubset(included, allNodes, "history", lang);
}

/** 构造「2: 等待树」：以等待节点为根，递归展开等待阻塞链（谁在等谁 / 哪条任务）。 */
export function buildWaitingTreeRows(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): WaitingTreeRow[] {
	const memberById = new Map<string, MemberView>();
	for (const dept of snapshot.departments) {
		for (const m of dept.members) memberById.set(m.name, m);
	}

	const labelOf = (id: string): string => {
		if (id === "boss") return pickLang(lang, TXT.node.boss);
		const m = memberById.get(id);
		return m ? (m.department ? `${m.codename}(${m.department})` : m.codename) : id;
	};

	const stateOf = (id: string): string => {
		if (id === "boss") return snapshot.boss.state;
		return memberById.get(id)?.state ?? "idle";
	};

	const waiters = new Set<string>();
	if (snapshot.boss.state === "waiting") waiters.add("boss");
	for (const m of memberById.values()) {
		if (m.state === "waiting") waiters.add(m.name);
	}
	if (waiters.size === 0) return [];

	const targetsByOwner = new Map<string, string[]>();
	const addTarget = (from: string, to: string) => {
		if (!from || !to || from === to) return;
		const list = targetsByOwner.get(from) ?? [];
		if (!list.includes(to)) list.push(to);
		targetsByOwner.set(from, list);
	};
	for (const link of snapshot.waitingLinks) {
		if (waiters.has(link.from)) addTarget(link.from, link.to);
	}
	// 兜底：若某等待方没有 waitingLinks，补充它名下派出的未结单目标。
	for (const owner of waiters) {
		if ((targetsByOwner.get(owner)?.length ?? 0) > 0) continue;
		for (const t of snapshot.tasks) {
			if (t.assigner === owner && t.target !== owner) addTarget(owner, t.target);
		}
	}

	const waitedByOtherWaiter = new Set<string>();
	for (const [owner, targets] of targetsByOwner) {
		if (!waiters.has(owner)) continue;
		for (const target of targets) {
			if (waiters.has(target)) waitedByOtherWaiter.add(target);
		}
	}

	const rankOf = (id: string): number => {
		if (id === "boss") return 0;
		return memberById.get(id)?.role === "manager" ? 1 : 2;
	};

	let roots = [...waiters].filter((id) => !waitedByOtherWaiter.has(id));
	if (roots.length === 0) {
		// 全员成环（死锁）：按管理层级挑最高节点作为展示根。
		roots = [...waiters].sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b)).slice(0, 1);
	} else {
		roots.sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b));
	}

	const findTaskForEdge = (owner: string, target: string): ViewTaskItem | undefined =>
		snapshot.tasks.find((t) => t.assigner === owner && t.target === target && t.state === "active")
		?? snapshot.tasks.find((t) => t.assigner === owner && t.target === target && t.state === "pending_review")
		?? snapshot.tasks.find((t) => t.assigner === owner && t.target === target)
		?? snapshot.tasks.find((t) => t.target === target && t.state === "active")
		?? snapshot.tasks.find((t) => t.target === target);

	const rows: WaitingTreeRow[] = [];

	const describeNode = (id: string, task: ViewTaskItem | undefined, isCycle: boolean): { note: string; warn: boolean } => {
		if (isCycle) return { note: pickLang(lang, TXT.tree.cycle), warn: true };
		const st = stateOf(id);
		const m = memberById.get(id);
		if (st === "waiting") {
			const n = targetsByOwner.get(id)?.length ?? 0;
			return {
				note: n > 0 ? fill(lang, TXT.tree.waitingN, { n }) : pickLang(lang, TXT.tree.waitingNoTarget),
				warn: n === 0,
			};
		}
		if (task?.state === "pending_review") return { note: pickLang(lang, TXT.tree.reviewPending), warn: true };
		if (st === "stuck") return { note: pickLang(lang, TXT.tree.stuck), warn: true };
		if (st === "dead") return { note: pickLang(lang, TXT.tree.offline), warn: true };
		if (st === "running") {
			const tool = id === "boss" ? snapshot.boss.currentTool : m?.currentTool;
			return {
				note: tool ? fill(lang, TXT.tree.running, { tool }) : pickLang(lang, TXT.tree.runningNoTool),
				warn: false,
			};
		}
		if (st === "interrupted") return { note: pickLang(lang, TXT.tree.paused), warn: true };
		return { note: pickLang(lang, TXT.tree.idleNoReply), warn: true };
	};

	const expand = (
		nodeId: string,
		parentOwner: string | undefined,
		depth: number,
		ancestorsHasNext: boolean[],
		isLast: boolean,
		path: string[],
	): void => {
		const isCycle = path.includes(nodeId);
		const task = parentOwner
			? findTaskForEdge(parentOwner, nodeId)
			: snapshot.tasks.find((t) => t.target === nodeId && t.state === "active") ?? snapshot.tasks.find((t) => t.target === nodeId);
		const { note, warn } = describeNode(nodeId, task, isCycle);
		const prefix = makeBranchPrefixes(ancestorsHasNext, isLast);
		const label = labelOf(nodeId);
		const nextChain = [...path.map(labelOf), label];
		const m = memberById.get(nodeId);
		rows.push({
			nodeId,
			label,
			...(m ? { role: String(m.role), department: m.department } : nodeId === "boss" ? { role: "boss" } : {}),
			state: stateOf(nodeId),
			depth,
			branchPrefix: prefix.unicode,
			branchPrefixAscii: prefix.ascii,
			...(task ? { task } : {}),
			statusNote: note,
			chain: nextChain,
			...(warn ? { isWarning: true } : {}),
		});
		if (isCycle) return;
		if (!waiters.has(nodeId)) return;
		const children = targetsByOwner.get(nodeId) ?? [];
		const nextPath = [...path, nodeId];
		children.forEach((childId, idx) => {
			const childLast = idx === children.length - 1;
			expand(childId, nodeId, depth + 1, [...ancestorsHasNext, !childLast], childLast, nextPath);
		});
	};

	roots.forEach((rootId, idx) => {
		expand(rootId, undefined, 0, [], idx === roots.length - 1, []);
	});
	return rows;
}
