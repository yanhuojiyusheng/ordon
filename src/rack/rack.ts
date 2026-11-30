/**
 * rack —— 子进程侧的 session 宿主。
 *
 * 一个 rack 进程里跑 N 个 `AgentSession`（in-process，不是 N 个 pi CLI 进程）。
 * 前台用 JSONL 跟它说话：每行一条 JSON 对象，字段 `id` 用于配对响应。
 *
 * 协议（前台 → rack）
 *   { id, type: "hello" }
 *   { id, type: "spawn",  name, cwd, sessionFile, role, tools?, systemPrompt? }
 *   { id, type: "prompt", name, text, streaming?: "steer" | "followUp" }
 *   { id, type: "abort",  name }
 *   { id, type: "say",    name, text }       —— 追加一条用户消息，不触发新一轮
 *   { id, type: "status", name }
 *   { id, type: "dispose", name }
 *
 * 协议（rack → 前台）
 *   { id, type: "reply",   ok, data?, error? }
 *   { type: "event", name, event }          —— session 事件流
 *   { type: "fatal", error }
 */

import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * 角色 → 工具集。
 *
 * 与 `src/rack/rack-protocol.ts` 里的 ROLE_TOOLS 是同一张表，故意抄两份：这个文件
 * 会被 node 直接执行，不能 import 本地模块（见文件头注释）。改的时候两边一起改。
 */
const ROLE_TOOLS = {
	manager: ["read", "grep", "find", "ls", "bash", "hire", "fire", "talk", "note", "report", "wait"],
	worker: ["read", "write", "edit", "grep", "find", "bash", "ls", "report", "wait"],
	reviewer: ["read", "grep", "find", "ls", "bash", "report", "wait"],
	planner: ["read", "grep", "find", "ls", "report", "wait"],
};

const BILI_TOOLS = [
	"compress", "decompress", "search_context", "acp_status", "acp_cache", "acp_read_original_image", "acp_rule",
];

/** 显式工具集优先；其余会话在加载 Bili 后才开放压缩工具。 */
function toolsForRole(role: string | undefined, explicit: unknown, loader: DefaultResourceLoader): string[] {
	if (Array.isArray(explicit)) return explicit.map(String);
	const tools = role && Object.prototype.hasOwnProperty.call(ROLE_TOOLS, role)
		? ROLE_TOOLS[role as keyof typeof ROLE_TOOLS]
		: ROLE_TOOLS.worker;
	const hasBili = loader.getExtensions().extensions.some(({ resolvedPath }) =>
		/(?:^|[\\/])billion-context(?:[\\/]|\.[cm]?[jt]s$|$)/i.test(resolvedPath),
	);
	return hasBili ? [...tools, ...BILI_TOOLS] : [...tools];
}

/**
 * 员工侧的 report 工具。
 *
 * rack 只标记发件人和越级意图，驻前台的花名册决定实际收件人。
 */
interface ReportTargets {
	self: string;
	generation: number;
	canEscalate: boolean;
}

/**
 * manager 的派活工具。
 *
 * 只做「把活转给前台」：真正的派发、串行队列、报告落盘都在前台（src/workflow/runtime.ts）。
 * rack 侧不碰花名册文件，避免两个进程同时写 `.pi/steward/team.json`。
 */
