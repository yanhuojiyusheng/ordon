import type { MemberState, MemberUsage, PoolRole, Role } from "../../team/types.js";
import type { InFlightTaskRecord, TaskHistoryRecord } from "../../workflow/task-history.js";
import type { TaskPlanSnapshot } from "../../workflow/task-plan.js";
import type { GetWfDefinitionPayload } from "../../workflow/wf-snapshot.js";
import type { OrdonLanguage } from "./text.js";

/** Visualization view config (the `view` field of config.json). */
export interface ViewConfig {
	/** Motion switch: with off the arrows do not fly; the whole message appears for 1s and then vanishes. */
	motion?: "on" | "off";
	/** Force pure ASCII glyphs for terminals with incomplete fonts. */
	ascii?: boolean;
	/** UI language (from `config.json`'s `language`); defaults to en. */
	language?: OrdonLanguage;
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
	/** Sender id: `"user" | "boss" | "system" | member.name | "dept:<name>" | "pool:<name>"`. */
	from: string;
	fromLabel: string;
	/** Receiver id: `"boss" | "system" | member.name | "dept:<name>" | "pool:<name>"`. */
	to: string;
	toLabel: string;
	kind: ViewMessageKind;
	/** Receipt success flag; omitted for non-receipts. */
	ok?: boolean;
	taskId?: string;
	/** Redacted and clipped single-line summary. */
	summary: string;
	/** Extended single-line summary kept for the card overlay bubble and for `r` replay (written only when longer than `summary`). */
	detail?: string;
	department?: string;
}

/** Events the runtime pushes to the view layer (the runtime does not depend on the UI; it only fires optional callbacks). */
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
			/** Initiator (defaults to `"boss"`; `"system"` for automatic system lifecycle releases; a manager name when the manager hired/fired on someone's behalf). */
			actor?: string;
			actorLabel?: string;
			/** Member display summary so codename and role still show on the timeline after firing. */
			details?: Array<{ name: string; codename: string; role?: Role; department?: string }>;
			/** Extra note (e.g. department dissolved). */
			note?: string;
			ts?: number;
	  };

export type ViewFilter = "all" | "no-system" | "work" | "selected";
export type TimelineMode = "compact" | "expanded" | "hidden";
export type SizeMode = "wide" | "standard" | "compact" | "list";
export type TasksTab = "inflight" | "waiting" | "plans" | "history" | "workflows";
export type DetailMode = "log" | "tasks" | "task_detail";
export type WfDetailMode = "output" | "task";
export type ViewTaskItem = InFlightTaskRecord;
export type ViewTaskHistoryItem = TaskHistoryRecord;

/** One task belonging to a specific role or pool (either currently in-flight or archived in history). */
export interface RoleTaskEntry {
	kind: "inflight" | "history";
	taskId: string;
	/** 1-based FIFO queue position when this task is waiting to be claimed in a pool queue (`waitingPool: true`). */
	queuePosition?: number;
	inflight?: ViewTaskItem;
	history?: ViewTaskHistoryItem;
}

/** Loaded deliverable or fallback report content displayed inside a task's detail page. */
export interface TaskDeliverableView {
	/** Resolved on-disk path (deliverable `.v<N>.md` or fallback `.md`). */
	path: string;
	/** Display path (relative to project root when available). */
	displayPath: string;
	/** Deliverable version number when backed by a versioned `.v<N>.md` deliverable. */
	version?: number;
	/** All available version numbers found in the deliverable directory for this task. */
	versions?: number[];
	/** True when the file is a versioned `# Deliverable:` artifact rather than a legacy/fallback report. */
	isDeliverable: boolean;
	/** Clean, M13-redacted logical lines ready for wrapping onto the canvas. */
	lines: string[];
}

export type TranscriptKind = "input" | "thinking" | "reply" | "tool_call" | "tool_result" | "system";

