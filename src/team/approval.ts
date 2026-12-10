import { existsSync, readFileSync } from "node:fs";
import type { StewardPaths } from "../project/paths.js";
import { evaluateHire } from "./hire.js";
import { ProjectBusyError, withStateLock } from "../project/lock.js";
import { loadTeam, writeJsonAtomic } from "./team.js";
import { isThinkingLevel, type Role, type StewardConfig, type ThinkingLevel } from "./types.js";

/** 审批申请的状态。`pending` 可以一直挂着（无时限），另两个是终态。 */
export type ApprovalStatus = "pending" | "approved" | "rejected";

/** 申请里的一条拟聘成员：够用来入册，也够在审批框里说清是谁。 */
export interface HireRequestMember {
	name: string;
	codename?: string;
	role: Role;
	department: string;
	/** 可选：新建嵌套子部门时的上级部门名（按部门整建制招募时携带）。 */
	parentDepartment?: string;
	persona?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** 可选：克隆来源（`"boss"` 或已有成员稳定 `name`），仅继承清洗后的只读调研与近期结论。 */
	cloneFrom?: string;
	/** 可选：超 50k token 触发 Pi 压缩时的聚焦方向提示。 */
	cloneFocus?: string;
}

export interface HireApplicant {
	name: string;
	generation: number;
	department: string;
}

/** 首批组队或扩编的审批申请。先落盘，用户可以当场决定或暂缓。 */
export interface HireRequest {
	/** 新申请入册时记录批次 ID。旧申请用名单和入职时间对账。 */
	version?: 1;
	id: string;
	kind: "hire";
	status: ApprovalStatus;
	requestedAt: number;
	/** 为什么需要审批（阈值判定原文，英文），给人看。 */
	reason: string;
	/** 同一阈值的 zh 原文，供审批面板按语种取用（旧申请无此字段时回落 `reason`）。 */
	reasonZh?: string;
	/** 是否首批（团队为空）。首批一律要审批，且没有超时。 */
	first: boolean;
	members: HireRequestMember[];
	/** 主管发起的申请在批准时需复核身份与任职。 */
	applicant?: HireApplicant;
	decidedAt?: number;
	/** 谁处理的：用户明确批准 / 用户拒绝 / 落地时复核失败（容量、重名）。 */
	decidedBy?: "user" | "recheck";
	/** 附注：拒绝理由、复核失败原因。 */
	note?: string;
}

const APPROVAL_KINDS = new Set(["hire"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMember(raw: unknown): HireRequestMember | undefined {
	if (!isRecord(raw)) return undefined;
	const name = typeof raw.name === "string" ? raw.name : "";
	if (!name) return undefined;
	const role = typeof raw.role === "string" ? (raw.role as Role) : "worker";
	return {
		name,
		...(typeof raw.codename === "string" && raw.codename ? { codename: raw.codename } : {}),
		role,
		// 缺部门 = 直属 boss（空串）。这里不能填 "general"：那个兜底部门已经退役，
		// 填它会让批准时被 `assertDepartmentName()` 当非法部门名整批拒掉。
		department: typeof raw.department === "string" ? raw.department.trim() : "",
		...(typeof raw.parentDepartment === "string" && raw.parentDepartment.trim()
			? { parentDepartment: raw.parentDepartment.trim() }
			: {}),
		...(typeof raw.persona === "string" && raw.persona ? { persona: raw.persona } : {}),
		...(typeof raw.model === "string" && raw.model.trim() ? { model: raw.model.trim() } : {}),
		...(isThinkingLevel(raw.thinkingLevel) ? { thinkingLevel: raw.thinkingLevel } : {}),
		...(typeof raw.cloneFrom === "string" && raw.cloneFrom.trim() ? { cloneFrom: raw.cloneFrom.trim() } : {}),
		...(typeof raw.cloneFocus === "string" && raw.cloneFocus.trim() ? { cloneFocus: raw.cloneFocus.trim() } : {}),
	};
}

/** 把磁盘上那份读回来；坏文件当成「没有申请」，不该拦住整个扩展启动。 */
export function parseApproval(raw: unknown): HireRequest | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.kind !== "string" || !APPROVAL_KINDS.has(raw.kind)) return undefined;
	const status = raw.status;
	if (status !== "pending" && status !== "approved" && status !== "rejected") return undefined;
	const decidedAt = typeof raw.decidedAt === "number" && Number.isFinite(raw.decidedAt) ? raw.decidedAt : undefined;
	if (status === "approved" && decidedAt === undefined) return undefined;
	if (!Array.isArray(raw.members)) return undefined;
	const members = raw.members.map(parseMember).filter((m): m is HireRequestMember => Boolean(m));
	if (members.length === 0) return undefined;
	const applicant = raw.applicant;
	if (applicant !== undefined && (!isRecord(applicant) || typeof applicant.name !== "string"
		|| typeof applicant.generation !== "number" || typeof applicant.department !== "string")) return undefined;
	const id = typeof raw.id === "string" && raw.id ? raw.id : `hire-${raw.requestedAt ?? Date.now()}`;
	return {
		...(raw.version === 1 ? { version: 1 as const } : {}),
		id,
		kind: "hire",
		status,
		requestedAt: typeof raw.requestedAt === "number" ? raw.requestedAt : Date.now(),
		reason: typeof raw.reason === "string" ? raw.reason : "",
		...(typeof raw.reasonZh === "string" ? { reasonZh: raw.reasonZh } : {}),
		first: raw.first === true,
		members,
		...(applicant ? { applicant: applicant as unknown as HireApplicant } : {}),
		...(decidedAt !== undefined ? { decidedAt } : {}),
		...(raw.decidedBy === "user" || raw.decidedBy === "recheck" ? { decidedBy: raw.decidedBy } : {}),
		...(typeof raw.note === "string" && raw.note ? { note: raw.note } : {}),
	};
}

