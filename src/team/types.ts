/**
 * Role of a team member.
 *
 * - `boss`     — 前台会话本身，唯一对用户负责的人
 * - `manager`  — 部门主管：收 boss 的活，拆给本部门成员，向上汇报
 * - `worker`   — 干活的人
 * - `reviewer` — 只读 + 跑测试的审查者，不能改文件
 * - `planner`  — 只读出计划的人，可越级上报 boss
 */
export type Role = "boss" | "manager" | "worker" | "reviewer" | "planner";

/**
 * Lifecycle state of a member.
 *
 * - `idle`    — hired, no active run
 * - `running` — active run, tokens or tool output flowing
 * - `waiting` — active run, blocked on a human approval
 * - `stuck`   — active run, silent past the stall threshold
 * - `interrupted` — a previous process died with the run unfinished; nothing is
 *                   running now, so it must not be reported as stuck (report M3)
 * - `dead`    — process/session gone without a clean finish
 */
export type MemberState = "idle" | "running" | "waiting" | "stuck" | "interrupted" | "dead";

export interface Member {
	/** Stable ASCII id; also the on-disk file stem. Never changes once hired. */
	name: string;
	/** Human-facing name the user and boss actually say out loud. */
	codename: string;
	role: Role;
	department: string;
	hiredAt: string;
	/** Session file that carries this member's transcript across runs. */
	sessionFile: string;
	/**
	 * 这个「名字」第几次被招进来（报告 H3）。
	 *
	 * 名字是 id，可以被重招；会话不能被继承。代次用来把旧会话的事件挡在新成员之外：
	 * 前台按 (name, generation) 分区，rack 的 spawn 命令也带上它。
	 */
	generation: number;
	/** Rack process currently hosting this member, if any. */
	rack?: string;
	/** 累计用量与费用（rack 每轮结束上报，落盘到 team.json）。 */
	usage?: MemberUsage;
	cost?: MemberCost;
}

export interface Department {
	name: string;
	/** Member name of the department head. */
	manager: string;
	members: string[];
}

export interface Team {
	version: 1;
	createdAt: string;
	/** Absolute path of the project root this team belongs to. */
	root: string;
	departments: Department[];
	members: Record<string, Member>;
	/**
	 * 写盘版本号：每次 save 成功 +1（报告 M6）。
	 *
	 * 前台与 rack 两侧都会改花名册（boss 写 usage/cost，manager 走派活链路），
	 * 没有版本号时「后写覆盖先写」会把对方的改动整片抹掉（用量/成员都可能丢）。
	 */
	revision?: number;
	/**
	 * 墓碑：被解雇的名字 → 解雇时间（报告 M6/M7）。
	 *
	 * 合并花名册时「并集」会把磁盘上的旧成员捞回来（那正是 M6 想要的：
	 * 别人刚招的人不能丢），所以解雇必须显式留一个墓碑，否则刚开掉的人会复活。
	 */
	tombstones?: Record<string, number>;
	/** 已被解雇的名字 → 用过几次（重招时据此算新代次，见 team.ts fireMember）。 */
	retired?: Record<string, number>;
	/** 暂离（解雇）留的召回窗口：整份成员快照 + 截止点，30 分钟内可以召回。 */
	recalls?: RecallEntry[];
	/**
	 * 被召回过的名字 → 召回时间。
	 *
	 * 存在的唯一理由：墓碑（`tombstones`）是「这个人被开除过」的永久痕迹，而合并写会
	 * 对**磁盘上所有墓碑**执行删除。召回若只是从内存里删掉墓碑，下一次落盘时磁盘那份
	 * 又会把人删掉（单测实测：召回成功、刷新后不见）。所以召回记一笔「他回来过」，
	 * 合并时以它为准把墓碑让位。
	 */
	revived?: Record<string, number>;
	/**
	 * 已经正式离职（召回窗口过了）的名字 → 时间。
	 *
	 * 暂离表也走合并写，只从内存里删一条会在这轮落盘时被磁盘那份并回来
	 * （「过期已清」却仍可召回）。所以过期要显式记一笔，合并时据此过滤。
	 */
	archived?: Record<string, number>;
	/**
	 * 已解散的部门名 → 时间。
	 *
	 * 部门表同样是并集合并：解散只从内存删，落盘时磁盘上那份会回来，
	 * 于是「已解散」的部门里又出现了成员。显式记一笔，合并时据它过滤。
	 */
	dissolvedDep?: Record<string, number>;
}

