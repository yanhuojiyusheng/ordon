import { mkdirSync, writeFileSync } from "node:fs";
import type { StewardPaths } from "../project/paths.js";
import type { HireRequest } from "../team/approval.js";
import type { MemberStatus, Team } from "../team/types.js";
import { buildStewardState, type StewardState } from "./inject.js";
import {
	checkDraft,
	findPlanStep,
	planContext,
	renderPlanMarkdown,
	stashDraftMarkdown,
	validateDraft,
	type DraftPhase,
	type PlanDraft,
	type PlanStepStatus,
} from "./plan.js";

/** 没有可信确认时间时写进 plan.md 的标记：明确「不知道」，绝不用当前时刻冒充用户确认。 */
const UNKNOWN_CONFIRMED_AT = "未知（旧记录）";

/**
 * 编制草案、计划阶段与 boss 状态注入块的状态机。
 */
export class PlanState {
	task: string | undefined;
	planned = false;
	phase: DraftPhase = "idle";
	draft: PlanDraft | undefined;
	cancelledAt: string | undefined;
	confirmedAt: string | undefined;
	finished = false;
	private selfEdit: { tool: string; path?: string; at: number } | undefined;
	selfEditCount = 0;
	private stallNotes: string[] = [];
	private consumedRevision = -1;

	private readonly paths: StewardPaths;
	private readonly onChange?: () => void;

	constructor(paths: StewardPaths, onChange?: () => void) {
		this.paths = paths;
		this.onChange = onChange;
	}

	/** 只看计划阶段的拦截（草案期 / 已取消）。 */
	phaseBlock(): string | undefined {
		if (this.phase === "drafting") {
			return "现在是草案期：还没拿到用户的确认。先调 propose_plan 交编制计划（成员 + 分步计划 + 验收），用户点「确认开工」之后才能 hire / create_task。";
		}
		if (this.phase === "cancelled") {
			return "用户取消了这个任务的计划：现在不能 hire / create_task。要重新开工，先交一份新草案（propose_plan），等用户确认。";
		}
		return undefined;
	}

	/** 计划是否未列出成员。 */
	planIsSoloOnly(): boolean {
		return (this.draft?.members.length ?? 1) === 0;
	}

	/** 记录无计划约束的修改。 */
	noteSelfEdit(tool: string, path?: string): void {
		this.selfEdit = { tool, path, at: Date.now() };
		this.selfEditCount += 1;
		this.onChange?.();
	}

	/** 最近一次 boss 亲自动手的痕迹（给注入用；超过一分钟不再提醒）。 */
	recentSelfEdit(): { tool: string; path?: string } | undefined {
		if (!this.selfEdit) return undefined;
		if (Date.now() - this.selfEdit.at > 60_000) return undefined;
		return { tool: this.selfEdit.tool, path: this.selfEdit.path };
	}

	/** 暂存草案（先校验再暂存）。 */
	stageDraft(raw: unknown): { ok: true; draft: PlanDraft } | { ok: false; message: string } {
		const checked = checkDraft(raw, this.task ?? "");
		if (!checked.ok) return { ok: false, message: checked.message };
		this.restoreDraft(checked.draft, "drafting");
		return { ok: true, draft: checked.draft };
	}

	/** 把草案正文写到 plan.draft.md，方便长计划阅读。 */
	private stashDraft(draft: PlanDraft): void {
		try {
			mkdirSync(this.paths.root, { recursive: true });
			writeFileSync(this.paths.planDraft, stashDraftMarkdown(draft), "utf8");
		} catch {
			// 落不了盘也不该拦住草案本身：内存里那份仍然可用。
		}
	}

	/** 用户确认：落盘 plan.md 并进入 confirmed。 */
	confirmDraft(): { ok: true; path: string } | { ok: false; message: string } {
		const draft = this.draft;
		if (!draft) return { ok: false, message: "没有可确认的草案" };
		const verdict = validateDraft(draft);
		if (!verdict.ok) return { ok: false, message: verdict.message };
		this.confirmedAt = new Date().toISOString();
		const markdown = renderPlanMarkdown(draft, this.confirmedAt);
		try {
			mkdirSync(this.paths.root, { recursive: true });
			writeFileSync(this.paths.plan, markdown, "utf8");
		} catch (error) {
			return { ok: false, message: `写 ${this.paths.plan} 失败：${(error as Error).message}` };
		}
		this.phase = "confirmed";
		this.planned = true;
		this.onChange?.();
		return { ok: true, path: this.paths.plan };
	}