/** 读审批申请（不存在或损坏 → undefined）。 */
export function loadApproval(paths: StewardPaths): HireRequest | undefined {
	if (!existsSync(paths.approval)) return undefined;
	try {
		return parseApproval(JSON.parse(readFileSync(paths.approval, "utf8")));
	} catch {
		return undefined;
	}
}

/** 写审批申请（原子写：读的人不会看到半个 JSON）。 */
export function saveApproval(paths: StewardPaths, request: HireRequest): string {
	writeJsonAtomic(paths.approval, request);
	return paths.approval;
}

/** 修复花名册已提交、审批仍待处理的状态。 */
export function reconcileApproval(paths: StewardPaths, config: StewardConfig): HireRequest | undefined {
	const current = loadApproval(paths);
	if (current?.status !== "pending") return current;
	try {
		return withStateLock(paths, () => {
			const request = loadApproval(paths);
			if (request?.status !== "pending") return request;
			const team = loadTeam(paths);
			const admitted = request.members.every((entry) => {
				const member = team.members[entry.name];
				if (!member) return false;
				if (request.version === 1) return member.hireRequestId === request.id;
				// 旧版本没有批次 ID，但成员若带着别的批次号（新代码批准时都会写）就是以别处重入册的同名成员，
				// 不能拿「入职时间晚于申请」把它算进本批，否则会误判本批已入册并自动 approved（还会删掉它的复核副本）。
				if (typeof member.hireRequestId === "string") return member.hireRequestId === request.id;
				// 升级前的旧名册没有批次号；姓名 + 入职时间是与本批的唯一稳定证据。
				// codename/role/部门在入册后本来就可能调整，不能再拿它们判「没入册」而永久卡住申请。
				return Date.parse(member.hiredAt) >= request.requestedAt;
			});
			if (admitted) {
				// 恢复批准时按这批入册前的名单复核，排除本批成员。
				for (const entry of request.members) delete team.members[entry.name];
			}
			const first = isEmptyTeam(Object.keys(team.members).length);
			const verdict = evaluateHire(team, config, request.members.length);
			// 无论首批标记是否变，都补齐 zh 对位，让审批面板在 zh 界面能取到中文原文。
			const refreshed = first === request.first && request.reasonZh === verdict.reasonZh
				? request
				: { ...request, first, reason: verdict.reason, reasonZh: verdict.reasonZh };
			if (!admitted) return refreshed;
			const approved: HireRequest = { ...refreshed, status: "approved", decidedAt: Date.now(), decidedBy: "user" };
			saveApproval(paths, approved);
			return approved;
		});
	} catch (error) {
		if (error instanceof ProjectBusyError) return loadApproval(paths);
		throw error;
	}
}

/** 团队是否还一个人都没有（= 首批）。 */
export function isEmptyTeam(memberCount: number): boolean {
	return memberCount === 0;
}

/**
 * 首批门禁文案：团队为空且还没获批时，除只读调研与处理审批之外一概拦下。
 *
 * 为什么不许在等审批时先动手：计划里写的就是「先组队再执行」，
 * 而模型的默认冲动是先干起来再说；拦不住就等于审批形同虚设。
 */
export function firstBatchNotice(): string {
	return [
		"The team is not formed yet: first members need user approval. A pending request opens the approval panel automatically; reopen it with /steward status.",
		"What you can do meanwhile: read-only research, keep the root task plan up to date, and wait for the user to handle the approval; do not edit files, do not assign work to members, and do not close the root task early.",
	].join("\n");
}

/** 申请的一句话摘要（面板、notify、日志共用）。 */
export function describeRequest(request: HireRequest): string {
	const who = request.members.map((m) => (m.codename ? `${m.name}（${m.codename}）` : m.name)).join("、");
	const head = request.first ? "首批" : "扩张";
	return `${head}雇佣申请 ${request.id}：${who}${request.reason ? ` · ${request.reason}` : ""}`;
}