/**
 * 暂离记录。
 *
 * 「解雇」在产品上等于**暂离**：人从花名册上下来、活停了，但身份和会话还留着，
 * 30 分钟内 boss 可以召回（还回原部门、原代号、原会话）；逾期就真的离职，
 * 只剩历史报告与交接文件可查。
 *
 * 为什么把整份 `Member` 快照存下来而不是只存名字：召回要恢复的是同一个人的
 * 身份（codename / role / department / generation / sessionFile），只留名字的话
 * 召回等于重新招一个人，他会继承不到自己的会话，也就等于换了个人。
 */
export interface RecallEntry {
	/** 暂离的成员名（也是解雇时的名字）。 */
	name: string;
	/** 完整的成员快照：召回时原样放回花名册。 */
	member: Member;
	/** 解雇（暂离）时间。 */
	firedAt: number;
	/** 召回截止点（毫秒），默认 firedAt + 30 分钟；过期即自动离职。 */
	deadline: number;
	/** 为什么走：个人解雇 / 部门解散。 */
	reason: "fire" | "suspend";
	/** 部门解散时记下原部门，整部门召回要用它。 */
	department?: string;
}

export interface MemberStatus {
	name: string;
	state: MemberState;
	/** Epoch ms of the last observed token or tool event. */
	lastEventAt: number;
	/** Epoch ms when the current run started. */
	runStartedAt?: number;
	/**
	 * 内存里的「人话」当前动作，例如 `bash pnpm test`（**不落盘、不进注入块**）。
	 *
	 * 报告 M13：工具参数里可能有密钥（`export TOKEN=…`），写进 status json
	 * 或塞进给模型的注入块都是泄漏面，所以持久化只留 `currentToolName`。
	 */
	currentTool?: string;
	/** 落盘/注入用的工具名（`bash`、`edit` …），不含参数。 */
	currentToolName?: string;
	/** 聚焦日志正在输出的这一句。 */
	lastText?: string;
	/** 面板预览的连续文本。start 是裁剪前的 UTF-16 偏移，原文只留内存。 */
	preview?: { text: string; start: number };
	/**
	 * 最近几条输出（含正在写的这一句），新的在后面。
	 *
	 * 虚影只够看一句话；切到某个成员时要看「他刚才说了什么、现在在说什么」，
	 * 所以另存一小段滚动缓冲。上限 `FOCUS_LOG_MAX` 条 / 每条 `GHOST_TEXT_MAX` 字。
	 */
	recent?: string[];
	/** 正在写（true）还是上一句已经写完（false）。写完的句子只显示、不再往上拼。 */
	streaming?: boolean;
	taskId?: string;
	/** Set when state is `stuck` or `dead`. */
	note?: string;
}

/** 一个成员的累计用量（由 rack 从 session stats 读出）。 */
export interface MemberUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

/**
 * 一个成员的累计费用。
 *
 * pi 的 `getSessionStats().cost` 是一个美元数（不是分项对象），所以这里也只存一个数。
 * v0.3 之前误写成 `{input,output,…}` 对象，导致写进 team.json 的全是 0。
 */
export type MemberCost = number;

/** 零值，用作累计起点。 */
export const ZERO_USAGE: MemberUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
export const ZERO_COST: MemberCost = 0;

export interface StewardConfig {
	/** Sessions hosted per rack process. */
	rackSize: number;
	/** Hard cap on total team size. */
	maxTeamSize: number;
	/** Fractional growth that always needs approval, e.g. 0.3 for +30%. */
	growthApprovalThreshold: number;
	/** Absolute size above which hiring needs approval. */
	absoluteApprovalThreshold: number;
	/** Approval prompt timeout in ms; on expiry the boss may self-approve small growth. */
	approvalTimeoutMs: number;
	/** A run with no events for this long and no active tool is considered stuck. */
	stallTimeoutMs: number;
	/**
	 * 成员回执回到 boss 会话的方式。
	 *
	 * - `steer`（默认）—— 立即插进当前回合：boss 正在干活时也能当场看到「某某回来了」，
	 *   不必等这一轮跑完。代价是可能打断 boss 正在写的长回复。
	 * - `queue` —— 等这一轮结束再给 boss（pi 的 followUp 语义），回复完整但反馈慢。
	 */
	bossDelivery: BossDelivery;
}

/** 回执投递方式。 */
export type BossDelivery = "steer" | "queue";

export const DEFAULT_CONFIG: StewardConfig = {
	rackSize: 6,
	maxTeamSize: 30,
	growthApprovalThreshold: 0.3,
	absoluteApprovalThreshold: 8,
	approvalTimeoutMs: 300_000,
	stallTimeoutMs: 120_000,
	bossDelivery: "steer",
};