function createManagerTools(targets: ReportTargets): ToolDefinition<any>[] {
	const talk = {
		name: "talk",
		label: "Talk",
		description: "把一条任务派给本部门的某个成员（用成员的名字，不是代号）。",
		parameters: Type.Object({
			target: Type.String({ description: "成员名（name）" }),
			task: Type.String({ description: "要它做什么，写清楚交付物与验收方式" }),
		}),
		async execute(_id: string, params: { target: string; task: string }) {
			const requestId = nextRequestId("talk");
			if (!send({ type: "event", name: targets.self, event: { kind: "delegate", requestId, generation: targets.generation, target: params.target, task: params.task } })) {
				return { ...refused("前台没接住这条派活（连接已断），等它回来再试。"), details: { ok: false } };
			}
			return {
				// 报告 M11：这里是「已提交」而不是「已派给」——前台还要查授权、查目标、
				// 排进队列，结果由 take 工具按 requestId 回。说「已派给」等于替前台打包票。
				content: [{ type: "text" as const, text: `已提交给前台（请求 ${requestId}）：派给 ${params.target}。结论请用 take({requestId:"${requestId}"}) 取。` }],
				details: { requestId, target: params.target },
			};
		},
	};

	const hire = {
		name: "hire",
		label: "Hire",
		description: "给本部门招人（只能招进自己的部门）。批量：一次传 members。",
		parameters: Type.Object({
			members: Type.Array(
				Type.Object({
					name: Type.String({ description: "稳定 id" }),
					codename: Type.Optional(Type.String({ description: "人名，不能是岗位名" })),
					role: Type.Optional(Type.String({ description: "worker / reviewer / planner" })),
					persona: Type.Optional(Type.String({ description: "可选：成员专属性格、风格或专长描述" })),
				}),
			),
		}),
		async execute(_id: string, params: { members: Array<{ name: string; codename?: string; role?: string; persona?: string }> }) {
			const requestId = nextRequestId("hire");
			if (!send({ type: "event", name: targets.self, event: { kind: "delegate", requestId, generation: targets.generation, target: "", task: "", hire: params.members } })) {
				return { ...refused("前台没接住这条招聘请求（连接已断），等它回来再试。"), details: { ok: false } };
			}
			return {
				content: [
					{ type: "text" as const, text: `招聘请求已上交给前台（${params.members.length} 人，请求 ${requestId}）；审批与落盘由前台完成，结论用 take({requestId:"${requestId}"}) 取。` },
				],
				details: { requestId, count: params.members.length },
			};
		},
	};

	const fire = {
		name: "fire",
		label: "Fire",
		description: "开除本部门的成员（用成员名，可一次多个）。",
		parameters: Type.Object({
			names: Type.Array(Type.String(), { description: "要开除的成员名" }),
		}),
		async execute(_id: string, params: { names: string[] }) {
			const requestId = nextRequestId("fire");
			if (!send({ type: "event", name: targets.self, event: { kind: "delegate", requestId, generation: targets.generation, target: "", task: "", fire: params.names } })) {
				return { ...refused("前台没接住这条开除请求（连接已断），等它回来再试。"), details: { ok: false } };
			}
			return {
				content: [{ type: "text" as const, text: `开除请求已上交给前台：${params.names.join("、")}（请求 ${requestId}，结论用 take 取）` }],
				details: { requestId, names: params.names },
			};
		},
	};

	const note = {
		name: "note",
		label: "Note",
		description: "写一条交接笔记给某个成员（下次派活前它会看到）。",
		parameters: Type.Object({
			target: Type.String({ description: "成员名" }),
			text: Type.String({ description: "笔记内容" }),
		}),
		async execute(_id: string, params: { target: string; text: string }) {
			const requestId = nextRequestId("note");
			if (!send({ type: "event", name: targets.self, event: { kind: "note", requestId, generation: targets.generation, target: params.target, text: params.text } })) {
				return { ...refused("前台没接住这条笔记（连接已断），等它回来再试。"), details: { ok: false } };
			}
			return {
				content: [{ type: "text" as const, text: `笔记已提交（请求 ${requestId}），会随下一次给 ${params.target} 的活一起带上。结论用 take 取。` }],
				details: { requestId, target: params.target },
			};
		},
	};

	// M11 的另一半：前台可能拒绝派活（目标不存在、越权、审批被拒），
	// 所以结论必须能按请求 id 取回来，而不是靠主管自己猜。
	const take = {
		name: "take",
		label: "Take",
		description: "取某个已提交请求的结论（requestId 由 hire/fire/note/talk 的返回给出）。",
		parameters: Type.Object({
			requestId: Type.String({ description: "请求 id，例如 talk-7" }),
		}),
		async execute(_id: string, params: { requestId: string }) {
			send({
				type: "event",
				name: targets.self,
				event: { kind: "take", requestId: params.requestId, generation: targets.generation },
			});
			// 结论经 say 回流时也会进你的会话；这里只确认请求已发出。
			return {
				content: [
					{ type: "text" as const, text: `已向前台索取 ${params.requestId} 的结论；如果已经出结果，它会立刻回流到你的会话。` },
				],
				details: { requestId: params.requestId },
			};
		},
	};

	return [talk, hire, fire, note, take];
}

/** 请求 id：把「这条工具调用」和「前台的结论」绑在一起（报告 M5/M11）。 */
function nextRequestId(kind: string): string {
	return `${kind}-${randomUUID()}`;
}

/** 统一形状：被拒时的工具返回值。 */
function refused(message: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		isError: true,
	};
}

const reportParams = () =>
	Type.Object({
		text: Type.String({ description: "要汇报的内容（markdown）" }),
		to: Type.Optional(Type.String({ description: "收件人：'up'（默认，直属上级）或 'boss'（越级）" })),
	});

function createReportTool(targets: ReportTargets): ToolDefinition<ReturnType<typeof reportParams>> {
	return {
		name: "report",
		label: "Report",
		description:
			"向上级汇报：结论、发现、风险、建议都走这里。to 默认是直属上级；reviewer/planner 可以直接 to=\"boss\" 越级上报。",
		parameters: reportParams(),
		async execute(_id, params) {
			const text = String(params.text ?? "").trim();
			if (!text) {
				return { content: [{ type: "text", text: "report 的 text 不能为空" }], details: { ok: false }, isError: true };
			}
			// 越级通道只给审查/规划角色：他们的活本来就是挑毛病与给方案，
			// 被中间层截断等于白审。其他人（worker / manager）即使填 to:"boss"
			// 也按逐级走——谁派的活回执先回给谁，不许越过主管直报。
			const wantsBoss = params.to === "boss";
			const escalate = wantsBoss && targets.canEscalate;
			send({
				type: "event",
				name: targets.self,
				event: { kind: "report", generation: targets.generation, text, escalate },
			});
			return {
				content: [{ type: "text", text: escalate ? "已提交越级上报。" : "已提交给直属上级。" }],
				details: { escalate },
			};
		},
	};
}

