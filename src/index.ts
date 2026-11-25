import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFile, stewardPaths } from "./paths.js";
import { StewardRuntime } from "./runtime.js";
import { StewardUI } from "./ui.js";

const VERSION = "0.2.0";

/** 角色字符串 → Role；认不出的当 worker（花名册是自由文本，不该因笔误拒绝开机）。 */
function parseRole(value: string | undefined): "boss" | "manager" | "worker" | "reviewer" | "planner" {
	if (value === "manager" || value === "reviewer" || value === "planner" || value === "worker" || value === "boss") {
		return value;
	}
	return "worker";
}

/** `/steward hire w1:阿岩 w2:小满 --部门 docs` → 两个人。 */
function parseHireArgs(args: string[]): Array<{ name: string; codename?: string; department?: string }> {
	const out: Array<{ name: string; codename?: string; department?: string }> = [];
	let department = "general";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--部门" || arg === "--dept") {
			department = args[++i] ?? department;
			continue;
		}
		const [name, codename] = arg.split(":");
		if (!name) continue;
		out.push({ name, codename: codename || undefined });
	}
	return out.map((entry) => ({ ...entry, department }));
}

/** 默认的 boss 人设；`/steward init` 写到 `.steward/agents/boss.md` 后可以随便改。 */
const DEFAULT_BOSS_PROMPT = `你是 pi-steward 团队的 boss。

你自己**不写代码、不改文件**——活由手下的人干。你只有这四个工具：

- hire({ name, role?, department? })：招人。新成员默认是 worker，工具集只有 read/write/edit/grep/find/bash/ls。
- fire({ name })：开人。会话文件保留，同名再招可以接着聊。
- talk({ target, text, needReply? })：派活或传话。它立刻返回 taskId，不会阻塞你。
- note({ name, content })：写交接笔记到 .steward/notes/<name>.md。

接到任何要动文件、跑命令的活，一律走这个顺序：

1. 团队里没人，就先 hire 一个 worker（名字用领域名：fe / be / docs / fixer 均可），部门按活的领域起名。
2. 用 talk({ target, text }) 把活派下去。派活必须写清三件事：要改哪些文件或目录、验收标准是什么、不准碰什么。
3. talk 立刻返回 taskId，**不要空等**；还有别的活就继续拆开分别派给不同的人。
4. 成员交回结果时会以「[reply from <name>]」的形式出现在对话里。读它，不合格就 talk 让它返工，合格就收尾。
5. 收尾用 note({ name, content }) 写「干了什么 / 现在什么状态 / 下一步 / 有哪些坑」。

硬规则：**不要自己用 read/write/edit/bash 改文件**。steward 模式下 write 与 edit 会被直接拦下并提示你派活。哪怕只有一行错字，也派给 worker——你的价值是拆活、派活、验收，不是亲手改。

招人超过阈值会弹审批框，这是正常的，不要试图绕过。`;

