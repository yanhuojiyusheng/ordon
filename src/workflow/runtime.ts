import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { randomBytes } from "node:crypto";
import { stewardPaths, sessionFile, reportFile, notesFile, assertSafeName, type StewardPaths } from "../project/paths.js";
import { loadConfig } from "../project/config.js";
import {
	ensureDirs,
	loadTeam,
	saveTeam,
	hireMembers,
	fireMembers,
	assertCodename,
	readBoard,
	writeBoard,
} from "../team/team.js";
import { RackPool, type TaskOutcome } from "../rack/host.js";
import { applyHire, authorize, hireDepartment, locate } from "../team/authz.js";
import { rolePrompt, upOf, writeMemberPersona } from "../prompts/roles.js";
import { type StewardState, buildStewardState } from "./inject.js";
import { checkDraft, planContext, stashDraftMarkdown } from "./plan.js";
import {
	type DraftPhase,
	type PlanDraft,
	renderPlanMarkdown,
	validateDraft,
} from "./plan.js";
import { StatusTracker } from "./status.js";
import { READ_ONLY_HINT, isReadOnlyCommand, sandboxAvailable, sandboxCommand } from "./readonly.js";
import {
	createWorktree,
	mergeStat,
	mergeWorktree,
	needsIsolation,
	removeWorktree,
	shouldIsolateTask,
	type WorktreeRecord,
} from "./worktree.js";
import { evaluateHire, requestHireApproval, type ApprovalRecord } from "../team/hire.js";
import {
	ZERO_COST,
	ZERO_USAGE,
	type BossDelivery,
	type Member,
	type MemberCost,
	type MemberStatus,
	type MemberUsage,
	type Role,
	type StewardConfig,
	type Team,
} from "../team/types.js";
import type { RackEvent } from "../rack/rack-protocol.js";

type ReportEvent = Extract<RackEvent, { kind: "report" }>;
type UsageEvent = Extract<RackEvent, { kind: "usage" }>;
type DelegateEvent = Extract<RackEvent, { kind: "delegate" }>;
type TakeEvent = Extract<RackEvent, { kind: "take" }>;
type NoteEvent = Extract<RackEvent, { kind: "note" }>;

/** 一次 hire 请求里的一个人。 */
export interface HireInput {
	name: string;
	codename?: string;
	role?: Role;
	department?: string;
	persona?: string;
}

export interface TalkResult {
	taskId: string;
	target: string;
	/** needReply=false 时这里为空，结果稍后以 `[reply from …]` 的形式回到 boss。 */
	reply: string;
	reportPath: string;
}

/** 一条在途的活：谁交给谁、正文是什么。 */
export interface PendingTask {
	target: string;
	text: string;
	/**
	 * 这条活是谁派的（成员 name；缺省 = boss 在前台派的）。
	 *
	 * 逐级回执的依据：谁派的活，回执先回给谁。
	 */
	assigner?: string;
}

/**
 * 这条活的回执该给谁（逐级权责的第一步）。
 *
 * - boss 派的（或没记派活人）→ `"boss"`：以 `[reply from X]` 回到老板对话；
 * - manager 派的 → 该 manager 的 name：回执回到主管会话，由它汇总后再上报。
 * - 派活人已经不在花名册里（被开除）→ 退回 boss：不留无处可去的回执。
 */
export function replyRoute(pending: PendingTask | undefined, team: Team): "boss" | string {
	const assigner = pending?.assigner;
	if (!assigner || assigner === "boss") return "boss";
	const member = team.members[assigner];
	if (!member || member.role === "boss") return "boss";
	return assigner;
}

export interface StewardRuntimeOptions {
	cwd: string;
	/** 审批对话框；返回 undefined 表示超时或没有 UI。 */
	confirm: (title: string, message: string, timeoutMs: number) => Promise<boolean | undefined>;
	/** 把一条消息塞回前台会话（boss 收到 worker 的回复）；第二参是投递方式。 */
	deliverToBoss: (text: string, delivery?: BossDelivery) => void;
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
	/** 这个运行时绑定的项目根：换目录要重建，否则会写进上一个项目的团队。 */
	readonly cwd: string;
	readonly config: StewardConfig;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	team: Team;
	/** 最近一次审批记录，面板和日志用。 */
	lastApproval: ApprovalRecord | undefined;
	private pending = new Map<string, PendingTask>();
	/** 写任务 → 它的隔离 checkout（并行写才建；用完在验收时删）。 */
	private worktrees = new Map<string, WorktreeRecord>();
	/** 在途的写任务（并行写判定用：已有写任务在跑 → 再来的写任务要隔离）。
	 *
	 * 特意不是 private：单测要能真的造出「两个写任务在途」的局面，
	 * 而不是在测试里再实现一遍判定（报告 H3 的教训：自证自话的断言删掉生产代码也不红）。
	 */
	readonly writers = new Map<string, string>();
	/** 成员 cwd 已经指到某任务的隔离目录（成员在跑隔离时就不要再抢主目录）。 */
	private isolatedWriters = new Map<string, string>();
	/** 在途任务的 promise（报告 M2：停机屏障要等它们收尾）。 */
	private draining = new Set<Promise<void>>();
	/** 已关闸：clear 点了确认之后不再接新派活（M2）。 */
	private closing = false;
	/** 每成员一条串行队列：busy 的 session 不能并发 prompt。 */
	/** 当前任务、是否已出编制计划、boss 亲自动手的计数。 */
	private task: string | undefined;
	private planned = false;
	private selfEdit: { tool: string; path?: string; at: number } | undefined;
	private selfEditCount = 0;
	/**
	 * 当前对话对象：undefined = boss（默认），成员 name = 直接跟这个人说。
	 *
	 * `/steward switch <name>` 只换「输入给谁」，不改团队与任务；boss 仍然在后台
	 * 收报告。这样用户可以跳过 boss 直接指挥某个人（调试、追问细节）。
	 */
	private target: string | undefined;
	/** 草案阶段：idle（还没接活）/ drafting（等用户确认）/ confirmed。 */
	private phase: DraftPhase = "idle";
	/** 当前草案（drafting 与 confirmed 期间都在）。 */
	private draft: PlanDraft | undefined;
	/** 取消时间（cancelled 终态的标记，报告 M4）。 */
	private cancelledAt: string | undefined;
	/** 确认时间（plan.md 头用）。 */
	private confirmedAt: string | undefined;
	/** 卡死告警缓冲：注入块消费一次就清空，不重复念叨。 */
	private stallNotes: string[] = [];
	/** 收尾标记：调过 finish 后块只留「已收尾」。 */
	private finished = false;
	/** 上次被注入块消费时的任务状态版本号，用于判断「状态真变了」。 */
	private consumedRevision = -1;

	constructor(private readonly options: StewardRuntimeOptions) {
		this.cwd = options.cwd;
		this.paths = stewardPaths(options.cwd);
		this.config = loadConfig(this.paths);
		ensureDirs(this.paths);
		this.team = loadTeam(this.paths);
		this.pool = new RackPool({ cwd: options.cwd, rackSize: this.config.rackSize, sessionsDir: this.paths.sessions });
		this.tracker = new StatusTracker(
			this.paths,
			this.config,
			() => this.options.onChange?.(),
			(status) => {
				this.stallNotes.push(`${status.name} 已经 ${status.note ?? "好久"}没动静了：问一下或者换人。`);
				this.options.onStuck?.(status);
			},
		);
	}