interface SessionEntry {
	name: string;
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	busy: boolean;
	wait?: { deadline: number; timer?: ReturnType<typeof setTimeout> };
	stopping?: boolean;
	stopVersion?: number;
	preflights: Set<Promise<void>>;
	/**
	 * 还没回执的派活：promptId → 它的原文与投递时的消息下标。
	 *
	 * 留着原文与下标是为了**按活取答复**：同一轮里可能插了好几条，
	 * 都结束时 `getLastAssistantText()` 只剩最后一条，前一条会拿到别人的答复。
	 */
	inflight: Map<string, { text: string; from: number }>;
	/** 代次（报告 H3）：同名重招时 spawn 命令带新代次，旧会话必须先丢弃。 */
	generation: number;
	/** 会话当前所在的工作目录（并行写任务的 worktree 会换它）。 */
	cwd: string;
	checkout?: { lockFile: string; db: DatabaseSync };
}


const sessions = new Map<string, SessionEntry>();
let closingSessions: Promise<void> | undefined;
let inputClosed = false;

/**
 * 往 stdout 写一帧。
 *
 * 返回 false 表示没写出去（连接已断）：管理工具据此返回 isError，
 * 而不是对着一根断掉的管子说「已提交」（报告 M11 的一半就是这种假成功）。
 */
function send(message: unknown): boolean {
	if (inputClosed) return false;
	try {
		process.stdout.write(`${JSON.stringify(message)}\n`);
		return true;
	} catch {
		return false;
	}
}

function reply(id: string | undefined, ok: boolean, data?: unknown, error?: string): void {
	send({ id, type: "reply", ok, ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
}

function requireSession(name: string): SessionEntry {
	const entry = sessions.get(name);
	if (!entry) throw new Error(`unknown session: ${name}`);
	return entry;
}

/**
 * 一次 settled 里把所有在飞派活的答复切出来。
 *
 * 为什么不能各取各的：同一轮里可能插了好几条活，它们一起 settled，
 * 每条活的「用户消息」在 session 里按投递顺序排列，答复紧跟在各自那条之后。
 * 所以按顺序找「第 k 条活的用户消息」，答案就是它到下一条用户消息之间的正文。
 * 直接用 `getLastAssistantText()` 的话，几条活会拿到同一段（最后那条）文本 —— insert-probe 就是这么抓到的。
 */
function drainAnswers(entry: SessionEntry): Array<[string, string]> {
	const messages = entry.session.messages as Array<Record<string, unknown>>;
	const jobs = [...entry.inflight.entries()];
	entry.inflight.clear();
	if (jobs.length === 0) return [];
	let cursor = Math.max(0, jobs[0]![1].from);
	const out: Array<[string, string]> = [];
	for (const [id] of jobs) {
		// 找到这条活对应的那条用户消息。
		//
		// 只认真正的用户输入：回执现在是 role:"custom" 的追加条目（报告 M5），
		// 以前它是 role:"user"，会在这里被当成「下一条活的起点」，
		// 于是答复被切到回执名下 --- 张冠李戴的根因。
		while (cursor < messages.length && !isUserTurn(messages[cursor]!)) cursor += 1;
		const start = cursor + 1;
		let end = start;
		while (end < messages.length && !isUserTurn(messages[end]!)) end += 1;
		const collected: string[] = [];
		for (let index = start; index < end; index += 1) {
			const message = messages[index]!;
			if (message.role !== "assistant") continue;
			for (const block of (message.content as Array<Record<string, unknown>>) ?? []) {
				if (block.type === "text" && typeof block.text === "string") collected.push(block.text);
			}
		}
		out.push([id, collected.join("\n").trim()]);
		cursor = end;
	}
	// 不兜底（报告 H4）：切不到就是「这一轮没说话」，如实回空串。
	// 以前在这里退回 `getLastAssistantText()`，那条多半是**上一轮**的旧话，
	// 报告于是把「这活没干成」写成「干成了」。
	return out;
}

/**
 * 这条消息算不算「一次活的起点」。
 *
 * 只认 role:"user"：扩展投递的回执是 role:"custom"（`steward-receipt`），
 * 它留在历史里给模型看，但绝不能把一条活切成两段（报告 M5 的错配就是这么来的）。
 */
function isUserTurn(message: Record<string, unknown>): boolean {
	return message.role === "user";
}

function cancelWait(entry: SessionEntry): void {
	clearTimeout(entry.wait?.timer);
	delete entry.wait;
}

function settleTasks(entry: SessionEntry, error?: string): void {
	for (const [id, text] of drainAnswers(entry)) {
		send({ type: "event", name: entry.name, event: { kind: "settled", id, text, error, generation: entry.generation } });
	}
}

function armWait(entry: SessionEntry): void {
	const wait = entry.wait;
	if (!wait || wait.timer) return;
	wait.timer = setTimeout(() => {
		if (entry.wait !== wait || sessions.get(entry.name) !== entry || entry.stopping || closingSessions) return;
		delete wait.timer;
		if (!entry.session.isIdle) return;
		cancelWait(entry);
		void entry.session.sendCustomMessage(
			{ customType: "steward-wait", content: "[steward] 等待到期，请检查当前进度并继续。", display: true },
			{ triggerTurn: true, deliverAs: "followUp" },
		).catch((error: Error) => {
			settleTasks(entry, error.message);
			send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation } });
		});
	}, Math.max(0, wait.deadline - performance.now()));
	wait.timer.unref();
}

