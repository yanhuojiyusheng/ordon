/**
 * rack —— 子进程侧的 session 宿主。
 *
 * 一个 rack 进程里跑 N 个 `AgentSession`（in-process，不是 N 个 pi CLI 进程）。
 * 前台用 JSONL 跟它说话：每行一条 JSON 对象，字段 `id` 用于配对响应。
 *
 * 协议（前台 → rack）
 *   { id, type: "hello" }
 *   { id, type: "spawn",  name, cwd, sessionFile, role, tools? }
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
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

/** 员工允许的工具集。hire/fire/talk 不在其中，所以员工没有雇人的能力。 */
const WORKER_TOOLS = ["read", "write", "edit", "grep", "glob", "bash", "ls"];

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
		if (entry) entry.busy = false;
		send({ type: "event", name, event: { kind: kind === "agent_end" ? "agent_end" : "settled" } });
	}
}

async function spawnSession(cmd: Record<string, unknown>): Promise<void> {
	const name = String(cmd.name ?? "");
	const cwd = String(cmd.cwd ?? process.cwd());
	const sessionFile = typeof cmd.sessionFile === "string" ? cmd.sessionFile : undefined;
	const tools = Array.isArray(cmd.tools) ? cmd.tools.map(String) : WORKER_TOOLS;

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
	});
	await loader.reload();

	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		resourceLoader: loader,
		tools,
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
				reply(id, true, {
					name: entry.name,
					busy: entry.busy,
					sessionFile: entry.session.sessionFile,
					messages: entry.session.messages.length,
					tools: entry.session.getActiveToolNames(),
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
