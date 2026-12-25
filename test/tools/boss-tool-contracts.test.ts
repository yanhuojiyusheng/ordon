import type { Theme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { createFinishWfTool } from "../../src/tools/boss/finish-wf.ts";
import { createFireTool } from "../../src/tools/boss/fire.ts";
import { createHireTool as createBossHireTool, createHireTool } from "../../src/tools/boss/hire.ts";
import { createNoteTool } from "../../src/tools/boss/note.ts";
import { createPlanTool } from "../../src/tools/boss/plan.ts";
import { createPoolTool } from "../../src/tools/boss/pool.ts";
import { createTalkTool } from "../../src/tools/boss/talk.ts";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.ts";
import { setCardLang } from "../../src/tools/card-lang.ts";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.ts";
import { createMemberPlanTool, type MemberActiveTaskRef } from "../../src/tools/member/plan.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

describe("boss-note-target-trim", () => {
	type Executable = { execute: (...args: unknown[]) => Promise<Record<string, unknown>> };
	type NoteResult = { isError?: boolean; content: { type: "text"; text: string }[]; details: Record<string, unknown> };
	const ctx = { cwd: "/tmp" } as never;
	const call = async (tool: unknown, params: unknown) =>
		(await (tool as Executable).execute("call-1", params, undefined, undefined, ctx)) as NoteResult;
	const text = (result: { content: { type: "text"; text: string }[] }) => result.content.map((part) => part.text).join("\n");

	function fixture(tag: string) {
		const { dir, paths, team } = freshProject(`boss-note-${tag}`);
		hireMembers(team, paths, [{ name: "w1", codename: "Al", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		trackRuntime(runtime);
		return { runtime };
	}

	it("boss note trims a padded target and writes the note to the resolved member", async () => {
		const { runtime } = fixture("padded");
		const note = createNoteTool(() => runtime);

		const prepend = await call(note, { target: "  w1  ", text: "padded prepend note" });
		expect(prepend.isError, text(prepend)).toBeUndefined();
		expect(runtime.readNotes("w1")).toContain("padded prepend note");

		const replace = await call(note, { target: "  Al  ", text: "padded replace note", mode: "replace" });
		expect(replace.isError, text(replace)).toBeUndefined();
		expect(runtime.readNotes("w1")).toContain("padded replace note");
	});

	it("boss note with a whitespace-only target returns an explicit error and writes nothing", async () => {
		const { runtime } = fixture("blank");
		const note = createNoteTool(() => runtime);

		const result = await call(note, { target: "   ", text: "must not land" });
		expect(result.isError).toBe(true);
		expect(result.details.ok).toBe(false);
		expect(text(result)).toBe("note target cannot be empty");
		expect(runtime.readNotes("w1")).toBeUndefined();
	});
});

describe("boss-talk-target-trim", () => {
	function setupBossTalk(tag: string) {
		const { dir, paths, team } = freshProject(tag);
		hireMembers(team, paths, [{ name: "w1", codename: "Al", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, sessionId: `sess-${tag}`, deliverToBoss: () => {} });
		trackRuntime(runtime);
		const inserted: string[] = [];
		const pool = runtime.pool as unknown as {
			insert: (member: string, text: string) => Promise<void>;
		};
		pool.insert = async (_member: string, text: string) => {
			inserted.push(text);
		};
		return { runtime, inserted };
	}

	function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
		return result.content.map((item) => (item.type === "text" ? (item.text ?? "") : "")).join("\n");
	}

	it("boss talk trims a padded target before the gate and sendTalk", async () => {
		const { runtime, inserted } = setupBossTalk("boss-talk-trim");
		const talk = createTalkTool(() => runtime);
		const ctx = {} as Parameters<typeof talk.execute>[4];

		const result = await talk.execute("trim-talk", { target: "  w1  ", text: "quick question" }, undefined, undefined, ctx);
		expect(result.isError, textOf(result)).not.toBe(true);
		expect(result.details).toMatchObject({ status: "sent", target: "w1", codename: "Al" });
		expect(inserted.some((text) => text.includes("quick question")), "the message must reach the trimmed member").toBe(true);
	});

	it("boss talk rejects a whitespace-only target with an explicit error and sends nothing", async () => {
		const { runtime, inserted } = setupBossTalk("boss-talk-blank");
		const talk = createTalkTool(() => runtime);
		const ctx = {} as Parameters<typeof talk.execute>[4];

		const result = await talk.execute("blank-talk", { target: "   ", text: "quick question" }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("talk target cannot be empty");
		expect(result.details).toEqual({ ok: false, status: "blocked" });
		expect(inserted, "a blank target must not deliver any message").toEqual([]);
	});
});

describe("hire-description", () => {
	const bossHire = createBossHireTool(() => ({}) as never);
	const memberHire = createMemberHireTool(1, () => true);

	describe("hire tool descriptions present maxTeamSize cap without approval thresholds", () => {
		for (const [label, tool] of [
			["boss", bossHire],
			["member", memberHire],
		] as const) {
			it(`${label} hire description names maxTeamSize and states hires join directly with no approval`, () => {
				expect(tool.description).toContain("maxTeamSize");
				expect(tool.description).toContain("no approval needed");
				expect(tool.description).not.toContain("hireApprovalMinSize");
				expect(tool.description).not.toContain("growthApprovalThreshold");
			});

			it(`${label} hire description points at where maxTeamSize is configured`, () => {
				expect(tool.description).toContain(".pi/steward/config.json");
			});
		}
	});
});

describe("plan-request-status", () => {
	/**
	 * Regression for BUG-20: the RPC failure path flattened every `!reply.ok` into `refused(reply.text)`, dropping
	 * `details.status` (`unknown`/`not-sent`) and `requestId`. An `advance` is not idempotent, so an aborted RPC whose
	 * outcome is unknown must keep that status and warn against blindly resending the advance.
	 */

	type ToolResult = {
		content: { type: "text"; text: string }[];
		details: Record<string, unknown>;
		isError?: boolean;
	};
	type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

	const TOOL_CTX = {} as never;
	const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");
	const openTasks: MemberActiveTaskRef[] = [{ taskId: "t-1", state: "active" }];

	const makeTool = (callHost: (request: MemberRpcPayload) => Promise<MemberRpcReply>): Executable =>
		createMemberPlanTool(1, () => openTasks, () => true, "worker", undefined, undefined, callHost) as unknown as Executable;

	it("plan keeps status=unknown and requestId when the host RPC outcome is unknown", async () => {
		const tool = makeTool(async () => ({
			ok: false,
			text: "The request had already been sent; the outcome is unknown.",
			details: { status: "unknown" },
		}));
		const result = await tool.execute("p1", { advance: true }, undefined, undefined, TOOL_CTX);
		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ status: "unknown", ok: false });
		expect(typeof result.details.requestId, "the unknown result keeps the requestId for correlation").toBe("string");
		expect(String(result.details.requestId)).toMatch(/^plan-/);
		expect(textOf(result), "the reply text is preserved").toContain("outcome is unknown");
		expect(textOf(result), "and the model is told to verify before retrying an advance").toContain("may already have been applied");
		expect(textOf(result)).toContain("Check the current plan (get_wf) before retrying");
		expect(textOf(result), "plan recovery hints must not reference removed tools").not.toMatch(
			/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/,
		);
	});

	it("plan preserves not-sent text and requestId as an explicit error", async () => {
		const tool = makeTool(async () => ({
			ok: false,
			text: "The foreground did not pick up this request; nothing was executed and retrying is safe.",
			details: { status: "not-sent" },
		}));
		const result = await tool.execute("p2", { advance: true }, undefined, undefined, TOOL_CTX);
		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ status: "error", ok: false });
		expect(String(result.details.requestId)).toMatch(/^plan-/);
		expect(textOf(result)).toContain("retrying is safe");
	});
});

describe("render-result-context-is-error", () => {
	/**
	 * Regression for S3-01: Pi passes `{ content, details }` (no `isError`) to `renderResult` and exposes the failure
	 * flag on the 4th-argument `ToolRenderContext.isError`. Cards must color/fail from `context.isError`, not `result.isError`.
	 */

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
});
