import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { withStateLock } from "../project/lock.js";
import { assertSafeName, memberSessionFile, reportFile } from "../project/paths.js";
import { writeMemberPersona } from "../prompts/roles.js";
import {
	isEmptyTeam,
	reconcileApproval,
	saveApproval,
	type HireApplicant,
	type HireRequest,
	type HireRequestMember,
} from "../team/approval.js";
import { applyHire, authorize, locate } from "../team/authz.js";
import {
	appointManager,
	checkDepartments,
	createDepartment as createDepartmentEntry,
	departmentLabel,
	membersOf,
} from "../team/department.js";
import { evaluateHire } from "../team/hire.js";
import {
	addRecall,
	dissolveDepartment,
	expireRecalls,
	fireMembers,
	hireMembers,
	RECALL_WINDOW_MS,
	recallsOf,
	loadTeam,
	restoreMember,
	reviveDepartment,
	saveTeam,
	saveTeamNow,
	validateHireMembers,
} from "../team/team.js";
import { isStaffRole, type Member, type Team } from "../team/types.js";
import {
	acknowledgeHandover,
	backlog as handoverBacklog,
	push as pushHandover,
	readHandover,
	renderHandover,
	vacate as vacateDepartment,
	type HandoverItem,
} from "./handover.js";
import type { HireInput, HireResult, RuntimeHost } from "./runtime-types.js";
import {
	type ArchiveFile,
	type ArchiveTask,
	readReportDigest,
	writeArchive,
	writeDepartmentArchive,
} from "./suspend.js";
import { readTasks, updateTasks, type PendingTask } from "./task-journal.js";

/**
 * 团队编制、审批、暂离/召回与部门交接控制器。
 */
