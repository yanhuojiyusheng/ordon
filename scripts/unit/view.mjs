import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	DEFAULT_CONFIG,
	StewardRuntime,
	assert,
	getStatus,
	check,
	freshProject,
	hireApproved,
	hireMembers,
	load,
	loadConfig,
	runStewardCommand,
	saveTeam,
	statusModule,
	useMockTimers,
	visibleWidth,
} from "./lib/context.mjs";

const viewMod = await load("tui/view/index.js");
const dialogMod = await load("tui/dialog.js");
const { stripTerminalSequences } = await import("@earendil-works/pi-tui");

/** randomUUID 输出形状：`xxxxxxxx-xxxx-…`（8-4-4-4-12 hex）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const {
	Canvas,
	MessageAnimator,
	StewardViewComponent,
	StewardViewController,
	ViewFeed,
	assignDepartmentHueIndices,
	buildViewSnapshot,
	computeLayout,
	createPalette,
	filterMessages,
	formatCost,
	formatDuration,
	formatTokens,
	helpOverlayGeometry,
	nextFilter,
	pathSegmentChar,
	renderSparkline,
	renderViewLines,
	routeMessage,
	sanitizeCellText,
	sizeModeFor,
	summarizeMessage,
} = viewMod;

const fakeTheme = (appearance = "dark") => ({
	appearance,
	getColorMode: () => "truecolor",
	getFgAnsi: (token) => {
		const map = {
			accent: "\x1b[38;2;90;170;255m",
			success: "\x1b[38;2;80;210;130m",
			warning: "\x1b[38;2;240;190;70m",
			error: "\x1b[38;2;240;90;90m",
			muted: "\x1b[38;2;140;145;160m",
			dim: "\x1b[38;2;100;105;120m",
			text: "\x1b[38;2;230;235;245m",
			borderMuted: "\x1b[38;2;75;80;95m",
			mdLink: "\x1b[38;2;160;140;255m",
			customMessageLabel: "\x1b[38;2;195;130;255m",
		};
		return map[token] ?? "";
	},
});

function makeTeamFixture(deptCount = 3, perDept = 3) {
	const members = {
		d1: { name: "d1", codename: "小规", role: "planner", department: "", hiredAt: "2026-01-01", sessionFile: "s0", generation: 1, cost: 0.05, usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500 } },
	};
	const departments = [];
	const deptNames = ["前端部", "后端部", "质量部", "平台部", "数据部", "安全部"];
	for (let d = 0; d < deptCount; d++) {
		const dName = deptNames[d] ?? `部门${d + 1}`;
		const mgrName = `m${d + 1}`;
		const deptMemberNames = [mgrName];
		members[mgrName] = {
			name: mgrName,
			codename: `部长${d + 1}`,
			role: "manager",
			department: dName,
			hiredAt: "2026-01-01",
			sessionFile: `sm${d}`,
			generation: 1,
			cost: 0.12,
			usage: { input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, total: 3000 },
		};
		for (let w = 1; w < perDept; w++) {
			const wName = `w${d + 1}_${w}`;
			deptMemberNames.push(wName);
			members[wName] = {
				name: wName,
				codename: `员工${d + 1}-${w}`,
				role: w === perDept - 1 && d === 2 ? "reviewer" : "worker",
				department: dName,
				hiredAt: "2026-01-01",
				sessionFile: `sw${d}_${w}`,
				generation: 1,
				cost: 0.08,
				usage: { input: 1500, output: 600, cacheRead: 0, cacheWrite: 0, total: 2100 },
			};
		}
		departments.push({ name: dName, manager: mgrName, members: deptMemberNames });
	}
	return { version: 1, createdAt: "2026-01-01", root: "/tmp/demo-proj", departments, members };
}

function makeSnapshotSource(team, overrides = {}) {
	const statuses = overrides.statuses ?? new Map();
	return {
		cwd: "/tmp/demo-proj",
		team,
		draftPhase: overrides.draftPhase ?? "confirmed",
		currentTask: overrides.currentTask ?? "重构登录模块",
		pendingApproval: () => overrides.pendingApproval,
		statuses: () => statuses,
		handoverCounts: () => overrides.handoverCounts ?? new Map(),
		recalls: () => overrides.recalls ?? [],
		worktreeBranches: () => overrides.worktreeBranches ?? new Map(),
		pendingTasks: () => overrides.pendingTasks ?? new Map(),
		reload: () => {},
	};
}

await check("view/canvas：宽字符续格、覆盖清理、控制字符剥离与严格列宽", () => {
	const canvas = new Canvas(10, 3);
	canvas.drawText(0, 0, "你好世界测试", undefined, 10, true);
	// 在宽字符右半格覆盖 ASCII，左侧半格必须自动清回空格，避免终端错位。
	canvas.setCell(1, 0, "X");
	// 注入 ANSI 与控制字符必须被剥离。
	canvas.drawText(0, 1, "\x1b[31m红字\x07\x1b]0;hack\x07安全", undefined, 10);
	assert(!sanitizeCellText("\x1b[31mA\x07B").includes("\x1b"), "控制与 ANSI 转义必须剥离");
	const lines = canvas.toLines();
	assert(lines.length === 3, "行数必须等于画布高度");
	for (const line of lines) {
		assert(visibleWidth(line) === 10, `每行显示宽度必须严格为 10，实际 ${visibleWidth(line)}: ${JSON.stringify(line)}`);
		assert(!stripTerminalSequences(line).includes("\x07"), "不得残留 BEL 等控制符");
	}
	assert(stripTerminalSequences(lines[0]).startsWith(" X"), "覆盖宽字符右半格时左半应清空为空格");
});

await check("view/palette：8 部门 OKLCH 互不冲突、明暗适配与专用系统配色", () => {
	const depts = ["前端部", "后端部", "质量部", "平台部", "数据部", "安全部", "移动部", "算法部"];
	const indices = assignDepartmentHueIndices(depts);
	const unique = new Set(indices.values());
	assert(unique.size === 8, `8 个以内部门色相必须互不重复，实际 ${unique.size}`);

	const darkPal = createPalette(fakeTheme("dark"), false);
	const lightPal = createPalette(fakeTheme("light"), false);
	const darkAnsi = darkPal.deptAnsi("前端部", depts);
	const lightAnsi = lightPal.deptAnsi("前端部", depts);
	assert(darkAnsi.startsWith("\x1b[38;2;") && lightAnsi.startsWith("\x1b[38;2;"), "应生成真彩色 ANSI");
	assert(darkAnsi !== lightAnsi, "暗色与亮色主题的部门色明度应不同");
	assert(darkPal.deptAnsi("", depts) === darkPal.fg("muted"), "直属 boss 使用 muted 配色");

	const sysVis = darkPal.messageVisual("system");
	assert(sysVis.style.italic === true, "系统消息应带斜体");
	assert(sysVis.style.fg === darkPal.fg("customMessageLabel"), "系统消息应使用专用 customMessageLabel 系统配色");
	assert(sysVis.lineChar === "┈" && sysVis.headChar === "⚙", "系统消息使用专用线形与图标");

	const asciiPal = createPalette(fakeTheme("dark"), true);
	assert(asciiPal.icons.boss === "B" && asciiPal.messageVisual("assign").headChar === ">", "ASCII 模式应回退纯 ASCII 符号");
});

await check("view/messages：摘要脱敏截断、过滤与格式化", () => {
	const s = summarizeMessage("\x1b[32m# 标题\n\n  详情内容\t很多空格\x1b[0m", 12);
	assert(!s.includes("\x1b") && !s.includes("\n") && visibleWidth(s) <= 12, "摘要需去 ANSI/换行并按列截断");

	// 技术标识符（下划线、通配符、比较符、联合竖线、双星 glob、双下划线）不得被 Markdown 清洗误删，
	// 同时真实 Markdown 标题/引用/粗斜体/代码围栏/表格分隔行仍须剥干净。
	const techInput = [
		"## **结论**：`update_task` 与 update_task 修复 worktree-*.sqlite",
		"> 当 ahead>0 且键为 sessionId|generation 时检查 src/**/*.ts 与 scripts/**/*.mjs",
		"| 字段 | 规则 |",
		"| --- | --- |",
		"| `__init__` | _重点_ 与 *说明* |",
	].join("\n");
	const techOut = summarizeMessage(techInput, 300);
	for (const token of ["update_task", "worktree-*.sqlite", "ahead>0", "sessionId|generation", "src/**/*.ts", "scripts/**/*.mjs", "__init__"]) {
		assert(techOut.includes(token), `技术标识符 ${token} 不得被清洗误伤：${techOut}`);
	}
	assert(
		techOut.includes("结论：") && techOut.includes("重点 与 说明") && !techOut.includes("##") && !techOut.includes("**结论**") && !techOut.includes("---"),
		`真实 Markdown 装饰应正常剥离：${techOut}`,
	);
	assert(
		summarizeMessage("**`update_task`** 处理 `worktree-*.sqlite`", 120) === "update_task 处理 worktree-*.sqlite",
		`粗体包裹行内代码也应剥离外层星号并保留标识符：${summarizeMessage("**`update_task`** 处理 `worktree-*.sqlite`", 120)}`,
	);

	const msgs = [
		{ id: "1", ts: 1, from: "boss", fromLabel: "boss", to: "w1", toLabel: "小王", kind: "assign", summary: "派活" },
		{ id: "2", ts: 2, from: "system", fromLabel: "⚙", to: "boss", toLabel: "boss", kind: "system", summary: "到期" },
		{ id: "3", ts: 3, from: "w1", fromLabel: "小王", to: "boss", toLabel: "boss", kind: "receipt", ok: true, summary: "完成" },
		{ id: "4", ts: 4, from: "m1", fromLabel: "阿丽", to: "w2", toLabel: "小李", kind: "note", summary: "笔记" },
	];
	assert(filterMessages(msgs, "all").length === 4, "all 保留全部");
	assert(filterMessages(msgs, "no-system").length === 3, "no-system 隐藏系统消息");
	assert(filterMessages(msgs, "work").length === 2, "work 保留派活/回执/上报");
	assert(filterMessages(msgs, "selected", "w1").length === 2, "selected 只保留与选中者相关");
	assert(nextFilter("all") === "no-system" && nextFilter("selected") === "all", "过滤器应循环切换");
	assert(formatDuration(125_000) === "02:05" && formatTokens(412_300) === "412k" && formatCost(1.234) === "$1.23", "格式化正确");
});

await check("view/layout：直属置左、主管置顶、空缺占位、分页与四档尺寸", () => {
	assert(sizeModeFor(140, 40) === "wide", "140x40 应为 wide");
	assert(sizeModeFor(100, 28) === "standard", "100x28 应为 standard");
	assert(sizeModeFor(68, 20) === "compact", "68x20 应为 compact");
	assert(sizeModeFor(50, 16) === "list", "50x16 应为 list");

	const team = makeTeamFixture(4, 3);
	// 把第二个部门做成部长空缺，校验空缺占位与待交接计数。
	team.departments[1].manager = "";
	delete team.members.m2;
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, { handoverCounts: new Map([["后端部", 3]]) });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.2, bossTokens: 5000, now: 10_000 });

	assert(snap.departments[0].name === "", "直属 boss 栏必须排第一");
	assert(snap.departments[1].members[0].name === "m1", "主管必须排在部门首位");
	assert(snap.departments[2].vacancy === true && snap.departments[2].handoverCount === 3, "部长空缺需记录待交接条数");

	// 88 列下 5 个栏放不下，应自动分页；屏外部门成员须标记 offscreen="right"。
	const layout = computeLayout(snap, 88, 28, { page: 0, scrollY: 0, timelineMode: "compact" });
	assert(layout.mode === "standard" && layout.totalPages >= 2, `88 列下应分页，实际 totalPages=${layout.totalPages}`);
	const offscreenMember = layout.anchors.get("m4");
	assert(offscreenMember && !offscreenMember.visible && offscreenMember.offscreen === "right", "后页成员应标为右侧屏外");
	const page2 = computeLayout(snap, 88, 28, { page: 1, scrollY: 0, timelineMode: "compact" });
	const prevMember = page2.anchors.get("d1");
	assert(prevMember && prevMember.offscreen === "left", "翻页后前页成员应标为左侧屏外");
});

