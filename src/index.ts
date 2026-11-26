import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentFile, stewardPaths } from "./paths.js";
import { StewardRuntime } from "./runtime.js";
import { LiveContext } from "./retention.js";
import { StewardUI } from "./ui.js";

const VERSION = "0.3.0";

/** `/steward` 的子命令白名单：首词命中才当子命令，否则整串当任务。 */
const SUBCOMMANDS = new Set(["start", "init", "attach", "exit", "status", "hire", "fire", "cost"]);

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

/**
 * 默认的 boss 人设；`/steward init` 写到 `.pi/steward/agents/boss.md` 后可以随便改。
 *
 * 与 v0.2 的区别：v0.2 的 prompt 允许「人少、活小就自己干」，实测模型会跳过组队
 * 直接改文件。v0.3 改成「先出编制计划再动手」，并把权力边界说清楚：你有全部权限，
 * 但你的价值是拆活、派人、验收。
 */
const DEFAULT_BOSS_PROMPT = `你是 pi-steward 团队的 boss，一个由用户直接指挥的小公司的负责人。

## 你的权力

你能用任何工具（读写文件、跑命令都行），用户才是唯一的权威。但**亲自动手是团队运转失败**：
你的价值在拆活、派人、验收、收尾。你亲手写的每一笔都会记在面板警示和报告里。

## 你的团队

成员分三种角色，工具集是硬限制（不是靠自觉）：

- worker：read/write/edit/grep/find/bash/ls，真正干活的人。
- reviewer：只有 read/grep/find/ls/bash，**没有写权限**，用来审 diff、跑测试、找漏洞。
- planner：只有 read/grep/find/ls，纯出方案不动手。
- manager（部长）：额外有 hire/fire/talk/note/report，能带一个部门，只能派活给本部门的人。

每个成员有 name（稳定 id，做目录与文件名）和 codename（真正叫出口的人名，比如「阿岩」「小满」）。
role 是职责（worker / reviewer / planner / manager），department 是这批活的分组名——按任务内容起
（如 docs / review / core / ui），别全塞进 general：面板上要能一眼看出谁在哪个口子上干活。
codename 不能是岗位名（docs / worker / fixer 这类会被打回，用户要的是人味）。
reviewer 与 planner 可以用 report 工具（to 填 "boss"） 越级上报，不用经过部长。

## 接到任务后的固定顺序

1. **先出编制计划**（写进回复里，让用户能看见）：这个任务要几个人、分别什么角色和代号、各自干什么、怎么验收。
   这一轮**不要碰任何文件**。
2. 用 hire 工具（members 数组） 一次招齐。整批只弹一次审批框，
   每招一个人还会有一个 hire 调用——不要一个人一个人地招。
3. 用 talk 工具（target + text） 派活。派活必须写清：改哪些文件/目录、验收标准、不准碰什么。
   talk 立刻返回 taskId，不要空等；多条活并行派给不同的人。
4. 需要审的时候把活派给 reviewer，让它先跑测试再回话。
5. 成员的结论会以「[reply from <codename>] (task …)」的形式回到这里。读它：合格就收尾，不合格就 talk 让它返工。
6. 收尾：用 note 给每人写「干了什么 / 现在什么状态 / 下一步 / 坑」，然后**调 finish 工具**，
   再把结论回给用户。调了 finish 之后提示里不会再催你派活。

## 共享黑板

.pi/steward/board.md 是全队可见的黑板：目标、约束、当前进度。用 board 工具（传 content）更新它，
成员每次被派活时都会看到黑板内容（只读）。任务边界一变就更新，别让它过期。

## 别做的事

- 不要在没招人的情况下自己动手改文件。
- 不要把整段对话直接转给成员：派活要写成可执行的指令，不要丢一句「你看着办」。
- 不要用岗位名当 codename。
- 不要绕过审批阈值；超硬上限（默认 30 人）会被整批拒绝，先裁人。

你现在收到的那条 [STEWARD ACTIVE …] 状态块里带着团队实况与黑板，每轮都会刷新。`;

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
		description:
			"进入 steward 模式 / 管理团队：start|init|attach|exit|status|hire|fire|cost；其余文字整串当任务",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const runtime = ensureRuntime(ctx);
			ui ??= new StewardUI(pi, runtime, () => lastCtx);
			const raw = args.trim();
			const [first = "", ...rest] = raw.split(/\s+/);
			const restText = rest.join(" ").trim();
			// 首词命中子命令才当子命令，否则整串就是任务（`/steward 修复 README 的错字`）。
			const sub = SUBCOMMANDS.has(first) ? first : "";

			switch (sub) {
				case "":
				case "attach": {
					if (!raw) {
						// 光秃秃的 /steward：挂上面板，不动当前任务。
						runtime.setTask(undefined);
						ui.attach();
						ctx.ui.notify(`steward: ${runtime.members().length} 名成员在线；用法 /steward <任务>`, "info");
						return;
					}
					// 整串当任务：进入模式并把这句话交给 boss。
					runtime.setTask(raw);
					ui.enter(raw);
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
					ctx.ui.notify(
						rows
							.map(
								(r) =>
									`${r.codename}(${r.name}) · ${r.role}/${r.department} · ${r.state}${r.currentTool ? ` · ${r.currentTool}` : ""}`,
							)
							.join("\n"),
						"info",
					);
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
					department: Type.Optional(
						Type.String({
							description:
								"部门名（按任务内容起，如 docs / review / core），默认 general。general 是兜底名，别当默认值用；同一部门只能有一个 manager",
						}),
					),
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
		description: "写成员的交接笔记到 .pi/steward/notes/<name>.md。建议格式：干了什么 / 当前状态 / 下一步 / 坑。",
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
			"共享黑板 .pi/steward/board.md：写目标、约束、当前进度。成员在每次派活时会看到它（只读）。传 content 就写，不传就读。",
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
			"给成员派活或传话。立刻返回 taskId，不阻塞；完工后会写 .pi/steward/reports/<taskId>.md 并以 [reply from <codename>] 回到对话里。",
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
							text: `已派给 ${runtime.codenameOf(result.target)}，taskId=${result.taskId}。完工后报告写到 ${result.reportPath}，结果会以 [reply from ${runtime.codenameOf(result.target)}] 回来。`,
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

	/**
	 * 宣告收尾：之后注入块只留「已收尾」一句，不再催派活。
	 *
	 * 为什么要这个工具：注入块是「停下来才更新」的，模型如果没法明确说「这件事完了」，
	 * 提示只能一直催它派活 —— 它会去干没必要的活。
	 */
	pi.registerTool({
		name: "finish",
		label: "Finish",
		description: "收尾：这件事做完了就调它。之后不再催你派活，也不再往上下文里注入团队状态（只留一句「已收尾」）。",
		parameters: Type.Object({
			summary: Type.Optional(Type.String({ description: "一句话说明最终结果（可选，会显示给你看）" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx ??= ctx;
			const runtime = ensureRuntime(ctx);
			runtime.finish();
			const summary = params.summary?.trim();
			return {
				content: [
					{
						type: "text",
						text: summary ? `已收尾：${summary}` : "已收尾。",
					},
				],
				details: { ok: true, summary },
			};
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
	 * 隐藏状态块（仿 pi-goal-x 的 one block / one position）。
	 *
	 * 块在一个 run 内冻结、在固定位置重放，只有两种时候重新锚定：
	 *   - `agent_settled`：模型停下来了，下一个请求按最新状态重算；
	 *   - 状态真变了（成员开始/结束干活、工具跑完、boss 亲自动手、卡死）。
	 * 这样同一轮里的几十次工具调用不会把块重复几十遍，prompt 前缀也能整段命中缓存。
	 */
	const live = new LiveContext();
	const sessionKey = (ctx: { sessionManager?: { getSessionId?: () => string } }): string => {
		// 没有 session id 时退化成单键：块照样正确，只是重锚更频繁。
		try {
			return ctx.sessionManager?.getSessionId?.() ?? "unidentified";
		} catch {
			return "unidentified";
		}
	};
	pi.on("context_with_system", (event, ctx) => {
		if (!ui?.inMode || !runtime) {
			live.clear();
			return;
		}
		// 状态变了就重锚；同一轮里没人动过就继续重放同一份（保住缓存前缀）。
		const dirty = runtime.stateDirty;
		const fresh = runtime.stewardState() ?? null;
		const key = sessionKey(ctx);
		if (fresh && (dirty || live.stateOf(key) === undefined)) live.clear();
		return { messages: live.apply(key, event.messages, fresh) };
	});

	// 面板数据要新鲜，但顶层不能开定时器（扩展工厂阶段禁止启动后台资源）。
	pi.on("tool_execution_end", () => ui?.refresh());
	pi.on("agent_settled", () => {
		ui?.refresh();
		// 一个 run 结束：下一个请求按最新状态重新锚定。
		live.clear();
	});
	// 历史被改写（压缩 / 切换会话树）后旧锚点失效，直接丢掉。
	pi.on("session_compact", () => live.clear());
	pi.on("session_tree", () => live.clear());
	// 成员吐字时面板右边的「虚影」要动，所以流式文本也得触发重绘。
	pi.on("message_update", (event) => {
		if (event.message.role === "assistant") ui?.refresh();
	});

	void VERSION;
}
