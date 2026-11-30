import { extractFileOutlines } from "./repo-map.js";

/** 派活时的结构化契约：减少成员重复扫仓与中途反问。 */
export interface TaskBrief {
	/** 相关入口文件或目录，系统会自动附带局部符号轮廓与行号。 */
	files?: string[];
	/** 上级已核实的背景、结论或接口约定。 */
	context?: string;
	/** 允许修改或禁止触碰的边界。 */
	boundaries?: string;
	/** 验收标准与验证命令。 */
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

/** 规范化相对路径以便做交集检测（统一斜杠、去前导 `./` 与尾部 `/`）。 */
export function normalizeScopePath(raw: string): string {
	return raw
		.trim()
		.replace(/\\/g, "/")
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
 * 将任务正文、结构化派活契约与目标文件符号轮廓拼装成给成员的任务文本。
 * 无任何契约字段时原样返回 `text`，保持简洁与既有格式兼容。
 */
export function formatTaskBrief(text: string, brief: TaskBrief | undefined, root?: string): string {
	if (!brief) return text;
	const files = (brief.files ?? []).map((f) => f.trim()).filter(Boolean);
	const context = brief.context?.trim();
	const boundaries = brief.boundaries?.trim();
	const verify = brief.verify?.trim();

	const contract: string[] = [];
	if (files.length > 0) contract.push(`- 入口路径：${files.join("、")}`);
	if (context) contract.push(`- 已知结论：${context}`);
	if (boundaries) contract.push(`- 操作边界：${boundaries}`);
	if (verify) contract.push(`- 验收方式：${verify}`);

	const outlines = root && files.length > 0 ? extractFileOutlines(root, files) : "";
	if (contract.length === 0 && !outlines) return text;

	const parts = [text.trimEnd()];
	if (contract.length > 0) parts.push(`[派活契约]\n${contract.join("\n")}`);
	if (outlines) parts.push(`<steward-map>\n${outlines}\n</steward-map>`);
	return parts.join("\n\n");
}
