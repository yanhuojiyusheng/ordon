import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TALK_MAX_CHARS, validateTalkText } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "Required: recipient (name, codename, or \"boss\" when allowed)" }),
	text: Type.String({
		minLength: 1,
		description: `Required: a short message, in-flight correction or blocking single-point clarification (within ${TALK_MAX_CHARS} characters; never paste code snippets or raw logs, and never send polite acknowledgements such as "got it" / "ok")`,
	}),
	taskId: Type.Optional(
		Type.String({
			description: "Optional: taskId used only as a context annotation (links your own or the other side's task; omit it for general communication; pure talk never reactivates a ticket or reattaches a worktree, use rework_task to send work back)",
		}),
	),
});

function talkDocsFor(role: string | undefined, department: string | undefined): {
	description: string;
	promptSnippet: string;
} {
	const dept = (department ?? "").trim();
	if (role === "manager") {
		return {
			description:
				`Pure communication tool: for in-flight correction, verifying facts before acceptance or blocking single-point clarification (within ${TALK_MAX_CHARS} characters; it changes no ticket state and reattaches no worktree). You may contact your direct superior (boss for a top-level department, or your parent department manager — or your acting superior up to boss while superior manager seats are vacant), direct subordinates in this department (including direct sub-department managers, plus members of vacant direct sub-departments while acting down), and peer members (same-parent direct colleagues and sibling managers). Send work back with rework_task, assign work with create_task, check progress with get_task, and report upward with report.`,
			promptSnippet: `Send a short pure-communication message to authorized superiors, subordinates and peers (within ${TALK_MAX_CHARS} characters, changes no ticket state).`,
		};
	}
	if (!dept) {
		return {
			description:
				`Only for minimal clarification of a cross-role blocking single-point question (within ${TALK_MAX_CHARS} characters; every talk wakes the recipient and burns a whole turn of their context). As one of the boss-direct members you may talk to: boss, the sitting manager of a top-level department as a peer, and other boss-direct colleagues; you must never talk to ordinary members inside a department. Use report for progress, blockers or submission.`,
			promptSnippet: `When blocked, send a short message to boss, a top-level department manager or a boss-direct colleague (within ${TALK_MAX_CHARS} characters).`,
		};
	}
	return {
		description:
			`Only for minimal clarification when a blocking single-point question appears in this department's collaboration (within ${TALK_MAX_CHARS} characters; every talk wakes the recipient and burns a whole turn of their context). You are a member of the "${dept}" department and may only talk to the manager of this department (or your acting superior, possibly boss, while the manager chain above you is vacant), colleagues in this department, or the sitting manager of a direct sub-department; you must never talk to boss directly otherwise (nor talk across branches to anyone outside this department). Use report for progress, problems or submission.`,
		promptSnippet: `When blocked, send a short message to the "${dept}" department manager (or acting superior when vacant), colleagues, or a direct sub-department manager (never boss otherwise, within ${TALK_MAX_CHARS} characters).`,
	};
}

export function createTalkTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent | CallHostRpc,
	maybeCallHost?: CallHostRpc,
) {
	const department = typeof departmentOrEmit === "function" ? undefined : departmentOrEmit;
	const emit = typeof departmentOrEmit === "function" ? departmentOrEmit : (maybeEmit as EmitMemberEvent);
	const callHost = typeof departmentOrEmit === "function" ? (maybeEmit as CallHostRpc | undefined) : maybeCallHost;
	const docs = talkDocsFor(role, department);
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters,
		async execute(_id, params) {
			const target = String(params.target ?? "").trim();
			if (!target) return refused("talk target cannot be empty");
			const checked = validateTalkText(params.text);
			if (!checked.ok) return refused(checked.message);
			const text = checked.text;
			const taskId = params.taskId?.trim() || undefined;
			const requestId = nextRequestId("talk");
			return dispatchMemberRequest(
				{
					kind: "talk",
					requestId,
					generation,
					target,
					text,
					...(taskId ? { taskId } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this talk (connection closed); try again when it is back.",
					submittedText: `Message submitted to ${target} (request ${requestId}).`,
					submittedDetails: { target },
				},
			);
		},
	});
}