	/** 启动：给已有成员绑 session 文件、恢复状态、开始双时钟。 */
	start(): void {
		for (const member of Object.values(this.team.members)) this.wire(member);
		this.tracker.hydrate();
		this.tracker.start();
		this.pool.onMemberEvent((member, event) => {
			// 代次过滤（报告 H3）：成员被解雇后同名重招，旧会话尾部的流式事件还会到，
			// 不挡的话新人面板上会冒出旧人的话。事件带 generation，对不上就丢。
			const generation = (event as { generation?: unknown }).generation;
			if (typeof generation === "number" && generation !== this.team.members[member]?.generation) return;
			if (event.kind === "report") {
				// report 是成员与上级之间的一条消息，不改变运行状态，只决定投递给谁。
				this.deliverReport(event as unknown as ReportEvent);
				return;
			}
			if (event.kind === "take") {
				const ask = event as unknown as TakeEvent;
				const text = this.requestResults.get(ask.requestId);
				void this.replyToManager(ask.from, text ?? `${ask.requestId} 还没有结论（或者已经过期）。`).catch(() => {});
				return;
			}
			if (event.kind === "delegate") {
				// manager 派活：前台执行，出队、串行、落报告都复用 boss 那条路。
				void this.handleDelegate(event as unknown as DelegateEvent);
				return;
			}
			if (event.kind === "note") {
				const note = event as unknown as NoteEvent;
				// 写笔记会进对方的上下文，所以同样要过授权（H2：以前只检查目标存在与否）。
				const verdict = authorize(this.team, { from: note.from, action: "note", target: note.target });
				if (!verdict.ok) {
					void this.replyToManager(note.from, verdict.reason ?? "note refused").catch(() => {});
					return;
				}
				if (!this.team.members[note.target]) {
					void this.replyToManager(note.from, `没有成员 "${note.target}"，笔记没记下`).catch(() => {});
					return;
				}
				// 笔记落盘后会随下一次给这个成员的活一起带上（见 executeTaskBody 的 withNotes）。
				this.writeNotes(note.target, `${note.text}\n\n—— ${note.from}\n`);
				void this.replyToManager(note.from, `笔记已记下，会随下一次给 ${note.target} 的活带过去。`).catch(() => {});
				return;
			}
			this.tracker.observe(member, event);
			this.tracker.markAlive(member);
			if (event.kind === "usage") this.absorbUsage(member, event as unknown as UsageEvent);
			this.options.onChange?.();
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

	/**
	 * 停机屏障（报告 M2）：`/steward clear` 之前必须先关闸、等在途任务收尾。
	 *
	 * 以前 clear 直接 `resetAll()`（停 pool + 删目录），而在途任务还在跑：
	 * 它收尾时会 `writeFileSync(reportPath, …)`，于是刚删掉的目录又被写回来，
	 * 留下一份「孤儿报告」和一条指向不存在团队的 pending。
	 *
	 * 顺序：① 关闸（新派活直接拒绝）② 等在途的都落地 ③ 再交给调用方删目录。
	 * 超时也放行，但把等不到的任务标出来 —— 删目录之后它们是 fail-fast 的，不会再写盘。
	 */
	async drain(timeoutMs = 30_000): Promise<{ drained: number; abandoned: string[] }> {
		this.closing = true;
		const inFlight = this.pending.size;
		const ended = await this.settlePending(timeoutMs);
		// 等不到的也要清理：它们收尾时看见 closing 就不写盘了（见 executeTask）。
		for (const taskId of ended.abandoned) this.pending.delete(taskId);
		return { drained: inFlight - ended.abandoned.length, abandoned: ended.abandoned };
	}

	/** 是否已经进入停机流程（clear 已经点了确认）。 */
	get isClosing(): boolean {
		return this.closing;
	}

	/**
	 * 等当前所有在途任务收尾（不含「关闸」语义，`drain()` 才关闸）。
	 *
	 * 抽出来是为了可测：`/steward clear` 的门槛是「在途任务不会在删目录之后
	 * 又把报告写回来」（报告 M2），这是可以单测证明的。
	 */
	async settlePending(timeoutMs = 30_000): Promise<{ settled: number; abandoned: string[] }> {
		const total = this.pending.size;
		if (this.draining.size > 0) {
			const timer = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
			await Promise.race([Promise.allSettled([...this.draining]), timer]);
		}
		return { settled: total - this.pending.size, abandoned: [...this.pending.keys()] };
	}

	/**
	 * 把花名册里的一条成员接到 pool 上：会话文件 + 角色 + 专属 prompt。
	 *
	 * 角色决定工具集（SDK 层 allowlist），直属上级决定 report 默认投给谁；
	 * 两者都随会话记住，进程被重拉后照原样重建。
	 */
	private wire(member: Member): void {
		this.pool.bindSession(member.name, member.sessionFile);
		// 代次在 session 之前绑定：换了代次要先让 rack 丢掉旧会话（H3）。
		this.pool.bindGeneration(member.name, member.generation);
		this.pool.bindRole(member.name, member.role, rolePrompt(this.team, member, this.paths), {
			codename: member.codename,
			up: upOf(this.team, member),
		});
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
		// 两批并发时，以前两批都拿着同一份旧队算阈值、都以为自己没超，然后一起写盘。
		// 修法是「提交前按磁盘重算」（见下面 recheck）+ saveTeam 的合并写（M6），
		// 而不是串行化调用方：实测串行化对最终结果没有可观察差异（有 recheck 就够），
		// 所以不留一个测不出来的机制。
		this.reload();
		if (inputs.length === 0) return { ok: false, message: "hire 需要至少一个人", members: [] };

		// 先做本地校验（名字/代号/重名），再问审批——不该为一个注定失败的批次弹框。
		const seen = new Set<string>();
		const pending: Array<{ name: string; codename?: string; role: Role; department: string; persona?: string }> = [];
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

		// 报告 M1：审批（可能让人等了几十秒）之后、真正落盘之前，再看一眼花名册。
		// 这中间别人可能已经招了人：阈值/容量/重名都得按**现在**的队重新算。
		this.reload();
		const recheck = evaluateHire(this.team, this.config, pending.length);
		if (!recheck.allowed) {
			return { ok: false, message: `hire refused on recheck: ${recheck.reason}`, members: [] };
		}
		const clashes = pending.filter((p) => this.team.members[p.name]);
		if (clashes.length > 0) {
			return { ok: false, message: `hire refused on recheck: 名字已被占用 ${clashes.map((c) => c.name).join("、")}`, members: [] };
		}
		if (recheck.needsApproval && !verdict.needsApproval) {
			// 决策时不需要审批，现在需要了（队被缩小/别人招走了额度）：按新账再问一次。
			const again = await requestHireApproval(
				this.team,
				this.config,
				pending.map((p) => ({ name: p.name, codename: p.codename })),
				this.options.confirm,
			);
			this.lastApproval = again.record;
			if (!again.verdict.allowed) {
				return { ok: false, message: `hire refused on recheck: ${again.verdict.reason}`, members: [] };
			}
		}

		let hired: Member[];
		try {
			// applyHire = hireMembers + 部门主管重算（M8），单测调同一个函数。
			hired = applyHire(this.team, this.paths, pending, hireMembers);
		} catch (error) {
			return { ok: false, message: (error as Error).message, members: [] };
		}
		this.save();
		const personas = new Map(pending.map((p) => [p.name, p.persona?.trim()]));
		for (const member of hired) {
			const persona = personas.get(member.name);
			if (persona) writeMemberPersona(this.paths, member.name, persona);
			this.wire(member);
			this.tracker.markAlive(member.name);
		}
		this.options.onChange?.();

		const who = hired.map((m) => `${m.codename}(${m.name})`).join("、");
		return {
			ok: true,
			message: `hired ${hired.length}: ${who} → ${pending[0]?.department ?? "general"} (${record.outcome})`,
			members: hired,
		};
	}

	/** 批量解雇：进程侧先 abort，再整批从花名册删除，session 文件保留。 */
	async fire(names: string[]): Promise<{ ok: boolean; message: string }> {
		this.reload();
		if (names.length === 0) return { ok: false, message: "fire 需要至少一个名字" };
		// 报告 M7：先统一去重再整体预检。以前重复目标（fire([a, a])）会：
		// 预检两次都过 → abort 两次 → 第二次 fireMember 抛「unknown member: a」
		// → 结果第一个人被删了、队列也被 abort 了，调用方却收到「失败」。
		const unique = [...new Set(names)];
		for (const name of unique) {
			assertSafeName(name, "member name");
			if (!this.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
		}
		// 预检全过才动进程：任何一个名字不合法时，连 abort 都不该发生（零副作用）。
		for (const name of unique) await this.pool.abort(name).catch(() => {});
		const fired = fireMembers(this.team, this.paths, unique);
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
	 * `needReply=true`：同样不阻塞调用方；回复稍后以 `[reply from <codename>]` 用户消息回到 boss。
	 */
	/**
	 * 现在还能不能把「用户这句话」派给聚焦成员（报告 M11 的延伸）。
	 *
	 * 收尾中、或者聚焦的那个成员已经不是可派活的对象时返回 false：
	 * 让调用方退回 boss，而不是把任务扔进一个没人收的口袋。
	 */
	canTakeUserInput(): boolean {
		if (this.closing) return false;
		const target = this.target;
		if (!target) return false;
		const member = this.team.members[target];
		if (!member) return false;
		return this.tracker.get(target)?.state !== "dead";
	}

	/** 用户的话退回到 boss（聚焦对象没了的时候）。 */
	async forwardToBoss(text: string): Promise<void> {
		this.focusOn(undefined);
		this.options.deliverToBoss(text, this.config.bossDelivery);
	}

	async talk(target: string, text: string, needReply = false, assigner?: string): Promise<TalkResult> {
		this.reload();
		assertSafeName(target, "member name");
		if (!this.team.members[target]) {
			const known = this.members().join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}

		this.assertOpen();
		const taskId = makeTaskId();
		const reportPath = reportFile(this.paths, taskId);
		// 派过活就算计划落地了：注入块不再催「先出编制计划」。
		this.planned = true;
		this.pending.set(taskId, { target, text, ...(assigner ? { assigner } : {}) });
		this.tracker.begin(target, taskId);
		this.options.onChange?.();

		// 不 await：调用方（boss）不该被一次派活卡住。
		// 走的是「插入」而不是「排队等」：成员正在跑上一轮时，这条插进它当前回合的
		// followUp 队列，而不是干等到前一条任务整个跑完。
		void this.executeTask(taskId, target, text, reportPath, assigner).catch(() => {});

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

	/**
	 * 插入一条消息（不是排队等上一轮跑完）。
	 *
	 * 区别就是「等」vs「插」：
	 * - `say()` → 只写进会话，不触发新一轮：成员完全空闲时它会**永远不醒**，
	 *   所以只能用于「等人下次醒来再看」的旁注。
	 * - 这里用 `prompt(..., {streamingBehavior:"followUp"})`：空闲时立刻开跑；
	 *   正在跑时插进当前回合的队列，当前回合一结束就接着处理，不再排在
	 *   `queues` 里等前一条任务整个跑完。
	 *   （`"steer"` 会在**当前**回合中途插话，适合「改方向」，不适合「再加一件活」。）
	 */
	async insert(target: string, text: string, opts: { taskId?: string; assigner?: string } = {}): Promise<TalkResult> {
		this.reload();
		assertSafeName(target, "member name");
		if (!this.team.members[target]) {
			const known = this.members().join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}
		this.assertOpen();
		const taskId = opts.taskId ?? makeTaskId();
		const reportPath = reportFile(this.paths, taskId);
		this.planned = true;
		this.pending.set(taskId, { target, text, ...(opts.assigner ? { assigner: opts.assigner } : {}) });
		this.tracker.begin(target, taskId);
		this.options.onChange?.();
		// 与 talk() 是同一套投递路径；保留这个入口是为了让调用方明确表达「插入」语义。
		void this.executeTask(taskId, target, text, reportPath, opts.assigner).catch(() => {});
		return { taskId, target, reply: "", reportPath };
	}

	/**
	 * 一条活的完整生命周期：插入 → 等 settled → 读答复 → 写报告 → 回执。
	 *
	 * 公开出来的唯一原因是可测：`talk()` 是 fire-and-forget，单测没法等它。
	 */
	async executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string): Promise<void> {
		// 写任务登记（并行写判定的依据）：必须在第一个 await 之前完成，
		// 否则两条同时派出的写任务会互相看不见对方，都不开隔离。
		if (this.isWriteTask(target)) this.writers.set(taskId, target);
		// 直接调用（单测、探针）也要能被 drain() 看见，否则 clear 会与它并发。
		// 在途登记要在第一个 await 之前完成：否则 drain() 有可能抢在它之前跑，
		// 看到「没有在途任务」就把目录删了（报告 M2 的竞态）。
		const tracked = this.executeTaskBody(taskId, target, text, reportPath, assigner).finally(() => this.draining.delete(tracked));
		this.draining.add(tracked);
		// 已经登记过的（talk/insert 先写了一份带 assigner 的）别被这份覆盖掉：
		// 派活人来路是回执路由的唯一依据，丢了它就只能退化成直报 boss。
		const known = this.pending.get(taskId);
		this.pending.set(taskId, known ?? { target, text, ...(assigner ? { assigner } : {}) });
		await tracked;
	}

	/**
	 * 这条活要不要在自己的临时 checkout 里跑。
	 *
	 * 为什么不是「写任务就隔离」：隔离有代价（多一份 checkout、成员看不到主目录的新提交）。
	 * 只有**并行**写才有踩踏风险，所以：非 git 仓库 / detached HEAD / 当前只这一个写任务
	 * 都不开 —— 单人/自干一律回退主目录。
	 */
	private isolateFor(taskId: string, target: string): { isolation: boolean; record?: WorktreeRecord; reason: string } {
		const verdict = needsIsolation({ root: this.cwd, hasWriter: this.writers.size > 0 });
		const isolate = verdict.isolation && shouldIsolateTask({
			role: this.team.members[target]?.role,
			// 只有 worker 手里的写任务才开：reviewer 只读、manager 没有 write/edit。
			onlyWriteTask: true,
			hasWriter: this.writers.size > 0,
		});
		if (!isolate) return { isolation: false, reason: verdict.reason };
		try {
			// `allowDirty`：并行派的第二个写者开始时，第一个写者可能已经把主目录改脏了。
			// 拒绝建 checkout 等于把它也塞回主目录抢同一批文件——恰恰是隔离要避免的事
			// （审计指出）。worktree 从 HEAD 切出，主目录里未提交的改动仍在主目录，
			// 不会被碰、也不会被带上；合并时由 git 自己判冲突并留现场。
			const record = createWorktree({ root: this.cwd, taskId, allowDirty: true });
			this.worktrees.set(taskId, record);
			return { isolation: true, record, reason: `已在临时 worktree 里隔离：${record.path}（分支 ${record.branch}）` };
		} catch (error) {
			// 建不出来（detached HEAD、worktree 被占）就不隔离开跑：宁可同目录，也不要静默失败。
			return { isolation: false, reason: `隔离没建成，回退主目录：${(error as Error).message}` };
		}
	}

	/** 这条活是不是写任务（按角色判：只有 worker 的活会改文件）。 */
	private isWriteTask(target: string): boolean {
		return this.team.members[target]?.role === "worker";
	}

	/** 当前还活着的隔离 checkout（验收、`/steward worktrees` 用）。 */
	worktreeList(): WorktreeRecord[] {
		return [...this.worktrees.values()];
	}

	/** 某个任务的隔离 checkout（没有则 undefined）。 */
	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return this.worktrees.get(taskId);
	}

	/**
	 * boss 验收一条隔离任务：先看它到底改了什么，再由 boss 决定合不合。
	 *
	 * 返回的 `diff` 是「相对基线分支」的缩略文本，进回执给 boss 看；
	 * 不自动合并——合并是 `mergeWorktree()` 的事，得有人（boss）明确要求。
	 */
	inspectWorktree(taskId: string): { ok: boolean; message: string; diff?: string } {
		const record = this.worktrees.get(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout（它可能就在主目录跑的）` };
		const stat = mergeStat(record.path, record.base);
		return { ok: true, message: `worktree: ${record.path}\n分支: ${record.branch}（基线 ${record.base}）\n${stat.summary}`, diff: stat.diff };
	}

	/**
	 * 合并一条隔离任务回基线分支，成功后清理现场。
	 *
	 * 失败（冲突）时**不删现场**：worktree 与分支都留着，`message` 里写明到哪里看。
	 */
	mergeWorktree(taskId: string): { ok: boolean; message: string } {
		const record = this.worktrees.get(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout（它可能就在主目录跑的）` };
		const merged = mergeWorktree(record);
		if (!merged.ok) {
			const conflicts = merged.conflicting?.length ? `\n冲突文件：\n${merged.conflicting.map((f) => `- ${f}`).join("\n")}` : "";
			return {
				ok: false,
				message: `合并失败，现场保留在 ${record.root}（分支 ${record.branch}，worktree ${record.path}）：\n${merged.reason ?? "未知原因"}${conflicts}`,
			};
		}
		const cleaned = removeWorktree(record);
		this.worktrees.delete(taskId);
		return {
			ok: true,
			message: cleaned.ok
				? `已合并回 ${record.base}（${merged.commit ?? "?"}），worktree 与分支已清理。`
				: `已合并回 ${record.base}（${merged.commit ?? "?"}），但清理没干净：${cleaned.reason ?? "未知"}`,
		};
	}

	/** 丢掉一条隔离任务（不合并）：成员跑完了但 boss 不要这份改动。 */
	discardWorktree(taskId: string): { ok: boolean; message: string } {
		const record = this.worktrees.get(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout` };
		const cleaned = removeWorktree(record);
		this.worktrees.delete(taskId);
		return cleaned.ok
			? { ok: true, message: `已丢弃 ${taskId} 的隔离 checkout（分支 ${record.branch}）` }
			: { ok: false, message: `清理失败（现场仍在 ${record.path}）：${cleaned.reason}` };
	}

	private async executeTaskBody(taskId: string, target: string, text: string, reportPath: string, assigner?: string): Promise<void> {
		const startedAt = Date.now();
		// 回执路由在开跑时就定下来（那时派活人一定还在）：跑完才查，会被中途解雇搅乱。
		// 逐级权责：manager 派的活回执先回 manager，boss 派的 / 派活人没了才回 boss。
		const route = replyRoute(this.pending.get(taskId) ?? { target, text, ...(assigner ? { assigner } : {}) }, this.team);
		let reply = "";
		let error: string | undefined;
		// 把共享黑板拼在派活文本前面：boss 写目标/约束/进度，成员只读。
		// 黑板空的时候不拼，避免每份 prompt 都背一顶空标题。
		// 报告 M11：交接笔记以前只落盘、从不进任务（工具说明写着「下次派活前它会看到」，
		// 实际只有黑板被拼进去）。现在笔记跟黑板一起带进这一轮的 prompt。
		const prompt = withBoard(readBoard(this.paths), withNotes(this.readNotes(target), text));
		// 并行写任务：先决定要不要隔离，再把这个成员指到临时 checkout。
		// 「并行」有三种情况，都得隔离：
		// 1. 另有写任务在途（别的任务，不管谁在跑）；
		// 2. 这个成员自己手上还有另一单在跑（同一人被派了两件；按人算，不然两条活会
		//    抢同一个 cwd → 后一条的 finally 会把前一条的目录清掉）；
		// 3. 另一个成员此刻正待在自己的 checkout 里（他在改，主目录不安全）。
		// 不看自己这一单（刚登记的那个），否则串行派活时会误判成并行。
		const othersWriting = [...this.writers.keys()].some((otherId) => otherId !== taskId);
		const sameMemberBusy = [...this.writers].some(([otherId, who]) => otherId !== taskId && who === target);
		const anotherIsolated = [...this.isolatedWriters.keys()].some((otherId) => otherId !== taskId);
		const parallelWrite =
			(othersWriting || sameMemberBusy || anotherIsolated) &&
			shouldIsolateTask({ role: this.team.members[target]?.role, onlyWriteTask: true, hasWriter: true });
		const isolation = parallelWrite ? this.isolateFor(taskId, target) : { isolation: false, reason: "" };
		const record = isolation.record;
		if (record) {
			this.isolatedWriters.set(taskId, target);
			// 必须等它真的换完目录再派活：会话的 cwd 在创建时就定死了，
			// 只改宿主侧的 Map 会让成员继续在主目录里写（隔离形同虚设）。
			await this.pool.setMemberDir(target, record.path);
		}
		// 结局三态（报告 H4）：超时 / rack 报错 / 没正文 都不能写成 done。
		let outcome: TaskOutcome = { status: "failed", text: "", error: "not started" };
		try {
			// 插入而不是「等它空下来」：成员正在跑上一轮时，这条会插进当前回合的
			// followUp 队列，而不是在这儿干等到整条队列清空。
			outcome = await this.pool.runTask(target, prompt);
		} catch (cause) {
			// 投递就抛，通常意味着 rack 刚死。这里是**真的**「人暂时不在了」：
			// 标死是如实反映，重试会自动重拉并接回 session（成功即 markAlive 回 idle）。
			const failure = (cause as Error).message;
			this.tracker.markDead(target, failure);
			try {
				outcome = await this.pool.runTask(target, prompt);
			} catch (retry) {
				outcome = { status: "failed", text: "", error: (retry as Error).message };
			}
		} finally {
			// 这条活跑完就把成员放回主目录（worktree 交给验收决定死活），
			// 否则下一条不相干的活会在一个可能已被删掉的目录里跑。
			this.isolatedWriters.delete(taskId);
			if (record && !this.isolatedWriters.has(taskId)) {
				// 同一人还有别的隔离活在跑时不要把 cwd 收回来：那条会自己收（它是最后一条）。
				const sameMemberBusy = [...this.isolatedWriters.values()].includes(target);
				// 复位要在删目录之前：worktree 一旦被移除，会话的 cwd 还指着它就会立刻写失败。
				if (!sameMemberBusy) await this.pool.setMemberDir(target, undefined);
			}
			this.writers.delete(taskId);
		}
		reply = outcome.text;
		error = outcome.status === "failed" ? (outcome.error ?? "failed") : undefined;

		// 失败只影响「这一轮」，不影响「这个人」：面板回 idle，失败原因写进 note。
		//
		// 以前这里在 finish() 之后又 markDead()：于是超时/报错的成员在面板上显示成
		// × （红色 error），看着像进程没了；而且 canTakeUserInput() 会因为 dead 拒绝
		// 把用户的话派给他，hydrate() 也不会把它改回来 —— 一个 × 会跨重启一直挂着。
		// 报告 H4 管的是**报告**的三态（failed 不能写成 done），不是把成员标死。
		this.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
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
			selfEdits: this.selfEditCount,
			outcome,
		});
		if (!this.closing) {
			mkdirSync(this.paths.reports, { recursive: true });
			writeFileSync(reportPath, body, "utf8");
		}
		this.options.onChange?.();

		const summary = error ? `[task ${taskId} failed] ${error}` : reply.trim();
		// 对话里一律用代号称呼人；name 是文件系统用的 id，不该露给用户看。
		const who = this.codenameOf(target);
		const header =
			route === "boss"
				? `[reply from ${who}] (task ${taskId}, report ${basename(reportPath)})`
				: `[reply from ${who}] (task ${taskId}, 回执给你 ${this.codenameOf(route)}：汇总后上报 boss)`;
		// 隔离的任务：告诉收件人改动在哪里、还等着验收（不自动合并 —— 合并是 boss 的决定）。
		const isolationNote = record
			? `\n\n[worktree] 改动在 ${record.path}（分支 ${record.branch}，基线 ${record.base}），等 boss 验收后合并：/steward worktree merge ${taskId}`
			: isolation.reason
				? `\n\n[worktree] ${isolation.reason}`
				: "";
		this.deliverReceipt(route, `${header}\n${summary}${isolationNote}`);
	}

	/**
	 * 回执的唯一出口（逐级路由）。
	 *
	 * - `boss`：走 `deliverToBoss`，照旧变成 boss 对话里的一条 `[reply from X]`；
	 * - 成员（派活的主管）：以 `pool.insert` 推进它的会话（followUp），空闲时会**立刻醒来**
	 *   把回执读进去、汇总后再 report 上来 —— 这就是「谁派的活回执先回给谁」。
	 *   用 `say` 只写不醒，空闲主管会一直不汇总，回执就掉在半路（审计指出）。
	 * - 收件人中途被开除：退回 boss，别让回执掉进空洞。
	 */
	deliverReceipt(route: "boss" | string, text: string): void {
		if (route === "boss" || !this.team.members[route]) {
			this.options.deliverToBoss(text, this.config.bossDelivery);
			return;
		}
		void this.pool.insert(route, text).catch(() => {});
	}

	/** 关闸后拒绝新派活（报告 M2）。 */
	private assertOpen(): void {
		if (this.closing) throw new Error("steward 正在清理（/steward clear 进行中），不再接新任务");
	}

	/** 成员的对外称呼：codename 优先，缺了才退回 name。 */
	codenameOf(name: string): string {
		const member = this.team.members[name];
		return member?.codename?.trim() || name;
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

	/**
	 * 投递一条 report。
	 *
	 * 投给 boss 时走 `deliverToBoss`（和任务报告同一条通道：以 `[reply from X]` 落进 boss 对话）；
	 * 投给 manager 时以 followUp 塞进主管会话并让它醒来汇总（`pool.insert`），不再只写不醒。
	 */
	private deliverReport(event: ReportEvent): void {
		const header = event.escalate
			? `[reply from ${event.from}] (越级上报）`
			: `[reply from ${event.from}] (上报给 ${this.codenameOf(event.to)}）`;
		if (event.to === "boss") {
			this.options.deliverToBoss(`${header}\n${event.text}`, this.config.bossDelivery);
			return;
		}
		// 收件人不在就算了：主管被开除后旧成员的报告无处可去。
		if (!this.team.members[event.to]) return;
		void this.pool.insert(event.to, `${header}\n${event.text}`).catch(() => {});
	}

	/**
	 * 处理 manager 的派活请求。
	 *
	 * 所有管理动作**先过 `authorize()`**（报告 H2：以前 hire/fire/note/talk 各写一套
	 * 校验，于是能给别的部门招人、能解雇别的部门的人）。授权在落盘与派活之前，
	 * 所以越权请求不产生任何副作用。
	 */
	private async handleDelegate(event: DelegateEvent): Promise<void> {
		const requestId = event.requestId ?? "(no-id)";
		try {
			await this.runDelegate(event);
		} finally {
			this.forgetRequest(requestId);
		}
	}

	/**
	 * 一次派活的结论：既投递给发起人，也按 requestId 记着。
	 *
	 * 报告 M11：结论要能按请求 id 取回来（rack 侧的 `take` 工具），
	 * 而不是让主管对着「已提交」自己猜结果。
	 */
	private async conclude(event: DelegateEvent, text: string): Promise<void> {
		const requestId = event.requestId;
		if (requestId) this.requestResults.set(requestId, text);
		await this.replyToManager(event.from, text);
	}

	/** 请求结论的缓存上限：防止长期运行把内存吃满。 */
	private requestResults = new Map<string, string>();
	private forgetRequest(requestId: string): void {
		if (this.requestResults.size <= 64) return;
		const oldest = this.requestResults.keys().next();
		if (!oldest.done) this.requestResults.delete(oldest.value);
	}

	private async runDelegate(event: DelegateEvent): Promise<void> {
		if (event.hire?.length) {
			// 招人一律进发起者的部门，不信模型自己写的 department。
			const department = hireDepartment(this.team, event.from, this.team.members[event.from]?.department);
			const verdict = authorize(this.team, { from: event.from, action: "hire", department });
			if (!verdict.ok) {
				await this.conclude(event, verdict.reason ?? "hire refused");
				return;
			}
			const result = await this.hire(
				event.hire.map((m) => ({
					name: m.name,
					codename: m.codename,
					role: (m.role as Role) ?? "worker",
					department,
					persona: m.persona,
				})),
			);
			await this.conclude(event, result.message);
			return;
		}
		if (event.fire?.length) {
			// 批量解雇：逐个校验，任一越权就整批拒绝（不给「删了三个、第四个被拒」的半成品）。
			for (const name of event.fire) {
				const verdict = authorize(this.team, { from: event.from, action: "fire", target: name });
				if (!verdict.ok) {
					await this.conclude(event, verdict.reason ?? "fire refused");
					return;
				}
			}
			const result = await this.fire(event.fire);
			await this.conclude(event, result.message);
			return;
		}

		const manager = locate(this.team, event.from);
		if (!manager) return;
		const target = this.team.members[event.target];
		if (!target) {
			await this.conclude(event, `派活失败：没有成员 "${event.target}"`);
			return;
		}
		const verdict = authorize(this.team, { from: event.from, action: "talk", target: target.name });
		if (!verdict.ok) {
			await this.conclude(event, verdict.reason ?? "talk refused");
			return;
		}
		// 派活人记成 manager 的 name（不是代号）：回执路由按花名册查人。
		// 这样这条活完工时回执先回到主管会话，由它汇总后再 report 给 boss（逐级）。
		const result = await this.talk(target.name, event.task, false, manager.name);
		await this.conclude(event, `已派给 ${target.codename}（task ${result.taskId}）；它的报告会回到你这里。`);
	}

	/** 给 manager 的会话塞一条系统口吻的结论（followUp：空闲时当场醒来，别只写不醒）。 */
	private async replyToManager(codename: string, text: string): Promise<void> {
		const member = Object.values(this.team.members).find((m) => m.codename === codename || m.name === codename);
		if (!member) return;
		await this.pool.insert(member.name, text).catch(() => {});
	}

	/** 累计成员用量：rack 每轮结束报一次会话总量，这里写入花名册并落盘。 */
	private absorbUsage(member: string, event: UsageEvent): void {
		const entry = this.team.members[member];
		if (!entry) return;
		entry.usage = { ...ZERO_USAGE, ...event.usage };
		entry.cost = event.cost ?? 0;
		saveTeam(this.paths, this.team);
	}

	/** `/steward cost` 的行：每成员累计 token 与费用。 */
	costReport(): Array<{ who: string; tokens: number; cost: number }> {
		this.reload();
		return Object.values(this.team.members)
			.map((member) => {
				const { usage, cost } = this.usageOf(member.name);
				return {
					who: `${member.codename}(${member.name})`,
					tokens: usage.total,
					cost,
				};
			})
			.sort((a, b) => b.cost - a.cost);
	}

	/** 每成员累计用量（面板 / `/steward cost` 用）。 */
	usageOf(member: string): { usage: MemberUsage; cost: MemberCost } {
		const entry = this.team.members[member];
		return {
			usage: { ...ZERO_USAGE, ...(entry?.usage ?? {}) },
			cost: entry?.cost ?? ZERO_COST,
		};
	}

	/**
	 * 当前不允许 boss 直接改文件的原因（草案门禁）；允许则 undefined。
	 *
	 * 为什么拦文件而不只是拦 hire/talk：草案期只冻住「招人和派活」是漏的 ——
	 * 只想清楚了要做什么的 boss 会顺手用 write/edit 自己把活干了，用户看到的
	 * 就是「计划还在等确认，文件已经改了」。门禁必须覆盖「会改变仓库的动作」。
	 *
	 * 只拦写类工具（write/edit/bash/powershell）：读文件、grep、跑只读命令是
	 * 调研本身，草案期恰恰要允许（先调研、再计划）。
	 */
	blockedFromEditing(): string | undefined {
		const blocked = this.blockedByDraft();
		if (!blocked) return undefined;
		return `${blocked}\n\n这一轮也**不要改文件**：草案确认之前动手，用户就没机会先看计划。${READ_ONLY_HINT}`;
	}

	/**
	 * 草案期这条 bash/powershell 命令能不能放行（只读命令放行，写命令拦）。
	 *
	 * 调研几乎全走 bash（`git log`、`rg`、`pnpm typecheck`），整条拦掉会把调研的路堵死，
	 * 而提示词正是要求它「先调研」。具体判定在 `readonly.ts`（保守：拿不准就当写）。
	 */
	allowsReadOnlyCommand(command: string): boolean {
		return isReadOnlyCommand(command);
	}

	/**
	 * 草案期这条 bash/powershell 命令能不能跑。
	 *
	 * **沙箱优先**：沙箱可用时，草案期的每一条 shell 命令都进 `bwrap --ro-bind / / …` 跑，
	 * 由内核保证写不动文件（`git log` / `rg` / `pnpm typecheck` 照常出结果）。
	 * 白名单**不是**快速通道：它只能判命令名与常见参数，判不出 `git grep -O'cmd'`、
	 * `less -o FILE`、`rg --pre`、`fd -x` 这一类隐藏在参数里的写/执行能力
	 * （审计就是拿这些打穿的）。为毫秒级开销留一条旁路不值得。
	 *
	 * 沙箱不可用（非 Linux / 没 bwrap / 容器禁 user namespace）→ 退回「严格白名单」：
	 * 只有 `isReadOnlyCommand()` 放行，其余一律拦。降级是安全的，不会因为没沙箱就敞开门。
	 *
	 * @returns `{ allow: true, argv }` 进沙箱跑；`{ allow: true }` 原样跑（仅无沙箱档）；
	 *          `{ allow: false }` 拦。
	 */
	shellGate(command: string | undefined, sandbox = sandboxAvailable(this.cwd)): { allow: boolean; argv?: string[] } {
		if (!command?.trim()) return { allow: false };
		// 沙箱可用 → **所有** shell 命令都进沙箱。白名单不做快速通道：它只能保证「这条命令
		// 名字听起来只读」，保证不了参数（审计用 `git grep -O'touch x'` 打穿过白名单档，
		// `less -o`、`rg --pre`、`fd -x` 都是同一类）。bwrap 的开销是毫秒级，没必要为它
		// 留一个「便宜但可能写文件」的旁路。
		if (sandbox) {
			const argv = sandboxCommand(command, this.cwd);
			if (argv) return { allow: true, argv };
		}
		// 沙箱不可用 → 退回严格白名单（只有这条命令名字和参数都像只读才放行，否则拦）。
		if (isReadOnlyCommand(command)) return { allow: true };
		return { allow: false };
	}

	/** 沙箱能不能用（面板/提示词要用这个数字说真话）。 */
	get sandboxed(): boolean {
		return sandboxAvailable(this.cwd);
	}

	/** boss 现在能不能自己动手改文件（草案期 / 取消后 / 收尾中都不行）。 */
	canEditFiles(): boolean {
		return this.blockedFromEditing() === undefined;
	}

	/** 草案门禁强不强（面板与单测共用的读数）。 */
	get editable(): boolean {
		return this.canEditFiles();
	}

	/**
	 * 计划是否允许「boss 自己干，不招人」。
	 *
	 * 规则本身没变（validateDraft 允许 members 为空、steps 的 owner 可以写 boss），
	 * 这里把它写成可测的判定，免得有人某天加了「至少要一个成员」。
	 */
	planIsSoloOnly(): boolean {
		return (this.draft?.members.length ?? 1) === 0;
	}

	/**
	 * 亲自动手要不要「亮红灯」。
	 *
	 * 计划确认之后就不亮了：自干是计划里允许的一种干法（低风险小任务尤其如此），
	 * 确认完再拿警示去打 boss 的手，只会让它绕开计划。只在「连计划都没有」的
	 * 无主状态下才亮。计数仍然记（报告里的「boss 亲自动手」是事实，不是警示）。
	 */
	shouldWarnSelfEdit(): boolean {
		return this.blockedFromEditing() === undefined && this.phase !== "confirmed";
	}

	/**
	 * 记一次 boss 亲自动手（面板亮警示，下一次注入也带这一行）。
	 *
	 * 只在草案门禁之外记（注记由调用方判定）：计划确认之后 boss 自己动手是
	 * 允许的（低风险小任务自干），不该继续亮红灯、也不该进报告计数。
	 * 调用点先用 `shouldWarnSelfEdit()` 判一次。
	 */
	noteSelfEdit(tool: string, path?: string): void {
		this.selfEdit = { tool, path, at: Date.now() };
		this.selfEditCount += 1;
		this.options.onChange?.();
	}

	/** 最近一次 boss 亲自动手的痕迹（给注入用；太旧就不提了）。 */
	recentSelfEdit(): { tool: string; path?: string } | undefined {
		if (!this.selfEdit) return undefined;
		// 只在最近一分钟内提示，避免一直唠叨。
		if (Date.now() - this.selfEdit.at > 60_000) return undefined;
		return { tool: this.selfEdit.tool, path: this.selfEdit.path };
	}

	get selfEdits(): number {
		return this.selfEditCount;
	}

	/** 当前任务（`/steward <任务>` 的那句话）。 */
	setTask(task: string | undefined): void {
		this.task = task;
		// 接了新任务就重开草案期：上一个任务确认过的计划不该继续套在新任务上。
		if (task) {
			this.phase = "drafting";
			this.draft = undefined;
			this.confirmedAt = undefined;
			this.finished = false;
		}
		this.options.onChange?.();
	}

	/**
	 * 把用户输入交给当前对话对象。
	 *
	 * 焦点是 boss 时交给 `deliverToBoss`（前台自己处理，不应该走到这里）；
	 * 焦点是成员时按 talk 的同一套投递链路派活——头像、taskId、报告、回执都不变，
	 * 只是「谁在下命令」从 boss 换成了用户。
	 */
	async sayFocused(text: string): Promise<TalkResult> {
		const target = this.target;
		if (!target) throw new Error("focus 是 boss，不该走 sayFocused");
		return this.talk(target, text);
	}

	/** 当前对话对象（undefined = boss）。 */
	get focus(): string | undefined {
		return this.target;
	}

	/** 切换对话对象；传成员名，或 undefined / "boss" 回到 boss。 */
	focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string } {
		const want = name?.trim();
		if (!want || want === "boss") {
			this.target = undefined;
			this.options.onChange?.();
			return { ok: true, who: "boss" };
		}
		this.reload();
		// 报告 M12：switch 既要认内部 name（w1/docs），也要认代号（阿岩，模型和用户都爱这么叫）。
		// 代号不是唯一键：重名时报错并要求用 name，而不是挑第一个（猜错人比报错更糟）。
		let member = this.team.members[want];
		if (!member) {
			const byCodename = Object.values(this.team.members).filter((m) => m.codename === want);
			if (byCodename.length > 1) {
				const names = byCodename.map((m) => m.name).join("、");
				return { ok: false, message: `代号「${want}」有 ${byCodename.length} 个人在用（${names}）：请用内部 name，例如 /steward switch ${byCodename[0]?.name}` };
			}
			member = byCodename[0];
		}
		if (!member) {
			const known = this.members().join(", ") || "(none)";
			return { ok: false, message: `没有这个成员：${want}（现有：${known}）` };
		}
		this.target = member.name;
		this.options.onChange?.();
		return { ok: true, who: member.codename };
	}

	/** 草案阶段。 */
	get draftPhase(): DraftPhase {
		return this.phase;
	}

	/** 当前草案（没有则 undefined）。 */
	get currentDraft(): PlanDraft | undefined {
		return this.draft;
	}

	/**
	 * 草案期里 hire / talk 一律不可用。
	 *
	 * 返回拦截原因（给工具回话用）；允许则返回 undefined。
	 * 硬拦而不是软提示：软提示下模型会「先说计划再立刻招人」，等于没确认。
	 */
	blockedByDraft(): string | undefined {
		if (this.phase === "drafting") {
			return "现在是草案期：还没拿到用户的确认。先调 propose_plan 交编制计划（成员 + 分步计划 + 验收），用户点「确认开工」之后才能 hire / talk。";
		}
		// 报告 M4：取消是终态，不是「解禁」。以前取消回到 idle，而 idle 也能 hire/talk，
		// 于是「用户点了取消」反而让 boss 拿到了比草案期更大的自由（实测就是这个观感）。
		if (this.phase === "cancelled") {
			return "用户取消了这个任务的计划：现在不能 hire / talk。要重新开工，先交一份新草案（propose_plan），等用户确认。";
		}
		return undefined;
	}

	/**
	 * 暂存草案（还没确认）。**先校验、再暂存**（报告 M4）。
	 *
	 * 校验不过就完全不改运行时状态（不设 draft、不动 phase），
	 * 否则一份坏草案会把 phase 卡在 drafting，后续 hire/talk 全被拦死。
	 */
	stageDraft(raw: unknown): { ok: true; draft: PlanDraft } | { ok: false; message: string } {
		const checked = checkDraft(raw, this.task ?? "");
		if (!checked.ok) return { ok: false, message: checked.message };
		this.draft = checked.draft;
		// 取消之后重新交草案 = 重新开工：把取消标记清掉。
		this.cancelledAt = undefined;
		this.phase = "drafting";
		this.stashDraft(checked.draft);
		this.options.onChange?.();
		return { ok: true, draft: checked.draft };
	}

	/** 把草案正文写到 plan.draft.md：审批框装不下时，用户/别的终端都能读全文（M10）。 */
	private stashDraft(draft: PlanDraft): void {
		try {
			mkdirSync(this.paths.root, { recursive: true });
			writeFileSync(this.paths.planDraft, stashDraftMarkdown(draft), "utf8");
		} catch {
			// 落不了盘也不该拦住草案本身：内存里那份仍然可用。
		}
	}

	/** 用户确认：落盘 plan.md + 写入运行时状态。 */
	confirmDraft(): { ok: true; path: string } | { ok: false; message: string } {
		const draft = this.draft;
		if (!draft) return { ok: false, message: "没有可确认的草案" };
		const verdict = validateDraft(draft);
		if (!verdict.ok) return { ok: false, message: verdict.message };
		this.confirmedAt = new Date().toISOString();
		const markdown = renderPlanMarkdown(draft, this.confirmedAt);
		try {
			mkdirSync(this.paths.root, { recursive: true });
			writeFileSync(this.paths.plan, markdown, "utf8");
		} catch (error) {
			return { ok: false, message: `写 ${this.paths.plan} 失败：${(error as Error).message}` };
		}
		this.phase = "confirmed";
		this.planned = true;
		this.options.onChange?.();
		return { ok: true, path: this.paths.plan };
	}

	/**
	 * 用户取消：明确记成 cancelled（报告 M4）。
	 *
	 * 取消不是「回到什么都不记得的 idle」：那是终态，hire/talk 继续被拦，
	 * 直到用户或 boss 交一份新草案。草案正文留在内存与 plan.draft.md 里，
	 * 方便用户说「刚才那版我想改成 X」。
	 */
	cancelDraft(): void {
		this.confirmedAt = undefined;
		this.cancelledAt = new Date().toISOString();
		this.phase = "cancelled";
		this.options.onChange?.();
	}

	/** 取消时间（面板/日志用）。 */
	get cancelledAtText(): string | undefined {
		return this.cancelledAt;
	}

	/** 从会话 entry 恢复草案 / 已确认状态（压缩、切树、重启之后）。 */
	restoreDraft(draft: PlanDraft, phase: DraftPhase): void {
		this.draft = draft;
		this.phase = phase;
		if (phase === "confirmed") this.planned = true;
		// 取消也会被恢复：切树回到「取消那一刻」的分支时，门控必须跟着回去（M4）。
		if (phase === "cancelled") this.cancelledAt = new Date().toISOString();
		if (phase === "drafting") this.stashDraft(draft);
		if (draft.task && !this.task) this.task = draft.task;
		this.options.onChange?.();
	}

	/** 从 plan.md 恢复已确认的计划（重启 / 切会话后）。 */
	hydratePlan(): void {
		if (!existsSync(this.paths.plan)) return;
		try {
			const text = readFileSync(this.paths.plan, "utf8");
			// plan.md 是人读格式：只恢复「确认过」这个事实，草案结构从标题里反推不值得。
			if (!text.trim()) return;
			this.phase = "confirmed";
			this.planned = true;
			const match = /^- 任务：(.*)$/m.exec(text);
			if (match?.[1] && !this.task) this.task = match[1].trim();
		} catch {
			// 计划文件坏了就当没有：不该拦住整个扩展的启动。
		}
	}

	get currentTask(): string | undefined {
		return this.task;
	}

	/**
	 * 本轮的 boss 状态块（注入用）。
	 *
	 * 返回 undefined = 这一轮不用注入。调用方把 undefined 交给 `LiveContext.apply`，
	 * 它会顺手清掉上一轮保留的副本。
	 */
	stewardState(): StewardState | undefined {
		const state = buildStewardState({
			task: this.task,
			team: this.team,
			statuses: this.tracker.all(),
			board: this.readBoard(),
			planned: this.planned,
			plan: planContext(this.draft),
			selfEdit: this.recentSelfEdit(),
			finished: this.finished,
			stalls: this.stallNotes,
			tasks: new Map([...this.pending].map(([id, job]) => [id, job.text])),
		});
		if (state) {
			// 提醒只给一次：真的被注入出去了才清空。
			this.stallNotes = [];
			this.consumedRevision = this.tracker.revisionCount;
		}
		return state;
	}

	/** 状态是否变过（没被注入块消费过的事件）。 */
	get stateDirty(): boolean {
		return this.tracker.revisionCount !== this.consumedRevision;
	}

	/** boss 已经出过编制计划（团队非空 + 至少派过一次活）。 */
	markPlanned(): void {
		this.planned = true;
	}

	/** 收尾：不再催活。 */
	finish(): void {
		this.finished = true;
		this.options.onChange?.();
	}

	get isFinished(): boolean {
		return this.finished;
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
	lines(): Array<{
		name: string;
		codename: string;
		role: string;
		department: string;
		state: string;
		currentTool?: string;
		lastText?: string;
		/** 最近几句输出（新的在后面），切到某人时显示。 */
		recent?: string[];
		/** 虚影是否还新鲜（模型刚说完 / 正在说）。 */
		ghostFresh?: boolean;
	}> {
		this.reload();
		return Object.values(this.team.members).map((member) => {
			const status = this.tracker.get(member.name);
			return {
				name: member.name,
				codename: member.codename || member.name,
				role: member.role,
				department: member.department,
				state: status?.state ?? "idle",
				...(status?.currentTool ? { currentTool: status.currentTool } : {}),
				...(status?.lastText && lastNonEmptyLine(status.lastText) ? { lastText: lastNonEmptyLine(status.lastText) } : {}),
				...(status?.recent && status.recent.length > 0 ? { recent: status.recent.slice(-FOCUS_LOG_MAX) } : {}),
				ghostFresh: Boolean(status?.lastText) && Date.now() - (status?.lastTextAt ?? 0) < GHOST_TTL_MS,
			};
		});
	}
}

export { rolePrompt, upOf } from "../prompts/roles.js";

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
/**
 * 取最后一行非空文本。
 *
 * `split("\n").pop()` 在流式文本以换行结尾时返回空串——面板于是一句话都不显示，
 * 这就是「虚影压根没有」的另一个来源。
 */
export function lastNonEmptyLine(text: string): string | undefined {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i]?.trim();
		if (line) return line;
	}
	return undefined;
}

/** 虚影存活时间：模型沉默超过这么久就把右侧那句话淡掉，免得旧结论被当成新进度。 */
const GHOST_TTL_MS = 60_000;
/** 成员滚动缓冲最多几条（与 StatusTracker 的 FOCUS_LOG_MAX 对齐）。 */
const FOCUS_LOG_MAX = 400;

/**
 * 把成员面板压成「左信息 + 右虚影」两段。
 *
 * 单独抽出来是为了单测能直接断言宽度与内容——面板是纯函数，测试不该起 TUI。
 */

/**
 * 把交接笔记拼在任务前面（报告 M11）。
 *
 * 笔记是主管写给这个成员的「这块地之前踩过什么坑」，比黑板更持久；
 * 以前只落盘，成员永远看不到，等于白记。
 */
export function withNotes(notes: string | undefined, task: string): string {
	const trimmed = notes?.trim();
	if (!trimmed) return task;
	return `<steward-notes>\n${trimmed}\n</steward-notes>\n\n${task}`;
}

export function withBoard(board: string, task: string): string {
	const trimmed = board.trim();
	if (!trimmed) return task;
	return `<steward-board>\n${trimmed}\n</steward-board>\n\n${task}`;
}

/**
 * 任务报告的 Markdown。导出是为了可测（报告 H4：三态必须在文件里体现）。
 */
export function renderReport(input: {
	taskId: string;
	member: string;
	task: string;
	reply: string;
	error?: string;
	startedAt: number;
	finishedAt: number;
	sessionFile: string;
	/** boss 自己动手的次数（报告里记一笔）。 */
	selfEdits: number;
	/** 三态结局（报告 H4）：done 有正文 / unknown 跑完没说话 / failed 报错或超时。 */
	outcome: TaskOutcome;
}): string {
	const seconds = ((input.finishedAt - input.startedAt) / 1000).toFixed(1);
	return [
		`# ${input.taskId}`,
		"",
		`- member: ${input.member}`,
		`- started: ${new Date(input.startedAt).toISOString()}`,
		`- finished: ${new Date(input.finishedAt).toISOString()} (${seconds}s)`,
		`- session: ${input.sessionFile}`,
		`- status: ${input.outcome.status}`,
		`- boss 亲自动手: ${input.selfEdits} 次`,
		"",
		"## Task",
		"",
		input.task,
		"",
		"## Result",
		"",
		input.outcome.status === "failed"
			? `error: ${input.outcome.error ?? input.error ?? "unknown failure"}`
			: input.reply.trim() || "(这一轮没有任何正文输出：status=unknown)",
		"",
	].join("\n");
}
