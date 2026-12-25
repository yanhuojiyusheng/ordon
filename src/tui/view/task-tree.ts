/**
 * Tree data builders for the `/steward view` task pane (`k`):
 * - `buildInflightTaskTreeRows`: in-flight task tree (expanded by `parentTaskId`, closed parents kept as gray placeholders to preserve lineage);
 * - `buildWaitingTreeRows`: waiting/blocking tree (rooted at the waiter, recursively expanding "whom it waits for / which task → whether that party is running, awaiting acceptance, or itself waiting");
 * - `buildHistoryTaskTreeRows`: historical delivery tree (aggregates every target tree that has history records by `rootTaskId`,
 *   and pulls still-open parent or sibling tasks of the same tree in as well, marking them with the special `live-in-history` highlight).
 */

import { deriveTaskTitle, taskDisplayTitle } from "../../workflow/brief.js";
import { type StewardLanguage, fill, pickLang, TXT } from "./text.js";
import type { MemberView, RoleTaskEntry, ViewSnapshot, ViewTaskHistoryItem, ViewTaskItem } from "./types.js";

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
	/** `ghost-closed` = gray closed-parent placeholder in the in-flight tree; `live-in-history` = still-open node pulled into the history tree. */
	highlight?: "ghost-closed" | "live-in-history";
	taskId: string;
	/** Short title of ≤20 chars (for compact contexts such as ancestor breadcrumbs and subtask lists). */
	title: string;
	/** Primary display text for UI list/detail (an explicit title when present, otherwise the first line of the full goal clipped dynamically to the terminal width). */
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

function toUnifiedHistoryNode(h: ViewTaskHistoryItem): UnifiedTreeNode {
	return {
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
	};
}

function toUnifiedInflightNode(t: ViewTaskItem): UnifiedTreeNode {
	return {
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
	};
}

interface CachedHistoryIndex {
	sig: string;
	byId: Map<string, ViewTaskHistoryItem>;
}

const historyIndexCache = new WeakMap<readonly ViewTaskHistoryItem[], CachedHistoryIndex>();

function historyArraySignature(items: readonly ViewTaskHistoryItem[]): string {
	const len = items.length;
	if (len === 0) return "0";
	const first = items[0]!;
	const last = items[len - 1]!;
	return `${len}:${first.taskId}:${first.finishedAt}:${last.taskId}:${last.finishedAt}`;
}

function taskHistoryByIdMap(items: readonly ViewTaskHistoryItem[]): ReadonlyMap<string, ViewTaskHistoryItem> {
	const sig = historyArraySignature(items);
	const cached = historyIndexCache.get(items);
	if (cached && cached.sig === sig) return cached.byId;
	const byId = new Map<string, ViewTaskHistoryItem>();
	for (const h of items) byId.set(h.taskId, h);
	historyIndexCache.set(items, { sig, byId });
	return byId;
}

/** O(1) lookup of an archived task item inside `snapshot.taskHistory` via a WeakMap-memoized index. */
export function findTaskHistoryById(
	items: readonly ViewTaskHistoryItem[],
	taskId: string,
): ViewTaskHistoryItem | undefined {
	if (!taskId || items.length === 0) return undefined;
	return taskHistoryByIdMap(items).get(taskId);
}

interface CachedHistoryTreeEntry {
	histSig: string;
	tasksSig: string;
	rows: TaskTreeRow[];
}

const historyTreeCache = new WeakMap<readonly ViewTaskHistoryItem[], Map<StewardLanguage, CachedHistoryTreeEntry>>();

function liveTasksTreeSignature(tasks: readonly ViewTaskItem[]): string {
	if (tasks.length === 0) return "";
	let out = `${tasks.length}|`;
	for (const t of tasks) {
		out += `${t.taskId}\0${t.state}\0${t.parentTaskId ?? ""}\0${t.rootTaskId ?? ""}\0${t.title ?? ""}\0${t.text.length}\0${t.targetLabel}\0${t.assignerLabel}\0${t.createdAt}\0${t.startedAt ?? 0}\0${t.deliveredAt ?? 0}\0${t.deliverableVersion ?? 0}\0${t.reportedDone ? 1 : 0}\0${t.waitingPool ? 1 : 0}\0${t.waitingDependency ? 1 : 0}\0${t.plan?.revision ?? 0}\0${t.mergedAt ?? 0}\0${t.droppedUnmergedAt ?? 0}\n`;
	}
	return out;
}

