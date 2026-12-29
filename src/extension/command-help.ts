/**
 * `-h` / `--help` definitions for every `/ordon`-specific command (single source of truth).
 *
 * Rules:
 * - Every subcommand registered in `SUBCOMMANDS` must have a help entry here; TypeScript enforces completeness at compile time;
 * - `/ordon -h`, `/ordon --help` and `/ordon help` print the overview;
 * - `/ordon [sub] -h`, `/ordon [sub] --help` and `/ordon help [sub]` print that command's detailed usage and examples;
 * - All help copy is bilingual (`en` default, `zh` kept verbatim); entry copy goes through the local `h(en, zh)` helper, with no separate i18n semantics.
 */

import { pickLang, type BilingualText, type OrdonLanguage } from "../i18n/index.js";

/** Bilingual constructor with `en` first and `zh` second (argument order matches `pickLang(lang, text)`). */
const h = (en: string, zh: string): BilingualText => ({ en, zh });

/** Group keys for the `/ordon -h` overview: stable ASCII ids; display names live in `GROUP_LABELS`. */
export type HelpGroup = "modes" | "team" | "tasks" | "insights" | "cleanup";

export interface CommandHelpEntry {
	/** Category key used to group the `/ordon -h` overview. */
	group: HelpGroup;
	/** One-line summary shown in the overview. */
	summary: BilingualText;
	/** Usage line(s); may span several lines. */
	usage: readonly BilingualText[];
	/** Detailed explanation and caveats. */
	details: readonly BilingualText[];
	/** Typical examples. */
	examples?: readonly BilingualText[];
	/** Primary command name when this entry is a compatibility alias (no duplicate row in the overview, still shown when queried directly). */
	aliasOf?: string;
}

const GROUP_LABELS: Record<HelpGroup, BilingualText> = {
	modes: h("Session & modes", "模式与会话"),
	team: h("Team & departments", "团队与部门"),
	tasks: h("Tasks & control", "任务与控制"),
	insights: h("Insights & isolation", "观测与隔离"),
	cleanup: h("Teams & cleanup", "多团队与清理"),
};

/** Framework copy for the overview and detail sections (entry copy lives in `HELP_ENTRIES`). */
const SHELL_TEXT = {
	overviewTitle: h(
		"ordon command overview (/ordon <task> enters the mode and hands the task to boss)",
		"ordon 专属命令总览（/ordon <任务> 直接进入模式并派给 boss）",
	),
	overviewHint: h(
		"Hint: append -h / --help to any subcommand for full usage and examples (e.g. /ordon team -h, /ordon worktree -h).",
		"提示：任一子命令加 -h / --help 可查看详细用法与示例（如 /ordon team -h、/ordon worktree -h）。",
	),
	usage: h("Usage:", "用法："),
	details: h("Details:", "说明："),
	examples: h("Examples:", "示例："),
} as const satisfies Record<string, BilingualText>;

/**
 * Help table (single source of truth). `zh` is always copied verbatim from the pre-migration Chinese literals;
 * `en` is newly written English that **keeps the Chinese alias tokens** of the zh catalog and names the English equivalents.
 */