/** One structured conversation block shown in the `/ordon view` Boss/member detail pane. */
export interface TranscriptEntry {
	kind: TranscriptKind;
	/** Optional timestamp (epoch ms). */
	ts?: number;
	/** Tool name for `tool_call` / `tool_result`, or label for `system`. */
	label?: string;
	/** True when a `tool_result` failed. */
	isError?: boolean;
	/** Clean, M13-redacted display lines (logical lines before terminal-width wrapping). */
	lines: string[];
}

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
	/** Epoch ms when the current wait started (counts up from 0 on each entry into `waiting`; credited into `totalActiveMs`). */
	waitStartedAt?: number;
	/** Active time already accumulated by the current unfinished turn before reload/pause (ms). */
	priorRunMs?: number;
	/** Historical accumulated active runtime (ms, persisted across restart/reload/pause). */
	totalActiveMs?: number;
	lastEventAt: number;
	currentTool?: string;
	/** Recent completed output lines. */
	recent: string[];
	/** Streaming tail text that has not reached a newline yet. */
	liveTail?: string;
	/** Full multi-line live thinking buffer for the current streaming turn (detail view). */
	liveThinking?: string;
	/** Full multi-line live reply buffer for the current streaming turn (detail view). */
	liveReply?: string;
	/** Pending-approval hint (plan confirmation / hiring approval). */
	pendingHint?: string;
	/** boss wait deadline (epoch ms). */
	waitUntil?: number;
	/** Codename list of the target members being waited on while in the waiting state. */
	waitingOn?: string[];
	/** Personal plan snapshot of the boss's currently active root task. */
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
	/** Full multi-line live thinking buffer for the current streaming turn (detail view). */
	liveThinking?: string;
	/** Full multi-line live reply buffer for the current streaming turn (detail view). */
	liveReply?: string;
	recent?: string[];
	preview?: string;
	taskId?: string;
	taskText?: string;
	assigner?: string;
	pendingReplies?: string[];
	/** Codename list of the target members being waited on while in the waiting state. */
	waitingOn?: string[];
	note?: string;
	runStartedAt?: number;
	/** Epoch ms when the current wait started (counts up from 0 on each entry into `waiting`; credited into `totalActiveMs`). */
	waitStartedAt?: number;
	/** Active time already accumulated by the current unfinished turn before reload/pause (ms). */
	priorRunMs?: number;
	/** Historical accumulated active runtime (ms, persisted across restart/reload/pause). */
	totalActiveMs?: number;
	lastEventAt: number;
	model?: string;
	thinkingLevel?: string;
	/** True when the member's active session fell back from its configured model to Pi's default model. */
	modelFallback?: boolean;
	usage?: MemberUsage;
	cost: number;
	worktreeBranch?: string;
	/** Personal plan snapshot of the member's currently active task. */
	plan?: TaskPlanSnapshot;
	planDone?: number;
	planTotal?: number;
	/** Activity counts over the last 60s in 5s buckets (always 12 slots). */
	activity: number[];
	/** True when this member is temporary. */
	temporary?: boolean;
	/** Owning homogeneous pool name when this member belongs to a `MemberPool`. */
	pool?: string;
}

export interface DepartmentView {
	/** An empty string means direct to boss; `"pool:<name>"` denotes a homogeneous `MemberPool` column. */
	name: string;
	label: string;
	/** `"pool"` for homogeneous managerless `MemberPool` columns (defaults to `"department"`). */
	kind?: "department" | "pool";
	/** Homogeneous leaf role of this pool (`"worker"` | `"reviewer"` | `"explorer"`). */
	poolRole?: PoolRole | string;
	/** Tasks currently waiting in this pool's FIFO queue. */
	queuedCount?: number;
	/** Parent department name (empty for top-level departments, boss-direct pools, and direct members). */
	parent?: string;
	/** Department depth (0 = direct, 1 = top-level department, 2 = sub-department…). */
	depth?: number;
	/** Full hierarchy path label (e.g. `eng/cache`, used by list and detail views). */
	pathLabel?: string;
	/** True when this is a temporary task-force department. */
	temporary?: boolean;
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
	/** Extended summary used by whole-card message display (falls back to msg.summary). */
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
	/** Dependency edges from nodes in the waiting state to their waited-on targets. */
	waitingLinks: ViewLink[];
	/** Dispatch relations of open tasks (assigner → assignee; the main view does not draw them yet). */
	assignLinks: ViewLink[];
	/** In-flight and awaiting-acceptance task details (ordered by priority and time). */
	tasks: ViewTaskItem[];
	/** Historical closed or stopped task records (newest first, persisted locally). */
	taskHistory: ViewTaskHistoryItem[];
	/** Live workflows first (running → blocked → awaiting settlement), then archived ones newest first. */
	workflows?: ViewWorkflow[];
	unreadWhileClosed: number;
}

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Node state of a view workflow node (mirrors `GraphNodeState`, plus `external` for cross-workflow upstream refs). */
export type ViewWfNodeState =
	| "waiting"
	| "running"
	| "passed"
	| "failed"
	| "done"
	| "skipped"
	| "blocked"
	| "cancelled"
	| "external";

export interface ViewWfGateResult {
	command: string;
	ok: boolean;
	exitCode?: number | null;
	durationMs: number;
	summary?: Array<{ name: string; status: string }>;
	errorSnippet?: string;
	logPath?: string;
	cached?: boolean;
	cachedFrom?: "worker" | "reviewer" | "host" | "bg";
	cachedAt?: number;
}

export interface GateCheckLogEntry {
	command: string;
	status: "passed" | "failed" | "running" | "waiting" | "cached";
	exitCode?: number | null;
	durationMs?: number;
	cachedFrom?: string;
	summary?: Array<{ name: string; status: string }>;
	errorSnippet?: string;
	displayPath?: string;
	lines: string[];
}

export interface GateOutputView {
	wfId: string;
	nodeId: string;
	entries: GateCheckLogEntry[];
}