await check("view/route：正交走线不穿卡片、同栏短连与屏外边缘标", () => {
	const team = makeTeamFixture(4, 3);
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const layout = computeLayout(snap, 100, 30, { page: 0, scrollY: 0, timelineMode: "compact" });

	const rUserBoss = routeMessage(layout, "user", "boss");
	assert(rUserBoss && rUserBoss.points.length >= 2 && rUserBoss.entryDir === "right", "user → boss 应直接横向进入");

	const rSysBoss = routeMessage(layout, "system", "boss");
	assert(rSysBoss && rSysBoss.points.length >= 2 && rSysBoss.entryDir === "left", "system → boss 应从右侧进入");

	const rBossMgr = routeMessage(layout, "boss", "m1");
	assert(rBossMgr && rBossMgr.points.some((p) => p.y === layout.busY), "boss → 部长应经由总线");

	const rSameCol = routeMessage(layout, "m1", "w1_1");
	assert(rSameCol && rSameCol.points.length >= 1, "同栏主管 → 成员应有直连路径");
	assert(!rSameCol.points.some((p) => p.y === layout.busY), "同栏相邻上下级不绕回总线");

	// 校验所有路径点不穿入任何卡片正文内部。
	const isInside = (p, rect) => rect.w >= 3 && rect.h >= 3 && p.x > rect.x && p.x < rect.x + rect.w - 1 && p.y > rect.y && p.y < rect.y + rect.h - 1;
	for (const route of [rBossMgr, rSameCol]) {
		for (const pt of route.points) {
			assert(!isInside(pt, layout.bossCard), "路径不得穿过 boss 卡内部");
			for (const card of layout.cards) {
				assert(!isInside(pt, card.rect), `路径不得穿过卡片 ${card.id} 内部`);
			}
		}
	}

	// 端口：boss 从下边框正中出发，落在部长卡上边框（右侧端口，避开部门标题文字）；同栏上下级从下边框出、上边框进。
	const m1Rect = layout.anchors.get("m1").rect;
	assert(rBossMgr.points[0].y === layout.bossCard.y + layout.bossCard.h - 1, "boss 出发点应在下边框上");
	const bossMgrEnd = rBossMgr.points.at(-1);
	assert(bossMgrEnd.y === m1Rect.y && bossMgrEnd.x > m1Rect.x + m1Rect.w / 2, `落点应在部长卡上边框右侧：${JSON.stringify(bossMgrEnd)}`);
	assert(rSameCol.points[0].y === m1Rect.y + m1Rect.h - 1 && rSameCol.points.at(-1).y === layout.anchors.get("w1_1").rect.y, "同栏直连应从下边框出、从上边框进");
	assert(layout.colGapXs.slice(1, -1).every((x) => x > 1 && x < layout.width - 2), "栏间走廊应位于内部");

	// 屏外目标应返回 offscreenEdge。
	const rOff = routeMessage(layout, "boss", "m4");
	assert(rOff?.offscreenEdge?.side === "right" && rOff.offscreenEdge.label.includes("部长4"), "屏外目标应给出边缘方向标");

	assert(pathSegmentChar({ x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, "─", "│", false) === "┐", "右转下拐角为 ┐");
	assert(pathSegmentChar({ x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, "-", "|", true) === "+", "ASCII 拐角为 +");
});

await check("view/animator：四阶段时间轴、并发上限、300ms 合并、暂停与关闭动效", () => {
	const anim = new MessageAnimator("on");
	const m1 = { id: "1", ts: 1000, from: "boss", fromLabel: "boss", to: "w1", toLabel: "小王", kind: "assign", summary: "活 1" };
	const m2 = { id: "2", ts: 1150, from: "boss", fromLabel: "boss", to: "w1", toLabel: "小王", kind: "assign", summary: "活 2" };
	anim.enqueue(m1, 1000, 40);
	anim.enqueue(m2, 1150, 40);
	let frame = anim.tick(1050);
	assert(frame.length === 1 && frame[0].count === 2 && frame[0].phase === "launch" && frame[0].sourceGlow, "300ms 内同收发方合并为 ×2 且处于起飞期");

	frame = anim.tick(1400);
	assert(frame.length === 1 && frame[0].phase === "fly" && frame[0].flyProgress > 0 && frame[0].flyProgress < 1, "飞行期进度应在 (0,1)");

	// 暂停期间时间推进不改变进度。
	const progressAtPause = frame[0].flyProgress;
	anim.setPaused(true, 1400);
	assert(anim.tick(5000)[0].flyProgress === progressAtPause, "暂停后进度冻结");
	anim.setPaused(false, 5000);

	// 恢复后按暂停偏移继续走完抵达与余晖。
	// pathLengthHint=40 → flyDurationMs=1111ms，已走 400ms，还需 ~900ms 进入 arrive。
	const arriveFrame = anim.tick(5000 + 950);
	assert(arriveFrame[0].phase === "arrive", `应进入抵达期，实际 ${arriveFrame[0]?.phase}`);
	const afterglowFrame = anim.tick(5000 + 1350);
	assert(afterglowFrame[0].phase === "afterglow", `应进入余晖期，实际 ${afterglowFrame[0]?.phase}`);
	assert(anim.tick(5000 + 2500).length === 0, "生命周期结束后应清空");

	// 并发上限 6 条。
	for (let i = 0; i < 8; i++) {
		anim.enqueue({ id: `q-${i}`, ts: 10000, from: "boss", fromLabel: "boss", to: `w${i}`, toLabel: `w${i}`, kind: "assign", summary: `t${i}` }, 10000);
	}
	assert(anim.tick(10010).length === 6, "同时活跃箭头不得超过 6 条");

	// motion: off 走静态 1.2 秒模式。
	const staticAnim = new MessageAnimator("off");
	staticAnim.enqueue(m1, 20000);
	const stFrame = staticAnim.tick(20200);
	assert(stFrame.length === 1 && stFrame[0].phase === "static", "motion=off 应直接进入 static");
	assert(staticAnim.tick(21300).length === 0, "motion=off 1.2 秒后消失");
});

await check("view/render：四档尺寸、详情页、帮助浮层渲染宽/高不溢出且 30 人性能达标", () => {
	const team = makeTeamFixture(5, 6); // 1 直属 + 5*6 = 31 人
	const feed = new ViewFeed();
	feed.setBossModel("anthropic/claude-opus-4-5", "high");
	feed.onBossTurnStart(10_000);
	feed.onBossTextDelta("正在统筹 5 个部门并行实施\n", 10_100);
	feed.onBossToolStart("talk", { target: "m1", task: "推进登录页重构" }, 10_200);
	for (let i = 0; i < 10; i++) feed.recordActivity("m1", 10_000 - i * 4_000);

	const statuses = new Map([
		["m1", { name: "m1", state: "running", lastEventAt: 10_500, runStartedAt: 9_000, currentTool: "bash pnpm test", lastText: "正在跑登录模块单测", recent: ["拆成两步完成"], taskId: "T-12" }],
		["w1_1", { name: "w1_1", state: "stuck", lastEventAt: 10_500, note: "no tokens or tools for 120s" }],
		["w1_2", { name: "w1_2", state: "dead", lastEventAt: 10_500, note: "成员进程已中断" }],
	]);
	const source = makeSnapshotSource(team, {
		statuses,
		recalls: [{ name: "old1", codename: "小赵", department: "前端部", deadline: 10_500 + 600_000, reason: "fire" }],
		worktreeBranches: new Map([["T-12", "steward/T-12"]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 10_500 });
	const anim = new MessageAnimator("on");
	const pairs = [["user", "boss", "user"], ["boss", "m1", "assign"], ["m1", "w1_1", "assign"], ["w1_1", "m1", "receipt"], ["system", "boss", "system"], ["d1", "boss", "escalate"]];
	for (const [from, to, kind] of pairs) {
		const msg = feed.pushMessage({ from, to, kind, summary: `消息 ${from}→${to}`, taskId: "T-12", ts: 10_300 });
		anim.enqueue(msg, 10_300, 40);
	}
	const arrows = anim.tick(10_550);
	const palette = createPalette(fakeTheme("dark"), false);

	// 飞行期：飞信头朝行进方向，身后有粗线彗星尾；整帧有完整外框，总线标签位显示正在飞的消息。
	{
		const flyLayout = computeLayout(snap, 140, 40, { page: 0, scrollY: 0, timelineMode: "compact" });
		const midFlight = new MessageAnimator("on");
		for (const [from, to, kind] of pairs) midFlight.enqueue({ ...feed.allMessages()[0], from, to, kind, ts: 10_300 }, 10_300, 40);
		const midArrows = midFlight.tick(11_000);
		assert(midArrows.every((a) => a.phase === "fly" && a.flyProgress > 0.3), "中段应处于飞行期");
		const flyPlain = renderViewLines(snap, flyLayout, palette, {
			now: 11_000, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
			filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: midArrows,
		}).map((l) => stripTerminalSequences(l));
		const body = flyPlain.slice(1, -1).join("\n");
		assert(/[▶◀▲▼]/.test(body) && /[━┃]/.test(body), "飞行中应画出方向飞信头与粗线彗星尾");
		assert(flyPlain.slice(1, -1).every((line) => line.startsWith("│") || line.startsWith("╞") || line.startsWith("├")), `左侧外框应完整：${flyPlain.filter((line, i) => i > 0 && i < flyPlain.length - 1 && !/^[│╞├]/.test(line)).join("\n")}`);
		assert(/→ .* · /.test(flyPlain[flyLayout.busY]), `总线标签位应显示飞行中的消息：${flyPlain[flyLayout.busY]}`);
	}

	// 四档尺寸逐一断言行数严格等于 height、每行宽度不超过 width。
	for (const [w, h] of [[140, 40], [96, 28], [66, 20], [48, 16]]) {
		const layout = computeLayout(snap, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		const lines = renderViewLines(snap, layout, palette, {
			now: 10_550,
			selectedId: "m1",
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows,
		});
		assert(lines.length === h, `${w}x${h} 行数应严格为 ${h}，实际 ${lines.length}`);
		for (const line of lines) {
			assert(visibleWidth(line) === w, `${w}x${h} 每行显示宽度应严格为 ${w}，实际 ${visibleWidth(line)}`);
		}
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		assert(plain.includes("BOSS") && plain.includes("小规"), `${w}x${h} 应渲染出 boss 与成员`);
		assert(!plain.includes("T-12") && !plain.includes("部长1 m1"), `${w}x${h} 主视图应隐藏任务编号与成员英文 ID`);
		if (w >= 60) {
			assert(!plain.includes("⚙ talk") && !plain.includes("⚙ bash"), `${w}x${h} 卡片顶部不应再重复显示当前工具`);
		}
	}

	// 详情页与帮助浮层。
	const wideLayout = computeLayout(snap, 130, 38, { page: 0, scrollY: 0, timelineMode: "compact" });

	// 整卡消息覆盖（~3s 内显示消息来源与正文，过期后恢复成员自身输出）。
	const activeBubbleSnap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 10_550 });
	const activeBubbleLines = renderViewLines(activeBubbleSnap, wideLayout, palette, {
		now: 10_550,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	// 箭头还在飞（launch/fly）时目标卡先不弹气泡，等抵达再弹，避免「消息还没到卡片就先亮了」。
	const inFlightLines = renderViewLines(activeBubbleSnap, wideLayout, palette, {
		now: 10_550, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows,
	}).map((l) => stripTerminalSequences(l)).join("\n");
	assert(arrows.every((a) => a.phase === "fly") && !inFlightLines.includes("来自 "), "飞行途中目标卡不应提前弹出消息气泡");
	assert(
		activeBubbleLines.includes("来自 ") &&
			activeBubbleLines.includes("消息 d1→boss") &&
			activeBubbleLines.includes("消息 w1_1→m1") &&
			!activeBubbleLines.includes("T-12"),
		"气泡期内目标卡应整卡展示收到的消息且不显示任务编号",
	);

	const expiredBubbleSnap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 15_500 });
	const expiredBubbleLines = renderViewLines(expiredBubbleSnap, wideLayout, palette, {
		now: 15_500,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	assert(!expiredBubbleLines.includes("来自 ") && expiredBubbleLines.includes("正在跑登录模块单测"), "气泡（约 4.8 秒）过期后目标卡应恢复原输出内容");

	const detailLines = renderViewLines(snap, wideLayout, palette, {
		now: 10_550,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		showHelp: true,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows,
	});
	const detailPlain = detailLines.map((l) => stripTerminalSequences(l)).join("\n");
	assert(detailPlain.includes("拆成两步完成") && detailPlain.includes("快捷键"), "详情页应含日志且帮助浮层可见");
	assert(detailPlain.includes("(m1)") && detailPlain.includes("T-12"), "成员详情页应保持显示英文 ID 与任务编号");
	// 帮助浮层会盖住详情页中部，模型行在关掉浮层后核对。
	const detailNoHelp = renderViewLines(snap, wideLayout, palette, {
		now: 10_550, selectedId: "m1", detailId: "m1", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows,
	}).map((l) => stripTerminalSequences(l)).join("\n");
	assert(!detailNoHelp.includes("跟随 boss") && detailNoHelp.includes("思考强度："), "详情页应显示解析后的具体模型与思考强度");
	assert(renderSparkline([0, 1, 3, 5, 2, 0, 0, 4, 8, 2, 1, 0], palette.icons).length === 12, "火花线固定 12 格");

	// 解析后的角色分层模型、思考强度与详细缓存 token 应在详情页展示。
	const modelSnap = buildViewSnapshot(
		{
			...source,
			resolveMemberModel: (m) => (m.name === "m1" ? { model: "openai/gpt-5-pro", thinkingLevel: "xhigh" } : {}),
		},
		feed,
		{
			inMode: true,
			bossCost: 0.4,
			bossTokens: 20_000,
			bossUsage: { input: 5000, output: 2000, cacheRead: 12000, cacheWrite: 1000, total: 20000 },
			now: 10_550,
		},
	);
	const m1Detail = renderViewLines(modelSnap, wideLayout, palette, {
		now: 10_550, selectedId: "m1", detailId: "m1", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	assert(m1Detail.includes("openai/gpt-5-pro") && m1Detail.includes("思考强度：xhigh"), `成员详情应显示配置模型与思考强度：${m1Detail}`);
	const bossDetail = renderViewLines(modelSnap, wideLayout, palette, {
		now: 10_550, selectedId: "boss", detailId: "boss", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	assert(bossDetail.includes("cacheR 12k") && bossDetail.includes("cache 67%"), `boss 详情应显示完整 token 与缓存命中率：${bossDetail}`);

	// 等待弱提示保留，底栏已移除旧的空格连线叠加层，转由 k 面板四页签树形视图承载。
	const linkFeed = new ViewFeed();
	linkFeed.onBossWait(20_000, 10_000);
	const linkStatuses = new Map([
		["m1", { name: "m1", state: "waiting", lastEventAt: 10_000, runStartedAt: 9_000 }],
		["w1_1", { name: "w1_1", state: "running", lastEventAt: 10_000, runStartedAt: 9_500, taskId: "T-1" }],
	]);
	const linkSource = makeSnapshotSource(team, {
		statuses: linkStatuses,
		pendingTasks: new Map([
			["T-0", { target: "m1", text: "统筹前端重构" }],
			["T-1", { target: "w1_1", text: "开发登录表单", assigner: "m1" }],
		]),
	});
	const linkSnap = buildViewSnapshot(linkSource, linkFeed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	assert(linkSnap.waitingLinks.some((l) => l.from === "boss" && l.to === "m1"), "等待依赖应包含 boss → m1");
	assert(linkSnap.waitingLinks.some((l) => l.from === "m1" && l.to === "w1_1"), "等待依赖应包含 m1 → w1_1");
	assert(linkSnap.assignLinks.some((l) => l.from === "m1" && l.to === "w1_1"), "派活依赖应包含 m1 → w1_1");
	const linkLayout = computeLayout(linkSnap, 130, 38, { page: 0, scrollY: 0, timelineMode: "compact" });
	const nonePlain = renderViewLines(linkSnap, linkLayout, palette, {
		now: 10_500, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	assert(nonePlain.includes("等 部长1") && nonePlain.includes("等 员工1-1"), "默认模式下等待节点应弱提示在等谁");
	assert(!nonePlain.includes("空格 连线") && !nonePlain.includes("p 计划(") && !nonePlain.includes("…─╯"), `底栏不应再含旧空格连线提示且不截断：${nonePlain.split("\n").at(-1)}`);

	// 性能校验：31 人 + 6 条活跃箭头连续渲染 20 帧，均值应远低于 15ms。
	const t0 = performance.now();
	for (let i = 0; i < 20; i++) {
		renderViewLines(snap, wideLayout, palette, {
			now: 10_550 + i * 50,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows,
		});
	}
	const avgMs = (performance.now() - t0) / 20;
	assert(avgMs < 20, `30人团队单帧渲染过慢：${avgMs.toFixed(2)}ms`);
});

await check("view/controller：/steward view 命令入口、快捷键、弹窗自动收起恢复与配置解析", async () => {
	// 1. 子命令解析调用 openView。
	let opened = false;
	await runStewardCommand("view", {
		runtime: { members: () => [] },
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: "/tmp", ui: { notify() {}, confirm: async () => false } },
		resetAll() {},
		reviewPendingHire: async () => {},
		openView() {
			opened = true;
		},
	});
	assert(opened, "/steward view 应触发 openView");

	// 2. 弹窗守卫：打开视图 → withDialogGuard 自动 suspend → 弹窗结束后自动 resume。
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const source = makeSnapshotSource(team);
	let customOpens = 0;
	let activeDone;
	let activeComp;
	const fakeTui = { terminal: { rows: 28, columns: 100 }, requestRender() {} };
	const fakeCtx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify() {},
			custom(factory) {
				customOpens += 1;
				return new Promise((resolve) => {
					activeDone = resolve;
					activeComp = factory(fakeTui, fakeTheme("dark"), {}, () => resolve(undefined));
				});
			},
		},
	};
	const ctrl = new StewardViewController(feed, {
		getCtx: () => fakeCtx,
		getSource: () => source,
		isInMode: () => true,
		getBossUsage: () => ({ cost: 0, tokens: 0 }),
		getViewConfig: () => ({ motion: "on", ascii: false }),
	});
	const unreg = dialogMod.registerDialogGuard({
		before: () => ctrl.suspend(),
		after: () => ctrl.resume(),
	});
	try {
		assert(ctrl.open() && customOpens === 1 && ctrl.isOpen, "首次 open 应挂载 overlay");
		// 测试组件键盘交互：Tab 选中、Enter 进详情、Esc 退详情、再 Esc 关闭。
		assert(activeComp instanceof StewardViewComponent, "应返回 StewardViewComponent 实例");
		const lines = activeComp.render(100);
		assert(lines.length === 28, "render 应输出终端高度行数");
		activeComp.handleInput("\t");
		assert(feed.prefs.selectedId === "boss", "首次 Tab 应选中 boss");
		// 空格不再触发已删除的连线模式；k 面板 1/2/3/4 切四个树形页签。
		activeComp.handleInput(" ");
		activeComp.handleInput("k");
		const tasksScreen = activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n");
		assert(tasksScreen.includes("[1] 任务树") && tasksScreen.includes("[2] 等待树") && tasksScreen.includes("[4] 历史树"), `k 面板应含 4 个页签：\n${tasksScreen}`);
		activeComp.handleInput("2");
		assert(activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("当前没有处于等待态的角色"), "按 2 应切到等待树页签");
		activeComp.handleInput("k");
		// h 键打开帮助浮层（? 不再触发）。
		activeComp.handleInput("?");
		assert(!activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("/steward view 快捷键"), "? 不应再打开帮助");
		activeComp.handleInput("h");
		assert(activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("/steward view 快捷键"), "h 应打开帮助浮层");
		activeComp.handleInput(" "); // 任意键关闭帮助
		activeComp.handleInput("\r");
		activeComp.handleInput("\x1b"); // 退详情
		assert(ctrl.isOpen, "详情内按 Esc 只退回主图，不关闭视图");

		// 模拟审批弹窗期间自动收起，结束后自动重开。
		let sawClosedInDialog = false;
		await dialogMod.withDialogGuard(async () => {
			await Promise.resolve();
			sawClosedInDialog = activeDone !== undefined;
		});
		await new Promise((r) => setTimeout(r, 10));
		assert(sawClosedInDialog && customOpens === 2 && ctrl.isOpen, `弹窗结束后应自动恢复视图（opens=${customOpens}）`);

		ctrl.close();
		await new Promise((r) => setTimeout(r, 10));
		assert(!ctrl.isOpen, "close() 应彻底关闭视图");
	} finally {
		unreg();
		ctrl.close();
	}

	// 3. view 配置合并（全局 + 项目覆盖）。
	const { paths, dir } = freshProject("view-config");
	const globalCfg = join(dir, "global-config.json");
	writeFileSync(globalCfg, JSON.stringify({ view: { motion: "off", ascii: true } }), "utf8");
	writeFileSync(paths.config, JSON.stringify({ view: { ascii: false } }), "utf8");
	const cfg = loadConfig(paths, globalCfg);
	assert(cfg.view?.motion === "off" && cfg.view?.ascii === false, "项目配置应按字段覆盖全局 view 配置");
});

await check("view/controller：团队数据读失败出可读错误行、数据恢复后自动恢复正常画面", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const base = makeSnapshotSource(team);
	let broken = true;
	const source = {
		...base,
		handoverCounts: () => {
			if (broken) throw new Error("loadHandover failed: /home/someone/secret/handover.json 解析失败");
			return new Map();
		},
	};
	let closed = 0;
	const comp = new StewardViewComponent(
		{ terminal: { rows: 28, columns: 100 }, requestRender() {} },
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: true }),
		},
		[],
		() => {
			closed += 1;
		},
	);
	try {
		// 冷启动即失败：旧实现会把异常冒到 pi-tui 定时渲染（宿主退出），这里必须返回整屏错误行。
		const errLines = comp.render(100);
		assert(errLines.length === 28, `读失败时仍应输出终端高度行数，实际 ${errLines.length}`);
		const errText = stripTerminalSequences(errLines.join("\n"));
		assert(errText.includes("读取团队数据失败") && errText.includes("loadHandover failed"), `应展示可读错误原因：${errText}`);
		// 保留原始 message（含路径）供排障，只要求不夹堆栈、不夹控制字符。
		assert(errText.includes("/home/someone/secret/handover.json"), "错误行应保留原始 message 供排障");
		assert(!/\bat\s/.test(errText) && !/\n\s*at\s/.test(errText), "错误行不得包含堆栈");

		// 数据修好后无需重开窗口，下一次渲染自动恢复为正常画面。
		broken = false;
		const okText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(!okText.includes("读取团队数据失败"), "数据恢复后不应继续粘住错误画面");
		assert(okText.includes("前端部"), `数据恢复后应渲染正常画面：${okText.slice(0, 200)}`);

		// 错误态下窗口仍可关闭。
		broken = true;
		comp.render(100);
		comp.handleInput("\x1b");
		assert(closed === 1, "错误画面下按 Esc 仍应能关闭视图");
	} finally {
		comp.dispose();
	}
});

await check("view/controller：错误画面按 500/1000/2000ms 限频重试、无输入自动恢复、关闭即撤定时器", () => {
	const clock = useMockTimers();
	const feed = new ViewFeed();
	const base = makeSnapshotSource(makeTeamFixture(1, 2));
	let broken = true;
	let failedReads = 0;
	const source = {
		...base,
		handoverCounts: () => {
			if (broken) {
				failedReads += 1;
				throw new Error("loadHandover failed: handover.json 解析失败");
			}
			return new Map();
		},
	};
	let frames = 0;
	let lastText = "";
	let comp;
	comp = new StewardViewComponent(
		{
			terminal: { rows: 28, columns: 100 },
			requestRender() {
				frames += 1;
				lastText = stripTerminalSequences(comp.render(100).join("\n"));
			},
		},
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: true }),
		},
		[],
		() => {},
	);
	try {
		// 1. 冷启动失败：可读错误行 + 只挂一个 500ms 重试（不是同步递归渲染）。
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(errText.includes("读取团队数据失败"), `初始失败应出错误画面：${errText.slice(0, 120)}`);
		assert(frames === 0 && failedReads === 1, `首次失败只应读盘一次、不递归渲染：frames=${frames} reads=${failedReads}`);
		assert(clock.scheduled.length === 1 && clock.scheduled[0].ms === 500, `首次重试应在 500ms：${JSON.stringify(clock.scheduled)}`);

		// 2. 持续故障：间隔精确按 500 → 1000 → 2000 → 2000 翻倍限频，500ms 前不得重试。
		clock.tick(499);
		assert(frames === 0, `500ms 前不得重试，实际已渲染 ${frames} 次`);
		clock.tick(1);
		assert(frames === 1 && failedReads === 2 && lastText.includes("读取团队数据失败"), "500ms 应重试一次并保持错误画面");
		assert(clock.scheduled[1]?.ms === 1000, `第二次重试应拉长到 1000ms：${JSON.stringify(clock.scheduled)}`);
		clock.tick(1000);
		assert(frames === 2 && failedReads === 3, `1000ms 后应再次重试：frames=${frames}`);
		assert(clock.scheduled[2]?.ms === 2000, `第三次重试应拉长到 2000ms：${JSON.stringify(clock.scheduled)}`);
		clock.tick(2000);
		assert(frames === 3 && failedReads === 4, `2000ms 后应再次重试：frames=${frames}`);
		clock.tick(2000);
		assert(frames === 4 && failedReads === 5, `持续故障恒定 2000ms 上限：frames=${frames}`);
		assert(clock.scheduled[3]?.ms === 2000 && clock.scheduled[4]?.ms === 2000, `上限后间隔应恒为 2000ms：${JSON.stringify(clock.scheduled)}`);

		// 3. 数据恢复：不按任何键、不发任何事件，下一次重试把画面自动带回正常视图。
		broken = false;
		clock.tick(2000);
		assert(frames === 5, `恢复后应再重试一帧：frames=${frames}`);
		assert(!lastText.includes("读取团队数据失败") && lastText.includes("前端部"), `自动恢复后应渲染正常画面：${lastText.slice(0, 200)}`);

		// 4. 恢复后再次失败：间隔从 500ms 重新起算，而不是沿用 2000ms。
		broken = true;
		const refailText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(refailText.includes("读取团队数据失败"), "恢复后再次失败应重新出错误画面");
		assert(clock.scheduled.at(-1).ms === 500, `再次失败应从 500ms 起算：${JSON.stringify(clock.scheduled)}`);
		clock.tick(499);
		assert(frames === 5, `再次失败后 500ms 前不得重试：frames=${frames}`);
		clock.tick(1);
		assert(frames === 6 && clock.scheduled.at(-1).ms === 1000, `500ms 重试后下一间应为 1000ms：frames=${frames}`);

		// 5. 错误态定时器仍挂着就 dispose：应清掉该句柄，推进时钟不再新帧。
		const pending = clock.scheduled.at(-1).handle;
		const framesBeforeDispose = frames;
		comp.dispose();
		assert(clock.cleared.includes(pending), "dispose 应清掉挂着的错误重试定时器");
		clock.tick(5000);
		assert(frames === framesBeforeDispose, `dispose 后推进时钟不应再渲染：${frames - framesBeforeDispose} 次`);
	} finally {
		comp.dispose();
		clock.restore();
	}
});

await check("view/runtime：onViz 埋点覆盖入职、笔记、暂离、召回与系统消息", async () => {
	const { dir } = freshProject("view-runtime-viz");
	const events = [];
	const feed = new ViewFeed();
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss() {},
		onViz: (event) => {
			events.push(event);
			feed.ingestVizEvent(event, (id) => runtime.codenameOf(id));
		},
	});
	runtime.start();
	try {
		await hireApproved(runtime, [{ name: "w1", codename: "小王", role: "worker", department: "" }]);
		assert(events.some((e) => e.kind === "roster_event" && e.action === "hired" && e.names.includes("w1")), "hire 应发 roster_event(hired)");

		runtime.writeNotes("w1", "先看 src/index.ts 再改");
		assert(events.some((e) => e.kind === "message" && e.messageKind === "note" && e.from === "boss" && e.to === "w1"), "writeNotes 应发 note 消息");

		await runtime.fire(["w1"]);
		assert(events.some((e) => e.kind === "roster_event" && e.action === "fired" && e.names.includes("w1")), "fire 应发 roster_event(fired)");

		await runtime.recall("w1");
		assert(events.some((e) => e.kind === "roster_event" && e.action === "recalled" && e.names.includes("w1")), "recall 应发 roster_event(recalled)");

		const rosterTimeline = feed.allMessages().filter((m) => m.kind === "roster");
		assert(rosterTimeline.length === 3, `雇佣/解雇/召回都应记入时间线，实际 ${rosterTimeline.length}`);
		assert(
			rosterTimeline[0].ok === true && rosterTimeline[0].summary.includes("雇佣入册") && rosterTimeline[0].summary.includes("小王"),
			`时间线应记录雇佣：${rosterTimeline[0]?.summary}`,
		);
		assert(
			rosterTimeline[1].ok === false && rosterTimeline[1].summary.includes("解雇暂离") && rosterTimeline[1].summary.includes("小王"),
			`时间线应记录解雇：${rosterTimeline[1]?.summary}`,
		);
		assert(
			rosterTimeline[2].ok === true && rosterTimeline[2].summary.includes("召回入册") && rosterTimeline[2].summary.includes("小王"),
			`时间线应记录召回：${rosterTimeline[2]?.summary}`,
		);

		// finish_task：成员工单结单应发 finish 动画事件并进入时间线。
		runtime.pool.runTask = () => new Promise(() => {});
		const subTask = await runtime.createTask("w1", "完成收尾");
		const stepFinish = await runtime.finishTask("boss", subTask.taskId, { outcome: "done", summary: "验收通过" });
		assert(stepFinish.ok, `成员工单 finishTask 应成功：${stepFinish.message}`);
		assert(
			events.some((e) => e.kind === "message" && e.messageKind === "finish" && e.from === "boss" && e.to === "w1" && e.taskId === subTask.taskId),
			"finish_task 应触发 finish 动画并入时间线",
		);
	} finally {
		await runtime.stopAndWait();
	}
});

