import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { randomBytes } from "node:crypto";
import { stewardPaths, sessionFile, reportFile, notesFile, assertSafeName, type StewardPaths } from "./paths.js";
import { loadConfig } from "./config.js";
import {
	ensureDirs,
	loadTeam,
	saveTeam,
	hireMembers,
	fireMembers,
	assertCodename,
	readBoard,
	writeBoard,
} from "./team.js";
import { RackPool } from "./host.js";
import { StatusTracker } from "./status.js";
import { requestHireApproval, type ApprovalRecord } from "./hire.js";
import type { Member, Role, StewardConfig, Team, MemberStatus } from "./types.js";

/** 一次 hire 请求里的一个人。 */
export interface HireInput {
	name: string;
	codename?: string;
	role?: Role;
	department?: string;
}

export interface TalkResult {
	taskId: string;
	target: string;
	/** needReply=false 时这里为空，结果稍后以 `[reply from …]` 的形式回到 boss。 */
	reply: string;
	reportPath: string;
}

export interface StewardRuntimeOptions {
	cwd: string;
	/** 审批对话框；返回 undefined 表示超时或没有 UI。 */
	confirm: (title: string, message: string, timeoutMs: number) => Promise<boolean | undefined>;
	/** 把一条消息塞回前台会话（boss 收到 worker 的回复）。 */
	deliverToBoss: (text: string) => void;
	/** 状态或团队发生变化时的钩子，用于刷面板。 */
	onChange?: () => void;
	/** 卡死告警。 */
	onStuck?: (status: MemberStatus) => void;
}

/**
 * steward 的运行时：把配置、花名册、rack 池、状态跟踪串起来。
 *
 * 这里不碰任何 UI，UI 通过回调注入，方便单独测试。
 */
export class StewardRuntime {
	readonly paths: StewardPaths;
	readonly config: StewardConfig;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	team: Team;
	/** 最近一次审批记录，面板和日志用。 */
	lastApproval: ApprovalRecord | undefined;
	private pending = new Map<string, { target: string; text: string }>();
	/** 每成员一条串行队列：busy 的 session 不能并发 prompt。 */
	private queues = new Map<string, Promise<void>>();

	constructor(private readonly options: StewardRuntimeOptions) {
		this.paths = stewardPaths(options.cwd);
		this.config = loadConfig(this.paths);
		ensureDirs(this.paths);
		this.team = loadTeam(this.paths);
		this.pool = new RackPool({ cwd: options.cwd, rackSize: this.config.rackSize, sessionsDir: this.paths.sessions });
		this.tracker = new StatusTracker(
			this.paths,
			this.config,
			() => this.options.onChange?.(),
			(status) => this.options.onStuck?.(status),
		);
	}

	/** 启动：给已有成员绑 session 文件、恢复状态、开始双时钟。 */
	start(): void {
		for (const member of Object.values(this.team.members)) {
			this.pool.bindSession(member.name, member.sessionFile);
		}
		this.tracker.hydrate();
		this.tracker.start();
		this.pool.onMemberEvent((member, event) => {
			this.tracker.observe(member, event);
			this.tracker.markAlive(member);
		});
		// rack 崩了：先报死，再把没跑完的活重派（重派会唤醒已重拉的进程）。
		this.pool.onRackCrash((members, reason) => this.handleRackCrash(members, reason));
		// 成员被重拉回来：dead → idle，面板上看得到「先死再活」。
		this.pool.onMemberRecovered((member) => {
			this.tracker.markAlive(member);
			this.options.onChange?.();
		});
	}

	stop(): void {
		this.tracker.stop();
		this.pool.shutdown();
	}

	/** 重新读花名册（面板刷新前调用，文件可能被 boss 或人手改过）。 */
	reload(): Team {
		this.team = loadTeam(this.paths);
		return this.team;
	}

	private save(): void {
		saveTeam(this.paths, this.team);
	}

	members(): string[] {
		return Object.keys(this.team.members);
	}

	/** 是否有成员正在干活（面板据此决定 esc 能不能退出）。 */
	busy(): boolean {
		return this.tracker.all().some((status) => status.state === "running" || status.state === "waiting");
	}