export interface ViewWfNodeAttempt {
	attempt: number;
	bindingVersion: number;
	executorLabel: string;
	status: "running" | "handing_off" | "handed_off" | "done" | "failed" | "blocked" | "cancelled";
	verdict?: "pass" | "fail";
}

/** One normalized, M13-redacted workflow node for the `k` pane Workflows graph. */
export interface ViewWfNode {
	id: string;
	kind: "agent" | "run" | "join" | "external";
	state: ViewWfNodeState;
	/** Short middle-row label: executor codename (agent), `$ first command` (run), `join ...` (join), or upstream wf id (external). */
	label: string;
	target?: string;
	join?: "all" | "any" | "settle" | number;
	cancelRest?: boolean;
	onFail?: "collect" | "cancel" | "drain";
	/** Monotonic execution-binding version (`>= 2` once rebound via `update_wf({ target })`). */
	bindingVersion?: number;
	/** Target display label while a cooperative handoff (`effective: "handoff"`) is waiting for the outgoing attempt to wrap up. */
	handingOffTo?: string;
	/** Ordered execution attempt lineage (rebinds, loop retries, and recoveries). */
	attempts?: ViewWfNodeAttempt[];
	/** Homogeneous pool name when this agent node dispatches through a `MemberPool` (`pool:<name>` or bare pool name). */
	pool?: string;
	/** True while this pool-targeted node's step task is waiting in the pool FIFO queue before a member claims it. */
	poolQueued?: boolean;
	/** Epoch ms when the step task entered the pool FIFO queue (for live wait timing). */
	poolQueuedAt?: number;
	/** Concrete executing member id (`assignedMember`, or non-pool `target`), used to open member output logs. */
	executor?: string;
	targetLabel?: string;
	role?: string;
	title?: string;
	goal?: string;
	readOnly?: boolean;
	run?: string[];
	gateResults?: ViewWfGateResult[];
	writeScope?: string[];
	verdict?: "pass" | "fail";
	activations: number;
	taskId?: string;
	outputSummary?: string;
	blockReason?: string;
	/** Id of the source node whose loop edge triggered the current activation. */
	enteredVia?: string;
	/** Exact id of the loop back-edge (`GraphNodeRecord.enteredVia`) that triggered the current activation. */
	enteredViaEdgeId?: string;
	/** All loop back-edge ids that jointly triggered the current activation (merged parallel sibling failures). */
	enteredViaEdgeIds?: string[];
	/** Source node ids queued in a deferred loop re-entry targeting this node while parallel siblings finish. */
	pendingReentryFrom?: string[];
	/** Epoch ms when the bound in-flight step task or running gate started (live running nodes only). */
	startedAt?: number;
	/** True when this running agent node's executor is currently in `waiting` state (e.g. a manager awaiting dispatched sub-workflows). */
	memberWaiting?: boolean;
	/** Epoch ms when the executor entered `waiting` state (for live waiting clock on the node card). */
	memberWaitSince?: number;
	/** 1-based FIFO position when a live `run` gate is waiting in the host GateQueue. */
	gateQueuePos?: number;
	/** Epoch ms when a live `run` gate entered the host GateQueue (for live queue-wait clock). */
	gateQueuedAt?: number;
	updatedAt?: number;
	isEntry?: boolean;
	isOutput?: boolean;
}

/** One workflow edge for the view (`token`/`runs` reflect the live or archived edge counters). */
export interface ViewWfEdge {
	/** Stable edge id on live workflows (used to match `ViewWfNode.enteredViaEdgeId` precisely). */
	id?: string;
	from: string;
	to: string;
	when: "always" | "pass" | "fail";
	back: boolean;
	max?: number;
	ref?: string;
	token: "none" | "fired" | "skipped";
	runs: number;
	/** True while this back-edge is queued in `pendingLoopReentries` waiting for running parallel siblings to finish. */
	pendingReentry?: boolean;
}

/** Normalized live or archived workflow shown in the `k` pane Workflows tab. */
export interface ViewWorkflow {
	id: string;
	name?: string;
	owner: string;
	ownerLabel: string;
	ownerDepartment: string;
	parentWfId?: string;
	status: "running" | "awaiting_settlement" | "blocked" | "completed" | "cancelled";
	live: boolean;
	round: number;
	reworkCount: number;
	/** Codenames of members who executed write steps. */
	contributors: string[];
	worktreeId?: string;
	nodes: ViewWfNode[];
	edges: ViewWfEdge[];
	/** False for archived records written before topology archiving existed (nodes only, no edges). */
	hasTopology: boolean;
	/** M13-redacted `create_wf`-compatible static definition for the `[5] Workflows` Code view (`c`). */
	definition?: GetWfDefinitionPayload;
	createdAt: number;
	/** Last update (live) or finish time (archived). */
	updatedAt: number;
	reason?: string;
}
