/**
 * Token, cost, active-time, and session-watermark usage accounting extracted from `runtime.ts`.
 *
 * All `team.json` watermark updates run inside a synchronous `withStateLock` (never across `await`) and keep
 * monotonic watermarks per member / Boss session so reloads, rollbacks, and restarts never double-count usage.
 */

import { ProjectBusyError, withStateLock } from "../project/lock.js";
import { listTeamNames, ordonPaths, type OrdonPaths } from "../project/paths.js";
import { isThinkingLevel, resolveMemberModelConfig } from "../rack/model-spec.js";
import type { RackEvent } from "../rack/rack-protocol.js";
import { bareRecord, loadRosterForRead, loadTeam, saveTeamNow } from "../team/team.js";
import {
	maxUsage,
	ZERO_COST,
	ZERO_USAGE,
	type Member,
	type MemberCost,
	type MemberUsage,
	type OrdonConfig,
	type Team,
	type ThinkingLevel,
} from "../team/types.js";
import { sanitizeCellText } from "../tui/view/canvas.js";
import type { ActivityRosterEntry } from "./activity.js";
import { appendTaskMetric, normalizeUsage, readTaskMetrics, usageDelta, type CostReportRow, type TaskMetricRecord } from "./metrics.js";
import type { AssignedTaskRecord, UsageEvent } from "./runtime-types.js";
import type { StatusTracker } from "./status.js";
import { aggregatePreCrashTraceUsage, TaskUsageTracker } from "./task-usage.js";
import { appendTokenTrace, readTokenTrace, readTokenTraceReadonly, type TokenTraceRecord } from "./token-trace.js";
import type { WorktreeRecord } from "./worktree.js";

type TurnTracePayload = Extract<RackEvent, { kind: "turn_trace" }>["trace"];

export interface UsageAccountantHost {
	readonly paths: OrdonPaths;
	readonly config: OrdonConfig;
	readonly team: Team;
	readonly tracker: StatusTracker;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	readonly defaultModel: { model?: string; thinkingLevel?: ThinkingLevel } | undefined;
	readonly closing: boolean;
	readonly usageFlushMs?: number;

	reload(): Team;
	markRosterSaved(): void;
	worktreeOf(taskId: string): WorktreeRecord | undefined;
	ensureActiveUsageBuckets(
		member: string,
		generation: number,
		snapshot: { usage: MemberUsage; cost: number },
		options?: { onlyIfEmpty?: boolean },
	): void;
	resetFooterDelta(member: string): void;
	onChange(): void;
}

/** Accumulate two token usage records. */
export function sumUsage(a: MemberUsage, b: MemberUsage): MemberUsage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		total: a.total + b.total,
	};
}

/**
 * Seed a zero-delta session watermark for a foreground session entering a team after a team switch.
 *
 * The foreground session's usage snapshot is cumulative across teams, so the first sync in the new team would book the whole
 * session again. Seeding the watermark records the already-billed snapshot as the starting point: the incoming team only
 * counts growth from here on, and a returning team keeps its monotonic max watermark so switch-back never re-books what the
 * other team produced. Called from the extension switch seam before the new runtime exists, so no render can sync first.
 */
export function seedBossSessionBaseline(
	paths: OrdonPaths,
	sessionId: string | undefined,
	sessionStats: { usage: MemberUsage; cost: number } | undefined,
): void {
	if (!sessionId || !sessionStats) return;
	const incoming = normalizeUsage(sessionStats.usage);
	const incomingCost = Number.isFinite(sessionStats.cost) && sessionStats.cost >= 0 ? sessionStats.cost : 0;
	if (incoming.total <= 0 && incomingCost <= 0) return;
	withStateLock(paths, () => {
		const team = loadTeam(paths);
		const sessions: NonNullable<Team["bossSessions"]> = bareRecord(team.bossSessions);
		// Compatible with older team.json: merge the single latest-session watermark into the table first.
		const legacy = team.bossSession;
		if (legacy && !sessions[legacy.id]) sessions[legacy.id] = legacy;
		const wm = sessions[sessionId];
		const watermark = {
			id: sessionId,
			usage: maxUsage(wm?.usage, incoming),
			cost: Math.max(wm?.cost ?? 0, incomingCost),
		};
		sessions[sessionId] = watermark;
		team.bossSession = watermark;
		team.bossSessions = sessions;
		saveTeamNow(paths, team);
	});
}

/**
 * Seed the incoming team's watermark when a foreground session binds to a team that has not billed this session yet,
 * while another team already holds its watermark (for example another session switched the active team while this
 * session was closed). Reopening on the same team keeps normal delta accounting so unreported growth is still billed.
 */
export function seedBossSessionBaselineOnSessionBind(
	root: string,
	teamName: string,
	sessionId: string | undefined,
	sessionStats: { usage: MemberUsage; cost: number } | undefined,
): void {
	if (!sessionId || !sessionStats) return;
	const incoming = normalizeUsage(sessionStats.usage);
	const incomingCost = Number.isFinite(sessionStats.cost) && sessionStats.cost >= 0 ? sessionStats.cost : 0;
	if (incoming.total <= 0 && incomingCost <= 0) return;
	const hasWatermark = (paths: OrdonPaths): boolean => {
		try {
			const team = loadRosterForRead(paths);
			const sessions: NonNullable<Team["bossSessions"]> = bareRecord(team.bossSessions);
			const legacy = team.bossSession;
			if (legacy && !Object.hasOwn(sessions, legacy.id)) sessions[legacy.id] = legacy;
			return Object.hasOwn(sessions, sessionId) && Boolean(sessions[sessionId]);
		} catch {
			return false;
		}
	};
	const targetPaths = ordonPaths(root, teamName);
	if (hasWatermark(targetPaths)) return;
	const siblingBilled = listTeamNames(root).some((name) => name !== teamName && hasWatermark(ordonPaths(root, name)));
	if (!siblingBilled) return;
	try {
		seedBossSessionBaseline(targetPaths, sessionId, sessionStats);
	} catch {
		// Best-effort on bind: a busy/corrupt lock leaves the existing accounting path to report or refuse later.
	}
}

