/**
 * 前台会话的真实 ID（用量记账用）。
 *
 * 与 `savedSessionId` 分开：内存会话同样有 `getSessionId()`，只是没有 session file；
 * 记账必须按真实 ID 分账，否则多个内存会话会挤到同一条水位线上重复累计，
 * 而任务恢复仍只认能落盘的 ID（`getSessionFile()` 存在的那种）。
 */
export function liveSessionId(
	ctx: { sessionManager?: { getSessionId?: () => string } } | undefined,
): string | undefined {
	try {
		return ctx?.sessionManager?.getSessionId?.();
	} catch {
		// 会话已关闭/切换时 pi 的 sessionManager 可能直接抛，记账降级成未识别即可。
		return undefined;
	}
}