	/**
	 * 批量雇佣。整批过一次审批（阈值按批次总量算），任何一条不合法就整批不动。
	 */
	async hire(inputs: HireInput[]): Promise<{ ok: boolean; message: string; members: Member[] }> {
		this.reload();
		if (inputs.length === 0) return { ok: false, message: "hire 需要至少一个人", members: [] };

		// 先做本地校验（名字/代号/重名），再问审批——不该为一个注定失败的批次弹框。
		const seen = new Set<string>();
		const pending: Array<{ name: string; codename?: string; role: Role; department: string }> = [];
		for (const input of inputs) {
			const name = assertSafeName(input.name, "member name");
			if (this.team.members[name]) return { ok: false, message: `member "${name}" already exists`, members: [] };
			if (seen.has(name)) return { ok: false, message: `duplicate name in batch: ${name}`, members: [] };
			seen.add(name);
			try {
				assertCodename(input.codename, name);
			} catch (error) {
				return { ok: false, message: (error as Error).message, members: [] };
			}
			pending.push({ ...input, name, role: input.role ?? "worker", department: input.department ?? "general" });
		}

		const { verdict, record } = await requestHireApproval(
			this.team,
			this.config,
			pending.map((p) => ({ name: p.name, codename: p.codename })),
			this.options.confirm,
		);
		this.lastApproval = record;
		if (!verdict.allowed) {
			return { ok: false, message: `hire refused: ${verdict.reason}`, members: [] };
		}

		let hired: Member[];
		try {
			hired = hireMembers(this.team, this.paths, pending);
		} catch (error) {
			return { ok: false, message: (error as Error).message, members: [] };
		}
		this.save();
		for (const member of hired) {
			this.pool.bindSession(member.name, member.sessionFile);
			this.tracker.markAlive(member.name);
		}
		this.options.onChange?.();

		const note = record.outcome === "approved" ? " (approved)" : "";
		const who = hired.map((m) => `${m.codename}(${m.name})`).join("、");
		return {
			ok: true,
			message: `hired ${hired.length}: ${who} → ${pending[0]?.department ?? "general"} (${record.outcome}${note})`,
			members: hired,
		};
	}

	/** 批量解雇：进程侧先 abort，再整批从花名册删除，session 文件保留。 */
	async fire(names: string[]): Promise<{ ok: boolean; message: string }> {
		this.reload();
		if (names.length === 0) return { ok: false, message: "fire 需要至少一个名字" };
		for (const name of names) {
			assertSafeName(name, "member name");
			if (!this.team.members[name]) return { ok: false, message: `unknown member: ${name}`, };
		}
		for (const name of names) await this.pool.abort(name).catch(() => {});
		const fired = fireMembers(this.team, this.paths, names);
		this.save();
		for (const member of fired) {
			this.pool.forget(member.name);
			this.tracker.drop(member.name);
		}
		this.options.onChange?.();
		return { ok: true, message: `fired ${fired.map((m) => `${m.codename}(${m.name})`).join("、")}` };
	}

	/**
	 * 派活 / 传话。
	 *
	 * `needReply=false`：后台跑，立刻返回，完成后仍会写报告并通知 boss。
	 * `needReply=true`：同样不阻塞调用方；回复稍后以 `[reply from <name>]` 用户消息回到 boss。
	 */
	async talk(target: string, text: string, needReply = false): Promise<TalkResult> {
		this.reload();
		assertSafeName(target, "member name");
		if (!this.team.members[target]) {
			const known = this.members().join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}

		const taskId = makeTaskId();
		const reportPath = reportFile(this.paths, taskId);
		this.pending.set(taskId, { target, text });
		this.tracker.begin(target, taskId);
		this.options.onChange?.();

		// 不 await：调用方（boss）不该被一次派活卡住。
		// 同一个人身上已有的活会串行排队（busy 的 session 不能并发 prompt），
		// 所以 boss 连派两条也不会撞 "Agent is already processing"。
		void this.runTask(taskId, target, text, reportPath);

		return {
			taskId,
			target,
			reply: "",
			reportPath,
		};
	}

	/**
	 * rack 崩溃后的收尾：把该进程里的成员标成 dead。
	 *
	 * 未完成的活不用在这里重派——崩溃会让在途的 prompt 立刻失败，
	 * runTask 的 catch 分支本来就是「标 dead + 自动重拉重试同一 taskId」，
	 * 两边都做会跑两遍。
	 */
	private handleRackCrash(members: string[], reason: string): void {
		for (const member of members) {
			if (!this.team.members[member]) continue;
			// 受影响成员（进程里已经开过会话的那批）先标 dead，等重放 spawn 成功后恢复 idle。
			this.tracker.markDead(member, reason);
		}
		this.options.onChange?.();
	}

	private async runTask(taskId: string, target: string, text: string, reportPath: string): Promise<void> {
		await this.enqueue(target, async () => this.executeTask(taskId, target, text, reportPath));
	}

