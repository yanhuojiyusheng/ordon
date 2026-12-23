/**
 * Bilingual (en/zh) text tables and structured label keys of the `/steward view` layer.
 *
 * - Only `{en, zh}` literals and pure functions (no runtime dependencies); zh reuses the legacy Chinese wording verbatim, en is the new default.
 * - `UI_LABEL` holds stable keys for "line-leading labels": rendering colors by labelKey instead of
 *   literal prefix checks such as `startsWith("task brief:")`, so en and zh share one decision token.
 * - `fill(lang, text, vars)` supports `{name}` placeholders, so en and zh can reorder clauses without branching at call sites.
 */
import { pickLang, type BilingualText, type StewardLanguage } from "../../i18n/index.js";

export type { BilingualText, StewardLanguage } from "../../i18n/index.js";
export { pickLang };

/** Template fill: `fill(lang, TXT.x, { n: 3 })`; a missing placeholder renders as an empty string. */
export function fill(
	lang: StewardLanguage | undefined,
	text: BilingualText,
	vars: Record<string, string | number>,
): string {
	return pickLang(lang, text).replace(/\{(\w+)\}/g, (_m, key: string) => {
		const value = vars[key];
		return value === undefined ? "" : String(value);
	});
}

/**
 * Line-leading label keys: the "label + body" lines of detail pages and the task pane all carry a labelKey,
 * and coloring looks only at labelKey instead of relying on Chinese literal prefixes.
 */
export const UI_LABEL = {
	chain: { en: "Wait chain: ", zh: "等待链：" },
	node: { en: "Node: ", zh: "节点：" },
	relatedTask: { en: "Related task: ", zh: "关联工单：" },
	taskContent: { en: "Task: ", zh: "任务内容：" },
	lastReport: { en: "Last report: ", zh: "最近汇报：" },
	deliverable: { en: "Deliverable: ", zh: "交付成果：" },
	closeSummary: { en: "Close summary: ", zh: "结单摘要：" },
	title: { en: "Title: ", zh: "标题：" },
	taskSource: { en: "Source: ", zh: "任务来源：" },
	flow: { en: "Flow: ", zh: "派活流向：" },
} as const satisfies Record<string, BilingualText>;

export type ViewLabelKey = keyof typeof UI_LABEL;

/** Line-leading label texts: en and zh share one source, used by both line assembly and coloring. */
export function labelPrefix(lang: StewardLanguage | undefined, key: ViewLabelKey): string {
	return pickLang(lang, UI_LABEL[key]);
}

/** List separator (`、` / `, `). */
export const LIST_SEP: BilingualText = { en: ", ", zh: "、" };

