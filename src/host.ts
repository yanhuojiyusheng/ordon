import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { WORKER_TOOLS } from "./rack-protocol.js";

/** 前台与某一个成员的通信把手。 */
export interface Host {
	/** 让成员开工；返回它这一轮的最终文本。 */
	prompt(name: string, text: string): Promise<string>;
	/** 往成员会话追加一条用户消息，不触发新一轮。 */
	say(name: string, text: string): Promise<void>;
	/** 中断成员当前这一轮。 */
	abort(name: string): Promise<void>;
	/** 成员当前是否还活着（session 还在 rack 里）。 */
	alive(name: string): Promise<boolean>;
	/** 关掉成员所在 rack 进程（模拟崩溃，用于自愈验证）。 */
	killRack(name: string): void;
	/** 关掉全部 rack 进程；扩展卸载时调用。 */
	shutdown(): void;
}

export interface HostOptions {
	cwd: string;
	/** 每个 rack 进程托管多少个成员。 */
	rackSize: number;
	sessionsDir: string;
}

interface Pending {
	resolve: (value: Record<string, unknown>) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

class RackProcess {
	readonly name: string;
	private child: ChildProcess | undefined;
	private buffer = "";
	private seq = 0;
	private pending = new Map<string, Pending>();
	private sessions = new Map<string, string>();
	/** 已分配给本进程的成员（含尚未 spawn 的），用于容量规划。 */
	private assigned = new Set<string>();
	private listeners: Array<(session: string, event: unknown) => void> = [];

	constructor(
		name: string,
		private readonly cwd: string,
	) {
		this.name = name;
	}

	onEvent(listener: (session: string, event: unknown) => void): void {
		this.listeners.push(listener);
	}

	get isUp(): boolean {
		return this.child !== undefined && this.child.exitCode === null;
	}

	get sessionNames(): string[] {
		return [...this.sessions.keys()];
	}

	get memberCount(): number {
		return this.assigned.size;
	}

	assign(member: string): void {
		this.assigned.add(member);
	}

	unassign(member: string): void {
		this.assigned.delete(member);
		this.sessions.delete(member);
	}

