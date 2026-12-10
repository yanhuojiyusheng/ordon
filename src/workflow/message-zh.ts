/**
 * 双语回执的「人侧保留 / 模型侧剥离」落点。
 *
 * runtime 层有一批函数（组织调整、worktree 收口等）返回 `{ ok, message, … }`，既被
 * `/steward` 命令直接回显给人看，也被工具 `execute()` 序列化给模型看。Phase 7B 之前
 * 这些文案是中文单语，英文化后需要保留中文原文给命令路径，于是这些返回值多带一个
 * 可选 `messageZh`（值＝迁移前中文原文逐字）。
 *
 * 红线：`messageZh` 只允许命令路径读取。任何进入工具 `execute()` 返回值的对象都必须
 * 先过 `stripMessageZh` / `stripMessageZhList`，否则模型上下文会出现中英双份回执。
 */

/** 带可选中文原文的回执形状（runtime 函数返回值的最小交集）。 */
export type MessageZh = { messageZh?: string };

/** 剥掉 `messageZh`，其余字段原样保留（浅拷贝，不改原对象）。 */
export function stripMessageZh<T extends MessageZh>(value: T): Omit<T, "messageZh"> {
	const copy: Record<string, unknown> = { ...value };
	delete copy.messageZh;
	return copy as Omit<T, "messageZh">;
}

/** 列表版 `stripMessageZh`（批量结果如 `failed: [{ … }]`）。 */
export function stripMessageZhList<T extends MessageZh>(values: readonly T[]): Array<Omit<T, "messageZh">> {
	return values.map((value) => stripMessageZh(value));
}
