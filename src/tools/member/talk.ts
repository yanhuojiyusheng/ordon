import { defineTool } from "@earendil-works/pi-coding-agent";
import { validateTalkText } from "../../rack/rack-protocol.ts";
import { memberTalkParametersSchema, talkToolDocs } from "../org-tool-schemas.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

export function createTalkTool(
	generation: number,
	role: string | undefined,
	departmentOrEmit: string | undefined | EmitMemberEvent,
	maybeEmit?: EmitMemberEvent | CallHostRpc,
	maybeCallHost?: CallHostRpc,
	parentDepartment?: string,
) {
	const department = typeof departmentOrEmit === "function" ? undefined : departmentOrEmit;
	const emit = typeof departmentOrEmit === "function" ? departmentOrEmit : (maybeEmit as EmitMemberEvent);
	const callHost = typeof departmentOrEmit === "function" ? (maybeEmit as CallHostRpc | undefined) : maybeCallHost;
	const docs = talkToolDocs(role, department, parentDepartment);
	return defineTool<typeof memberTalkParametersSchema, MemberRequestDetails>({
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberTalkParametersSchema,
		async execute(_id, params) {
			const target = String(params.target ?? "").trim();
			if (!target) return refused("talk target cannot be empty");
			const checked = validateTalkText(params.text);
			if (!checked.ok) return refused(checked.message);
			const text = checked.text;
			const legacyTaskId = (params as { taskId?: string }).taskId;
			const refId = params.wfId?.trim() || legacyTaskId?.trim() || undefined;
			const requestId = nextRequestId("talk");
			return dispatchMemberRequest(
				{
					kind: "talk",
					requestId,
					generation,
					target,
					text,
					...(refId ? { taskId: refId } : {}),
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
