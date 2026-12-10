import type { StewardPaths } from "../project/paths.js";
import type { HireRequest } from "../team/approval.js";
import type { MemberStatus, Team } from "../team/types.js";
import { buildStewardState, type MemberTaskEntry, type StewardState, type StatePaths } from "./inject.js";

/**
 * 前台 Boss 的任务标题、自改统计、卡死提醒与 `[STEWARD ACTIVE]` 状态块组装器。
 *
 * 立项弹窗与 `propose_plan` 草案锁已移除：Boss 通过 `create_task({ target: "boss", ... })`
 * 自主建根任务、用 `plan` 维护个人步骤、用 `finish_task` 结单。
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

	/** 记录无团队委派时的前台直接改动。 */
	noteSelfEdit(tool: string, path?: string): void {
		this.selfEdit = { tool, path, at: Date.now() };
		this.selfEditCount += 1;
		this.onChange?.();
	}

	/** 最近一次 boss 亲自动手的痕迹（超过一分钟不再提醒）。 */
	recentSelfEdit(): { tool: string; path?: string } | undefined {
		if (!this.selfEdit) return undefined;
		if (Date.now() - this.selfEdit.at > 60_000) return undefined;
		return { tool: this.selfEdit.tool, path: this.selfEdit.path };
	}

	pushStall(text: string): void {
		this.stallNotes.push(text);
	}

	/** 拼装本轮的 boss 注入状态块，并在真正注入时消费一次卡死提醒。 */
	buildState(input: {
		team: Team;
		statuses: MemberStatus[];
		/** 当前团队状态目录布局：截断指路按它派生（命名团队在 `teams/<name>/` 下）。 */
		paths?: StatePaths;
		board: string;
		bossTasks: MemberTaskEntry[];
		/** 账本当前读不出来：任务区显式标注，不得当成空闲/零任务。 */
		tasksReadFault?: boolean;
		/** 此前成功读过账本：读坏时区分「曾读到空」与冷启动。 */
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
			team: input.team,
			statuses: input.statuses,
			...(input.paths ? { paths: input.paths } : {}),
			board: input.board,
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