const HELP_ENTRIES = {
	start: {
		group: "modes",
		summary: h("Enter ordon mode, optionally handing a task to boss right away", "进入 ordon 模式，可选同时给 boss 下达任务"),
		usage: [h("/ordon start [task text]", "/ordon start [任务内容]"), h("/ordon <task text>", "/ordon <任务内容>")],
		details: [
			h(
				"Enter the interactive panel and activate the boss rules; focus switches back to boss.",
				"进入交互面板并激活 boss 规则；焦点自动切回 boss。",
			),
			h(
				"Without arguments it only enters the mode; with arguments the whole text is handed to boss as a task immediately.",
				"不带参数仅进入模式，带参数会立即把整段文字作为任务交给 boss。",
			),
		],
		examples: [h("/ordon start", "/ordon start"), h("/ordon start investigate login timeouts", "/ordon start 排查登录超时问题")],
	},
	attach: {
		group: "modes",
		summary: h("Re-attach the ordon panel while keeping the current task title", "挂上 ordon 面板并保留当前任务标题"),
		usage: [h("/ordon attach", "/ordon attach")],
		details: [
			h(
				"Only re-mounts the status bar and the input shell; the running task title is left untouched.",
				"仅重新挂载状态条与输入框外壳，不会清空当前正在进行的任务标题。",
			),
			h(
				"Unlike a bare `/ordon`: bare `/ordon` clears the current task title, while `attach` keeps it as-is.",
				"与不带参数的 `/ordon` 不同：裸 `/ordon` 会清掉当前任务标题，而 `attach` 原样保留。",
			),
		],
	},
	exit: {
		group: "modes",
		summary: h("Leave the ordon panel (background tasks keep running)", "退出 ordon 面板（后台任务继续运行）"),
		usage: [h("/ordon exit", "/ordon exit")],
		details: [
			h(
				"Removes the status bar and restores pi's default input box; boss stays online and member tasks that are running finish and report to disk.",
				"撤掉状态条并还原 pi 默认输入框；boss 仍在线，后台成员正在执行的任务会继续跑完并落盘报告。",
			),
			h(
				"When boss is idle, Esc alone also exits; when boss is busy the first Esc interrupts the current round and the second one exits.",
				"boss 空闲时直接按 Esc 也可退出；boss 忙时第一下 Esc 中断本轮，第二下退出。",
			),
		],
	},
	init: {
		group: "modes",
		summary: h("Generate a customizable boss persona template for the current team", "在当前团队生成可自定义的 boss 人设模板"),
		usage: [h("/ordon init", "/ordon init")],
		details: [
			h(
				"Writes `agents/boss.md` into the current team directory (an existing file is never overwritten).",
				"在当前团队目录写入 `agents/boss.md`（若已存在不会覆盖）。",
			),
			h(
				"Edit that file to tune boss's communication style; hard system rules are assembled by code and cannot be overridden.",
				"编辑该文件可定制 boss 的沟通风格；系统硬规则由代码拼装，不会被覆盖。",
			),
		],
	},
	switch: {
		group: "modes",
		summary: h("Switch who you talk to directly (boss or a given member)", "切换当前直接对话对象（boss 或指定成员）"),
		usage: [
			h("/ordon switch                      show the current target and the numbered roster", "/ordon switch                     查看当前对话对象与编号名单"),
			h("/ordon switch <no.|codename|name>     message that member directly", "/ordon switch <编号|代号|name>     直接向该成员发消息"),
			h(
				"/ordon switch name:<internal>        switch by exact internal name (for numeric names or duplicate codenames)",
				"/ordon switch name:<内部名>        按精确内部名切换（适用于纯数字名或代号重名）",
			),
			h("/ordon switch boss                 switch back to talking with boss", "/ordon switch boss                切回与 boss 对话"),
		],
		details: [
			h(
				"After switching to a member the input border turns green and your input goes straight to that member, bypassing boss (if they are waiting it becomes extra information, otherwise a task is created).",
				"切到成员后，输入框边框变绿，后续输入直接送给该成员而不经 boss（若对方在 wait 会作为补充信息，否则建单执行）。",
			),
		],
		examples: [h("/ordon switch 1", "/ordon switch 1"), h("/ordon switch nova", "/ordon switch 小满"), h("/ordon switch boss", "/ordon switch boss")],
	},
	status: {
		group: "team",
		summary: h("Show the current roster, states and pending hire approvals", "查看当前团队花名册、状态与待处理雇佣审批"),
		usage: [h("/ordon status", "/ordon status")],
		details: [
			h(
				"Lists the numbers, codenames, internal names, roles, states and current tools of every department and boss-direct member.",
				"列出当前团队各部门与直属成员的编号、代号、内部名、角色、运行状态与当前工具。",
			),
			h(
				"If a hire approval is pending it is opened for confirmation first.",
				"若存在待处理的雇佣审批，会自动先拉起审批确认。",
			),
		],
	},
	hire: {
		group: "team",
		summary: h("Hire members into the roster in batch", "手动批量雇佣成员入册"),
		usage: [
			h("/ordon hire <name>[:codename] ... [--部门 <department>] (alias --dept)", "/ordon hire <name>[:codename] ... [--部门 <部门名>]"),
			h('/ordon hire <name>[:codename] ... [--部门 "<dept with spaces>"] (alias --dept)', '/ordon hire <name>[:codename] ... [--部门 "带空格的名称"]'),
		],
		details: [
			h(
				"`name` is a stable ASCII id (used for files and session names); `codename` is the display name (optional, must not reuse a role word).",
				"`name` 为稳定 ASCII 标识（用于文件与会话名），`codename` 为展示称呼（可选，不得用岗位词）。",
			),
			h(
				"`--部门` must follow all member arguments (the English alias is `--dept`); when omitted the members report directly to boss.",
				"`--部门` 必须写在所有成员参数之后（也支持 `--dept`）；省略时成员直属 boss。",
			),
			h(
				"All valid hires within `maxTeamSize` (default 30) join the roster directly with no approval needed; batches exceeding `maxTeamSize` are refused.",
				"只要招完总人数不超过 `maxTeamSize`（默认 30），所有合法雇佣均直接免审入册；超出上限整批拒绝。",
			),
		],
		examples: [
			h("/ordon hire w1:nova w2:atlas --部门 研发部", "/ordon hire w1:阿岩 w2:小满 --部门 研发部"),
			h('/ordon hire r1:chen --部门 "AI 平台部"', '/ordon hire r1:老陈 --部门 "AI 平台部"'),
		],
	},
	fire: {
		group: "team",
		summary: h("Suspend or fire the given members (recallable within 30 minutes)", "暂离/解雇指定成员（30 分钟内可召回）"),
		usage: [h("/ordon fire <name> [name ...]", "/ordon fire <name> [name ...]")],
		details: [
			h(
				"Stops the target members' current work, archives their scene and removes them from the active roster.",
				"停止目标成员当前工作并将其现场归档，移出在岗花名册。",
			),
			h(
				"Within 30 minutes `/ordon recall <name>` restores them as-is; after that they are archived as departed.",
				"30 分钟内可用 `/ordon recall <name>` 原样召回；超时自动归档离职。",
			),
			h(
				"Unknown switches (e.g. `--force`) are rejected on the spot with zero side effects instead of being silently treated as a plain suspend.",
				"不接受任何开关（如 `--force`）：写了未知开关会当场拒绝且零副作用，不会静默当成普通暂离。",
			),
			h(
				'Member codenames containing spaces must be quoted (e.g. `/ordon fire "Ada Lovelace"`); an unquoted spelling that could also be read as multiple members is refused with a hint to quote it or use the internal id, so nothing is fired by mistake.',
				'含空格的成员代号必须加引号（如 `/ordon fire "Ada Lovelace"`）；未加引号且同时可能被读成多个成员的写法会被拒绝，并提示加引号或改用内部 ID，不会误开除任何成员。',
			),
		],
		examples: [h("/ordon fire w1", "/ordon fire w1"), h("/ordon fire w1 w2", "/ordon fire w1 w2")],
	},
	dept: {
		group: "team",
		summary: h("Manage multi-level department trees (list, create, move members, appoint leads, suspend a department)", "管理多级树形部门（列表、建部/子部门、调人、补任部长、整部门暂离）"),
		usage: [
			h(
				"/ordon dept                                          list every department and boss-direct member as a tree",
				"/ordon dept                                          按树形层级列出全部部门与 boss 直属成员",
			),
			h(
				"/ordon dept new <department> <member> [--parent <parent department>]  create a department or sub-department and appoint that active member as its lead",
				"/ordon dept new <部门名> <成员名> [--parent <父部门>] 新建部门或子部门并任命该在岗成员为部长",
			),
			h(
				"/ordon dept move <department|direct> <member...>          move existing members into the target department or back to boss",
				"/ordon dept move <部门名|direct> <成员名...>          将已有成员调入目标部门或调回直属 boss",
			),
			h(
				"/ordon dept lead <department> <member>                    appoint or replace a department lead while the seat is vacant",
				"/ordon dept lead <部门名> <成员名>                    部长空缺时补任或更换部门部长",
			),
			h(
				"/ordon dept suspend <department> [note]                   put a whole department on temporary leave (every member steps away and can be recalled within 30 minutes; a department with no members is permanently dissolved instead)",
				"/ordon dept suspend <部门名> [说明]                     整部门暂离（成员一起暂离，30 分钟内可整部门召回；没有成员的部门会直接解散，不可召回）",
			),
		],
		details: [
			h(
				"Nested departments are supported (2 department levels by default, i.e. 3 management levels including boss; tune via config.json or `/ordon settings set maxDepartmentDepth <n>` — the interactive settings panel enumerates up to 6 manager levels and deeper levels inherit their parent).",
				"支持多级嵌套部门（默认最多 2 级部门，即含 boss 共 3 级管理层，可在 config.json 或通过 `/ordon settings set maxDepartmentDepth <n>` 调整；交互式设置面板同步枚举封顶 6 级，更深层级默认继承上级）。",
			),
			h(
				'Department names with spaces must be wrapped in double quotes, e.g. `"AI 平台部"`.',
				"带空格的部门名必须用双引号包裹，例如 `\"AI 平台部\"`。",
			),
			h(
				'Member codenames containing spaces must be quoted as well (e.g. `/ordon dept move 研发部 "Ada Lovelace"`); an unquoted span that could mean one member or several is refused with a hint to quote it or use the internal member id.',
				'含空格的成员代号同样必须加引号（如 `/ordon dept move 研发部 "Ada Lovelace"`）；未加引号且可能被读成单个成员或多个成员的写法会被拒绝，并提示加引号或改用内部成员 ID。',
			),
			h(
				"`/ordon dept suspend` is temporary whole-department leave; a department with no members cannot be put on leave, so the CLI dissolves it permanently instead (no recall; its department board is deleted). The CLI has no `dissolve` subcommand: the model-side boss/manager `dept({ action: \"dissolve\" })` also retires empty shells, and additionally refuses any with sub-departments, pending handover or unmerged worktrees.",
				"`/ordon dept suspend` 是整部门暂离；没有成员的部门无法暂离，CLI 会直接永久解散它（不可召回，部门看板会被删除）。CLI 没有 `dissolve` 子命令：模型侧 boss/部长用 `dept({ action: \"dissolve\" })` 也能退掉空壳部门，并额外拒绝仍有子部门、待交接积压或未合入工作树的部门。",
			),
			h(
				"Suspending a department that still has sub-departments re-parents them to the nearest surviving parent; a later recall brings members back but does not restore the original hierarchy.",
				"暂离仍有子部门的部门时，子部门会上挂到最近的上级部门；后续召回只恢复成员，不恢复原层级。",
			),
			h(
				"After department changes the affected members' identity and staffing blocks are refreshed with silent notifications; while a lead seat is vacant receipts and reports go to the handover ledger and are delivered in order once a lead is appointed.",
				"调整部门后会自动刷新受影响成员的身份与编制块并静默通知；部长空缺期间的回执与汇报会自动写入交接簿，补任后按序交付。",
			),
		],
		examples: [
			h("/ordon dept new 研发部 w1", "/ordon dept new 研发部 w1"),
			h("/ordon dept new 平台组 w2 --parent 研发部", "/ordon dept new 平台组 w2 --parent 研发部"),
			h("/ordon dept move 平台组 w3 w4", "/ordon dept move 平台组 w3 w4"),
			h('/ordon dept suspend "AI 平台部" phase closed', '/ordon dept suspend "AI 平台部" 阶段任务已结案'),
		],
	},
	recall: {
		group: "team",
		summary: h("Show the recall list, or recall suspended members / a whole department", "查看待召回名单，或召回暂离成员/整部门"),
		usage: [
			h("/ordon recall                          list recallable members within the 30-minute window", "/ordon recall                          查看 30 分钟窗口内可召回名单"),
			h("/ordon recall <name|codename>           recall a single suspended member", "/ordon recall <name|代号>               召回单个暂离成员"),
			h('/ordon recall --dept <department>          recall a whole department (also --dept="<name with spaces>")', "/ordon recall --dept <部门名>           整部门召回（支持 --dept=\"带空格名\"）"),
		],
		details: [
			h(
				"Recall is only bounded by the active headcount cap and needs no new approval; a member recalled on its own temporarily reports to boss while its department is still gone.",
				"召回仅受在岗硬上限约束，免重新审批；单独召回时若原部门未恢复则暂归直属 boss。",
			),
		],
		examples: [h("/ordon recall", "/ordon recall"), h("/ordon recall w1", "/ordon recall w1"), h('/ordon recall --dept "AI 平台部"', '/ordon recall --dept "AI 平台部"')],
	},
	pause: {
		group: "tasks",
		summary: h("Pause all working members and persist their breakpoints (idle members stay put)", "暂停全部工作中的成员并保存断点（空闲成员不动）"),
		usage: [h("/ordon pause [reason]", "/ordon pause [暂停原因]")],
		details: [
			h(
				"Aborts running or waiting member rounds and persists unfinished tasks together with their isolated working directories.",
				"中止正在运行或等待中的成员回合，并将未完成任务与隔离目录现场持久化保存。",
			),
			h(
				'Idle members stay idle; resume with `/ordon resume` or just say "continue" to boss.',
				"空闲（idle）成员保持 idle；恢复时用 `/ordon resume` 或直接对 boss 说「继续」。",
			),
		],
		examples: [h("/ordon pause", "/ordon pause"), h("/ordon pause switch branches to handle a live incident", "/ordon pause 先切分支处理紧急线上问题")],
	},
	resume: {
		group: "tasks",
		summary: h("Resume paused members and their in-flight tasks", "恢复已暂停的成员与在途任务"),
		usage: [h("/ordon resume", "/ordon resume")],
		details: [
			h(
				"Wakes the original workers at their saved breakpoints and continues unfinished tasks; idle members stay idle.",
				"按保存的断点唤醒原工作成员并续跑未完成任务，空闲成员保持 idle。",
			),
			h('Typing "continue" directly in the chat box also triggers resume.', "也支持在聊天框直接输入「继续」触发恢复。"),
		],
	},
	stop: {
		group: "tasks",
		summary: h("Force-stop the current task of the given members or everyone", "强制停止指定成员或全员当前任务"),
		usage: [h("/ordon stop <member|codename|all>", "/ordon stop <成员名|代号|all>")],
		details: [
			h(
				"Immediately aborts the target's running task and marks it `stopped` (unlike `pause`, no resumable breakpoint is kept).",
				"立即中止目标正在执行的任务并将状态置为 `stopped`（与 `pause` 不同，不会保留续跑断点）。",
			),
		],
		examples: [h("/ordon stop nova", "/ordon stop 小满"), h("/ordon stop all", "/ordon stop all")],
	},
	compact: {
		group: "tasks",
		summary: h("Manually compact the session context of the given members or everyone", "手动压缩指定成员或全员的会话上下文"),
		usage: [h("/ordon compact <member|codename|all> [compaction note]", "/ordon compact <成员名|代号|all> [压缩说明]")],
		details: [
			h(
				"When a member's context grows too long from reuse across tasks, trigger compaction manually and include the highlights that must be kept.",
				"当成员跨任务复用导致上下文过长时，可手动触发压缩并附带需要保留的重点说明。",
			),
			h(
				'A codename containing spaces must be quoted (e.g. `/ordon compact "Ada Lovelace" keep API notes`); an unquoted target that could also be read as a member plus instructions is refused with a hint to quote it or use the internal id, while free-text instructions are preserved verbatim.',
				'含空格的代号必须加引号（如 `/ordon compact "Ada Lovelace" 保留接口说明`）；未加引号的目标若同时可能被读成「成员 + 压缩说明」会被拒绝并提示加引号或改用内部 ID，压缩说明等自由文本原样保留。',
			),
		],
		examples: [
			h("/ordon compact nova", "/ordon compact 小满"),
			h("/ordon compact all keep interface changes and the todo list", "/ordon compact all 保留接口变更与待办清单"),
		],
	},
	delivery: {
		group: "tasks",
		summary: h("Show or switch how member receipts are delivered to boss", "查看或切换下级回执送达 boss 的策略"),
		usage: [
			h("/ordon delivery                 show the current receipt policy", "/ordon delivery                 查看当前回执策略"),
			h(
				"/ordon delivery auto            default: normal completions queue and merge, failures/stalls/blocks cut in immediately",
				"/ordon delivery auto            默认：正常完工排队合并，失败/卡死/阻塞立刻插入",
			),
			h("/ordon delivery steer           every receipt cuts into boss's current turn immediately", "/ordon delivery steer           所有回执立即插入 boss 当前回合"),
			h("/ordon delivery queue           every receipt queues until boss's current turn ends", "/ordon delivery queue           所有回执排队等 boss 本轮结束后再送达"),
		],
		details: [h("Changes are persisted into the current team's `config.json` and survive restarts.", "修改会持久化写入当前团队的 `config.json`，重启后依然生效。")],
	},
	view: {
		group: "insights",
		summary: h("Open the full-screen team overview in the terminal", "打开终端全屏团队全景视图"),
		usage: [h("/ordon view", "/ordon view")],
		details: [
			h(
				"Shows the full multi-level department tree, the live message flow and the `k` five-tab panel (1 task tree / 2 wait tree / 3 plan / 4 history tree / 5 workflows).",
				"展示完整多级部门树、实时消息流水，以及 `k` 五页签面板（1 任务树 / 2 等待树 / 3 计划 / 4 历史树 / 5 工作流）。",
			),
			h(
				"Common shortcuts inside the view: `h` help, `k` task and wait trees, `p` execution plan, `w` workflows (`a` global running overview / `c` code view / `z` density), `q`/`Esc` close.",
				"视图内常用快捷键：`h` 帮助、`k` 任务与等待树、`p` 执行计划、`w` 工作流（`a` 全局运行全景图 / `c` 代码视图 / `z` 切换密度）、`q`/`Esc` 关闭。",
			),
		],
	},
	plan: {
		group: "insights",
		summary: h("Show the three-state execution plans of boss and each member", "查看 boss 与各成员的三态执行计划"),
		usage: [
			h('/ordon plan           open the "Execution plan" tab in the interactive terminal', "/ordon plan           在交互终端打开视图「执行计划」页签"),
			h("/ordon plan --plain   print the current execution plan as plain text", "/ordon plan --plain   以纯文本形式输出当前执行计划"),
		],
		details: [
			h(
				"Aggregates the boss root task and the step progress every member maintains through the `plan` tool (pending / in_progress / done).",
				"汇总展示 boss 根任务与各成员通过 `plan` 工具维护的步骤进度（pending / in_progress / done）。",
			),
		],
	},
	profile: {
		group: "insights",
		summary: h("View or reset objective per-member capability and completion profiles", "查看或重置成员客观履历（熟悉模块、完成与返工记录）"),
		usage: [
			h("/ordon profile                        list all on-duty members' objective profiles", "/ordon profile                        查看全队在岗成员客观履历"),
			h("/ordon profile <member>               show detailed profile of one member (name or codename)", "/ordon profile <成员>                 查看单名成员详细履历（支持 name 或代号）"),
			h("/ordon profile --module <mod>         filter members/departments familiar with a module (alias -m)", "/ordon profile --module <模块>        按熟悉模块筛选成员或部门（别名 -m）"),
			h("/ordon profile reset <member|all>     clear one member's or all members' profiles (alias clear)", "/ordon profile reset <成员|all>       清除单人或全队履历（别名 clear，保留历史账本）"),
		],
		details: [
			h(
				"Records only verifiable facts: familiar modules derived from real touched/reviewed paths, completed task counts, first-pass acceptance counts, rework counts, and recent completed work (no subjective scoring).",
				"仅记录可核验的客观事实：基于真实修改/审查路径归并的熟悉模块、已完成任务数、首次验收通过数、返工次数与最近完成工作（不做主观打分）。",
			),
			h(
				"Models have read-only access via `get_wf({ section: \"profiles\" })`; resetting or clearing profiles is restricted to this CLI command and preserves `task-history.jsonl` and cost metrics.",
				"模型侧仅可通过 `get_wf({ section: \"profiles\" })` 只读查看；清除/重置仅限用户在此 CLI 执行，且不会删除 `task-history.jsonl` 或成本账单。",
			),
		],
		examples: [
			h("/ordon profile", "/ordon profile"),
			h("/ordon profile bai", "/ordon profile bai"),
			h("/ordon profile --module workflow", "/ordon profile --module workflow"),
			h("/ordon profile reset bai", "/ordon profile reset bai"),
			h("/ordon profile reset all", "/ordon profile reset all"),
		],
	},
	cost: {
		group: "insights",
		summary: h("Open the cost & team-efficiency window or print a plain-text report", "打开成本与效能分析窗口或输出纯文本报表"),
		usage: [
			h("/ordon cost [tab] [--detail|-d]            open the full-screen cost & efficiency window", "/ordon cost [页签] [--detail|-d]            打开全屏成本与效能窗口"),
			h("/ordon cost --plain [-d]                   print a plain-text cost & efficiency summary (aliases -p / plain)", "/ordon cost --plain [-d]                    输出纯文本费用与效能汇总（别名 -p / plain）"),
		],
		details: [
			h(
				"Optional initial tab: `overview`(1) summary, `team`(2) efficiency swimlane & bottlenecks, `agents`(3) members, `goals`(4) goal tree, `diag`(5) diagnostics (boss scheduling breakdown, cache/tools/comms; aliases `boss`/`sched`), `turns`(6) turn stream.",
				"可选初始页签：`overview`(1) 总览、`team`(2) 团队效能与泳道、`agents`(3) 成员、`goals`(4) 目标树、`diag`(5) 诊断（Boss 调度成本细分与效率指标、缓存/工具/沟通；别名 `boss`/`sched`）、`turns`(6) 回合流水。",
			),
			h(
				"Offline logs can also be analyzed with the terminal script: `pnpm analyze:tokens -- --team <team>`.",
				"离线分析日志另可使用终端脚本：`pnpm analyze:tokens -- --team <团队名>`。",
			),
		],
		examples: [
			h("/ordon cost", "/ordon cost"),
			h("/ordon cost team", "/ordon cost team"),
			h("/ordon cost goals --plain", "/ordon cost goals --plain"),
			h("/ordon cost --plain --detail", "/ordon cost --plain --detail"),
		],
	},
	worktree: {
		group: "insights",
		summary: h("Inspect, merge or clean up isolated worktrees of parallel writing tasks", "查看、验收合并或清理并行写任务的隔离 worktree"),
		usage: [
			h("/ordon worktree [list]                list every isolated directory and branch of the current team", "/ordon worktree [list]                列出当前团队全部隔离目录与分支"),
			h("/ordon worktree show <taskId>         preview that task's commits, staged, unstaged and untracked diff", "/ordon worktree show <taskId>         预览该任务的提交、暂存、未暂存与未跟踪 diff"),
			h(
				'/ordon worktree merge <taskId> [--squash|--no-ff] [-m "<note>"]  merge back into the baseline branch (root branches squash into one linear commit by default; nested department branches default to --no-ff to keep the baseline and reject --squash) and clean up',
				"/ordon worktree merge <taskId> [--squash|--no-ff] [-m \"<说明>\"]  合回基线分支（根分支默认 squash 线性单提交；嵌套部门分支默认 --no-ff 保基线且不支持 --squash）并清理",
			),
			h(
				"/ordon worktree drop [--force] <taskId>  discard changes and delete the isolated directory and branch (one id at a time; --force may come before or after)",
				"/ordon worktree drop [--force] <taskId>  丢弃改动并删除隔离目录与分支（一次仅一个编号，--force 可前置或后置）",
			),
			h("/ordon worktree drop --all            force-drop every isolated directory of the current team", "/ordon worktree drop --all            批量强制丢弃当前团队全部隔离目录"),
			h("/ordon worktree prune                 safely clean up stale/merged worktrees and orphan branches", "/ordon worktree prune                 安全清理无效/已合并 worktree 与孤儿分支"),
		],
		details: [
			h(
				"Merge conflicts are never silently aborted: the scene and the conflicting files are preserved for manual handling.",
				"合并冲突时不会静默 abort，会保留现场与冲突文件供人工处理。",
			),
			h(
				"`-m` takes exactly one following argument; quote multi-word notes. `--squash` and `--no-ff` are mutually exclusive, and passing both is rejected instead of silently taking the latter.",
				"`-m` 只吃紧跟的一个参数，多词说明请用引号括起来；`--squash` 与 `--no-ff` 互斥，同时给出会被拒绝而不是静默取后者。",
			),
			h(
				"Nested department targets always take the three-way `--no-ff` merge; an explicit `--squash` is rejected before any Git change and leaves the scene intact.",
				"嵌套部门目标固定走 `--no-ff` 三路合并；显式 `--squash` 会在任何 Git 变更前拒绝并保留现场。",
			),
			h("In multi-team mode only the active team's own worktrees and branches are touched.", "多团队模式下仅操作当前激活团队自己的 worktree 与分支，互不干扰。"),
		],
	},
	logs: {
		group: "insights",
		summary: h("Show or clear the user-level global crash log", "查看或清空用户级全局崩溃日志"),
		usage: [
			h("/ordon logs [lines]      show the last N crash-log lines (60 by default, 500 max)", "/ordon logs [行数]      查看最近 N 行崩溃日志（默认 60，上限 500）"),
			h("/ordon logs clear       clear ~/.pi/ordon/logs/crash.log", "/ordon logs clear      清空 ~/.pi/ordon/logs/crash.log"),
		],
		details: [
			h(
				"The crash log lives in your home directory at `~/.pi/ordon/logs/crash.log` and is not affected by the in-project `/ordon clear`.",
				"崩溃日志位于用户主目录 `~/.pi/ordon/logs/crash.log`，不受项目内 `/ordon clear` 影响。",
			),
			h(
				"Runtime warnings (startup/resume/shutdown degradation when headless) go to `[runtime-warning]` blocks in the same file: `cwd:` is the project directory and `summary:` starts with `[team:<name>]`, so a warning can be located across teams.",
				"运行期告警（headless 无 UI 时的启动/恢复/关闭降级）写在同文件 `[runtime-warning]` 块：块内 `cwd:` 是项目目录、`summary:` 以 `[team:<名称>]` 开头，可跨团队直接定位。",
			),
			h(
				"`PI_ORDON_CRASH_LOG` changes the path or disables it with `none`; above 2 MiB the file rotates to `.1`, and `/ordon logs clear` clears that too.",
				"`PI_ORDON_CRASH_LOG` 可改路径或设 `none` 关闭；超过 2 MiB 自动轮转 `.1`，`/ordon logs clear` 一并清空。",
			),
			h(
				"Per-team metrics and token logs are stored separately under `.pi/ordon/teams/<name>/logs/` (the default team is `teams/default/logs/`).",
				"各团队运行指标与 Token 日志独立保存在 `.pi/ordon/teams/<名称>/logs/`（默认团队在 `teams/default/logs/`）。",
			),
		],
	},
	bg: {
		group: "insights",
		summary: h("Inspect running and recent background commands and their live output", "查看运行中及近期的后台任务与实时命令输出"),
		usage: [
			h("/ordon bg                 open the half-screen split viewer (left: task list, right: full command & live output)", "/ordon bg                 打开半屏分栏面板（左：任务列表，右：完整命令与实时输出）"),
			h("/ordon bg --plain         print a plain-text list of all background tasks (aliases -p / plain / list)", "/ordon bg --plain         纯文本列出全部后台任务（别名 -p / plain / list）"),
			h("/ordon bg <id> [lines]    inspect one task (e.g. bg-1) in the viewer, or print its last N lines when lines/--plain is given", "/ordon bg <id> [行数]      打开并定位到指定任务（如 bg-1），给定行数或 --plain 时纯文本打印末尾输出"),
		],
		details: [
			h(
				"Shows all background commands started by boss or any department manager via `bg_task`, with M13-redacted live output.",
				"聚合展示 boss 与各部门部长通过 `bg_task` 启动的全部后台命令，输出全程经 M13 脱敏。",
			),
			h(
				"Inside the half-screen viewer: `↑`/`↓` switches tasks in the left list; `Enter` or `→` focuses the right output pane to scroll (`↑`/`↓`/`PgUp`/`PgDn`/`g`/`G`); `←` or `Esc` returns to the list; `Esc` in the list closes the viewer.",
				"半屏面板内：`↑`/`↓` 切换左侧任务列表；`Enter` 或 `→` 进入右侧命令输出区滚动（`↑`/`↓`/`PgUp`/`PgDn`/`g`/`G`）；`←` 或 `Esc` 返回列表；在列表中按 `Esc` 退出面板。",
			),
		],
		examples: [
			h("/ordon bg", "/ordon bg"),
			h("/ordon bg --plain", "/ordon bg --plain"),
			h("/ordon bg bg-1 100", "/ordon bg bg-1 100"),
		],
	},
	team: {
		group: "cleanup",
		summary: h("Manage multiple independent teams (list, create, switch, clear, delete — transparent to boss)", "管理多个独立团队（列表、创建、切换、清空与删除，对 boss 透明）"),
		usage: [
			h("/ordon team                              list every team (* marks the active one) and its own log paths", "/ordon team                              列出全部团队（* 表示当前激活）与独立日志路径"),
			h("/ordon team create <name> [--stay]       create an independent team and switch to it at once (--stay only creates)", "/ordon team create <名称> [--stay]       新建独立团队并立即切换（加 --stay 仅创建不切换）"),
			h("/ordon team use <name>                   switch to the given team (alias switch; running tasks are paused automatically)", "/ordon team use <名称>                   切换到指定团队（别名 switch；运行中任务自动 pause）"),
			h(
				"/ordon team clear [name] [--force]       clear the given team's state and logs (defaults to the current team; --force force-removes isolated worktrees)",
				"/ordon team clear [名称] [--force]       清空指定团队（默认当前团队）状态与日志（--force 强删隔离目录）",
			),
			h("/ordon team delete <name> [--force]      delete a named team (alias rm; `default` cannot be deleted)", "/ordon team delete <名称> [--force]      删除命名团队（别名 rm；不可删 default）"),
		],
		details: [
			h(
				"All teams live under `.pi/ordon/teams/<name>/` (an unnamed default team is `.pi/ordon/teams/default/`), each keeping its own `logs/`.",
				"所有团队统一保存在 `.pi/ordon/teams/<名称>/`（未取名的默认团队在 `.pi/ordon/teams/default/`），各自独立记录 `logs/`。",
			),
			h(
				"Config precedence is team > project > global > default; a team created via `/ordon team create` writes a self-contained `configSnapshot` (current merged project+global resolved onto defaults) into `.pi/ordon/teams/<name>/config.json` and stays isolated from later project/global edits, while hand-written team configs keep the incremental three-layer merge. Several terminals can bind different teams with `PI_ORDON_TEAM=<name>`.",
				"配置优先级为「团队 > 项目 > 全局 > 默认」；通过 `/ordon team create` 新建的团队会在 `.pi/ordon/teams/<名称>/config.json` 写入基于默认配置解析的自包含 `configSnapshot` 快照（取当时的项目+全局合并结果），不受后续项目/全局配置改动影响，手写或无该标记的团队配置仍按原三层继承增量合并。多终端可用 `PI_ORDON_TEAM=<名称>` 各自绑定不同团队。",
			),
			h(
				"`/ordon team clear` only wipes the target team's state and logs and never the project-level `config.json` or other teams; it is blocked by default while isolated worktrees await review.",
				"`/ordon team clear` 仅清空目标团队状态与日志，不误删项目级 `config.json` 或其他团队；有待验收隔离目录时默认拦截。",
			),
			h(
				"Only the user may switch or clear teams; boss tools and prompts never see these commands.",
				"仅用户可操作切换与清理，不暴露给 boss 工具与提示词。",
			),
		],
		examples: [
			h("/ordon team", "/ordon team"),
			h("/ordon team create perf", "/ordon team create perf"),
			h("/ordon team use default", "/ordon team use default"),
			h("/ordon team clear", "/ordon team clear"),
			h("/ordon team delete perf", "/ordon team delete perf"),
		],
	},
	clear: {
		group: "cleanup",
		summary: h("Clear the project temp directory .pi/ordon/tmp/ (legacy projects also clear .ordon/tmp/; pure temp-file cleanup, no team data touched)", "清空项目临时目录 .pi/ordon/tmp/（仍使用 legacy 项目状态目录的项目也清理 .ordon/tmp/；纯粹临时文件清理，不动任何团队数据）"),
		usage: [
			h("/ordon clear [--tmp]", "/ordon clear [--tmp]"),
			h("/ordon clear --cache", "/ordon clear --cache"),
			h("/ordon clear --all", "/ordon clear --all"),
		],
		details: [
			h(
				"Default (`/ordon clear` / `--tmp`): immediately deletes every temp log, verification script and intermediate artifact under `.pi/ordon/tmp/` (the empty `tmp/` directory itself is kept). Projects still using the legacy project state directory also clear `.ordon/tmp/`; projects using the new state layout never touch the old state directory.",
				"默认（`/ordon clear` / `--tmp`）：立刻删除 `.pi/ordon/tmp/` 内的全部临时日志、验证脚本与中间产物（保留空 `tmp/` 目录本身）；仍使用 legacy 项目状态目录的项目也会清理 `.ordon/tmp/`，已使用新版状态目录的项目不会触碰旧状态目录。",
			),
			h(
				"`--cache` (or `cache`): clears the per-team/per-member Linux sandbox toolchain caches under `.pi/ordon/sandbox-cache/` (Go, Cargo, Gradle, mypy, uv, pip, npm); `--all` (or `all`) clears both `tmp/` and `sandbox-cache/`. Departed temporary members and wiped/deleted teams also reclaim their own cache automatically.",
				"`--cache`（或 `cache`）：清空 `.pi/ordon/sandbox-cache/` 下按团队/成员隔离的 Linux 沙箱构建缓存（Go、Cargo、Gradle、mypy、uv、pip、npm）；`--all`（或 `all`）同时清理 `tmp/` 与 `sandbox-cache/`。临时成员自动离职以及清空/删除团队时也会自动回收对应的沙箱缓存。",
			),
			h(
				"Background sweeps also clear entries untouched for over 24 hours periodically (oldest first once total size passes 200 MiB; entries active within the last hour are kept).",
				"后台也会定期自动清扫超过 24 小时未改动的临时条目（总占用超 200 MiB 时按最旧淘汰，保留最近 1 小时活跃条目）。",
			),
			h(
				"No running task is stopped and no roster, session or worktree is touched; to clear a team use `/ordon team clear [name] [--force]`.",
				"不停止任何运行中的任务，也不触碰任何团队花名册、会话或 worktree；清空团队请使用 `/ordon team clear [名称] [--force]`。",
			),
		],
	},
	wipe: {
		group: "cleanup",
		summary: h("Same as /ordon team clear (legacy name)", "同 /ordon team clear（兼容旧名）"),
		usage: [h("/ordon wipe [team] [--force]", "/ordon wipe [团队名] [--force]")],
		details: [h("Legacy alias of `/ordon team clear`: clears the state and logs of the current or given team.", "`/ordon team clear` 的兼容旧名：清空当前或指定团队的状态与日志。")],
		aliasOf: "team",
	},
	reset: {
		group: "cleanup",
		summary: h("Same as /ordon team clear (legacy name)", "同 /ordon team clear（兼容旧名）"),
		usage: [h("/ordon reset [team] [--force]", "/ordon reset [团队名] [--force]")],
		details: [h("Legacy alias of `/ordon team clear`: clears the state and logs of the current or given team.", "`/ordon team clear` 的兼容旧名：清空当前或指定团队的状态与日志。")],
		aliasOf: "team",
	},
	settings: {
		group: "modes",
		summary: h("Interactively edit ordon config in the session window with instant hot reload (alias setting)", "在会话窗口交互式修改 ordon 配置并立即热生效（别名 setting）"),
		usage: [
			h(
				"/ordon settings                                            open the interactive config panel (search, sub-menus, hot reload)",
				"/ordon settings                                            打开交互式配置面板（支持搜索、子菜单与热生效）",
			),
			h("/ordon settings --plain                                    print every effective config value as plain text", "/ordon settings --plain                                    纯文本打印当前全部生效配置"),
			h(
				"/ordon settings set <key> <value> [--global|--project|--team]  change a value from the CLI with instant hot reload",
				"/ordon settings set <key> <value> [--global|--project|--team]  命令行直接修改并热生效",
			),
		],
		details: [
			h(
				"The interactive panel follows Pi's native `/settings` look (English UI by default, `language` switches between `en`/`zh`; type to search, ↑↓ to select, `←`/`→` to adjust numbers or toggle, Enter for a numeric input box or sub-menu, Esc to go back).",
				"交互界面沿用 Pi 原生 `/settings` 风格（默认英文界面、支持 `language` 切换 `en`/`zh`；直接输入搜索、↑↓ 选择、`←`/`→` 调数值或双向切换、Enter 弹出纯数字输入框或子菜单、Esc 返回）。",
			),
			h(
				"Editable items include the project language (`language`), member compaction (`memberCompaction.bili` / `triggerRatio` / `maxTokens`), clone/role-swap distillation limits (`cloneInlineTokenLimit`), `bossDelivery`, `codemode`, `readonlySandbox`, per-level manager models, thinking levels and skills (`managerModels.<level>` / `managerThinking.<level>` / `managerSkills.<level>`, unset levels inherit their manager) plus `roleModels` / `roleThinking` / `roleSkills` (member skills are all disabled by default; foreground Boss stays unchanged), the direct-span reminder threshold (`directSpanRemindThreshold`, 8 by default, 0 disables; standing direct pools count at 80%), team size/levels (`maxTeamSize`, `maxDepartmentDepth`), timeouts and view effects.",
				"支持修改项目主体语言（`language`）、员工压缩策略（`memberCompaction.bili` / `triggerRatio` / `maxTokens`）、克隆/换角蒸馏阈值（`cloneInlineTokenLimit`）、`bossDelivery`、`codemode`、`readonlySandbox`、按部门层级部长模型、思考强度与 skills（`managerModels.<level>` / `managerThinking.<level>` / `managerSkills.<level>`，未配层级默认继承直属上级）与 `roleModels` / `roleThinking` / `roleSkills`（员工 skills 默认全部不启用，前台 Boss 保持不变）、划分部门直属提醒人数（`directSpanRemindThreshold`，默认 8，0 关闭；直属常驻池按 80% 计入）、团队最大人数与部门层级（`maxTeamSize`、`maxDepartmentDepth`）、超时项与视图动效。",
			),
			h(
				"Every change is written atomically into the selected layer's (global/project/team) `config.json` and applied in place: boss `codemode` and global policies take effect immediately, and affected member sessions finish their in-flight turn before rebuilding with the new config on the next dispatch or reconnect.",
				"所有改动实时原子写入所选层级（全局/项目/团队）的 `config.json` 并原地热生效：Boss `codemode` 与全局策略立刻生效，受影响的成员会话不打断在途回合、在下次派活或重连时自动按新配置重建。",
			),
		],
		examples: [
			h("/ordon settings", "/ordon settings"),
			h("/ordon settings set language zh", "/ordon settings set language zh"),
			h("/ordon settings set maxTeamSize 40", "/ordon settings set maxTeamSize 40"),
			h("/ordon settings set managerModels.2 openai/gpt-5.3-codex", "/ordon settings set managerModels.2 openai/gpt-5.3-codex"),
			h("/ordon settings set roleModels.worker openai/gpt-5-mini --global", "/ordon settings set roleModels.worker openai/gpt-5-mini --global"),
			h("/ordon settings set roleSkills.worker systematic-debugging,ponytail", "/ordon settings set roleSkills.worker systematic-debugging,ponytail"),
		],
	},
	setting: {
		group: "modes",
		summary: h("Same as /ordon settings (short alias)", "同 /ordon settings（便捷别名）"),
		usage: [h("/ordon setting [set <key> <value> | --plain]", "/ordon setting [set <key> <value> | --plain]")],
		details: [h("Short alias of `/ordon settings` with identical behavior.", "`/ordon settings` 的便捷别名，行为完全一致。")],
		aliasOf: "settings",
	},
	doctor: {
		group: "insights",
		summary: h(
			"Check local environment readiness and cross-ledger state consistency (preview/apply safe repairs)",
			"检查本地环境就绪状态与跨账本状态一致性（支持预览与安全幂等修复）",
		),
		usage: [
			h("/ordon doctor [--preview]", "/ordon doctor [--preview]"),
			h("/ordon doctor --env", "/ordon doctor --env"),
			h("/ordon doctor --fix", "/ordon doctor --fix"),
			h("/ordon reconcile [--apply]", "/ordon reconcile [--apply]"),
		],
		details: [
			h(
				"Read-only by default (preview mode): checks local environment readiness (Node.js >= 22.19.0, TypeScript strip-types/dist runtime, Git repository & worktree support, team configuration, runtime version drift, worker/explorer model config, and read-only bwrap sandbox — zero API calls, zero file writes) plus cross-ledger state consistency across `tasks.json`, `workflows.json`, history logs, and worktrees.",
				"默认只读预览：检查本地运行环境就绪状态（Node.js >= 22.19.0、TypeScript 运行时、Git 仓库与 Worktree 支持、团队配置、运行时版本漂移、Worker/Explorer 模型配置及只读 bwrap 沙箱，零模型调用、零写盘），同时预览 `tasks.json`、`workflows.json`、历史日志与工作树的跨账本一致性修复计划。",
			),
			h(
				"Pass `--env` to run only the local environment readiness check; pass `--fix` (or `/ordon reconcile --apply`) to apply safe deterministic state repairs idempotently (doctor never auto-modifies environment or user config).",
				"传入 `--env` 仅执行本地环境就绪检查；传入 `--fix`（或 `/ordon reconcile --apply`）按预览幂等执行安全状态修复（绝不自动修改运行环境或用户配置）。",
			),
		],
		examples: [
			h("/ordon doctor", "/ordon doctor"),
			h("/ordon doctor --env", "/ordon doctor --env"),
			h("/ordon doctor --fix", "/ordon doctor --fix"),
			h("/ordon reconcile --apply", "/ordon reconcile --apply"),
		],
	},
	reconcile: {
		group: "insights",
		summary: h("Alias of /ordon doctor (preview by default; --apply to fix)", "同 /ordon doctor（默认预览，加 --apply 执行修复）"),
		usage: [
			h("/ordon reconcile [--preview]", "/ordon reconcile [--preview]"),
			h("/ordon reconcile --apply", "/ordon reconcile --apply"),
		],
		details: [
			h(
				"Alias of `/ordon doctor`: previews planned cross-ledger state repairs by default, and executes safe idempotent repairs with `--apply` (or `--fix`).",
				"`/ordon doctor` 的别名：默认预览预计状态变更，加 `--apply`（或 `--fix`）幂等执行安全修复。",
			),
		],
		aliasOf: "doctor",
	},
	help: {
		group: "modes",
		summary: h("Show the full /ordon command overview or the help of a given subcommand", "查看全部 /ordon 命令总览或指定子命令帮助"),
		usage: [
			h("/ordon -h", "/ordon -h"),
			h("/ordon --help", "/ordon --help"),
			h("/ordon help [subcommand]", "/ordon help [子命令]"),
			h("/ordon <subcommand> -h", "/ordon <子命令> -h"),
		],
		details: [
			h(
				"Without arguments it shows the grouped overview of every dedicated command; given a subcommand name it shows that command's full usage and examples.",
				"不带参数展示全部专属命令分组总览；传入子命令名展示该命令的完整用法与示例。",
			),
		],
		examples: [h("/ordon -h", "/ordon -h"), h("/ordon help team", "/ordon help team"), h("/ordon worktree -h", "/ordon worktree -h")],
	},
} as const satisfies Record<string, CommandHelpEntry>;

