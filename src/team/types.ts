import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "../rack/model-spec.js";

export { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel };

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

/** 可在 rack 中运行的非 boss 角色。 */
export type MemberRole = Exclude<Role, "boss">;

/** 主管可以为本部门招募的岗位。 */
export function isStaffRole(role: unknown): role is Exclude<Role, "boss" | "manager"> {
	return role === "worker" || role === "reviewer" || role === "planner";
}

/**
 * Lifecycle state of a member.
 *
 * - `idle`    — hired, no active run
 * - `running` — active run, tokens or tool output flowing
 * - `waiting` — model idle until a message arrives or the wait expires
 * - `stuck`   — active run, silent past the stall threshold
 * - `interrupted` — a previous process died with the run unfinished; nothing is
 *                   running now, so it must not be reported as stuck (report M3)
 * - `dead`    — process/session gone without a clean finish
 * - `stopped` — the user asked this member's session to stop (`/steward stop`);
 *               the session is gone on purpose, so `/reload` must not rebuild it
 */
export type MemberState = "idle" | "running" | "waiting" | "stuck" | "interrupted" | "dead" | "stopped";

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
	/** 已批准的雇佣批次，用来对账花名册和审批文件。 */
	hireRequestId?: string;
	/** Rack process currently hosting this member, if any. */
	rack?: string;
	/** 可选：该成员专属模型（覆盖 config.roleModels 与 Pi 默认；支持 `provider/id` 或 `id:thinking`）。 */
	model?: string;
	/** 可选：该成员专属思考强度（覆盖 config.roleThinking 与 Pi 默认）。 */
	thinkingLevel?: ThinkingLevel;
	/** 累计用量与费用（rack 每轮结束后实时上报，落盘到 team.json）。 */
	usage?: MemberUsage;
	cost?: MemberCost;
	/** 当前成员会话已计入 `usage`/`cost` 的水位线，避免跨 reload 重复计数或会话重置丢计数。 */
	usageWatermark?: { usage: MemberUsage; cost: MemberCost };
	/** 历史累计活跃运行时长（毫秒，跨重启/reload/pause 持续留存）。 */
	totalActiveMs?: number;
}

