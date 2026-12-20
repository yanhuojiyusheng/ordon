/**
 * Regression for S3-01: Pi passes `{ content, details }` (no `isError`) to `renderResult` and exposes the failure
 * flag on the 4th-argument `ToolRenderContext.isError`. Cards must color/fail from `context.isError`, not `result.isError`.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.js";
import { createFinishWfTool } from "../../src/tools/boss/finish-wf.js";
import { createFireTool } from "../../src/tools/boss/fire.js";
import { createHireTool } from "../../src/tools/boss/hire.js";
import { createPlanTool } from "../../src/tools/boss/plan.js";
import { createPoolTool } from "../../src/tools/boss/pool.js";
import { createTalkTool } from "../../src/tools/boss/talk.js";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.js";
import { setCardLang } from "../../src/tools/card-lang.js";
import { createMemberPlanTool } from "../../src/tools/member/plan.js";
import type { StewardRuntime } from "../../src/workflow/runtime.js";

type Rendered = { render(width: number): string[] };
type Renderable = {
	renderResult: (
		result: unknown,
		options: { expanded: boolean; isPartial: boolean },
		theme: Theme,
		context: { outputPad: number; isError: boolean },
	) => Rendered;
};

const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` } as unknown as Theme;
const fakeRuntime = { config: { language: "en" } } as unknown as StewardRuntime;
const getRuntime = () => fakeRuntime;
const stubbed = (tool: unknown) => tool as unknown as Renderable;

/** Pi's renderResult result shape: no top-level `isError` property. */
function resultWithoutIsError(details?: unknown): { content: { type: "text"; text: string }[]; details?: unknown } {
	return { content: [{ type: "text", text: "boom" }], ...(details === undefined ? {} : { details }) };
}

function render(tool: unknown, result: unknown, isError: boolean, expanded = false): string {
	return stubbed(tool)
		.renderResult(result, { expanded, isPartial: false }, theme, { outputPad: 0, isError })
		.render(200)
		.join("\n");
}

describe("renderResult uses context.isError", () => {
	beforeEach(() => setCardLang("en"));

	it("colors plain failure text from context.isError across single-line cards", () => {
		const tools = [
			["boss plan", createPlanTool(getRuntime)],
			["fire", createFireTool(getRuntime)],
			["talk", createTalkTool(getRuntime)],
			["hire", createHireTool(getRuntime)],
			["member plan", createMemberPlanTool(1, () => [], () => true)],
		] as const;
		for (const [name, tool] of tools) {
			const result = resultWithoutIsError();
			const errorOut = render(tool, result, true);
			expect(errorOut, `${name}: context.isError=true must color the text as error`).toContain("<error>boom</error>");
			const normalOut = render(tool, result, false);
			expect(normalOut, `${name}: context.isError=false must keep plain text`).toContain("boom");
			expect(normalOut, `${name}: context.isError=false must not use error color`).not.toContain("<error>");
		}
	});

	it("uses context.isError for expanded error text and collapsed failure badges", () => {
		const cards = [
			["create_wf", createCreateWfTool(getRuntime), { ok: true }, "✓ Workflow launched", "✗ create_wf failed"],
			["finish_wf", createFinishWfTool(getRuntime), { ok: true, outcome: "done" }, "✓ Workflow settled", "✗ finish_wf failed"],
			["update_wf", createUpdateWfTool(getRuntime), { ok: true }, "✓ Workflow updated", "✗ update_wf failed"],
			["pool", createPoolTool(getRuntime), { ok: true }, "✓ Pool updated", "✗ Pool action failed"],
		] as const;
		for (const [name, tool, details, successLabel, failureLabel] of cards) {
			const result = resultWithoutIsError(details);
			const expandedError = render(tool, result, true, true);
			expect(expandedError, `${name}: expanded context.isError=true must color text`).toContain("<error>boom</error>");
			const expandedNormal = render(tool, result, false, true);
			expect(expandedNormal, `${name}: expanded context.isError=false must stay plain`).toContain("boom");
			expect(expandedNormal, `${name}: expanded normal must not use error color`).not.toContain("<error>");

			const collapsedError = render(tool, result, true, false);
			expect(collapsedError, `${name}: collapsed context.isError=true must render the failure badge`).toContain(`<error>${failureLabel}</error>`);
			const collapsedNormal = render(tool, result, false, false);
			expect(collapsedNormal, `${name}: collapsed context.isError=false must render the success badge`).toContain(`<success>${successLabel}</success>`);
		}
	});
});
