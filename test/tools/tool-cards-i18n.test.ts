import type { Theme } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { cardLang, setCardLang } from "../../src/tools/card-lang.js";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.js";
import { createFinishWfTool } from "../../src/tools/boss/finish-wf.js";
import { createFireTool } from "../../src/tools/boss/fire.js";
import { createHireTool } from "../../src/tools/boss/hire.js";
import { createPlanTool } from "../../src/tools/boss/plan.js";
import { createPoolTool } from "../../src/tools/boss/pool.js";
import { createTalkTool } from "../../src/tools/boss/talk.js";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.js";
import { createMemberPlanTool } from "../../src/tools/member/plan.js";
import type { StewardRuntime } from "../../src/workflow/runtime.js";

/**
 * Phase 5E: bilingual (en/zh) assertions for the nine tool cards.
 *
 * The card language comes from the in-process cache refreshed by `execute` (`card-lang.ts`): `renderResult` has no runtime handle,
 * so this drives the cache + render directly and pins down, one by one, "the same details produce their own copy under each language".
 */

type Rendered = { render(width: number): string[] };
type Renderable = {
	renderResult: (
		result: unknown,
		options: { expanded: boolean; isPartial: boolean },
		theme: Theme,
		context: { outputPad: number },
	) => Rendered;
	execute: (...args: unknown[]) => Promise<unknown>;
};

const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
const stubbed = (tool: unknown) => tool as unknown as Renderable;
const fakeRuntime = { config: { language: "zh" } } as unknown as StewardRuntime;
const getRuntime = () => fakeRuntime;

function render(tool: Renderable, result: unknown, expanded = false): string {
	return tool.renderResult(result, { expanded, isPartial: false }, theme, { outputPad: 0 }).render(80).join("\n");
}

function textResult(details: unknown): { isError: boolean; content: { type: "text"; text: string }[]; details: unknown } {
	return { isError: false, content: [{ type: "text", text: "model-side receipt" }], details };
}

const bothLangs = (tool: Renderable, result: unknown, en: string, zh: string): void => {
	setCardLang("en");
	const enOut = render(tool, result);
	expect(enOut.includes(en), `en card should include "${en}": ${enOut}`).toBeTruthy();
	expect(/[\u4e00-\u9fff]/.test(enOut), `en card must not contain CJK: ${enOut}`).toBeFalsy();
	setCardLang("zh");
	const zhOut = render(tool, result);
	expect(zhOut.includes(zh), `zh card should include "${zh}": ${zhOut}`).toBeTruthy();
	expect(zhOut, "en and zh renderings must not be identical").not.toBe(enOut);
};

it("card language: execute writes config.language and render reads the cache (falls back to en when unrefreshed)", async () => {
	setCardLang(undefined);
	expect(cardLang(), "falls back to en when unrefreshed").toBe("en");
	setCardLang("zh");
	expect(cardLang(), "zh is used after the execute refresh").toBe("zh");
	// create_wf's execute is the wiring sample for "runtime -> setCardLang": a fake runtime reporting zh makes the card render Chinese.
	setCardLang("en");
	const wfRuntime = {
		config: { language: "zh" },
		createWf: async () => ({ ok: true, wfId: "wf-1", message: "created" }),
	} as unknown as StewardRuntime;
	const tool = stubbed(createCreateWfTool(() => wfRuntime));
	await tool.execute("call-1", { target: "boss", goal: "x" } as never, undefined, undefined, {
		cwd: "/tmp",
	} as never);
	expect(cardLang(), "execute must refresh runtime.config.language into the card language").toBe("zh");
});

it("bilingual cards: create_wf / plan(boss) / member plan", () => {
	bothLangs(
		stubbed(createCreateWfTool(getRuntime)),
		textResult({ ok: true, wfId: "wf-1" }),
		"Workflow launched",
		"工作流已创建",
	);
	bothLangs(
		stubbed(createCreateWfTool(getRuntime)),
		textResult({ ok: false, status: "error" }),
		"create_wf failed",
		"创建工作流失败",
	);
	bothLangs(
		stubbed(createPlanTool(getRuntime)),
		textResult({ status: "updated", taskId: "t-1", steps: [] }),
		"Plan cleared (t-1)",
		"已清空执行计划 (t-1)",
	);
	bothLangs(
		stubbed(createMemberPlanTool(1, () => [], () => true)),
		textResult({ status: "updated", taskId: "t-1", steps: [] }),
		"Plan cleared (t-1)",
		"已清空执行计划 (t-1)",
	);
	// Member plan with explicit `getLanguage` (rack-side wiring) follows hot-switched language even when cardLang() stays "en".
	setCardLang("en");
	let rackLang: "en" | "zh" = "zh";
	const rackPlan = stubbed(createMemberPlanTool(1, () => [], () => true, "worker", undefined, () => rackLang));
	expect(render(rackPlan, textResult({ status: "updated", taskId: "t-2", steps: [] }))).toContain("已清空执行计划 (t-2)");
	rackLang = "en";
	expect(render(rackPlan, textResult({ status: "updated", taskId: "t-2", steps: [] }))).toContain("Plan cleared (t-2)");
});

