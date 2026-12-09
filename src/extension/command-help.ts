/**
 * `/steward` 全部专属命令的 `-h` / `--help` 帮助定义（单一事实源）。
 *
 * 约定：
 * - 所有注册在 `SUBCOMMANDS` 里的子命令都必须在此登记帮助，TypeScript 编译期强制齐全；
 * - `/steward -h`、`/steward --help`、`/steward help` 输出总览；
 * - `/steward <子命令> -h`、`/steward <子命令> --help`、`/steward help <子命令>` 输出对应命令的详细用法与示例。
 */

export interface CommandHelpEntry {
	/** 分类，用于 `/steward -h` 总览分组。 */
	group: "模式与会话" | "团队与部门" | "任务与控制" | "观测与隔离" | "多团队与清理";
	/** 总览里的一行简介。 */
	summary: string;
	/** 用法行（可多行）。 */
	usage: readonly string[];
	/** 详细说明与注意事项。 */
	details: readonly string[];
	/** 典型示例。 */
	examples?: readonly string[];
	/** 若为兼容别名，指向主命令名（总览中不重复占行，查它时照常展示）。 */
	aliasOf?: string;
}

const HELP_ENTRIES = {
	start: {
		group: "模式与会话",
		summary: "进入 steward 模式，可选同时给 boss 下达任务",
		usage: ["/steward start [任务内容]", "/steward <任务内容>"],
		details: [
			"进入交互面板并激活 boss 规则；焦点自动切回 boss。",
			"不带参数仅进入模式，带参数会立即把整段文字作为任务交给 boss。",
		],
		examples: ["/steward start", "/steward start 排查登录超时问题"],
	},
	attach: {
		group: "模式与会话",
		summary: "挂上 steward 面板并保留当前任务标题",
		usage: ["/steward attach"],
		details: [
			"仅重新挂载状态条与输入框外壳，不会清空当前正在进行的任务标题。",
			"与不带参数的 `/steward` 不同：裸 `/steward` 会清掉当前任务标题，而 `attach` 原样保留。",
		],
	},
	exit: {
		group: "模式与会话",
		summary: "退出 steward 面板（后台任务继续运行）",
		usage: ["/steward exit"],
		details: [
			"撤掉状态条并还原 pi 默认输入框；boss 仍在线，后台成员正在执行的任务会继续跑完并落盘报告。",
			"boss 空闲时直接按 Esc 也可退出；boss 忙时第一下 Esc 中断本轮，第二下退出。",
		],
	},
	init: {
		group: "模式与会话",
		summary: "在当前团队生成可自定义的 boss 人设模板",
		usage: ["/steward init"],
		details: [
			"在当前团队目录写入 `agents/boss.md`（若已存在不会覆盖）。",
			"编辑该文件可定制 boss 的沟通风格；系统硬规则由代码拼装，不会被覆盖。",
		],
	},
	switch: {
		group: "模式与会话",
		summary: "切换当前直接对话对象（boss 或指定成员）",
		usage: [
			"/steward switch                     查看当前对话对象与编号名单",
			"/steward switch <编号|代号|name>     直接向该成员发消息",
			"/steward switch name:<内部名>        按精确内部名切换（适用于纯数字名或代号重名）",
			"/steward switch boss                切回与 boss 对话",
		],
		details: [
			"切到成员后，输入框边框变绿，后续输入直接送给该成员而不经 boss（若对方在 wait 会作为补充信息，否则建单执行）。",
		],
		examples: ["/steward switch 1", "/steward switch 小满", "/steward switch boss"],
	},
	status: {
		group: "团队与部门",
		summary: "查看当前团队花名册、状态与待处理雇佣审批",
		usage: ["/steward status"],
		details: [
			"列出当前团队各部门与直属成员的编号、代号、内部名、角色、运行状态与当前工具。",
			"若存在待处理的雇佣审批，会自动先拉起审批确认。",
		],
	},
	hire: {
		group: "团队与部门",
		summary: "手动批量雇佣成员入册",
		usage: [
			"/steward hire <name>[:codename] ... [--部门 <部门名>]",
			'/steward hire <name>[:codename] ... [--部门 "带空格的名称"]',
		],
		details: [
			"`name` 为稳定 ASCII 标识（用于文件与会话名），`codename` 为展示称呼（可选，不得用岗位词）。",
			"`--部门` 必须写在所有成员参数之后（也支持 `--dept`）；省略时成员直属 boss。",
			"空团队首次组队，或满 10 人后单批达现有规模 30% 时触发无时限雇佣审批；其余扩编直接入册。",
		],
		examples: ["/steward hire w1:阿岩 w2:小满 --部门 研发部", '/steward hire r1:老陈 --部门 "AI 平台部"'],
	},
	fire: {
		group: "团队与部门",
		summary: "暂离/解雇指定成员（30 分钟内可召回）",
		usage: ["/steward fire <name> [name ...]"],
		details: [
			"停止目标成员当前工作并将其现场归档，移出在岗花名册。",
			"30 分钟内可用 `/steward recall <name>` 原样召回；超时自动归档离职。",
			"不接受任何开关（如 `--force`）：写了未知开关会当场拒绝且零副作用，不会静默当成普通暂离。",
		],
		examples: ["/steward fire w1", "/steward fire w1 w2"],
	},
	dept: {
		group: "团队与部门",
		summary: "管理多级树形部门（列表、建部/子部门、调人、补任部长、解散）",
		usage: [
			"/steward dept                                          按树形层级列出全部部门与 boss 直属成员",
			"/steward dept new <部门名> <成员名> [--parent <父部门>] 新建部门或子部门并任命该在岗成员为部长",
			"/steward dept move <部门名|direct> <成员名...>          将已有成员调入目标部门或调回直属 boss",
			"/steward dept lead <部门名> <成员名>                    部长空缺时补任或更换部门部长",
			"/steward dept suspend <部门名> [说明]                   解散部门并整批暂离（别名 dissolve）",
		],
		details: [
			"支持多级嵌套部门（默认最多 2 级部门，即含 boss 共 3 级管理层，可在 config.json 通过 maxDepartmentDepth 调整）。",
			"带空格的部门名必须用双引号包裹，例如 `\"AI 平台部\"`。",
			"调整部门后会自动刷新受影响成员的身份与编制块并静默通知；部长空缺期间的回执与汇报会自动写入交接簿，补任后按序交付。",
		],
		examples: [
			"/steward dept new 研发部 w1",
			"/steward dept new 平台组 w2 --parent 研发部",
			"/steward dept move 平台组 w3 w4",
			'/steward dept suspend "AI 平台部" 阶段任务已结案',
		],
	},
	recall: {
		group: "团队与部门",
		summary: "查看待召回名单，或召回暂离成员/整部门",
		usage: [
			"/steward recall                          查看 30 分钟窗口内可召回名单",
			"/steward recall <name|代号>               召回单个暂离成员",
			"/steward recall --dept <部门名>           整部门召回（支持 --dept=\"带空格名\"）",
		],
		details: [
			"召回仅受在岗硬上限约束，免重新审批；单独召回时若原部门未恢复则暂归直属 boss。",
		],
		examples: ["/steward recall", "/steward recall w1", '/steward recall --dept "AI 平台部"'],
	},
	pause: {
		group: "任务与控制",
		summary: "暂停全部工作中的成员并保存断点（空闲成员不动）",
		usage: ["/steward pause [暂停原因]"],
		details: [
			"中止正在运行或等待中的成员回合，并将未完成任务与隔离目录现场持久化保存。",
			"空闲（idle）成员保持 idle；恢复时用 `/steward resume` 或直接对 boss 说「继续」。",
		],
		examples: ["/steward pause", "/steward pause 先切分支处理紧急线上问题"],
	},
	resume: {
		group: "任务与控制",
		summary: "恢复已暂停的成员与在途任务",
		usage: ["/steward resume"],
		details: [
			"按保存的断点唤醒原工作成员并续跑未完成任务，空闲成员保持 idle。",
			"也支持在聊天框直接输入「继续」触发恢复。",
		],
	},
	stop: {
		group: "任务与控制",
		summary: "强制停止指定成员或全员当前任务",
		usage: ["/steward stop <成员名|代号|all>"],
		details: [
			"立即中止目标正在执行的任务并将状态置为 `stopped`（与 `pause` 不同，不会保留续跑断点）。",
		],
		examples: ["/steward stop 小满", "/steward stop all"],
	},
	compact: {
		group: "任务与控制",
		summary: "手动压缩指定成员或全员的会话上下文",
		usage: ["/steward compact <成员名|代号|all> [压缩说明]"],
		details: [
			"当成员跨任务复用导致上下文过长时，可手动触发压缩并附带需要保留的重点说明。",
		],
		examples: ["/steward compact 小满", "/steward compact all 保留接口变更与待办清单"],
	},
	delivery: {
		group: "任务与控制",
		summary: "查看或切换下级回执送达 boss 的策略",
		usage: [
			"/steward delivery                 查看当前回执策略",
			"/steward delivery auto            默认：正常完工排队合并，失败/卡死/阻塞立刻插入",
			"/steward delivery steer           所有回执立即插入 boss 当前回合",
			"/steward delivery queue           所有回执排队等 boss 本轮结束后再送达",
		],
		details: [
			"修改会持久化写入当前团队的 `config.json`，重启后依然生效。",
		],
	},
	view: {
		group: "观测与隔离",
		summary: "打开终端全屏团队全景视图",
		usage: ["/steward view"],
		details: [
			"展示完整多级部门树、实时消息流水，以及 `k` 四页签树形面板（1 任务树 / 2 等待树 / 3 计划 / 4 历史树）。",
			"视图内常用快捷键：`h` 帮助、`k` 任务与等待树、`p` 执行计划、`q`/`Esc` 关闭。",
		],
	},
	plan: {
		group: "观测与隔离",
		summary: "查看 boss 与各成员的三态执行计划",
		usage: [
			"/steward plan           在交互终端打开视图「执行计划」页签",
			"/steward plan --plain   以纯文本形式输出当前执行计划",
		],
		details: [
			"汇总展示 boss 根任务与各成员通过 `plan` 工具维护的步骤进度（pending / in_progress / done）。",
		],
	},
	cost: {
		group: "观测与隔离",
		summary: "打开 Token / 费用分析窗口或输出纯文本报表",
		usage: [
			"/steward cost [页签] [--detail|-d]            打开全屏分析窗口",
			"/steward cost --plain [-d]                    输出纯文本费用汇总（别名 -p / plain）",
		],
		details: [
			"可选初始页签：`overview`(1) 总览、`agents`(2) 成员、`tools`(3) 工具、`cache`(4) 缓存、`turns`(5) 回合流水、`goals`(6) 目标树归因。",
			"离线分析日志另可使用终端脚本：`pnpm analyze:tokens -- --team <团队名>`。",
		],
		examples: ["/steward cost", "/steward cost goals", "/steward cost goals --plain", "/steward cost --plain --detail"],
	},
	worktree: {
		group: "观测与隔离",
		summary: "查看、验收合并或清理并行写任务的隔离 worktree",
		usage: [
			"/steward worktree [list]                列出当前团队全部隔离目录与分支",
			"/steward worktree show <taskId>         预览该任务的提交、暂存、未暂存与未跟踪 diff",
			"/steward worktree merge <taskId> [--squash|--no-ff] [-m \"<说明>\"]  合回基线分支（根分支默认 squash 线性单提交；嵌套部门分支默认 --no-ff 保基线且不支持 --squash）并清理",
			"/steward worktree drop [--force] <taskId>  丢弃改动并删除隔离目录与分支（一次仅一个编号，--force 可前置或后置）",
			"/steward worktree drop --all            批量强制丢弃当前团队全部隔离目录",
			"/steward worktree prune                 安全清理无效/已合并 worktree 与孤儿分支",
		],
		details: [
			"合并冲突时不会静默 abort，会保留现场与冲突文件供人工处理。",
			"`-m` 只吃紧跟的一个参数，多词说明请用引号括起来；`--squash` 与 `--no-ff` 互斥，同时给出会被拒绝而不是静默取后者。",
			"嵌套部门目标固定走 `--no-ff` 三路合并；显式 `--squash` 会在任何 Git 变更前拒绝并保留现场。",
			"多团队模式下仅操作当前激活团队自己的 worktree 与分支，互不干扰。",
		],
	},
	logs: {
		group: "观测与隔离",
		summary: "查看或清空用户级全局崩溃日志",
		usage: [
			"/steward logs [行数]      查看最近 N 行崩溃日志（默认 60，上限 500）",
			"/steward logs clear      清空 ~/.pi/steward/logs/crash.log",
		],
		details: [
			"崩溃日志位于用户主目录 `~/.pi/steward/logs/crash.log`，不受项目内 `/steward clear` 影响。",
			"运行期告警（headless 无 UI 时的启动/恢复/关闭降级）写在同文件 `[runtime-warning]` 块：块内 `cwd:` 是项目目录、`summary:` 以 `[team:<名称>]` 开头，可跨团队直接定位。",
			"`PI_STEWARD_CRASH_LOG` 可改路径或设 `none` 关闭；超过 2 MiB 自动轮转 `.1`，`/steward logs clear` 一并清空。",
			"各团队运行指标与 Token 日志独立保存在 `.pi/steward/teams/<名称>/logs/`（默认团队在 `teams/default/logs/`）。",
		],
	},
	team: {
		group: "多团队与清理",
		summary: "管理多个独立团队（列表、创建、切换、清空与删除，对 boss 透明）",
		usage: [
			"/steward team                              列出全部团队（* 表示当前激活）与独立日志路径",
			"/steward team create <名称> [--stay]       新建独立团队并立即切换（加 --stay 仅创建不切换）",
			"/steward team use <名称>                   切换到指定团队（别名 switch；运行中任务自动 pause）",
			"/steward team clear [名称] [--force]       清空指定团队（默认当前团队）状态与日志（--force 强删隔离目录）",
			"/steward team delete <名称> [--force]      删除命名团队（别名 rm；不可删 default）",
		],
		details: [
			"所有团队统一保存在 `.pi/steward/teams/<名称>/`（未取名的默认团队在 `.pi/steward/teams/default/`），各自独立记录 `logs/`。",
			"配置按「全局 → 项目 → 团队」三层继承；多终端可用 `PI_STEWARD_TEAM=<名称>` 各自绑定不同团队。",
			"`/steward team clear` 仅清空目标团队状态与日志，不误删项目级 `config.json` 或其他团队；有待验收隔离目录时默认拦截。",
			"仅用户可操作切换与清理，不暴露给 boss 工具与提示词。",
		],
		examples: ["/steward team", "/steward team create perf", "/steward team use default", "/steward team clear", "/steward team delete perf"],
	},
	clear: {
		group: "多团队与清理",
		summary: "清空项目临时目录 .pi/steward/tmp/（纯粹临时文件清理，不动任何团队数据）",
		usage: ["/steward clear"],
		details: [
			"立刻删除 `.pi/steward/tmp/` 内的全部临时日志、验证脚本与中间产物（保留空 `tmp/` 目录本身）。",
			"后台也会定期自动清扫超过 24 小时未改动的临时条目（总占用超 200 MiB 时按最旧淘汰，保留最近 1 小时活跃条目）。",
			"不停止任何运行中的任务，也不触碰任何团队花名册、会话或 worktree；清空团队请使用 `/steward team clear [名称] [--force]`。",
		],
	},
	wipe: {
		group: "多团队与清理",
		summary: "同 /steward team clear（兼容旧名）",
		usage: ["/steward wipe [团队名] [--force]"],
		details: ["`/steward team clear` 的兼容旧名：清空当前或指定团队的状态与日志。"],
		aliasOf: "team",
	},
	reset: {
		group: "多团队与清理",
		summary: "同 /steward team clear（兼容旧名）",
		usage: ["/steward reset [团队名] [--force]"],
		details: ["`/steward team clear` 的兼容旧名：清空当前或指定团队的状态与日志。"],
		aliasOf: "team",
	},
	settings: {
		group: "模式与会话",
		summary: "在会话窗口交互式修改 steward 配置并立即热生效（别名 setting）",
		usage: [
			"/steward settings                                            打开交互式配置面板（支持搜索、子菜单与热生效）",
			"/steward settings --plain                                    纯文本打印当前全部生效配置",
			"/steward settings set <key> <value> [--global|--project|--team]  命令行直接修改并热生效",
		],
		details: [
			"交互界面沿用 Pi 原生 `/settings` 风格（默认英文界面、支持 `language` 切换 `en`/`zh`；直接输入搜索、↑↓ 选择、`←`/`→` 调数值或双向切换、Enter 弹出纯数字输入框或子菜单、Esc 返回）。",
			"支持修改项目主体语言（`language`）、员工压缩策略（`memberCompaction.bili` / `triggerRatio` / `maxTokens`）、克隆/换角蒸馏阈值（`cloneInlineTokenLimit`）、`bossDelivery`、`codemode`、`readonlySandbox`、按部门层级部长模型与思考强度（`managerModels.<level>` / `managerThinking.<level>`，未配层级默认继承直属上级）与 `roleModels` / `roleThinking`、扩编审批起始人数（`hireApprovalMinSize`，默认 10）与增幅比例、划分部门直属提醒人数（`directSpanRemindThreshold`，默认 7，0 关闭）、团队人数/层级、超时项与视图动效。",
			"所有改动实时原子写入所选层级（全局/项目/团队）的 `config.json` 并原地热生效：Boss `codemode` 与全局策略立刻生效，受影响的成员会话不打断在途回合、在下次派活或重连时自动按新配置重建。",
		],
		examples: [
			"/steward settings",
			"/steward settings set language zh",
			"/steward settings set hireApprovalMinSize 12",
			"/steward settings set managerModels.2 openai/gpt-5.3-codex",
			"/steward settings set roleModels.worker openai/gpt-5-mini --global",
		],
	},
	setting: {
		group: "模式与会话",
		summary: "同 /steward settings（便捷别名）",
		usage: ["/steward setting [set <key> <value> | --plain]"],
		details: ["`/steward settings` 的便捷别名，行为完全一致。"],
		aliasOf: "settings",
	},
	help: {
		group: "模式与会话",
		summary: "查看全部 /steward 命令总览或指定子命令帮助",
		usage: ["/steward -h", "/steward --help", "/steward help [子命令]", "/steward <子命令> -h"],
		details: [
			"不带参数展示全部专属命令分组总览；传入子命令名展示该命令的完整用法与示例。",
		],
		examples: ["/steward -h", "/steward help team", "/steward worktree -h"],
	},
} as const satisfies Record<string, CommandHelpEntry>;

