/** 任务简短标题最大字数（用于任务树、等待树、统计与成员上级提示）。 */
export const TASK_TITLE_MAX_CHARS = 20;

/** 规范化 ≤20 字的任务简短标题：压平空白并按码点安全截断；超长时保留省略号标记，避免调用方与看板读者以为自己传的就是完整标题。空白返回 undefined。 */
export function normalizeTaskTitle(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = raw.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	const chars = [...clean];
	if (chars.length <= TASK_TITLE_MAX_CHARS) return clean;
	return `${chars.slice(0, TASK_TITLE_MAX_CHARS - 1).join("")}…`;
}

/** 派活时的结构化契约：按需选填、缺省留空，减少跨字段复读与上下文膨胀。 */
export interface TaskBrief {
	/** ≤20 字简短标题（用于任务树、等待树、统计与成员上级摘要）。 */
	title?: string;
	/** 上级任务 taskId（默认自动挂在派活人当前活跃任务下，多单并行可显式指定）。 */
	parentTaskId?: string;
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
	/** 设为 true 时声明为只读分析单：跳过 worktree 隔离与主写锁，运行期套用只读守卫（仅允许写 `.pi/steward/tmp/`）。与 `isolate: true` 互斥。 */
	readOnly?: boolean;
}

/**
 * 落盘的结构化契约（`TaskBrief` 去掉派活时的 `isolate`/`readOnly` 语义）：新工单在账本里同时保存两份——
 * 展示用的紧凑正文 `text` + 这份结构化字段。
 *
 * 为什么要单独存：正文是给人看的扁平格式，靠分隔符（`, `、` | `）和行首字段名还原，天然不可逆——
 * `src/part, draft.ts` 会被当两个文件，context 里 `- verify: literal example` 这种行会被当新字段。
 * 局部更新（update_task）改从结构化字段合并，只在展示时 `formatTaskBrief` 拼一次，所以再怎么写都无损；
 * 只有旧账本（无此字段）才回落到解析正文。
 */
export interface StoredBrief extends Omit<TaskBrief, "isolate" | "readOnly" | "title" | "parentTaskId"> {
	/**
	 * 立项时的 goal 原文。必须单独存：goal 允许自带换行，甚至自带 `- verify:` 这种字段样式的行，
	 * `parseTaskBrief` 只靠正文切分无法把它们和契约段区分开，局部更新时会把 goal 悄悄截断。
	 */
	goal?: string;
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

/**
 * 边界条目归一：兼容旧版单字符串，也挡住手改过的落盘值（`boundaries: {}` / `[1]` 都见过 ——
 * 直接 `.map`/`.trim` 会在读取账本这一步抛错，把整条 update_task 打成 error）。
 */
function normalizeBoundaries(raw: unknown): string[] {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed ? [trimmed] : [];
	}
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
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

/**
 * 契约段起始标记：新格式字段行与旧格式段标记（`[派活契约]`/`[Task brief]`/`<steward-map>`）。要求前置换行，
 * 所以第 0 行永远算正文 —— goal 至少留一行，否则 `update_task` 会把整段正文当契约吃掉。
 */
const BRIEF_TAIL_START_RE = /\n(?:- (?:files|context|boundaries|verify):|\[\s*(?:派活契约|Task brief)\]|<steward-map>)/;

/**
 * 返工段标记：注入块（`inject.ts`）、`getTaskText` 详情（`runtime-tasks.ts`）与成员读盘
 * （`rack/member-tasks.ts`）三处共用同一字面量，改一处即三处同步。
 */
export const REWORK_SECTION_MARKER = "LATEST REWORK";

/** 字段行开头（`- files:` 等）。 */
const BRIEF_FIELD_HEAD_RE = /^- (files|context|boundaries|verify):/;

/**
 * 把工单正文切一次：`goal` + 从标记行开头直到结尾的契约段。
 *
 * 只负责定位切点，不管字段怎么归并 —— 字段值可以跨行，那是 `parseTaskBrief` 的事。
 */
function splitBriefTail(taskText: string): { goal: string; tail: string } {
	const match = BRIEF_TAIL_START_RE.exec(taskText);
	if (!match) return { goal: taskText.trim(), tail: "" };
	const head = taskText.slice(0, match.index).trim();
	return { goal: head || taskText.trim(), tail: taskText.slice(match.index + 1) };
}

/** 提取工单正文中的纯 `goal` 段（剥离尾随契约字段与旧版契约块），用于列表单行摘要。 */
export function extractTaskGoal(taskText: string): string {
	return splitBriefTail(taskText).goal;
}

/** 为无显式 `title` 的工单自动派生 ≤20 字标题（优先使用显式 `title`，其超长截断已带省略号）。 */
export function deriveTaskTitle(title: string | undefined, taskText: string): string {
	const explicit = normalizeTaskTitle(title);
	if (explicit) return explicit;
	const firstLine = extractTaskGoal(taskText)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean) ?? "";
	const clean = firstLine.replace(/\s+/g, " ").trim();
	const chars = [...clean];
	if (chars.length <= TASK_TITLE_MAX_CHARS) return clean;
	return `${chars.slice(0, TASK_TITLE_MAX_CHARS - 1).join("")}…`;
}