/** 把 pi 的 session 事件裁成前台需要的最小集合，避免事件洪泛。 */
function forwardEvent(name: string, event: unknown, generation = 1): void {
	const record = event as Record<string, unknown>;
	const kind = record.type;
	// 每条事件都带代次，前台才能判断它属于「现在这个名字」还是上一代（H3）。
	const stamp = (payload: Record<string, unknown>) => ({ ...payload, generation });
	if (kind === "agent_start") {
		const entry = sessions.get(name);
		if (entry) entry.busy = true;
		send({ type: "event", name, event: stamp({ kind: "agent_start" }) });
		return;
	}
	if (kind === "turn_start" || kind === "auto_retry_start") {
		// 下一轮开始意味着真实消息已经唤醒，或模型把 wait 和其他工具一起调用了。
		const entry = sessions.get(name);
		if (entry) cancelWait(entry);
		// turn_start 早于供应商首包，自动重试等待也属于请求期。
		send({ type: "event", name, event: stamp({ kind: "request_start" }) });
		return;
	}
	if (kind === "message_end" && (record.message as { role?: string } | undefined)?.role === "assistant") {
		send({ type: "event", name, event: stamp({ kind: "request_end" }) });
		return;
	}
	if (kind === "message_update") {
		const delta = record.assistantMessageEvent as Record<string, unknown> | undefined;
		// 只转正文会把「正在思考」的成员显示成一片空白（实测：boss 往往在工具之间
		// 说一大段话，而成员先吐 thinking）。thinking 与正文一起当虚影，用户至少能看到动静。
		if (delta?.type !== "text_delta" && delta?.type !== "thinking_delta") return;
		send({ type: "event", name, event: stamp({ kind: "text_delta", text: String(delta.delta ?? "") }) });
		return;
	}
	if (kind === "tool_execution_start") {
		send({
			type: "event",
			name,
			event: stamp({ kind: "tool_start", tool: String(record.toolName ?? "?"), args: record.args }),
		});
		return;
	}
	if (kind === "tool_execution_end") {
		send({
			type: "event",
			name,
			event: stamp({ kind: "tool_end", tool: String(record.toolName ?? "?"), isError: Boolean(record.isError) }),
		});
		return;
	}
	if (kind === "agent_end" || kind === "agent_settled") {
		// 异常/中断收场时可能没有 turn_end，不能把成员永远标成“正在联网”。
		send({ type: "event", name, event: stamp({ kind: "request_end" }) });
		const entry = sessions.get(name);
		if (entry) {
			// agent_end 可能还有排队消息；只有最终 settled 才决定挂起还是交付。
			if (kind === "agent_settled") {
				entry.busy = false;
				if (record.aborted) cancelWait(entry);
				if (entry.wait) {
					send({ type: "event", name, event: stamp({ kind: "waiting" }) });
					armWait(entry);
				} else {
					settleTasks(entry);
				}
			}
			// 每轮结束把累计用量报上去：前台据此算 /steward cost。
			try {
				const stats = entry.session.getSessionStats();
				send({ type: "event", name, event: stamp({ kind: "usage", usage: stats.tokens, cost: stats.cost }) });
			} catch {
				// 拿不到统计不影响主流程。
			}
		}
		if (!(kind === "agent_settled" && entry?.wait)) {
			send({ type: "event", name, event: stamp({ kind: kind === "agent_end" ? "agent_end" : "settled" }) });
		}
		return;
	}
}

