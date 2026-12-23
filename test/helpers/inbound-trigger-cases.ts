import type { TokenTraceTriggerKind } from "../../src/rack/trace-extract.ts";

export interface InboundTriggerCase {
	label: string;
	text: string;
	kind: TokenTraceTriggerKind;
	from?: string;
}

/**
 * Inbound wake heads produced by the runtime, shared by the live extractor (`src/rack/trace-extract.ts`)
 * and the offline analyzer (`scripts/analyze-tokens.mjs`) tests so both stay aligned.
 */
export const INBOUND_TRIGGER_CASES: readonly InboundTriggerCase[] = [
	// Real user input always keeps user attribution, even when the human quotes a system-looking head.
	{ label: "plain user input", text: "please check the README", kind: "user", from: "user" },
	{ label: "tagged user input", text: "[from user]\nplease check the README", kind: "user", from: "user" },
	{
		label: "tagged user input quoting a system head",
		text: "[from user]\n[steward wait wake] quoted by the human",
		kind: "user",
		from: "user",
	},
	{
		label: "user task dispatch",
		text: "[from user]\nNew task t-1 (details in the latest [TASKS] state block below)",
		kind: "task_assign",
		from: "user",
	},

	// Task dispatch, talk and report envelopes.
	{ label: "boss task dispatch", text: "[from boss]\nNew task t-1", kind: "task_assign", from: "boss" },
	{ label: "Chinese task dispatch", text: "[from boss]\n\u65b0\u589e\u4efb\u52a1 t-1", kind: "task_assign", from: "boss" },
	{ label: "top-level task dispatch", text: "New task t-1", kind: "task_assign" },
	{ label: "talk envelope", text: "[talk from Ada]\nplease add more tests", kind: "talk", from: "Ada" },
	{ label: "report envelope", text: "[report/done from Alex]\ndone", kind: "report", from: "Alex" },
	{ label: "steward sender envelope", text: "[from steward]\nanything", kind: "receipt", from: "steward" },
	{ label: "system sender envelope", text: "[from system]\nanything", kind: "receipt", from: "system" },

	// Wait barrier, settlement and runtime system wake heads.
	{ label: "English batch receipt", text: "[steward batch receipt] all done", kind: "receipt", from: "system" },
	{ label: "Chinese batch receipt", text: "[steward \u6279\u91cf\u56de\u6267] \u5168\u90e8\u5b8c\u6210", kind: "receipt", from: "system" },
	{
		label: "early-wake batch receipt",
		text: "[steward batch receipt · early wake] urgent alert received; delivering the 1 buffered receipts:",
		kind: "receipt",
		from: "system",
	},
	{
		label: "wait wake",
		text: "[steward wait wake] awaited event arrived (delivering 1 receipts including buffered updates):",
		kind: "receipt",
		from: "system",
	},
	{
		label: "wait over",
		text: "[steward WAIT OVER] The tasks or conversation partners you were waiting for are no longer in flight.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "deadlock warning",
		text: "[steward DEADLOCK WARNING] Circular wait detected (boss → w1 → boss); all parties are waiting.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "settlement notice",
		text: "[steward] Task t-1 was settled by boss. No tasks remain; you may stay idle.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "task closeout notice",
		text: "[steward] task t-1 settled and accepted.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "background task closeout notice",
		text: "[steward] background task bg-1 completed.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "org change notice",
		text: "[steward] Org change notice: w1 moved to Fix section.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "blocked dependency notice",
		text: "[steward] Dependent task t-1 (w1) is blocked: upstream failed.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "dispatched task state notice",
		text: "[steward] The task(s) t-1 you dispatched are now accepted.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "role-switch snapshot seed",
		text: "[steward role-switch snapshot · an(an): worker → worker]\nNote: reference only",
		kind: "receipt",
		from: "system",
	},
	{
		label: "inherited-context snapshot seed",
		text: "[steward inherited-context snapshot · source: boss → new member: an(an, worker)]\nNote: reference only",
		kind: "receipt",
		from: "system",
	},

	// Background task banners.
	{
		label: "bg task complete",
		text: "[BG TASK COMPLETE] bg-1 · check · 1s (exit 0)",
		kind: "receipt",
		from: "system",
	},
	{
		label: "bg task failed",
		text: "[BG TASK FAILED] bg-2 · check · 1s (exit 1)",
		kind: "receipt",
		from: "system",
	},
	{
		label: "bg task timed out",
		text: "[BG TASK TIMED OUT] bg-3 · check · 1s (timed out)",
		kind: "receipt",
		from: "system",
	},
	{
		label: "bg task interrupted notice",
		text: "[INTERRUPTED]\n1 background task was cancelled during runtime restart.\nbg-1 · check · log available",
		kind: "receipt",
		from: "system",
	},
	{
		label: "temporary release notice",
		text: "[temp released] Auto-released temporary member Ada(w1) (deliverables and history preserved).",
		kind: "receipt",
		from: "system",
	},
	{
		label: "vacant department handover reminder",
		text: "[vacant-department handover reminder · \"ops\"] Sub-department \"ops\" currently has no manager; a message from Ada was received and stored in the handover book.",
		kind: "receipt",
		from: "system",
	},
	{
		label: "critical escalation cc",
		text: "[cc · critical escalation from Alex] (escalated to boss · reason: blocked)\nneed a decision",
		kind: "receipt",
		from: "system",
	},

	// Workflow, stall and acceptance cards.
	{ label: "workflow done card", text: "[WF DONE] wf-1 · Fix bug", kind: "receipt", from: "system" },
	{ label: "workflow completed card", text: "[WF COMPLETED] wf-1 · Fix bug", kind: "receipt", from: "system" },
	{ label: "workflow cancelled card", text: "[WF CANCELLED] wf-1 · Fix bug", kind: "receipt", from: "system" },
	{
		label: "workflow cancel incomplete card",
		text: "[WF CANCEL INCOMPLETE] wf-1 · Fix bug",
		kind: "receipt",
		from: "system",
	},
	{ label: "workflow blocked card", text: "[WF BLOCKED] wf-1 · Fix bug · node \"n1\" (agent)", kind: "receipt", from: "system" },
	{ label: "stalled card", text: "[STALLED] Member W1 (w1) may be stuck · 5m without activity", kind: "receipt", from: "system" },
	{ label: "accept card", text: "[ACCEPT] t-1 · Fix bug (W1 · v1)", kind: "receipt", from: "system" },
	{ label: "accept blocked card", text: "[ACCEPT BLOCKED] t-1 · Fix bug", kind: "receipt", from: "system" },

	// Capacity/tail-alert wakes.
	{
		label: "capacity snapshot wake",
		text: "[Capacity] 3 slots free\n[READY] 2 tasks waiting",
		kind: "receipt",
		from: "tail_alert",
	},
	{ label: "standalone tail alert", text: "[Tail-alert] queue drained", kind: "receipt", from: "tail_alert" },
	{
		label: "ready plus tail alert",
		text: "[READY] one task ready\n[Tail-alert] wake up",
		kind: "receipt",
		from: "tail_alert",
	},

	// Wait timeout heads.
	{ label: "Chinese wait timeout", text: "[steward \u7b49\u5f85\u5230\u671f] \u5df2\u6536\u96c6 1/2", kind: "wait_timeout", from: "system" },
	{
		label: "bracketed Chinese wait timeout",
		text: "[steward] \u7b49\u5f85\u5230\u671f \u5df2\u6536\u96c6 1/2",
		kind: "wait_timeout",
		from: "system",
	},
	{ label: "English wait timeout", text: "[steward wait timeout] collected 1/2", kind: "wait_timeout", from: "system" },
	{
		label: "bracketed English wait timeout",
		text: "[steward] Wait timeout collected 1/2",
		kind: "wait_timeout",
		from: "system",
	},

	// Handover heads.
	{ label: "machine handover prefix", text: "[steward-handover h-1]\n\u4ea4\u63a5", kind: "handover", from: "system" },
	{ label: "Chinese handover", text: "[\u8865\u4efb\u4ea4\u63a5 · \u539f\u90e8\u957f\u79bb\u4efb]\n\u56de\u6267", kind: "handover", from: "system" },
	{ label: "English handover", text: "[Handover · original manager left]\n\u56de\u6267", kind: "handover", from: "system" },
];