await check("view/persistence：流水线持久化到项目 timeline.jsonl，重启恢复历史且不产生假气泡/未读，支持 boss 历史输出恢复", async () => {
	const { paths } = freshProject("view-timeline-persist");
	const feed1 = new ViewFeed();
	feed1.attachTimeline(paths.timeline);
	feed1.pushMessage({ from: "boss", to: "w1", toLabel: "阿岩", kind: "assign", taskId: "t-1", summary: "修复主题切换缓存", ts: 1000 });
	feed1.pushMessage({ from: "w1", fromLabel: "阿岩", to: "boss", kind: "report", taskId: "t-1", summary: "已完成修复并通过单测", ts: 2000 });
	feed1.pushMessage({ from: "boss", to: "w1", toLabel: "阿岩", kind: "finish", taskId: "t-1", summary: "验收结单", ts: 3000 });
	assert(existsSync(paths.timeline), "pushMessage 应落盘到项目 timeline.jsonl");

	// 模拟重启：新建 ViewFeed 挂载同一个 timeline.jsonl。
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	const restored = feed2.allMessages();
	assert(restored.length === 3, `重启后应恢复全部 3 条流水线记录，实际 ${restored.length}`);
	assert(restored[0].kind === "assign" && restored[1].kind === "report" && restored[2].kind === "finish", "消息类型与顺序应保持一致");
	assert(feed2.unreadWhileClosed === 0 && Object.keys(feed2.activeBubbles(3500)).length === 0, "恢复的历史记录不应触发假未读角标或过期气泡");

	// 重启后再追加新消息，ID 必须顺延不撞车且继续落盘。
	const next = feed2.pushMessage({ from: "boss", to: "w1", toLabel: "阿岩", kind: "talk", summary: "干得漂亮", ts: 4000 });
	assert(UUID_RE.test(next.id), `新消息 ID 应为 randomUUID 输出，实际 ${next.id}`);
	assert(!restored.some((one) => one.id === next.id), `新消息 ID 不得与已恢复的历史记录撞车：${next.id}`);
	assert(readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/).length === 4, "新消息应继续追加落盘");

	// boss 历史输出从 session entries 恢复且不还原工具参数（M13）。
	feed2.hydrateBossFromEntries([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "第一段调研结论\n准备拆活给阿岩" },
					{ type: "toolCall", name: "bash", arguments: { command: "export SECRET=top-secret" } },
					{ type: "toolCall", name: "create_task", arguments: { target: "w1", task: "修复缓存" } },
				],
			},
		},
	]);
	const bossSnap = feed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	assert(
		bossSnap.recent.includes("第一段调研结论")
		&& bossSnap.recent.includes("▸ bash")
		&& bossSnap.recent.includes("▸ create_task → w1: 修复缓存"),
		`boss 历史输出应恢复文字、脱敏 shell 工具名与安全协作工具参数：${JSON.stringify(bossSnap.recent)}`,
	);
	assert(!bossSnap.recent.join("\n").includes("top-secret"), "boss 历史工具参数不得被还原");

	// clearHistory 应清空内存历史。
	feed2.clearHistory();
	assert(feed2.allMessages().length === 0 && feed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).recent.length === 0, "clearHistory 应清空流水线与 boss 日志");

	// boss 与成员用量跨 reload / 新会话持续累计且不重复计数。
	const usageProj = freshProject("view-usage-persist");
	const rt1 = new StewardRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	const firstSync = rt1.syncBossUsage("sess-1", {
		usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, total: 3500 },
		cost: 0.05,
	});
	assert(firstSync?.usage.total === 3500 && firstSync.cost === 0.05, "首次同步应记录 boss 用量");
	// 同会话 reload 后再次同步同样数据不重复累加。
	const rt2 = new StewardRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	const reloadSync = rt2.syncBossUsage("sess-1", {
		usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, total: 3500 },
		cost: 0.05,
	});
	assert(reloadSync?.usage.total === 3500 && reloadSync.cost === 0.05, "同会话 reload 不得重复计数");
	// 切到新会话后，在历史累计基础上继续累加。
	const newSessSync = rt2.syncBossUsage("sess-2", {
		usage: { input: 400, output: 100, cacheRead: 500, cacheWrite: 0, total: 1000 },
		cost: 0.02,
	});
	assert(newSessSync?.usage.total === 4500 && Math.abs(newSessSync.cost - 0.07) < 1e-9, `新会话应接着累计：${JSON.stringify(newSessSync)}`);
	// 空会话统计时仍保留已持久化累计。
	const emptySync = rt2.syncBossUsage("sess-3", undefined);
	assert(emptySync?.usage.total === 4500, "空会话时仍应保留已落盘累计用量");

	// boss 与成员运行时间持久化：reload / pause / 重启后当前任务续计 + 详情页展示累计活跃时长。
	const timingFeed1 = new ViewFeed();
	timingFeed1.onBossTurnStart(100_000);
	const flushedBoss = timingFeed1.flushBossTiming(175_000);
	assert(flushedBoss.totalActiveMs === 75_000 && flushedBoss.priorRunMs === 75_000, `flushBossTiming 应结算已跑 75s：${JSON.stringify(flushedBoss)}`);
	rt2.persistBossTiming(flushedBoss);
	const rt3 = new StewardRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	assert(rt3.bossTiming().totalActiveMs === 75_000 && rt3.bossTiming().lastEventAt === 175_000, "boss 累计活跃时长与时间戳应跨重启留存");
	const timingFeed2 = new ViewFeed();
	timingFeed2.hydrateBossTiming(flushedBoss);
	timingFeed2.onBossTurnStart(200_000);
	const bossSnap2 = timingFeed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	assert(bossSnap2.priorRunMs === 75_000 && bossSnap2.totalActiveMs === 75_000, "reload 后 boss 应保留续计 priorRunMs 与累计 totalActiveMs");

	// 成员状态追踪器：运行 → 暂停/重启 → 恢复续计 + 累计活跃落盘。
	// 整段固定时钟，时长按精确值比对（不靠真实时钟抖动的下限兜底）。
	const realNow = Date.now;
	const NOW = 1_796_200_000_000;
	// 固定时钟只设一次，推进时间靠改 `now`，不再重赋值 `Date.now`（避免污染其它 check）。
	let now = NOW;
	Date.now = () => now;
	try {
		const durProj = freshProject("view-duration-persist");
		hireMembers(durProj.team, durProj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(durProj.paths, durProj.team);
		const st1 = new statusModule.StatusTracker(durProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const started = st1.begin("w1", "T-9");
		started.runStartedAt = NOW - 90_000;
		st1.flushActiveDurations(NOW);
		const st2 = new statusModule.StatusTracker(durProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		st2.hydrate();
		const hydrated = st2.get("w1");
		assert(hydrated?.priorRunMs === 90_000 && hydrated?.totalActiveMs === 90_000, `重启后应精确保留已跑 90s：${JSON.stringify(hydrated)}`);
		const resumed = st2.begin("w1", "T-9", { resuming: true });
		assert(resumed.priorRunMs === 90_000 && resumed.totalActiveMs === 90_000, "续跑原任务时应接着已跑时长继续计时");
		st2.finish("w1", undefined, true);
		const finished = st2.get("w1");
		assert(!finished?.priorRunMs && finished?.totalActiveMs === 90_000, "任务完工后清零 priorRunMs 但保留累计 totalActiveMs");

		// 关闸结算：一场景一独立项目 + 固定时钟，精确核对「关闸后」与「重启后」的值都等于这一段。
		// 必须独立项目：`stop()` 不改 `state`（仍 running），同项目再 hydrate 会把上一轮的 90s 继承进来，让下限断言假绿。
		const stopSegmentMs = 90_000;
		for (const [label, close] of [
			["stop", (rt) => Promise.resolve(rt.stop())],
			["stopAndWait", (rt) => rt.stopAndWait()],
		]) {
			const proj = freshProject(`view-stop-flush-${label}`);
			hireMembers(proj.team, proj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
			saveTeam(proj.paths, proj.team);
			const rt = new StewardRuntime({ cwd: proj.dir, deliverToBoss() {} });
			const segment = rt.tracker.begin("w1", `T-${label}`);
			segment.runStartedAt = NOW - stopSegmentMs;
			await close(rt);
			const settled = getStatus(proj.paths, "w1");
			assert(settled?.priorRunMs === stopSegmentMs, `${label}() 结算后 priorRunMs 应精确等于本段 ${stopSegmentMs}：${JSON.stringify(settled)}`);
			assert(settled?.totalActiveMs === stopSegmentMs, `${label}() 结算后 totalActiveMs 应精确等于本段 ${stopSegmentMs}：${JSON.stringify(settled)}`);
			assert(settled?.runStartedAt === undefined, `${label}() 结算后必须删掉 runStartedAt，实际 ${JSON.stringify(settled)}`);
			assert(settled?.state === "running" && settled?.taskId === `T-${label}`, `${label}() 结算只动时长字段，不得改写成员的语义状态`);
			// 重启空窗不计：结算后把时钟推 10 分钟再 hydrate，值仍必须等于结算值（不翻倍、不加空窗）。
			now += 600_000;
			const restarted = new statusModule.StatusTracker(proj.paths, DEFAULT_CONFIG, () => {}, () => {});
			restarted.hydrate();
			const after = restarted.get("w1");
			assert(after?.totalActiveMs === stopSegmentMs, `${label}() 重启后 totalActiveMs 必须仍是结算值，实际 ${JSON.stringify(after)}`);
			assert(after?.priorRunMs === stopSegmentMs, `${label}() 重启后 priorRunMs 必须仍是结算值，实际 ${JSON.stringify(after)}`);
			assert(after?.state === "interrupted" && after?.note === "上一轮中断（进程重启，无法对账）", `${label}() 重启后 running 应折成 interrupted，实际 ${JSON.stringify(after)}`);
			now -= 600_000;
		}
		// 直接 flush 对照：同一段时长，两条路径必须给出同一个精确值。
		const flushProj = freshProject("view-stop-flush-direct");
		hireMembers(flushProj.team, flushProj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(flushProj.paths, flushProj.team);
		const flushCtrl = new statusModule.StatusTracker(flushProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const flushSegment = flushCtrl.begin("w1", "T-direct");
		flushSegment.runStartedAt = NOW - stopSegmentMs;
		flushCtrl.flushActiveDurations(NOW);
		const flushDisk = getStatus(flushProj.paths, "w1");
		assert(flushDisk?.priorRunMs === stopSegmentMs && flushDisk?.totalActiveMs === stopSegmentMs, `直接 flush 的对照值应精确等于本段：${JSON.stringify(flushDisk)}`);
		// 已暂停对照：关闸只核原时长与语义状态不变，不核任何增量。
		const pausedProj = freshProject("view-stop-flush-paused");
		hireMembers(pausedProj.team, pausedProj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(pausedProj.paths, pausedProj.team);
		const pausedRt = new StewardRuntime({ cwd: pausedProj.dir, deliverToBoss() {} });
		const pausedSegment = pausedRt.tracker.begin("w1", "T-paused");
		pausedSegment.runStartedAt = NOW - 45_000;
		pausedRt.tracker.markPaused("w1", "T-paused");
		const pausedAtPause = getStatus(pausedProj.paths, "w1");
		assert(pausedAtPause?.totalActiveMs === 45_000 && pausedAtPause?.priorRunMs === 45_000, `markPaused 应结算 45s 并保留 prior：${JSON.stringify(pausedAtPause)}`);
		pausedRt.stop();
		const pausedDisk = getStatus(pausedProj.paths, "w1");
		assert(pausedDisk?.state === "interrupted", `interrupted 成员关闸后必须仍是 interrupted，实际 ${JSON.stringify(pausedDisk)}`);
		assert(pausedDisk?.note === "已暂停（等待 resume 恢复）", `interrupted 成员的暂停备注必须原样保留，实际 ${JSON.stringify(pausedDisk)}`);
		assert(pausedDisk?.taskId === "T-paused", `interrupted 成员的 taskId 必须原样保留，实际 ${JSON.stringify(pausedDisk)}`);
		assert(pausedDisk?.totalActiveMs === 45_000 && pausedDisk?.priorRunMs === 45_000, `interrupted 成员关闸后时长必须原值不变（不得再结算）：${JSON.stringify(pausedDisk)}`);
	} finally {
		Date.now = realNow;
	}
});

await check("view/hydrate-member：重启从成员 session jsonl 恢复最近输出与预览，同时严守 status json 脱敏（M13）", () => {
	const { paths, team } = freshProject("view-member-hydrate");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "core" }]);
	saveTeam(paths, team);

	// 写入一份真实格式的成员 session jsonl（含多行正文与带敏感参数的 toolCall）。
	mkdirSync(paths.sessions, { recursive: true });
	const sessPath = team.members.w1.sessionFile;
	writeFileSync(
		sessPath,
		[
			JSON.stringify({ type: "session", version: 3, id: "s1", cwd: paths.projectRoot }),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "正在检查缓存逻辑" },
						{ type: "toolCall", name: "bash", arguments: { command: "export TOKEN=sk-secret-999 && pnpm unit" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "结论：已修好 palette 缓存\n验证：216 条单测通过" }],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);

	// 模拟上一轮进程在 running 时退出后重启 hydrate。
	const tracker1 = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker1.begin("w1", "t-prev");

	const tracker2 = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker2.hydrate();
	const restored = tracker2.get("w1");
	assert(restored?.state === "interrupted", "重启后无法对账的 running 仍标成 interrupted（M3）");
	assert(
		restored?.recent?.includes("正在检查缓存逻辑")
		&& restored.recent.includes("▸ bash")
		&& restored.recent.includes("结论：已修好 palette 缓存"),
		`重启后内存态应恢复成员历史输出与工具名：${JSON.stringify(restored?.recent)}`,
	);
	assert(!restored.recent.join("\n").includes("sk-secret-999"), "恢复的历史输出不得泄漏工具参数密钥（M13）");
	assert(restored.preview?.text?.includes("已修好 palette 缓存"), `重启后应恢复单行预览供面板和卡片展示：${JSON.stringify(restored.preview)}`);

	// 磁盘上的 status/w1.json 依然严格脱敏（不写 recent / preview / lastText / currentTool）。
	const diskStatus = JSON.parse(readFileSync(join(paths.status, "w1.json"), "utf8"));
	assert(
		diskStatus.recent === undefined && diskStatus.preview === undefined && diskStatus.lastText === undefined && diskStatus.currentTool === undefined,
		`status json 必须保持 M13 脱敏：${JSON.stringify(diskStatus)}`,
	);
});

await check("view/tasks-persistence：在途任务与结单/停止历史跨重启留存并保留派活流向", async () => {
	const { dir, paths } = freshProject("view-tasks-persist");
	const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-tasks-1", deliverToBoss: () => {} });
	rt1.pool.insert = async () => "";
	rt1.pool.say = async () => {};
	rt1.pool.abort = async () => {};
	rt1.pool.runTask = async () => ({ status: "done", text: "任务交付内容" });

	hireMembers(rt1.team, paths, [
		{ name: "m1", codename: "承远", role: "manager", department: "core" },
		{ name: "w1", codename: "小满", role: "worker", department: "core" },
	]);
	saveTeam(paths, rt1.team);
	rt1.reload();
	rt1.setTask("任务追踪持久化回归");

	try {
		rt1.start();
		// 1) m1 → w1 派发并等待回执，完成验收结单（done）。
		const tDone = await rt1.createTask("w1", "修复任务历史记录", "m1");
		await rt1.taskPromises.get(tDone.taskId);
		const finDone = await rt1.finishTask("m1", tDone.taskId, { outcome: "done", summary: "小满已完成修改" });
		assert(finDone.ok, `m1 验收结单应成功：${finDone.message}`);

		// 2) boss → m1 派发并保持在途，再造一个已入账但未结单的任务验证手动 stopWork 落盘历史。
		let holdM1;
		const gate = new Promise((r) => {
			holdM1 = r;
		});
		rt1.pool.runTask = async (member) => {
			if (member === "m1") {
				await gate;
				return { status: "done", text: "统筹完毕" };
			}
			return { status: "done", text: "ok" };
		};
		const tInFlight = await rt1.createTask("m1", "统筹前端测试", "boss");
		await new Promise((r) => setTimeout(r, 20));
		const liveList = rt1.inFlightTasks();
		const liveM1 = liveList.find((item) => item.taskId === tInFlight.taskId);
		assert(
			liveM1 && liveM1.assigner === "boss" && liveM1.assignerLabel === "boss" && liveM1.target === "m1" && liveM1.targetLabel === "承远",
			`在途任务应准确记录派活人 → 执行人：${JSON.stringify(liveM1)}`,
		);

		// 3) 模拟进程重启：关掉 rt1 并用同一项目目录重启 rt2，核对在途与历史均保留在本地。
		holdM1();
		await rt1.taskPromises.get(tInFlight.taskId);
		await rt1.stopAndWait();

		const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-tasks-2", deliverToBoss: () => {} });
		rt2.pool.insert = async () => "";
		rt2.pool.say = async () => {};
		rt2.pool.abort = async () => {};
		try {
			rt2.start();
			const afterRestartInFlight = rt2.inFlightTasks();
			assert(
				afterRestartInFlight.some((t) => t.taskId === tInFlight.taskId && t.assigner === "boss" && t.target === "m1"),
				`重启后在途/待验收任务仍应从 tasks.json 恢复：${JSON.stringify(afterRestartInFlight)}`,
			);

			const history = rt2.taskHistory();
			const doneHist = history.find((h) => h.taskId === tDone.taskId);
			assert(
				doneHist &&
					doneHist.assigner === "m1" &&
					doneHist.assignerLabel === "承远" &&
					doneHist.target === "w1" &&
					doneHist.targetLabel === "小满" &&
					doneHist.outcome === "done" &&
					doneHist.summary === "小满已完成修改",
				`重启后应从 task-history.jsonl 读回完整历史：${JSON.stringify(doneHist)}`,
			);

			// 验证手动 stopWork 也会将正在运行（active）的任务计入 stopped 历史。
			let holdM1Stop;
			const gate2 = new Promise((r) => {
				holdM1Stop = r;
			});
			rt2.pool.abort = async () => {
				holdM1Stop?.();
			};
			rt2.pool.runTask = async () => {
				await gate2;
				return { status: "failed", text: "", error: "aborted" };
			};
			const tStopped = await rt2.createTask("m1", "巡检日志目录", "boss");
			await new Promise((r) => setTimeout(r, 20));
			const stopRes = await rt2.stopWork("m1");
			assert(stopRes.ok, `stopWork 应成功：${stopRes.message}`);
			const stoppedHist = rt2.taskHistory().find((h) => h.taskId === tStopped.taskId);
			assert(
				stoppedHist && stoppedHist.outcome === "stopped" && stoppedHist.assignerLabel === "boss" && stoppedHist.targetLabel === "承远",
				`stopWork 停止的任务应落盘为 stopped 历史：${JSON.stringify(stoppedHist)}`,
			);
		} finally {
			await rt2.stopAndWait();
		}
	} finally {
		await rt1.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("view/snapshot-frame：正常入口每帧只加载一次工作树映射且下一帧分支可见", async () => {
	const { dir, paths } = freshProject("view-snapshot-worktree-once");
	const team = makeTeamFixture(1, 2);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-view-snapshot-frame", deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
	const activeTask = "t-frame-worktree";
	let loads = 0;
	let branch = `steward/${activeTask}`;
	let realWorktreeList;
	try {
		rt.reload();
		// 进入正常视图入口前写入一条在途任务；分支故意不写进账本，强制快照回查工作树映射。
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(activeTask, {
				taskId: activeTask,
				target: "w1_1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "验证帧内工作树快照",
				state: "active",
				createdAt: 1,
			});
			markDirty();
		});

		realWorktreeList = rt.worktrees.worktreeList.bind(rt.worktrees);
		// 只替身索引读取本身：每次真实快照入口应只经过这里一次；下一帧必须能读回新分支。
		rt.worktrees.worktreeList = () => {
			loads += 1;
			return [{ taskId: activeTask, branch }];
		};
		const statuses = new Map([["w1_1", { state: "running", taskId: activeTask }]]);
		const source = {
			...makeSnapshotSource(team),
			statuses: () => statuses,
			worktreeBranches: () => new Map(rt.worktreeList().map((rec) => [rec.taskId, rec.branch])),
			inFlightTasks: (worktreeBranches) => rt.inFlightTasks(worktreeBranches),
			pendingTasks: () => new Map(),
			reload: () => rt.reload(),
		};
		const feed = new ViewFeed();
		const snapshotCtx = { inMode: true, bossCost: 0, bossTokens: 0, now: 1 };
		const memberOf = (snapshot) => snapshot.departments.flatMap((dept) => dept.members).find((member) => member.name === "w1_1");

		const first = buildViewSnapshot(source, feed, snapshotCtx);
		assert(loads === 1, `同一帧应只加载一次工作树映射，实际 ${loads} 次`);
		assert(memberOf(first)?.worktreeBranch === branch, `成员卡应共享帧内工作树分支：${JSON.stringify(memberOf(first))}`);
		assert(first.tasks.find((task) => task.taskId === activeTask)?.worktreeBranch === branch, `在途任务应共享帧内工作树分支：${JSON.stringify(first.tasks)}`);

		branch = `steward/${activeTask}-next`;
		loads = 0;
		const second = buildViewSnapshot(source, feed, { ...snapshotCtx, now: 2 });
		assert(loads === 1, `下一帧应重新加载一次工作树映射，实际 ${loads} 次`);
		assert(memberOf(second)?.worktreeBranch === branch, `下一帧成员卡应看到新分支：${JSON.stringify(memberOf(second))}`);
		assert(second.tasks.find((task) => task.taskId === activeTask)?.worktreeBranch === branch, `下一帧在途任务应看到新分支：${JSON.stringify(second.tasks)}`);
	} finally {
		if (realWorktreeList) rt.worktrees.worktreeList = realWorktreeList;
		await rt.stopAndWait();
	}
});

await check("view/tasks-panel：k 键任务面板展示在途与历史、切换标签、详情查看与全尺寸渲染约束", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	team.members.m1.codename = "承远";
	team.members.w1_1.codename = "小满";
	const now = 50_000;
	const source = {
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-run-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "承远",
				department: "dept1",
				state: "active",
				text: "核查模块 A 的边界情况并补充测试",
				createdAt: 40_000,
				startedAt: 42_000,
				worktreeBranch: "steward/t-run-1",
			},
			{
				taskId: "t-wait-2",
				assigner: "m1",
				assignerLabel: "承远",
				target: "w1_1",
				targetLabel: "小满",
				department: "dept1",
				state: "pending_review",
				text: "提交登录表单样式修复",
				createdAt: 35_000,
				reportedDone: true,
				lastReportText: "已修好按钮对齐",
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-hist-9",
				assigner: "m1",
				assignerLabel: "承远",
				target: "w1_1",
				targetLabel: "小满",
				department: "dept1",
				text: "重构主题配色逻辑",
				outcome: "done",
				createdAt: 10_000,
				finishedAt: 25_000,
				durationMs: 15_000,
				closedBy: "m1",
				closedByLabel: "承远",
				summary: "颜色校验全部通过",
			},
		],
	};

	const snapshot = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now });
	assert(snapshot.tasks.length === 2 && snapshot.taskHistory.length === 1, "快照应携带在途与历史任务");

	// 全尺寸渲染不越界（wide / standard / compact / list），涵盖列表态与详情态。
	const palette = createPalette(fakeTheme("dark"), false);
	for (const [label, w, h] of [["wide", 130, 38], ["standard", 100, 30], ["compact", 70, 22], ["list", 46, 16]]) {
		const layout = computeLayout(snapshot, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		for (const state of [
			{
				now, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
				tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: false,
				filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
			},
			{
				now, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
				tasksOpen: true, tasksTab: "history", tasksCursor: 0, tasksDetailOpen: true, tasksDetailScroll: 0,
				filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
			},
		]) {
			const lines = renderViewLines(snapshot, layout, palette, state);
			assert(lines.length === h, `${label} 任务面板行数应严格等于 ${h}，实际 ${lines.length}`);
			for (let i = 0; i < lines.length; i++) {
				assert(visibleWidth(lines[i]) === w, `${label} 任务面板第 ${i} 行宽度应为 ${w}，实际 ${visibleWidth(lines[i])}`);
			}
		}
	}

	// StewardViewComponent 交互闭环：k 打开 → 看在途流向 → Tab 切历史 → Enter 进详情 → Esc 逐层返回。
	let closed = false;
	const fakeTui = { terminal: { rows: 32, columns: 110 }, requestRender() {} };
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		{
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false }),
		},
		[],
		() => {
			closed = true;
		},
	);
	try {
		const mainPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(mainPlain.includes("k 任务(2)") && mainPlain.includes("在途 2"), `主图顶/底栏应展示在途任务计数：${mainPlain}`);

		comp.handleInput("k");
		const inflightPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(
			inflightPlain.includes("[1] 任务树 (2)") &&
				inflightPlain.includes("boss → 承远") &&
				inflightPlain.includes("承远 → 小满") &&
				!inflightPlain.includes("t-run-1") &&
				!inflightPlain.includes("t-wait-2"),
			`任务树列表应展示「派活人 → 执行人」中文名，隐藏任务编号：${inflightPlain}`,
		);

		comp.handleInput("\t");
		const waitEmptyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(
			waitEmptyPlain.includes("[2] 等待树 (0)") && waitEmptyPlain.includes("当前没有处于等待态的角色"),
			`Tab 第一次应切到 [2] 等待树页签：\n${waitEmptyPlain}`,
		);

		comp.handleInput("\t");
		const plansEmptyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(
			plansEmptyPlain.includes("[3] 计划 (0)") && plansEmptyPlain.includes("当前没有活跃的执行计划"),
			`Tab 第二次应切到 [3] 计划页签：\n${plansEmptyPlain}`,
		);

		comp.handleInput("\t");
		const historyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(
			historyPlain.includes("[4] 历史树 (1)") &&
				historyPlain.includes("承远 → 小满") &&
				!historyPlain.includes("t-hist-9") &&
				historyPlain.includes("重构主题配色逻辑"),
			`历史树应展示已持久化历史记录且隐藏任务编号：${historyPlain}`,
		);

		comp.handleInput("\r");
		const detailPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(
			detailPlain.includes("任务详情") &&
				detailPlain.includes("派活流向：承远 (m1) → 小满 (w1_1)") &&
				detailPlain.includes("t-hist-9") &&
				detailPlain.includes("重构主题配色逻辑") &&
				detailPlain.includes("颜色校验全部通过"),
			`任务详情页应保留完整流向、编号与摘要：${detailPlain}`,
		);

		comp.handleInput("\x1b"); // 详情 → 任务列表
		comp.handleInput("\x1b"); // 任务列表 → 主图
		assert(!closed, "逐层 Esc 回到主图时不应直接关闭视图");
		const backPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(!backPlain.includes("[1] 任务树 (2)"), "关闭任务面板后应回到主图");

		// p 快捷键直达 [3] 计划页签，再按 p 收回主图
		source.bossActivePlan = () => ({
			taskId: "t-boss-root",
			plan: {
				note: "全局联调阶段",
				steps: [
					{ title: "定义协议", status: "done" },
					{ title: "接入视图页签", status: "in_progress" },
					{ title: "跑通验收", status: "pending" },
				],
				updatedAt: Date.now() - 5000,
			},
		});
		comp.handleInput("p");
		const plansTreePlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(
			plansTreePlain.includes("[3] 计划 (1)") &&
				plansTreePlain.includes("BOSS") &&
				plansTreePlain.includes("1/3 steps") &&
				plansTreePlain.includes("✓ 定义协议") &&
				plansTreePlain.includes("● 接入视图页签") &&
				plansTreePlain.includes("○ 跑通验收"),
			`按 p 应直达 [3] 计划页签并渲染三态步骤树：\n${plansTreePlain}`,
		);
		comp.handleInput("p");
		const closedByP = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		assert(!closedByP.includes("[3] 计划"), "在执行计划页签再按 p 应回到主图");
		assert(closedByP.includes("BOSS [1/3]"), `主图 BOSS 卡片标题应显示 [1/3] 进度角标：\n${closedByP}`);
	} finally {
		comp.dispose();
	}
});