export type OrdonSubcommand = keyof typeof HELP_ENTRIES;

/** Full `/ordon` subcommand list (bound to the help table's single source of truth so no help entry can be missed). */
export const SUBCOMMAND_LIST = Object.keys(HELP_ENTRIES) as OrdonSubcommand[];

/**
 * Static description registered on Pi's `/ordon` command (the only command list a user sees without `/ordon -h`).
 * At registration time there is no runtime to read the language from, so English and Chinese are juxtaposed and the zh copy
 * is kept verbatim; `/ordon -h` remains the authority for detailed language. The `a|b|c` list is generated from the help
 * table with alias entries filtered out, so a new primary subcommand can never be forgotten here.
 */
const PRIMARY_COMMAND_LIST = (Object.keys(HELP_ENTRIES) as OrdonSubcommand[])
	.filter((name) => !("aliasOf" in HELP_ENTRIES[name]))
	.join("|");

export const ORDON_COMMAND_DESCRIPTION =
	`Enter ordon mode / manage teams (-h for full usage): ${PRIMARY_COMMAND_LIST}; any other text is taken as the task` +
	` · 进入 ordon 模式 / 管理团队（-h 查看全部用法）：${PRIMARY_COMMAND_LIST}；其余文字整串当任务`;

const GROUP_ORDER: readonly HelpGroup[] = ["modes", "team", "tasks", "insights", "cleanup"];