async function spawnSession(cmd: Record<string, unknown>): Promise<void> {
	const name = String(cmd.name ?? "");
	const cwd = String(cmd.cwd ?? process.cwd());
	const generation = typeof cmd.generation === "number" ? cmd.generation : 1;
	const lockFile = typeof cmd.worktreeLock === "string" ? cmd.worktreeLock : undefined;
	const existing = sessions.get(name);
	if (existing) {
		if (existing.generation === generation && existing.cwd === cwd && existing.checkout?.lockFile === lockFile && cmd.type !== "rebind") {
			reply(String(cmd.id), true, { name, resumed: true, sessionFile: existing.session.sessionFile });
			return;
		}
		await existing.session.waitForIdle();
		if (sessions.get(name) !== existing) throw new Error(`session changed: ${name}`);
	}
	// rack 独立持锁，前台退出后也不会让其他进程清除尚在使用的目录。
	const checkout = lockFile ? { lockFile, db: new DatabaseSync(lockFile, { timeout: 0 }) } : undefined;
	let session: SessionEntry["session"] | undefined;
	if (existing?.wait) {
		clearTimeout(existing.wait.timer);
		delete existing.wait.timer;
	}
	try {
		if (checkout) {
			checkout.db.exec("BEGIN; SELECT name FROM sqlite_master LIMIT 1");
			if (!existsSync(join(cwd, ".git"))) throw new Error(`worktree 不见了：${cwd}`);
		}
		const previousSession = existing?.generation === generation ? existing.session : undefined;
		session = await openMemberSession(cmd, name, cwd, generation, previousSession);
		if (closingSessions) throw new Error("rack 正在退出");
		if (sessions.get(name) !== existing) throw new Error(`session changed: ${name}`);
		existing?.session.dispose();
		existing?.checkout?.db.close();
		const entry: SessionEntry = {
			name, session, busy: false, preflights: new Set(), generation, cwd, checkout,
			inflight: previousSession && existing ? existing.inflight : new Map(),
			wait: previousSession ? existing?.wait : undefined,
		};
		sessions.set(name, entry);
		armWait(entry);
	} catch (error) {
		session?.dispose();
		checkout?.db.close();
		if (existing) armWait(existing);
		throw error;
	}
	reply(String(cmd.id), true, { name, sessionFile: session.sessionFile });
}

async function openMemberSession(
	cmd: Record<string, unknown>, name: string, cwd: string, generation: number, previousSession?: SessionEntry["session"],
): Promise<SessionEntry["session"]> {
	const sessionFile = typeof cmd.sessionFile === "string" ? cmd.sessionFile : undefined;
	const role = typeof cmd.role === "string" ? cmd.role : "worker";
	const codename = typeof cmd.codename === "string" ? cmd.codename : name;
	// 调试钩子：`PI_STEWARD_DEBUG_BROKEN=1` 时让这一轮的 prompt 立刻抛错，
	// 用来验证「失败 → 报告 failed」这条路径（scripts/terminal-probe.mjs 用）。
	const broken = process.env.PI_STEWARD_DEBUG_BROKEN === "1";

	// 复用已存在的 session 文件（角色连续性），否则新建。
	// 路径由前台指定：直接用 `SessionManager.open` 打开，文件不存在时它会把
	// 首次写入落到同一路径，这样成员与 session 文件是一对一绑死的。
	const sessionDir = sessionFile ? dirname(sessionFile) : undefined;
	if (sessionDir) mkdirSync(sessionDir, { recursive: true });
	const manager = previousSession && previousSession.sessionFile === sessionFile
		? previousSession.sessionManager
		: sessionFile ? SessionManager.open(sessionFile, sessionDir, cwd) : SessionManager.inMemory(cwd);

	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		// 角色的规矩走 append system prompt（不是覆盖）：宿主那套工具说明书还留着，
		// 我们的角色约束追加在后面。
		...(typeof cmd.systemPrompt === "string" && cmd.systemPrompt
			? { appendSystemPrompt: [cmd.systemPrompt] }
			: {}),
	});
	await loader.reload();
	const tools = toolsForRole(role, cmd.tools, loader);

	const managerTools = tools.includes("talk")
		? createManagerTools({ self: name, generation, canEscalate: false })
		: [];
	const customTools = [...managerTools];
	if (tools.includes("wait")) {
		customTools.push({
			name: "wait",
			label: "Wait",
			description: "单独调用。结束本轮并保留当前任务，收到新消息或到期时继续。退出 Pi 会取消等待。",
			parameters: Type.Object({ seconds: Type.Number({ exclusiveMinimum: 0, maximum: 2_147_483 }) }),
			async execute(_id, { seconds }, signal) {
				signal?.throwIfAborted();
				const entry = requireSession(name);
				if (entry.stopping) throw new Error(`${name} 正在停活`);
				cancelWait(entry);
				entry.wait = { deadline: performance.now() + seconds * 1000 };
				return {
					content: [{ type: "text", text: `等待消息，最久 ${seconds} 秒。` }],
					details: {},
					terminate: true,
				};
			},
		});
	}
	// 越级上报的通道只开给审查/规划角色（逐级权责的例外）。
	if (tools.includes("report")) {
		customTools.push(createReportTool({ self: name, generation, canEscalate: role === "reviewer" || role === "planner" }));
	}

	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		resourceLoader: loader,
		tools,
		customTools,
	});
	// 扩展必须先 bind 才会触发 `session_start`。
	//
	// `createAgentSession()` 只把扩展加载进来，不 bind 的话宿主那套生命周期事件一个都不发：
	// 于是任何挂在 `session_start` 上的扩展（比如 Loom 把 provider 指到它的代理）
	// **对成员从来不生效** —— 成员的请求直连上游，Loom 一个字节都看不到（实测：成员会话
	// 在 Loom 里 records=0，boss 的 TUI 会话却有几十上百条）。
	// `mode: "print"` 是因为成员没有 UI；`onError` 把扩展异常转成事件，别让一个扩展报错
	// 就让成员静默死掉。
	try {
		await session.bindExtensions({
			mode: "print",
			onError: (error) => {
				send({ type: "event", name, event: { kind: "log", text: `扩展出错（${error.event}）：${error.error}` } });
			},
		});
		// 名字进 session_info，供外部观测区分同名成员的代次。
		session.setSessionName(`${codename}#${generation}`);
	} catch (error) {
		session.dispose();
		throw error;
	}
	if (broken) {
		// 只改 prompt：别的命令（status / say / abort / dispose）照常工作。
		// eslint-disable-next-line @typescript-eslint/unbound-method
		const realPrompt = session.prompt.bind(session);
		void realPrompt;
		session.prompt = (async () => {
			throw new Error("PI_STEWARD_DEBUG_BROKEN=1：这一轮被故意打断（探针用）");
		}) as typeof session.prompt;
	}

	session.subscribe((event) => {
		// 事件带代次：前台据此把旧会话的尾部事件挡在新成员之外（报告 H3）。
		forwardEvent(name, event, generation);
	});
	return session;
}