export class RosterController {
	private readonly host: RuntimeHost;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	async createDepartment(name: string, manager: string): Promise<{ ok: boolean; message: string; department?: string }> {
		this.host.reload();
		try {
			const resolvedManager = locate(this.host.team, manager)?.name ?? manager;
			const dept = createDepartmentEntry(this.host.team, this.host.paths, { name, manager: resolvedManager });
			this.host.save();
			const warning = await this.host.rebind(dept.manager);
			this.host.onChange();
			return {
				ok: true,
				message: `已建部门「${dept.name}」，部长 ${this.host.codenameOf(dept.manager)}(${dept.manager})。${warning}`,
				department: dept.name,
			};
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	async appointManager(department: string, manager: string): Promise<{ ok: boolean; message: string }> {
		this.host.reload();
		try {
			const resolvedManager = locate(this.host.team, manager)?.name ?? manager;
			const { dept, previous } = appointManager(this.host.team, this.host.paths, department, resolvedManager);
			this.host.save();
			const warnings = await Promise.all(
				[dept.manager, previous].filter((name): name is string => Boolean(name)).map((name) => this.host.rebind(name)),
			);
			const delivered = warnings[0] ? 0 : await this.deliverHandover(dept.name);
			const summary = this.handoverSummary(dept.name, delivered);
			this.host.onChange();
			return {
				ok: true,
				message: `「${dept.name}」的部长已换成 ${this.host.codenameOf(dept.manager)}(${dept.manager})。${warnings.join("")}${summary}`,
			};
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	private handoverSummary(department: string, delivered: number): string {
		const remaining = readHandover(this.host.paths, department).length;
		return `${delivered ? `已交接 ${delivered} 条。` : ""}${remaining ? `仍有 ${remaining} 条待交接。` : ""}`;
	}

	private handoverManager(department: string): Member | undefined {
		const team = this.host.reload();
		const name = team.departments.find((dept) => dept.name === department)?.manager;
		return name && !this.host.stoppingMembers.has(name) ? team.members[name] : undefined;
	}

	replayHandovers(): void {
		let entries: ReturnType<RosterController["handoverBacklog"]>;
		try {
			entries = this.handoverBacklog();
		} catch (error) {
			this.host.onWarning(`交接簿无法读取，已保留原文件：${(error as Error).message}`);
			return;
		}
		for (const { department, count } of entries) {
			if (count > 0) void this.deliverHandover(department);
		}
	}

	deliverHandover(department: string): Promise<number> {
		const current = this.host.sendingHandovers.get(department);
		if (current) return current;
		const deliver = async () => {
			let delivered = 0;
			while (!this.host.stopped && !this.host.closing) {
				let item: HandoverItem | undefined;
				try {
					[item] = readHandover(this.host.paths, department);
				} catch (error) {
					this.host.onWarning(`交接簿无法读取，已保留原文件：${(error as Error).message}`);
					break;
				}
				if (!item) break;
				const manager = this.handoverManager(department);
				if (!manager) break;
				try {
					if (this.host.hasPausedTask(manager.name)) break;
					await this.host.pool.insert(manager.name, renderHandover(item), `${department}:${item.id}`);
					const stillCurrent = this.handoverManager(department);
					if (this.host.stopped || this.host.closing) break;
					if (stillCurrent?.name !== manager.name || stillCurrent.generation !== manager.generation) continue;
					if (!acknowledgeHandover(this.host.paths, department, item.id)) break;
					this.host.emitViz({
						kind: "message",
						from: `dept:${department}`,
						fromLabel: `${department}收件箱`,
						to: manager.name,
						toLabel: manager.codename,
						messageKind: "handover",
						taskId: item.taskId,
						department,
						summary: item.text,
					});
					delivered += 1;
				} catch {
					break;
				}
			}
			if (delivered) this.host.onChange();
			return delivered;
		};
		const running = Promise.resolve().then(deliver).finally(() => this.host.sendingHandovers.delete(department));
		this.host.sendingHandovers.set(department, running);
		return running;
	}

	handoverBacklog(): Array<{ department: string; count: number; vacated: string[] }> {
		return handoverBacklog(this.host.paths).filter((entry) =>
			entry.count > 0 || this.host.team.departments.some((dept) => dept.name === entry.department && !dept.manager),
		);
	}

	queueHandover(department: string | undefined, item: Omit<HandoverItem, "id" | "at">): void {
		if (this.host.closing || this.host.stopped) return;
		let saved: ReturnType<typeof pushHandover>;
		try {
			saved = department ? pushHandover(this.host.paths, department, item) : undefined;
		} catch (error) {
			this.host.announceToBoss(`${item.text}\n\n[交接] 「${department}」的交接框暂时打不开（${(error as Error).message}），这条消息先交给你处理。`);
			return;
		}
		this.host.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			department,
			summary: saved
				? `交接入库「${department}」(${saved.id})：${item.from}`
				: `收件人不可用，交接兜底转给 boss：${item.from}`,
		});
		this.host.announceToBoss(saved
			? `${item.text}\n\n[交接] 消息已保存到「${department}」（${saved.id}），将交给现任部长。`
			: `${item.text}\n\n[交接] 收件人当前不可用，这条消息交给你处理。`);
		if (department && saved) void this.deliverHandover(department);
	}

	async hire(inputs: HireInput[], applicant?: HireApplicant): Promise<HireResult> {
		let staged: HireResult | HireRequest;
		try {
			staged = withStateLock(this.host.paths, () => this.stageHire(inputs, applicant));
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		if ("ok" in staged) return this.publishHireResult(staged);
		this.host.onChange();
		return (await this.reviewHireApproval(staged.id)) ?? {
			ok: false,
			status: "pending",
			requestId: staged.id,
			message: `雇佣申请已提交，等用户批准。申请保存在 ${this.host.paths.approval}，可用 /steward status 重新打开审批框。`,
			members: [],
		};
	}

	private stageHire(inputs: HireInput[], applicant?: HireApplicant): HireResult | HireRequest {
		if (this.host.stopped) return { ok: false, status: "error", message: "steward 已关闭", members: [] };
		this.host.reload();
		if (inputs.length === 0) return { ok: false, status: "error", message: "hire 需要至少一个人", members: [] };
		const existing = this.host.pendingHireBlock();
		if (existing) return { ok: false, status: "error", message: existing, members: [] };

		const pending = inputs.map((input) => ({
			...input,
			role: input.role ?? ("worker" as const),
			department: (input.department ?? "").trim(),
		}));
		try {
			validateHireMembers(this.host.team, this.host.paths, pending);
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}

		const permission = applicant && this.managedHireBlock(applicant, pending);
		if (permission) return { ok: false, status: "error", message: permission, members: [] };

		const guard = checkDepartments(this.host.team, pending);
		if (!guard.ok) return { ok: false, status: "error", message: guard.reason, members: [] };

		const verdict = evaluateHire(this.host.team, this.host.config, pending.length);
		if (!verdict.allowed) return { ok: false, status: "error", message: `hire refused: ${verdict.reason}`, members: [] };

		if (!verdict.needsApproval) {
			this.host.lastApproval = {
				kind: "hire",
				member: pending.map((p) => p.name).join(", "),
				batch: pending.map((p) => p.name),
				requestedAt: Date.now(),
				outcome: "auto-approved",
				detail: verdict.reason,
			};
			return this.admit(pending, verdict.reason);
		}

		return this.raiseRequest(pending, verdict.reason, applicant);
	}

	async reviewHireApproval(requestId?: string): Promise<HireResult | undefined> {
		const request = this.pendingApproval();
		const prompt = this.host.options.requestHireApproval;
		if (!request || (requestId && request.id !== requestId) || !prompt || this.host.approvalDialog || this.host.closing || this.host.stopped) {
			return undefined;
		}
		const dialog = new AbortController();
		this.host.approvalDialog = dialog;
		try {
			const decision = await prompt(request, dialog.signal);
			if (decision === undefined || dialog.signal.aborted || this.host.closing) return undefined;
			if (decision) return await this.approveHire(request.id);
			const rejected = this.rejectHire("用户拒绝", request.id);
			return { ...rejected, ok: false, status: rejected.ok ? "rejected" : "error", requestId: request.id, members: [] };
		} finally {
			this.host.approvalDialog = undefined;
		}
	}

	private managedHireBlock(applicant: HireApplicant, members: HireRequestMember[]): string | undefined {
		const member = this.host.team.members[applicant.name];
		if (!member || member.name === "boss" || (member.generation ?? 1) !== applicant.generation) {
			return "拒绝：原申请人已离岗或身份已变";
		}
		const verdict = authorize(this.host.team, { from: member.name, action: "hire", department: applicant.department });
		if (!verdict.ok) return verdict.reason ?? "拒绝：原申请人无招聘权限";
		if (members.some((entry) => !isStaffRole(entry.role) || entry.department !== applicant.department)) {
			return "拒绝：现任主管只能为本部门招聘 worker、reviewer 或 planner";
		}
		return undefined;
	}

	private raiseRequest(members: HireRequestMember[], reason: string, applicant?: HireApplicant): HireRequest {
		const request: HireRequest = {
			version: 1,
			id: `hire-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
			kind: "hire",
			status: "pending",
			requestedAt: Date.now(),
			reason,
			first: isEmptyTeam(Object.keys(this.host.team.members).length),
			members,
			...(applicant ? { applicant } : {}),
		};
		saveApproval(this.host.paths, request);
		this.host.approval = request;
		return request;
	}

	pendingApproval(): HireRequest | undefined {
		this.host.approval = reconcileApproval(this.host.paths);
		return this.host.approval?.status === "pending" ? this.host.approval : undefined;
	}

	async approveHire(requestId?: string): Promise<HireResult> {
		let result: HireResult;
		try {
			result = withStateLock(this.host.paths, () => {
				this.host.reload();
				const request = this.pendingApproval();
				if (!request || (requestId && request.id !== requestId)) {
					return { ok: false, status: "error", message: "这份雇佣申请已不再待批，请用 /steward status 查看最新状态。", members: [] };
				}
				const permission = request.applicant && this.managedHireBlock(request.applicant, request.members);
				if (permission) return this.rejectRequest(request, permission);
				const recheck = evaluateHire(this.host.team, this.host.config, request.members.length);
				if (!recheck.allowed) return this.rejectRequest(request, recheck.reason);
				return this.admit(request.members, recheck.reason, { ...request, reason: recheck.reason });
			});
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		return this.publishHireResult(result);
	}

	rejectHire(note = "用户拒绝", requestId?: string): { ok: boolean; message: string } {
		let result: { ok: boolean; message: string };
		try {
			result = withStateLock(this.host.paths, () => {
				const request = this.pendingApproval();
				if (!request || (requestId && request.id !== requestId)) {
					return { ok: false, message: "这份雇佣申请已不再待批，请用 /steward status 查看最新状态。" };
				}
				this.rejectRequest(request, note, "user");
				return { ok: true, message: `已拒绝 ${request.id}：${note}。本批成员未入册。` };
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		this.host.onChange();
		return result;
	}

	private rejectRequest(
		request: HireRequest,
		note: string,
		decidedBy: "user" | "recheck" = "recheck",
	): HireResult {
		const rejected: HireRequest = { ...request, status: "rejected", decidedAt: Date.now(), decidedBy, note };
		saveApproval(this.host.paths, rejected);
		this.host.approval = rejected;
		return { ok: false, status: "rejected", requestId: request.id, message: `申请 ${request.id} 未通过：${note}`, members: [] };
	}

	private admit(pending: HireRequestMember[], detail: string, request?: HireRequest): HireResult {
		const team = structuredClone(this.host.team);
		let added: Member[];
		try {
			added = applyHire(team, this.host.paths, pending, hireMembers);
		} catch (error) {
			const reason = (error as Error).message;
			return request ? this.rejectRequest(request, reason) : { ok: false, status: "error", message: reason, members: [] };
		}
		if (request) for (const member of added) member.hireRequestId = request.id;
		try {
			saveTeam(this.host.paths, team, { requireCurrent: true });
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		this.host.team = team;
		const hired = added.map(({ name }) => team.members[name]!);
		if (request) {
			const approved: HireRequest = { ...request, status: "approved", decidedAt: Date.now(), decidedBy: "user" };
			saveApproval(this.host.paths, approved);
			this.host.approval = approved;
			const batch = hired.map((member) => member.name);
			this.host.lastApproval = { kind: "hire", member: batch.join(", "), batch, requestedAt: request.requestedAt, outcome: "approved", detail };
		}
		const personas = new Map(pending.map((p) => [p.name, p.persona?.trim()]));
		for (const member of hired) {
			const persona = personas.get(member.name);
			if (persona) writeMemberPersona(this.host.paths, member.name, persona);
		}
		const who = hired.map((m) => `${m.codename}(${m.name})`).join("、");
		return {
			ok: true,
			status: "admitted",
			requestId: request?.id,
			message: `hired ${hired.length}: ${who} → ${departmentLabel({ department: pending[0]?.department ?? "" })} (${detail})`,
			members: hired,
		};
	}

	private publishHireResult(result: HireResult): HireResult {
		for (const member of result.members) {
			this.host.wire(member);
			this.host.tracker.markAlive(member.name);
		}
		if (result.members.length > 0) {
			this.host.emitViz({ kind: "roster_event", action: "hired", names: result.members.map((m) => m.name) });
			this.host.broadcastMemberContexts(false);
		}
		this.host.onChange();
		return result;
	}

	private collectArchive(member: Member, reason: "fire" | "suspend", firedAt: number, deadline: number): { file: ArchiveFile; path: string } {
		const tasks: ArchiveTask[] = [];
		const reports: string[] = [];
		const status = this.host.tracker.get(member.name);
		const assigned = new Map<string, PendingTask>();
		for (const task of readTasks(this.host.paths)) {
			if (this.host.isCurrentTask(task)) assigned.set(task.taskId, task);
		}
		for (const [id, task] of this.host.pending) assigned.set(id, task);
		for (const [taskId, pending] of assigned) {
			if (pending.target !== member.name) continue;
			const reportPath = reportFile(this.host.paths, taskId);
			const digest = existsSync(reportPath) ? readReportDigest(reportPath) : {};
			const running = status?.taskId === taskId && (status.state === "running" || status.state === "stuck" || status.state === "waiting");
			tasks.push({
				taskId,
				target: pending.target,
				text: pending.text,
				status: running ? "running" : digest.status === "done" ? "done" : digest.status === "failed" ? "failed" : "queued",
				...(existsSync(reportPath) ? { report: `reports/${basename(reportPath)}` } : {}),
				...(digest.result ? { note: digest.result.slice(0, 300) } : {}),
			});
			if (existsSync(reportPath)) reports.push(basename(reportPath));
		}
		const file: ArchiveFile = {
			version: 1,
			name: member.name,
			codename: member.codename,
			role: member.role,
			department: member.department ?? "",
			reason,
			firedAt,
			deadline,
			sessionFile: member.sessionFile,
			tasks,
			reports,
			summary:
				reason === "suspend"
					? `部门解散，${member.codename} 随部门一起暂离。`
					: `${member.codename} 被解雇（暂离），${Math.round((deadline - firedAt) / 60000)} 分钟内可召回。`,
		};
		return { file, path: writeArchive(this.host.paths, file) };
	}

	/**
	 * 「按最新花名册执行本次变更」的唯一提交原语（fire / 部门整批暂离用）。
	 *
	 * 只在这里套**一层** `withStateLock`：锁内重读磁盘上最新的花名册、校验代次、在最新态上执行
	 * 本次变更、用 `saveTeamNow()` 直接写盘。锁内不靠时间戳推断「哪个删除是本次的」，所以并发
	 * 期间别人做的召回/重招不会被误重放；代次对不上就整次抛错、一个字都不落盘。
	 *
	 * 不依赖 `withStateLock` 的可重入（换成进程外锁就会静默失效），锁外落到内存与 stat 缓存。
	 * `apply` 抛出的错误原样向上抛（`stopMemberWork(...).catch` 会把 message 交给用户）。
	 */
	private commitRosterChange(apply: (disk: Team) => void): void {
		const paths = this.host.paths;
		const next = withStateLock(paths, () => {
			// 锁内必读盘，不用 stat 缓存：外面那一刻的 this.host.team 可能已经是旧快照。
			const disk = loadTeam(paths);
			apply(disk);
			saveTeamNow(paths, disk);
			return disk;
		});
		// 保持内存里的同一引用：全仓读者（会话提示词、rack、UI）都直接拿 this.host.team。
		Object.assign(this.host.team, next);
		this.host.markRosterSaved();
	}

	private async stopMemberWork<T>(names: string[], finish: (cancelled: number) => T): Promise<T> {
		const snapshots = names.map((name) => {
			this.host.assertOpen(name);
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return member;
		});
		for (const name of names) this.host.stoppingMembers.add(name);
		try {
			const targets = new Set(names);
			const paused = readTasks(this.host.paths).filter((task) => targets.has(task.target) && !this.host.pending.has(task.taskId));
			const release = this.host.lockPausedSessions(paused);
			let cancelled: number;
			try {
				const stopped = new Set(paused.map(({ taskId }) => taskId));
				for (const [id, task] of this.host.pending) if (targets.has(task.target)) stopped.add(id);
				if (stopped.size && (this.host.options.sessionId || paused.length)) {
					updateTasks(this.host.paths, (tasks) => tasks.filter(({ taskId }) => !stopped.has(taskId)));
				}
				this.host.cancelTasks(targets);
				this.host.mutateAssignedTasks((tasks, markDirty) => {
					for (const [id, rec] of tasks) {
						if (stopped.has(id) || (targets.has(rec.target) && (rec.state === "active" || rec.state === "queued"))) {
							tasks.delete(id);
							markDirty();
						}
					}
				});
				cancelled = stopped.size;
			} finally {
				release();
			}
			const results = await Promise.allSettled(names.map(async (name) => {
				await this.host.pool.abort(name);
				if (this.host.stopped) return;
				await this.host.releaseWorktree(name);
				const state = this.host.tracker.get(name)?.state;
				if (state === "running" || state === "stuck" || state === "waiting") this.host.tracker.finish(name, "已停止", true);
				await this.host.syncMemberContext(name, true).catch(() => {});
			}));
			if (this.host.stopped) throw new Error("steward 已关闭");
			const failures = results.flatMap((result, index) => result.status === "rejected"
				? [`${names[index]}：${(result.reason as Error).message}`] : []);
			if (failures.length) throw new Error(`未能确认停活：${failures.join("、")}`);
			const team = this.host.reload();
			for (const snapshot of snapshots) {
				const member = team.members[snapshot.name];
				if (!member || member.generation !== snapshot.generation || member.department !== snapshot.department || member.role !== snapshot.role) {
					throw new Error(`${snapshot.name} 的花名册已变化，请重新确认成员名单`);
				}
			}
			return finish(cancelled);
		} finally {
			for (const name of names) this.host.stoppingMembers.delete(name);
		}
	}

	async stopWork(target: string): Promise<{ ok: boolean; message: string }> {
		this.host.reload();
		const all = target === "all";
		const selected = all ? undefined : this.host.memberTarget(target, "stop");
		if (selected && "message" in selected) return { ok: false, message: selected.message };
		const names = selected ? [selected.member.name] : Object.keys(this.host.team.members).filter((name) => name !== "boss");
		if (!names.length) return { ok: true, message: "没有成员任务可停止" };
		const who = selected ? selected.member.codename : "全体成员";
		return this.stopMemberWork(names, (cancelled) => ({ ok: true, message: `已停止${who}的工作（取消 ${cancelled} 条任务）` }))
			.catch((error: Error) => ({ ok: false, message: error.message }));
	}

	async compactWork(target: string, instructions?: string): Promise<{ ok: boolean; message: string }> {
		this.host.reload();
		const all = target === "all";
		const selected = all ? undefined : this.host.memberTarget(target, "compact");
		if (selected && "message" in selected) return { ok: false, message: selected.message };
		const names = selected ? [selected.member.name] : Object.keys(this.host.team.members).filter((name) => name !== "boss");
		if (!names.length) return { ok: true, message: "团队为空，没有可压缩的成员会话" };

		const results: string[] = [];
		let failures = 0;
		for (const name of names) {
			const who = `${this.host.codenameOf(name)}(${name})`;
			const state = this.host.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") {
				failures += 1;
				results.push(`${who}：正在 ${state}，请等完工或先 /steward stop ${name}`);
				continue;
			}
			try {
				const out = await this.host.pool.compact(name, instructions);
				this.host.memberSnapshots.delete(name);
				const before = typeof out.tokensBefore === "number" ? `（压缩前 ${out.tokensBefore} tok）` : "";
				results.push(`${who}：已压缩${before}`);
			} catch (error) {
				failures += 1;
				results.push(`${who}：压缩失败（${(error as Error).message}）`);
			}
		}
		return { ok: failures === 0, message: results.join("\n") };
	}

	async fire(names: string[]): Promise<{ ok: boolean; message: string }> {
		this.host.reload();
		if (names.length === 0) return { ok: false, message: "fire 需要至少一个名字" };
		const unique = [...new Set([...new Set(names)].map((raw) => locate(this.host.team, raw)?.name ?? raw))];
		for (const name of unique) {
			assertSafeName(name, "member name");
			if (!this.host.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
		}
		const firedAt = Date.now();
		const deadline = firedAt + RECALL_WINDOW_MS;
		// 停活是异步的（abort / 收工可能很久），期间花名册可能被人改。先记下这一刻的代次，
		// 落盘时在锁内从最新花名册复核：代次变了就整次失败，绝不按旧内存态去删人。
		const generations = unique.map((name) => ({ name, generation: this.host.team.members[name]?.generation ?? 1 }));
		const archives = unique.map((name) => {
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return this.collectArchive(member, "fire", firedAt, deadline);
		});
		return this.stopMemberWork(unique, (cancelled) => {
			let fired: Member[] = [];
			let vacated: Array<{ name: string; manager: string }> = [];
			this.commitRosterChange((disk) => {
				for (const target of generations) {
					const live = disk.members[target.name];
					if (!live || (live.generation ?? 1) !== target.generation) {
						throw new Error(`花名册已变化：${target.name} 已是别的代次，本次暂离未执行`);
					}
				}
				vacated = disk.departments
					.filter((dept) => unique.includes(dept.manager))
					.map(({ name, manager }) => ({ name, manager }));
				fired = fireMembers(disk, this.host.paths, unique);
				for (const member of fired) addRecall(disk, member, "fire", { now: firedAt, windowMs: RECALL_WINDOW_MS });
			});
			for (const dept of vacated) vacateDepartment(this.host.paths, dept.name, dept.manager);
			for (const member of fired) {
				this.host.handoverWaitBarrier(member.name, member.department);
				this.host.memberSnapshots.delete(member.name);
				this.host.pool.forget(member.name);
				this.host.tracker.drop(member.name);
			}
			const firedNames = new Set(fired.map((m) => m.name));
			this.host.emitViz({ kind: "roster_event", action: "fired", names: [...firedNames] });
			this.host.mutateAssignedTasks((tasks, markDirty) => {
				for (const [id, rec] of tasks) {
					if (firedNames.has(rec.target)) {
						tasks.delete(id);
						markDirty();
					}
				}
			});
			this.host.broadcastMemberContexts(false);
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join("、");
			return {
				ok: true,
				message: [
					`已暂离 ${list}（停掉在跑的活${cancelled ? `，取消 ${cancelled} 条任务` : ""}）`,
					`归档：${archives.map((entry) => entry.path).join("、")}`,
					`${Math.round(RECALL_WINDOW_MS / 60000)} 分钟内可以召回：${fired.map((member) => `/steward recall ${member.name}`).join("、")}；逾期自动离职。`,
				].join("\n"),
			};
		}).catch((error: Error) => ({ ok: false, message: error.message }));
	}

	recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }> {
		this.host.reload();
		return recallsOf(this.host.team).map((entry) => ({
			name: entry.name,
			codename: entry.member.codename,
			department: entry.member.department ?? "",
			deadline: entry.deadline,
			reason: entry.reason,
		}));
	}

	async suspendDepartment(department: string, note = ""): Promise<{ ok: boolean; message: string; archive?: string }> {
		this.host.reload();
		const dept = this.host.team.departments.find((d) => d.name === department);
		if (!dept) return { ok: false, message: `没有部门「${department}」` };
		const names = membersOf(this.host.team, department).map((member) => member.name);
		if (names.length === 0) {
			dissolveDepartment(this.host.team, department);
			this.host.save();
			this.host.onChange();
			return { ok: true, message: `已解散空部门「${department}」` };
		}
		const firedAt = Date.now();
		const deadline = firedAt + RECALL_WINDOW_MS;
		// 同 fire：停活期间的并发改动一律靠「锁内重读 + 代次复核」拦住。
		const generations = names.map((name) => ({ name, generation: this.host.team.members[name]?.generation ?? 1 }));
		const archives = names.map((name) => {
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return this.collectArchive(member, "suspend", firedAt, deadline);
		});
		return this.stopMemberWork(names, (cancelled) => {
			let fired: Member[] = [];
			let manager: string | undefined;
			this.commitRosterChange((disk) => {
				const current = membersOf(disk, department);
				if (current.length !== names.length || current.some((member) => !names.includes(member.name))) {
					throw new Error(`「${department}」的花名册已变化，请重新确认解散名单`);
				}
				for (const target of generations) {
					const live = disk.members[target.name];
					if (!live || (live.generation ?? 1) !== target.generation) {
						throw new Error(`花名册已变化：${target.name} 已是别的代次，本次解散未执行`);
					}
				}
				manager = disk.departments.find((entry) => entry.name === department)?.manager;
				fired = fireMembers(disk, this.host.paths, names);
				for (const member of fired) addRecall(disk, member, "suspend", { now: firedAt, windowMs: RECALL_WINDOW_MS });
				dissolveDepartment(disk, department);
			});
			const archive = writeDepartmentArchive(this.host.paths, department, archives, note || "部门解散，成员整批暂离");
			if (manager) vacateDepartment(this.host.paths, department, manager);
			for (const member of fired) {
				this.host.handoverWaitBarrier(member.name, member.department);
				this.host.memberSnapshots.delete(member.name);
				this.host.pool.forget(member.name);
				this.host.tracker.drop(member.name);
			}
			const firedNames = new Set(fired.map((m) => m.name));
			this.host.emitViz({ kind: "roster_event", action: "fired", names: [...firedNames] });
			this.host.mutateAssignedTasks((tasks, markDirty) => {
				for (const [id, rec] of tasks) {
					if (firedNames.has(rec.target)) {
						tasks.delete(id);
						markDirty();
					}
				}
			});
			this.host.broadcastMemberContexts(false);
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join("、");
			return {
				ok: true,
				message: [
					`已解散「${department}」，${list} 一起暂离（停掉在跑的活${cancelled ? `，取消 ${cancelled} 条任务` : ""}）`,
					`归档：${archive}`,
					`${Math.round(RECALL_WINDOW_MS / 60000)} 分钟内可整部门召回：/steward recall --dept ${department}；逾期自动离职。`,
				].join("\n"),
				archive,
			};
		}).catch((error: Error) => ({ ok: false, message: error.message }));
	}

	async recall(target: string, options: { department?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
		this.host.reload();
		const expired = expireRecalls(this.host.team);
		if (expired.length > 0) this.host.save();
		const wanted = options.department
			? recallsOf(this.host.team).filter((entry) => (entry.member.department ?? "") === target)
			: recallsOf(this.host.team).filter((entry) => entry.name === target || entry.member.codename === target);
		if (wanted.length === 0) {
			const why = expired.length > 0 ? `（${expired.map((e) => e.name).join("、")} 的 ${Math.round(RECALL_WINDOW_MS / 60000)} 分钟窗口已过，已自动离职）` : "";
			return { ok: false, message: `没有可召回的成员「${target}」${why}` };
		}
		const active = Object.keys(this.host.team.members).length;
		if (active + wanted.length > this.host.config.maxTeamSize) {
			return { ok: false, message: `召回会超过在岗硬上限 ${this.host.config.maxTeamSize}（现在 ${active}，要召回 ${wanted.length}）` };
		}
		const restored: Member[] = [];
		if (options.department) {
			const names = [...new Set(wanted.map((entry) => entry.member.department ?? "").filter(Boolean))];
			for (const name of names) {
				reviveDepartment(this.host.team, name);
				if (!this.host.team.departments.some((dept) => dept.name === name)) {
					this.host.team.departments.push({ name, manager: "", members: [] });
				}
			}
		}
		const ordered = [...wanted].sort((a, b) => Number(b.member.role === "manager") - Number(a.member.role === "manager"));
		for (const entry of ordered) {
			try {
				restored.push(restoreMember(this.host.team, entry));
			} catch (error) {
				return { ok: false, message: (error as Error).message };
			}
		}
		// 恢复当轮与重启后必须绑同一个会话文件：`restoreMember()` 原样继承召回条目里 fire 那一刻的
		// sessionFile（旧扁平布局），而重启走 `loadTeam()` → `normalizeSessionFiles()` 按现在的花名册重算
		// 归属。这里不先按同一判定重算一次，恢复当轮写的历史就落在旧扁平文件里，重启后却指向分目录。
		// 只调既有判定（9155e4e 定死的口径），不搬旧文件、不猜归属。
		for (const member of restored) {
			member.sessionFile = memberSessionFile(this.host.paths, this.host.team, member.name, member.generation ?? 1, member.sessionFile || undefined);
		}
		this.host.save();
		for (const member of restored) {
			this.host.wire(member);
			this.host.tracker.markAlive(member.name);
			this.host.tracker.hydrateMember(member);
		}
		if (restored.length > 0) {
			this.host.emitViz({ kind: "roster_event", action: "recalled", names: restored.map((m) => m.name) });
			this.host.broadcastMemberContexts(false);
		}
		this.host.onChange();
		const who = restored.map((m) => `${m.codename}(${m.name})`).join("、");
		const direct = restored.filter((m) => !m.department).map((m) => m.codename);
		const depts = [...new Set(restored.map((m) => m.department).filter(Boolean))] as string[];
		const hints: string[] = [];
		for (const name of depts) {
			const dept = this.host.team.departments.find((d) => d.name === name);
			if (dept && !dept.manager) hints.push(`「${name}」还没有部长：/steward dept lead ${name} <成员>`);
		}
		const head =
			direct.length > 0
				? `已召回 ${who}（原代号、原会话；原部门未恢复，现在直属 boss）`
				: `已召回 ${who}（恢复原部门、原代号、原会话）`;
		for (const member of restored) {
			if (member.role !== "manager" || !member.department) continue;
			const dept = this.host.team.departments.find((d) => d.name === member.department);
			if (!dept || dept.manager !== member.name) continue;
			const delivered = await this.deliverHandover(dept.name);
			const summary = this.handoverSummary(dept.name, delivered);
			if (summary) hints.push(`「${dept.name}」${summary}`);
		}
		return { ok: true, message: [head, ...hints].join("\n") };
	}
}