	/** 用户取消：记为 cancelled 终态，保留草案正文供修订参考。 */
	cancelDraft(): void {
		this.restoreDraft(this.draft, "cancelled", this.task);
	}

	/** 恢复草案 / 已确认状态（深拷贝草案，避免原地修改污染 SessionManager 旧分支快照）。 */
	restoreDraft(draft: PlanDraft | undefined, phase: DraftPhase, task = draft?.task, confirmedAt?: string): void {
		this.draft = draft ? structuredClone(draft) : undefined;
		this.phase = phase;
		this.task = task;
		this.planned = phase === "confirmed";
		this.finished = false;
		// 只认会话 entry 带回来的确认时间：旧条目没有这个字段时就是 undefined（未知），
		// 绝不从共享的 plan.md 猜——那是别人的时间。
		this.confirmedAt = phase === "confirmed" && this.draft ? confirmedAt : undefined;
		this.cancelledAt = phase === "cancelled" ? new Date().toISOString() : undefined;
		if (this.draft && phase === "drafting") this.stashDraft(this.draft);
		this.onChange?.();
	}

	pushStall(text: string): void {
		this.stallNotes.push(text);
	}

	/** 标记一条计划步骤为完成或跳过（不可变替换 draft，绝不原地修改旧分支快照）。 */
	completeStep(
		taskId: string,
		outcome: "done" | "cancelled",
	): { id: string; title: string; status: PlanStepStatus; remaining: number } | undefined {
		if (!this.draft || this.phase === "cancelled") return undefined;
		const found = findPlanStep(this.draft, taskId);
		if (!found) return undefined;
		const nextStatus: PlanStepStatus = outcome === "cancelled" ? "skipped" : "done";
		const nextDraft = structuredClone(this.draft);
		nextDraft.steps[found.index]!.status = nextStatus;
		this.draft = nextDraft;
		if (this.phase === "confirmed") {
			try {
				mkdirSync(this.paths.root, { recursive: true });
				// 唯一可信来源是会话 entry 带回的确认时间（用户当场确认的那一刻）。
				// 旧条目没有这个字段时写明确的未知标记：plan.md 是共享单文件，同名/异名都无法证明归属，
				// 任何从文件里取值的做法都等于借用别人的确认时间，也不许用当前时刻冒充。
				const at = this.confirmedAt ?? UNKNOWN_CONFIRMED_AT;
				this.confirmedAt = at;
				writeFileSync(this.paths.plan, renderPlanMarkdown(this.draft, at), "utf8");
			} catch {
				// 落盘失败不阻断内存态推进。
			}
		}
		const remaining = this.draft.steps.filter((s) => s.status !== "done" && s.status !== "skipped").length;
		this.onChange?.();
		return { id: found.id, title: found.step.title, status: nextStatus, remaining };
	}

	/** 拼装本轮的 boss 注入状态块，并在真正注入时消费一次卡死提醒。 */
	buildState(input: {
		team: Team;
		statuses: MemberStatus[];
		board: string;
		tasks: Map<string, string>;
		pendingReview?: ReadonlyMap<string, readonly string[]>;
		lastRequest: HireRequest | undefined;
		revisionCount: number;
		paused?: boolean;
		pausedTasks?: number;
		pausedMembers?: number;
		pausedReason?: string;
	}): StewardState | undefined {
		const resolveOwner = (owner: string): string => {
			const byName = input.team.members[owner];
			if (byName?.codename) return byName.codename;
			const draftMember = this.draft?.members.find((m) => m.name === owner);
			return draftMember?.codename || owner;
		};
		const state = buildStewardState({
			task: this.task,
			team: input.team,
			statuses: input.statuses,
			board: input.board,
			planned: this.planned,
			phase: this.phase,
			cancelled: this.phase === "cancelled",
			plan: this.phase === "cancelled" ? undefined : planContext(this.draft, resolveOwner),
			selfEdit: this.recentSelfEdit(),
			finished: this.finished,
			stalls: this.stallNotes,
			tasks: input.tasks,
			pendingReview: input.pendingReview,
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
						approvalWho: request.members.map((m) => (m.codename ? `${m.name}（${m.codename}）` : m.name)).join("、"),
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