const sessionChanges = new Map<string, Promise<void>>();

/** 同一会话的重建与交接必须依次完成。 */
async function changeSession(name: string, change: () => Promise<void>): Promise<void> {
	const previous = sessionChanges.get(name);
	const running = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => {
		if (closingSessions) throw new Error("rack 正在退出");
		return change();
	});
	sessionChanges.set(name, running);
	try {
		await running;
	} finally {
		if (sessionChanges.get(name) === running) sessionChanges.delete(name);
	}
}

/** 停活时还要等待 Pi 正在准备的输入，避免它在取消后才进入会话。 */
function submitPrompt(entry: SessionEntry, text: string, options: NonNullable<Parameters<SessionEntry["session"]["prompt"]>[1]>): Promise<void> {
	if (closingSessions) return Promise.reject(new Error("rack 正在退出"));
	if (entry.stopping) return Promise.reject(new Error(`${entry.name} 正在停活`));
	let signalReady!: () => void;
	const ready = new Promise<void>((resolve) => { signalReady = resolve; });
	const endPreflight = () => {
		entry.preflights.delete(ready);
		signalReady();
	};
	entry.preflights.add(ready);
	return entry.session.prompt(text, {
		...options,
		preflightResult: (disposition) => {
			endPreflight();
			options.preflightResult?.(disposition);
		},
	}).finally(endPreflight);
}

async function abortMember(entry: SessionEntry): Promise<void> {
	if (entry.stopping) throw new Error(`${entry.name} 正在停活`);
	entry.stopping = true;
	entry.stopVersion = (entry.stopVersion ?? 0) + 1;
	const wasWaiting = Boolean(entry.wait);
	cancelWait(entry);
	const cancelledIds = [...entry.inflight.keys()];
	entry.inflight.clear();
	const { session } = entry;
	try {
		session.clearQueue();
		const aborting = session.abort();
		if (entry.preflights.size === 0) {
			await aborting;
		} else {
			// Pi 的输入钩子和鉴权可能仍在异步准备这条消息。准备结束后再取消一次。
			const abortPreflights = Promise.all([...entry.preflights]).then(async () => {
				session.clearQueue();
				await session.abort();
			});
			await Promise.all([aborting, abortPreflights]);
		}
		entry.busy = false;
	} finally {
		entry.stopping = false;
		for (const id of cancelledIds) {
			send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation, id, error: "任务已停止" } });
		}
		if (wasWaiting) send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation } });
	}
}

