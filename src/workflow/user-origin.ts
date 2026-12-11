import { USER_ORIGIN_LABELS } from "../team/types.js";

/**
 * The single source of truth for "this ticket came straight from the user" (the boss foreground session).
 *
 * Two different encodings reach the ledger:
 * - `createTask("boss", ...)` persists `assigner: "user"`;
 * - tickets created by `queueTask` / the foreground `sayFocused` path persist the sender label literals
 *   `"you"` / `"user"` plus the zh renderings `"\u4f60"` / `"\u7528\u6237"` (see `src/i18n` and
 *   `fromLabel` in `runtime-tasks.ts`), frequently as a legacy row that carries no `rootTaskId` / `parentTaskId`.
 *
 * The label set itself lives in `USER_ORIGIN_LABELS` (`src/team/types.ts`) so the roster can reuse the same list to forbid
 * member ids/codenames that would impersonate the user (a member named `user` would have its own dispatches read as
 * user-direct).
 *
 * Every source comparison must go through this helper. `runtime-tasks.ts`'s settled-child guard once recognised only
 * the zh labels plus `"user"`, so a `"you"`-labelled user-direct row without lineage was mistaken for an unsettled
 * sub-task and pinned the boss root ticket open forever (same blind spot in `runtime-roster.ts`'s move/migrate sweep).
 */

/** True when `label` is one of the user-origin sender labels (English or Chinese rendering). */
export function isUserOriginLabel(label: string | undefined): boolean {
	return typeof label === "string" && USER_ORIGIN_LABELS.has(label.trim().toLowerCase());
}

/** True when a task record's `assigner` / `assignerLabel` means the user dispatched it directly. */
export function isUserDirectDispatch(record: {
	readonly assigner?: string;
	readonly assignerLabel?: string;
}): boolean {
	return record.assigner === "user" || isUserOriginLabel(record.assignerLabel);
}
