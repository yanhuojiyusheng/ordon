import type { ActiveArrowState } from "../animator.js";
import type { CellStyle } from "../canvas.js";
import type { StewardLanguage, ViewLabelKey } from "../text.js";
import type {
	DetailMode,
	GateOutputView,
	TaskDeliverableView,
	TasksTab,
	TimelineMode,
	TranscriptEntry,
	ViewFilter,
	ViewMessage,
	WfDetailMode,
} from "../types.js";
import type { WfPaneGeometry, WfPaneState } from "../wf-pane.js";

export interface RenderState {
	now: number;
	selectedId: string | undefined;
	detailId: string | undefined;
	detailScroll: number;
	/** Sub-mode inside the Boss/member detail pane (`"log"` by default; `"tasks"` lists this role's tasks; `"task_detail"` inspects one task). */
	detailMode?: DetailMode;
	/** Selected task index inside `detailMode === "tasks"`. */
	detailTaskCursor?: number;
	/** Vertical scroll offset inside `detailMode === "task_detail"`. */
	detailTaskScroll?: number;
	/** Full structured transcript entries for the open role detail pane (falls back to `recent` when absent). */
	detailTranscript?: readonly TranscriptEntry[];
	/** True when older session history exists before `detailTranscript[0]` and can still be loaded by scrolling up. */
	detailHasMore?: boolean;
	/** True when older session history exists before `detailTranscript[0]` but hit the 64 MB display safety cap. */
	detailHistoryCapped?: boolean;
	/** Whether long tool call arguments & tool results are expanded in the detail pane (`e` toggle). */
	detailExpanded?: boolean;
	/** Loaded deliverable / fallback report content for the currently opened task detail (either in `k` task pane or role task detail). */
	taskDeliverable?: TaskDeliverableView;
	showHelp: boolean;
	tasksOpen?: boolean;
	tasksTab?: TasksTab;
	tasksCursor?: number;
	tasksDetailOpen?: boolean;
	tasksDetailScroll?: number;
	/** Sub-mode inside a Workflows graph node detail (`"output"` = member output or gate log; `"task"` = bound step task). */
	wfDetailMode?: WfDetailMode;
	/** Whether that task detail was opened straight from graph focus (`t`), in which case Esc returns to the graph instead of the output view. */
	wfDetailEnteredViaTask?: boolean;
	/** Whether long tool args & results are expanded inside a Workflows agent node output view (`e` toggle). */
	wfDetailExpanded?: boolean;
	/** Loaded gate log output for a Workflows `{ run }` node detail view. */
	gateOutput?: GateOutputView;
	/** `[5] Workflows` tab state (list cursor, focus, selected node, density override). */
	wf?: WfPaneState;
	/** Written back by the Workflows tab: geometry drawn this frame (click hit-testing, navigation density). */
	wfOut?: { geometry?: WfPaneGeometry };
	/** Motion switch (config `view.motion`): drives the workflow flow dot and running-card breathing. */
	motion?: boolean;
	filter: ViewFilter;
	timelineMode: TimelineMode;
	timelineCursor: number;
	arrows: readonly ActiveArrowState[];
	/** Staged / queued messages not yet launched; their targets keep arrival bubbles suppressed until their arrow arrives. */
	pendingMessages?: readonly ViewMessage[];
	/** UI language: passed through from `ViewConfig.language` (defaults to en; zh keeps the legacy Chinese wording verbatim). */
	lang?: StewardLanguage;
	/**
	 * Upper bound of "how much further can still be scrolled" written back during rendering: the detail view sets it when done drawing and
	 * callers clamp detailScroll / tasksDetailScroll / detailTask back into range so that overscrolling does not take a dozen key presses to recover.
	 */
	scrollLimits?: { detail: number; tasksDetail: number; detailTask?: number };
}

/**
 * Structured label line: body and "label" both come from the bilingual literals, and coloring is decided by `labelKey`,
 * with no more prefix matching such as `startsWith("task brief:")` on the line start (en and zh share the same decision token).
 */
export interface LabeledLine {
	labelKey?: ViewLabelKey;
	text: string;
}

export interface DetailVisualRow {
	text: string;
	style: CellStyle;
}