export class UsageAccountant {
	private readonly host: UsageAccountantHost;
	readonly usageTracker = new TaskUsageTracker();
	/** Usage deltas absorbed while a member has no active task bucket (e.g. idle `talk`-only wakeups), flushed to `metrics.jsonl` as `kind: "talk"`. */
	private readonly unboundTalkUsage = new Map<
		string,
		{
			member: string;
			generation: number;
			usage: MemberUsage;
			cost: number;
			startedAt: number;
			lastAt: number;
			model?: string;
		}
	>();

	/**
	 * Per-`(member, generation)` credit already seeded into rehydrated task buckets from `token-trace.jsonl` that
	 * `team.json`'s `usageWatermark` had not yet absorbed before shutdown/crash. Consumed when post-restart
	 * `absorbUsage` catches `team.json` up to `session.jsonl`, preventing double-billing that boundary turn.
	 */
	private readonly rehydratedUnabsorbedCredit = new Map<string, { usage: MemberUsage; cost: number }>();

	constructor(host: UsageAccountantHost) {
		this.host = host;
	}

	/**
	 * After an ungraceful crash and restart (SIGKILL / OOM / WSL restart, no `pause.json` snapshot), backfill from the persisted `token-trace.jsonl`
	 * the pre-crash Token/Cost usage and real active time of tickets that are still open, so a resumed run does not record only the post-restart increment,
	 * while the downtime gap is excluded at the same time.
	 *
	 * - Existing buckets (e.g. just restored from `pause.json`) are skipped and never double-counted;
	 * - truncated by the last `finishedAt` persisted in `metrics.jsonl` for the same `(member, taskId)`, so a rework round never backfills an old round twice;
	 * - tickets not yet submitted fall into the `suspended` bucket (settled when they resume into `active` or are closed directly), submitted tickets into the `reported` bucket.
	 */
	rehydrateUsageFromTokenTrace(): void {
		if (this.host.assignedTasks.size === 0) return;
		const candidates: Array<{
			rec: AssignedTaskRecord;
			member: Member;
			generation: number;
		}> = [];
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.target === "boss") continue;
			const member = this.host.team.members[rec.target];
			if (!member) continue;
			const generation = member.generation ?? 1;
			if (rec.generation !== undefined && rec.generation !== generation) continue;
			if (this.usageTracker.hasUnsettledBucket(rec.target, generation, rec.taskId)) continue;
			candidates.push({ rec, member, generation });
		}
		if (candidates.length === 0) return;

		let traces: TokenTraceRecord[];
		try {
			traces = readTokenTrace(this.host.paths);
		} catch {
			return;
		}
		if (traces.length === 0) return;

		const lastSettledByTask = new Map<string, number>();
		try {
			for (const m of readTaskMetrics(this.host.paths)) {
				const key = `${m.member}\0${m.taskId}`;
				const prev = lastSettledByTask.get(key);
				if (prev === undefined || m.finishedAt > prev) {
					lastSettledByTask.set(key, m.finishedAt);
				}
			}
		} catch {
			// Conserve when old metrics cannot be read: only the createdAt lower bound is used for filtering.
		}

		const rehydratedByMemberGen = new Map<string, { member: Member; generation: number; total: MemberUsage; cost: number }>();
		for (const { rec, member, generation } of candidates) {
			const lastSettled = lastSettledByTask.get(`${rec.target}\0${rec.taskId}`);
			// If metrics.jsonl already holds an earlier round of the same task (before rework, or with done already written), only backfill increments strictly later than lastSettled.
			const rehydrated = aggregatePreCrashTraceUsage(traces, {
				member: rec.target,
				generation,
				taskId: rec.taskId,
				...(lastSettled !== undefined ? { afterTs: lastSettled } : {}),
				...(rec.createdAt !== undefined ? { createdAt: rec.createdAt } : {}),
			});
			if (!rehydrated) continue;
			const startedAt = rec.run?.started?.at ?? rec.createdAt ?? rehydrated.startedAt;
			const model = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model;
			this.usageTracker.seedRehydratedTask(
				rec.taskId,
				{
					member: rec.target,
					generation,
					role: member.role,
					department: member.department ?? "",
					...(model ? { model } : {}),
					worktree: Boolean(rec.worktreeBranch || this.host.worktreeOf(rec.taskId)),
					startedAt,
				},
				{ usage: rehydrated.usage, cost: rehydrated.cost },
				this.usageOf(rec.target),
				{
					priorDurationMs: rehydrated.activeDurationMs,
					reportedDone: rec.reportedDone === true,
				},
			);
			const key = `${rec.target}\0${generation}`;
			const prev = rehydratedByMemberGen.get(key);
			rehydratedByMemberGen.set(key, {
				member,
				generation,
				total: prev ? sumUsage(prev.total, rehydrated.usage) : rehydrated.usage,
				cost: (prev?.cost ?? 0) + rehydrated.cost,
			});
		}
		// If `token-trace.jsonl` recorded turn(s) that had not yet persisted to `team.json`'s `usageWatermark` before
		// reload/crash, record the unabsorbed excess so the next post-restart `absorbUsage` catch-up does not double-count it.
		for (const [key, entry] of rehydratedByMemberGen) {
			const memberTotal = this.usageOf(entry.member.name);
			let traceTotal: MemberUsage = { ...ZERO_USAGE };
			let traceCost = 0;
			for (const tr of traces) {
				if (tr.agent.name !== entry.member.name) continue;
				const trGen = tr.agent.generation ?? 1;
				if (trGen !== entry.generation) continue;
				traceTotal = sumUsage(traceTotal, normalizeUsage(tr.usage));
				traceCost += typeof tr.usage.cost === "number" && Number.isFinite(tr.usage.cost) && tr.usage.cost > 0 ? tr.usage.cost : 0;
			}
			const excessUsage = usageDelta(memberTotal.usage, traceTotal);
			const excessCost = Math.max(0, traceCost - memberTotal.cost);
			const cappedUsage: MemberUsage = {
				input: Math.min(excessUsage.input, entry.total.input),
				output: Math.min(excessUsage.output, entry.total.output),
				cacheRead: Math.min(excessUsage.cacheRead, entry.total.cacheRead),
				cacheWrite: Math.min(excessUsage.cacheWrite, entry.total.cacheWrite),
				total: Math.min(excessUsage.total, entry.total.total),
			};
			const cappedCost = Math.min(excessCost, entry.cost);
			if (cappedUsage.total > 0 || cappedCost > 0) {
				this.rehydratedUnabsorbedCredit.set(key, { usage: cappedUsage, cost: cappedCost });
			}
		}
	}

	/** Persist a member turn-level token trace, syncing observed model metadata and resetting footer delta on compression. */
	recordTurnTrace(member: string, active: Member, trace: TurnTracePayload): void {
		const st = this.host.tracker.get(member);
		const taskId = st?.taskId;
		const traceModel = trace.model;
		if (!st?.actualModel && traceModel?.provider && (traceModel.requestedId || traceModel.id)) {
			const actual = `${traceModel.provider}/${traceModel.requestedId ?? traceModel.id}`;
			const thinking = isThinkingLevel(traceModel.thinkingLevel) ? traceModel.thinkingLevel : undefined;
			this.host.tracker.setActualModel(member, {
				model: actual,
				...(thinking ? { thinkingLevel: thinking } : {}),
			});
		}
		if (trace.compression?.kind && trace.compression.kind !== "none") {
			this.host.resetFooterDelta(member);
		}
		appendTokenTrace(this.host.paths, {
			version: 1,
			agent: {
				name: member,
				codename: active.codename || member,
				role: active.role,
				department: active.department ?? "",
				generation: active.generation ?? 1,
			},
			...(taskId ? { taskId } : {}),
			...trace,
		});
		this.host.onChange();
	}

	private readonly pendingUsageFlushes = new Map<
		string,
		{ member: string; generation?: number; incoming: MemberUsage; incomingCost: number }
	>();
	private readonly pendingActiveMsFlushes = new Map<
		string,
		{ member: string; generation: number; totalActiveMs: number }
	>();
	private usageFlushTimer: ReturnType<typeof setTimeout> | undefined;

	/** Apply pending debounced member usage & activeMs snapshots into `team` (used both in-lock before `saveTeamNow` and in-memory after `loadRoster`). */
	private applyPendingSnapshotsToTeam(
		team: Team,
		usageItems: ReadonlyArray<{ member: string; generation?: number; incoming: MemberUsage; incomingCost: number }>,
		activeMsItems: ReadonlyArray<{ member: string; generation: number; totalActiveMs: number }>,
	): boolean {
		let updated = false;
		for (const item of usageItems) {
			const entry = team.members[item.member];
			if (!entry || (item.generation !== undefined && (entry.generation ?? 1) !== item.generation)) continue;
			const prevTotal = normalizeUsage(entry.usage);
			const prevCost = entry.cost ?? 0;
			const watermark = entry.usageWatermark ?? { usage: prevTotal, cost: prevCost };
			const delta = usageDelta(watermark.usage, item.incoming);
			const costDelta = Math.max(0, item.incomingCost - watermark.cost);
			if (delta.total <= 0 && costDelta <= 0 && entry.usageWatermark) continue;
			entry.usage = sumUsage(prevTotal, delta);
			entry.cost = prevCost + costDelta;
			entry.usageWatermark = {
				usage: maxUsage(watermark.usage, item.incoming),
				cost: Math.max(watermark.cost, item.incomingCost),
			};
			updated = true;
		}
		for (const item of activeMsItems) {
			const entry = team.members[item.member];
			if (!entry || (entry.generation ?? 1) !== item.generation) continue;
			const merged = Math.max(entry.totalActiveMs ?? 0, item.totalActiveMs);
			if (merged === (entry.totalActiveMs ?? 0)) continue;
			entry.totalActiveMs = merged;
			updated = true;
		}
		return updated;
	}

	/** Re-apply still-unflushed in-memory usage & activeMs onto a freshly loaded roster so `syncRosterFromDisk()` never rolls them back. */
	reapplyPendingMemberUsageInMemory(team: Team): void {
		if (this.pendingUsageFlushes.size === 0 && this.pendingActiveMsFlushes.size === 0) return;
		this.applyPendingSnapshotsToTeam(
			team,
			[...this.pendingUsageFlushes.values()],
			[...this.pendingActiveMsFlushes.values()],
		);
	}

	private clearPersistedPendingEntries(
		appliedUsage: ReadonlyArray<[string, { member: string; generation?: number; incoming: MemberUsage; incomingCost: number }]>,
		appliedActiveMs: ReadonlyArray<[string, { member: string; generation: number; totalActiveMs: number }]>,
	): void {
		for (const [key, snapshot] of appliedUsage) {
			const cur = this.pendingUsageFlushes.get(key);
			if (cur === snapshot) this.pendingUsageFlushes.delete(key);
		}
		for (const [key, snapshot] of appliedActiveMs) {
			const cur = this.pendingActiveMsFlushes.get(key);
			if (cur === snapshot) this.pendingActiveMsFlushes.delete(key);
		}
	}

	/** Flush any debounced member usage and active-time deltas to `team.json` in a single atomic locked batch. */
	flushPendingMemberUsage(): void {
		if (this.usageFlushTimer) {
			clearTimeout(this.usageFlushTimer);
			this.usageFlushTimer = undefined;
		}
		if (this.pendingUsageFlushes.size === 0 && this.pendingActiveMsFlushes.size === 0) return;
		const usageEntries = [...this.pendingUsageFlushes.entries()];
		const activeMsEntries = [...this.pendingActiveMsFlushes.entries()];
		try {
			let updated = false;
			const next = withStateLock(this.host.paths, () => {
				const team = loadTeam(this.host.paths);
				updated = this.applyPendingSnapshotsToTeam(
					team,
					usageEntries.map(([, v]) => v),
					activeMsEntries.map(([, v]) => v),
				);
				if (!updated) return undefined;
				saveTeamNow(this.host.paths, team);
				return team;
			});
			this.clearPersistedPendingEntries(usageEntries, activeMsEntries);
			if (updated && next) {
				Object.assign(this.host.team, next);
				this.reapplyPendingMemberUsageInMemory(this.host.team);
				this.host.markRosterSaved();
			}
		} catch {
			// Best-effort batched persistence: keep entries queued so the next flush or shutdown retries.
		}
	}

	private scheduleMemberUsageFlush(delayMs: number): void {
		if (this.usageFlushTimer) return;
		this.usageFlushTimer = setTimeout(() => {
			this.usageFlushTimer = undefined;
			this.flushPendingMemberUsage();
		}, delayMs);
		this.usageFlushTimer.unref?.();
	}

	/** Absorb an incremental member usage event from the rack, persisting monotonic deltas under the state lock (batched when `usageFlushMs > 0`). */
	absorbUsage(member: string, event: UsageEvent, generation?: number): void {
		const incoming = normalizeUsage(event.usage);
		const incomingCost = typeof event.cost === "number" && Number.isFinite(event.cost) && event.cost >= 0 ? event.cost : 0;
		if (incoming.total <= 0 && incomingCost <= 0) return;
		const isDistill = event.distill === true;
		const flushMs = this.host.usageFlushMs ?? 0;

		let updated = false;
		let prevSnapshot: { usage: MemberUsage; cost: number } | undefined;
		let absorbedDelta: { usage: MemberUsage; cost: number } | undefined;
		let activeEntry: Member | undefined;

		if (flushMs > 0 && !isDistill) {
			const entry = this.host.team.members[member];
			if (!entry || (generation !== undefined && (entry.generation ?? 1) !== generation)) return;
			const prevTotal = normalizeUsage(entry.usage);
			const prevCost = entry.cost ?? 0;
			const watermark = entry.usageWatermark ?? { usage: prevTotal, cost: prevCost };
			const delta = usageDelta(watermark.usage, incoming);
			const costDelta = Math.max(0, incomingCost - watermark.cost);
			if (delta.total <= 0 && costDelta <= 0 && entry.usageWatermark) return;

			prevSnapshot = { usage: prevTotal, cost: prevCost };
			absorbedDelta = { usage: delta, cost: costDelta };
			entry.usage = sumUsage(prevTotal, delta);
			entry.cost = prevCost + costDelta;
			entry.usageWatermark = {
				usage: maxUsage(watermark.usage, incoming),
				cost: Math.max(watermark.cost, incomingCost),
			};
			const flushKey = `${member}\0${generation ?? entry.generation ?? 1}`;
			const existing = this.pendingUsageFlushes.get(flushKey);
			this.pendingUsageFlushes.set(flushKey, {
				member,
				...(generation !== undefined ? { generation } : {}),
				incoming: existing ? maxUsage(existing.incoming, incoming) : incoming,
				incomingCost: existing ? Math.max(existing.incomingCost, incomingCost) : incomingCost,
			});
			this.scheduleMemberUsageFlush(flushMs);
			updated = true;
			activeEntry = entry;
		} else {
			const usageEntries = [...this.pendingUsageFlushes.entries()];
			const activeMsEntries = [...this.pendingActiveMsFlushes.entries()];
			let mergedPending = false;
			const next = withStateLock(this.host.paths, () => {
				const team = loadTeam(this.host.paths);
				mergedPending = this.applyPendingSnapshotsToTeam(
					team,
					usageEntries.map(([, v]) => v),
					activeMsEntries.map(([, v]) => v),
				);
				const entry = team.members[member];
				if (!entry || (generation !== undefined && (entry.generation ?? 1) !== generation)) {
					if (!mergedPending) return undefined;
					saveTeamNow(this.host.paths, team);
					return team;
				}

				const prevTotal = normalizeUsage(entry.usage);
				const prevCost = entry.cost ?? 0;
				const watermark = entry.usageWatermark ?? { usage: prevTotal, cost: prevCost };
				const delta = usageDelta(watermark.usage, incoming);
				const costDelta = Math.max(0, incomingCost - watermark.cost);
				if (delta.total <= 0 && costDelta <= 0 && entry.usageWatermark) {
					if (!mergedPending) return undefined;
					saveTeamNow(this.host.paths, team);
					return team;
				}

				prevSnapshot = { usage: prevTotal, cost: prevCost };
				absorbedDelta = { usage: delta, cost: costDelta };
				// Distillation turns advance the session watermark so the next normal turn starts cleanly,
				// but are billed strictly to standalone `kind: "distill"` metrics — never to any member or task.
				if (!isDistill) {
					entry.usage = sumUsage(prevTotal, delta);
					entry.cost = prevCost + costDelta;
				}
				entry.usageWatermark = {
					usage: maxUsage(watermark.usage, incoming),
					cost: Math.max(watermark.cost, incomingCost),
				};
				saveTeamNow(this.host.paths, team);
				updated = true;
				return team;
			});
			this.clearPersistedPendingEntries(usageEntries, activeMsEntries);

			if ((updated || mergedPending) && next) {
				Object.assign(this.host.team, next);
				this.host.markRosterSaved();
				activeEntry = next.members[member];
			}
		}

		if (updated && activeEntry) {
			if (isDistill) {
				if (absorbedDelta && (absorbedDelta.usage.total > 0 || absorbedDelta.cost > 0)) {
					const now = Date.now();
					const actualModel = this.host.tracker.get(member)?.actualModel;
					const resolvedModel =
						actualModel ??
						resolveMemberModelConfig(activeEntry, this.host.config, this.host.defaultModel, this.host.team).model;
					try {
						appendTaskMetric(this.host.paths, {
							version: 1,
							taskId: `distill-${now}-${member}`,
							member,
							codename: activeEntry.codename || member,
							role: activeEntry.role,
							department: activeEntry.department ?? "",
							status: "done",
							startedAt: now,
							finishedAt: now,
							durationMs: 0,
							usage: absorbedDelta.usage,
							cost: absorbedDelta.cost,
							worktree: false,
							retries: 0,
							kind: "distill",
							title: "Context distillation",
							...(resolvedModel ? { model: resolvedModel } : {}),
						});
					} catch {
						// Best-effort standalone distillation metric write.
					}
				}
				this.host.onChange();
				return;
			}
			if (activeEntry) {
				const activeGen = activeEntry.generation ?? 1;
				const currentSnapshot = {
					usage: normalizeUsage(activeEntry.usage),
					cost: activeEntry.cost ?? ZERO_COST,
				};
				// Fallback: when the first usage arrives via crash recovery / direct chat / a non-standard wake-up, and the accountant has no active bucket but the ledger has an active ticket, first rebuild the apportionment bucket from this round's prior watermark.
				if (prevSnapshot) {
					this.host.ensureActiveUsageBuckets(member, activeGen, prevSnapshot, { onlyIfEmpty: true });
				}
				const creditKey = `${member}\0${activeGen}`;
				const pendingCredit = this.rehydratedUnabsorbedCredit.get(creditKey);
				let netAbsorbedDelta = absorbedDelta;
				if (pendingCredit && absorbedDelta) {
					const consumedUsage: MemberUsage = {
						input: Math.min(absorbedDelta.usage.input, pendingCredit.usage.input),
						output: Math.min(absorbedDelta.usage.output, pendingCredit.usage.output),
						cacheRead: Math.min(absorbedDelta.usage.cacheRead, pendingCredit.usage.cacheRead),
						cacheWrite: Math.min(absorbedDelta.usage.cacheWrite, pendingCredit.usage.cacheWrite),
						total: Math.min(absorbedDelta.usage.total, pendingCredit.usage.total),
					};
					const consumedCost = Math.min(absorbedDelta.cost, pendingCredit.cost);
					if (consumedUsage.total > 0 || consumedCost > 0) {
						this.usageTracker.advanceWatermark(member, activeGen, { usage: consumedUsage, cost: consumedCost });
						const remUsage: MemberUsage = {
							input: Math.max(0, pendingCredit.usage.input - consumedUsage.input),
							output: Math.max(0, pendingCredit.usage.output - consumedUsage.output),
							cacheRead: Math.max(0, pendingCredit.usage.cacheRead - consumedUsage.cacheRead),
							cacheWrite: Math.max(0, pendingCredit.usage.cacheWrite - consumedUsage.cacheWrite),
							total: Math.max(0, pendingCredit.usage.total - consumedUsage.total),
						};
						const remCost = Math.max(0, pendingCredit.cost - consumedCost);
						if (remUsage.total <= 0 && remCost <= 0) this.rehydratedUnabsorbedCredit.delete(creditKey);
						else this.rehydratedUnabsorbedCredit.set(creditKey, { usage: remUsage, cost: remCost });
						netAbsorbedDelta = {
							usage: {
								input: Math.max(0, absorbedDelta.usage.input - consumedUsage.input),
								output: Math.max(0, absorbedDelta.usage.output - consumedUsage.output),
								cacheRead: Math.max(0, absorbedDelta.usage.cacheRead - consumedUsage.cacheRead),
								cacheWrite: Math.max(0, absorbedDelta.usage.cacheWrite - consumedUsage.cacheWrite),
								total: Math.max(0, absorbedDelta.usage.total - consumedUsage.total),
							},
							cost: Math.max(0, absorbedDelta.cost - consumedCost),
						};
					}
				}
				const hasActiveTaskBucket = this.usageTracker.hasActiveBuckets(member, activeGen);
				const hasReportedTailBucket = !hasActiveTaskBucket && this.usageTracker.hasReportedTailBucket(member, activeGen);
				if (hasActiveTaskBucket) {
					// Flush any earlier pre-task idle talk usage before attributing new usage to the active task.
					this.flushUnboundTalkMetric(member, activeEntry);
				} else if (hasReportedTailBucket) {
					// Deliver/report(done) tail turn: belongs to the reported task bucket awaiting turn-end settlement,
					// never to a synthetic idle `kind: "talk"` row (prevents double-counting across `metrics.jsonl`).
				} else if (netAbsorbedDelta && (netAbsorbedDelta.usage.total > 0 || netAbsorbedDelta.cost > 0)) {
					const now = Date.now();
					const key = `${member}\0${activeGen}`;
					const prevUnbound = this.unboundTalkUsage.get(key);
					const actualModel = this.host.tracker.get(member)?.actualModel;
					const resolvedModel =
						actualModel ??
						resolveMemberModelConfig(activeEntry, this.host.config, this.host.defaultModel, this.host.team).model;
					this.unboundTalkUsage.set(key, {
						member,
						generation: activeGen,
						usage: prevUnbound ? sumUsage(prevUnbound.usage, netAbsorbedDelta.usage) : netAbsorbedDelta.usage,
						cost: (prevUnbound?.cost ?? 0) + netAbsorbedDelta.cost,
						startedAt: prevUnbound?.startedAt ?? now,
						lastAt: now,
						...(resolvedModel ? { model: resolvedModel } : prevUnbound?.model ? { model: prevUnbound.model } : {}),
					});
				}
				this.usageTracker.observeUsage(member, activeGen, currentSnapshot);
			}
			this.host.onChange();
		}
	}

	/** Flush accumulated idle non-task (`talk`-only) usage for one member into `metrics.jsonl` as a `kind: "talk"` row. */
	flushUnboundTalkMetric(member: string, memberSnapshot?: Member, finishedAt = Date.now()): boolean {
		const active = memberSnapshot ?? this.host.team.members[member];
		const gen = active?.generation ?? 1;
		const key = `${member}\0${gen}`;
		const pending = this.unboundTalkUsage.get(key);
		if (!pending) return false;
		if (pending.usage.total <= 0 && pending.cost <= 0) {
			this.unboundTalkUsage.delete(key);
			return false;
		}
		this.unboundTalkUsage.delete(key);
		const end = Math.max(pending.startedAt, finishedAt);
		try {
			appendTaskMetric(this.host.paths, {
				version: 1,
				taskId: `talk-${member}-${pending.startedAt}`,
				kind: "talk",
				member,
				codename: active?.codename || member,
				role: active?.role ?? "worker",
				department: active?.department ?? "",
				status: "done",
				startedAt: pending.startedAt,
				finishedAt: end,
				durationMs: Math.max(0, end - pending.startedAt),
				usage: pending.usage,
				cost: pending.cost,
				worktree: false,
				retries: 0,
				title: "Idle talk turn",
				...(pending.model ? { model: pending.model } : {}),
			});
			return true;
		} catch {
			return false;
		}
	}

	/** Flush all pending idle non-task (`talk`-only) usage accumulators on orderly shutdown. */
	flushAllUnboundTalkMetrics(finishedAt = Date.now()): number {
		let count = 0;
		for (const entry of [...this.unboundTalkUsage.values()]) {
			if (this.flushUnboundTalkMetric(entry.member, this.host.team.members[entry.member], finishedAt)) {
				count += 1;
			}
		}
		return count;
	}

	/** Read the persisted cumulative active time and latest timestamp of the foreground boss. */
	bossTiming(): { totalActiveMs: number; lastEventAt?: number } {
		this.host.reload();
		return {
			totalActiveMs: this.host.team.bossActiveMs ?? 0,
			...(this.host.team.bossLastEventAt ? { lastEventAt: this.host.team.bossLastEventAt } : {}),
		};
	}

	/** Persist a member's cumulative active time to team.json (monotonic, plus a generation check; shares the debounced `usageFlushMs` batch when enabled). */
	persistMemberActiveMs(name: string, totalActiveMs: number): void {
		if (this.host.closing || !name || name === "boss") return;
		if (!Number.isFinite(totalActiveMs) || totalActiveMs <= 0) return;
		const local = this.host.team.members[name];
		if (!local || totalActiveMs <= (local.totalActiveMs ?? 0)) return;
		const expectedGeneration = local.generation ?? 1;
		local.totalActiveMs = totalActiveMs;
		const flushMs = this.host.usageFlushMs ?? 0;
		if (flushMs > 0) {
			const key = `${name}\0${expectedGeneration}`;
			const prev = this.pendingActiveMsFlushes.get(key);
			this.pendingActiveMsFlushes.set(key, {
				member: name,
				generation: expectedGeneration,
				totalActiveMs: prev ? Math.max(prev.totalActiveMs, totalActiveMs) : totalActiveMs,
			});
			this.scheduleMemberUsageFlush(flushMs);
			return;
		}
		const usageEntries = [...this.pendingUsageFlushes.entries()];
		const activeMsEntries = [...this.pendingActiveMsFlushes.entries()];
		try {
			const next = withStateLock(this.host.paths, () => {
				const team = loadTeam(this.host.paths);
				const mergedPending = this.applyPendingSnapshotsToTeam(
					team,
					usageEntries.map(([, v]) => v),
					activeMsEntries.map(([, v]) => v),
				);
				const diskMember = team.members[name];
				let activeChanged = false;
				if (diskMember && (diskMember.generation ?? 1) === expectedGeneration) {
					const merged = Math.max(diskMember.totalActiveMs ?? 0, totalActiveMs);
					if (merged !== (diskMember.totalActiveMs ?? 0)) {
						diskMember.totalActiveMs = merged;
						activeChanged = true;
					}
				}
				if (!mergedPending && !activeChanged) return undefined;
				saveTeamNow(this.host.paths, team);
				return team;
			}, { timeoutMs: 0 });
			this.clearPersistedPendingEntries(usageEntries, activeMsEntries);
			if (next) {
				Object.assign(this.host.team, next);
				this.reapplyPendingMemberUsageInMemory(this.host.team);
				this.host.markRosterSaved();
			}
		} catch {
			// A failed side-channel stat write (including a briefly busy lock) does not affect the main flow; the next fragment settlement catches up to the monotonic maximum.
		}
	}

	/** Persist the foreground boss's cumulative active time and latest timestamp to team.json (merging any pending member usage/activeMs in the same lock). */
	persistBossTiming(input: { totalActiveMs?: number; lastEventAt?: number }): void {
		const nextActive = typeof input.totalActiveMs === "number" && Number.isFinite(input.totalActiveMs) && input.totalActiveMs > 0
			? input.totalActiveMs
			: 0;
		const nextLast = typeof input.lastEventAt === "number" && Number.isFinite(input.lastEventAt) && input.lastEventAt > 0
			? input.lastEventAt
			: 0;
		const curActive = this.host.team.bossActiveMs ?? 0;
		const curLast = this.host.team.bossLastEventAt ?? 0;
		if (nextActive <= curActive && nextLast <= curLast) return;
		const usageEntries = [...this.pendingUsageFlushes.entries()];
		const activeMsEntries = [...this.pendingActiveMsFlushes.entries()];
		try {
			const next = withStateLock(this.host.paths, () => {
				const team = loadTeam(this.host.paths);
				const mergedPending = this.applyPendingSnapshotsToTeam(
					team,
					usageEntries.map(([, v]) => v),
					activeMsEntries.map(([, v]) => v),
				);
				const mergedActive = Math.max(team.bossActiveMs ?? 0, nextActive);
				const mergedLast = Math.max(team.bossLastEventAt ?? 0, nextLast);
				const bossChanged =
					mergedActive !== (team.bossActiveMs ?? 0) || mergedLast !== (team.bossLastEventAt ?? 0);
				if (!mergedPending && !bossChanged) return undefined;
				if (mergedActive > 0) team.bossActiveMs = mergedActive;
				if (mergedLast > 0) team.bossLastEventAt = mergedLast;
				saveTeamNow(this.host.paths, team);
				return team;
			});
			this.clearPersistedPendingEntries(usageEntries, activeMsEntries);
			if (next) {
				Object.assign(this.host.team, next);
				this.reapplyPendingMemberUsageInMemory(this.host.team);
				this.host.markRosterSaved();
			}
		} catch {
			// A failed side-channel stat write does not affect the main flow.
		}
	}

	/**
	 * Sync and persist the foreground boss's cumulative usage and cost (accumulated across reload / pause / new sessions, never double-counted).
	 * When nothing changed, return the in-memory snapshot directly, so the render loop does not trigger needless disk writes.
	 *
	 * When identity is missing (`sessionId` unavailable) no persistent watermark is written, only a display fallback;
	 * a brief state-lock contention also does not count as accounting failure, and the next sync makes up that increment.
	 */
	syncBossUsage(
		sessionId: string | undefined,
		sessionStats: { usage: MemberUsage; cost: number } | undefined,
		options?: { throwOnBusy?: boolean },
	): { usage: MemberUsage; cost: number } | undefined {
		this.host.reload();
		if (!sessionId) {
			// A snapshot without an ID must not be booked onto an unidentified watermark: the same usage would be counted once on the unidentified watermark
			// and again in full once the real ID appears. Here we only fall back for display: keep the existing totals, show the current snapshot only when there are none (no disk write).
			const persisted = normalizeUsage(this.host.team.bossUsage);
			const persistedCost = this.host.team.bossCost ?? 0;
			if (persisted.total > 0 || persistedCost > 0) return { usage: persisted, cost: persistedCost };
			if (!sessionStats || (sessionStats.usage.total <= 0 && sessionStats.cost <= 0)) return undefined;
			return {
				usage: normalizeUsage(sessionStats.usage),
				cost: Number.isFinite(sessionStats.cost) && sessionStats.cost > 0 ? sessionStats.cost : 0,
			};
		}
		const sessionKey = sessionId;
		if (!sessionStats || (sessionStats.usage.total <= 0 && sessionStats.cost <= 0)) {
			const persisted = normalizeUsage(this.host.team.bossUsage);
			const persistedCost = this.host.team.bossCost ?? 0;
			return persisted.total > 0 || persistedCost > 0 ? { usage: persisted, cost: persistedCost } : undefined;
		}

		const incoming = normalizeUsage(sessionStats.usage);
		const incomingCost = Number.isFinite(sessionStats.cost) && sessionStats.cost >= 0 ? sessionStats.cost : 0;
		const existingSession = this.host.team.bossSessions?.[sessionKey];
		if (
			existingSession &&
			existingSession.usage.total === incoming.total &&
			existingSession.usage.input === incoming.input &&
			existingSession.usage.output === incoming.output &&
			existingSession.usage.cacheRead === incoming.cacheRead &&
			existingSession.usage.cacheWrite === incoming.cacheWrite &&
			existingSession.cost === incomingCost
		) {
			const persisted = normalizeUsage(this.host.team.bossUsage);
			const persistedCost = this.host.team.bossCost ?? 0;
			return persisted.total > 0 || persistedCost > 0 ? { usage: persisted, cost: persistedCost } : undefined;
		}

		let next: Team | undefined;
		const usageEntries = [...this.pendingUsageFlushes.entries()];
		const activeMsEntries = [...this.pendingActiveMsFlushes.entries()];
		try {
			next = withStateLock(this.host.paths, () => {
				const team = loadTeam(this.host.paths);
				this.applyPendingSnapshotsToTeam(
					team,
					usageEntries.map(([, v]) => v),
					activeMsEntries.map(([, v]) => v),
				);
				const prevTotal = normalizeUsage(team.bossUsage);
				const prevCost = team.bossCost ?? 0;
				const sessions: NonNullable<Team["bossSessions"]> = bareRecord(team.bossSessions);
				// Compatible with older team.json: the old version kept the watermark of only the most recent session, so merge it into the session table first.
				const legacy = team.bossSession;
				if (legacy && !sessions[legacy.id]) sessions[legacy.id] = legacy;
				const wm = sessions[sessionKey];

				// An existing watermark (including a returning old session) only takes the increment; only a new session is counted in full.
				const delta = wm ? usageDelta(wm.usage, incoming) : incoming;
				const costDelta = wm ? Math.max(0, incomingCost - wm.cost) : incomingCost;
				const nextUsage = sumUsage(prevTotal, delta);
				const nextCost = prevCost + costDelta;
				// Watermarks take the max per item: session stats that roll back or reload are never double-counted, and growth after a rollback is not re-added.
				const watermark = {
					id: sessionKey,
					usage: maxUsage(wm?.usage, incoming),
					cost: Math.max(wm?.cost ?? 0, incomingCost),
				};
				sessions[sessionKey] = watermark;

				team.bossUsage = nextUsage;
				team.bossCost = nextCost;
				team.bossSession = watermark;
				team.bossSessions = sessions;
				saveTeamNow(this.host.paths, team);
				return team;
			});
			this.clearPersistedPendingEntries(usageEntries, activeMsEntries);
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			if (options?.throwOnBusy) throw error;
			// Another Ordon process holds the state lock: this round neither persists nor counts as success, and the watermark stays put;
			// the next round that gets the lock makes up this increment from the old watermark, and the view keeps using the committed total for now.
			const committed = normalizeUsage(this.host.team.bossUsage);
			const committedCost = this.host.team.bossCost ?? 0;
			return committed.total > 0 || committedCost > 0 ? { usage: committed, cost: committedCost } : undefined;
		}

		Object.assign(this.host.team, next);
		this.reapplyPendingMemberUsageInMemory(this.host.team);
		this.host.markRosterSaved();
		return {
			usage: normalizeUsage(this.host.team.bossUsage),
			cost: this.host.team.bossCost ?? 0,
		};
	}

	costReport(): CostReportRow[] {
		this.host.reload();
		return Object.values(this.host.team.members)
			.map((member) => {
				const { usage, cost } = this.usageOf(member.name);
				const model = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model;
				const parsedHired = Date.parse(member.hiredAt);
				return {
					// The report row is rendered straight into `/ordon cost` notify text, and a hand-edited team.json can put ESC/C1 in either field,
					// so both halves are sanitized here, the same way every other dynamic value is.
					who: `${sanitizeCellText(member.codename)}(${sanitizeCellText(member.name)})`,
					name: member.name,
					role: member.role,
					...(member.department ? { department: member.department } : {}),
					...(Number.isFinite(parsedHired) ? { hiredAt: parsedHired } : {}),
					tokens: usage.total,
					cost,
					usage,
					...(model ? { model } : {}),
				};
			})
			.sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
	}

	costRoster(): ActivityRosterEntry[] {
		this.host.reload();
		const entries: ActivityRosterEntry[] = [];
		const activeNames = new Set<string>();
		for (const member of Object.values(this.host.team.members)) {
			activeNames.add(member.name);
			const parsedHired = Date.parse(member.hiredAt);
			entries.push({
				name: member.name,
				codename: sanitizeCellText(member.codename),
				role: member.role,
				department: member.department,
				...(Number.isFinite(parsedHired) ? { hiredAt: parsedHired } : {}),
			});
		}
		for (const [name, retiredAt] of Object.entries(this.host.team.tombstones ?? {})) {
			if (activeNames.has(name) || !Number.isFinite(retiredAt)) continue;
			entries.push({ name, retiredAt });
		}
		return entries;
	}

	taskMetrics(): TaskMetricRecord[] {
		return readTaskMetrics(this.host.paths);
	}

	tokenTraces(limit?: number): TokenTraceRecord[] {
		return readTokenTrace(this.host.paths, limit !== undefined ? { limit } : {});
	}

	tokenTracesReadonly(limit?: number): readonly TokenTraceRecord[] {
		return readTokenTraceReadonly(this.host.paths, limit !== undefined ? { limit } : {});
	}

	usageOf(member: string): { usage: MemberUsage; cost: MemberCost } {
		const entry = this.host.team.members[member];
		return {
			usage: { ...ZERO_USAGE, ...(entry?.usage ?? {}) },
			cost: entry?.cost ?? ZERO_COST,
		};
	}
}
