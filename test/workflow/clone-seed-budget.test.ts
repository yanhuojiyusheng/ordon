import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildCompactedCloneSeed,
	estimateTextTokens,
	extractCloneKnowledge,
	readPendingCloneCompaction,
	writeCloneSeedSessionFile,
} from "../../src/workflow/clone-seed.ts";

const meta = {
	sourceName: "w1",
	sourceCodename: "Abe",
	sourceRole: "worker",
	targetName: "w2",
	targetCodename: "Bo",
	targetRole: "worker",
};

function manyReadEntries(count: number): unknown[] {
	const toolCalls = [];
	const results: unknown[] = [];
	for (let i = 0; i < count; i += 1) {
		const callId = `read-${i}`;
		toolCalls.push({
			type: "toolCall",
			id: callId,
			name: "read",
			arguments: { path: `src/generated/file-${String(i).padStart(3, "0")}.ts` },
		});
		results.push({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: callId,
				content: [{ type: "text", text: `export const value${i} = "${"x".repeat(80)}";` }],
				isError: false,
			},
		});
	}
	return [
		{
			type: "message",
			message: {
				role: "assistant",
				content: toolCalls,
			},
		},
		...results,
	];
}

it("clone-seed/budget: 500 folded read paths stay inside small fallback and compaction char budgets", () => {
	const inlineTokenLimit = 1_000;
	const summaryInputTokenCap = 1_200;
	const entries = manyReadEntries(500);
	const knowledge = extractCloneKnowledge(entries, meta, { inlineTokenLimit, summaryInputTokenCap });

	expect(knowledge.needsCompaction, "500 reads should exceed the small inline token limit").toBe(true);
	expect(knowledge.overflowPaths.length).toBeGreaterThan(400);
	expect(knowledge.seedText).toContain("### read src/generated/file-499.ts");
	expect(knowledge.seedText.length, "the fallback seed must stay within inlineTokenLimit * 4 chars").toBeLessThanOrEqual(
		inlineTokenLimit * 4,
	);
	expect(estimateTextTokens(knowledge.seedText)).toBeLessThanOrEqual(inlineTokenLimit);
	expect(knowledge.seedText).toContain(`(${knowledge.overflowPaths.length} folded for budget; read on demand)`);
	expect(knowledge.seedText).toContain("more paths not listed; read on demand");

	const compactionInput = knowledge.compactionInputText ?? "";
	expect(compactionInput.length, "compaction input must stay within summaryInputTokenCap * 4 chars").toBeGreaterThan(0);
	expect(compactionInput.length).toBeLessThanOrEqual(summaryInputTokenCap * 4);
	expect(estimateTextTokens(compactionInput)).toBeLessThanOrEqual(summaryInputTokenCap);
	expect(compactionInput).toContain(`(${knowledge.compactionOverflowPaths.length} folded for budget; read on demand)`);
	expect(compactionInput).toContain("more paths not listed; read on demand");
});

it("clone-seed/budget: compacted output summarizes 500 overflow labels inside the carried inlineTokenLimit budget", () => {
	const inlineTokenLimit = 1_000;
	const summaryInputTokenCap = 1_200;
	const dir = mkdtempSync(join(tmpdir(), "clone-seed-budget-"));
	try {
		const entries = manyReadEntries(500);
		const knowledge = extractCloneKnowledge(entries, meta, { inlineTokenLimit, summaryInputTokenCap });
		const file = join(dir, "clone-budget.jsonl");
		writeCloneSeedSessionFile(file, dir, undefined, knowledge, meta);
		const pending = readPendingCloneCompaction(file);
		expect(pending, "an over-budget seed should persist a pending compaction marker").toBeTruthy();
		expect(pending!.meta.inlineTokenLimit, "the pending marker must carry the effective inline token limit").toBe(
			inlineTokenLimit,
		);
		expect(pending!.overflowPaths.length).toBeGreaterThan(400);

		const compacted = buildCompactedCloneSeed(
			"compacted summary: core interfaces.",
			pending!.meta,
			pending!.overflowPaths,
		);
		expect(compacted).toContain("compacted summary: core interfaces.");
		expect(compacted.length, "the compacted seed must stay within inlineTokenLimit * 4 chars").toBeLessThanOrEqual(
			inlineTokenLimit * 4,
		);
		expect(compacted).toContain(`(${pending!.overflowPaths.length} not fed to compaction; read on demand)`);
		expect(compacted).toContain("more paths not listed; read on demand");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
