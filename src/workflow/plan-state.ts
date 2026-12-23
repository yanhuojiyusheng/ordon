import type { StewardPaths } from "../project/paths.js";
import type { HireRequest } from "../team/approval.js";
import type { MemberStatus, Team } from "../team/types.js";
import { buildStewardState, type InjectInput, type MemberTaskEntry, type StewardState, type StatePaths, type WorkflowBoardEntry } from "./inject.js";

/**
 * Assembles the front-desk Boss's task title, self-edit counters, stall reminders and the `[STEWARD ACTIVE]` state block.
 *
 * The kickoff dialog and the `propose_plan` draft lock have been removed: the Boss builds root tasks itself via
 * `create_task({ target: "boss", ... })`, maintains personal steps with `plan`, and closes tasks with `finish_task`.
 */
export class PlanState {
	task: string | undefined;
	finished = false;
	private selfEdit: { tool: string; path?: string; at: number } | undefined;
	selfEditCount = 0;
	private stallNotes: string[] = [];
	private consumedRevision = -1;

	private readonly onChange?: () => void;

	constructor(_paths: StewardPaths, onChange?: () => void) {
		this.onChange = onChange;
	}

	/** Record a front-desk direct edit made without a team delegation. */
	noteSelfEdit(tool: string, path?: string): void {
		this.selfEdit = { tool, path, at: Date.now() };
		this.selfEditCount += 1;
		this.onChange?.();
	}

	/** Trace of the most recent hands-on boss edit (no reminder more than a minute later). */
	recentSelfEdit(): { tool: string; path?: string } | undefined {
		if (!this.selfEdit) return undefined;
		if (Date.now() - this.selfEdit.at > 60_000) return undefined;
		return { tool: this.selfEdit.tool, path: this.selfEdit.path };
	}

	pushStall(text: string): void {
		this.stallNotes.push(text);
	}

	/** Assemble this round's boss-injected state block, consuming a stall reminder once it is actually injected. */
	buildState(input: {
		spanConfig?: InjectInput["spanConfig"];
		team: Team;
		statuses: MemberStatus[];
		/** Layout of the current team's state directory: truncation pointers derive from it (named teams live under `teams/<name>/`). */
		paths?: StatePaths;
		board: string;
		workflowBoards?: readonly WorkflowBoardEntry[];
		bossTasks: MemberTaskEntry[];
		/** The ledger cannot be read right now: mark the task section explicitly; never treat it as idle/zero tasks. */
		tasksReadFault?: boolean;
		/** The ledger was read successfully before: on a bad read, distinguish "once read empty" from a cold start. */
		ledgerLoadedOnce?: boolean;
		tasks: Map<string, string>;
		pendingReview?: ReadonlyMap<string, readonly string[]>;
		lastRequest: HireRequest | undefined;
		revisionCount: number;
		paused?: boolean;
		pausedTasks?: number;
		pausedMembers?: number;
		pausedReason?: string;
		externalRevision?: number;
	}): StewardState | undefined {
		const state = buildStewardState({
			task: this.task,
			spanConfig: input.spanConfig,
			team: input.team,
			statuses: input.statuses,
			...(input.paths ? { paths: input.paths } : {}),
			board: input.board,
			...(input.workflowBoards?.length ? { workflowBoards: input.workflowBoards } : {}),
			bossTasks: input.bossTasks,
			...(input.tasksReadFault ? { tasksReadFault: true } : {}),
			...(input.ledgerLoadedOnce ? { ledgerLoadedOnce: true } : {}),
			selfEdit: this.recentSelfEdit(),
			finished: this.finished,
			stalls: this.stallNotes,
			tasks: input.tasks,
			pendingReview: input.pendingReview,
			...(input.externalRevision !== undefined ? { externalRevision: input.externalRevision } : {}),
			...(input.paused
				? {
						paused: true,
						pausedTasks: input.pausedTasks,
						pausedMembers: input.pausedMembers,
						...(input.pausedReason ? { pausedReason: input.pausedReason } : {}),
					}
				: {}),
			...(() => {
				const request = input.lastRequest;
				if (!request || Object.keys(input.team.members).length > 0) return {};
				if (request.status === "pending") {
					return {
						approval: "pending" as const,
						approvalWho: request.members.map((m) => (m.codename ? `${m.name} (${m.codename})` : m.name)).join(", "),
					};
				}
				if (request.status === "rejected") return { approval: "rejected" as const };
				return {};
			})(),
		});
		if (state) {
			this.stallNotes = [];
			this.consumedRevision = input.revisionCount;
		}
		return state;
	}

	isDirty(revisionCount: number): boolean {
		return revisionCount !== this.consumedRevision;
	}

	finish(): void {
		this.finished = true;
		this.onChange?.();
	}
}