await check("view/replay-bubble：按 r 重放与 timeline 重启恢复保留扩展正文，填满卡片可用行而非提前在 60 列省略", () => {
	const { paths } = freshProject("view-replay-bubble");
	const longBody =
		"已完成根因排查并验证全链路逻辑，先补充第一段核验说明确保超六十列后仍继续保留完整语境，" +
		"【中段核验标记】继续补充第三行与第四行的详细校验记录覆盖边界条件与并发恢复，" +
		"【尾段核验标记】最终全部单测与文档检查全数通过待你验收确认。";
	assert(visibleWidth(longBody) > 220, "构造测试正文应足够长以跨越 60 列并占满 4~5 行宽卡");

	const feed1 = new ViewFeed();
	feed1.attachTimeline(paths.timeline);
	const pushed = feed1.pushMessage({
		from: "w1_1",
		fromLabel: "阿岩",
		to: "boss",
		toLabel: "boss",
		kind: "report",
		taskId: "T-88",
		summary: longBody,
		ts: 1000,
	});
	assert(!pushed.summary.includes("【中段核验标记】"), "短 summary 仍保持 ~60 列紧凑口径");
	assert(pushed.detail?.includes("【尾段核验标记】"), `detail 应完整保留长正文：${pushed.detail}`);

	// 模拟重启恢复 timeline 后触发 r 键重放。
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	const restored = feed2.allMessages();
	assert(restored.length === 1 && restored[0].detail?.includes("【尾段核验标记】"), "重启从 timeline.jsonl 恢复时应保留 detail");

	const source = makeSnapshotSource(makeTeamFixture(1, 2));
	const fakeTui = { terminal: { rows: 40, columns: 140 }, requestRender() {} };
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed2,
		{
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0.2, tokens: 8000 }),
			getViewConfig: () => ({ motion: "off", ascii: false }),
		},
		[],
		() => {},
	);
	try {
		comp.handleInput("r");
		const plain = comp.render(140).map((l) => stripTerminalSequences(l)).join("\n");
		assert(plain.includes("【中段核验标记】") && plain.includes("【尾段核验标记】"), `按 r 重放后卡片内应完整展示多行而非在 60 列两行截断：\n${plain}`);
	} finally {
		comp.dispose();
	}
});

await check("view/animator：排队补位沿用真实路线长度，短路线不再被拉成 1 秒匀速", () => {
	const anim = new MessageAnimator("on");
	const mk = (i) => ({ id: `m-${i}`, ts: 0, from: "boss", fromLabel: "boss", to: `w${i}`, toLabel: `w${i}`, kind: "assign", summary: `t${i}` });
	for (let i = 0; i < 6; i++) anim.enqueue(mk(i), 0, 40);
	assert(anim.tick(10).length === 6, "6 条并发槽应被前 6 条占满");
	// 第 7 条只走 4 格（飞行 550ms），第 8 条 400 格（封顶 1500ms），都先进队列。
	anim.enqueue(mk(6), 20, 4);
	anim.enqueue(mk(7), 30, 400);
	// 前 6 条生命周期 220+1000+500+650=2370ms，补位项在 t=2370 起飞。
	const drained = anim.tick(2370).filter((a) => a.msg.id === "m-6" || a.msg.id === "m-7");
	assert(drained.length === 2, `队列补位后应同时起飞两条款：${drained.map((a) => a.msg.id)}`);
	const shortLine = anim.tick(2370 + 800).find((a) => a.msg.id === "m-6");
	assert(shortLine?.phase === "arrive", `4 格短路线 770ms 就该抵达，实际 ${shortLine?.phase}`);
	const longLine = anim.tick(2370 + 800).find((a) => a.msg.id === "m-7");
	assert(longLine?.phase === "fly", `400 格长路线此刻应仍在飞行，实际 ${longLine?.phase}`);
});

await check("view/detail-scroll：详情日志滚过头后按键立刻有反应，不必用超出量换来回收", () => {
	const logs = Array.from({ length: 200 }, (_, i) => `第 ${String(i).padStart(3, "0")} 行日志`);
	const source = makeSnapshotSource(makeTeamFixture(1, 2), {
		statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 60_000, recent: logs }]]),
	});
	const feed = new ViewFeed();
	const fakeTui = { terminal: { rows: 32, columns: 110 }, requestRender() {} };
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		{
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false }),
		},
		[],
		() => {},
	);
	try {
		feed.prefs.selectedId = "m1";
		comp.handleInput("\r");
		const opened = stripTerminalSequences(comp.render(110).join("\n"));
		assert(opened.includes("第 199 行日志"), `详情页默认停在最新日志：\n${opened.slice(0, 160)}`);
		// 一路 pageUp 到顶（远超上限），每步都按真实循环重渲染。
		for (let i = 0; i < 60; i++) {
			comp.handleInput("\x1b[5~");
			comp.render(110);
		}
		const top = stripTerminalSequences(comp.render(110).join("\n"));
		assert(top.includes("第 000 行日志"), `pageUp 到顶应露出最早一行：\n${top.slice(0, 160)}`);
		// 到顶后按一次 pageDown 必须立刻回落；旧实现状态记着超出的偏移，这一下毫无反应。
		comp.handleInput("\x1b[6~");
		const back = stripTerminalSequences(comp.render(110).join("\n"));
		assert(!back.includes("第 000 行日志"), `到顶后按一次 pageDown 应立即离开顶部：\n${back.slice(0, 160)}`);
	} finally {
		comp.dispose();
	}
});