function toUnifiedNodes(snapshot: ViewSnapshot): Map<string, UnifiedTreeNode> {
	const map = new Map<string, UnifiedTreeNode>();
	for (const h of snapshot.taskHistory) {
		map.set(h.taskId, toUnifiedHistoryNode(h));
	}
	// In-flight records overwrite the same-id record first so the freshest live state is never lost.
	for (const t of snapshot.tasks) {
		map.set(t.taskId, toUnifiedInflightNode(t));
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

	const activityCache = new Map<string, number>();
	const maxActivityOf = (rootId: string): number => {
		const cached = activityCache.get(rootId);
		if (cached !== undefined) return cached;
		let best = 0;
		const seen = new Set<string>();
		const stack = [rootId];
		while (stack.length > 0) {
			const id = stack.pop()!;
			if (seen.has(id)) continue;
			seen.add(id);
			best = Math.max(best, allNodes.get(id)?.activityAt ?? 0);
			for (const child of childrenMap.get(id) ?? []) stack.push(child.taskId);
		}
		activityCache.set(rootId, best);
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

	type VisitFrame = {
		node: UnifiedTreeNode;
		depth: number;
		ancestorsHasNext: boolean[];
		isLast: boolean;
		ancestors: TaskAncestorRef[];
	};

	const frameOf = (
		node: UnifiedTreeNode,
		depth: number,
		ancestorsHasNext: boolean[],
		isLast: boolean,
		ancestors: TaskAncestorRef[],
	): VisitFrame => ({ node, depth, ancestorsHasNext, isLast, ancestors });

	// Explicit stack instead of recursion: a very deep legacy parentTaskId chain must never overflow the call stack.
	const walk = (initial: VisitFrame[]): void => {
		const stack = [...initial].reverse();
		while (stack.length > 0) {
			const frame = stack.pop()!;
			const node = frame.node;
			if (visited.has(node.taskId)) continue;
			visited.add(node.taskId);
			const kids = childrenMap.get(node.taskId) ?? [];
			const prefix = makeBranchPrefixes(frame.ancestorsHasNext, frame.isLast);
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
				depth: frame.depth,
				branchPrefix: prefix.unicode,
				branchPrefixAscii: prefix.ascii,
				...(node.inflight ? { inflight: node.inflight } : {}),
				...(node.history ? { history: node.history } : {}),
				ancestors: [...frame.ancestors],
				children: kids.map((c) => ({
					taskId: c.taskId,
					title: c.title,
					targetLabel: c.targetLabel,
					stateLabel: stateLabelOf(c, lang),
				})),
			});
			const nextAncestors: TaskAncestorRef[] = [
				...frame.ancestors,
				{ taskId: node.taskId, title: node.title, targetLabel: node.targetLabel, live: node.kind === "inflight" },
			];
			for (let idx = kids.length - 1; idx >= 0; idx -= 1) {
				const child = kids[idx]!;
				stack.push(
					frameOf(child, frame.depth + 1, [...frame.ancestorsHasNext, idx !== kids.length - 1], idx === kids.length - 1, nextAncestors),
				);
			}
		}
	};

	walk(roots.map((root, idx) => frameOf(root, 0, [], idx === roots.length - 1, [])));
	// Fallback: if a cycle leaves nodes unvisited, backfill them from the roots — never silently drop rows.
	for (const id of includedIds) {
		if (visited.has(id)) continue;
		const node = allNodes.get(id);
		if (node) walk([frameOf(node, 0, [], true, [])]);
	}
	return rows;
}

/** Build "1: task tree" (in-flight task tree): all in-flight tasks plus their closed ancestors as placeholders. */
export function buildInflightTaskTreeRows(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): TaskTreeRow[] {
	if (snapshot.tasks.length === 0) return [];
	// Build only the live nodes plus closed ancestors actually referenced by them (O(liveTasks) instead of scanning all 5,000 history rows).
	const nodes = new Map<string, UnifiedTreeNode>();
	const included = new Set<string>();
	for (const t of snapshot.tasks) {
		nodes.set(t.taskId, toUnifiedInflightNode(t));
		included.add(t.taskId);
	}
	const histById = snapshot.taskHistory.length > 0 ? taskHistoryByIdMap(snapshot.taskHistory) : undefined;
	for (const t of snapshot.tasks) {
		// Walk up `parentTaskId` to add closed parent/ancestor placeholders so subtasks are never orphaned in the tree.
		const seen = new Set<string>([t.taskId]);
		let cur = t.parentTaskId;
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			let parent = nodes.get(cur);
			if (!parent && histById) {
				const hist = histById.get(cur);
				if (hist) {
					parent = toUnifiedHistoryNode(hist);
					nodes.set(cur, parent);
				}
			}
			if (!parent) break;
			included.add(parent.taskId);
			cur = parent.parentTaskId;
		}
	}
	return buildRowsFromSubset(included, nodes, "inflight", lang);
}

