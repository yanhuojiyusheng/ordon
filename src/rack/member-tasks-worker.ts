/**
 * Worker-thread runner for Git-probing member `get_wf` disk reads (`git merge-tree`, worktree
 * fingerprinting, integration drift, settlement diff).
 *
 * Strip-types safe: depends only on `node:worker_threads`, `./member-tasks.ts`, and type imports,
 * so `rack.ts` can offload blocking Git probes off the Rack main event loop without duplicating
 * any query or inspection logic.
 */

import { isMainThread, parentPort } from "node:worker_threads";
import type { GetWfDetailLevel, GetWfIncludeItem } from "../tools/wf-schema.ts";
import type { WfChangeSnapshot } from "../workflow/wf-changes.ts";
import type { LiveToolRegistrySnapshot } from "../workflow/wf-snapshot.ts";
import {
	getDiskMemberWfChangesBaseline,
	getDiskMemberWfChangesEpoch,
	readMemberTasksFromDisk,
	setDiskMemberWfChangesBaseline,
} from "./member-tasks.ts";

export interface MemberTasksWorkerRequest {
	stewardRoot: string;
	memberName: string;
	role: string;
	taskId?: string;
	generation?: number;
	section?: "all" | "changes" | "ready" | "decisions" | "profiles" | "capabilities" | "templates";
	filter?: { member?: string; module?: string };
	modelContextWindows?: Record<string, number>;
	format?: "text" | "json" | "definition";
	include?: readonly GetWfIncludeItem[];
	wfIds?: readonly string[];
	liveRegistry?: LiveToolRegistrySnapshot;
	codemodeEnabled?: boolean;
	detail?: GetWfDetailLevel;
	maxChars?: number;
	prevChangesBaseline?: WfChangeSnapshot;
}

export interface MemberTasksWorkerResult {
	text: string;
	/** True only when this request actually refreshed `diskWfChangesTracker` (e.g. `section: "all" | undefined | "changes"`). */
	baselineUpdated?: boolean;
	nextChangesBaseline?: WfChangeSnapshot;
}

interface WorkerMessageIn {
	id: number;
	request: MemberTasksWorkerRequest;
}

type WorkerMessageOut =
	| { id: number; ok: true; result: MemberTasksWorkerResult }
	| { id: number; ok: false; error: string };

/** Execute one `get_wf` disk read request and capture any updated `changes` baseline. */
export function runMemberTasksRequest(request: MemberTasksWorkerRequest): MemberTasksWorkerResult {
	const windows = request.modelContextWindows;
	const resolveContextWindow = windows
		? (provider: string, modelId: string): number | undefined =>
				windows[`${provider}/${modelId}`] ?? windows[modelId]
		: undefined;
	if ("prevChangesBaseline" in request) {
		setDiskMemberWfChangesBaseline(request.stewardRoot, request.memberName, request.prevChangesBaseline);
	}
	const epochBefore = getDiskMemberWfChangesEpoch(request.stewardRoot, request.memberName);
	const text = readMemberTasksFromDisk(
		request.stewardRoot,
		request.memberName,
		request.role,
		request.taskId,
		request.generation,
		request.section,
		request.filter,
		resolveContextWindow,
		request.format,
		request.include,
		request.wfIds,
		request.liveRegistry,
		request.codemodeEnabled,
		request.detail,
		request.maxChars,
	);
	const baselineUpdated = getDiskMemberWfChangesEpoch(request.stewardRoot, request.memberName) !== epochBefore;
	const nextChangesBaseline = baselineUpdated
		? getDiskMemberWfChangesBaseline(request.stewardRoot, request.memberName)
		: undefined;
	return {
		text,
		...(baselineUpdated ? { baselineUpdated: true } : {}),
		...(baselineUpdated && nextChangesBaseline ? { nextChangesBaseline } : {}),
	};
}

if (!isMainThread && parentPort) {
	const port = parentPort;
	port.on("message", (msg: WorkerMessageIn) => {
		try {
			const result = runMemberTasksRequest(msg.request);
			const reply: WorkerMessageOut = { id: msg.id, ok: true, result };
			port.postMessage(reply);
		} catch (error) {
			const reply: WorkerMessageOut = {
				id: msg.id,
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
			port.postMessage(reply);
		}
	});
}