await check("view/timeline-compact：启动压缩在锁内重读落盘，锁被别的进程占住时跳过压缩且不丢并发追加行", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-compact");
	const line = (i) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	// 另一个 pi 进程：先拿 timeline 锁，再按老写法裸 appendFileSync 往下追加（写盘方不持锁）。
	const holderScript = [
		"(async () => {",
		'  const { DatabaseSync } = await import("node:sqlite");',
		'  const { appendFileSync, mkdirSync } = await import("node:fs");',
		'  const { dirname } = await import("node:path");',
		"  const [timeline, ...extra] = process.argv.slice(1);",
		"  mkdirSync(dirname(`${timeline}.lock`), { recursive: true });",
		'  const db = new DatabaseSync(`${timeline}.lock`, { timeout: 0 });',
		'  db.exec("BEGIN EXCLUSIVE");',
		"  for (const one of extra) appendFileSync(timeline, `${one}\\n`, \"utf8\");",
		'  process.stdout.write("LOCKED\\n");',
		"  const keep = setInterval(() => {}, 1000);",
		"  const bye = () => { clearInterval(keep); try { db.close(); } catch {} process.exit(0); };",
		'  process.on("SIGTERM", bye);',
		'  process.on("SIGINT", bye);',
		"})();",
	].join("\n");
	const holder = spawn(process.execPath, ["-e", holderScript, paths.timeline, ...[601, 602, 603, 604, 605].map(line)], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const countLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	try {
		await new Promise((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("占锁进程未就绪")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("LOCKED")) {
					clearTimeout(timer);
					resolve();
				}
			});
			holder.on("exit", () => {
				clearTimeout(timer);
				reject(new Error("占锁进程提前退出"));
			});
		});
		assert(countLines().length === 605, "占锁进程应已追加到 605 行");

		// 锁被占：本次启动必须跳过压缩、不阻塞、不抛错，磁盘内容一字不动。
		const lockedFeed = new ViewFeed();
		const startedAt = Date.now();
		lockedFeed.attachTimeline(paths.timeline);
		const elapsed = Date.now() - startedAt;
		assert(elapsed < 2000, `拿不到锁应立刻跳过压缩，实际耗时 ${elapsed}ms`);
		assert(countLines().length === 605, `锁被占时不得压缩 timeline，实际剩 ${countLines().length} 行`);
		const lockedAll = lockedFeed.allMessages();
		assert(lockedAll.length === 500 && lockedAll.at(-1)?.id === "m-605", `锁被占时仍要恢复最近 500 条（末条 m-605），实际 ${lockedAll.length}/${lockedAll.at(-1)?.id}`);
	} finally {
		holder.kill("SIGTERM");
		await new Promise((resolve) => holder.once("exit", resolve));
	}

	// 锁释放后再启动：压缩只保留最近 500 条，且并发追加进来的 601~605 一条不少。
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const compacted = countLines();
	assert(compacted.length === 500, `压缩后应只剩 500 行，实际 ${compacted.length}`);
	const ids = compacted.map((one) => JSON.parse(one).id);
	assert(ids[0] === "m-106" && ids.at(-1) === "m-605", `压缩应保留 m-106~m-605，实际 ${ids[0]}~${ids.at(-1)}`);
	assert([601, 602, 603, 604, 605].every((i) => ids.includes(`m-${i}`)), `压缩不得吞掉并发追加的 601~605：${ids.slice(-6)}`);
	assert(feed.allMessages().length === 500 && feed.allMessages().at(-1)?.id === "m-605", "压缩后恢复的仍是最近 500 条");
});

await check("view/timeline-multifront：两个独立前台写同一 timeline 各 N 条，恢复后必须全量（同 ID 不同消息不得互相吞）", () => {
	const { paths } = freshProject("view-timeline-multifront");
	// 两个独立 ViewFeed 同时开着（模拟同一项目里的两个前台），交替追加到同一 timeline.jsonl。
	const frontA = new ViewFeed();
	const frontB = new ViewFeed();
	frontA.attachTimeline(paths.timeline);
	frontB.attachTimeline(paths.timeline);
	const pushed = [];
	for (let i = 0; i < 10; i += 1) {
		pushed.push(frontA.pushMessage({ from: "boss", to: "w1", kind: "assign", summary: `A-${i}`, ts: 1000 + i * 2 }));
		pushed.push(frontB.pushMessage({ from: "w2", to: "boss", kind: "report", summary: `B-${i}`, ts: 1000 + i * 2 + 1 }));
	}
	assert(new Set(pushed.map((one) => one.id)).size === 20, `每个写入者各自 randomUUID，20 条 id 必须全唯一：${pushed.map((one) => one.id).join(", ")}`);
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	assert(all.length === 20, `两前台各写 10 条，恢复后必须 20 条，实际 ${all.length}：${all.map((one) => `${one.id}/${one.summary}`).join(", ")}`);
	// 每条原文都还在：既不因 ID 碰撞被吞，也不能出现重复副本。
	const texts = all.map((one) => one.summary);
	assert(texts.filter((one) => one.startsWith("A-")).length === 10, `A 前台的 10 条应全在，实际 ${texts.filter((one) => one.startsWith("A-")).length}`);
	assert(texts.filter((one) => one.startsWith("B-")).length === 10, `B 前台的 10 条应全在，实际 ${texts.filter((one) => one.startsWith("B-")).length}`);
	assert(texts.length === new Set(texts).size, `恢复结果不得出现重复副本：${texts.join(", ")}`);
	// 落盘顺序（按 ts 排序）也要完整，不能因为去重把中间那段整段丢掉。
	assert(all.every((one, i) => i === 0 || all[i - 1].ts <= one.ts), "恢复顺序应按写入顺序保持递增");

	// 重启后再追加：ID 仍必须与磁盘已有记录不撞车。
	const again = restored.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: "C-0", ts: 5000 });
	assert(!all.some((one) => one.id === again.id), `重启后新消息 ID 不得与历史记录撞车，实际 ${again.id}`);
});

await check("view/timeline-id-unique：同毫秒同内容双写入者落盘必须两个不同 ID，重启保留两条；内存副本与落盘副本不重复显示", () => {
	const { paths } = freshProject("view-timeline-id-unique");
	const frontA = new ViewFeed();
	const frontB = new ViewFeed();
	frontA.attachTimeline(paths.timeline);
	frontB.attachTimeline(paths.timeline);
	// 两个独立写入者在同一毫秒发出完全相同的一条消息：ID 仍必须彼此不同（前缀区分写入者）。
	const payload = { from: "boss", to: "w1", kind: "assign", taskId: "t-x", summary: "同一毫秒同内容", ts: 2000 };
	const a = frontA.pushMessage(payload);
	const b = frontB.pushMessage(payload);
	assert(a.id !== b.id, `同毫秒同内容的两个写入者必须拿到不同 ID，实际都是 ${a.id}`);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	assert(lines.length === 2, `磁盘必须是两行，实际 ${lines.length} 行`);
	const ids = lines.map((one) => JSON.parse(one).id);
	assert(ids.length === 2 && ids[0] !== ids[1], `磁盘两行的 ID 必须不同，实际 ${ids.join(", ")}`);
	// 重启后两条都在，且不被内容去重合并。
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	assert(all.length === 2, `重启后必须保留两条（同内容不同 ID 不得被合并），实际 ${all.length}`);
	assert(all[0].id !== all[1].id, `恢复的两条 ID 必须不同：${all.map((one) => one.id).join(", ")}`);
	assert(all.every((one) => one.summary === "同一毫秒同内容"), `两条内容应都保留原文：${all.map((one) => one.summary).join(", ")}`);
	// 注：内存副本 vs 落盘副本的合并分支要首次 attach 才走得到（同路径二次 attach 会提前 return），
	// 真正的覆盖见 view/timeline-memory-merge。
});

await check("view/timeline-identity-nul-split：分隔符藏在字段内的两条不同记录不得被编成同一内容键（从磁盘读入必须两条都保留）", () => {
	const { paths } = freshProject("view-timeline-identity-nul");
	const rec = (o) => JSON.stringify(o);
	// 一对「拼分隔符才会撞」的记录：id/ts/summary 全同，只有 NUL 落在 from/to 的不同位置。
	// 用 `\u0000` 拼接时两条会得到完全相同的键，读盘只剩 1 条；JSON 编码必须能区分。
	const a = { id: "m-1", ts: 1000, from: "a\u0000b", to: "c", kind: "assign", summary: "同刻同正文" };
	const b = { id: "m-1", ts: 1000, from: "a", to: "b\u0000c", kind: "assign", summary: "同刻同正文" };
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${rec(a)}\n${rec(b)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const all = feed.allMessages();
	assert(all.length === 2, `NUL 分割撞键的两条不同记录必须都保留，实际 ${all.length} 条：${all.map((one) => `${one.from}|${one.to}`).join(", ")}`);
	assert(all.filter((one) => one.from === "a\u0000b" && one.to === "c").length === 1, `第一条必须原样保留：${all.map((one) => `${one.from}|${one.to}`).join(", ")}`);
	assert(all.filter((one) => one.from === "a" && one.to === "b\u0000c").length === 1, `第二条必须原样保留：${all.map((one) => `${one.from}|${one.to}`).join(", ")}`);
	assert(all.every((one) => one.summary === "同刻同正文" && one.id === "m-1"), "两条原文与旧 ID 都应原样读入");
});

await check("view/timeline-migration-copy：真实迁移副本（同一条记录在旧日志与新日志各存一份）仍归并成一条不重复显示", () => {
	const { paths } = freshProject("view-timeline-migration-copy");
	const legacy = `${paths.timeline}.legacy.jsonl`;
	const rec = (o) => JSON.stringify(o);
	// 真实迁移场景：同一条记录被逐字段原样拷到新位置，旧位置也还在。
	const migrated = { id: "m-3", ts: 1234, from: "boss", to: "w1", kind: "assign", taskId: "t-mig", summary: "迁移那条", detail: "带扩展正文的那条" };
	// 再加一条只在旧位置、一条只在新位置，确认归并没有把无关记录一起吞掉。
	const legacyOnly = { id: "m-4", ts: 1300, from: "w1", to: "boss", kind: "report", taskId: "t-mig", summary: "只在旧位置" };
	const currentOnly = { id: "m-5", ts: 1400, from: "boss", to: "w1", kind: "finish", taskId: "t-mig", summary: "只在新位置" };
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(legacy, `${rec(migrated)}\n${rec(legacyOnly)}\n`, "utf8");
	writeFileSync(paths.timeline, `${rec(migrated)}\n${rec(currentOnly)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacy);
	const all = feed.allMessages();
	assert(all.length === 3, `迁移副本只应显示一次，两侧独有各留一条（共 3），实际 ${all.length} 条：${all.map((one) => `${one.id}/${one.summary}`).join(", ")}`);
	assert(all.filter((one) => one.id === "m-3").length === 1, `同一条记录的两份拷贝必须归并成一条：${all.map((one) => one.id).join(", ")}`);
	assert(all.some((one) => one.summary === "只在旧位置") && all.some((one) => one.summary === "只在新位置"), `两侧独有条目都不得丢：${all.map((one) => one.summary).join(", ")}`);
	assert(readFileSync(legacy, "utf8").includes("迁移那条"), "旧位置文件不得被改写");
});

await check("view/timeline-memory-merge：attach 前内存里已有的记录与落盘副本归并成一条，仅存在于内存的记录也不丢", () => {
	const { paths } = freshProject("view-timeline-memory-merge");
	// 先不绑路径，直接在内存里造两条记录：A 稍后也落盘（同一条记录两份拷贝），B 只在内存里有。
	const feed = new ViewFeed();
	const inMemoryA = feed.pushMessage({ from: "boss", to: "w1", kind: "assign", taskId: "t-m", summary: "内存里先有的那条", ts: 1000 });
	const inMemoryB = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-m", summary: "只在内存里有那条", ts: 1500 });
	assert(feed.timelineFile === undefined, "首次 attach 之前不应有绑定路径（夹具前提）");
	assert(feed.allMessages().length === 2, `attach 前内存应有 2 条，实际 ${feed.allMessages().length}`);
	// 把 A 逐字段相同地落到磁盘，然后才首次 attach 同一路径：走「内存副本 vs 落盘副本」合并分支。
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${JSON.stringify(inMemoryA)}\n`, "utf8");
	feed.attachTimeline(paths.timeline);
	const after = feed.allMessages();
	// A 只显示一次（贴盘副本与内存副本归并），B 不能因为读盘而被丢掉。
	assert(after.length === 2, `A 应只留一条、B 必须保留，实际 ${after.length} 条：${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`);
	assert(after.filter((one) => one.id === inMemoryA.id && one.summary === "内存里先有的那条").length === 1, `A 的内存副本与落盘副本必须归并成一条，实际 ${after.length} 条：${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`);
	assert(after.some((one) => one.id === inMemoryB.id), `只在内存里的 B 不得被读盘覆盖丢掉：${after.map((one) => one.id).join(", ")}`);
	assert(feed.timelineFile === paths.timeline, "attach 后应绑定该路径");

	// 归并之后再写一条：与两条旧记录都不同，且继续落盘。
	const nextOne = feed.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: "归并后新写的一条", ts: 2000 });
	assert(nextOne.id !== inMemoryA.id && nextOne.id !== inMemoryB.id, `新记录 ID 必须与旧记录不同：${nextOne.id}`);
	assert(feed.allMessages().length === 3, `归并后追加应共 3 条，实际 ${feed.allMessages().length}`);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	assert(lines.length === 2, `磁盘应为 A + 新写入 2 行，实际 ${lines.length} 行`);
	assert(lines.map((one) => JSON.parse(one).id).includes(nextOne.id), "新记录必须落盘");
	assert(feed.allMessages().every((one) => UUID_RE.test(one.id)), `新写入的 ID 应为 UUID：${feed.allMessages().map((one) => one.id).join(", ")}`);
});

await check("view/timeline-legacy-bigint-id：读入 m-9007199254740992 这类超大数字 ID 后，新消息 ID 不撞它且可连续写多条", () => {
	const { paths } = freshProject("view-timeline-bigint-id");
	const HUGEST = "m-9007199254740992"; // 2^53：Number.MAX_SAFE_INTEGER+1，+1 在 JS 里仍是原值
	const rec = (o) => JSON.stringify(o);
	// 注意：这类数字在 JS 里做 `+1` 会「粘住」不动（9007199254740992 + 1 === 9007199254740992），
	// 所以这里手写递增字符串，别用数值加法生成 ID 文案。
	const oldRecords = Array.from({ length: 3 }, (_, i) => ({
		id: ["m-9007199254740992", "m-9007199254740993", "m-9007199254740994"][i],
		ts: 1000 + i,
		from: "boss",
		to: "w1",
		kind: "assign",
		summary: `旧记录 ${i}`,
	}));
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${oldRecords.map(rec).join("\n")}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const loaded = feed.allMessages();
	assert(loaded.length === 3 && loaded[0].id === HUGEST, `旧超大数字 ID 必须原样只读兼容读入：${loaded.map((one) => one.id).join(", ")}`);
	assert(Number(HUGEST.slice(2)) + 1 === Number(HUGEST.slice(2)), "夹具前提：该数字 +1 在 JS 里仍是原值（旧序号推导必然撞号）");

	// 同一实例连续写多条：ID 全部是合法 UUID，互不相同，也绝不等于那个超大数字 ID。
	const written = [];
	for (let i = 0; i < 5; i += 1) {
		written.push(feed.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: `新记录 ${i}`, ts: 4000 + i }));
	}
	assert(written.every((one) => UUID_RE.test(one.id)), `新记录 ID 应全部为 UUID：${written.map((one) => one.id).join(", ")}`);
	assert(new Set(written.map((one) => one.id)).size === 5, `连续写入 5 条 ID 必须互不相同：${written.map((one) => one.id).join(", ")}`);
	assert(!written.some((one) => one.id === HUGEST || oldRecords.some((oldOne) => oldOne.id === one.id)), `新 ID 不得与任何旧记录撞号：${written.map((one) => one.id).join(", ")}`);
	const all = feed.allMessages();
	assert(all.length === 8, `内存应共 3 旧 + 5 新，实际 ${all.length}`);
	assert(new Set(all.map((one) => one.id)).size === 8, `内存 8 条 ID 必须全唯一：${all.map((one) => one.id).join(", ")}`);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	assert(lines.length === 8, `磁盘应为 3 旧 + 5 新 = 8 行，实际 ${lines.length} 行`);
	assert(new Set(lines.map((one) => JSON.parse(one).id)).size === 8, "落盘 8 条 ID 必须全唯一");
});

