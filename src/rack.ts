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
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

/**
 * 角色 → 工具集。
 *
 * 与 `src/rack-protocol.ts` 里的 ROLE_TOOLS 是同一张表，故意抄两份：这个文件
 * 会被 node 直接执行，不能 import 本地模块（见文件头注释）。改的时候两边一起改。
 */
const ROLE_TOOLS = {
	manager: ["read", "grep", "find", "ls", "bash", "hire", "fire", "talk", "note", "report"],
	worker: ["read", "write", "edit", "grep", "find", "bash", "ls", "report"],
	reviewer: ["read", "grep", "find", "ls", "bash", "report"],
	planner: ["read", "grep", "find", "ls", "report"],
};

/** 角色只决定工具集，取不到就当 worker（显式给了 tools 就以它为准）。 */
function toolsForRole(role: string | undefined, explicit: unknown): string[] {
	if (Array.isArray(explicit)) return explicit.map(String);
	if (role && Object.prototype.hasOwnProperty.call(ROLE_TOOLS, role)) {
		return [...ROLE_TOOLS[role as keyof typeof ROLE_TOOLS]];
	}
	return [...ROLE_TOOLS.worker];
}

/**
 * 员工侧的 report 工具。
 *
 * 它在 rack 里造而不是 import `agent-tools.ts`，同样是为了让本文件零本地依赖；
 * 两份实现的行为约定：`to === "boss"` 算越级，其余投给直属上级。
 */
interface ReportTargets {
	self: string;
	codename: string;
	up: string;
}

/**
 * manager 的派活工具。
 *
 * 只做「把活转给前台」：真正的派发、串行队列、报告落盘都在前台（src/runtime.ts）。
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
			send({
				type: "event",
				name: targets.self,
				event: { kind: "delegate", from: targets.codename, target: params.target, task: params.task },
			});
			return {
				content: [{ type: "text" as const, text: `已派给 ${params.target}；它的报告会回到你的会话。` }],
				details: { target: params.target },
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
				}),
			),
		}),
		async execute(_id: string, params: { members: Array<{ name: string; codename?: string; role?: string }> }) {
			send({
				type: "event",
				name: targets.self,
				event: { kind: "delegate", from: targets.codename, target: "", task: "", hire: params.members },
			});
			return {
				content: [
					{ type: "text" as const, text: `招聘请求已上交给前台（${params.members.length} 人）；审批与落盘由前台完成。` },
				],
				details: { count: params.members.length },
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
			send({
				type: "event",
				name: targets.self,
				event: { kind: "delegate", from: targets.codename, target: "", task: "", fire: params.names },
			});
			return {
				content: [{ type: "text" as const, text: `开除请求已上交给前台：${params.names.join("、")}` }],
				details: { names: params.names },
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
			send({
				type: "event",
				name: targets.self,
				event: { kind: "note", from: targets.codename, target: params.target, text: params.text },
			});
			return { content: [{ type: "text" as const, text: `已记下给 ${params.target} 的笔记` }], details: { target: params.target } };
		},
	};

	return [talk, hire, fire, note];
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
			const escalate = params.to === "boss";
			const to = escalate ? "boss" : targets.up;
			send({
				type: "event",
				name: targets.self,
				event: { kind: "report", from: targets.codename, to, text, escalate },
			});
			return {
				content: [{ type: "text", text: `已上报给 ${to}${escalate ? "（越级）" : ""}` }],
				details: { to, escalate },
			};
		},
	};
}

interface SessionEntry {
	name: string;
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	busy: boolean;
}


const sessions = new Map<string, SessionEntry>();

function send(message: unknown): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: string | undefined, ok: boolean, data?: unknown, error?: string): void {
	send({ id, type: "reply", ok, ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
}

function requireSession(name: string): SessionEntry {
	const entry = sessions.get(name);
	if (!entry) throw new Error(`unknown session: ${name}`);
	return entry;
}

/** 把 pi 的 session 事件裁成前台需要的最小集合，避免事件洪泛。 */
function forwardEvent(name: string, event: unknown): void {
	const record = event as Record<string, unknown>;
	const kind = record.type;
	if (kind === "message_update") {
		const delta = record.assistantMessageEvent as Record<string, unknown> | undefined;
		if (delta?.type !== "text_delta") return;
		send({ type: "event", name, event: { kind: "text_delta", text: String(delta.delta ?? "") } });
		return;
	}
	if (kind === "tool_execution_start") {
		send({
			type: "event",
			name,
			event: { kind: "tool_start", tool: String(record.toolName ?? "?"), args: record.args },
		});
		return;
	}
	if (kind === "tool_execution_end") {
		send({
			type: "event",
			name,
			event: { kind: "tool_end", tool: String(record.toolName ?? "?"), isError: Boolean(record.isError) },
		});
		return;
	}
	if (kind === "agent_end" || kind === "agent_settled") {
		const entry = sessions.get(name);
		if (entry) {
			entry.busy = false;
			// 每轮结束把累计用量报上去：前台据此算 /steward cost。
			try {
				const stats = entry.session.getSessionStats();
				send({ type: "event", name, event: { kind: "usage", usage: stats.tokens, cost: stats.cost } });
			} catch {
				// 拿不到统计不影响主流程。
			}
		}
		send({ type: "event", name, event: { kind: kind === "agent_end" ? "agent_end" : "settled" } });
	}
}

