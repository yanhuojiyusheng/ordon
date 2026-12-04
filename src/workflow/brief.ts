/** 派活时的结构化契约：按需选填、缺省留空，减少跨字段复读与上下文膨胀。 */
export interface TaskBrief {
	/** 入口文件、file:line 或 worktree 路径。 */
	files?: string[];
	/** 仅补充接收人尚不知道的前置事实。 */
	context?: string;
	/** 禁改范围与必须守住的边界条件（短词条列表；兼容旧版单字符串）。 */
	boundaries?: readonly string[] | string;
	/** 验收命令或判据。 */
	verify?: string;
	/** 设为 true 时为写任务强制分配独立 git worktree，避免交错派活时等待主目录写者。 */
	isolate?: boolean;
}

export interface ActiveFileScope {
	taskId: string;
	target: string;
	codename: string;
	files: string[];
}

export interface FileOverlap {
	taskId: string;
	target: string;
	codename: string;
	paths: string[];
}

/**
 * 规范化路径以便做冲突交集检测：
 * - 统一正斜杠；
 * - 剥离尾部 `#L10-L20` 或 `:120` / `:120-150` / `:120:4` 行号定位（保留 Windows 盘符 `C:/`）；
 * - 去除前导 `./` 与尾部 `/`。
 */
export function normalizeScopePath(raw: string): string {
	return raw
		.trim()
		.replace(/\\/g, "/")
		.replace(/#L\d+(?:-L?\d+)?$/i, "")
		.replace(/(?<=[^:]):(?!\/)\d+(?:[-:]\d+)*$/, "")
		.replace(/^\.\/+/, "")
		.replace(/\/+$/, "");
}

function pathsOverlap(a: string, b: string): boolean {
	if (!a || !b) return false;
	if (a === b) return true;
	return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** 检测新派写任务的入口路径是否与其它成员在途写任务存在文件或目录重叠。 */
export function findFileOverlaps(
	incomingFiles: readonly string[] | undefined,
	activeScopes: Iterable<ActiveFileScope>,
	incomingTarget: string,
): FileOverlap[] {
	const incoming = [...new Set((incomingFiles ?? []).map(normalizeScopePath).filter(Boolean))];
	if (incoming.length === 0) return [];
	const overlaps: FileOverlap[] = [];
	for (const scope of activeScopes) {
		if (scope.target === incomingTarget) continue;
		const active = [...new Set(scope.files.map(normalizeScopePath).filter(Boolean))];
		if (active.length === 0) continue;
		const hits: string[] = [];
		for (const candidate of incoming) {
			if (active.some((other) => pathsOverlap(candidate, other))) hits.push(candidate);
		}
		if (hits.length > 0) {
			overlaps.push({
				taskId: scope.taskId,
				target: scope.target,
				codename: scope.codename,
				paths: hits,
			});
		}
	}
	return overlaps;
}

function normalizeBoundaries(raw: TaskBrief["boundaries"]): string[] {
	if (!raw) return [];
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed ? [trimmed] : [];
	}
	return raw.map((item) => item.trim()).filter(Boolean);
}

/**
 * 将 `goal` 与非空选填契约拼装成紧凑工单正文（不再附加 `<steward-map>` 符号表）。
 * 无任何有效选填字段时原样返回 `goal`，保留首尾字节兼容既有行为。
 */
export function formatTaskBrief(goal: string, brief: TaskBrief | undefined, _root?: string): string {
	if (!brief) return goal;
	const files = (brief.files ?? []).map((f) => f.trim()).filter(Boolean);
	const context = brief.context?.trim();
	const boundaries = normalizeBoundaries(brief.boundaries);
	const verify = brief.verify?.trim();

	const meta: string[] = [];
	if (files.length > 0) meta.push(`- files: ${files.join(", ")}`);
	if (context) meta.push(`- context: ${context}`);
	if (boundaries.length > 0) meta.push(`- boundaries: ${boundaries.join(" | ")}`);
	if (verify) meta.push(`- verify: ${verify}`);
	if (meta.length === 0) return goal;

	return `${goal.trimEnd()}\n${meta.join("\n")}`;
}

const BRIEF_META_TAIL_RE = /\n(?:- (?:files|context|boundaries|verify):|\[派活契约\]|<steward-map>)[\s\S]*$/;

/** 提取工单正文中的纯 `goal` 段（剥离尾随契约字段与旧版契约块），用于列表单行摘要。 */
export function extractTaskGoal(taskText: string): string {
	const stripped = taskText.replace(BRIEF_META_TAIL_RE, "").trim();
	return stripped || taskText.trim();
}

export interface TaskPatchInput {
	goal?: string;
	files?: string[];
	context?: string;
	boundaries?: readonly string[] | string;
	verify?: string;
}

/** 从已拼装的工单正文中拆回 `goal` 与选填契约字段，供 `update_task` 做局部覆盖合并。 */
export function parseTaskBrief(taskText: string): { goal: string; brief: Omit<TaskBrief, "isolate"> } {
	const match = BRIEF_META_TAIL_RE.exec(taskText);
	if (!match) {
		return { goal: taskText.trim(), brief: {} };
	}
	const goal = taskText.slice(0, match.index).trim() || taskText.trim();
	const tail = taskText.slice(match.index + 1);
	const brief: Omit<TaskBrief, "isolate"> = {};
	for (const line of tail.split(/\r?\n/)) {
		if (line.startsWith("- files:")) {
			const items = line.slice("- files:".length).split(",").map((s) => s.trim()).filter(Boolean);
			if (items.length > 0) brief.files = items;
		} else if (line.startsWith("- context:")) {
			const val = line.slice("- context:".length).trim();
			if (val) brief.context = val;
		} else if (line.startsWith("- boundaries:")) {
			const items = line.slice("- boundaries:".length).split("|").map((s) => s.trim()).filter(Boolean);
			if (items.length > 0) brief.boundaries = items;
		} else if (line.startsWith("- verify:")) {
			const val = line.slice("- verify:".length).trim();
			if (val) brief.verify = val;
		}
	}
	return { goal, brief };
}

/** 将 `update_task` 的局部字段合并到既有工单正文上，返回新拼装正文与最新 `files` 列表。 */
export function mergeTaskBrief(
	currentText: string,
	patch: TaskPatchInput,
): { text: string; files: string[] } {
	const parsed = parseTaskBrief(currentText);
	const nextGoal = patch.goal !== undefined ? patch.goal.trim() : parsed.goal;
	const nextFiles =
		patch.files !== undefined
			? patch.files.map((f) => f.trim()).filter(Boolean)
			: (parsed.brief.files ?? []);
	const nextContext =
		patch.context !== undefined
			? patch.context.trim() || undefined
			: parsed.brief.context;
	const nextBoundaries =
		patch.boundaries !== undefined
			? normalizeBoundaries(patch.boundaries)
			: normalizeBoundaries(parsed.brief.boundaries);
	const nextVerify =
		patch.verify !== undefined
			? patch.verify.trim() || undefined
			: parsed.brief.verify;

	const text = formatTaskBrief(nextGoal, {
		files: nextFiles,
		context: nextContext,
		boundaries: nextBoundaries,
		verify: nextVerify,
	});
	return { text, files: nextFiles };
}