export type StewardSubcommand = keyof typeof HELP_ENTRIES;

/** `/steward` 全部子命令清单（与帮助表单一事实源绑定，防止漏写帮助）。 */
export const SUBCOMMAND_LIST = Object.keys(HELP_ENTRIES) as StewardSubcommand[];

const GROUP_ORDER: readonly CommandHelpEntry["group"][] = [
	"模式与会话",
	"团队与部门",
	"任务与控制",
	"观测与隔离",
	"多团队与清理",
];

/** 含自由正文的子命令：仅当唯一参数就是 `-h`/`--help` 时视作查帮助，避免误拦含 `-h` 的自然语言正文。 */
const FREE_TEXT_SUBCOMMANDS = new Set<string>(["start", "pause"]);

/** 判断子命令参数是否在请求 `-h` / `--help` 帮助。 */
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

/** 渲染 `/steward -h` 全部命令总览。 */
export function formatAllCommandsHelp(): string {
	const lines: string[] = [
		"pi-steward 专属命令总览（/steward <任务> 直接进入模式并派给 boss）",
		"",
	];
	for (const group of GROUP_ORDER) {
		lines.push(`[${group}]`);
		for (const name of SUBCOMMAND_LIST) {
			const entry: CommandHelpEntry = HELP_ENTRIES[name];
			if (entry.group !== group || entry.aliasOf) continue;
			lines.push(`  /steward ${name.padEnd(10)} ${entry.summary}`);
		}
		lines.push("");
	}
	lines.push("提示：任一子命令加 -h / --help 可查看详细用法与示例（如 /steward team -h、/steward worktree -h）。");
	return lines.join("\n");
}

/** 渲染单个子命令的 `-h` 详细帮助；未知命令返回 undefined。 */
export function formatSubcommandHelp(rawName: string): string | undefined {
	const key = rawName.trim().toLowerCase().replace(/^\/steward\s+/, "");
	if (!Object.hasOwn(HELP_ENTRIES, key)) return undefined;
	const entry: CommandHelpEntry = HELP_ENTRIES[key as StewardSubcommand];
	const lines: string[] = [
		`/steward ${key} —— ${entry.summary}`,
		"",
		"用法：",
		...entry.usage.map((u) => `  ${u}`),
	];
	if (entry.details.length > 0) {
		lines.push("", "说明：", ...entry.details.map((d) => `  - ${d}`));
	}
	if (entry.examples && entry.examples.length > 0) {
		lines.push("", "示例：", ...entry.examples.map((e) => `  ${e}`));
	}
	return lines.join("\n");
}
