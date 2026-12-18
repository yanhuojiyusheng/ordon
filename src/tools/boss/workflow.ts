import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import { workflowParametersSchema, type WorkflowToolParams } from "../workflow-schema.js";

type WorkflowToolDetails = {
	ok: boolean;
	action: WorkflowToolParams["action"];
	workflowId?: string;
};

export function createWorkflowTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof workflowParametersSchema, WorkflowToolDetails> {
	return {
		name: "workflow",
		label: "Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			'Orchestrate multi-step work as a durable control-flow graph that starts at and returns to you (owner). nodes: id -> { target, goal } (agent: member, pool, or department manager; read-only agents emit pass/fail) | { run: [cmds] } (0-token shell pass/fail in the upstream worktree) | { owner: true } (checkpoint: pauses and wakes you). edges: arrows like "fix -> check -> verify", "check -> fix (fail, max=2)", "land -> audit (continue, max=3)"; nodes without edges connect to owner, loops need max=N or a checkpoint. Joins wait for all inputs; a downstream write node waits for upstream writes to merge. Never merges: settle with finish_task({ merge: true }). Actions: create, resume, add, status, retry, cancel.',
		promptSnippet:
			"Run a nodes+edges workflow graph (agent / run / owner checkpoint nodes, arrow edges, bounded loops, resume at checkpoints).",
		parameters: workflowParametersSchema,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const res = await runtime.handleWorkflowAction("boss", params);
			return {
				content: [{ type: "text", text: res.message }],
				details: {
					ok: res.ok,
					action: params.action,
					...(res.workflowId ? { workflowId: res.workflowId } : {}),
				},
				...(res.ok ? {} : { isError: true }),
			};
		},
		renderCall(args, theme) {
			const act = args.action ?? "status";
			const nodeCount = args.nodes ? Object.keys(args.nodes).length : 0;
			const label = args.workflowId || args.name || (nodeCount ? `${nodeCount} nodes` : "");
			return new Text(theme.fg("toolTitle", theme.bold(`workflow ${act}${label ? ` ${label}` : ""}`)), 0, 0);
		},
		renderResult(result, _opts, theme) {
			const d = result.details;
			const first = result.content[0]?.type === "text" ? result.content[0].text : "";
			const head = first.split("\n")[0] ?? "";
			const ok = d?.ok !== false;
			const badge = ok
				? theme.fg("success", pickLang(cardLang(), { zh: "✓ 工作流已更新", en: "✓ Workflow updated" }))
				: theme.fg("error", pickLang(cardLang(), { zh: "✗ 工作流操作失败", en: "✗ Workflow action failed" }));
			return new Text(cardJoin([badge, theme.fg("dim", head)]), 0, 0);
		},
	};
}
