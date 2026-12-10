import type { MemberState, MemberUsage, Role } from "../../team/types.js";
import type { InFlightTaskRecord, TaskHistoryRecord } from "../../workflow/task-history.js";
import type { TaskPlanSnapshot } from "../../workflow/task-plan.js";
import type { StewardLanguage } from "./text.js";

/** 可视化视图配置（位于 config.json 的 `view` 字段）。 */
export interface ViewConfig {
	/** 动效开关：off 时箭头不飞行，直接整条出现 1 秒后消失。 */
	motion?: "on" | "off";
	/** 强制使用纯 ASCII 符号，兼容字体不全的终端。 */
	ascii?: boolean;
	/** 界面语言（来自 `config.json` 的 `language`）；缺省 en。 */
	language?: StewardLanguage;
}

export type ViewMessageKind =
	| "user"
	| "assign"
	| "talk"
	| "finish"
	| "receipt"
	| "report"
	| "escalate"
	| "note"
	| "handover"
	| "roster"
	| "system";

export interface ViewMessage {
	id: string;
	ts: number;
	/** 发送方标识：`"user" | "boss" | "system" | member.name | "dept:<name>"`。 */
	from: string;
	fromLabel: string;
	/** 接收方标识：`"boss" | "system" | member.name`。 */
	to: string;
	toLabel: string;
	kind: ViewMessageKind;
	/** 回执成败标记；非回执省略。 */
	ok?: boolean;
	taskId?: string;
	/** 已脱敏与裁切的单行摘要。 */
	summary: string;
	/** 卡片覆盖气泡与 `r` 键重放保留的扩展单行摘要（仅长于 `summary` 时写入）。 */
	detail?: string;
	department?: string;
}

/** 运行时向可视化层发出的事件（runtime 不依赖 UI，仅通过可选回调推送）。 */
export type VizEvent =
	| {
			kind: "message";
			from: string;
			fromLabel?: string;
			to: string;
			toLabel?: string;
			messageKind: ViewMessageKind;
			ok?: boolean;
			taskId?: string;
			summary: string;
			department?: string;
			ts?: number;
	  }
	| {
			kind: "member_activity";
			name: string;
			ts?: number;
	  }
	| {
			kind: "roster_event";
			action: "hired" | "fired" | "recalled";
			names: string[];
			/** 发起者（默认 `"boss"`，主管代招/代裁时为该主管 name）。 */
			actor?: string;
			actorLabel?: string;
			/** 成员展示摘要，便于解雇后仍能在时间线显示代号与角色。 */
			details?: Array<{ name: string; codename: string; role?: Role; department?: string }>;
			/** 补充说明（如部门解散）。 */
			note?: string;
			ts?: number;
	  };

export type ViewFilter = "all" | "no-system" | "work" | "selected";
export type TimelineMode = "compact" | "expanded" | "hidden";
export type SizeMode = "wide" | "standard" | "compact" | "list";
export type TasksTab = "inflight" | "waiting" | "plans" | "history";
export type ViewTaskItem = InFlightTaskRecord;
export type ViewTaskHistoryItem = TaskHistoryRecord;

export interface ViewLink {
	from: string;
	to: string;
	department?: string;
	taskId?: string;
}

export interface BossView {
	state: "idle" | "running" | "waiting";
	inMode: boolean;
	model?: string;
	thinkingLevel?: string;
	runStartedAt?: number;
	/** 当前未结束回合在 reload/暂停前已累计的活跃时长（毫秒）。 */
	priorRunMs?: number;
	/** 历史累计活跃运行时长（毫秒，跨重启/reload/pause 持久化）。 */
	totalActiveMs?: number;
	lastEventAt: number;
	currentTool?: string;
	/** 已完成的近期输出行。 */
	recent: string[];
	/** 尚未换行的流式尾部文本。 */
	liveTail?: string;
	/** 待批提示（计划确认 / 雇佣审批）。 */
	pendingHint?: string;
	/** boss wait 到期时间（epoch ms）。 */
	waitUntil?: number;
	/** 等待状态时正在等待的目标成员代号列表。 */
	waitingOn?: string[];
	/** Boss 当前激活根任务的个人执行计划快照。 */
	plan?: TaskPlanSnapshot;
	usage?: MemberUsage;
	cost: number;
	tokens: number;
}

export interface MemberView {
	name: string;
	codename: string;
	role: Role | string;
	department: string;
	state: MemberState | string;
	currentTool?: string;
	lastText?: string;
	recent?: string[];
	preview?: string;
	taskId?: string;
	taskText?: string;
	assigner?: string;
	pendingReplies?: string[];
	/** 等待状态时正在等待的目标成员代号列表。 */
	waitingOn?: string[];
	note?: string;
	runStartedAt?: number;
	/** 当前未结束回合在 reload/暂停前已累计的活跃时长（毫秒）。 */
	priorRunMs?: number;
	/** 历史累计活跃运行时长（毫秒，跨重启/reload/pause 持久化）。 */
	totalActiveMs?: number;
	lastEventAt: number;
	model?: string;
	thinkingLevel?: string;
	usage?: MemberUsage;
	cost: number;
	worktreeBranch?: string;
	/** 成员当前激活任务的个人执行计划快照。 */
	plan?: TaskPlanSnapshot;
	planDone?: number;
	planTotal?: number;
	/** 最近 60 秒按 5 秒分桶的活动计数（固定 12 格）。 */
	activity: number[];
}

export interface DepartmentView {
	/** 空字符串表示直属 boss。 */
	name: string;
	label: string;
	/** 父部门名（一级部门与直属为空）。 */
	parent?: string;
	/** 部门层级深度（0 = 直属，1 = 一级部门，2 = 二级子部门…）。 */
	depth?: number;
	/** 完整层级路径标签（如 `eng/cache`，用于列表与详情视图）。 */
	pathLabel?: string;
	manager?: string;
	vacancy: boolean;
	handoverCount: number;
	members: MemberView[];
	runningCount: number;
	alertCount: number;
}

export interface RecallView {
	name: string;
	codename: string;
	department: string;
	deadline: number;
	reason: "fire" | "suspend";
}

export interface CardBubble {
	msg: ViewMessage;
	/** 整卡消息展示用的扩展摘要（缺省回退 msg.summary）。 */
	text?: string;
	expiresAt: number;
}

export interface CardTransition {
	kind: "enter" | "exit" | "dead";
	startedAt: number;
}

export interface ViewSnapshot {
	project: string;
	taskTitle?: string;
	draftPhase?: string;
	totalCost: number;
	totalTokens: number;
	alertCount: number;
	boss: BossView;
	departments: DepartmentView[];
	recalls: RecallView[];
	messages: ViewMessage[];
	bubbles: Record<string, CardBubble>;
	transitions: Record<string, CardTransition>;
	/** 当前处于等待态的节点到被等待目标的依赖连线。 */
	waitingLinks: ViewLink[];
	/** 当前未结单任务的派发关系数据（派活人 → 执行人；主视图当前不叠加绘制）。 */
	assignLinks: ViewLink[];
	/** 当前在途与待验收任务明细（按优先级与时间排序）。 */
	tasks: ViewTaskItem[];
	/** 已结单或停止的历史任务记录（最新在前，持久化于本地）。 */
	taskHistory: ViewTaskHistoryItem[];
	unreadWhileClosed: number;
}

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}