	private ensure(): void {
		if (this.isUp) return;
		const entry = join(import.meta.dirname, "rack.ts");
		const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", entry], {
			cwd: this.cwd,
			stdio: ["pipe", "pipe", "inherit"],
		});
		this.child = child;
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => this.ingest(chunk));
		child.on("exit", () => {
			// 只有「当前这个」进程退出才清理；否则会误伤刚重拉起来的新进程。
			if (this.child !== child) return;
			this.child = undefined;
			this.failAll(`rack ${this.name} exited`);
		});
		child.on("error", (error) => {
			if (this.child !== child) return;
			this.failAll(`rack ${this.name}: ${error.message}`);
		});
	}

	private ingest(chunk: string): void {
		this.buffer += chunk;
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			const line = this.buffer.slice(0, index).trim();
			this.buffer = this.buffer.slice(index + 1);
			if (line) this.handleLine(line);
			index = this.buffer.indexOf("\n");
		}
	}

	private handleLine(line: string): void {
		let frame: Record<string, unknown>;
		try {
			frame = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		if (frame.type === "reply") {
			const id = typeof frame.id === "string" ? frame.id : undefined;
			if (!id) return;
			const pending = this.pending.get(id);
			if (!pending) return;
			this.pending.delete(id);
			clearTimeout(pending.timer);
			if (frame.ok) pending.resolve((frame.data as Record<string, unknown> | undefined) ?? {});
			else pending.reject(new Error(String(frame.error ?? "rack error")));
			return;
		}
		if (frame.type === "event") {
			const session = String(frame.name ?? "");
			for (const listener of this.listeners) listener(session, frame.event);
			return;
		}
		if (frame.type === "fatal") {
			this.failAll(String(frame.error));
		}
	}

	private failAll(reason: string): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(reason));
			this.pending.delete(id);
		}
	}

	/** 不触发重拉：进程不在就直接失败，供健康检查使用。 */
	sendIfUp(cmd: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
		if (!this.isUp) return Promise.reject(new Error(`rack ${this.name} is down`));
		return this.dispatch(cmd, timeoutMs);
	}

	send(cmd: Record<string, unknown>, timeoutMs = 900_000): Promise<Record<string, unknown>> {
		this.ensure();
		return this.dispatch(cmd, timeoutMs);
	}

	private dispatch(cmd: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
		const child = this.child;
		const stdin = child?.stdin;
		if (!child || !stdin) return Promise.reject(new Error(`rack ${this.name} is not running`));
		const id = `c${++this.seq}`;
		const line = `${JSON.stringify({ id, ...cmd })}\n`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`rack ${this.name}: timeout on ${String(cmd.type)}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			stdin.write(line);
		});
	}

	rememberSession(name: string, sessionFile: string): void {
		this.sessions.set(name, sessionFile);
	}

	/** 进程重拉前，把它承载的 session 全部忘掉，好让 spawn 重新走一遍。 */
	forgetAllSessions(): void {
		this.sessions.clear();
	}

	kill(): void {
		const child = this.child;
		this.child = undefined;
		this.buffer = "";
		this.failAll(`rack ${this.name} killed`);
		child?.kill("SIGKILL");
	}

	shutdown(): void {
		void this.send({ type: "shutdown" }, 2000)
			.catch(() => {})
			.finally(() => this.kill());
	}
}

/**
 * rack 池：成员一律按名寻址，池负责决定它落在哪个进程、进程挂了怎么重拉。
 *
 * 重拉是惰性的——下一次 `prompt()` 发现进程不在就重新 spawn，并重放 spawn 命令。
 * session 文件是持久化的，所以重拉后上下文自动接上，这正是「不丢活」的关键。
 */
export class RackPool implements Host {
	private racks = new Map<string, RackProcess>();
	private memberRack = new Map<string, string>();
	private memberSession = new Map<string, string>();
	private eventHandlers: Array<(member: string, event: { kind: string; [k: string]: unknown }) => void> = [];
	private seq = 0;

	constructor(private readonly options: HostOptions) {}

	/** 订阅成员事件（text_delta / tool_start / …），用于刷状态与面板。 */
	onMemberEvent(handler: (member: string, event: { kind: string; [k: string]: unknown }) => void): void {
		this.eventHandlers.push(handler);
	}

	private rackFor(member: string): RackProcess {
		const name = this.memberRack.get(member);
		const rack = name ? this.racks.get(name) : undefined;
		if (rack) return rack;
		return this.place(member);
	}

	/** 把成员分配到 rack：优先补满已有进程，否则按 rackSize 轮转新建。 */
	private place(member: string): RackProcess {
		for (const rack of this.racks.values()) {
			if (rack.memberCount < this.options.rackSize) {
				rack.assign(member);
				this.memberRack.set(member, rack.name);
				return rack;
			}
		}
		const name = `rack-${++this.seq}`;
		const rack = new RackProcess(name, this.options.cwd);
		rack.onEvent((session, event) => {
			for (const handler of this.eventHandlers) handler(session, event as { kind: string; [k: string]: unknown });
		});
		rack.assign(member);
		this.racks.set(name, rack);
		this.memberRack.set(member, name);
		return rack;
	}

	/** 确保成员已在某个 rack 里 spawn 过；进程刚被重拉时会重放 spawn。 */
	async ensureMember(member: string): Promise<RackProcess> {
		const rack = this.rackFor(member);
		const wasUp = rack.isUp;
		const known = rack.sessionNames.includes(member);
		if (wasUp && known) return rack;
		if (!wasUp) {
			// 进程刚起（或刚被重拉）：它对新进程而言是空的，得重新 spawn 一次。
			rack.forgetAllSessions();
		}
		const sessionFile = this.memberSession.get(member);
		const data = await rack.send({
			type: "spawn",
			name: member,
			cwd: this.options.cwd,
			sessionFile,
			tools: [...WORKER_TOOLS],
		});
		const actual = String(data.sessionFile ?? sessionFile ?? "");
		if (actual) {
			this.memberSession.set(member, actual);
			rack.rememberSession(member, actual);
		}
		return rack;
	}

	/** 绑定成员的 session 文件（成员被 hire 时就知道自己的文件路径）。 */
	bindSession(member: string, sessionFile: string): void {
		this.memberSession.set(member, sessionFile);
		this.place(member);
	}

	sessionOf(member: string): string | undefined {
		return this.memberSession.get(member);
	}

	/** 往成员会话里追加一条用户消息，不会触发新一轮。 */
	async say(name: string, text: string): Promise<void> {
		const rack = await this.ensureMember(name);
		await rack.send({ type: "say", name, text }, 30_000);
	}

	async prompt(name: string, text: string): Promise<string> {
		const rack = await this.ensureMember(name);
		const data = await rack.send({ type: "prompt", name, text });
		return String(data.text ?? "");
	}

	async abort(name: string): Promise<void> {
		const rack = this.racks.get(this.memberRack.get(name) ?? "");
		if (!rack) return;
		await rack.send({ type: "abort", name }).catch(() => {});
	}

	async alive(name: string): Promise<boolean> {
		const rackName = this.memberRack.get(name);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		if (!rack || !rack.isUp) return false;
		try {
			await rack.sendIfUp({ type: "status", name }, 10_000);
			return true;
		} catch {
			return false;
		}
	}

	killRack(name: string): void {
		const rackName = this.memberRack.get(name);
		if (!rackName) return;
		this.racks.get(rackName)?.kill();
	}

	/** 成员所在的 rack 进程名（用于面板/日志）。 */
	rackOf(name: string): string | undefined {
		return this.memberRack.get(name);
	}

	/** 已创建过的 rack 进程名。 */
	rackNames(): string[] {
		return [...this.racks.keys()];
	}

	/** 成员所在 rack 是否还活着。 */
	rackIsUp(name: string): boolean {
		const rackName = this.memberRack.get(name);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		return rack?.isUp ?? false;
	}

	/** 清空成员分配（fire 时用），但不动 session 文件。 */
	forget(member: string): void {
		const rackName = this.memberRack.get(member);
		const rack = rackName ? this.racks.get(rackName) : undefined;
		rack?.unassign(member);
		this.memberSession.delete(member);
		this.memberRack.delete(member);
	}

	shutdown(): void {
		for (const rack of this.racks.values()) rack.shutdown();
		this.racks.clear();
		this.memberRack.clear();
		this.memberSession.clear();
	}
}