/** Subcommands with free-form text: treat `-h`/`--help` as a help request only when it is the sole argument, so natural-language text containing `-h` is not intercepted. */
const FREE_TEXT_SUBCOMMANDS = new Set<string>(["start", "pause"]);

/** Whether the subcommand arguments request `-h` / `--help`. */
export function isSubcommandHelpRequest(sub: string, rest: readonly string[]): boolean {
	if (rest.length === 0) return false;
	const isFlag = (token: string) => token === "-h" || token === "--help";
	if (FREE_TEXT_SUBCOMMANDS.has(sub)) {
		return rest.length === 1 && isFlag(rest[0]!);
	}
	if (sub === "compact") {
		return isFlag(rest[0]!) || (rest.length === 2 && isFlag(rest[1]!));
	}
	return rest.some(isFlag);
}

export interface PrimarySubcommandSummary {
	name: OrdonSubcommand;
	group: HelpGroup;
	groupLabel: string;
	summary: string;
}

/** Structured list of primary `/ordon` subcommands (excluding aliases) in canonical display order for docs sync & help. */
export function listPrimarySubcommands(lang: OrdonLanguage = "en"): PrimarySubcommandSummary[] {
	const out: PrimarySubcommandSummary[] = [];
	for (const group of GROUP_ORDER) {
		const groupLabel = pickLang(lang, GROUP_LABELS[group]);
		for (const name of SUBCOMMAND_LIST) {
			const entry: CommandHelpEntry = HELP_ENTRIES[name];
			if (entry.group !== group || entry.aliasOf) continue;
			out.push({ name, group, groupLabel, summary: pickLang(lang, entry.summary) });
		}
	}
	return out;
}