/**
 * UI 列表/详情用的展示标题：
 * - 若工单带显式 `title`（≤20 字），直接展示显式标题；
 * - 若未传 `title`（如历史旧工单），保留完整 `goal` 首行交由 TUI 按实际可用列宽动态截断，避免宽屏下 20 字硬砍留白。
 */
export function taskDisplayTitle(title: string | undefined, taskText: string): string {
	const explicit = normalizeTaskTitle(title);
	if (explicit) return explicit;
	const firstLine = extractTaskGoal(taskText)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean) ?? "";
	return firstLine.replace(/\s+/g, " ").trim();
}

export interface TaskPatchInput {
	title?: string;
	goal?: string;
	files?: string[];
	context?: string;
	boundaries?: readonly string[] | string;
	verify?: string;
}

/** 从已拼装的工单正文中拆回 `goal` 与选填契约字段，供 `update_task` 做局部覆盖合并。 */
export function parseTaskBrief(taskText: string): { goal: string; brief: Omit<TaskBrief, "isolate" | "readOnly" | "title" | "parentTaskId"> } {
	const { goal, tail } = splitBriefTail(taskText);
	if (!tail) return { goal, brief: {} };
	const brief: Omit<TaskBrief, "isolate" | "title" | "parentTaskId"> = {};
	// 字段值可以跨行（context/verify 自己就带换行、旧账本也可能被手工折行）：字段行之后、下一条字段行
	// 之前的行整体算同一字段的续行。续行里可能什么都有——空行、缩进、以 `[`/`<` 开头的正文——
	// 原样保留，只去掉行尾 `\r`；否则 update_task 只改 goal 时这些行会被静默丢掉。
	let field: "files" | "context" | "boundaries" | "verify" | undefined;
	let lines: string[] = [];
	const flush = (): void => {
		if (field && lines.length > 0) {
			if (field === "context" || field === "verify") {
				const value = lines.join("\n").trimEnd();
				if (value) brief[field] = value;
			} else {
				const items = lines.flatMap((line) => splitListLine(field as "files" | "boundaries", line));
				if (items.length > 0) brief[field] = items;
			}
		}
		lines = [];
	};
	for (const raw of tail.split("\n")) {
		const line = raw.replace(/\r$/, "");
		const head = BRIEF_FIELD_HEAD_RE.exec(line);
		if (head) {
			flush();
			field = head[1] as typeof field;
			// 只吃掉 `- label:` 后那一个空格（`formatTaskBrief` 拼的那个），后续缩进属于内容。
			lines.push(line.slice(head[0].length).replace(/^ /, ""));
			continue;
		}
		if (line.startsWith("[派活契约]") || line.startsWith("[Task brief]") || line.startsWith("<steward-map>")) {
			// 旧版段标记：它不是任何字段的续行，后续旧式中文字段名也不在解析范围（兼容旧账本只需不损坏正文）。
			flush();
			field = undefined;
			continue;
		}
		if (field) lines.push(line);
	}
	flush();
	return { goal, brief };
}

