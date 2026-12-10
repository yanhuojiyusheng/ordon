import { expect, it } from "vitest";
import { summarizeReceipt } from "../../src/workflow/report.ts";

/** 一条超过摘要阈值的噪声行：确保走「按要点头抽取」分支而不是原样返回。 */
const NOISE = `背景噪声 ${"x".repeat(700)}`;

it("回执摘要：英文新增要点（verdict/findings/evidence/plan/approach/open questions）均可抽取", () => {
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
	for (const marker of ["迁移方案验证通过", "两处解析器分支已对齐", "全绿", "下一步交给审查", "结构化字段替代字符串匹配", "是否需要保留旧键", "复数与多空格都要容错"]) {
		expect(summary.includes(marker), `英文要点「${marker}」应被抽取：${summary}`).toBeTruthy();
	}
	expect(!summary.includes("背景噪声"), `非要点行不应挤占摘要：${summary}`).toBeTruthy();
});

it("回执摘要：旧中文要点抽取不回归", () => {
	const reply = [
		NOISE,
		"结论：完成结构化字段改造",
		"验证：pnpm check 全绿",
		"未决假设：调用方暂不改动",
	].join("\n");

	const summary = summarizeReceipt(reply, undefined, "t-zh-keys", "t-zh-keys.md", 600);
	for (const marker of ["完成结构化字段改造", "pnpm check 全绿", "调用方暂不改动"]) {
		expect(summary.includes(marker), `中文要点「${marker}」应被抽取：${summary}`).toBeTruthy();
	}
	expect(!summary.includes("背景噪声"), `非要点行不应挤占摘要：${summary}`).toBeTruthy();
});