/** Renders the full `/ordon -h` command overview (`lang` defaults to `en`, same rule as `DEFAULT_CONFIG.language`). */
export function formatAllCommandsHelp(lang: OrdonLanguage = "en"): string {
	const lines: string[] = [pickLang(lang, SHELL_TEXT.overviewTitle), ""];
	for (const group of GROUP_ORDER) {
		lines.push(`[${pickLang(lang, GROUP_LABELS[group])}]`);
		for (const name of SUBCOMMAND_LIST) {
			const entry: CommandHelpEntry = HELP_ENTRIES[name];
			if (entry.group !== group || entry.aliasOf) continue;
			lines.push(`  /ordon ${name.padEnd(10)} ${pickLang(lang, entry.summary)}`);
		}
		lines.push("");
	}
	lines.push(pickLang(lang, SHELL_TEXT.overviewHint));
	return lines.join("\n");
}

/** Renders the `-h` detail help of one subcommand; unknown commands return undefined. `lang` defaults to `en`. */
export function formatSubcommandHelp(rawName: string, lang: OrdonLanguage = "en"): string | undefined {
	const key = rawName.trim().toLowerCase().replace(/^\/ordon\s+/, "");
	if (!Object.hasOwn(HELP_ENTRIES, key)) return undefined;
	const entry: CommandHelpEntry = HELP_ENTRIES[key as OrdonSubcommand];
	const lines: string[] = [
		`/ordon ${key} —— ${pickLang(lang, entry.summary)}`,
		"",
		pickLang(lang, SHELL_TEXT.usage),
		...entry.usage.map((u) => `  ${pickLang(lang, u)}`),
	];
	if (entry.details.length > 0) {
		lines.push("", pickLang(lang, SHELL_TEXT.details), ...entry.details.map((d) => `  - ${pickLang(lang, d)}`));
	}
	if (entry.examples && entry.examples.length > 0) {
		lines.push("", pickLang(lang, SHELL_TEXT.examples), ...entry.examples.map((e) => `  ${pickLang(lang, e)}`));
	}
	return lines.join("\n");
}
