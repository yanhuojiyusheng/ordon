/**
 * Shared formatter for `update_wf` receipt notes: the runtime embeds the overlap/parallel blocks in `message` on some
 * paths (in-flight topology patch, loop-unlock resume) and reports them only through `warnings`/`parallelNotes` on others
 * (running-node contract patch, batch). Boss tool and member RPC must both append just the lines missing from the message
 * so every warning is shown exactly once and never dropped.
 */
export function appendMissingUpdateWfNotes(
	message: string,
	warnings?: readonly string[],
	parallelNotes?: readonly string[],
): string {
	const messageLines = new Set(message.split("\n"));
	const missingWarnings = (warnings ?? []).filter((w) => !messageLines.has(`- ${w}`));
	const missingParallel = (parallelNotes ?? []).filter((n) => !messageLines.has(`- ${n}`));
	const warnBlock = missingWarnings.length
		? `\n[Potential write overlap]\n${missingWarnings.map((w) => `- ${w}`).join("\n")}`
		: "";
	const parallelBlock = missingParallel.length
		? `\n[Same-file parallel (disjoint symbols)]\n${missingParallel.map((n) => `- ${n}`).join("\n")}`
		: "";
	return `${message}${warnBlock}${parallelBlock}`;
}