/**
 * Build "4: history tree":
 * - select every root target tree containing at least 1 history record;
 * - still-open parent, sibling or child tasks of that tree are pulled in and marked with the special `live-in-history` highlight,
 *   so a glance shows what each big goal has finished and what is still in progress.
 *
 * Memoized by `(snapshot.taskHistory reference, live tasks signature, lang)` so 5,000-entry scrolling and frame ticks are O(1).
 */
export function buildHistoryTaskTreeRows(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): TaskTreeRow[] {
	if (snapshot.taskHistory.length === 0) return [];
	const histSig = historyArraySignature(snapshot.taskHistory);
	const tasksSig = liveTasksTreeSignature(snapshot.tasks);
	let byLang = historyTreeCache.get(snapshot.taskHistory);
	const cached = byLang?.get(lang);
	if (cached && cached.histSig === histSig && cached.tasksSig === tasksSig) {
		return cached.rows;
	}
	const allNodes = toUnifiedNodes(snapshot);

	// Resolve the real top-level root id per node (compatible with legacy data lacking rootTaskId by walking up parentTaskId).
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
	const rows = buildRowsFromSubset(included, allNodes, "history", lang);
	if (!byLang) {
		byLang = new Map();
		historyTreeCache.set(snapshot.taskHistory, byLang);
	}
	byLang.set(lang, { histSig, tasksSig, rows });
	return rows;
}

/** Build "2: waiting tree": rooted at the waiting node, recursively expanding the blocking chain (who waits for whom / which task). */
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
	// Fallback: if some waiter has no waitingLinks, add the open targets it dispatched.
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

	const rankOrder = (a: string, b: string): number => rankOf(a) - rankOf(b) || a.localeCompare(b);
	const roots = [...waiters].filter((id) => !waitedByOtherWaiter.has(id)).sort(rankOrder);
	const rankedWaiters = [...waiters].sort(rankOrder);
	// Waiting components not reachable from any root (e.g. a second deadlocked cycle `c↔d` next to a rooted chain,
	// or two cycles with no entry node at all) must still be reported: pick each leftover component's highest-ranked
	// waiter as its display root, the same rule as the single-cycle fallback, keeping the existing rank/name ordering.
	const reachable = new Set<string>();
	const markReachable = (start: string): void => {
		const stack = [start];
		while (stack.length > 0) {
			const id = stack.pop()!;
			if (reachable.has(id)) continue;
			reachable.add(id);
			if (!waiters.has(id)) continue;
			for (const childId of targetsByOwner.get(id) ?? []) stack.push(childId);
		}
	};
	for (const rootId of roots) markReachable(rootId);
	const leftoverRoots: string[] = [];
	for (const id of rankedWaiters) {
		if (reachable.has(id)) continue;
		leftoverRoots.push(id);
		markReachable(id);
	}

	// Only tasks this owner actually dispatched may label an edge: a plain (non-dispatch) wait on a peer must not borrow
	// someone else's task that merely targets the same member, which would mislabel that node's state.
	const findTaskForEdge = (owner: string, target: string): ViewTaskItem | undefined =>
		snapshot.tasks.find((t) => t.assigner === owner && t.target === target && t.state === "active")
		?? snapshot.tasks.find((t) => t.assigner === owner && t.target === target && t.state === "pending_review")
		?? snapshot.tasks.find((t) => t.assigner === owner && t.target === target);

	const rows: WaitingTreeRow[] = [];
	// Shared descendants in a waiting DAG (diamond waits) are expanded once; later edges still emit an indented
	// reference row so the dependency stays visible without recursively re-expanding the same subtree exponentially.
	const expanded = new Set<string>();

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
		const alreadyExpanded = !isCycle && expanded.has(nodeId);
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
		if (isCycle || alreadyExpanded) return;
		expanded.add(nodeId);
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
	leftoverRoots.forEach((rootId, idx) => {
		expand(rootId, undefined, 0, [], idx === leftoverRoots.length - 1, []);
	});
	return rows;
}

