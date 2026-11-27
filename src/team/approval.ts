import { existsSync, readFileSync } from "node:fs";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "./team.js";
import type { Role } from "./types.js";

/** 审批申请的状态。`pending` 可以一直挂着（无时限），另两个是终态。 */
export type ApprovalStatus = "pending" | "approved" | "rejected";

/** 申请里的一条拟聘成员：够用来入册，也够在审批框里说清是谁。 */
export interface HireRequestMember {
	name: string;
	codename?: string;
	role: Role;
	department: string;
	persona?: string;
}

/**
 * 一份待批准的首次组队申请。
 *
 * 为什么落盘而不是弹框：首次组队是「用户拍板」的事，而弹框有三个毛病——
 * ① 有超时（默认 300s），人不在电脑前就变成默认拒绝；
 * ② 只活在当前进程，Pi 一重启就没了，用户回来时无从批准；
 * ③ 同一个框只能表达「是/否」，看不到申请理由与名单全貌。
 *
 * 现在申请写到 `.pi/steward/approval.json`：等多久都行，切会话/重启都还在，
 * `/steward approve` 才入册。
 */
export interface HireRequest {
	id: string;
	kind: "hire";
	status: ApprovalStatus;
	requestedAt: number;
	/** 为什么需要审批（阈值判定原文），给人看。 */
	reason: string;
	/** 是否首批（团队为空）。首批一律要审批，且没有超时。 */
	first: boolean;
	members: HireRequestMember[];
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
		...(typeof raw.persona === "string" && raw.persona ? { persona: raw.persona } : {}),
	};
}

/** 把磁盘上那份读回来；坏文件当成「没有申请」，不该拦住整个扩展启动。 */
export function parseApproval(raw: unknown): HireRequest | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.kind !== "string" || !APPROVAL_KINDS.has(raw.kind)) return undefined;
	const status = raw.status;
	if (status !== "pending" && status !== "approved" && status !== "rejected") return undefined;
	if (!Array.isArray(raw.members)) return undefined;
	const members = raw.members.map(parseMember).filter((m): m is HireRequestMember => Boolean(m));
	if (members.length === 0) return undefined;
	const id = typeof raw.id === "string" && raw.id ? raw.id : `hire-${raw.requestedAt ?? Date.now()}`;
	return {
		id,
		kind: "hire",
		status,
		requestedAt: typeof raw.requestedAt === "number" ? raw.requestedAt : Date.now(),
		reason: typeof raw.reason === "string" ? raw.reason : "",
		first: raw.first === true,
		members,
		...(typeof raw.decidedAt === "number" ? { decidedAt: raw.decidedAt } : {}),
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
		"团队还没组建：首批成员的雇佣申请在等用户批准（`/steward approve` 通过，`/steward reject` 拒绝）。",
		"现在可以做的：只读调研、修订并重交编制计划（propose_plan）、等用户处理审批；不要实施计划、不要派活、不要调 finish。",
	].join("\n");
}

/** 申请的一句话摘要（面板、notify、日志共用）。 */
export function describeRequest(request: HireRequest): string {
	const who = request.members.map((m) => (m.codename ? `${m.name}（${m.codename}）` : m.name)).join("、");
	const head = request.first ? "首批" : "扩张";
	return `${head}雇佣申请 ${request.id}：${who}${request.reason ? ` · ${request.reason}` : ""}`;
}