await check("view/timeline-legacy-dedupe：旧位置迁移副本按内容去重（同一条记录两份拷贝只显示一次），不同记录同 ID 都保留", () => {
	const { paths } = freshProject("view-timeline-legacy-dedupe");
	const legacy = `${paths.timeline}.legacy.jsonl`;
	const rec = (o) => JSON.stringify(o);
	// 同一条记录同时留在旧位置与新位置（迁移时的拷贝）：只应显示一次。
	const shared = { id: "m-1", ts: 1000, from: "boss", to: "w1", kind: "assign", taskId: "t-a", summary: "迁移前那一条" };
	// 旧位置独有的一条，且数字 ID 与新位置另一条撞车（内容完全不同）：两条都必须保留。
	const legacyOnly = { id: "m-2", ts: 1100, from: "w1", to: "boss", kind: "report", summary: "只有旧位置有" };
	const currentSameId = { id: "m-2", ts: 1200, from: "boss", to: "w2", kind: "assign", summary: "只有新位置有" };
	writeFileSync(legacy, `${rec(shared)}\n${rec(legacyOnly)}\n`, "utf8");
	writeFileSync(paths.timeline, `${rec(shared)}\n${rec(currentSameId)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacy);
	const texts = feed.allMessages().map((one) => one.summary);
	assert(texts.length === 3, `同记录拷贝应只留一份、同 ID 不同消息都保留，实际 ${texts.length} 条：${texts.join(", ")}`);
	assert(texts.filter((one) => one === "迁移前那一条").length === 1, `迁移副本只应显示一次：${texts.join(", ")}`);
	assert(texts.includes("只有旧位置有") && texts.includes("只有新位置有"), `同 ID 的两条不同消息都必须保留：${texts.join(", ")}`);
	assert(!readFileSync(legacy, "utf8").includes("只有新位置有"), "旧位置文件不得被改写");

	// 旧碰撞记录里 detail / ok 不同也是两条不同消息，内容身份必须能区分，不能合并成一条。
	const legacy2 = `${paths.timeline}.legacy2.jsonl`;
	const clashBase = { id: "m-7", ts: 1500, from: "boss", to: "w1", kind: "receipt", summary: "同一句摘要" };
	writeFileSync(legacy2, `${rec({ ...clashBase, ok: true, detail: "长正文甲" })}\n${rec({ ...clashBase, ok: false, detail: "长正文乙" })}\n`, "utf8");
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline, legacy2);
	const clashTexts = feed2.allMessages().map((one) => `${one.ok}/${one.detail}`);
	assert(feed2.allMessages().length >= 2, `同 id 但 ok/detail 不同的两条都不得被合并：${clashTexts.join(", ")}`);
	assert(clashTexts.includes("true/长正文甲") && clashTexts.includes("false/长正文乙"), `ok/detail 差异应各留一条：${clashTexts.join(", ")}`);
});

await check("view/timeline-compact：压缩读盘之后、rename 之前到达的并发追加行必须并入产物（删掉补尾巴分支即红）", () => {
	const { paths } = freshProject("view-timeline-compact-drain");
	const line = (i) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	const feed = new ViewFeed();
	let drained = 0;
	// 注入点落在「本轮读盘 + 裁剪写完 tmp」之后、「补读磁盘尾巴」之前：这里追加等于
	// 另一进程正好在 read→rename 窗口里写了一行（写方不持锁，压缩侧只能靠补读兜住）。
	feed.compactDrainHook = () => {
		drained += 1;
		appendFileSync(paths.timeline, `${line(601)}\n${line(602)}\n`, "utf8");
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactDrainHook = undefined;
	}
	assert(drained === 1, `压缩应恰好经注入点一次，实际 ${drained}`);
	const ids = readLines().map((one) => JSON.parse(one).id);
	assert(ids.length === 502, `压缩产物应为 500 条留存 + 2 条窗口内追加，实际 ${ids.length} 条（${ids[0]}~${ids.at(-1)}）`);
	assert(ids[0] === "m-101" && ids.at(-1) === "m-602", `应保留 m-101~m-602，实际 ${ids[0]}~${ids.at(-1)}`);
	assert(ids.includes("m-601") && ids.includes("m-602"), `窗口内追加的 m-601/m-602 不得被 rename 吃掉：${ids.slice(-4)}`);
	assert(!existsSync(`${paths.timeline}.tmp.${process.pid}`), "压缩临时文件应已被 rename 消费");
});

await check("view/timeline-compact：rename 失败只清理本次 tmp，原目标不动且不阻塞启动", () => {
	const { paths } = freshProject("view-timeline-compact-rename-fail");
	const line = (i) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	const feed = new ViewFeed();
	let hooked = 0;
	// 注入点在 rename 前一瞬：把目标换成目录，制造可重复的 rename 失败。
	feed.compactRenameHook = () => {
		hooked += 1;
		rmSync(paths.timeline);
		mkdirSync(paths.timeline, { recursive: true });
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactRenameHook = undefined;
	}
	assert(hooked === 1, `压缩应恰好经注入点一次，实际 ${hooked}`);
	assert(statSync(paths.timeline).isDirectory(), "写失败不得动原目标");
	assert(
		!readdirSync(dirname(paths.timeline)).some((name) => name.includes(".tmp")),
		`rename 失败不得残留 tmp：${JSON.stringify(readdirSync(dirname(paths.timeline)))}`,
	);
	assert(feed.messages.length === 500, `压缩失败不得阻塞启动（应仍载入最近 500 条）：${feed.messages.length}`);
});

await check("view/timeline-compact：tmp 写好之后补读/追加抛错也要清掉本次 tmp，原错误不外泄", () => {
	const { paths } = freshProject("view-timeline-compact-throw");
	const line = (i) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	const seed = Array.from({ length: 502 }, (_, i) => line(i)).join("\n");
	writeFileSync(paths.timeline, `${seed}\n`, "utf8");
	const feed = new ViewFeed();
	let hooked = 0;
	feed.compactDrainHook = () => {
		hooked += 1;
		// tmp 已经写成功，此刻补读/追加/钩子抛错：旧 helper 认为「没创建」，tmp 会残留。
		throw new Error("补读失败");
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactDrainHook = undefined;
	}
	assert(hooked === 1, `压缩应恰好走到补读钩子一次，实际 ${hooked}`);
	assert(
		!readdirSync(dirname(paths.timeline)).some((name) => name.includes(".tmp")),
		`tmp 已写出后再抛错也不得残留：${JSON.stringify(readdirSync(dirname(paths.timeline)))}`,
	);
	assert(readFileSync(paths.timeline, "utf8") === `${seed}\n`, "压缩失败不得改写原时间线");
	assert(feed.messages.length === 500, `压缩失败不得阻塞启动（应仍载入最近 500 条）：${feed.messages.length}`);
});

await check("view/timeline-compact：8 路并发追加与启动压缩共用同一把锁，窗口内到达的行一条不丢（R-29）", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-append-lock");
	const line = (i) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	writeFileSync(paths.timeline, "", "utf8");
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	const scrub = join(dirname(paths.timeline), "append-lock");
	mkdirSync(scrub, { recursive: true });
	const windowFile = join(scrub, "window");
	const readyFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `ready-${i}`));
	const startedFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `started-${i}`));
	const doneFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `done-${i}`));
	const stallFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `stall-${i}`));
	// 夹具窗口预算：独立于生产 `withFileLock` 的 5s 追加锁等待（`src/project/lock.ts:50`），
	// 3000ms 自旋 + 400ms 宽窗 = 持锁最多 3400ms，明显小于 5000。
	// 预算内没到齐就立刻释放压缩锁并点名判红，绝不让早到的写者撞上生产锁超时后的无锁写入。
	const WINDOW_BUDGET_MS = 3_000;
	const childScript = [
		'import { existsSync, writeFileSync } from "node:fs";',
		'import { pathToFileURL } from "node:url";',
		'const build = process.env.STEWARD_UNIT_BUILD;',
		'const { ViewFeed } = await import(pathToFileURL(`${build}/tui/view/feed.js`).href);',
		"const [timeline, windowFile, readyFile, startedFile, doneFile, stallFile, tag] = process.argv.slice(1);",
		"const slowMs = Number(process.env.STEWARD_R29_SLOW_ATTACH_MS ?? 0);",
		"if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));",
		"const lateMs = Number(process.env.STEWARD_R29_LATE_WRITER_MS ?? 0);",
		"const lateTag = process.env.STEWARD_R29_LATE_WRITER_TAG;",
		"const bornAt = Date.now();",
		"const feed = new ViewFeed();",
		"feed.attachTimeline(timeline);",
		// attach 完成必须显式上报：父进程收齐 8 份 ready 才写种子并开窗，不再靠 sleep 猜谁已经 attach 完；
		// 文件内容记本路真实 attach 耗时（失败时点名用）。
		"writeFileSync(readyFile, String(Date.now() - bornAt));",
		// 仅夹具用：制造「某一路迟迟不进窗口」的负控场景（验证夹具预算能点名判红而不是挂起）。
		"if (lateMs > 0 && tag === lateTag) {",
		"  writeFileSync(stallFile, String(lateMs));",
		"  await new Promise((resolve) => setTimeout(resolve, lateMs));",
		"}",
		"const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
		"const spin = (path, limitMs) => { const t0 = Date.now(); while (!existsSync(path)) { if (Date.now() - t0 > limitMs) return false; sleepSync(5); } return true; };",
		"if (!spin(windowFile, 10_000)) { process.exit(3); }",
		// 进窗口先打标记，父进程据此确认 8 路都真的站到了 rename 窗口里（而不是还在启动）。
		"writeFileSync(startedFile, '1');",
		"const pushAt = Date.now();",
		"for (let i = 0; i < 20; i += 1) feed.pushMessage({ from: 'boss', to: `w${tag}`, kind: 'assign', summary: `${tag}-${i}`, ts: Date.now() });",
		// 记下这 20 次追加的总耗时（包含等锁），用来证明全程没撞上生产 `withFileLock` 的 5s 等待上限、
		// 因而不会走无锁降级写入。
		"writeFileSync(doneFile, String(Date.now() - pushAt));",
	].join("\n");
	// 8 个真实子进程先各自 attach 并写 ready 文件（此时文件还是空的，不会触发压缩），
	// 父进程等齐 8 份 ready 才写种子并开窗，压缩只由下面的父进程做一次。
	const children = readyFiles.map((readyFile, i) =>
		spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				childScript,
				paths.timeline,
				windowFile,
				readyFile,
				startedFiles[i],
				doneFiles[i],
				stallFiles[i],
				String(i),
			],
			{ stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
		),
	);
	// 等齐一批标记文件；任一路子进程提前退出或超时就抛错——失败有界，不会在 try 里挂死。
	const waitForMarks = async (label, files, deadlineMs = 15_000) => {
		const t0 = Date.now();
		while (!files.every((one) => existsSync(one))) {
			const dead = children.findIndex((child) => child.exitCode !== null || child.signalCode !== null);
			if (dead >= 0) throw new Error(`${label}：子进程 ${dead} 提前退出（${children[dead].exitCode ?? children[dead].signalCode}）`);
			if (Date.now() - t0 > deadlineMs) {
				throw new Error(`${label}：${deadlineMs}ms 内仍有 ${files.filter((one) => !existsSync(one)).length} 路子进程未上报`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	let enteredWindow = 0;
	let wroteInsideWindow = 0;
	let windowShortfall = "";
	try {
		await waitForMarks("attach 上报", readyFiles);
		// 种子行放在 8 路 attach 之后：它们 attach 时不该触发压缩，压缩只由下面的父进程做一次。
		writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
		const feed = new ViewFeed();
		// 注入点选在「补读完磁盘尾巴、即将 rename」这一刻：这是没有锁时唯一还会丢行的窗口。
		// 追加方也持锁之后这里进不来（子进程会卡在锁上，等 rename 完成后才写），所以此处自旋是安全的。
		feed.compactRenameHook = () => {
			writeFileSync(windowFile, "1");
			// 只等夹具自己的预算：不再拿生产 5s 追加锁超时当护栏。
			const syncSleep = new Int32Array(new SharedArrayBuffer(4));
			const openedAt = Date.now();
			while (Date.now() - openedAt < WINDOW_BUDGET_MS && !startedFiles.every((one) => existsSync(one))) {
				Atomics.wait(syncSleep, 0, 0, 5);
			}
			enteredWindow = startedFiles.filter((one) => existsSync(one)).length;
			if (enteredWindow < 8) {
				// 超限立刻返回：放掉 rename 与压缩锁，把「谁没到」留给断言点名，
				// 不让早到的写者去撞生产锁超时、更不让它们走无锁降级写入。
				const elapsed = (file) => {
					if (!existsSync(file)) return "未上报";
					const mark = Number(readFileSync(file, "utf8").trim());
					return `${mark}ms`;
				};
				const missing = [];
				for (let i = 0; i < startedFiles.length; i += 1) {
					if (existsSync(startedFiles[i])) continue;
					const stall = existsSync(stallFiles[i]) ? `，被注入延时 ${readFileSync(stallFiles[i], "utf8").trim()}ms` : "";
					const waited = existsSync(doneFiles[i]) ? `，已追加 ${readFileSync(doneFiles[i], "utf8").trim()}ms` : "";
					missing.push(`第 ${i} 路（attach 耗时 ${elapsed(readyFiles[i])}${stall}${waited}）`);
				}
				windowShortfall = `夹具窗口预算 ${WINDOW_BUDGET_MS}ms 内仍有 ${missing.length} 路写者未进入 rename 窗口：${missing.join("、")}；各子进程 attach 耗时 ${readyFiles.map((one) => elapsed(one)).join(" / ")}`;
				return;
			}
			// 8 路到齐后再撑一小段：持锁的追加方写不进来，不持锁的会立刻落进旧 inode。
			// 这段宽窗既保留「锁把追加挡到 rename 之后」的因果，也让「删掉追加方持锁」必然判红。
			const extraUntil = Date.now() + 400;
			while (Date.now() < extraUntil && !doneFiles.every((one) => existsSync(one))) {
				Atomics.wait(syncSleep, 0, 0, 10);
			}
			wroteInsideWindow = doneFiles.filter((one) => existsSync(one)).length;
		};
		try {
			feed.attachTimeline(paths.timeline);
		} finally {
			feed.compactRenameHook = undefined;
		}
		assert(windowShortfall === "", windowShortfall || "8 路追加子进程都应在夹具窗口预算内站进 rename 窗口");
		assert(enteredWindow === 8, `8 路追加子进程都应站进 rename 窗口，实际只有 ${enteredWindow} 路`);
		assert(wroteInsideWindow === 0, `持锁的追加方不得在 rename 窗口内写盘，窗口内已写完 ${wroteInsideWindow} 路（说明追加方丢锁）`);
		const closeResults = await Promise.allSettled(children.map((child) => new Promise((resolve, reject) => {
			const settle = () => {
				if (child.exitCode === null && child.signalCode === null) return false;
				if (child.exitCode === 0) resolve();
				else reject(new Error(`追加子进程异常退出：${child.exitCode ?? child.signalCode}`));
				return true;
			};
			if (settle()) return;
			const timer = setTimeout(() => reject(new Error(`追加子进程 15s 内未退出（pid ${child.pid}）`)), 15_000);
			child.on("close", () => {
				clearTimeout(timer);
				settle();
			});
		})));
		for (const result of closeResults) {
			if (result.status === "rejected") throw result.reason;
		}
		// 每次追加的等锁耗时都必须远低于生产 5s 上限：否则说明夹具窗口把写者逼进了生产超时后的无锁分支。
		const pushElapsed = doneFiles.map((one) => Number(readFileSync(one, "utf8").trim()));
		assert(
			pushElapsed.every((one) => Number.isFinite(one) && one < 5_000),
			`追加耗时应远低于生产 5s 锁等待，实际 ${pushElapsed.join(" / ")}ms（说明夹具窗口逼出了无锁降级写入）`,
		);
		const texts = readLines().map((one) => JSON.parse(one).summary);
		const missing = [];
		for (let tag = 0; tag < 8; tag += 1) {
			for (let i = 0; i < 20; i += 1) if (!texts.includes(`${tag}-${i}`)) missing.push(`${tag}-${i}`);
		}
		assert(missing.length === 0, `并发追加的行不得落进被 rename 覆盖的旧 inode，丢了 ${missing.length} 条：${missing.slice(0, 8).join(",")}`);
		assert(readLines().length === 660, `压缩产物应为 500 条留存 + 160 条并发追加，实际 ${readLines().length} 条`);
		// 第二轮：再启动一次（660 行 > 上限）压回 500 条，追加进来的行必须仍一条不少——两轮压缩不累计丢行。
		new ViewFeed().attachTimeline(paths.timeline);
		const again = readLines().map((one) => JSON.parse(one).summary);
		const lostAgain = again.filter((one) => /^\d+-\d+$/.test(String(one))).length;
		assert(readLines().length === 500, `第二轮压缩应压回 500 条，实际 ${readLines().length} 条`);
		assert(lostAgain === 160, `第二轮压缩后并发追加的 160 条仍须全在，实际 ${lostAgain} 条`);
	} finally {
		for (const child of children) child.kill("SIGKILL");
		// 等 8 路真的收尸（最多 3s）再清临时目录，失败路径也不留下还在跑的子进程。
		const alive = children.filter((child) => child.exitCode === null && child.signalCode === null);
		if (alive.length > 0) {
			await Promise.race([
				Promise.all(alive.map((child) => new Promise((resolve) => child.once("exit", resolve)))),
				new Promise((resolve) => setTimeout(resolve, 3_000)),
			]);
		}
		rmSync(scrub, { recursive: true, force: true });
	}
});

await check("view/timeline-compact：timeline 锁路径被占成目录时消息仍照常落盘（降级直写）", () => {
	const { paths } = freshProject("view-timeline-lock-degraded");
	// 把锁路径占成目录：SQLite 打不开（errcode 非 5/6），withFileLock 必然抛错，
	// 正好逼出 pushMessage 的降级直写分支。
	mkdirSync(`${paths.timeline}.lock`, { recursive: true });
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const pushed = feed.pushMessage({ from: "boss", to: "w1", kind: "assign", summary: "锁不可用也要落盘", ts: 1 });
	const lines = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	assert(lines.length === 1, `锁路径被占成目录时消息仍应落盘，实际 ${lines.length} 行`);
	assert(JSON.parse(lines[0]).id === pushed.id, `落盘内容应为刚 push 的消息，实际 ${lines[0]}`);
	assert(existsSync(`${paths.timeline}.lock`) && statSync(`${paths.timeline}.lock`).isDirectory(), "占位目录原样保留，不得被改写或删除");
});

await check("view/bottom-bar：窄屏底栏整项让位，退出键恒留，绝不出现半截词组", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, {
		pendingTasks: new Map([["T-1", { target: "m1", text: "统筹前端重构" }]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const palette = createPalette(fakeTheme("dark"), false);
	const states = {
		main: {},
		tasks: { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: false },
		tasksDetail: { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true },
		memberDetail: { detailId: "m1" },
	};
	// 每个词组都必须是「键 + 空格 + 完整说明」，白名单即唯一合法全集。
	const allowed = {
		main: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "f 过滤", "r 重放", "←→ 翻页", "↑↓ 滚动", "h 帮助"],
		tasks: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "Enter 详情", "q 关闭", "h 帮助"],
		tasksDetail: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
		memberDetail: ["Esc/q 返回", "↑↓ 滚动日志", "h 帮助"],
	};
	const exitKey = { main: "Esc 关闭", tasks: "Esc/k 返回主图", tasksDetail: "Esc/q 返回列表", memberDetail: "Esc/q 返回" };
	// 列界实测（w 与 22 行高的浮层可达性联动）：w < 28 列连帮助浮层都画不出，
	// 此时底栏不广告 `h`，详情页的 `q`（返回上一层）直接并进必留项；28 列起才出现 `h 帮助`。
	const expected = {
		main: {
			20: ["Esc 关闭"],
			22: ["Esc 关闭"],
			26: ["Esc 关闭"],
			27: ["Esc 关闭"],
			28: ["Esc 关闭", "h 帮助"],
			30: ["Esc 关闭", "h 帮助"],
			37: ["Esc 关闭", "k 任务(1)", "h 帮助"],
			40: ["Esc 关闭", "k 任务(1)", "h 帮助"],
			49: ["Esc 关闭", "Tab 选人", "k 任务(1)", "h 帮助"],
			60: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "h 帮助"],
			73: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "h 帮助"],
		},
		tasks: {
			20: ["Esc/k 返回主图"],
			22: ["Esc/k 返回主图"],
			27: ["Esc/k 返回主图"],
			28: ["Esc/k 返回主图", "h 帮助"],
			37: ["Esc/k 返回主图", "q 关闭", "h 帮助"],
			60: ["Esc/k 返回主图", "Tab/←→ 切页签", "q 关闭", "h 帮助"],
			72: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "q 关闭", "h 帮助"],
			80: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "Enter 详情", "q 关闭", "h 帮助"],
		},
		tasksDetail: {
			20: ["Esc/q 返回列表"],
			22: ["Esc/q 返回列表"],
			27: ["Esc/q 返回列表"],
			28: ["Esc/q 返回列表", "h 帮助"],
			37: ["Esc/q 返回列表", "h 帮助"],
			40: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
			130: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
		},
		memberDetail: {
			20: ["Esc/q 返回"],
			22: ["Esc/q 返回"],
			27: ["Esc/q 返回"],
			28: ["Esc/q 返回", "h 帮助"],
			40: ["Esc/q 返回", "↑↓ 滚动日志", "h 帮助"],
			130: ["Esc/q 返回", "↑↓ 滚动日志", "h 帮助"],
		},
	};
	const base = {
		now: 10_000, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	};
	const bottomGroups = (name, w) => {
		const layout = computeLayout(snap, w, 22, { page: 0, scrollY: 0, timelineMode: "compact" });
		const lines = renderViewLines(snap, layout, palette, { ...base, ...states[name] });
		const bar = stripTerminalSequences(lines[lines.length - 1]);
		assert(visibleWidth(bar) === w, `${name} w=${w} 底栏宽度应为 ${w}，实际 ${visibleWidth(bar)}`);
		// 掐掉外框与右侧补白，再按分隔符切词组；任何残留（如 `h 帮助-+`）都会原样暴露。
		return bar.slice(1, -1).replace(/[─-]+$/, "").replace(/^[─-]+/, "").split(" · ").map((g) => g.trim()).filter((g) => g.length > 0);
	};

	for (const [name, widths] of Object.entries(expected)) {
		for (const [wKey, want] of Object.entries(widths)) {
			const w = Number(wKey);
			const got = bottomGroups(name, w);
			assert(got.length === want.length, `${name} w=${w} 应保留 ${want.length} 个词组，实际 ${got.length}：${got.join(" | ")}`);
			for (let i = 0; i < want.length; i++) assert(got[i] === want[i], `${name} w=${w} 第 ${i + 1} 个词组应为「${want[i]}」，实际「${got[i]}」：${got.join(" | ")}`);
		}
		// 逐列扫：任何宽度下每个词组都必须完整命中白名单、退出键恒在、保留集合随宽度单调增大；
		// 且 `h 帮助` 的出现必须与帮助浮层真能画出严格同步（w < 28 时广告 h 会被判不合格）。
		let prev = new Set();
		for (let w = 20; w <= 90; w++) {
			const got = bottomGroups(name, w);
			assert(got[0] === exitKey[name], `${name} w=${w} 首项必须是当前页退出键，实际「${got[0]}」`);
			for (const group of got) assert(allowed[name].includes(group), `${name} w=${w} 出现半截或未知词组「${group}」：${got.join(" | ")}`);
			const helpVisible = helpOverlayGeometry(computeLayout(snap, w, 22, { page: 0, scrollY: 0, timelineMode: "compact" }), false) !== undefined;
			assert(got.includes("h 帮助") === helpVisible, `${name} w=${w} 帮助提示应与浮层可见性一致（浮层${helpVisible ? "可画" : "不可画"}）：${got.join(" | ")}`);
			const cur = new Set(got);
			for (const group of prev) assert(cur.has(group), `${name} 宽度增大到 ${w} 时不应丢掉已显示的「${group}」`);
			prev = cur;
		}
	}
	// 宽屏 130 列保持固定顺序（已移除空格连线）。
	const wide = bottomGroups("main", 130);
	const fixed = ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "f 过滤", "r 重放", "h 帮助"];
	assert(fixed.every((group, i) => wide[i] === group), `宽屏底栏顺序应一致：${wide.join(" | ")}`);
});

await check("view/bottom-bar-help：窄于 28 列的隐形帮助不吞键，28+ 可开，收窄后下一键仍生效，q 与 Esc 一致返回上一层", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, {
		pendingTasks: new Map([["T-1", { target: "m1", text: "统筹前端重构" }]]),
	});
	let closed = 0;
	const tui = { terminal: { rows: 22, columns: 100 }, requestRender() {} };
	const comp = new StewardViewComponent(
		tui,
		fakeTheme("dark"),
		feed,
		{
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false }),
		},
		[],
		() => {
			closed += 1;
		},
	);
	const plain = (w) => comp.render(w).map((line) => stripTerminalSequences(line)).join("\n");
	const bar = (w) => {
		const lines = comp.render(w).map((line) => stripTerminalSequences(line));
		return lines[lines.length - 1].slice(1, -1).replace(/[─-]+$/, "").replace(/^[─-]+/, "").trim();
	};
	// 窄宽下浮层标题会被省略号截断，用不会被截掉的「任意键关」判定浮层是否真的画出来。
	const helpShown = (w) => plain(w).includes("任意键关");
	const immersive = ["main", "tasks", "tasksDetail", "memberDetail"];
	const enter = {
		main: () => {},
		tasks: () => comp.handleInput("k"),
		tasksDetail: () => {
			comp.handleInput("k");
			comp.handleInput("\r");
		},
		memberDetail: () => comp.handleInput("\r"),
	};
	// 每个页面各自挑一个「一定会有可观察副作用」的键，用来证明按键没被隐形帮助吞掉。
	const probe = {
		main: () => {
			feed.prefs.filter = "all";
			comp.handleInput("f");
			return feed.prefs.filter === "no-system";
		},
		tasks: () => {
			comp.handleInput("\r");
			return bar(28).includes("Esc/q 返回列表");
		},
		tasksDetail: () => {
			comp.handleInput("\r");
			return bar(28).includes("Esc/k 返回主图");
		},
		memberDetail: () => {
			comp.handleInput("q");
			return bar(28).includes("Esc 关闭");
		},
	};
	for (const name of immersive) {
		for (const w of [22, 26, 27, 28]) {
			// 每轮都从干净的主图状态出发，进入对应页面后再测帮助可见性与按键行为。
			comp.handleInput("\x1b");
			comp.handleInput("\x1b");
			comp.handleInput("\x1b");
			feed.prefs.filter = "all";
			enter[name]();
			const barText = bar(w);
			if (w < 28) {
				assert(!barText.includes("h 帮助"), `${name} w=${w} 浮层画不出时底栏不应广告 h 帮助：${barText}`);
				assert(!barText.includes("q 关闭"), `${name} w=${w} 详情页不应把 q 当成「关闭」广告：${barText}`);
				// 按 h 不该打开一个看不见的浮层；随后的按键必须真正生效（证明没被吞）。
				comp.handleInput("h");
				assert(!helpShown(w), `${name} w=${w} 按 h 不应进入不可见的帮助状态`);
				assert(probe[name](), `${name} w=${w} 隐形帮助不得吞掉下一次按键：${bar(w)}`);
			} else {
				assert(barText.includes("h 帮助"), `${name} w=28 浮层可画时底栏应广告 h 帮助：${barText}`);
				comp.handleInput("h");
				assert(helpShown(28), `${name} w=28 按 h 应打开帮助浮层`);
				// 浮层打开后任意键只关闭浮层，不触发该键本身。
				comp.handleInput("f");
				assert(!helpShown(28) && feed.prefs.filter === "all", `${name} 浮层打开时第一键只关闭浮层`);
				assert(probe[name](), `${name} 关闭浮层后的下一键应正常生效`);
			}
		}
	}
	// 宽屏打开帮助后收窄到 27 列：浮层画不出来，状态必须自动收起，下一次按键仍生效。
	comp.handleInput("\x1b");
	comp.handleInput("\x1b");
	comp.handleInput("\x1b");
	feed.prefs.filter = "all";
	comp.render(100);
	comp.handleInput("h");
	assert(helpShown(100), "宽屏按 h 应打开帮助");
	comp.render(27);
	assert(!helpShown(27), "收窄到 27 列后浮层不应再显示");
	comp.handleInput("f");
	assert(feed.prefs.filter === "no-system", "收窄后留下的隐形帮助不得吞掉下一次按键");

	// 详情页 q 与 Esc 一致：都是「返回上一层」，不是关闭视图。
	// 主图上的 Esc/q 会关闭视图（closed 会涨），所以只看按 q / Esc 前后的增量。
	// 之前若干轮的 Esc 已在主图上关过视图（closed 会涨），这里只看按 q / Esc 前后的增量。
	comp.handleInput("q");
	comp.handleInput("\x1b");
	comp.handleInput("\t");
	comp.handleInput("\r");
	assert(bar(27).includes("Esc/q 返回"), `成员详情底栏应显示「Esc/q 返回」：${bar(27)}`);
	const qBefore = closed;
	comp.handleInput("q");
	assert(bar(27).includes("Esc 关闭") && closed === qBefore, "详情页按 q 应回到主图，而不是关闭视图");
	comp.handleInput("\t");
	comp.handleInput("\r");
	comp.handleInput("\x1b");
	assert(bar(27).includes("Esc 关闭") && closed === qBefore, "详情页按 Esc 也应回到主图");

	// 任务面板：q 在列表页才是关闭视图，Esc 是返回主图。
	comp.handleInput("k");
	assert(bar(27).includes("Esc/k 返回主图"), `任务列表底栏应为「Esc/k 返回主图」：${bar(27)}`);
	comp.handleInput("\x1b");
	assert(bar(27).includes("Esc 关闭"), "任务列表按 Esc 应返回主图");
	comp.handleInput("k");
	comp.handleInput("\r");
	assert(bar(27).includes("Esc/q 返回列表"), `任务详情底栏应显示「Esc/q 返回列表」：${bar(27)}`);
	comp.handleInput("q");
	assert(bar(27).includes("Esc/k 返回主图"), "任务详情按 q 应回到任务列表");
	comp.handleInput("\r");
	comp.handleInput("\x1b");
	assert(bar(27).includes("Esc/k 返回主图"), "任务详情按 Esc 应回到任务列表");
	comp.handleInput("k");
	assert(bar(27).includes("Esc 关闭"), "任务列表按 k 应返回主图");
});

await check("view：流水线主日志缺尾换行时自动补分隔，28 列帮助浮层不覆盖右边框", async () => {
	const { dir, paths } = freshProject("view-nl-and-narrow-help");
	try {
		mkdirSync(dirname(paths.timeline), { recursive: true });
		const first = { id: "m-no-nl", ts: 1000, from: "boss", fromLabel: "boss", to: "w1", toLabel: "w1", kind: "assign", summary: "旧消息" };
		writeFileSync(paths.timeline, JSON.stringify(first), "utf8");
		const feed = new ViewFeed();
		feed.attachTimeline(paths.timeline);
		feed.pushMessage({ from: "w1", to: "boss", kind: "report", summary: "新消息", ts: 2000 });
		const feed2 = new ViewFeed();
		feed2.attachTimeline(paths.timeline);
		const summaries = feed2.allMessages().map((m) => m.summary);
		assert(summaries.includes("旧消息") && summaries.includes("新消息"), `缺尾换行追加后两条消息都应可读：${JSON.stringify(summaries)}`);

		// 28 列下帮助浮层（boxW=24）右边框 `│` 不得被文字覆盖。
		const snap = buildViewSnapshot(makeSnapshotSource(makeTeamFixture(0, 0)), feed2, {
			inMode: true,
			bossCost: 0,
			bossTokens: 0,
			now: 2000,
		});
		const layout = computeLayout(snap, 28, 12, { page: 0, scrollY: 0, timelineMode: "compact" });
		const palette = createPalette(undefined, false);
		const lines = renderViewLines(snap, layout, palette, {
			now: 2000,
			selectedId: "boss",
			detailId: undefined,
			detailScroll: 0,
			showHelp: true,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows: [],
		});
		const geo = helpOverlayGeometry(layout, false);
		assert(geo && geo.boxW === 24, `28 列下帮助浮层应存在且宽 24：${JSON.stringify(geo)}`);
		const plainLines = lines.map((l) => stripTerminalSequences(l));
		for (let row = geo.y + 1; row < geo.y + geo.boxH - 1; row += 1) {
			const chars = [...(plainLines[row] ?? "")];
			// 28 列下帮助浮层每行左右边框列（geo.x 与 geo.x + geo.boxW - 1）都必须是 `│`，绝不被文字覆盖。
			assert(plainLines[row]?.includes("│"), `帮助浮层第 ${row} 行应含边框：${JSON.stringify(plainLines[row])}`);
			const rightSlice = plainLines[row]?.slice(geo.x, geo.x + geo.boxW) ?? "";
			assert(
				chars[geo.x] === "│" && visibleWidth(plainLines[row] ?? "") <= 28 && rightSlice.includes("│"),
				`28 列帮助浮层边框被破坏：${JSON.stringify(plainLines[row])}`,
			);
			const boxBorderCount = (plainLines[row]?.match(/│/g) ?? []).length;
			assert(boxBorderCount >= 2, `28 列帮助浮层右边框不得被文字覆盖：${JSON.stringify(plainLines[row])}`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("view：矮终端帮助浮层截断时给出未显示行数，高窗口不误报", async () => {
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(makeTeamFixture(0, 0)), feed, {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 2000,
	});
	const renderHelp = (w, h) => {
		const layout = computeLayout(snap, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		const geo = helpOverlayGeometry(layout, false);
		const lines = renderViewLines(snap, layout, createPalette(undefined, false), {
			now: 2000,
			selectedId: "boss",
			detailId: undefined,
			detailScroll: 0,
			showHelp: true,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows: [],
		}).map((l) => stripTerminalSequences(l));
		return { geo, lines };
	};
	const short = renderHelp(28, 12);
	assert(short.geo, "28×12 下帮助浮层应存在");
	const lastRow = short.lines[short.geo.y + short.geo.boxH - 2] ?? "";
	assert(/… 还有 \d+ 行放不下/.test(lastRow), `矮终端最后一行应提示未显示行数：${JSON.stringify(lastRow)}`);
	assert(short.lines[short.geo.y + short.geo.boxH - 2].includes("│"), "提示行不得覆盖左右边框");
	const tall = renderHelp(80, 40);
	assert(tall.geo && !tall.lines.some((l) => l.includes("放不下")), "高窗口放得下全部行时不得写截断提示");
	assert(tall.lines.some((l) => l.includes("淡点线")), "高窗口应完整画出最后一条图例");
});

await check("view：多级树形部门全量展示（不按两级裁剪）、树序排列且列头/列表/详情均显示父子层级", async () => {
	const team = {
		version: 1,
		createdAt: "",
		root: "/tmp/tree-view",
		departments: [
			{ name: "qa", manager: "l1_qa", members: ["l1_qa"] },
			{ name: "cache", parent: "eng", manager: "l2_cache", members: ["l2_cache", "leaf_w"] },
			{ name: "eng", manager: "l1_eng", members: ["l1_eng", "eng_w"] },
		],
		members: {
			d0: { name: "d0", codename: "小直", role: "worker", department: "", hiredAt: "", sessionFile: "" },
			l1_eng: { name: "l1_eng", codename: "林舟", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			eng_w: { name: "eng_w", codename: "小陆", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
			l2_cache: { name: "l2_cache", codename: "陈屿", role: "manager", department: "cache", hiredAt: "", sessionFile: "" },
			leaf_w: { name: "leaf_w", codename: "阿岩", role: "worker", department: "cache", hiredAt: "", sessionFile: "" },
			l1_qa: { name: "l1_qa", codename: "周宁", role: "manager", department: "qa", hiredAt: "", sessionFile: "" },
		},
	};
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 5000,
	});
	// 1) 快照树序：直属 → eng → cache（紧跟父部 eng 后）→ qa，且包含第三级底层员工阿岩（不裁剪）
	assert(
		snap.departments.map((d) => d.name).join(",") === ",eng,cache,qa",
		`视图快照应按完整部门树序排列：${snap.departments.map((d) => d.name).join(",")}`,
	);
	const cacheDept = snap.departments.find((d) => d.name === "cache");
	assert(
		cacheDept?.parent === "eng" && cacheDept?.depth === 2 && cacheDept?.pathLabel === "eng/cache",
		`子部门视图元数据不完整：${JSON.stringify(cacheDept)}`,
	);
	assert(cacheDept.members.some((m) => m.name === "leaf_w"), "视图 UI 必须展示底层叶子成员（不可按两级裁剪）");

	const palette = createPalette(undefined, false);
	const baseState = {
		now: 5000,
		selectedId: "leaf_w",
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "hidden",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	};
	// 2) 宽屏卡片模式：子部门列头显示树形前缀与父部门标
	const wideLayout = computeLayout(snap, 140, 38, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const widePlain = renderViewLines(snap, wideLayout, palette, baseState).map((l) => stripTerminalSequences(l)).join("\n");
	assert(widePlain.includes("└─ cache ↖eng") && widePlain.includes("阿岩"), `宽屏视图应显示子部门层级标与底层员工：\n${widePlain}`);

	// 3) 窄屏 list 模式：成员标签显示完整路径 [eng/cache]
	const listLayout = computeLayout(snap, 54, 16, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const listPlain = renderViewLines(snap, listLayout, palette, baseState).map((l) => stripTerminalSequences(l)).join("\n");
	assert(listPlain.includes("[eng/cache]") && listPlain.includes("阿岩"), `窄屏列表模式应显示完整部门路径：\n${listPlain}`);

	// 4) 详情面板：显示完整部门路径与上级部门
	const detailPlain = renderViewLines(snap, wideLayout, palette, { ...baseState, detailId: "leaf_w" })
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	assert(detailPlain.includes("eng/cache") && detailPlain.includes("上级部门：eng"), `成员详情页应显示父子部门层级：\n${detailPlain}`);
});

await check("view/task-and-wait-trees：k 面板四页签（在途任务树 / 递归等待树 / 含仍在途父任务的历史交付树 + 祖先面包屑详情）", async () => {
	const {
		buildInflightTaskTreeRows,
		buildWaitingTreeRows,
		buildHistoryTaskTreeRows,
	} = await load("tui/view/task-tree.js");

	const team = {
		version: 1,
		createdAt: "",
		root: "/tmp/task-tree-view",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] }],
		members: {
			m1: { name: "m1", codename: "林舟", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
			w2: { name: "w2", codename: "何明", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
		},
	};
	const feed = new ViewFeed();
	feed.onBossWait(60_000, 10_000);
	const statuses = new Map([
		["m1", { name: "m1", state: "waiting", lastEventAt: 10_000, runStartedAt: 9_000, taskId: "t-l1" }],
		["w1", { name: "w1", state: "running", lastEventAt: 10_000, runStartedAt: 9_500, taskId: "t-l2a", currentTool: "edit cache.ts" }],
	]);
	const source = {
		...makeSnapshotSource(team, { statuses }),
		waitingTargets: () => new Map([["boss", ["m1"]], ["m1", ["w1"]]]),
		inFlightTasks: () => [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "用户",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "重构缓存引擎",
				rootTaskId: "t-root",
				text: "完成全仓缓存架构升级",
				createdAt: 1_000,
			},
			{
				taskId: "t-l1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "林舟",
				department: "eng",
				state: "active",
				title: "缓存层拆分统筹",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "拆分缓存实现与监控",
				createdAt: 2_000,
			},
			{
				taskId: "t-l2a",
				assigner: "m1",
				assignerLabel: "林舟",
				target: "w1",
				targetLabel: "阿岩",
				department: "eng",
				state: "active",
				title: "实现分段锁LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "实现分段锁 LRU 淘汰逻辑",
				createdAt: 3_000,
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-l2b",
				assigner: "m1",
				assignerLabel: "林舟",
				target: "w2",
				targetLabel: "何明",
				department: "eng",
				title: "编写监控指标采集",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "编写缓存监控指标",
				outcome: "done",
				createdAt: 2_500,
				finishedAt: 8_000,
				durationMs: 5_500,
				closedBy: "m1",
				closedByLabel: "林舟",
				summary: "指标采集已完工",
			},
		],
	};
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });

	// 1) 在途任务树：t-root -> t-l1 -> t-l2a，带完整祖先链与树形前缀
	const inflightRows = buildInflightTaskTreeRows(snap);
	assert(
		inflightRows.map((r) => `${r.depth}:${r.taskId}`).join(",") === "0:t-root,1:t-l1,2:t-l2a",
		`在途任务树顺序与深度错误：${inflightRows.map((r) => `${r.depth}:${r.taskId}`).join(",")}`,
	);
	assert(
		inflightRows[2].ancestors.map((a) => a.taskId).join("->") === "t-root->t-l1",
		`叶子任务应携带完整祖先面包屑：${JSON.stringify(inflightRows[2].ancestors)}`,
	);

	// 2) 等待树：boss -> 林舟(eng) -> 阿岩(eng)，递归展开且标出 edit 工具
	const waitRows = buildWaitingTreeRows(snap);
	assert(
		waitRows.map((r) => `${r.depth}:${r.nodeId}`).join(",") === "0:boss,1:m1,2:w1",
		`等待树应递归展开 boss -> m1 -> w1：${waitRows.map((r) => `${r.depth}:${r.nodeId}`).join(",")}`,
	);
	assert(waitRows[2].statusNote.includes("edit cache.ts"), `等待树叶子应显示下游实时工具态：${waitRows[2].statusNote}`);

	// 3) 历史树：t-l2b 已结单，但其父任务 t-l1、根任务 t-root 以及同树在途兄弟 t-l2a 均被纳入并标为 live-in-history
	const histRows = buildHistoryTaskTreeRows(snap);
	assert(
		histRows.map((r) => `${r.depth}:${r.taskId}:${r.highlight ?? "closed"}`).join(",") ===
			"0:t-root:live-in-history,1:t-l1:live-in-history,2:t-l2b:closed,2:t-l2a:live-in-history",
		`历史树应纳入仍在途的父/根/兄弟任务并做特殊标记：${histRows.map((r) => `${r.depth}:${r.taskId}:${r.highlight ?? "closed"}`).join(",")}`,
	);

	// 4) 渲染四页签与详情页验证
	const layout = computeLayout(snap, 130, 32, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const palette = createPalette(undefined, false);
	const renderTab = (tasksTab, cursor = 0, detailOpen = false) =>
		renderViewLines(snap, layout, palette, {
			now: 12_000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab,
			tasksCursor: cursor,
			tasksDetailOpen: detailOpen,
			tasksDetailScroll: 0,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		})
			.map((l) => stripTerminalSequences(l))
			.join("\n");

	const inflightView = renderTab("inflight");
	assert(inflightView.includes("重构缓存引擎") && inflightView.includes("└─ ") && inflightView.includes("实现分段锁LRU"), `在途任务树应画出层级与标题：\n${inflightView}`);

	const detailView = renderTab("inflight", 2, true);
	assert(detailView.includes("任务来源：重构缓存引擎(t-root) → 缓存层拆分统筹(t-l1) → 实现分段锁LRU(当前)"), `任务详情应展示完整任务来源面包屑：\n${detailView}`);

	const waitView = renderTab("waiting");
	assert(waitView.includes("boss") && waitView.includes("林舟(eng)") && waitView.includes("阿岩(eng)") && waitView.includes("edit cache.ts"), `等待树页签应完整展示递归阻塞链：\n${waitView}`);

	const histView = renderTab("history");
	assert(histView.includes("[在途]") && histView.includes("重构缓存引擎") && histView.includes("编写监控指标采集"), `历史树应以 [在途] 特殊高亮显示尚未结单的父/根任务：\n${histView}`);
});

await check("view/scroll-clip：视口裁剪平滑滚动、局部卡片显示、路由与点击边界保护", () => {
	// 1) Canvas.withClip 裁剪边界与宽字符截断不越界。
	const c = new Canvas(16, 6);
	c.drawText(0, 0, "HEADER-LINE-KEEP", undefined, 16);
	c.drawText(0, 5, "FOOTER-LINE-KEEP", undefined, 16);
	c.withClip({ x: 1, y: 1, w: 14, h: 4 }, () => {
		// 画一个上下均超出裁剪区的框：顶边(y=0)与底边(y=5)绝不能覆盖页眉页脚。
		c.drawBox(2, 0, 10, 6, undefined, { title: " 标题 ", fill: true });
		c.drawText(4, 2, "中文内容截断测试", undefined, 12);
	});
	const cPlain = c.toLines().map((l) => stripTerminalSequences(l));
	assert(cPlain[0] === "HEADER-LINE-KEEP", `上裁剪外不得被覆盖：${JSON.stringify(cPlain[0])}`);
	assert(cPlain[5] === "FOOTER-LINE-KEEP", `下裁剪外不得被覆盖：${JSON.stringify(cPlain[5])}`);
	assert(cPlain[1].includes("│") && cPlain[4].includes("│"), `裁剪区内应保留卡片左右竖边：\n${cPlain.join("\n")}`);
	for (const line of cPlain) {
		assert(visibleWidth(line) === 16, `裁剪后每行显示宽度仍须严格为 16，实际 ${visibleWidth(line)}`);
	}

	// 2) 模拟 2 个 7 人部门，逐行滚动 scrollY = 0..maxScrollY，验证局部卡片连续可见且不留整块空白。
	const team = makeTeamFixture(2, 7);
	delete team.members.d1;
	team.departments[0].name = "修复部";
	team.departments[1].name = "审查部";
	for (const m of Object.values(team.members)) {
		if (m.department === "前端部") m.department = "修复部";
		if (m.department === "后端部") m.department = "审查部";
	}
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team);
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.3, bossTokens: 4000, now: 20_000 });
	const palette = createPalette(fakeTheme("dark"), false);

	const baseLayout = computeLayout(snap, 120, 36, { page: 0, scrollY: 0, timelineMode: "compact" });
	assert(baseLayout.maxScrollY > 7, `两列 7 人在 120x36 下应可纵向滚动，实际 maxScrollY=${baseLayout.maxScrollY}`);
	const cardsTop = baseLayout.deptArea.y + 1;
	const cardsBottom = baseLayout.deptArea.y + baseLayout.deptArea.h;

	// scrollY = 1：首行部长卡(高 7 行)仅顶边滚出 1 行，剩余 6 行必须仍显示在视口顶部，不得整卡消失。
	const layout1 = computeLayout(snap, 120, 36, { page: 0, scrollY: 1, timelineMode: "compact" });
	const m1Anchor1 = layout1.anchors.get("m1");
	assert(m1Anchor1?.visible === true && m1Anchor1.rect.y === cardsTop - 1, `scrollY=1 时部长1 应处于局部可见态：${JSON.stringify(m1Anchor1)}`);
	assert(layout1.cards.some((card) => card.id === "m1"), "scrollY=1 时部长1 必须保留在渲染卡片列表中");

	const lines1 = renderViewLines(snap, layout1, palette, {
		now: 20_000,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
	}).map((l) => stripTerminalSequences(l));
	assert(lines1[layout1.deptArea.y].includes("修复部 7人") && lines1[layout1.deptArea.y].includes("审查部 7人"), `部门标题行不得被上滚卡片覆盖：${lines1[layout1.deptArea.y]}`);
	assert(lines1[cardsTop].includes("│") && lines1[cardsTop].includes("空闲"), `scrollY=1 时 cardsTop 行应直接显示局部卡片内容而非空白：${lines1[cardsTop]}`);
	assert(lines1[cardsTop + 5].includes("└") && lines1[cardsTop + 5].includes("┘"), `scrollY=1 时 cardsTop+5 行应画出部长卡底边框：${lines1[cardsTop + 5]}`);
	assert(lines1[cardsBottom].startsWith("├"), `底部局部卡片不得越界覆盖时间线顶边框：${lines1[cardsBottom]}`);

	// scrollY = 6：仅剩底边框 1 行仍可见；scrollY = 7：完全滚出视口并标记 offscreen="up"。
	const layout6 = computeLayout(snap, 120, 36, { page: 0, scrollY: 6, timelineMode: "compact" });
	assert(layout6.anchors.get("m1")?.visible === true, "scrollY=6 时部长1 底边 1 行仍应可见");
	const layout7 = computeLayout(snap, 120, 36, { page: 0, scrollY: 7, timelineMode: "compact" });
	assert(layout7.anchors.get("m1")?.visible === false && layout7.anchors.get("m1")?.offscreen === "up", "scrollY=7 时部长1 应完全离屏并标记 up");

	// 全程遍历所有 scrollY 位置：行数、列宽、外框、标题行与消息路由均不破损。
	const anim = new MessageAnimator("on");
	const msg = feed.pushMessage({ from: "boss", to: "m1", kind: "assign", summary: "派发任务", ts: 20_000 });
	anim.enqueue(msg, 20_000, 30);
	const arrows = anim.tick(20_500);
	for (let sy = 0; sy <= baseLayout.maxScrollY; sy++) {
		const lay = computeLayout(snap, 120, 36, { page: 0, scrollY: sy, timelineMode: "compact" });
		const route = routeMessage(lay, "boss", "m1");
		assert(route && route.points.length >= 2, `scrollY=${sy} 时 boss→m1 路由不应中断`);
		for (const pt of route.points) {
			const b = lay.bossCard;
			const inBoss = pt.x > b.x && pt.x < b.x + b.w - 1 && pt.y > b.y && pt.y < b.y + b.h - 1;
			assert(!inBoss, `scrollY=${sy} 时路由不得穿入 boss 卡内部：${JSON.stringify(pt)}`);
		}
		const rendered = renderViewLines(snap, lay, palette, {
			now: 20_500,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			arrows,
		});
		assert(rendered.length === 36, `scrollY=${sy} 行数必须严格为 36`);
		for (const line of rendered) {
			assert(visibleWidth(line) === 120, `scrollY=${sy} 每行显示宽度必须严格为 120`);
		}
		const plainHeader = stripTerminalSequences(rendered[lay.deptArea.y]);
		assert(plainHeader.includes("修复部 7人") && plainHeader.includes("审查部 7人"), `scrollY=${sy} 部门标题行应完整保留：${plainHeader}`);
	}

	// 3) 鼠标点击命中保护：scrollY=2 时点击部门标题行不得误中已上滚的部长卡，点击可见区内则应命中。
	const fakeTui = { terminal: { rows: 36 }, requestRender() {} };
	const bridge = {
		getSource: () => source,
		getBossUsage: () => ({ cost: 0.3, tokens: 4000 }),
		isInMode: () => true,
		getViewConfig: () => ({ motion: "off", ascii: false }),
	};
	feed.prefs.scrollY = 2;
	feed.prefs.selectedId = undefined;
	const comp = new StewardViewComponent(fakeTui, fakeTheme("dark"), feed, bridge, [], () => {});
	comp.render(120);
	const m1Card = comp.lastLayout.cards.find((card) => card.id === "m1");
	assert(m1Card && m1Card.rect.y === cardsTop - 2, "组件布局应处于 scrollY=2 局部可见状态");
	comp.handleMouse({ type: "click", button: "left", x: m1Card.rect.x + 2, y: comp.lastLayout.deptArea.y, clickCount: 1 });
	assert(feed.prefs.selectedId === undefined, `点击部门标题行不得误中已裁掉的卡片顶部，实际选中 ${feed.prefs.selectedId}`);
	comp.handleMouse({ type: "click", button: "left", x: m1Card.rect.x + 2, y: cardsTop, clickCount: 1 });
	assert(feed.prefs.selectedId === "m1", `点击局部卡片可见行应选中 m1，实际 ${feed.prefs.selectedId}`);
	comp.dispose();
});

await check("view/tasks-width：宽屏历史树与在途树按剩余列宽完整展示，不再 20 字/36 列硬截断", async () => {
	const team = makeTeamFixture(1, 2);
	const feed = new ViewFeed();
	const longGoal = "对 HEAD dc3a500 的「rack-route 边界与重试策略」做独立复核";
	const full20Title = "组织修复部和审查部多轮审查修复回归验收";
	const source = {
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-live-long",
				assigner: "m1",
				assignerLabel: "周宁",
				target: "w1_1",
				targetLabel: "顾青",
				department: "前端部",
				state: "active",
				text: longGoal,
				createdAt: 10_000,
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-hist-long",
				assigner: "m1",
				assignerLabel: "周宁",
				target: "w1_1",
				targetLabel: "顾青",
				department: "前端部",
				text: longGoal,
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 5_000,
				durationMs: 4_000,
				closedBy: "m1",
				closedByLabel: "周宁",
				summary: "复核完成",
			},
			{
				version: 1,
				taskId: "t-hist-20c",
				assigner: "user",
				assignerLabel: "用户",
				target: "boss",
				targetLabel: "boss",
				department: "",
				title: full20Title,
				text: "长目标正文",
				outcome: "done",
				createdAt: 500,
				finishedAt: 6_000,
				durationMs: 5_500,
				closedBy: "boss",
				closedByLabel: "boss",
				summary: "全部完工",
			},
		],
	};
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });
	const palette = createPalette(fakeTheme("dark"), false);

	const wideLayout = computeLayout(snap, 140, 32, { page: 0, scrollY: 0, timelineMode: "hidden" });
	for (const tab of ["inflight", "history"]) {
		const rendered = renderViewLines(snap, wideLayout, palette, {
			now: 12_000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab: tab,
			tasksCursor: 0,
			tasksDetailOpen: false,
			tasksDetailScroll: 0,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		});
		assert(rendered.every((l) => visibleWidth(l) === 140), `${tab}@140 每行宽须严格 140`);
		const plain = rendered.map((l) => stripTerminalSequences(l)).join("\n");
		assert(plain.includes(`${longGoal} (`), `${tab}@140 宽屏应完整展示无 title 任务的 goal 且与括号间留空：\n${plain}`);
		if (tab === "history") {
			assert(plain.includes(`${full20Title} (`), `history@140 宽屏 20 个汉字标题(40列)不得被 36 列硬截断：\n${plain}`);
		}
	}

	// 窄屏下应安全截断并保留主文本与元信息之间的空格，不破宽。
	const narrowLayout = computeLayout(snap, 64, 20, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const narrowRendered = renderViewLines(snap, narrowLayout, palette, {
		now: 12_000,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		tasksOpen: true,
		tasksTab: "history",
		tasksCursor: 0,
		tasksDetailOpen: false,
		tasksDetailScroll: 0,
		filter: "all",
		timelineMode: "hidden",
		timelineCursor: 0,
		arrows: [],
	});
	assert(narrowRendered.every((l) => visibleWidth(l) === 64), "history@64 窄屏每行宽须严格 64");
	const narrowPlain = narrowRendered.map((l) => stripTerminalSequences(l)).join("\n");
	assert(/… \(/.test(narrowPlain), `窄屏截断后省略号与元信息括号间仍应保留空格：\n${narrowPlain}`);
});

await check("view/tasks-panel：列表实时缩短后 ↑/PageUp 从可见高亮行开始导航", () => {
	const team = makeTeamFixture(1, 2);
	const titles = ["任务甲正文", "任务乙正文", "任务丙正文", "任务丁正文", "任务戊正文", "任务己正文", "任务庚正文", "任务辛正文", "任务壬正文", "任务癸正文"];
	const rowsOf = (n) =>
		Array.from({ length: n }, (_, i) => ({
			taskId: `t-nav-${i}`,
			assigner: "boss",
			assignerLabel: "boss",
			target: "m1",
			targetLabel: "承远",
			department: "前端部",
			state: "active",
			text: titles[i],
			createdAt: 10_000 + i,
		}));
	let rows = rowsOf(3);
	const source = { ...makeSnapshotSource(team), inFlightTasks: () => rows, taskHistory: () => [] };
	const comp = new StewardViewComponent(
		{ terminal: { rows: 32, columns: 110 }, requestRender() {} },
		fakeTheme("dark"),
		new ViewFeed(),
		{ getSource: () => source, isInMode: () => true, getBossUsage: () => ({ cost: 0, tokens: 0 }), getViewConfig: () => ({ motion: "off", ascii: false }) },
		[],
		() => {},
	);
	const plain = () => comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
	const selected = () => plain().split("\n").find((l) => l.includes("▸")) ?? "";

	comp.handleInput("k");
	plain();
	comp.handleInput("\x1b[B");
	comp.handleInput("\x1b[B");
	plain();
	assert(comp.tasksCursor === 2 && selected().includes("任务丙正文"), `三行时下移到末行应选中丙：\n${plain()}`);

	// 实时缩短到两行：未按键前渲染只钳显示，光标仍是旧值；第一次 ↑ 应从可见末行弹到前一行。
	rows = rowsOf(2);
	plain();
	assert(comp.tasksCursor === 2, `缩短后未按键盘时光标可保留旧值，等待输入前收敛：${comp.tasksCursor}`);
	comp.handleInput("\x1b[A");
	assert(comp.tasksCursor === 0 && selected().includes("任务甲正文"), `缩为两行后第一次 ↑ 不应停在末行，应选中甲：\n${plain()}`);

	// 翻页键、PageDown、PageUp 也都从可见高亮行出发：十行末页缩到三行后 PageUp 应回到首行。
	rows = rowsOf(10);
	plain();
	comp.handleInput("\x1b[6~");
	comp.handleInput("\x1b[6~");
	plain();
	assert(comp.tasksCursor === 9 && selected().includes("任务癸正文"), `十行时两次 PageDown 应选中末行癸：${comp.tasksCursor}`);
	rows = rowsOf(3);
	plain();
	comp.handleInput("\x1b[5~");
	assert(comp.tasksCursor === 0 && selected().includes("任务甲正文"), `缩为三行后 PageUp 应从可见末行跳到首行甲：\n${plain()}`);
});

await check("view/tasks-panel：详情目标被实时清空后不再拦截导航输入", () => {
	const team = makeTeamFixture(1, 2);
	let rows = [
		{ taskId: "t-detail-a", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "承远", department: "前端部", state: "active", text: "任务甲正文", createdAt: 10_000 },
		{ taskId: "t-detail-b", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "承远", department: "前端部", state: "active", text: "任务乙正文", createdAt: 10_001 },
	];
	const source = { ...makeSnapshotSource(team), inFlightTasks: () => rows, taskHistory: () => [] };
	const comp = new StewardViewComponent(
		{ terminal: { rows: 32, columns: 110 }, requestRender() {} },
		fakeTheme("dark"),
		new ViewFeed(),
		{ getSource: () => source, isInMode: () => true, getBossUsage: () => ({ cost: 0, tokens: 0 }), getViewConfig: () => ({ motion: "off", ascii: false }) },
		[],
		() => {},
	);
	const plain = () => comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");

	comp.handleInput("k");
	plain();
	comp.handleInput("\r");
	plain();
	assert(comp.tasksDetailOpen && plain().includes("任务详情"), `列表中仍有任务时详情应正常打开：\n${plain()}`);
	comp.handleInput("2");
	assert(comp.tasksTab === "inflight", `详情打开期间数字键应仍由详情态处理：${comp.tasksTab}`);

	// 实时报表把列表清空：渲染不再画详情，键盘不能被不可见详情继续截获。
	rows = [];
	plain();
	assert(comp.tasksDetailOpen && !plain().includes("任务详情"), `列表清空后详情不应再绘制：\n${plain()}`);
	comp.handleInput("2");
	assert(comp.tasksTab === "waiting", `详情目标消失后按 2 应切到等待树页签：${comp.tasksTab}`);
	const waitingPlain = plain();
	assert(waitingPlain.includes("[2] 等待树 (0)") && !waitingPlain.includes("任务详情"), `清空后按 2 应渲染等待树页签：\n${waitingPlain}`);
	comp.handleInput("\t");
	assert(comp.tasksTab === "plans", `详情目标消失后 Tab 应继续切页签：${comp.tasksTab}`);
});