async function spawnSession(cmd: Record<string, unknown>): Promise<void> {
	const name = String(cmd.name ?? "");
	const cwd = String(cmd.cwd ?? process.cwd());
	const sessionFile = typeof cmd.sessionFile === "string" ? cmd.sessionFile : undefined;
	const role = typeof cmd.role === "string" ? cmd.role : "worker";
	const tools = toolsForRole(role, cmd.tools);
	const codename = typeof cmd.codename === "string" ? cmd.codename : name;
	const up = typeof cmd.up === "string" ? cmd.up : "boss";

	if (sessions.has(name)) {
		const existing = sessions.get(name)!;
		reply(String(cmd.id), true, { name, resumed: true, sessionFile: existing.session.sessionFile });
		return;
	}

	// 复用已存在的 session 文件（角色连续性），否则新建。
	// 路径由前台指定：直接用 `SessionManager.open` 打开，文件不存在时它会把
	// 首次写入落到同一路径，这样成员与 session 文件是一对一绑死的。
	const sessionDir = sessionFile ? dirname(sessionFile) : undefined;
	if (sessionDir) mkdirSync(sessionDir, { recursive: true });
	const manager = sessionFile
		? SessionManager.open(sessionFile, sessionDir, cwd)
		: SessionManager.inMemory(cwd);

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

	// 角色能用的工具里那些「由 rack 自己提供」的：report 必定有，
	// manager 另外还有派活三件套（它们需要知道团队与上级，只能在这里造）。
	const managerTools = tools.includes("talk") ? createManagerTools({ self: name, codename, up }) : [];
	const customTools = [...managerTools];
	if (tools.includes("report")) customTools.push(createReportTool({ self: name, codename, up }));

	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		resourceLoader: loader,
		tools,
		customTools,
	});

	session.subscribe((event) => forwardEvent(name, event));
	sessions.set(name, { name, session, busy: false });

	reply(String(cmd.id), true, { name, sessionFile: sessionFile ?? session.sessionFile });
}

async function handle(cmd: Record<string, unknown>): Promise<void> {
	const id = typeof cmd.id === "string" ? cmd.id : undefined;
	const type = String(cmd.type ?? "");
	try {
		switch (type) {
			case "hello":
				reply(id, true, { pid: process.pid, sessions: [...sessions.keys()] });
				return;
			case "spawn":
				await spawnSession(cmd);
				return;
			case "prompt": {
				const entry = requireSession(String(cmd.name));
				entry.busy = true;
				const streaming = cmd.streaming === "steer" || cmd.streaming === "followUp" ? cmd.streaming : undefined;
				// 不 await：提示词可能在跑很久，前台不阻塞在一条命令上。
				void (async () => {
					try {
						const result = await entry.session.prompt(String(cmd.text ?? ""), streaming ? { streamingBehavior: streaming } : undefined);
						reply(id, true, { disposition: result, text: entry.session.getLastAssistantText() });
					} catch (error) {
						reply(id, false, undefined, (error as Error).message);
					}
				})();
				return;
			}
			case "abort": {
				const entry = requireSession(String(cmd.name));
				await entry.session.abort();
				entry.busy = false;
				reply(id, true);
				return;
			}
			case "say": {
				// 把一条「用户消息」塞进成员会话且不触发新一轮（needReply 的回复走这里）。
				const entry = requireSession(String(cmd.name));
				await entry.session.sendUserMessage(String(cmd.text ?? ""), { deliverAs: "followUp" });
				reply(id, true, { messages: entry.session.messages.length });
				return;
			}
			case "status": {
				const entry = requireSession(String(cmd.name));
				const stats = entry.session.getSessionStats();
				reply(id, true, {
					name: entry.name,
					busy: entry.busy,
					sessionFile: entry.session.sessionFile,
					messages: entry.session.messages.length,
					tools: entry.session.getActiveToolNames(),
					usage: stats.tokens,
					cost: stats.cost,
				});
				return;
			}
			case "dispose": {
				const entry = sessions.get(String(cmd.name));
				if (entry) {
					entry.session.dispose();
					sessions.delete(entry.name);
				}
				reply(id, true);
				return;
			}
			case "shutdown": {
				for (const entry of sessions.values()) entry.session.dispose();
				sessions.clear();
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
	for (const entry of sessions.values()) entry.session.dispose();
	process.exit(0);
});
