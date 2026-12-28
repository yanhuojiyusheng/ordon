/**
 * `-h` / `--help` definitions for every `/steward`-specific command (single source of truth).
 *
 * Rules:
 * - Every subcommand registered in `SUBCOMMANDS` must have a help entry here; TypeScript enforces completeness at compile time;
 * - `/steward -h`, `/steward --help` and `/steward help` print the overview;
 * - `/steward [sub] -h`, `/steward [sub] --help` and `/steward help [sub]` print that command's detailed usage and examples;
 * - All help copy is bilingual (`en` default, `zh` kept verbatim); entry copy goes through the local `h(en, zh)` helper, with no separate i18n semantics.
 */

import { pickLang, type BilingualText, type StewardLanguage } from "../i18n/index.js";

/** Bilingual constructor with `en` first and `zh` second (argument order matches `pickLang(lang, text)`). */
const h = (en: string, zh: string): BilingualText => ({ en, zh });

/** Group keys for the `/steward -h` overview: stable ASCII ids; display names live in `GROUP_LABELS`. */
export type HelpGroup = "modes" | "team" | "tasks" | "insights" | "cleanup";

export interface CommandHelpEntry {
	/** Category key used to group the `/steward -h` overview. */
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
		"pi-steward command overview (/steward <task> enters the mode and hands the task to boss)",
		"pi-steward 专属命令总览（/steward <任务> 直接进入模式并派给 boss）",
	),
	overviewHint: h(
		"Hint: append -h / --help to any subcommand for full usage and examples (e.g. /steward team -h, /steward worktree -h).",
		"提示：任一子命令加 -h / --help 可查看详细用法与示例（如 /steward team -h、/steward worktree -h）。",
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
		summary: h("Enter steward mode, optionally handing a task to boss right away", "进入 steward 模式，可选同时给 boss 下达任务"),
		usage: [h("/steward start [task text]", "/steward start [任务内容]"), h("/steward <task text>", "/steward <任务内容>")],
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
		examples: [h("/steward start", "/steward start"), h("/steward start investigate login timeouts", "/steward start 排查登录超时问题")],
	},
	attach: {
		group: "modes",
		summary: h("Re-attach the steward panel while keeping the current task title", "挂上 steward 面板并保留当前任务标题"),
		usage: [h("/steward attach", "/steward attach")],
		details: [
			h(
				"Only re-mounts the status bar and the input shell; the running task title is left untouched.",
				"仅重新挂载状态条与输入框外壳，不会清空当前正在进行的任务标题。",
			),
			h(
				"Unlike a bare `/steward`: bare `/steward` clears the current task title, while `attach` keeps it as-is.",
				"与不带参数的 `/steward` 不同：裸 `/steward` 会清掉当前任务标题，而 `attach` 原样保留。",
			),
		],
	},
	exit: {
		group: "modes",
		summary: h("Leave the steward panel (background tasks keep running)", "退出 steward 面板（后台任务继续运行）"),
		usage: [h("/steward exit", "/steward exit")],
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
		usage: [h("/steward init", "/steward init")],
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
			h("/steward switch                      show the current target and the numbered roster", "/steward switch                     查看当前对话对象与编号名单"),
			h("/steward switch <no.|codename|name>     message that member directly", "/steward switch <编号|代号|name>     直接向该成员发消息"),
			h(
				"/steward switch name:<internal>        switch by exact internal name (for numeric names or duplicate codenames)",
				"/steward switch name:<内部名>        按精确内部名切换（适用于纯数字名或代号重名）",
			),
			h("/steward switch boss                 switch back to talking with boss", "/steward switch boss                切回与 boss 对话"),
		],
		details: [
			h(
				"After switching to a member the input border turns green and your input goes straight to that member, bypassing boss (if they are waiting it becomes extra information, otherwise a task is created).",
				"切到成员后，输入框边框变绿，后续输入直接送给该成员而不经 boss（若对方在 wait 会作为补充信息，否则建单执行）。",
			),
		],
		examples: [h("/steward switch 1", "/steward switch 1"), h("/steward switch nova", "/steward switch 小满"), h("/steward switch boss", "/steward switch boss")],
	},
	status: {
		group: "team",
		summary: h("Show the current roster, states and pending hire approvals", "查看当前团队花名册、状态与待处理雇佣审批"),
		usage: [h("/steward status", "/steward status")],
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
			h("/steward hire <name>[:codename] ... [--部门 <department>] (alias --dept)", "/steward hire <name>[:codename] ... [--部门 <部门名>]"),
			h('/steward hire <name>[:codename] ... [--部门 "<dept with spaces>"] (alias --dept)', '/steward hire <name>[:codename] ... [--部门 "带空格的名称"]'),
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
			h("/steward hire w1:nova w2:atlas --部门 研发部", "/steward hire w1:阿岩 w2:小满 --部门 研发部"),
			h('/steward hire r1:chen --部门 "AI 平台部"', '/steward hire r1:老陈 --部门 "AI 平台部"'),
		],
	},
	fire: {
		group: "team",
		summary: h("Suspend or fire the given members (recallable within 30 minutes)", "暂离/解雇指定成员（30 分钟内可召回）"),
		usage: [h("/steward fire <name> [name ...]", "/steward fire <name> [name ...]")],
		details: [
			h(
				"Stops the target members' current work, archives their scene and removes them from the active roster.",
				"停止目标成员当前工作并将其现场归档，移出在岗花名册。",
			),
			h(
				"Within 30 minutes `/steward recall <name>` restores them as-is; after that they are archived as departed.",
				"30 分钟内可用 `/steward recall <name>` 原样召回；超时自动归档离职。",
			),
			h(
				"Unknown switches (e.g. `--force`) are rejected on the spot with zero side effects instead of being silently treated as a plain suspend.",
				"不接受任何开关（如 `--force`）：写了未知开关会当场拒绝且零副作用，不会静默当成普通暂离。",
			),
			h(
				'Member codenames containing spaces must be quoted (e.g. `/steward fire "Ada Lovelace"`); an unquoted spelling that could also be read as multiple members is refused with a hint to quote it or use the internal id, so nothing is fired by mistake.',
				'含空格的成员代号必须加引号（如 `/steward fire "Ada Lovelace"`）；未加引号且同时可能被读成多个成员的写法会被拒绝，并提示加引号或改用内部 ID，不会误开除任何成员。',
			),
		],
		examples: [h("/steward fire w1", "/steward fire w1"), h("/steward fire w1 w2", "/steward fire w1 w2")],
	},
	dept: {
		group: "team",
		summary: h("Manage multi-level department trees (list, create, move members, appoint leads, suspend a department)", "管理多级树形部门（列表、建部/子部门、调人、补任部长、整部门暂离）"),
		usage: [
			h(
				"/steward dept                                          list every department and boss-direct member as a tree",
				"/steward dept                                          按树形层级列出全部部门与 boss 直属成员",
			),
			h(
				"/steward dept new <department> <member> [--parent <parent department>]  create a department or sub-department and appoint that active member as its lead",
				"/steward dept new <部门名> <成员名> [--parent <父部门>] 新建部门或子部门并任命该在岗成员为部长",
			),
			h(
				"/steward dept move <department|direct> <member...>          move existing members into the target department or back to boss",
				"/steward dept move <部门名|direct> <成员名...>          将已有成员调入目标部门或调回直属 boss",
			),
			h(
				"/steward dept lead <department> <member>                    appoint or replace a department lead while the seat is vacant",
				"/steward dept lead <部门名> <成员名>                    部长空缺时补任或更换部门部长",
			),
			h(
				"/steward dept suspend <department> [note]                   put a whole department on temporary leave (every member steps away and can be recalled within 30 minutes; a department with no members is permanently dissolved instead)",
				"/steward dept suspend <部门名> [说明]                     整部门暂离（成员一起暂离，30 分钟内可整部门召回；没有成员的部门会直接解散，不可召回）",
			),
		],
		details: [
			h(
				"Nested departments are supported (2 department levels by default, i.e. 3 management levels including boss; tune via config.json or `/steward settings set maxDepartmentDepth <n>` — the interactive settings panel enumerates up to 6 manager levels and deeper levels inherit their parent).",
				"支持多级嵌套部门（默认最多 2 级部门，即含 boss 共 3 级管理层，可在 config.json 或通过 `/steward settings set maxDepartmentDepth <n>` 调整；交互式设置面板同步枚举封顶 6 级，更深层级默认继承上级）。",
			),
			h(
				'Department names with spaces must be wrapped in double quotes, e.g. `"AI 平台部"`.',
				"带空格的部门名必须用双引号包裹，例如 `\"AI 平台部\"`。",
			),
			h(
				'Member codenames containing spaces must be quoted as well (e.g. `/steward dept move 研发部 "Ada Lovelace"`); an unquoted span that could mean one member or several is refused with a hint to quote it or use the internal member id.',
				'含空格的成员代号同样必须加引号（如 `/steward dept move 研发部 "Ada Lovelace"`）；未加引号且可能被读成单个成员或多个成员的写法会被拒绝，并提示加引号或改用内部成员 ID。',
			),
			h(
				"`/steward dept suspend` is temporary whole-department leave; a department with no members cannot be put on leave, so the CLI dissolves it permanently instead (no recall; its department board is deleted). The CLI has no `dissolve` subcommand: the model-side boss/manager `dept({ action: \"dissolve\" })` also retires empty shells, and additionally refuses any with sub-departments, pending handover or unmerged worktrees.",
				"`/steward dept suspend` 是整部门暂离；没有成员的部门无法暂离，CLI 会直接永久解散它（不可召回，部门看板会被删除）。CLI 没有 `dissolve` 子命令：模型侧 boss/部长用 `dept({ action: \"dissolve\" })` 也能退掉空壳部门，并额外拒绝仍有子部门、待交接积压或未合入工作树的部门。",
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
			h("/steward dept new 研发部 w1", "/steward dept new 研发部 w1"),
			h("/steward dept new 平台组 w2 --parent 研发部", "/steward dept new 平台组 w2 --parent 研发部"),
			h("/steward dept move 平台组 w3 w4", "/steward dept move 平台组 w3 w4"),
			h('/steward dept suspend "AI 平台部" phase closed', '/steward dept suspend "AI 平台部" 阶段任务已结案'),
		],
	},
	recall: {
		group: "team",
		summary: h("Show the recall list, or recall suspended members / a whole department", "查看待召回名单，或召回暂离成员/整部门"),
		usage: [
			h("/steward recall                          list recallable members within the 30-minute window", "/steward recall                          查看 30 分钟窗口内可召回名单"),
			h("/steward recall <name|codename>           recall a single suspended member", "/steward recall <name|代号>               召回单个暂离成员"),
			h('/steward recall --dept <department>          recall a whole department (also --dept="<name with spaces>")', "/steward recall --dept <部门名>           整部门召回（支持 --dept=\"带空格名\"）"),
		],
		details: [
			h(
				"Recall is only bounded by the active headcount cap and needs no new approval; a member recalled on its own temporarily reports to boss while its department is still gone.",
				"召回仅受在岗硬上限约束，免重新审批；单独召回时若原部门未恢复则暂归直属 boss。",
			),
		],
		examples: [h("/steward recall", "/steward recall"), h("/steward recall w1", "/steward recall w1"), h('/steward recall --dept "AI 平台部"', '/steward recall --dept "AI 平台部"')],
	},
	pause: {
		group: "tasks",
		summary: h("Pause all working members and persist their breakpoints (idle members stay put)", "暂停全部工作中的成员并保存断点（空闲成员不动）"),
		usage: [h("/steward pause [reason]", "/steward pause [暂停原因]")],
		details: [
			h(
				"Aborts running or waiting member rounds and persists unfinished tasks together with their isolated working directories.",
				"中止正在运行或等待中的成员回合，并将未完成任务与隔离目录现场持久化保存。",
			),
			h(
				'Idle members stay idle; resume with `/steward resume` or just say "continue" to boss.',
				"空闲（idle）成员保持 idle；恢复时用 `/steward resume` 或直接对 boss 说「继续」。",
			),
		],
		examples: [h("/steward pause", "/steward pause"), h("/steward pause switch branches to handle a live incident", "/steward pause 先切分支处理紧急线上问题")],
	},
	resume: {
		group: "tasks",
		summary: h("Resume paused members and their in-flight tasks", "恢复已暂停的成员与在途任务"),
		usage: [h("/steward resume", "/steward resume")],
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
		usage: [h("/steward stop <member|codename|all>", "/steward stop <成员名|代号|all>")],
		details: [
			h(
				"Immediately aborts the target's running task and marks it `stopped` (unlike `pause`, no resumable breakpoint is kept).",
				"立即中止目标正在执行的任务并将状态置为 `stopped`（与 `pause` 不同，不会保留续跑断点）。",
			),
		],
		examples: [h("/steward stop nova", "/steward stop 小满"), h("/steward stop all", "/steward stop all")],
	},
	compact: {
		group: "tasks",
		summary: h("Manually compact the session context of the given members or everyone", "手动压缩指定成员或全员的会话上下文"),
		usage: [h("/steward compact <member|codename|all> [compaction note]", "/steward compact <成员名|代号|all> [压缩说明]")],
		details: [
			h(
				"When a member's context grows too long from reuse across tasks, trigger compaction manually and include the highlights that must be kept.",
				"当成员跨任务复用导致上下文过长时，可手动触发压缩并附带需要保留的重点说明。",
			),
			h(
				'A codename containing spaces must be quoted (e.g. `/steward compact "Ada Lovelace" keep API notes`); an unquoted target that could also be read as a member plus instructions is refused with a hint to quote it or use the internal id, while free-text instructions are preserved verbatim.',
				'含空格的代号必须加引号（如 `/steward compact "Ada Lovelace" 保留接口说明`）；未加引号的目标若同时可能被读成「成员 + 压缩说明」会被拒绝并提示加引号或改用内部 ID，压缩说明等自由文本原样保留。',
			),
		],
		examples: [
			h("/steward compact nova", "/steward compact 小满"),
			h("/steward compact all keep interface changes and the todo list", "/steward compact all 保留接口变更与待办清单"),
		],
	},
	delivery: {
		group: "tasks",
		summary: h("Show or switch how member receipts are delivered to boss", "查看或切换下级回执送达 boss 的策略"),
		usage: [
			h("/steward delivery                 show the current receipt policy", "/steward delivery                 查看当前回执策略"),
			h(
				"/steward delivery auto            default: normal completions queue and merge, failures/stalls/blocks cut in immediately",
				"/steward delivery auto            默认：正常完工排队合并，失败/卡死/阻塞立刻插入",
			),
			h("/steward delivery steer           every receipt cuts into boss's current turn immediately", "/steward delivery steer           所有回执立即插入 boss 当前回合"),
			h("/steward delivery queue           every receipt queues until boss's current turn ends", "/steward delivery queue           所有回执排队等 boss 本轮结束后再送达"),
		],
		details: [h("Changes are persisted into the current team's `config.json` and survive restarts.", "修改会持久化写入当前团队的 `config.json`，重启后依然生效。")],
	},
	view: {
		group: "insights",
		summary: h("Open the full-screen team overview in the terminal", "打开终端全屏团队全景视图"),
		usage: [h("/steward view", "/steward view")],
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
			h('/steward plan           open the "Execution plan" tab in the interactive terminal', "/steward plan           在交互终端打开视图「执行计划」页签"),
			h("/steward plan --plain   print the current execution plan as plain text", "/steward plan --plain   以纯文本形式输出当前执行计划"),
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
			h("/steward profile                        list all on-duty members' objective profiles", "/steward profile                        查看全队在岗成员客观履历"),
			h("/steward profile <member>               show detailed profile of one member (name or codename)", "/steward profile <成员>                 查看单名成员详细履历（支持 name 或代号）"),
			h("/steward profile --module <mod>         filter members/departments familiar with a module (alias -m)", "/steward profile --module <模块>        按熟悉模块筛选成员或部门（别名 -m）"),
			h("/steward profile reset <member|all>     clear one member's or all members' profiles (alias clear)", "/steward profile reset <成员|all>       清除单人或全队履历（别名 clear，保留历史账本）"),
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
			h("/steward profile", "/steward profile"),
			h("/steward profile bai", "/steward profile bai"),
			h("/steward profile --module workflow", "/steward profile --module workflow"),
			h("/steward profile reset bai", "/steward profile reset bai"),
			h("/steward profile reset all", "/steward profile reset all"),
		],
	},
	cost: {
		group: "insights",
		summary: h("Open the cost & team-efficiency window or print a plain-text report", "打开成本与效能分析窗口或输出纯文本报表"),
		usage: [
			h("/steward cost [tab] [--detail|-d]            open the full-screen cost & efficiency window", "/steward cost [页签] [--detail|-d]            打开全屏成本与效能窗口"),
			h("/steward cost --plain [-d]                   print a plain-text cost & efficiency summary (aliases -p / plain)", "/steward cost --plain [-d]                    输出纯文本费用与效能汇总（别名 -p / plain）"),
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
			h("/steward cost", "/steward cost"),
			h("/steward cost team", "/steward cost team"),
			h("/steward cost goals --plain", "/steward cost goals --plain"),
			h("/steward cost --plain --detail", "/steward cost --plain --detail"),
		],
	},
	worktree: {
		group: "insights",
		summary: h("Inspect, merge or clean up isolated worktrees of parallel writing tasks", "查看、验收合并或清理并行写任务的隔离 worktree"),
		usage: [
			h("/steward worktree [list]                list every isolated directory and branch of the current team", "/steward worktree [list]                列出当前团队全部隔离目录与分支"),
			h("/steward worktree show <taskId>         preview that task's commits, staged, unstaged and untracked diff", "/steward worktree show <taskId>         预览该任务的提交、暂存、未暂存与未跟踪 diff"),
			h(
				'/steward worktree merge <taskId> [--squash|--no-ff] [-m "<note>"]  merge back into the baseline branch (root branches squash into one linear commit by default; nested department branches default to --no-ff to keep the baseline and reject --squash) and clean up',
				"/steward worktree merge <taskId> [--squash|--no-ff] [-m \"<说明>\"]  合回基线分支（根分支默认 squash 线性单提交；嵌套部门分支默认 --no-ff 保基线且不支持 --squash）并清理",
			),
			h(
				"/steward worktree drop [--force] <taskId>  discard changes and delete the isolated directory and branch (one id at a time; --force may come before or after)",
				"/steward worktree drop [--force] <taskId>  丢弃改动并删除隔离目录与分支（一次仅一个编号，--force 可前置或后置）",
			),
			h("/steward worktree drop --all            force-drop every isolated directory of the current team", "/steward worktree drop --all            批量强制丢弃当前团队全部隔离目录"),
			h("/steward worktree prune                 safely clean up stale/merged worktrees and orphan branches", "/steward worktree prune                 安全清理无效/已合并 worktree 与孤儿分支"),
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
			h("/steward logs [lines]      show the last N crash-log lines (60 by default, 500 max)", "/steward logs [行数]      查看最近 N 行崩溃日志（默认 60，上限 500）"),
			h("/steward logs clear       clear ~/.pi/steward/logs/crash.log", "/steward logs clear      清空 ~/.pi/steward/logs/crash.log"),
		],
		details: [
			h(
				"The crash log lives in your home directory at `~/.pi/steward/logs/crash.log` and is not affected by the in-project `/steward clear`.",
				"崩溃日志位于用户主目录 `~/.pi/steward/logs/crash.log`，不受项目内 `/steward clear` 影响。",
			),
			h(
				"Runtime warnings (startup/resume/shutdown degradation when headless) go to `[runtime-warning]` blocks in the same file: `cwd:` is the project directory and `summary:` starts with `[team:<name>]`, so a warning can be located across teams.",
				"运行期告警（headless 无 UI 时的启动/恢复/关闭降级）写在同文件 `[runtime-warning]` 块：块内 `cwd:` 是项目目录、`summary:` 以 `[team:<名称>]` 开头，可跨团队直接定位。",
			),
			h(
				"`PI_STEWARD_CRASH_LOG` changes the path or disables it with `none`; above 2 MiB the file rotates to `.1`, and `/steward logs clear` clears that too.",
				"`PI_STEWARD_CRASH_LOG` 可改路径或设 `none` 关闭；超过 2 MiB 自动轮转 `.1`，`/steward logs clear` 一并清空。",
			),
			h(
				"Per-team metrics and token logs are stored separately under `.pi/steward/teams/<name>/logs/` (the default team is `teams/default/logs/`).",
				"各团队运行指标与 Token 日志独立保存在 `.pi/steward/teams/<名称>/logs/`（默认团队在 `teams/default/logs/`）。",
			),
		],
	},
	bg: {
		group: "insights",
		summary: h("Inspect running and recent background commands and their live output", "查看运行中及近期的后台任务与实时命令输出"),
		usage: [
			h("/steward bg                 open the half-screen split viewer (left: task list, right: full command & live output)", "/steward bg                 打开半屏分栏面板（左：任务列表，右：完整命令与实时输出）"),
			h("/steward bg --plain         print a plain-text list of all background tasks (aliases -p / plain / list)", "/steward bg --plain         纯文本列出全部后台任务（别名 -p / plain / list）"),
			h("/steward bg <id> [lines]    inspect one task (e.g. bg-1) in the viewer, or print its last N lines when lines/--plain is given", "/steward bg <id> [行数]      打开并定位到指定任务（如 bg-1），给定行数或 --plain 时纯文本打印末尾输出"),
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
			h("/steward bg", "/steward bg"),
			h("/steward bg --plain", "/steward bg --plain"),
			h("/steward bg bg-1 100", "/steward bg bg-1 100"),
		],
	},
	team: {
		group: "cleanup",
		summary: h("Manage multiple independent teams (list, create, switch, clear, delete — transparent to boss)", "管理多个独立团队（列表、创建、切换、清空与删除，对 boss 透明）"),
		usage: [
			h("/steward team                              list every team (* marks the active one) and its own log paths", "/steward team                              列出全部团队（* 表示当前激活）与独立日志路径"),
			h("/steward team create <name> [--stay]       create an independent team and switch to it at once (--stay only creates)", "/steward team create <名称> [--stay]       新建独立团队并立即切换（加 --stay 仅创建不切换）"),
			h("/steward team use <name>                   switch to the given team (alias switch; running tasks are paused automatically)", "/steward team use <名称>                   切换到指定团队（别名 switch；运行中任务自动 pause）"),
			h(
				"/steward team clear [name] [--force]       clear the given team's state and logs (defaults to the current team; --force force-removes isolated worktrees)",
				"/steward team clear [名称] [--force]       清空指定团队（默认当前团队）状态与日志（--force 强删隔离目录）",
			),
			h("/steward team delete <name> [--force]      delete a named team (alias rm; `default` cannot be deleted)", "/steward team delete <名称> [--force]      删除命名团队（别名 rm；不可删 default）"),
		],
		details: [
			h(
				"All teams live under `.pi/steward/teams/<name>/` (an unnamed default team is `.pi/steward/teams/default/`), each keeping its own `logs/`.",
				"所有团队统一保存在 `.pi/steward/teams/<名称>/`（未取名的默认团队在 `.pi/steward/teams/default/`），各自独立记录 `logs/`。",
			),
			h(
				"Config precedence is team > project > global > default; a team created via `/steward team create` writes a self-contained `configSnapshot` (current merged project+global resolved onto defaults) into `.pi/steward/teams/<name>/config.json` and stays isolated from later project/global edits, while hand-written team configs keep the incremental three-layer merge. Several terminals can bind different teams with `PI_STEWARD_TEAM=<name>`.",
				"配置优先级为「团队 > 项目 > 全局 > 默认」；通过 `/steward team create` 新建的团队会在 `.pi/steward/teams/<名称>/config.json` 写入基于默认配置解析的自包含 `configSnapshot` 快照（取当时的项目+全局合并结果），不受后续项目/全局配置改动影响，手写或无该标记的团队配置仍按原三层继承增量合并。多终端可用 `PI_STEWARD_TEAM=<名称>` 各自绑定不同团队。",
			),
			h(
				"`/steward team clear` only wipes the target team's state and logs and never the project-level `config.json` or other teams; it is blocked by default while isolated worktrees await review.",
				"`/steward team clear` 仅清空目标团队状态与日志，不误删项目级 `config.json` 或其他团队；有待验收隔离目录时默认拦截。",
			),
			h(
				"Only the user may switch or clear teams; boss tools and prompts never see these commands.",
				"仅用户可操作切换与清理，不暴露给 boss 工具与提示词。",
			),
		],
		examples: [
			h("/steward team", "/steward team"),
			h("/steward team create perf", "/steward team create perf"),
			h("/steward team use default", "/steward team use default"),
			h("/steward team clear", "/steward team clear"),
			h("/steward team delete perf", "/steward team delete perf"),
		],
	},
	clear: {
		group: "cleanup",
		summary: h("Clear the project temp directory .pi/steward/tmp/ (pure temp-file cleanup, no team data touched)", "清空项目临时目录 .pi/steward/tmp/（纯粹临时文件清理，不动任何团队数据）"),
		usage: [
			h("/steward clear [--tmp]", "/steward clear [--tmp]"),
			h("/steward clear --cache", "/steward clear --cache"),
			h("/steward clear --all", "/steward clear --all"),
		],
		details: [
			h(
				"Default (`/steward clear` / `--tmp`): immediately deletes every temp log, verification script and intermediate artifact under `.pi/steward/tmp/` (the empty `tmp/` directory itself is kept).",
				"默认（`/steward clear` / `--tmp`）：立刻删除 `.pi/steward/tmp/` 内的全部临时日志、验证脚本与中间产物（保留空 `tmp/` 目录本身）。",
			),
			h(
				"`--cache` (or `cache`): clears the per-team/per-member Linux sandbox toolchain caches under `.pi/steward/sandbox-cache/` (Go, Cargo, Gradle, mypy, uv, pip, npm); `--all` (or `all`) clears both `tmp/` and `sandbox-cache/`. Departed temporary members and wiped/deleted teams also reclaim their own cache automatically.",
				"`--cache`（或 `cache`）：清空 `.pi/steward/sandbox-cache/` 下按团队/成员隔离的 Linux 沙箱构建缓存（Go、Cargo、Gradle、mypy、uv、pip、npm）；`--all`（或 `all`）同时清理 `tmp/` 与 `sandbox-cache/`。临时成员自动离职以及清空/删除团队时也会自动回收对应的沙箱缓存。",
			),
			h(
				"Background sweeps also clear entries untouched for over 24 hours periodically (oldest first once total size passes 200 MiB; entries active within the last hour are kept).",
				"后台也会定期自动清扫超过 24 小时未改动的临时条目（总占用超 200 MiB 时按最旧淘汰，保留最近 1 小时活跃条目）。",
			),
			h(
				"No running task is stopped and no roster, session or worktree is touched; to clear a team use `/steward team clear [name] [--force]`.",
				"不停止任何运行中的任务，也不触碰任何团队花名册、会话或 worktree；清空团队请使用 `/steward team clear [名称] [--force]`。",
			),
		],
	},
	wipe: {
		group: "cleanup",
		summary: h("Same as /steward team clear (legacy name)", "同 /steward team clear（兼容旧名）"),
		usage: [h("/steward wipe [team] [--force]", "/steward wipe [团队名] [--force]")],
		details: [h("Legacy alias of `/steward team clear`: clears the state and logs of the current or given team.", "`/steward team clear` 的兼容旧名：清空当前或指定团队的状态与日志。")],
		aliasOf: "team",
	},
	reset: {
		group: "cleanup",
		summary: h("Same as /steward team clear (legacy name)", "同 /steward team clear（兼容旧名）"),
		usage: [h("/steward reset [team] [--force]", "/steward reset [团队名] [--force]")],
		details: [h("Legacy alias of `/steward team clear`: clears the state and logs of the current or given team.", "`/steward team clear` 的兼容旧名：清空当前或指定团队的状态与日志。")],
		aliasOf: "team",
	},
	settings: {
		group: "modes",
		summary: h("Interactively edit steward config in the session window with instant hot reload (alias setting)", "在会话窗口交互式修改 steward 配置并立即热生效（别名 setting）"),
		usage: [
			h(
				"/steward settings                                            open the interactive config panel (search, sub-menus, hot reload)",
				"/steward settings                                            打开交互式配置面板（支持搜索、子菜单与热生效）",
			),
			h("/steward settings --plain                                    print every effective config value as plain text", "/steward settings --plain                                    纯文本打印当前全部生效配置"),
			h(
				"/steward settings set <key> <value> [--global|--project|--team]  change a value from the CLI with instant hot reload",
				"/steward settings set <key> <value> [--global|--project|--team]  命令行直接修改并热生效",
			),
		],
		details: [
			h(
				"The interactive panel follows Pi's native `/settings` look (English UI by default, `language` switches between `en`/`zh`; type to search, ↑↓ to select, `←`/`→` to adjust numbers or toggle, Enter for a numeric input box or sub-menu, Esc to go back).",
				"交互界面沿用 Pi 原生 `/settings` 风格（默认英文界面、支持 `language` 切换 `en`/`zh`；直接输入搜索、↑↓ 选择、`←`/`→` 调数值或双向切换、Enter 弹出纯数字输入框或子菜单、Esc 返回）。",
			),
			h(
				"Editable items include the project language (`language`), member compaction (`memberCompaction.bili` / `triggerRatio` / `maxTokens`), clone/role-swap distillation limits (`cloneInlineTokenLimit`), `bossDelivery`, `codemode`, `readonlySandbox`, per-level manager models, thinking levels and skills (`managerModels.<level>` / `managerThinking.<level>` / `managerSkills.<level>`, unset levels inherit their manager) plus `roleModels` / `roleThinking` / `roleSkills` (member skills are all disabled by default; foreground Boss stays unchanged), the direct-span reminder threshold (`directSpanRemindThreshold`, 8 by default, 0 disables; standing direct pools count at 50%), team size/levels (`maxTeamSize`, `maxDepartmentDepth`), timeouts and view effects.",
				"支持修改项目主体语言（`language`）、员工压缩策略（`memberCompaction.bili` / `triggerRatio` / `maxTokens`）、克隆/换角蒸馏阈值（`cloneInlineTokenLimit`）、`bossDelivery`、`codemode`、`readonlySandbox`、按部门层级部长模型、思考强度与 skills（`managerModels.<level>` / `managerThinking.<level>` / `managerSkills.<level>`，未配层级默认继承直属上级）与 `roleModels` / `roleThinking` / `roleSkills`（员工 skills 默认全部不启用，前台 Boss 保持不变）、划分部门直属提醒人数（`directSpanRemindThreshold`，默认 8，0 关闭；直属常驻池按 50% 计入）、团队最大人数与部门层级（`maxTeamSize`、`maxDepartmentDepth`）、超时项与视图动效。",
			),
			h(
				"Every change is written atomically into the selected layer's (global/project/team) `config.json` and applied in place: boss `codemode` and global policies take effect immediately, and affected member sessions finish their in-flight turn before rebuilding with the new config on the next dispatch or reconnect.",
				"所有改动实时原子写入所选层级（全局/项目/团队）的 `config.json` 并原地热生效：Boss `codemode` 与全局策略立刻生效，受影响的成员会话不打断在途回合、在下次派活或重连时自动按新配置重建。",
			),
		],
		examples: [
			h("/steward settings", "/steward settings"),
			h("/steward settings set language zh", "/steward settings set language zh"),
			h("/steward settings set maxTeamSize 40", "/steward settings set maxTeamSize 40"),
			h("/steward settings set managerModels.2 openai/gpt-5.3-codex", "/steward settings set managerModels.2 openai/gpt-5.3-codex"),
			h("/steward settings set roleModels.worker openai/gpt-5-mini --global", "/steward settings set roleModels.worker openai/gpt-5-mini --global"),
			h("/steward settings set roleSkills.worker systematic-debugging,ponytail", "/steward settings set roleSkills.worker systematic-debugging,ponytail"),
		],
	},
	setting: {
		group: "modes",
		summary: h("Same as /steward settings (short alias)", "同 /steward settings（便捷别名）"),
		usage: [h("/steward setting [set <key> <value> | --plain]", "/steward setting [set <key> <value> | --plain]")],
		details: [h("Short alias of `/steward settings` with identical behavior.", "`/steward settings` 的便捷别名，行为完全一致。")],
		aliasOf: "settings",
	},
	doctor: {
		group: "insights",
		summary: h(
			"Check local environment readiness and cross-ledger state consistency (preview/apply safe repairs)",
			"检查本地环境就绪状态与跨账本状态一致性（支持预览与安全幂等修复）",
		),
		usage: [
			h("/steward doctor [--preview]", "/steward doctor [--preview]"),
			h("/steward doctor --env", "/steward doctor --env"),
			h("/steward doctor --fix", "/steward doctor --fix"),
			h("/steward reconcile [--apply]", "/steward reconcile [--apply]"),
		],
		details: [
			h(
				"Read-only by default (preview mode): checks local environment readiness (Node.js >= 22.19.0, TypeScript strip-types/dist runtime, Git repository & worktree support, team configuration, runtime version drift, worker/explorer model config, and read-only bwrap sandbox — zero API calls, zero file writes) plus cross-ledger state consistency across `tasks.json`, `workflows.json`, history logs, and worktrees.",
				"默认只读预览：检查本地运行环境就绪状态（Node.js >= 22.19.0、TypeScript 运行时、Git 仓库与 Worktree 支持、团队配置、运行时版本漂移、Worker/Explorer 模型配置及只读 bwrap 沙箱，零模型调用、零写盘），同时预览 `tasks.json`、`workflows.json`、历史日志与工作树的跨账本一致性修复计划。",
			),
			h(
				"Pass `--env` to run only the local environment readiness check; pass `--fix` (or `/steward reconcile --apply`) to apply safe deterministic state repairs idempotently (doctor never auto-modifies environment or user config).",
				"传入 `--env` 仅执行本地环境就绪检查；传入 `--fix`（或 `/steward reconcile --apply`）按预览幂等执行安全状态修复（绝不自动修改运行环境或用户配置）。",
			),
		],
		examples: [
			h("/steward doctor", "/steward doctor"),
			h("/steward doctor --env", "/steward doctor --env"),
			h("/steward doctor --fix", "/steward doctor --fix"),
			h("/steward reconcile --apply", "/steward reconcile --apply"),
		],
	},
	reconcile: {
		group: "insights",
		summary: h("Alias of /steward doctor (preview by default; --apply to fix)", "同 /steward doctor（默认预览，加 --apply 执行修复）"),
		usage: [
			h("/steward reconcile [--preview]", "/steward reconcile [--preview]"),
			h("/steward reconcile --apply", "/steward reconcile --apply"),
		],
		details: [
			h(
				"Alias of `/steward doctor`: previews planned cross-ledger state repairs by default, and executes safe idempotent repairs with `--apply` (or `--fix`).",
				"`/steward doctor` 的别名：默认预览预计状态变更，加 `--apply`（或 `--fix`）幂等执行安全修复。",
			),
		],
		aliasOf: "doctor",
	},
	help: {
		group: "modes",
		summary: h("Show the full /steward command overview or the help of a given subcommand", "查看全部 /steward 命令总览或指定子命令帮助"),
		usage: [
			h("/steward -h", "/steward -h"),
			h("/steward --help", "/steward --help"),
			h("/steward help [subcommand]", "/steward help [子命令]"),
			h("/steward <subcommand> -h", "/steward <子命令> -h"),
		],
		details: [
			h(
				"Without arguments it shows the grouped overview of every dedicated command; given a subcommand name it shows that command's full usage and examples.",
				"不带参数展示全部专属命令分组总览；传入子命令名展示该命令的完整用法与示例。",
			),
		],
		examples: [h("/steward -h", "/steward -h"), h("/steward help team", "/steward help team"), h("/steward worktree -h", "/steward worktree -h")],
	},
} as const satisfies Record<string, CommandHelpEntry>;