it("bilingual cards: plan progress counts follow the card language for boss and member", () => {
	const steps = [
		{ title: "audit", status: "done" },
		{ title: "fix", status: "in_progress" },
	];
	bothLangs(
		stubbed(createPlanTool(getRuntime)),
		textResult({ status: "updated", taskId: "t-1", plan: { steps } }),
		"1/2 steps",
		"1/2 步",
	);
	bothLangs(
		stubbed(createMemberPlanTool(1, () => [], () => true)),
		textResult({ status: "updated", taskId: "t-1", steps }),
		"1/2 steps",
		"1/2 步",
	);
});

it("bilingual cards: talk / update_wf", () => {
	bothLangs(stubbed(createTalkTool(getRuntime)), textResult({ status: "sent", codename: "w1" }), "Talk sent", "已对话");
	bothLangs(
		stubbed(createUpdateWfTool(getRuntime)),
		textResult({ ok: true, wfId: "wf-1", codename: "w1" }),
		"Workflow updated",
		"契约已更新",
	);
	bothLangs(
		stubbed(createUpdateWfTool(getRuntime)),
		textResult({ ok: false, status: "error" }),
		"update_wf failed",
		"更新失败",
	);
});

it("bilingual cards: finish_wf done/cancelled/failed", () => {
	const finish = stubbed(createFinishWfTool(getRuntime));
	bothLangs(
		finish,
		textResult({ ok: true, outcome: "done", wfIds: ["wf-1"], succeeded: 1, failed: 0 }),
		"Workflow settled",
		"工作流已收尾",
	);
	bothLangs(
		finish,
		textResult({ ok: true, outcome: "cancelled", wfIds: ["wf-1"], succeeded: 1, failed: 0 }),
		"Workflow cancelled",
		"工作流已取消",
	);
	bothLangs(
		finish,
		textResult({ ok: false, outcome: "done", wfIds: ["wf-1"], succeeded: 0, failed: 1 }),
		"finish_wf failed",
		"工作流收尾失败",
	);
});

it("bilingual cards: hire admitted/pending/rejected (with list separator)", () => {
	const hire = stubbed(createHireTool(getRuntime));
	bothLangs(
		hire,
		textResult({
			status: "admitted",
			members: [
				{ name: "w1", codename: "A-Yan" },
				{ name: "w2", codename: "Xiao-Man" },
			],
		}),
		"Hired · A-Yan, Xiao-Man",
		"已入册 · A-Yan、Xiao-Man",
	);
	bothLangs(hire, textResult({ status: "pending" }), "Pending approval", "待审批");
	bothLangs(hire, textResult({ status: "rejected" }), "Not approved", "未获批准");
});

it("bilingual cards: fire has no Chinese label (only echoes model text); neither en nor zh produces Chinese", () => {
	const fire = stubbed(createFireTool(getRuntime));
	for (const lang of ["en", "zh"] as const) {
		setCardLang(lang);
		const out = render(fire, textResult(undefined));
		expect(out.includes("model-side receipt"), `${lang}: fire card should echo the model text: ${out}`).toBeTruthy();
		expect(out, `${lang}: fire card must not invent a Chinese label: ${out}`).not.toMatch(/[\u4e00-\u9fff]/);
	}
});

it("workflow and pool tools let Pi render real call arguments and expand full multi-line results", () => {
	const tools = [
		createCreateWfTool(getRuntime),
		createFinishWfTool(getRuntime),
		createUpdateWfTool(getRuntime),
		createPoolTool(getRuntime),
	];
	const multiLine = {
		isError: false,
		content: [{ type: "text", text: "First summary line\nSecond detail line\nThird graph line" }],
		details: { ok: true, wfId: "wf-1", outcome: "done" },
	};
	setCardLang("zh");
	for (const tool of tools) {
		expect(tool.renderCall, `${tool.name} must not override Pi's default argument renderer`).toBeUndefined();
		const collapsed = render(stubbed(tool), multiLine, false);
		expect(collapsed).toContain("First summary line");
		expect(collapsed).not.toContain("Third graph line");
		const expanded = render(stubbed(tool), multiLine, true);
		expect(expanded).toContain("First summary line");
		expect(expanded).toContain("Second detail line");
		expect(expanded).toContain("Third graph line");
	}
});