/** 交接以已写进会话文件的消息为凭证。重试时复用该凭证。 */
async function receiveHandover(entry: SessionEntry, stopVersion: number | undefined, deliveryId: string, text: string): Promise<void> {
	const { session, name } = entry;
	const file = session.sessionFile;
	if (!file) throw new Error("交接需要可持久化的成员会话");
	const marker = `[steward-handover ${deliveryId}]\n`;
	const received = () => existsSync(file) && session.sessionManager.getEntries().some((item) => {
		const content = item.type === "custom_message" && item.customType === "steward-handover" ? item.content
			: item.type === "message" && item.message.role === "user" ? item.message.content : undefined;
		return typeof content === "string" ? content.startsWith(marker)
			: content?.some((part) => part.type === "text" && part.text.startsWith(marker));
	});
	await session.waitForIdle();
	if (closingSessions) throw new Error("rack 正在退出");
	if (sessions.get(name) !== entry) throw new Error(`session changed: ${name}`);
	if (entry.stopVersion !== stopVersion || entry.stopping) throw new Error(`${name} 的任务已停止`);
	if (received()) return;
	let unsubscribe: (() => void) | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			unsubscribe = session.subscribe((event) => {
				if (event.type === "message_end" && (event.message.role === "user" || event.message.role === "custom")) {
					// Pi 先发事件，在同一调用栈内追加 JSONL，再核对凭证。
					queueMicrotask(() => { if (received()) resolve(); });
				}
			});
			const content = marker + text;
			const delivery = entry.inflight.size || entry.wait
				? session.sendCustomMessage({ customType: "steward-handover", content, display: true }, { triggerTurn: true, deliverAs: "followUp" })
				: submitPrompt(entry, content, { source: "extension", expandPromptTemplates: false });
			void delivery.then(
				() => received() ? resolve() : reject(new Error("交接消息未写入成员会话")),
				(error: unknown) => received() ? resolve() : reject(error),
			);
		});
	} finally {
		unsubscribe?.();
	}
}

function closeSessions(): Promise<void> {
	closingSessions ??= Promise.resolve().then(async () => {
		await Promise.allSettled([...sessions.values()].map((entry) => entry.stopping ? entry.session.abort() : abortMember(entry)));
		await Promise.allSettled(sessionChanges.values());
		for (const entry of sessions.values()) {
			entry.session.dispose();
			entry.checkout?.db.close();
		}
		sessions.clear();
	});
	return closingSessions;
}