export type StewardSubcommand = keyof typeof HELP_ENTRIES;

/** Full `/steward` subcommand list (bound to the help table's single source of truth so no help entry can be missed). */
export const SUBCOMMAND_LIST = Object.keys(HELP_ENTRIES) as StewardSubcommand[];

/**
 * Static description registered on Pi's `/steward` command (the only command list a user sees without `/steward -h`).
 * At registration time there is no runtime to read the language from, so English and Chinese are juxtaposed and the zh copy
 * is kept verbatim; `/steward -h` remains the authority for detailed language. The `a|b|c` list is generated from the help
 * table with alias entries filtered out, so a new primary subcommand can never be forgotten here.
 */
const PRIMARY_COMMAND_LIST = (Object.keys(HELP_ENTRIES) as StewardSubcommand[])
	.filter((name) => !("aliasOf" in HELP_ENTRIES[name]))
	.join("|");

export const STEWARD_COMMAND_DESCRIPTION =
	`Enter steward mode / manage teams (-h for full usage): ${PRIMARY_COMMAND_LIST}; any other text is taken as the task` +
	` · 进入 steward 模式 / 管理团队（-h 查看全部用法）：${PRIMARY_COMMAND_LIST}；其余文字整串当任务`;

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
	name: StewardSubcommand;
	group: HelpGroup;
	groupLabel: string;
	summary: string;
}

