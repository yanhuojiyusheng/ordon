/**
 * boss 侧的状态注入（仿 pi-goal-x 的 `context_with_system` 做法）。
 *
 * 为什么不让 boss 自己去读 `.pi/steward/team.json`：
 * 读文件会消耗上下文、也容易被它忘掉；而「现在有几个人、谁在跑、下一步该做什么」
 * 是每一轮都该知道的。这里在每次请求尾部插一条 `display:false` 的 custom 消息，
 * 不落盘、不在界面上刷屏，模型却每次都能看到。
 *
 * 这是纯函数模块：输入团队与任务，输出那段文本，方便单测。
 */

import type { Member, MemberStatus, Team } from "./types.js";

/** 注入块里显示的团队快照。 */
export interface InjectInput {
	/** 当前任务（进入模式时由 `/steward <任务>` 给出）。 */
	task?: string;
	team: Team;
	/** 各成员当前状态（来自 StatusTracker）。 */
	statuses: MemberStatus[];
	/** 共享黑板文本（可能为空）。 */
	board?: string;
	/** boss 上一轮是否亲自动手改过文件。 */
	selfEdit?: { tool: string; path?: string };
	/** 是否已经出过编制计划（首轮为 false）。 */
	planned?: boolean;
}

/** 状态块里一行的成员摘要。 */
function memberLine(status: MemberStatus, member: Member | undefined): string {
	const who = member ? `${member.codename}(${member.name})` : status.name;
	const where = member ? `${member.role}/${member.department}` : "?";
	const doing = status.currentTool ? ` 正在 ${status.currentTool}` : "";
	const note = status.note ? ` 备注：${status.note}` : "";
	return `- ${who} · ${where} · ${status.state}${doing}${note}`;
}

/**
 * 一段 XML 包裹的载荷，防止用户内容把标签提前闭合。
 *
 * 与 pi-goal-x 的 `escapePromptPayload` 同理：`& < >` 三个字符转义后，
 * 内容里再出现 `</objective>` 也只会是纯文本。
 */
export function escapePromptPayload(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 拼出这一轮的状态块。
 *
 * 形状与 DESIGN.md 一致：
 * ```
 * [STEWARD ACTIVE task=… team=N]
 * <objective>…</objective>
 * <team>…</team>
 * <board>…</board>
 * <next>…</next>
 * ```
 * 团队为空、或还没出编制计划时，`<next>` 会明确要求先出编制计划——这是 v0.3
 * 最想纠正的旧毛病（boss 绕过组队自己动手）。
 */
export function buildStewardContext(input: InjectInput): string {
	const { task, team, statuses } = input;
	const members = Object.values(team.members);
	const running = statuses.filter((s) => s.state === "running").length;
	const lines: string[] = [];

	lines.push(`[STEWARD ACTIVE task=${task ? escapePromptPayload(task) : "(none)"} team=${members.length}]`);
	if (task) lines.push(`<objective>\n${escapePromptPayload(task)}\n</objective>`);

	if (members.length === 0) {
		lines.push("<team>\n(空：还没有招人)\n</team>");
	} else {
		const byStatus = new Map(statuses.map((s) => [s.name, s]));
		const rows = members.map((m) => {
			const status =
				byStatus.get(m.name) ?? ({ name: m.name, state: "idle", lastEventAt: 0 } satisfies MemberStatus);
			return memberLine(status, m);
		});
		lines.push(`<team members=${members.length} running=${running}>\n${rows.join("\n")}\n</team>`);
	}

	const board = (input.board ?? "").trim();
	if (board) lines.push(`<board>\n${escapePromptPayload(board)}\n</board>`);

	const next: string[] = [];
	if (!input.planned) {
		next.push(
			members.length === 0
				? "第一轮先出编制计划：这个任务要招几个人、分别干什么、怎么验收。用 hire({ members: [...] }) 一次招齐（整批只弹一次审批），然后 talk 派活。"
				: "你还没把编制计划说出来：先写清楚谁负责什么、怎么验收，再 talk 派活。",
		);
	}
	if (members.length === 0) {
		next.push("团队现在是空的：不要自己动手改文件，先招人。");
	} else if (running === 0) {
		next.push("现在没有人干活：要么 talk 派活，要么收尾并写 note。");
	}
	if (input.selfEdit) {
		const where = input.selfEdit.path ? ` (${input.selfEdit.path})` : "";
		next.push(`你刚刚亲自动手用了 ${input.selfEdit.tool}${where}：这类活应该派给成员，报告里会记一笔。`);
	}
	if (next.length === 0) next.push("按计划推进：派活、验收、写 note 收尾。");
	lines.push(`<next>\n${next.join("\n")}\n</next>`);

	return lines.join("\n");
}

/** 只有 boss 才需要看到状态块（成员有自己的角色 prompt）。 */
export function shouldInject(inMode: boolean): boolean {
	return inMode;
}
