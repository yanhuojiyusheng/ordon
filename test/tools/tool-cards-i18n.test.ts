import type { Theme } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { cardLang, setCardLang } from "../../src/tools/card-lang.js";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.js";
import { createFinishTaskTool } from "../../src/tools/boss/finish-task.js";
import { createFireTool } from "../../src/tools/boss/fire.js";
import { createHireTool } from "../../src/tools/boss/hire.js";
import { createPlanTool } from "../../src/tools/boss/plan.js";
import { createReworkTaskTool } from "../../src/tools/boss/rework-task.js";
import { createTalkTool } from "../../src/tools/boss/talk.js";
import { createUpdateTaskTool } from "../../src/tools/boss/update-task.js";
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
	expect(enOut.includes(en), `en 卡片应出现「${en}」：${enOut}`).toBeTruthy();
	expect(/[\u4e00-\u9fff]/.test(enOut), `en 卡片不得含中文：${enOut}`).toBeFalsy();
	setCardLang("zh");
	const zhOut = render(tool, result);
	expect(zhOut.includes(zh), `zh 卡片应出现「${zh}」：${zhOut}`).toBeTruthy();
	expect(zhOut, "en/zh 两版不得逐字相同").not.toBe(enOut);
};

it("卡片语种：execute 写入 config.language，render 按缓存取（未刷新时按 en）", async () => {
	setCardLang(undefined);
	expect(cardLang(), "未刷新时按 en").toBe("en");
	setCardLang("zh");
	expect(cardLang(), "execute 刷新后取 zh").toBe("zh");
	// create_task's execute is the wiring sample for "runtime -> setCardLang": a fake runtime reporting zh makes the card render Chinese.
	setCardLang("en");
	const tool = stubbed(createCreateTaskTool(() => fakeRuntime));
	await tool.execute("call-1", { target: "boss", goal: "x" } as never, undefined, undefined, {
		cwd: "/tmp",
	} as never);
	expect(cardLang(), "execute 必须把 runtime.config.language 刷进卡片语种").toBe("zh");
});

it("卡片双语：create_task / plan(boss) / member plan", () => {
	bothLangs(
		stubbed(createCreateTaskTool(getRuntime)),
		textResult({ status: "accepted", codename: "w1", taskId: "t-1" }),
		"Task created",
		"已建任务",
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

it("卡片双语：rework_task / talk / update_task", () => {
	const rework = stubbed(createReworkTaskTool(getRuntime));
	bothLangs(
		rework,
		textResult({ status: "reworked", state: "queued", codename: "w1", taskId: "t-1" }),
		"Requeued for rework",
		"已排队返工",
	);
	bothLangs(
		rework,
		textResult({ status: "reworked", state: "active", codename: "w1", taskId: "t-1" }),
		"Sent back for rework",
		"已打回返工",
	);
	bothLangs(stubbed(createTalkTool(getRuntime)), textResult({ status: "sent", codename: "w1" }), "Talk sent", "已对话");
	bothLangs(
		stubbed(createUpdateTaskTool(getRuntime)),
		textResult({ status: "updated", codename: "w1", taskId: "t-1" }),
		"Task updated",
		"已改任务",
	);
});

it("卡片双语：finish_task 单项/批量（含列表连接符）", () => {
	const finish = stubbed(createFinishTaskTool(getRuntime));
	bothLangs(
		finish,
		textResult({ status: "finished", outcome: "done", codename: "w1", taskId: "t-1" }),
		"Accepted & closed",
		"已验收结单",
	);
	bothLangs(
		finish,
		textResult({ status: "finished", outcome: "cancelled", codename: "w1", taskId: "t-1" }),
		"Task cancelled",
		"已取消任务",
	);
	bothLangs(
		finish,
		textResult({ status: "batch", outcome: "done", failed: 0, succeeded: 2, taskIds: ["t-1", "t-2"] }),
		"Accepted & closed 2 task(s) · t-1, t-2",
		"已批量验收结单 2 项 · t-1、t-2",
	);
	bothLangs(
		finish,
		textResult({ status: "batch", outcome: "cancelled", failed: 1, succeeded: 2, taskIds: ["t-1"] }),
		"Batch cancel: 2 succeeded / 1 failed",
		"批量取消：成功 2 / 失败 1",
	);
});

it("卡片双语：hire 入册/待审批/未获批（含列表连接符）", () => {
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

it("卡片双语：fire 无中文标签（只回显模型文案），en/zh 均不产中文", () => {
	const fire = stubbed(createFireTool(getRuntime));
	for (const lang of ["en", "zh"] as const) {
		setCardLang(lang);
		const out = render(fire, textResult(undefined));
		expect(out.includes("model-side receipt"), `${lang}：fire 卡片应回显模型文案：${out}`).toBeTruthy();
		expect(out, `${lang}：fire 卡片不得自造中文标签：${out}`).not.toMatch(/[\u4e00-\u9fff]/);
	}
});