const INFLIGHT_STATE_ORDER: Record<string, number> = {
	active: 0,
	pending_review: 1,
	queued: 2,
};

/**
 * Collect all tasks belonging to a specific homogeneous pool (`poolId`: `"pool:<name>"`):
 * 1) FIFO waiting-queue tasks (`waitingPool: true`, ordered oldest-first by `createdAt` matching `drainPoolQueue`,
 *    stamped with 1-based `queuePosition` `#1, #2, ...`),
 * 2) Claimed in-flight tasks (`active` → `pending_review` → `queued`, newest first),
 * 3) Recent closed/stopped history tasks executed by the pool or its current members (newest first).
 */
export function poolTasksOf(snapshot: ViewSnapshot, poolId: string): RoleTaskEntry[] {
	const poolName = poolId.startsWith("pool:") ? poolId.slice(5) : poolId;
	const poolDept = snapshot.departments.find((d) => d.kind === "pool" && d.name === `pool:${poolName}`);
	const memberNames = new Set((poolDept?.members ?? []).map((m) => m.name));

	const seen = new Set<string>();
	const out: RoleTaskEntry[] = [];

	// 1) FIFO queued tasks waiting for an idle pool member (`createdAt` ascending = exact claim order).
	const waiting = snapshot.tasks
		.filter((t) => t.waitingPool === true && t.poolName === poolName)
		.sort((a, b) => a.createdAt - b.createdAt);
	waiting.forEach((task, idx) => {
		if (seen.has(task.taskId)) return;
		seen.add(task.taskId);
		out.push({ kind: "inflight", taskId: task.taskId, queuePosition: idx + 1, inflight: task });
	});

	// 2) Claimed in-flight tasks currently running / pending review / queued on a pool member.
	const claimed = snapshot.tasks
		.filter((t) => !t.waitingPool && (t.poolName === poolName || memberNames.has(t.target)))
		.sort((a, b) => {
			const orderDiff = (INFLIGHT_STATE_ORDER[a.state] ?? 9) - (INFLIGHT_STATE_ORDER[b.state] ?? 9);
			if (orderDiff !== 0) return orderDiff;
			return b.createdAt - a.createdAt;
		});
	for (const task of claimed) {
		if (seen.has(task.taskId)) continue;
		seen.add(task.taskId);
		out.push({ kind: "inflight", taskId: task.taskId, inflight: task });
	}

	// 3) Closed / stopped history tasks of this pool's members (or cancelled directly while queued in the pool).
	const hist = snapshot.taskHistory
		.filter((h) => h.target === `pool:${poolName}` || memberNames.has(h.target))
		.sort((a, b) => b.finishedAt - a.finishedAt);
	for (const item of hist) {
		if (seen.has(item.taskId)) continue;
		seen.add(item.taskId);
		out.push({ kind: "history", taskId: item.taskId, history: item });
	}
	return out;
}

/**
 * Collect all tasks belonging to a specific role (`detailId`: `"boss"`, `"pool:<name>"`, or a member's internal `name`):
 * in-flight tasks first (`active` → `pending_review` → `queued`, newest first), followed by closed/stopped
 * history tasks (newest first), deduplicated by `taskId`.
 */
export function roleTasksOf(snapshot: ViewSnapshot, roleId: string): RoleTaskEntry[] {
	if (roleId.startsWith("pool:")) return poolTasksOf(snapshot, roleId);
	const seen = new Set<string>();
	const live = snapshot.tasks
		.filter((t) => t.target === roleId)
		.sort((a, b) => {
			const orderDiff = (INFLIGHT_STATE_ORDER[a.state] ?? 9) - (INFLIGHT_STATE_ORDER[b.state] ?? 9);
			if (orderDiff !== 0) return orderDiff;
			return b.createdAt - a.createdAt;
		});
	const out: RoleTaskEntry[] = [];
	for (const task of live) {
		if (seen.has(task.taskId)) continue;
		seen.add(task.taskId);
		out.push({ kind: "inflight", taskId: task.taskId, inflight: task });
	}
	const hist = snapshot.taskHistory
		.filter((h) => h.target === roleId)
		.sort((a, b) => b.finishedAt - a.finishedAt);
	for (const item of hist) {
		if (seen.has(item.taskId)) continue;
		seen.add(item.taskId);
		out.push({ kind: "history", taskId: item.taskId, history: item });
	}
	return out;
}
