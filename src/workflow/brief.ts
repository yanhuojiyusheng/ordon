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
