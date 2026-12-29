import { defineTool } from "@earendil-works/pi-coding-agent";
import {
	memberUpdateWfParametersSchema,
	parseWriteScopeShorthand,
	prepareUpdateWfArguments,
	updateWfToolDocs,
	type MemberUpdateWfParams,
} from "../wf-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberUpdateWfTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	const docs = updateWfToolDocs("member");
	return defineTool<typeof memberUpdateWfParametersSchema, MemberRequestDetails>({
		name: "update_wf",
		label: "Update Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberUpdateWfParametersSchema,
		prepareArguments: (args) => prepareUpdateWfArguments<MemberUpdateWfParams>(args),
		async execute(_id, params) {
			let normalizedWfId: string | string[];
			if (Array.isArray(params.wfId)) {
				const trimmed = params.wfId.map((id) => (typeof id === "string" ? id.trim() : ""));
				if (trimmed.length === 0) return refused("update_wf wfId array must contain at least one non-empty wfId.");
				if (trimmed.some((id) => !id)) return refused("Every wfId entry in update_wf must be a non-empty string.");
				normalizedWfId = trimmed;
			} else {
				const single = typeof params.wfId === "string" ? params.wfId.trim() : "";
				if (!single) return refused("update_wf requires a non-empty wfId.");
				normalizedWfId = single;
			}
			const hasGraphEdit =
				params.nodes !== undefined ||
				params.edges !== undefined ||
				params.addEdges !== undefined ||
				params.removeEdges !== undefined ||
				params.output !== undefined ||
				params.preview === true;
			if (hasGraphEdit && Array.isArray(normalizedWfId) && normalizedWfId.length > 1) {
				return refused("In-flight graph edits (nodes/edges/output/preview) require a single wfId (not an array).");
			}
			if (params.writeScope !== undefined) {
				try {
					parseWriteScopeShorthand(params.writeScope);
				} catch (error) {
					return refused((error as Error).message);
				}
			}
			if (params.nodes !== undefined) {
				for (const [nodeId, def] of Object.entries(params.nodes)) {
					if (def && def.writeScope !== undefined) {
						try {
							parseWriteScopeShorthand(def.writeScope);
						} catch (error) {
							return refused(`Node "${nodeId}": ${(error as Error).message}`);
						}
					}
				}
			}
			const targetLabel = Array.isArray(normalizedWfId) ? normalizedWfId.join(", ") : normalizedWfId;
			const requestId = nextRequestId("update_wf");
			return dispatchMemberRequest(
				{
					kind: "update_wf",
					requestId,
					generation,
					...params,
					wfId: normalizedWfId,
				},
				emit,
				callHost,
				{
					disconnectedText:
						"The front-end did not pick up this update_wf request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): update_wf ${targetLabel}. The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
