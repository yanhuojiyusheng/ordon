import type { Theme } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { beforeEach, describe, expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { ROLE_TOOLS } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { createFinishWfTool } from "../../src/tools/boss/finish-wf.ts";
import { createFireTool } from "../../src/tools/boss/fire.ts";
import { createHireTool as createBossHireTool, createHireTool } from "../../src/tools/boss/hire.ts";
import { registerBossTools } from "../../src/tools/boss/index.ts";
import { createNoteTool } from "../../src/tools/boss/note.ts";
import { createPlanTool } from "../../src/tools/boss/plan.ts";
import { createPoolTool } from "../../src/tools/boss/pool.ts";
import { createTalkTool } from "../../src/tools/boss/talk.ts";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.ts";
import { setCardLang } from "../../src/tools/card-lang.ts";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.ts";
import { createMemberTools } from "../../src/tools/member/index.ts";
import { createMemberPlanTool, type MemberActiveTaskRef } from "../../src/tools/member/plan.ts";
import { stringEnum } from "../../src/tools/string-enum.ts";
import {
	bossCreateWfParametersSchema,
	bossFinishWfParametersSchema,
	bossGetWfParametersSchema,
	bossUpdateWfParametersSchema,
	EDGE_DSL_GRAMMAR,
	leafGetWfParametersSchema,
	memberCreateWfParametersSchema,
	memberFinishWfParametersSchema,
	memberGetWfParametersSchema,
	memberUpdateWfParametersSchema,
	ownerGetWfParametersSchema,
	prepareCreateWfArguments,
	prepareGetWfArguments,
	prepareUpdateWfArguments,
	WF_REF_GRAMMAR,
} from "../../src/tools/wf-schema.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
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
		const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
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
		const runtime = new OrdonRuntime({ cwd: dir, sessionId: `sess-${tag}`, deliverToBoss: () => {} });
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
				expect(tool.description).toContain(".pi/ordon/config.json");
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
	const fakeRuntime = { config: { language: "en" } } as unknown as OrdonRuntime;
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

	describe("wf-* JSON Schema compatibility, SSOT contracts, and anti-truncation size guard", () => {
		it("flattens nodes/edges/presets without patternProperties or nested object anyOfs, types string enums explicitly, and caps tool/field descriptions", () => {
			const wfSchemas = [
				["bossCreateWf", bossCreateWfParametersSchema],
				["memberCreateWf", memberCreateWfParametersSchema],
				["bossUpdateWf", bossUpdateWfParametersSchema],
				["memberUpdateWf", memberUpdateWfParametersSchema],
			] as const;

			for (const [name, schema] of wfSchemas) {
				const serialized = JSON.stringify(schema);
				expect(serialized, `${name} must not emit patternProperties (collapsed by OpenAI/OpenAPI renderers)`).not.toContain(
					'"patternProperties"',
				);
				expect(serialized.length, `${name} JSON Schema should stay compact (<= 6,500 chars)`).toBeLessThanOrEqual(6_500);

				const props = schema.properties as Record<
					string,
					{
						type?: string;
						description?: string;
						items?: { type?: string; description?: string };
						additionalProperties?: { type?: string; properties?: Record<string, { type?: string; description?: string }> };
					}
				>;

				// `nodes` must expand directly as `{ type: "object", additionalProperties: { type: "object", properties } }` (never wrapped in anyOf).
				expect(props.nodes?.type, `${name}.nodes must be an object`).toBe("object");
				expect(props.nodes?.additionalProperties?.type, `${name}.nodes.additionalProperties must be a direct object`).toBe(
					"object",
				);
				expect(props.nodes?.additionalProperties?.properties, `${name}.nodes must expose step properties directly`).toBeTypeOf(
					"object",
				);

				// `edges` (and `addEdges`/`removeEdges` on update_wf) must be flat `type: "array"` of `type: "string"` (zero nested anyOf).
				expect(props.edges?.type, `${name}.edges must be a flat array`).toBe("array");
				expect(props.edges?.items?.type, `${name}.edges.items must be string`).toBe("string");
				if ("addEdges" in props) {
					expect(props.addEdges?.type, `${name}.addEdges must be a flat array`).toBe("array");
					expect(props.addEdges?.items?.type, `${name}.addEdges.items must be string`).toBe("string");
					expect(props.removeEdges?.type, `${name}.removeEdges must be a flat array`).toBe("array");
					expect(props.removeEdges?.items?.type, `${name}.removeEdges.items must be string`).toBe("string");
				}
				if ("output" in props) {
					expect(props.output?.type, `${name}.output must be a flat array`).toBe("array");
				}

				let maxDescLen = 0;
				const walk = (node: unknown, path: string = name): void => {
					if (!node || typeof node !== "object") return;
					const rec = node as Record<string, unknown>;
					if (typeof rec.description === "string" && rec.description.length > maxDescLen) {
						maxDescLen = rec.description.length;
					}
					if (Array.isArray(rec.enum) && rec.enum.every((v) => typeof v === "string")) {
						expect(rec.type, `${path} string enum must carry explicit type: "string"`).toBe("string");
					}
					for (const [k, val] of Object.entries(rec)) walk(val, `${path}.${k}`);
				};
				walk(schema);
				expect(maxDescLen, `${name} field descriptions should stay concise (<= 160 chars)`).toBeLessThanOrEqual(160);
			}

			// finish_wf and get_wf string enums must also carry explicit `type: "string"`.
			for (const [name, schema] of [
				["bossFinishWf", bossFinishWfParametersSchema],
				["memberFinishWf", memberFinishWfParametersSchema],
				["bossGetWf", bossGetWfParametersSchema],
				["memberGetWf", memberGetWfParametersSchema],
			] as const) {
				const walkEnums = (node: unknown, path: string = name): void => {
					if (!node || typeof node !== "object") return;
					const rec = node as Record<string, unknown>;
					if (Array.isArray(rec.enum) && rec.enum.every((v) => typeof v === "string")) {
						expect(rec.type, `${path} string enum must carry explicit type: "string"`).toBe("string");
					}
					for (const [k, val] of Object.entries(rec)) walkEnums(val, `${path}.${k}`);
				};
				walkEnums(schema);
			}

			// Key SSOT grammar contracts must stay intact across create_wf and update_wf.
			const createProps = bossCreateWfParametersSchema.properties as unknown as Record<string, Record<string, unknown>>;
			const createNodeProps = (
				(createProps.nodes?.additionalProperties as Record<string, unknown>)?.properties ?? {}
			) as Record<string, { description?: string }>;
			const updateProps = bossUpdateWfParametersSchema.properties as Record<string, { description?: string }>;
			expect(createNodeProps.refs?.description).toContain(WF_REF_GRAMMAR);
			expect(updateProps.refs?.description).toContain(WF_REF_GRAMMAR);
			expect((createProps.edges?.items as { description?: string })?.description).toBe(EDGE_DSL_GRAMMAR);
			expect(createNodeProps.writeScope?.description).toContain("#fn1,fn2");
			expect(updateProps.nodes?.description).toContain('"step"');

			// Every registered Boss and Member tool description must stay strictly below the 1,024-char provider cap (<= 600 chars).
			const bossDefs: Array<{ name: string; description: string }> = [];
			registerBossTools(
				{ registerTool: (def: { name: string; description: string }) => bossDefs.push(def) } as never,
				() => ({}) as never,
				() => {},
				() => undefined,
			);
			for (const def of bossDefs) {
				expect(
					def.description.length,
					`boss tool "${def.name}" description (${def.description.length} chars) exceeds 600-char anti-truncation cap`,
				).toBeLessThanOrEqual(600);
			}
			for (const role of ["manager", "worker", "reviewer", "explorer"] as const) {
				const memberDefs = createMemberTools(
					[...ROLE_TOOLS[role]],
					1,
					role,
					"delivery",
					() => true,
					() => undefined,
					() => "",
					() => [],
					"parent-dept",
					async () => ({ ok: true, text: "" }),
				);
				for (const def of memberDefs) {
					expect(
						def.description.length,
						`${role} tool "${def.name}" description (${def.description.length} chars) exceeds 600-char anti-truncation cap`,
					).toBeLessThanOrEqual(600);
				}
				const getWfDef = memberDefs.find((d) => d.name === "get_wf");
				expect(getWfDef).toBeDefined();
				const getWfKeys = Object.keys(
					((getWfDef?.parameters as unknown as { properties?: Record<string, unknown> })?.properties ?? {}),
				).sort();
				if (role === "manager") {
					expect(getWfKeys).toEqual(["deliverables", "detail", "format", "section", "wfId"]);
				} else {
					expect(getWfKeys).toEqual(["deliverables", "detail", "format", "wfId"]);
				}
			}

			// Role-layered get_wf schemas stay minimal, and prepareGetWfArguments self-heals common model mistakes.
			expect(Object.keys(ownerGetWfParametersSchema.properties).sort()).toEqual([
				"deliverables",
				"detail",
				"format",
				"section",
				"wfId",
			]);
			expect(Object.keys(leafGetWfParametersSchema.properties).sort()).toEqual([
				"deliverables",
				"detail",
				"format",
				"wfId",
			]);
			expect(prepareGetWfArguments({ wfId: "wf-1", detail: "json" })).toEqual({ wfId: "wf-1", format: "json" });
			expect(prepareGetWfArguments({ wfId: "wf-1", detail: "definition" })).toEqual({ wfId: "wf-1", detail: "full" });
			expect(prepareGetWfArguments({ wfId: "wf-1", include: ["deliverables"] })).toEqual({
				wfId: "wf-1",
				deliverables: true,
			});
			expect(prepareGetWfArguments({ section: "assigned" })).toEqual({});
			expect(prepareGetWfArguments({ section: "all" })).toEqual({});
			expect(prepareGetWfArguments({ section: "ready" })).toEqual({ section: "decisions" });
			expect(prepareGetWfArguments({ section: "changes" })).toEqual({ section: "decisions" });
			expect(prepareGetWfArguments({ section: "decisions" }, { leaf: true })).toEqual({});
		});

		it("types every string enum across all registered Boss and Member tool schemas and preserves accepted values", () => {
			const enumPaths: string[] = [];
			const walkStringEnums = (root: unknown, rootPath: string): void => {
				const visit = (node: unknown, path: string): void => {
					if (!node || typeof node !== "object") return;
					if (Array.isArray(node)) {
						node.forEach((item, index) => visit(item, `${path}[${index}]`));
						return;
					}
					const rec = node as Record<string, unknown>;
					if (Array.isArray(rec.enum)) {
						enumPaths.push(path);
						expect(rec.enum.length, `${path} enum must not be empty`).toBeGreaterThan(0);
						expect(
							rec.enum.every((value) => typeof value === "string"),
							`${path} must remain a string enum`,
						).toBe(true);
						expect(rec.type, `${path} string enum must carry explicit type: "string"`).toBe("string");
					}
					for (const [key, value] of Object.entries(rec)) visit(value, `${path}.${key}`);
				};
				visit(root, rootPath);
			};

			const schemas: Array<{ name: string; parameters?: unknown }> = [];
			registerBossTools(
				{ registerTool: (def: { name: string; parameters?: unknown }) => schemas.push({ name: def.name, parameters: def.parameters }) } as never,
				() => ({}) as never,
				() => {},
				() => undefined,
			);
			for (const role of ["manager", "worker", "reviewer", "explorer"] as const) {
				for (const def of createMemberTools(
					[...ROLE_TOOLS[role]],
					1,
					role,
					"delivery",
					() => true,
					() => undefined,
					() => "",
					() => [],
					"parent-dept",
					async () => ({ ok: true, text: "" }),
				)) {
					schemas.push({ name: `${role}:${def.name}`, parameters: def.parameters });
				}
			}

			for (const { name, parameters } of schemas) {
				expect(parameters, `${name} must expose a parameter schema`).toBeTypeOf("object");
				walkStringEnums(parameters, name);
			}
			for (const tool of ["pool", "wait", "worktree", "report", "deliver", "hire", "dept", "bg_task", "plan", "create_wf", "update_wf", "finish_wf", "get_wf"]) {
				expect(
					enumPaths.some((path) => path.startsWith(`${tool}.`) || path.includes(`:${tool}.`)),
					`${tool} must expose at least one typed string enum (regression walk coverage)`,
				).toBe(true);
			}

			const helperSchema = stringEnum(["alpha", "beta"], { description: "pick one" });
			const actions: ["alpha", "beta"] = helperSchema.enum;
			const helperRaw = helperSchema as unknown as { type?: string; description?: string };
			expect(actions).toEqual(["alpha", "beta"]);
			expect(helperRaw.type).toBe("string");
			expect(helperRaw.description).toBe("pick one");
			expect(Value.Check(helperSchema, "alpha")).toBe(true);
			expect(Value.Check(helperSchema, "gamma")).toBe(false);
			expect(Value.Check(helperSchema, 1)).toBe(false);
		});

		it("normalizes bare strings, legacy edge objects, and null/delete waiting-node removals via prepareArguments and runtime updateWf", async () => {
			const preparedCreate = prepareCreateWfArguments({
				nodes: {
					work: { target: "w1", goal: "Fix bug" },
					gate: { run: "node -e 'process.exit(0)'" },
				},
				edges: [{ from: "work", to: "gate", when: "always" }, { from: "gate", to: "work", when: "fail", max: 2, failFast: true, group: "g1" }],
				output: "gate",
			});
			expect(preparedCreate.edges).toEqual(["work -> gate (always)", "gate -> work (fail, max=2, failFast, group=g1)"]);
			expect(preparedCreate.output).toEqual(["gate"]);
			expect(Value.Check(bossCreateWfParametersSchema, preparedCreate)).toBe(true);

			// Conflicting group/loopGroup and empty/whitespace edge strings fail closed instead of silently coercing.
			const conflictingGroup = prepareCreateWfArguments({
				nodes: { a: { target: "w1", goal: "A" }, b: { target: "w1", goal: "B" } },
				edges: [{ from: "a", to: "b", group: "g1", loopGroup: "g2" }],
			});
			expect(Value.Check(bossCreateWfParametersSchema, conflictingGroup)).toBe(false);
			const emptyEdge = prepareCreateWfArguments({
				nodes: { a: { target: "w1", goal: "A" } },
				edges: "",
			});
			expect(emptyEdge.edges).toEqual([""]);
			expect(Value.Check(bossCreateWfParametersSchema, emptyEdge)).toBe(false);
			const blankEdge = prepareCreateWfArguments({
				nodes: { a: { target: "w1", goal: "A" } },
				edges: "   ",
			});
			expect(blankEdge.edges).toEqual(["   "]);

			const preparedUpdate = prepareUpdateWfArguments({
				wfId: "wf-1",
				nodes: {
					dropMe: null,
					check: { run: "node -e 'process.exit(0)'" },
				},
				addEdges: "step -> check",
				removeEdges: [{ from: "step", to: "dropMe" }],
				output: "check",
			});
			expect(preparedUpdate.nodes).toEqual({
				dropMe: { delete: true },
				check: { run: ["node -e 'process.exit(0)'"] },
			});
			expect(preparedUpdate.addEdges).toEqual(["step -> check"]);
			expect(preparedUpdate.removeEdges).toEqual(["step -> dropMe"]);
			expect(preparedUpdate.output).toEqual(["check"]);
			expect(Value.Check(bossUpdateWfParametersSchema, preparedUpdate)).toBe(true);

			// Runtime updateWf supports `{ delete: true }` to remove a waiting node and rejects `{ delete: true, goal: ... }`.
			const { dir, paths, team } = freshProject("update-wf-delete-flag");
			hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
			saveTeam(paths, team);
			const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
			trackRuntime(runtime);
			runtime.pool.runTask = async () => ({ status: "done", text: "ok" });
			await runtime.createWf("boss", { target: "boss", goal: "Root" });
			let holdFirst: (() => void) | undefined;
			runtime.pool.runTask = async () => {
				await new Promise<void>((resolve) => {
					holdFirst = resolve;
				});
				return { status: "done", text: "ok" };
			};
			const created = await runtime.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Step A", readOnly: true },
					b: { target: "w1", goal: "Step B", readOnly: true },
				},
				edges: ["a -> b"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;

			const mixedDelete = await runtime.updateWf("boss", {
				wfId,
				nodes: { b: { delete: true, goal: "Conflict" } },
			});
			expect(mixedDelete.ok).toBe(false);
			expect(mixedDelete.message).toContain("cannot combine delete: true with other node fields");

			const cleanDelete = await runtime.updateWf("boss", {
				wfId,
				nodes: { b: { delete: true } },
				removeEdges: ["a -> b"],
			});
			expect(cleanDelete.ok, cleanDelete.message).toBe(true);
			holdFirst?.();
		});
	});
});
