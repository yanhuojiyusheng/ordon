/**
 * Landing point for bilingual receipts: "keep on the human side / strip on the model side".
 *
 * The runtime layer has a group of functions (org adjustments, worktree closure, etc.) returning `{ ok, message, … }`
 * that are both echoed directly to humans by `/steward` commands and serialized to models by tool `execute()`.
 * Before Phase 7B these texts were Chinese-only; after translating them to English the command path still needs the
 * Chinese original, so these return values carry an optional `messageZh` (value = the pre-migration Chinese text, verbatim).
 *
 * Red line: `messageZh` may only be read by the command path. Any object entering a tool `execute()` return value must
 * first pass through `stripMessageZh` / `stripMessageZhList`, otherwise the model context would see both Chinese and
 * English copies of the receipt.
 */

/** Receipt shape carrying an optional Chinese original (the minimal intersection of runtime function return values). */
export type MessageZh = { messageZh?: string };

/** Strip `messageZh`, keeping all other fields as-is (shallow copy; the original object is not modified). */
export function stripMessageZh<T extends MessageZh>(value: T): Omit<T, "messageZh"> {
	const copy: Record<string, unknown> = { ...value };
	delete copy.messageZh;
	return copy as Omit<T, "messageZh">;
}

/** List version of `stripMessageZh` (batch results such as `failed: [{ … }]`). */
export function stripMessageZhList<T extends MessageZh>(values: readonly T[]): Array<Omit<T, "messageZh">> {
	return values.map((value) => stripMessageZh(value));
}