export interface Department {
	name: string;
	/** Member name of the department head. */
	manager: string;
	members: string[];
	/** Optional parent department name (empty/undefined = L1 department directly under boss). */
	parent?: string;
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
	/** 最近一次召回的时间，再次暂离或新一代入职时撤销。 */
	revived?: Record<string, number>;
	/** 召回窗口届满后正式离职的时间。 */
	archived?: Record<string, number>;
	/**
	 * 已解散的部门名 → 时间。
	 *
	 * 部门表同样是并集合并：解散只从内存删，落盘时磁盘上那份会回来，
	 * 于是「已解散」的部门里又出现了成员。显式记一笔，合并时据它过滤。
	 */
	dissolvedDep?: Record<string, number>;
	/** 前台 boss 跨会话/跨 reload 累计用量与费用。 */
	bossUsage?: MemberUsage;
	bossCost?: MemberCost;
	/** 前台 boss 当前会话已计入累计的水位线。 */
	bossSession?: { id: string; usage: MemberUsage; cost: MemberCost };
	/** 前台 boss 各会话的水位线（按真实 sessionId 分账，回访只补增量）。 */
	bossSessions?: Record<string, { id: string; usage: MemberUsage; cost: MemberCost }>;
	/** 前台 boss 历史累计活跃运行时长（毫秒，跨重启/reload/pause 持续留存）。 */
	bossActiveMs?: number;
	/** 前台 boss 最近一次活跃或结算时间戳（epoch ms），重启后空闲计时不归零。 */
	bossLastEventAt?: number;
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
	/** 本次未结单任务在暂停/重启前已累计的活跃时长（毫秒，续跑时接着计时，结单后清零）。 */
	priorRunMs?: number;
	/** 成员历史累计活跃运行时长（毫秒，跨重启/reload/pause 持久化）。 */
	totalActiveMs?: number;
	/**
	 * 内存里的「人话」当前动作，例如 `bash pnpm test`（**不落盘、不进注入块**）。
	 *
	 * 报告 M13：工具参数里可能有密钥（`export TOKEN=…`），写进 status json
	 * 或塞进给模型的注入块都是泄漏面，所以持久化只留 `currentToolName`。
	 */
	currentTool?: string;
	/** 落盘/注入用的工具名（`bash`、`edit` …），不含参数。 */
	currentToolName?: string;
	/** 聚焦日志中尚未换行的原文，只留内存。 */
	lastText?: string;
	/** 面板预览的连续文本。start 是裁剪前的 UTF-16 偏移，settledEnd 为已静止偏移（回填历史用），原文只留内存。 */
	preview?: { text: string; start: number; settledEnd?: number };
	/** 聚焦日志中已经完成的原文行，含空行，新的在后面，只留内存。 */
	recent?: string[];
	taskId?: string;
	/** M13 安全落盘：个人执行计划已完成步数（纯数字）。 */
	planDone?: number;
	/** M13 安全落盘：个人执行计划总步数（纯数字）。 */
	planTotal?: number;
	/** 仅留内存展示：当前正在推进的计划步骤标题（落盘时由 redactStatus 剥离）。 */
	planCurrent?: string;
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

/**
 * 逐项取两次用量快照的最大值。
 *
 * 会话水位线只能进不能退：前台统计偶发回退（重载、切树）后再增长时，
 * 按最大值推进才不会把已经计过的量再补一遍。
 */
export function maxUsage(a: MemberUsage | undefined, b: MemberUsage | undefined): MemberUsage {
	return {
		input: Math.max(a?.input ?? 0, b?.input ?? 0),
		output: Math.max(a?.output ?? 0, b?.output ?? 0),
		cacheRead: Math.max(a?.cacheRead ?? 0, b?.cacheRead ?? 0),
		cacheWrite: Math.max(a?.cacheWrite ?? 0, b?.cacheWrite ?? 0),
		total: Math.max(a?.total ?? 0, b?.total ?? 0),
	};
}

export interface StewardConfig {
	/** Project primary language for Steward UI/settings (`"en"` default, `"zh"` supported). */
	language: StewardLanguage;
	/** Sessions hosted per rack process. */
	rackSize: number;
	/** Hard cap on total team size. */
	maxTeamSize: number;
	/** Maximum nested department depth (default 2: boss -> L1 dept -> L2 sub-dept -> staff, 3 management tiers). */
	maxDepartmentDepth: number;
	/** Direct-report count that triggers soft reminders to organize into departments (default 7; 0 = Off). */
	directSpanRemindThreshold: number;
	/** Minimum resulting team size at which expansion batches are subject to growth approval (default 10; < threshold auto-approved). */
	hireApprovalMinSize: number;
	/** Fractional growth requiring approval when the resulting team reaches hireApprovalMinSize (ceil(current * ratio)). */
	growthApprovalThreshold: number;
	/** Legacy compatibility field retained for config parsing; expansion approval follows hireApprovalMinSize + growthApprovalThreshold. */
	absoluteApprovalThreshold: number;
	/** A run with no events for this long and no active tool is considered stuck. */
	stallTimeoutMs: number;
	/**
	 * 无活动续期超时（毫秒，默认 15 分钟，`0` 表示关闭）。
	 *
	 * 只要成员持续产生事件（流式吐字、工具起止、模型请求），计时器会自动续期，
	 * 避免正在工作的长任务被误杀；连续这么久没有任何新事件时触发超时并中止后台会话。
	 */
	taskTimeoutMs: number;
	/**
	 * 可选的单任务总活跃时长硬上限（毫秒，默认 `0` 表示不限制，`waiting` 期间暂停计时）。
	 * 适合无人值守场景防止死循环无限消耗；触发时同样会中止后台会话。
	 */
	maxTaskDurationMs: number;
	/**
	 * 成员回执回到 boss 会话的方式。
	 *
	 * - `auto`（默认）—— 分级投递：正常完工走 `queue`（等这一轮结束再给，不打断思考），
	 *   任务失败、卡死告警与硬阻塞 `report` 走 `steer`（立即插进当前回合）。
	 * - `steer` —— 全部立即插进当前回合。
	 * - `queue` —— 全部等这一轮结束再给 boss（pi 的 followUp 语义）。
	 */
	bossDelivery: BossDelivery;
	/** 按角色配置的默认模型（如 `{ worker: "openai/gpt-5-mini", reviewer: "anthropic/claude-opus-4-5" }`）。 */
	roleModels?: Partial<Record<MemberRole, string>>;
	/** 按角色配置的默认思考强度（如 `{ worker: "low", planner: "high" }`）。 */
	roleThinking?: Partial<Record<MemberRole, ThinkingLevel>>;
	/** 按部门层级（`"1"` = 一级部长、`"2"` = 二级部长…）单独配置的默认模型；未配层级默认继承直属上级模型。 */
	managerModels?: Record<string, string>;
	/** 按部门层级（`"1"` = 一级部长、`"2"` = 二级部长…）单独配置的默认思考强度；未配层级默认继承直属上级。 */
	managerThinking?: Record<string, ThinkingLevel>;
	/** 是否为 boss 与全体成员启用 Pi 的 codemode 批量脚本工具（默认 true，设为 false 可关闭）。 */
	codemode: boolean;
	/** 是否为只读角色（reviewer）的 bash 启用 Linux bubblewrap 只读沙箱（默认 true；不可用时退回角色约定）。 */
	readonlySandbox: boolean;
	/** 克隆雇佣（cloneFrom）与角色切换历史蒸馏的直接内联 token 上限（默认 50000；超出后走 Pi 压缩摘要）。 */
	cloneInlineTokenLimit: number;
	/** 员工会话上下文压缩配置（是否引入用户已安装的 billion-context 扩展及 Pi 原生压缩触发上限）。 */
	memberCompaction: MemberCompactionConfig;
	/** 可视化视图 `/steward view` 的可选配置。 */
	view?: {
		/** 动效开关：`off` 时箭头不飞行，直接整条出现 1 秒后消失。 */
		motion?: "on" | "off";
		/** 强制纯 ASCII 符号，兼容字体不全的终端。 */
		ascii?: boolean;
	};
}

/** 员工会话的上下文压缩策略（不影响前台 boss）。 */
export interface MemberCompactionConfig {
	/**
	 * 员工会话是否引入用户已安装的 `billion-context`（bili）扩展。
	 * - `true`（默认）：用户已安装时自动引入，未安装则不引入；
	 * - `false`：即使宿主已安装 `billion-context`，员工会话也排除该扩展及其工具，由 Pi 原生压缩接管。
	 */
	bili: boolean;
	/**
	 * Pi 原生自动压缩触发比例上限（`0.1`～`0.99`，默认 `0.7` 即 70% 上下文窗口触发压缩；设为 `0` 表示关闭比例上限、完全沿用 Pi 默认配置）。
	 */
	triggerRatio: number;
	/**
	 * 可选的 Pi 原生自动压缩绝对 token 上限（如 `140000` 可防止 1M 窗口模型 70% 仍高达 700k；未设或 `0` 表示仅按比例与 Pi 默认配置触发）。
	 */
	maxTokens?: number;
}

/** 主体语言选项（默认 `"en"`，保留完整中文 `"zh"` 切换）。 */
export type StewardLanguage = "en" | "zh";

/** 回执投递方式。 */
export type BossDelivery = "auto" | "steer" | "queue";

export const DEFAULT_CONFIG: StewardConfig = {
	language: "en",
	rackSize: 6,
	maxTeamSize: 30,
	maxDepartmentDepth: 2,
	directSpanRemindThreshold: 7,
	hireApprovalMinSize: 10,
	growthApprovalThreshold: 0.3,
	absoluteApprovalThreshold: 9,
	stallTimeoutMs: 120_000,
	taskTimeoutMs: 15 * 60_000,
	maxTaskDurationMs: 0,
	bossDelivery: "auto",
	codemode: true,
	readonlySandbox: true,
	cloneInlineTokenLimit: 50_000,
	memberCompaction: {
		bili: true,
		triggerRatio: 0.7,
	},
};