export const TXT = {
	node: {
		you: { en: "you", zh: "你" },
		youParen: { en: "(you)", zh: "(你)" },
		inbox: { en: "{dept} inbox", zh: "{dept}收件箱" },
		boss: { en: "boss", zh: "boss" },
		user: { en: "user", zh: "用户" },
		team: { en: "team", zh: "团队" },
	},
	draft: {
		drafting: { en: "drafting", zh: "草案中" },
		confirmed: { en: "confirmed", zh: "已确认" },
		cancelled: { en: "cancelled", zh: "已取消" },
		idle: { en: "idle", zh: "空闲" },
	},
	unit: {
		steps: { en: "{done}/{total} steps", zh: "{done}/{total}步" },
		people: { en: "{n} people", zh: "{n}人" },
		ago: { en: "{age} ago ", zh: "{age}前 " },
	},
	topBar: {
		tasksOpen: { en: " [In-flight {n}] ", zh: " [在途 {n}] " },
		tasksIdle: { en: " In-flight {n} ", zh: " 在途 {n} " },
	},
	boss: {
		notInMode: { en: "Not in steward mode", zh: "未在 steward 模式" },
		thinking: { en: "{icon} thinking{dur}", zh: "{icon} 思考中{dur}" },
		waiting: { en: "{icon} waiting {dur}", zh: "{icon} 等待 {dur}" },
		waitingReceipt: { en: "{icon} waiting for receipt", zh: "{icon} 等待回执" },
		idle: { en: "{icon} idle {dur}", zh: "{icon} 空闲 {dur}" },
		waitingOn: { en: "{icon} waiting on {who}", zh: "{icon} 等 {who}" },
		planProgress: { en: "Plan {done}/{total}", zh: "计划 {done}/{total}" },
		planAllDone: { en: " · all done", zh: " · 全部完成" },
		thinkingHint: { en: "thinking…", zh: "正在思考…" },
		idleHint: { en: "awaiting instructions…", zh: "等待指令…" },
	},
	message: {
		from: { en: "{head} From {from} · {kind}", zh: "{head} 来自 {from} · {kind}" },
		busLabel: { en: " Message bus ", zh: " 消息总线 " },
	},
	dept: {
		noMembers: {
			en: "No members yet · assign work to boss and approve the first hires to form a team",
			zh: "还没有成员 · 对 boss 下达任务并批准首批雇佣后即可组建团队",
		},
		emptyMembers: { en: "No members", zh: "暂无成员" },
		vacancy: { en: "Manager seat vacant", zh: "部长空缺" },
		vacancyHandover: { en: "Manager seat vacant · {n} handovers", zh: "部长空缺 · {n} 条待交接" },
		directBoss: { en: "Boss direct", zh: "直属 boss" },
		directTag: { en: "[Direct]", zh: "[直属]" },
		worktree: { en: "worktree", zh: "隔离" },
		emptyPool: { en: "(empty pool)", zh: "(空池)" },
		poolQueued: { en: "Q:{n}", zh: "排{n}" },
		poolHub: { en: "Queue", zh: "队列" },
		poolQueueStatus: { en: "{n} queued · FIFO", zh: "排队 {n} 项 · FIFO" },
		poolReady: { en: "FIFO · {idle}/{total} idle", zh: "FIFO · 空闲 {idle}/{total}" },
		poolAllBusy: { en: "FIFO · all busy", zh: "FIFO · 全员忙碌" },
	},
	member: {
		waitingOn: { en: " waiting on {who}", zh: " 等 {who}" },
		waitingReplies: { en: " waiting for {n} receipts", zh: " 等{n}回执" },
		from: { en: " {icon} from {from}", zh: " {icon} 来自 {from}" },
	},
	recall: {
		item: { en: "{name} ({dur} left)", zh: "{name}(剩 {dur})" },
		bar: { en: " {dash} On leave {dash} {items}", zh: " {dash} 暂离 {dash} {items}" },
	},
	timeline: {
		header: { en: " Timeline [{filter}]{unread} ", zh: " 时间线 [{filter}]{unread} " },
		unread: { en: " · {n} while closed", zh: " · 关闭期间 {n} 条" },
		empty: { en: "No messages", zh: "暂无消息" },
	},
	detail: {
		bossTitle: { en: " {icon} BOSS details ", zh: " {icon} BOSS 详情 " },
		fallbackTitle: { en: " Details: {id} ", zh: " 详情：{id} " },
		back: { en: " Esc back ", zh: " Esc 返回 " },
		bossState: {
			en: "Status: {state} · Mode: {mode} · Model: {model} · Thinking: {thinking}{dur}",
			zh: "状态：{state} · 模式：{mode} · 模型：{model} · 思考强度：{thinking}{dur}",
		},
		memberState: {
			en: "Status: {head} {dur}{active} · Model: {model} · Thinking: {thinking}",
			zh: "状态：{head} {dur}{active} · 模型：{model} · 思考强度：{thinking}",
		},
		usage: { en: "Usage: {usage} · {cost}{extra}", zh: "用量：{usage} · {cost}{extra}" },
		tool: { en: " · tool: {tool}", zh: " · 工具：{tool}" },
		activeTotal: { en: " · active {dur}", zh: " · 累计活跃：{dur}" },
		deptHierarchy: { en: "Department: {label} (parent: {parent})", zh: "部门层级：{label}（上级部门：{parent}）" },
		worktree: { en: " · worktree: {branch}", zh: " · 隔离：{branch}" },
		memberTask: { en: "Task: {id} · Assigner: {assigner}{replies}", zh: "当前任务：{id} · 派活人：{assigner}{replies}" },
		pendingReplies: { en: " · pending receipts: {list}", zh: " · 等回执：{list}" },
		currentTool: { en: "Tool: {tool}", zh: "当前工具：{tool}" },
		memberGone: { en: "This member is no longer on the roster.", zh: "该成员已不在当前花名册中。" },
		noRecentOutput: { en: "(no recent output)", zh: "（暂无近期输出）" },
		normalMode: { en: "normal", zh: "普通" },
		defaultValue: { en: "default", zh: "默认" },
		planHead: { en: "Plan: {done}/{total} steps{note}", zh: "执行计划：{done}/{total} steps{note}" },
		roleInput: { en: "INPUT", zh: "输入" },
		roleThinking: { en: "THINKING", zh: "思考" },
		roleReply: { en: "REPLY", zh: "回复" },
		roleTool: { en: "TOOL", zh: "工具" },
		roleResult: { en: "RESULT", zh: "返回" },
		roleError: { en: "ERROR", zh: "报错" },
		roleSystem: { en: "SYSTEM", zh: "系统" },
		liveTag: { en: "streaming", zh: "实时" },
		foldHint: { en: "… (+{n} lines · press e to expand)", zh: "…（余 {n} 行 · 按 e 展开全文）" },
		roleTasksTitle: { en: " {who} · Tasks ({n}) ", zh: " {who} · 任务列表 ({n}) " },
		roleTaskDetailTitle: { en: " {who} · Task details ", zh: " {who} · 任务详情 " },
		backToLog: { en: " Esc/t back to log ", zh: " Esc/t 返回日志 " },
		backToRoleTasks: { en: " Esc back to tasks ", zh: " Esc 返回任务列表 " },
		roleTasksEmpty: { en: "(no in-flight or historical tasks for this role)", zh: "（该角色暂无在途或历史任务）" },
		roleTaskHint: { en: "↑↓ select · Enter details · t/Esc back to log", zh: "↑↓ 选择 · Enter 查看详情 · t/Esc 返回日志" },
		fromAssigner: { en: "from {who}", zh: "来自 {who}" },
	},
	inflight: {
		running: { en: "running", zh: "运行" },
		toVerify: { en: "to verify", zh: "待验" },
		toRuling: { en: "to rule", zh: "待裁" },
		queued: { en: "queued", zh: "排队" },
	},
	history: {
		done: { en: "done", zh: "完成" },
		cancelled: { en: "cancelled", zh: "取消" },
		stopped: { en: "stopped", zh: "停止" },
	},
	tasks: {
		waitingDetail: { en: " Waiting node details ", zh: " 等待节点详情 " },
		detail: { en: " Task details ", zh: " 任务详情 " },
		paneTitle: {
			en: " Tasks & wait tree · in-flight {n} · waiting {m} · plans {p} · history {h} ",
			zh: " 任务与等待树 · 在途 {n} · 等待 {m} · 计划 {p} · 历史 {h} ",
		},
		backToList: { en: " Esc back to list ", zh: " Esc 返回列表 " },
		closePane: { en: " k/p/w/Esc close ", zh: " k/p/w/Esc 关闭 " },
		nodeStatus: { en: "{head} · status: {note}", zh: "{head} · 状态：{note}" },
		relatedTask: { en: "Related task: {id}{title} ({from} {arrow} {to})", zh: "关联工单：{id}{title}（{from} {arrow} {to}）" },
		noLinkedTask: {
			en: "No open task linked to this node (it may be waiting for a reply or a summary).",
			zh: "当前节点暂无关联的未结单工单（可能在等待对话回复或阶段汇总）。",
		},
		flow: {
			en: "Flow: {fromLabel} ({from}) {arrow} {toLabel} ({to}) · Dept: {dept}",
			zh: "派活流向：{fromLabel} ({from}) {arrow} {toLabel} ({to}) · 部门：{dept}",
		},
		crumbCurrent: { en: "{title} (current)", zh: "{title}(当前)" },
		status: {
			en: "Status: {vis} · elapsed {elapsed} · created {created}{reported}",
			zh: "状态：{vis} · 耗时：{elapsed} · 创建：{created}{reported}",
		},
		reportedDone: { en: " · reported done", zh: " · 已正式交卷" },
		outcome: {
			en: "Outcome: {vis} · closed by {by} · elapsed {elapsed} · finished {finished}",
			zh: "结局：{vis} · 结单人：{by} · 耗时：{elapsed} · 完成：{finished}",
		},
		branch: { en: "branch: {branch}", zh: "分支：{branch}" },
		report: { en: "report: {report}", zh: "报告：{report}" },
		deliverableMeta: { en: "deliverable: v{ver} ({path})", zh: "成果：v{ver}（{path}）" },
		deliverableVersions: { en: "deliverable: v{ver} [v{all}] ({path})", zh: "成果：v{ver} [v{all}]（{path}）" },
		deliverableSection: { en: "Deliverable v{ver} ({path})", zh: "交付成果 v{ver}（{path}）" },
		reportSection: { en: "Delivery report ({path})", zh: "交付报告（{path}）" },
		children: { en: "Subtasks ({n}): {list}", zh: "子任务 ({n})：{list}" },
		noBody: { en: "(no task body)", zh: "（无任务正文）" },
		tabInflight: { en: " [1] Tasks ({n}) ", zh: " [1] 任务树 ({n}) " },
		tabWaiting: { en: " [2] Waiting ({n}) ", zh: " [2] 等待树 ({n}) " },
		tabPlans: { en: " [3] Plans ({n}) ", zh: " [3] 计划 ({n}) " },
		tabHistory: { en: " [4] History ({n}) ", zh: " [4] 历史树 ({n}) " },
		tabShortInflight: { en: "[1] Tasks", zh: "[1] 任务" },
		tabShortWaiting: { en: "[2] Wait", zh: "[2] 等待" },
		tabShortPlans: { en: "[3] Plans", zh: "[3] 计划" },
		tabShortHistory: { en: "[4] History", zh: "[4] 历史" },
		tabWorkflows: { en: " [5] Workflows ({n}) ", zh: " [5] 工作流 ({n}) " },
		tabShortWorkflows: { en: "[5] Flows", zh: "[5] 工作流" },
		subHint: { en: "  Tab/←→/1-5 · ↑↓ move · Enter", zh: "  Tab/←→/1-5 切换 · ↑↓ 移动 · Enter 详情" },
		emptyInflight: {
			en: "No in-flight or review-pending tasks · tasks assigned to boss show up here as a live parent/child tree",
			zh: "当前没有在途或待验收任务 · 对 boss 派活后会在此按父子树形实时展示",
		},
		emptyWaiting: {
			en: "Nobody is waiting right now · when boss or a manager waits on downstream receipts, the blocking chain shows here as a tree",
			zh: "当前没有处于等待态的角色 · 当 boss 或主管调用 wait 等待下游回执时，在此以树形展示阻塞链",
		},
		emptyPlans: {
			en: "No active plan right now · after boss or a member calls plan on a ≥ 3-step task, the step tree shows here live",
			zh: "当前没有活跃的执行计划 · Boss 或成员对 ≥ 3 步任务调用 plan 后在此实时展示步骤树",
		},
		emptyHistory: {
			en: "No closed or stopped tasks yet · closed/stopped tasks are archived by goal tree (.pi/steward/logs/task-history.jsonl)",
			zh: "暂无已结单或停止的历史任务 · 结单/停止后会自动按大目标树归档 (.pi/steward/logs/task-history.jsonl)",
		},
		liveTag: { en: "[In-flight] ", zh: "[在途] " },
		closedTag: { en: "[Closed] ", zh: "[已结] " },
	},
	wfState: {
		running: { en: "running", zh: "运行中" },
		waiting: { en: "waiting", zh: "等待" },
		passed: { en: "pass", zh: "通过" },
		failed: { en: "fail", zh: "未通过" },
		done: { en: "done", zh: "完成" },
		blocked: { en: "blocked", zh: "阻塞" },
		skipped: { en: "skipped", zh: "跳过" },
		cancelled: { en: "cancelled", zh: "取消" },
		external: { en: "upstream", zh: "上游" },
	},
	wfStatus: {
		running: { en: "running", zh: "运行中" },
		awaiting_settlement: { en: "awaiting settlement", zh: "待结算" },
		blocked: { en: "blocked", zh: "阻塞" },
		completed: { en: "completed", zh: "已完成" },
		cancelled: { en: "cancelled", zh: "已取消" },
	},
	wfStatusShort: {
		running: { en: "run", zh: "运行" },
		awaiting_settlement: { en: "settle", zh: "待结" },
		blocked: { en: "blocked", zh: "阻塞" },
		completed: { en: "done", zh: "完成" },
		cancelled: { en: "cancel", zh: "取消" },
	},
	wf: {
		paneTitle: { en: " Workflows · {live} live · {archived} archived ", zh: " 工作流 · 在途 {live} · 归档 {archived} " },
		sectionLive: { en: "LIVE", zh: "在途" },
		sectionArchived: { en: "ARCHIVED", zh: "归档" },
		round: { en: "round {round} ({rework} rework)", zh: "第 {round} 轮（返工 {rework}）" },
		nodes: { en: "{done}/{total} nodes", zh: "{done}/{total} 节点" },
		writers: { en: "writers {list}", zh: "写入 {list}" },
		noTopology: {
			en: "topology not archived (record predates graph archiving) · nodes only",
			zh: "该归档记录早于拓扑归档 · 仅显示节点",
		},
		empty: {
			en: "No workflows yet · create_wf pipelines (live .pi/steward/teams/<name>/workflows.json + archived logs/workflow-history.jsonl) show up here as graphs",
			zh: "暂无工作流 · create_wf 创建的流水线（在途 workflows.json + 归档 logs/workflow-history.jsonl）会在此以图形展示",
		},
		labelGoal: { en: "goal", zh: "目标" },
		labelRun: { en: "run", zh: "命令" },
		labelOut: { en: "output", zh: "产出" },
		labelBlocked: { en: "blocked", zh: "阻塞" },
		labelReason: { en: "reason", zh: "原因" },
		via: { en: "via {from}", zh: "由 {from} 回环触发" },
		write: { en: "write", zh: "写入" },
		readOnly: { en: "read-only", zh: "只读" },
		legend: {
			en: "● run ○ wait ✓ ok ✗ fail ⊘ skip │ ─ always ─✓ pass ╌✗ fail ↺ loop │ $ run ✎ write ⇥ exit",
			zh: "● 运行 ○ 等待 ✓ 通过 ✗ 失败 ⊘ 跳过 │ ─ always ─✓ pass ╌✗ fail ↺ 回环 │ $ 命令 ✎ 写入 ⇥ 出口",
		},
		legendAscii: {
			en: "* run o wait v ok x fail - skip | - always -v pass .x fail @ loop | $ run w write # exit",
			zh: "* 运行 o 等待 v 通过 x 失败 - 跳过 | - always -v pass .x fail @ 回环 | $ 命令 w 写入 # 出口",
		},
		hintList: { en: "Enter graph · ↑↓ select", zh: "Enter 进入图 · ↑↓ 选择" },
		hintGraph: { en: "←→↑↓ node · Enter task · z density · Esc list", zh: "←→↑↓ 节点 · Enter 任务 · z 密度 · Esc 列表" },
		noTask: { en: "This node has no bound step task yet", zh: "该节点尚未绑定步骤任务" },
	},
	plan: {
		rootTask: { en: "current root task", zh: "当前根任务" },
	},
	keys: {
		backToList: { en: "back to list", zh: "返回列表" },
		scroll: { en: "scroll", zh: "滚动" },
		backToMain: { en: "back to main", zh: "返回主图" },
		switchTab: { en: "switch tab", zh: "切页签" },
		select: { en: "select", zh: "选择" },
		details: { en: "details", zh: "详情" },
		close: { en: "close", zh: "关闭" },
		back: { en: "back", zh: "返回" },
		backToLog: { en: "back to log", zh: "返回日志" },
		backToTasks: { en: "back to tasks", zh: "返回任务" },
		scrollLog: { en: "scroll log", zh: "滚动日志" },
		roleTasks: { en: "tasks({n})", zh: "任务({n})" },
		expandTools: { en: "expand", zh: "展开全文" },
		foldTools: { en: "fold", zh: "折叠工具" },
		pickMember: { en: "pick", zh: "选人" },
		tasks: { en: "tasks({n})", zh: "任务({n})" },
		timeline: { en: "timeline", zh: "时间线" },
		filter: { en: "filter", zh: "过滤" },
		replay: { en: "replay", zh: "重放" },
		paging: { en: "page", zh: "翻页" },
		help: { en: "help", zh: "帮助" },
		wfEnterGraph: { en: "graph", zh: "进入图" },
		wfBackList: { en: "list", zh: "回列表" },
		wfMoveNode: { en: "node", zh: "选节点" },
		wfNodeTask: { en: "task", zh: "任务详情" },
		wfDensity: { en: "density", zh: "密度" },
	},
	help: {
		title: { en: " /steward view shortcuts ", zh: " /steward view 快捷键 " },
		anyKey: { en: " any key to close ", zh: " 任意键关闭 " },
		overflow: { en: "… {n} more rows don't fit", zh: "… 还有 {n} 行放不下" },
		close: { en: "Close the view (detail / task pane go back one level)", zh: "关闭视图（详情 / 任务面板中返回上一层）" },
		paging: { en: "Department paging (task pane: switch tabs)", zh: "部门翻页（任务面板中切换页签）" },
		scroll: { en: "Vertical scroll (expanded timeline / move selection in the task pane)", zh: "纵向滚动（展开时间线 / 任务面板时移动选中项）" },
		select: { en: "Cycle selection between boss and members; only their links light up", zh: "在 boss 与各成员间切换选中，只高亮与他相关的线" },
		enter: { en: "Open the detail page of the selected node or task", zh: "打开选中者或选中任务的详情页" },
		tasks: {
			en: "Task pane: 1 tasks / 2 waiting / 3 plans / 4 history / 5 workflows",
			zh: "任务面板：1 任务 / 2 等待 / 3 计划 / 4 历史 / 5 工作流",
		},
		plans: {
			en: "Jump to [3] Plans (step tree) or [5] Workflows (pipeline graph)",
			zh: "直达 [3] 计划（步骤树）或 [5] 工作流（流水线图）",
		},
		timeline: {
			en: "Timeline: 2 rows → half → hidden (detail: role tasks)",
			zh: "时间线：2 行/半屏/隐藏（详情页切换角色任务）",
		},
		filter: { en: "Message filter: all → no system → assign/receipt → selected only", zh: "过滤消息：全部 → 不含系统 → 派活/回执 → 仅选中" },
		replay: { en: "Replay the flight animation of the latest (or selected) message", zh: "重放最新（或时间线所选）消息的飞行动画" },
		expandTools: { en: "In detail view: expand/fold long tool args & results (g/G top/bottom)", zh: "详情页内：展开/折叠超长工具参数与返回（g/G 跳顶/回底）" },
		helpToggle: { en: "Open / close this help", zh: "打开 / 关闭本帮助" },
		legendFlight: { en: "In-flight message: the letter head points along its route, comet tail behind", zh: "飞行中的消息：飞信头朝向行进方向，身后是彗星尾" },
		legendRoute: { en: "Dotted line: route still ahead / afterglow after arrival", zh: "淡点线：即将经过的路线 / 抵达后的余晖" },
		legendFlightAscii: { en: "message in flight: head + trail", zh: "飞行中的消息：飞信头朝向行进方向，身后是彗星尾" },
		legendRouteAscii: { en: "route preview / afterglow", zh: "淡点线：即将经过的路线 / 抵达后的余晖" },
	},
	screen: {
		notReady: { en: "steward runtime is not initialized yet · press Esc to close", zh: "steward 运行时尚未初始化 · 按 Esc 关闭" },
		readFailed: { en: "steward view failed to read team data · press Esc to close", zh: "steward 视图读取团队数据失败 · 按 Esc 关闭" },
		reason: { en: "Reason: {reason}", zh: "原因: {reason}" },
	},
	snapshot: {
		hiresPending: { en: "Hiring pending {n} people", zh: "雇佣待批 {n} 人" },
		planPending: { en: "Plan awaiting confirmation", zh: "待确认计划" },
	},
	state: {
		running: { en: "running", zh: "运行" },
		waiting: { en: "waiting", zh: "等待" },
		stuck: { en: "stuck", zh: "卡住" },
		interrupted: { en: "interrupted", zh: "中断" },
		dead: { en: "offline", zh: "失联" },
		stopped: { en: "stopped", zh: "已停" },
		idle: { en: "idle", zh: "空闲" },
	},
	kind: {
		user: { en: "user", zh: "用户" },
		assign: { en: "assign", zh: "派活" },
		talk: { en: "talk", zh: "对话" },
		finishCancelled: { en: "cancel", zh: "取消" },
		finish: { en: "finish", zh: "结单" },
		receiptFailed: { en: "failed", zh: "失败" },
		receipt: { en: "receipt", zh: "回执" },
		report: { en: "report", zh: "上报" },
		escalate: { en: "escalate", zh: "越级" },
		note: { en: "note", zh: "笔记" },
		handover: { en: "handover", zh: "交接" },
		rosterFired: { en: "fired", zh: "解雇" },
		roster: { en: "hired", zh: "入册" },
		system: { en: "system", zh: "系统" },
	},
	filter: {
		all: { en: "all", zh: "全部" },
		noSystem: { en: "no system", zh: "不含系统" },
		work: { en: "assign/receipt", zh: "派活/回执" },
		selected: { en: "selected", zh: "仅选中" },
	},
	feed: {
		hired: { en: "hired", zh: "雇佣入册" },
		recalled: { en: "recalled", zh: "召回入册" },
		fired: { en: "fired", zh: "解雇暂离" },
		note: { en: " ({note})", zh: "（{note}）" },
		summary: { en: "{verb}: {who}{note}", zh: "{verb}：{who}{note}" },
	},
	tree: {
		toVerify: { en: "to verify", zh: "待验收" },
		queued: { en: "queued", zh: "排队中" },
		inProgress: { en: "running", zh: "进行中" },
		cancelled: { en: "cancelled", zh: "已取消" },
		stopped: { en: "stopped", zh: "已停止" },
		done: { en: "done", zh: "已完成" },
		cycle: { en: "↻ cyclic wait", zh: "↻ 循环等待" },
		waitingN: { en: "Waiting {n} items", zh: "等待 {n} 项" },
		waitingNoTarget: { en: "Waiting (no downstream target)", zh: "等待中（无下游目标）" },
		reviewPending: { en: "to verify (close / rework)", zh: "待验收（可结单/打回）" },
		stuck: { en: "⚠ stuck", zh: "⚠ 卡死" },
		offline: { en: "✕ offline", zh: "✕ 离线" },
		running: { en: "running · {tool}", zh: "执行中 · {tool}" },
		runningNoTool: { en: "running", zh: "执行中" },
		paused: { en: "paused/interrupted", zh: "已暂停/中断" },
		idleNoReply: { en: "idle (no pending receipt)", zh: "空闲（无在途回执）" },
	},
} as const satisfies Record<string, Record<string, BilingualText>>;
