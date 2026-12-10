/**
 * The real id of the foreground session (used for usage accounting).
 *
 * Kept separate from `savedSessionId`: in-memory sessions also have `getSessionId()` but no session file;
 * accounting must be split by the real id, otherwise several in-memory sessions pile onto one watermark and accumulate twice,
 * while task restoration only recognises ids that can be persisted (those with an existing `getSessionFile()`).
 */
export function liveSessionId(
	ctx: { sessionManager?: { getSessionId?: () => string } } | undefined,
): string | undefined {
	try {
		return ctx?.sessionManager?.getSessionId?.();
	} catch {
		// When the session is closed or switched, pi's sessionManager may throw outright; degrade to unidentified for accounting.
		return undefined;
	}
}