/**
 * 列表字段拆条目。分隔符口径是「尽力而为」：一边要能拆开 `formatTaskBrief` 拼出的多个条目，
 * 一边又要让带分隔符的单个条目尽量完整 ——
 * - `files` 只按「逗号 + 空白」切，`src/a,b.ts` 这种无空格逗号保持完整（代价：手写 `a,b` 不会拆开）；
 * - `boundaries` 按竖线切，条目自带的 `|`（如 `grep a | b`）会被拆开，这是已知歧义，不可无损往返。
 */
function splitListLine(field: "files" | "boundaries", line: string): string[] {
	return line
		.split(field === "files" ? /,\s+/ : "|")
		.map((item) => item.trim())
		.filter(Boolean);
}

/**
 * 把一份「可能来自落盘 JSON」的契约归一成结构化契约（去 isolate、去空项、去首尾空白）。
 *
 * 入参按**未知值**处理：这里同时是账本读取边界，手改过的 `tasks.json` 里什么都可能出现
 * （`boundaries: {}`、`files: [1]`、`goal: 42`），任何一个字段抛错都会让读取/更新整条失败。
 */
export function toStoredBrief(brief: unknown): StoredBrief | undefined {
	if (!brief || typeof brief !== "object" || Array.isArray(brief)) return undefined;
	const raw = brief as Record<string, unknown>;
	const goal = typeof raw.goal === "string" ? raw.goal.trim() : "";
	const files = Array.isArray(raw.files)
		? raw.files.filter((f): f is string => typeof f === "string").map((f) => f.trim()).filter(Boolean)
		: [];
	const context = typeof raw.context === "string" ? raw.context.trim() : "";
	const boundaries = normalizeBoundaries(raw.boundaries);
	const verify = typeof raw.verify === "string" ? raw.verify.trim() : "";
	const stored: StoredBrief = {
		...(goal ? { goal } : {}),
		...(files.length > 0 ? { files } : {}),
		...(context ? { context } : {}),
		...(boundaries.length > 0 ? { boundaries } : {}),
		...(verify ? { verify } : {}),
	};
	return Object.keys(stored).length > 0 ? stored : undefined;
}

/**
 * 立项时构造落盘契约：**含 goal**，所以即使一条选填项都没有的工单也带结构化快照
 * （否则 goal 里的换行/字段样式行只能靠正文反解，局部更新时会被截断）。
 */
export function makeStoredBrief(goal: string, brief: unknown): StoredBrief {
	const { goal: _ignored, ...optional } = toStoredBrief(brief) ?? {};
	const trimmed = goal.trim();
	return { ...optional, ...(trimmed ? { goal: trimmed } : {}) };
}

/** 将 `update_task` 的局部字段合并到既有工单正文上，返回新拼装正文与最新 `files` 列表。 */
export function mergeTaskBrief(
	currentText: string,
	patch: TaskPatchInput,
	/** 账本里的结构化契约；缺省（旧账本）才从正文解析。 */
	stored?: unknown,
): { text: string; files: string[]; brief: StoredBrief } {
	const parsed = parseTaskBrief(currentText);
	// 结构化字段优先：`files: ['src/part, draft.ts']` 经正文解析会变成两个条目，只有存下来才无损。
	const base: StoredBrief = toStoredBrief(stored) ?? toStoredBrief(parsed.brief) ?? {};
	const nextGoal = patch.goal !== undefined ? patch.goal.trim() : (base.goal ?? parsed.goal);
	const nextFiles =
		patch.files !== undefined
			? patch.files.map((f) => f.trim()).filter(Boolean)
			: (base.files ?? []);
	const nextContext =
		patch.context !== undefined
			? patch.context.trim() || undefined
			: base.context;
	const nextBoundaries =
		patch.boundaries !== undefined
			? normalizeBoundaries(patch.boundaries)
			: normalizeBoundaries(base.boundaries);
	const nextVerify =
		patch.verify !== undefined
			? patch.verify.trim() || undefined
			: base.verify;

	const brief = makeStoredBrief(nextGoal, {
		files: nextFiles,
		context: nextContext,
		boundaries: nextBoundaries,
		verify: nextVerify,
	});
	const text = formatTaskBrief(nextGoal, brief);
	return { text, files: nextFiles, brief };
}