	/** 同一成员的任务串行执行；前一条没跑完时后一条等它。 */
	private async enqueue(member: string, job: () => Promise<void>): Promise<void> {
		const previous = this.queues.get(member) ?? Promise.resolve();
		const next = previous.then(job, job);
		// 队列本身不该让异常冒出来（job 内部已经兜住），这里只保序。
		this.queues.set(
			member,
			next.then(
				() => undefined,
				() => undefined,
			),
		);
		await next;
	}

	private async executeTask(taskId: string, target: string, text: string, reportPath: string): Promise<void> {
		const startedAt = Date.now();
		let reply = "";
		let error: string | undefined;
		// 把共享黑板拼在派活文本前面：boss 写目标/约束/进度，成员只读。
		// 黑板空的时候不拼，避免每份 prompt 都背一顶空标题。
		const prompt = withBoard(readBoard(this.paths), text);
		try {
			reply = await this.pool.prompt(target, prompt);
		} catch (cause) {
			error = (cause as Error).message;
			// 先让面板看到 dead（进程可能刚被杀），重试会自动重拉并接回 session。
			this.tracker.markDead(target, error);
			try {
				reply = await this.pool.prompt(target, prompt);
				error = undefined;
			} catch (retry) {
				error = (retry as Error).message;
			}
		}

		this.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
		if (error) this.tracker.markDead(target, error);
		this.pending.delete(taskId);

		const body = renderReport({
			taskId,
			member: target,
			task: text,
			reply,
			error,
			startedAt,
			finishedAt: Date.now(),
			sessionFile: this.pool.sessionOf(target) ?? sessionFile(this.paths, target),
		});
		mkdirSync(this.paths.reports, { recursive: true });
		writeFileSync(reportPath, body, "utf8");
		this.options.onChange?.();

		const summary = error ? `[task ${taskId} failed] ${error}` : reply.trim();
		this.options.deliverToBoss(`[reply from ${target}] (task ${taskId}, report ${basename(reportPath)})\n${summary}`);
	}

	/** 成员交接笔记（boss 写）。 */
	writeNotes(name: string, content: string): string {
		assertSafeName(name, "member name");
		const path = notesFile(this.paths, name);
		mkdirSync(this.paths.notes, { recursive: true });
		writeFileSync(path, content, "utf8");
		return path;
	}

	readNotes(name: string): string | undefined {
		const path = notesFile(this.paths, name);
		return existsSync(path) ? readFileSync(path, "utf8") : undefined;
	}

	/** 读共享黑板（全队可见）。 */
	readBoard(): string {
		return readBoard(this.paths);
	}

	/** 写共享黑板：目标 / 约束 / 进度，成员下次派活就会看到。 */
	writeBoard(content: string): string {
		const path = writeBoard(this.paths, content);
		this.options.onChange?.();
		return path;
	}

	/** 面板数据：一行一个成员。 */
	lines(): Array<{ name: string; role: string; department: string; state: string; currentTool?: string; lastText?: string }> {
		this.reload();
		return Object.values(this.team.members).map((member) => {
			const status = this.tracker.get(member.name);
			return {
				name: member.name,
				role: member.role,
				department: member.department,
				state: status?.state ?? "idle",
				...(status?.currentTool ? { currentTool: status.currentTool } : {}),
				...(status?.lastText ? { lastText: status.lastText.split("\n").pop() } : {}),
			};
		});
	}
}

function makeTaskId(): string {
	const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
	return `t-${stamp}-${randomBytes(2).toString("hex")}`;
}

/**
 * 把共享黑板拼到任务前面。
 *
 * 黑板是**全队可见**的一段文字，不是聊天记录：每次派活现读现拼，所以 boss 改完
 * 立刻就对下一个开工的人生效；不用等成员重启会话。
 */
export function withBoard(board: string, task: string): string {
	const trimmed = board.trim();
	if (!trimmed) return task;
	return `<steward-board>\n${trimmed}\n</steward-board>\n\n${task}`;
}

function renderReport(input: {
	taskId: string;
	member: string;
	task: string;
	reply: string;
	error?: string;
	startedAt: number;
	finishedAt: number;
	sessionFile: string;
}): string {
	const seconds = ((input.finishedAt - input.startedAt) / 1000).toFixed(1);
	return [
		`# ${input.taskId}`,
		"",
		`- member: ${input.member}`,
		`- started: ${new Date(input.startedAt).toISOString()}`,
		`- finished: ${new Date(input.finishedAt).toISOString()} (${seconds}s)`,
		`- session: ${input.sessionFile}`,
		`- status: ${input.error ? "FAILED" : "done"}`,
		"",
		"## Task",
		"",
		input.task,
		"",
		"## Result",
		"",
		input.error ? `error: ${input.error}` : input.reply.trim() || "(no text returned)",
		"",
	].join("\n");
}
