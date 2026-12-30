import { expect, it } from "vitest";
import { summarizeReceipt } from "../../src/workflow/report.ts";

/** One noisy line above the summary threshold: forces the "extract by requested keys" branch instead of returning it verbatim. */
const NOISE = `背景噪声 ${"x".repeat(700)}`;

it("receipt summary: English keys without a template basis no longer take over the summary, while template keys are still extracted", () => {
	const reply = [
		NOISE,
		"Verdict: 迁移方案验证通过",
		"Findings: 两处解析器分支已对齐",
		"Evidence: test/workflow/receipt-keys-bilingual.test.ts 全绿",
		"Plan: 下一步交给审查",
		"Approach: 结构化字段替代字符串匹配",
		"Open questions: 是否需要保留旧键",
		"Open  Question: 复数与多空格都要容错",
	].join("\n");

	const summary = summarizeReceipt(reply, undefined, "t-en-keys", "t-en-keys.md", 600);
	// The template basis (src/prompts/*.md) only has Verdict/Plan; findings/evidence/approach/open questions have no template key lines,
	// so after narrowing the whitelist they must no longer count as points, or any noise line could forge `Evidence:` and eat the summary budget.
	for (const marker of ["迁移方案验证通过", "下一步交给审查"]) {
		expect(summary.includes(marker), `the template-key bullet "${marker}" must be extracted: ${summary}`).toBeTruthy();
	}
	for (const marker of ["两处解析器分支已对齐", "全绿", "结构化字段替代字符串匹配", "是否需要保留旧键", "复数与多空格都要容错"]) {
		expect(!summary.includes(marker), `a key without a template basis ("${marker}") must not be extracted: ${summary}`).toBeTruthy();
	}
	expect(!summary.includes("背景噪声"), "non-bullet lines must not crowd the summary").toBeTruthy();
});

it("receipt summary: an English template receipt (`Summary:`/`Changes:`/`Verification:`/`Risks:`/`Assumptions:` in backticks) is extracted", () => {
	const reply = [
		NOISE,
		"- `Summary:` Phase 3 wave 3 receipt layer localized",
		"- `Changes:` src/workflow/report.ts key-line normalization",
		"- `Verification:` pnpm check green with 1039 tests",
		"- `Risks:` none, suffix text only",
		"- `Assumptions:` timeout diagnostics and note markers left as-is",
	].join("\n");
	const summary = summarizeReceipt(reply, undefined, "t-en-template", "t-en-template.md", 600);
	for (const marker of [
		"receipt layer localized",
		"key-line normalization",
		"1039 tests",
		"suffix text only",
		"note markers left as-is",
	]) {
		expect(summary.includes(marker), `the backticked English bullet "${marker}" must be extracted: ${summary}`).toBeTruthy();
	}
	expect(!summary.includes("背景噪声"), `non-bullet lines must not crowd the summary: ${summary}`).toBeTruthy();
});

it("receipt summary: legacy Chinese receipts (bold / list prefix / undecorated mixes) are still extracted for both cases", () => {
	const reply = [
		NOISE,
		"- **结论**：历史回执双兼容",
		"**改动文件**：src/workflow/report.ts",
		"验证：pnpm unit 全绿",
		"风险：回执后缀已英译",
		"未决假设：超时诊断保持原样",
	].join("\n");
	const summary = summarizeReceipt(reply, undefined, "t-zh-compat", "t-zh-compat.md", 600);
	for (const marker of ["历史回执双兼容", "src/workflow/report.ts", "pnpm unit 全绿", "回执后缀已英译", "超时诊断保持原样"]) {
		expect(summary.includes(marker), `the legacy Chinese bullet "${marker}" must still be extracted: ${summary}`).toBeTruthy();
	}
	expect(!summary.includes("背景噪声"), `non-bullet lines must not crowd the summary: ${summary}`).toBeTruthy();
});

it("receipt summary: stale Chinese bullet extraction does not regress", () => {
	const reply = [
		NOISE,
		"结论：完成结构化字段改造",
		"验证：pnpm check 全绿",
		"未决假设：调用方暂不改动",
	].join("\n");

	const summary = summarizeReceipt(reply, undefined, "t-zh-keys", "t-zh-keys.md", 600);
	for (const marker of ["完成结构化字段改造", "pnpm check 全绿", "调用方暂不改动"]) {
		expect(summary.includes(marker), `the Chinese bullet "${marker}" must be extracted: ${summary}`).toBeTruthy();
	}
	expect(!summary.includes("背景噪声"), `non-bullet lines must not crowd the summary: ${summary}`).toBeTruthy();
});

it("receipt summary: structured Markdown deliverable headings extract section bodies instead of bare section titles", () => {
	const deliverableMarkdown = [
		"## Summary",
		"",
		"Fixed phase-aware tail-alert reset when a queued task transitions to running.",
		"",
		"## Approach",
		"",
		`Long process narrative that should not crowd out conclusions ${"a".repeat(650)}`,
		"",
		"## Changes",
		"",
		"- src/workflow/runtime-delivery.ts: reset phase baseline on queue-to-running promotion",
		"",
		"## Verification",
		"",
		"```bash",
		"# comment inside fence must not be mistaken for an ATX heading",
		"```",
		"- vitest run phase-aware-tail-alert (44/44 passed)",
		"",
		"## Risks",
		"",
		"No known residual risks.",
		"",
		"## Items",
		"",
		"### [finding-1] Queue-to-running timer drift",
		"",
		"Detailed repro trace.",
		"",
		"### [root-cause]",
		"",
		"phaseStartedAt kept the queued timestamp across start.",
	].join("\n");

	const summary = summarizeReceipt(deliverableMarkdown, undefined, "t-md-deliver", "t-md-deliver.v1.md", 600);
	expect(summary).toContain("Summary: Fixed phase-aware tail-alert reset");
	expect(summary).toContain("Changes: src/workflow/runtime-delivery.ts");
	expect(summary).toContain("Verification: vitest run phase-aware-tail-alert");
	expect(summary).toContain("Risks: No known residual risks.");
	expect(summary).toContain("[finding-1] Queue-to-running timer drift");
	expect(summary).toContain("[root-cause] phaseStartedAt kept the queued timestamp");
	expect(summary).not.toContain("## Summary\n## Changes");
	expect(summary).not.toContain("Long process narrative");
	expect(summary).not.toContain("comment inside fence");
});