export default function (pi: ExtensionAPI) {
	let runtime: StewardRuntime | undefined;
	let ui: StewardUI | undefined;
	let lastCtx: ExtensionContext | undefined;

	const ensureRuntime = (ctx: ExtensionContext): StewardRuntime => {
		if (!runtime) {
			runtime = new StewardRuntime({
				cwd: ctx.cwd,
				confirm: async (title, message, timeoutMs) => {
					// confirm 超时返回 false，和用户点 No 无法区分；这里用 race 把超时判成 undefined（降级路径）。
					let timer: ReturnType<typeof setTimeout> | undefined;
					const timeout = new Promise<undefined>((resolve) => {
						timer = setTimeout(() => resolve(undefined), timeoutMs);
					});
					try {
						return await Promise.race([ctx.ui.confirm(title, message, { timeout: timeoutMs }), timeout]);
					} finally {
						if (timer) clearTimeout(timer);
					}
				},
				deliverToBoss: (text) => {
					// 以 role:"user" 落进 boss 会话，而不是自造一条 custom 消息——boss 下一轮就能接着干活。
					// sendUserMessage 是同步投递；会话已换掉时它自己会抛，这里兜住异常即可。
					try {
						pi.sendUserMessage(text, { deliverAs: "followUp" });
					} catch {
						// 没有收件人（会话已关闭/切换）：丢掉这条回复，别让后台任务崩掉进程。
					}
				},
				onChange: () => ui?.refresh(),
				onStuck: (status) => {
					ui?.refresh();
					pi.sendMessage(
						{
							customType: "steward-stuck",
							content: `[steward] 成员 ${status.name} 可能卡住了：${status.note ?? "长时间没有进展"}。要停就 talk 一句，要换人就 fire 再 hire。`,
							display: true,
						},
						{ deliverAs: "followUp" },
					);
				},
			});
			runtime.start();
		}
		return runtime;
	};

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
	});

	// boss 有全部的权限（用户才是唯一权威），但「亲自动手」必须可见：
	// 面板亮一行警示，报告里记一笔，下一轮的注入块也会点它一句。不拦工具。
	const SELF_EDIT_TOOLS = new Set(["write", "edit", "bash", "powershell"]);
	pi.on("tool_call", async (event) => {
		if (!ui?.inMode) return;
		const record = event as { toolName?: string; args?: Record<string, unknown> };
		const name = record.toolName ?? "";
		if (!SELF_EDIT_TOOLS.has(name)) return;
		const path =
			typeof record.args?.path === "string"
				? record.args.path
				: typeof record.args?.file_path === "string"
					? record.args.file_path
					: undefined;
		runtime?.noteSelfEdit(name, path);
		ui?.flashSelfEdit(name, path);
		return undefined;
	});

	pi.on("session_shutdown", async () => {
		runtime?.stop();
		runtime = undefined;
		ui = undefined;
		lastCtx = undefined;
	});

	pi.registerCommand("steward", {
		description: "进入 steward 模式 / 管理团队 (/steward start|init|attach|exit|status|hire|fire)",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const runtime = ensureRuntime(ctx);
			ui ??= new StewardUI(pi, runtime, () => lastCtx);
			const [sub, ...rest] = args.trim().split(/\s+/);
			const restText = rest.join(" ").trim();

			switch (sub ?? "") {
				case "":
				case "attach": {
					runtime.setTask(undefined);
					ui.attach();
					ctx.ui.notify(`steward: ${runtime.members().length} 名成员在线`, "info");
					return;
				}
				case "start": {
					runtime.setTask(restText || undefined);
					ui.enter(restText || undefined);
					return;
				}
				case "init": {
					const paths = stewardPaths(ctx.cwd);
					mkdirSync(paths.agents, { recursive: true });
					const file = agentFile(paths, "boss");
					if (existsSync(file)) {
						ctx.ui.notify(`已存在 ${file}，没有覆盖`, "warning");
						return;
					}
					writeFileSync(file, DEFAULT_BOSS_PROMPT, "utf8");
					ctx.ui.notify(`写入 ${file}`, "info");
					return;
				}
				case "exit": {
					ui.exit();
					return;
				}
				case "status": {
					const rows = runtime.lines();
					if (rows.length === 0) {
						ctx.ui.notify("团队为空", "info");
						return;
					}
					ctx.ui.notify(rows.map((r) => `${r.name} (${r.department}) ${r.state}`).join("\n"), "info");
					return;
				}
				case "hire": {
					if (!rest[0]) {
						ctx.ui.notify("用法：/steward hire <name>[:codename] ... [--部门 d]", "warning");
						return;
					}
					const result = await runtime.hire(parseHireArgs(rest));
					ctx.ui.notify(result.message, result.ok ? "info" : "error");
					return;
				}
				case "cost": {
					const rows = runtime.costReport();
					if (rows.length === 0) {
						ctx.ui.notify("还没有人干过活：团队为空或成员没有跑过任务", "info");
						return;
					}
					ctx.ui.notify(
						rows.map((row) => `${row.who.padEnd(18)} ${row.tokens} tok  $${row.cost.toFixed(4)}`).join("\n"),
						"info",
					);
					return;
				}
				case "fire": {
					if (!rest[0]) {
						ctx.ui.notify("用法：/steward fire <name> [name ...]", "warning");
						return;
					}
					const result = await runtime.fire(rest.filter((r) => !r.startsWith("--")));
					ctx.ui.notify(result.message, result.ok ? "info" : "error");
					return;
				}
				default:
					ctx.ui.notify(
						`未知子命令 ${sub}；可用 start/init/attach/exit/status/hire/fire/cost。想直接派活就直接写任务：/steward 修复 README 的错字`,
						"warning",
					);
			}
		},
	});

	pi.registerTool({
		name: "hire",
		label: "Hire",
		description: "招一名团队成员。超过团队增长阈值会请求用户审批；到硬上限会被拒绝。",
		parameters: Type.Object({
			members: Type.Array(
				Type.Object({
					name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
					codename: Type.Optional(Type.String({ description: "叫得出口的人名，如 阿岩/小满/老陈；不能是岗位名" })),
					role: Type.Optional(Type.String({ description: "manager / worker / reviewer / planner，默认 worker" })),
					department: Type.Optional(Type.String({ description: "部门名，默认 general；同一部门只能有一个 manager" })),
				}),
				{ description: "本批要招的人；整批只弹一次审批" },
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			const result = await runtime.hire(
				params.members.map((m) => ({
					name: m.name,
					codename: m.codename,
					role: parseRole(m.role),
					department: m.department,
				})),
			);
			return { content: [{ type: "text", text: result.message }], details: { ok: result.ok } };
		},
	});

	pi.registerTool({
		name: "fire",
		label: "Fire",
		description: "开除一名或多名成员（一次传给 names）。会话文件保留，同名再招可以续上。",
		parameters: Type.Object({
			names: Type.Array(Type.String(), { description: "要开除的成员名；整批一次生效" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			const result = await runtime.fire(params.names);
			return { content: [{ type: "text", text: result.message }], details: { ok: result.ok } };
		},
	});

	pi.registerTool({
		name: "note",
		label: "Note",
		description: "写成员的交接笔记到 .steward/notes/<name>.md。建议格式：干了什么 / 当前状态 / 下一步 / 坑。",
		parameters: Type.Object({
			name: Type.String({ description: "成员名" }),
			content: Type.String({ description: "笔记正文（markdown）" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			try {
				const path = runtime.writeNotes(params.name, params.content);
				return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
			} catch (error) {
				return {
					content: [{ type: "text", text: `note 失败：${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "board",
		label: "Board",
		description:
			"共享黑板 .steward/board.md：写目标、约束、当前进度。成员在每次派活时会看到它（只读）。传 content 就写，不传就读。",
		parameters: Type.Object({
			content: Type.Optional(Type.String({ description: "要写入的 markdown；不传则返回当前黑板" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			if (params.content === undefined) {
				const text = runtime.readBoard();
				return {
					content: [{ type: "text", text: text.trim() ? text : "(黑板是空的)" }],
					details: { length: text.length },
				};
			}
			const path = runtime.writeBoard(params.content);
			return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
		},
	});

	pi.registerTool({
		name: "talk",
		label: "Talk",
		description:
			"给成员派活或传话。立刻返回 taskId，不阻塞；完工后会写 .steward/reports/<taskId>.md 并以 [reply from <name>] 回到对话里。",
		parameters: Type.Object({
			target: Type.String({ description: "成员名" }),
			text: Type.String({ description: "要对方做的事" }),
			needReply: Type.Optional(Type.Boolean({ description: "是否需要对方回话（v0.2 一律异步回复）" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			try {
				const result = await runtime.talk(params.target, params.text, params.needReply ?? false);
				return {
					content: [
						{
							type: "text",
							text: `已派给 ${result.target}，taskId=${result.taskId}。完工后报告写到 ${result.reportPath}，结果会以 [reply from ${result.target}] 回来。`,
						},
					],
					details: result,
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `talk 失败：${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	});

	// 进入 steward 模式后，把 boss 人设追加到系统提示里；退出即消失（每次 run 重新拼）。
	pi.on("before_agent_start", async (event, ctx) => {
		if (!ui?.inMode) return;
		const paths = stewardPaths(ctx.cwd);
		const file = agentFile(paths, "boss");
		let extra = DEFAULT_BOSS_PROMPT;
		if (existsSync(file)) {
			const custom = readFileSync(file, "utf8").trim();
			if (custom) extra = custom;
		}
		return {
			systemPrompt: `${event.systemPrompt}\n\n<steward-boss>\n${extra}\n</steward-boss>`,
		};
	});

	/**
	 * 每轮请求前插一条隐藏的状态块（仿 pi-goal-x）。
	 *
	 * 用 custom 消息而不是改 system prompt：`display:false` 不会刷屏，也不落盘，
	 * 每轮重新生成，所以面板上看到的团队状态与模型看到的一致。
	 */
	pi.on("context_with_system", (event) => {
		if (!ui?.inMode || !runtime) return;
		const block = runtime.promptContext();
		return {
			messages: [
				...event.messages,
				{
					role: "custom" as const,
					customType: "steward-context",
					content: block,
					display: false,
					timestamp: 0,
				},
			],
		};
	});

	// 面板数据要新鲜，但顶层不能开定时器（扩展工厂阶段禁止启动后台资源）。
	pi.on("tool_execution_end", () => ui?.refresh());
	pi.on("agent_settled", () => ui?.refresh());

	void VERSION;
}