/** Structured list of primary `/steward` subcommands (excluding aliases) in canonical display order for docs sync & help. */
export function listPrimarySubcommands(lang: StewardLanguage = "en"): PrimarySubcommandSummary[] {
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

/** Renders the full `/steward -h` command overview (`lang` defaults to `en`, same rule as `DEFAULT_CONFIG.language`). */
export function formatAllCommandsHelp(lang: StewardLanguage = "en"): string {
	const lines: string[] = [pickLang(lang, SHELL_TEXT.overviewTitle), ""];
	for (const group of GROUP_ORDER) {
		lines.push(`[${pickLang(lang, GROUP_LABELS[group])}]`);
		for (const name of SUBCOMMAND_LIST) {
			const entry: CommandHelpEntry = HELP_ENTRIES[name];
			if (entry.group !== group || entry.aliasOf) continue;
			lines.push(`  /steward ${name.padEnd(10)} ${pickLang(lang, entry.summary)}`);
		}
		lines.push("");
	}
	lines.push(pickLang(lang, SHELL_TEXT.overviewHint));
	return lines.join("\n");
}

/** Renders the `-h` detail help of one subcommand; unknown commands return undefined. `lang` defaults to `en`. */
export function formatSubcommandHelp(rawName: string, lang: StewardLanguage = "en"): string | undefined {
	const key = rawName.trim().toLowerCase().replace(/^\/steward\s+/, "");
	if (!Object.hasOwn(HELP_ENTRIES, key)) return undefined;
	const entry: CommandHelpEntry = HELP_ENTRIES[key as StewardSubcommand];
	const lines: string[] = [
		`/steward ${key} —— ${pickLang(lang, entry.summary)}`,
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