async function handle(cmd: Record<string, unknown>): Promise<void> {
	const id = typeof cmd.id === "string" ? cmd.id : undefined;
	const type = String(cmd.type ?? "");
	try {
		if (closingSessions && type !== "shutdown") throw new Error("rack 正在退出");
		switch (type) {
			case "hello":
				reply(id, true, { pid: process.pid, sessions: [...sessions.keys()] });
				return;
			case "spawn":
			case "cwd":
			case "rebind":
				await changeSession(String(cmd.name), () => spawnSession(cmd));
				return;
			case "handover": {
				const name = String(cmd.name);
				const deliveryId = String(cmd.deliveryId ?? "");
				if (!deliveryId) throw new Error("missing handover id");
				const previous = sessions.get(name);
				const stopVersion = previous?.stopVersion;
				if (previous?.stopping) throw new Error(`${name} 正在停活`);
				await changeSession(name, () => {
					if (previous?.stopVersion !== stopVersion) throw new Error(`${name} 的任务已停止`);
					const entry = requireSession(name);
					return receiveHandover(entry, entry.stopVersion, deliveryId, String(cmd.text ?? ""));
				});
				reply(id, true);
				return;
			}
			case "prompt": {
				const name = String(cmd.name);
				const previous = sessions.get(name);
				const stopVersion = previous?.stopVersion;
				if (previous?.stopping) throw new Error(`${name} 正在停活`);
				await sessionChanges.get(name);
				if (closingSessions) throw new Error("rack 正在退出");
				if (previous?.stopVersion !== stopVersion) throw new Error(`${name} 的任务已停止`);
				const entry = requireSession(name);
				if (entry.stopping) throw new Error(`${name} 正在停活`);
				const wasBusy = entry.busy;
				entry.busy = true;
				const streaming = cmd.streaming === "steer" || cmd.streaming === "followUp" ? cmd.streaming : undefined;
				const promptId = typeof cmd.promptId === "string" ? cmd.promptId : undefined;
				if (!promptId && (entry.wait || (streaming && entry.inflight.size))) {
					// 回执和追问留在同一任务内，不占新的用户消息区间。
					void entry.session.sendCustomMessage(
						{ customType: "steward-receipt", content: String(cmd.text ?? ""), display: true },
						{ triggerTurn: true, deliverAs: streaming ?? "followUp" },
					).catch((error: Error) => {
						send({ type: "event", name, event: { kind: "log", generation: entry.generation, text: error.message } });
					});
					reply(id, true, { disposition: wasBusy ? "queued" : "started" });
					return;
				}
				// 这条 prompt 什么时候算「跑完」：settled 时统一通知，并带上它自己那段答复。
				// 不能只按「下一次 settled」等 —— 上一轮结束时也会 settled，
				// 前台会提前醒来读到上一轮的文本（insert-probe 就是这么暴露出来的）。
				if (promptId) {
					entry.inflight.set(promptId, {
						text: String(cmd.text ?? ""),
						from: entry.session.messages.length,
					});
					// 立刻回执：跟踪式派活由 settled 收口，不能等 prompt() 返回再回。
					reply(id, true, { queued: true, busy: wasBusy });
				}
				// 不 await：提示词可能在跑很久，前台不阻塞在一条命令上。
				void (async () => {
					let accepted = false;
					try {
						let handled = false;
						await submitPrompt(entry, String(cmd.text ?? ""), {
							streamingBehavior: streaming,
							preflightResult: (disposition) => {
								handled = disposition === "handled";
								if (streaming !== "followUp" || promptId || handled) return;
								accepted = true;
								reply(id, true, { disposition });
							},
						});
						if (handled && (promptId || streaming === "followUp")) throw new Error("prompt was handled without delivery");
						if (!promptId && !accepted) reply(id, true, { text: entry.session.getLastAssistantText() });
					} catch (error) {
						// 跟踪式派活已经回过 ack 了，这里只能把失败通知出去。
						// 必须带 error：不带就等于「跑完了但没说话」，前台会记成 unknown/成功（H4）。
						if (promptId) {
							if (!entry.inflight.delete(promptId)) return;
							send({
								type: "event",
								name: entry.name,
								event: { kind: "settled", generation: entry.generation, id: promptId, error: (error as Error).message },
							});
						} else if (!accepted) reply(id, false, undefined, (error as Error).message);
					} finally {
						if (entry.session.isIdle) entry.busy = false;
					}
				})();
				return;
			}
			case "abort": {
				const entry = sessions.get(String(cmd.name));
				if (entry) await abortMember(entry);
				reply(id, true);
				return;
			}
			case "say": {
				// 追加一条通知（报告 M5）。
				//
				// 以前用 `session.sendUserMessage()`：它是「用户输入」，会进 agent 循环，
				// 于是主管收到一条回执就等于多跑一轮模型（花钱、还可能顺手再派活），
				// 而且回执混进用户消息区间，按区间切答复时会和张冠李戴。
				// 现在只落一条 custom message：留在会话历史里（下一轮模型看得到），
				// 但绝不触发新一轮，也不占用「用户消息区间」。
				const entry = requireSession(String(cmd.name));
				const text = String(cmd.text ?? "");
				entry.session.sessionManager.appendCustomMessageEntry(
					"steward-receipt",
					[{ type: "text", text }],
					true,
					{ from: "steward" },
				);
				reply(id, true, { messages: entry.session.messages.length, appended: true });
				return;
			}
			case "wait-settled": {
				// 只登记，不投递：前台用它等「当前这一轮跑完」。
				const entry = requireSession(String(cmd.name));
				const promptId = String(cmd.promptId ?? "");
				if (!entry.busy && !entry.wait) {
					// 已经空了：立刻认账。
					if (promptId) send({ type: "event", name: entry.name, event: { kind: "settled", id: promptId } });
					reply(id, true, { settled: true });
					return;
				}
				if (promptId) {
					entry.inflight.set(promptId, { text: "", from: entry.session.messages.length });
				}
				if (entry.wait) send({ type: "event", name: entry.name, event: { kind: "waiting", generation: entry.generation } });
				reply(id, true, { settled: false });
				return;
			}
			case "status": {
				const entry = requireSession(String(cmd.name));
				const stats = entry.session.getSessionStats();
				reply(id, true, {
					name: entry.name,
					busy: entry.busy,
					waiting: Boolean(entry.wait && !entry.busy),
					sessionFile: entry.session.sessionFile,
					messages: entry.session.messages.length,
					tools: entry.session.getActiveToolNames(),
					usage: stats.tokens,
					cost: stats.cost,
					// 插入模式下前台靠它拿「这一轮说完的话」。
					text: entry.session.getLastAssistantText(),
				});
				return;
			}
			case "dispose": {
				const name = String(cmd.name);
				await changeSession(name, async () => {
					const entry = sessions.get(name);
					if (!entry) return;
					await abortMember(entry);
					entry.session.dispose();
					entry.checkout?.db.close();
					sessions.delete(name);
				});
				reply(id, true);
				return;
			}
			case "shutdown": {
				await closeSessions();
				reply(id, true);
				setTimeout(() => process.exit(0), 0);
				return;
			}
			default:
				reply(id, false, undefined, `unknown command: ${type}`);
		}
	} catch (error) {
		reply(id, false, undefined, (error as Error).message);
	}
}

/** 按行切 stdin；只处理完整行，尾部残片留到下一块。 */
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (line) {
			let cmd: Record<string, unknown>;
			try {
				cmd = JSON.parse(line) as Record<string, unknown>;
			} catch (error) {
				send({ type: "fatal", error: `bad json: ${(error as Error).message}` });
				index = buffer.indexOf("\n");
				continue;
			}
			void handle(cmd);
		}
		index = buffer.indexOf("\n");
	}
});

process.stdin.on("end", () => {
	inputClosed = true;
	void closeSessions().then(() => process.exit(0), () => process.exit(1));
});
