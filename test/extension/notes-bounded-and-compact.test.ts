import { hireStaff, isWellFormed, errorMessage, MemberMessage, NoticeRecord } from "./_receipt-fixture.ts";
import type { VizEvent } from "../../src/tui/view/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load1 from "../../src/extension/steward.ts";
import * as __load2 from "../../src/project/paths.ts";
import * as __load3 from "../../src/tools/member/index.ts";
import * as __load0 from "../../src/workflow/report.ts";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";


it("笔记限长：appendBoundedNote 超出字符上限时自动裁切最早条目并保留最新笔记", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-"));
	try {
		const file = join(dir, "w1.md");
		for (let i = 1; i <= 10; i++) {
			appendBoundedNote(file, `2026-11-30 #${i}\n这是第 ${i} 条笔记：${"A".repeat(40)}`, 220);
		}
		const content = readFileSync(file, "utf8");
		expect(content.length, `笔记文件应控制在上限内，实际 ${content.length}`).toBeLessThanOrEqual(220);
		expect(content.includes("#10") && content.includes("第 10 条笔记"), `应保留最新条目：${content}`).toBeTruthy();
		expect(!content.includes("#1\n") && !content.includes("第 1 条笔记"), `最早条目应被裁切：${content}`).toBeTruthy();
		expect(content.includes("(earlier handover notes were trimmed to the cap)"), `裁切后应保留省略提示头：${content}`).toBeTruthy();
		// R-19：预算连中间标记都放不下时的「从头硬切」兜底同样不得劈开代理对
		// （utf8 落盘会把孤立代理写成 U+FFFD，因此用替换符缺席来探真）。
		const tight = join(dir, "w2.md");
		appendBoundedNote(tight, `${"x".repeat(17)}😀`, 19);
		const tightContent = readFileSync(tight, "utf8");
		expect(tightContent.length <= 19 && isWellFormed(tightContent) && !tightContent.includes("\uFFFD"), `小预算兜底裁剪不得劈半个 emoji：${JSON.stringify(tightContent)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("笔记限长：单条超长笔记与旧条目并存时，带裁剪提示的最终文本不得超过上限", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-long-"));
	try {
		const file = join(dir, "w1.md");
		// 旧的普通条目 + 8080 字符的新条目：旧实现按 maxChars-1 截取新条目，再加提示头后实测 8021 字符。
		appendBoundedNote(file, "2026-11-30 旧条目：别动导出名", 8000);
		appendBoundedNote(file, `2026-12-01 新条目\n${"B".repeat(8080)}`, 8000);
		const content = readFileSync(file, "utf8");
		expect(content.length, `带提示头的笔记也必须控制在上限内，实际 ${content.length}`).toBeLessThanOrEqual(8000);
		expect(content.includes("B".repeat(100)) && !content.includes("旧条目：别动导出名"), `应保留最新条目内容并裁掉旧条目`).toBeTruthy();
		// 单条自身就放不下时只能截掉它的头部，没有任何旧条目留存，不应谎写「早期笔记已裁剪」。
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `只截了单条尾部时不得写提示头`).toBeTruthy();
		// R-19：head+tail 两段切点都可能劈代理对——前段末位是 😀 高位、尾段首位是另一对 😀 的低位。
		const wide = join(dir, "w2.md");
		const entry = `${"x".repeat(3990)}😀${"y".repeat(100)}😀${"z".repeat(3990)}`;
		appendBoundedNote(wide, entry, 8000);
		const clipped = readFileSync(wide, "utf8");
		expect(clipped.length <= 8000 && isWellFormed(clipped) && !clipped.includes("\uFFFD") && clipped.includes("the middle was elided")
				&& clipped.startsWith("x".repeat(20)) && clipped.trimEnd().endsWith("z".repeat(20)), `head+tail 裁剪不得劈半个代理对且必须保留首尾与省略标记：len=${clipped.length}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("笔记限长：全部条目本来就放得下时不得为提示头预留空间而丢旧条目", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-fit-"));
	try {
		const file = join(dir, "w1.md");
		// 两条例目约 87 字符，渲染共 182 字符；旧实现把 22 字符提示头算进去后 203 > 200 而误裁。
		const first = "A".repeat(87);
		const second = "B".repeat(87);
		appendBoundedNote(file, first, 200);
		appendBoundedNote(file, second, 200);
		const content = readFileSync(file, "utf8");
		expect(content.length, `未裁剪时也不得超限，实际 ${content.length}`).toBeLessThanOrEqual(200);
		expect(content.includes(first) && content.includes(second), `两条都放得下就必须都保留：${content.length}`).toBeTruthy();
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `没真裁掉条目时不得写提示头`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("笔记限长：maxChars 小于提示头长度时宁可不写提示头也不能超限", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-tiny-"));
	try {
		const file = join(dir, "w1.md");
		// 提示头 + 分隔符 + 换行已超过 20 字符，旧逻辑仍会拼提示头后导致超限。
		appendBoundedNote(file, "2026-11-30 旧条目", 20);
		appendBoundedNote(file, "ABCDEFGHIJK", 20);
		const content = readFileSync(file, "utf8");
		expect(content.length, `极小上限也必须是硬上限，实际 ${content.length}`).toBeLessThanOrEqual(20);
		expect(content.trim().includes("CDEFGHIJK"), `应保留最新条目的尾部：${content}`).toBeTruthy();
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `提示头放不下时不得写提示头：${content}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("笔记限长：显式 maxChars=0 时不写任何内容，不得退化成写换行或丢历史", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-zero-"));
	try {
		const file = join(dir, "w1.md");
		appendBoundedNote(file, "2026-11-30 旧条目", 0);
		const content = readFileSync(file, "utf8");
		expect(content, `maxChars=0 必须写出空文件，实际 ${JSON.stringify(content)}`).toBe("");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("笔记限长：真裁掉旧条目时以提示头开头，且提示头计入上限预算", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-notice-"));
	try {
		const file = join(dir, "w1.md");
		// 每条 60 字符：3 条共 192 字符（无提示头）刚好放得下，第 4 条触发裁剪。
		const body = (tag: string) => `${tag}${"C".repeat(56)}`;
		for (let i = 1; i <= 4; i++) appendBoundedNote(file, body(`#${i} `), 200);
		const content = readFileSync(file, "utf8");
		expect(content.length, `提示头 + 保留条目不得超过上限，实际 ${content.length}`).toBeLessThanOrEqual(200);
		expect(content.startsWith("(earlier handover notes were trimmed to the cap)"), `丢了旧条目就应以提示头开头：${content.slice(0, 40)}`).toBeTruthy();
		expect(content.includes("#4 "), `最新条目必须保留`).toBeTruthy();
		expect(!content.includes("#1 "), `最早的条目应被裁掉`).toBeTruthy();
		// 提示头真的吃掉了预算：192（3 条无提示头）放得下，但 192+21 超限，所以只能保留 2 条。
		expect(!content.includes("#2 "), `提示头预算未计入时会错误多留一条：${content}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("会话压缩：/steward compact 拒绝运行中成员，空闲成员压缩后重置去重快照", async () => {
	const { runStewardCommand } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-compact-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);
		writeFileSync(paths.board, "共享黑板内容", "utf8");

		const compacted: Array<{ name: string; instructions?: string }> = [];
		const sent: string[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (_member, prompt) => {
			sent.push(prompt);
			return { status: "done", text: "ok" };
		};
		runtime.pool.compact = async (name, instructions) => {
			compacted.push({ name, instructions });
			return { tokensBefore: 12345, summary: "compacted" };
		};

		// 先跑一轮写入状态块。
		await runtime.executeTask("t-c1", "w1", "首轮", join(paths.reports, "t-c1.md"));
		expect((runtime.memberContextOf("w1")?.state ?? "").includes("共享黑板内容"), "首轮状态块应注入黑板").toBeTruthy();

		// 运行中拒绝 compact。
		runtime.tracker.begin("w1", "t-busy");
		const busy = await runtime.compactWork("阿一", "保留接口变更");
		expect(!busy.ok && (busy.message ?? "").includes("running"), `运行中成员应拒绝 compact：${busy.message ?? ""}`).toBeTruthy();
		expect(compacted.length, "拒绝时不应调用 pool.compact").toBe(0);

		// 空闲后通过 /steward compact 触发压缩并清零快照缓存。
		runtime.tracker.finish("w1", "done", false);
		const notices: NoticeRecord[] = [];
		await runStewardCommand("compact 阿一 仅保留未完成项", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		});
		expect(compacted.length === 1 && compacted[0]?.name === "w1" && compacted[0]?.instructions === "仅保留未完成项", `应透传目标名与压缩说明：${JSON.stringify(compacted)}`).toBeTruthy();
		expect(notices.at(-1)?.level === "info" && notices.at(-1)?.text.includes("12345"), `命令应回报压缩结果：${JSON.stringify(notices)}`).toBeTruthy();

		// 压缩后下一次派活状态块依然保持完整最新黑板。
		await runtime.executeTask("t-c2", "w1", "压缩后任务", join(paths.reports, "t-c2.md"));
		expect((sent[1] ?? "").includes("New task t-c2"), "压缩后派活应走精简触发消息").toBeTruthy();
		expect((runtime.memberContextOf("w1")?.state ?? "").includes("共享黑板内容"), "compact 后状态块仍应包含完整黑板").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M11：主管写纯空白笔记不落盘、不产生 note 事件，合法笔记逐字节原样", async () => {
	const { notesFile } = __load2;
	const { createMemberTools } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-note-blank-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
		]);
		saveTeam(paths, team);

		const viz: VizEvent[] = [];
		const replies: MemberMessage[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
			onViz: (event) => viz.push(event),
		});
		runtime.pool.insert = async (name, text) => {
			replies.push({ name, text });
			return "";
		};
		runtime.start();
		try {
			// 生产里的事件都从 RackPool.onMemberEvent 的注册表进来（同 department.mjs 的 deliver）。
			const note = async (text: string | null | undefined | number | object) => {
				viz.length = 0;
				replies.length = 0;
				for (const handler of runtime.pool.eventHandlers) {
					handler("m1", { kind: "note", requestId: "note-1", generation: 1, target: "w2", text: text as string });
				}
				await new Promise((resolve) => setTimeout(resolve, 0));
				return { viz: viz.filter((e) => e.kind === "message" && e.messageKind === "note"), reply: replies.map((r) => r.text).join("\n") };
			};
			const file = notesFile(paths, "w2");

			// a) 纯空白：一条笔记都不许落盘，也不许产生 note 事件。
			for (const blank of ["   ", "\n\t"]) {
				const sent = await note(blank);
				expect(!existsSync(file), `纯空白笔记不该创建 ${file}（内容 ${JSON.stringify(blank)}）`).toBeTruthy();
				expect(runtime.readNotes("w2"), "纯空白笔记不该写进可读取的笔记内容").toBe(undefined);
				expect(sent.viz.length, `纯空白笔记不该产生 note 事件：${JSON.stringify(sent.viz)}`).toBe(0);
				expect(sent.reply.includes("note content cannot be empty"), `纯空白笔记的回执应说清不能为空，实际：${sent.reply}`).toBeTruthy();
			}

			for (const invalid of [undefined, null, 123, {}]) {
				const sent = await note(invalid);
				expect(!existsSync(file), "非字符串笔记不该落盘").toBeTruthy();
				expect(sent.viz.length, "非字符串笔记不该产生 note 事件").toBe(0);
				expect(sent.reply.includes("note content must be a string"), `实际回执：${sent.reply}`).toBeTruthy();
			}

			// schema 层也挡一层（与 boss create_task 的 minLength 口径一致）。
			const [noteTool] = createMemberTools(["note"], 1, "manager", "docs", () => true, () => {});
			expect(noteTool?.parameters.properties.text.minLength, "成员 note 工具的 text 应带 minLength: 1").toBe(1);

			// b) 合法内容（含内部空行与保留空格）＋署名行：逐字节原样，只多署名行与收尾换行。
			const legal = "第一行：别动导出名\n\n  缩进行保留两个空格\n尾部保留空格  ";
			const sentLegal = await note(legal);
			expect(existsSync(file), "合法笔记应落盘").toBeTruthy();
			const written = readFileSync(file, "utf8");
			expect(written.startsWith(legal), `合法笔记的正文本应逐字节保留，实际：${JSON.stringify(written)}`).toBeTruthy();
			const signature = written.slice(legal.length);
			expect(/^\n\n—— 阿管 · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n$/.test(signature), `署名行格式应保持「—— <codename> · <ISO>」，实际：${JSON.stringify(signature)}`).toBeTruthy();
			expect(sentLegal.viz.length === 1 && sentLegal.viz[0]?.kind === "message" && sentLegal.viz[0].to === "w2", "合法笔记应产生一条 note 事件").toBeTruthy();
			expect(sentLegal.reply.includes("Note recorded"), `合法笔记的回执应说清已记下，实际：${sentLegal.reply}`).toBeTruthy();

			// c) 先合法再纯空白：不得追加任何署名行，内容一字不增。
			const before = readFileSync(file, "utf8");
			const sentBlank = await note("  \n ");
			expect(readFileSync(file, "utf8"), `纯空白笔记不得改动已有文件，实际：${JSON.stringify(readFileSync(file, "utf8"))}`).toBe(before);
			expect(sentBlank.viz.length, `纯空白笔记不该产生 note 事件：${JSON.stringify(sentBlank.viz)}`).toBe(0);
			expect(sentBlank.reply.includes("note content cannot be empty"), `纯空白笔记的回执应说清不能为空，实际：${sentBlank.reply}`).toBeTruthy();
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M14：零宽字符正文与笔记按「可见字符」判空，夹杂零宽时原样落盘", async () => {
	const { notesFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-invisible-body-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
			{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
		]);
		saveTeam(paths, team);

		const viz: VizEvent[] = [];
		const replies: MemberMessage[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
			onViz: (event) => viz.push(event),
		});
		rt.pool.insert = async (name, text) => {
			replies.push({ name, text });
			return "";
		};
		rt.start();
		const ledgerCount = () => rt.assignedTasksOf("w1").length;
		const diskTaskIds = () => {
			if (!existsSync(paths.tasks)) return [];
			return (JSON.parse(readFileSync(paths.tasks, "utf8")) as { tasks: Array<{ taskId: string }> }).tasks.map((t) => t.taskId);
		};
		const taskFiles = () => {
			const tasksDir = join(paths.root, "tasks");
			if (!existsSync(tasksDir)) return [];
			return readdirSync(tasksDir).filter((name) => name.endsWith(".md"));
		};
		const notePath = notesFile(paths, "w2");
		// 生产里的事件都从 RackPool.onMemberEvent 的注册表进来（同 M11 的 deliver）。
		const note = async (text: string | null | undefined | number | object) => {
			viz.length = 0;
			replies.length = 0;
			for (const handler of rt.pool.eventHandlers) {
				handler("m1", { kind: "note", requestId: "note-z", generation: 1, target: "w2", text: text as string });
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			return { viz: viz.filter((e) => e.kind === "message" && e.messageKind === "note"), reply: replies.map((r) => r.text).join("\n") };
		};
		const brief = {
			files: ["src/index.ts"],
			context: "已核实入口在 createTask",
			boundaries: "只改 src/workflow/runtime.ts",
			verify: "pnpm unit",
		};
		try {
			// a) 三种「视觉全空」的正文 + 完整契约：契约不许把它们救活成工单，账本零变动、无正文文件。
			const before = ledgerCount();
			expect(diskTaskIds().length, "前置条件：账本应为空").toBe(0);
			for (const invisible of ["\u200b", "\u200d\u200c", " \u200b "]) {
				let rejected = "";
				try {
					await rt.createTask("w1", invisible, undefined, undefined, brief);
				} catch (error) {
					rejected = errorMessage(error);
				}
				expect(rejected.includes("task text cannot be empty"), `零宽正文应被可读拒绝（内容 ${JSON.stringify(invisible)}），实际 ${JSON.stringify(rejected)}`).toBeTruthy();
				expect(ledgerCount(), `零宽正文不得进账本（内容 ${JSON.stringify(invisible)}），实际 ${before} -> ${ledgerCount()}`).toBe(before);
				expect(diskTaskIds().length, `零宽正文不得落盘（内容 ${JSON.stringify(invisible)}），实际 ${JSON.stringify(diskTaskIds())}`).toBe(0);
				expect(taskFiles().length, `零宽正文不得产生 tasks/<id>.md，实际 ${JSON.stringify(taskFiles())}`).toBe(0);
				expect(!existsSync(paths.tasks), `零宽正文不得产生 tasks.json，实际存在 ${paths.tasks}`).toBeTruthy();
			}

			// b) 笔记侧：`writeNotes()` 同一判据，零宽不落盘、也不覆盖已有合法笔记。
			for (const invisible of ["\u200b", "\u2060", " \u200b\u200c "]) {
				let rejected = "";
				try {
					rt.writeNotes("w1", invisible);
				} catch (error) {
					rejected = errorMessage(error);
				}
				expect(rejected.includes("note content cannot be empty"), `零宽笔记应被拒（内容 ${JSON.stringify(invisible)}），实际 ${JSON.stringify(rejected)}`).toBeTruthy();
			}
			expect(!existsSync(join(paths.notes, "w1.md")), "零宽笔记不得产生文件").toBeTruthy();
			const legalNote = "交接笔记：先看 src/index.ts";
			rt.writeNotes("w1", legalNote);
			expect(readFileSync(join(paths.notes, "w1.md"), "utf8"), "合法笔记应原样落盘").toBe(legalNote);
			try {
				rt.writeNotes("w1", "\u200b");
			} catch {
				// 只验证不覆盖
			}
			expect(readFileSync(join(paths.notes, "w1.md"), "utf8"), `零宽笔记不得覆盖已有内容，实际 ${JSON.stringify(readFileSync(join(paths.notes, "w1.md"), "utf8"))}`).toBe(legalNote);

			// c) delegate 笔记路径（成员走 note 事件）：同判据同文案，且不落盘。
			for (const invisible of ["\u200b", " \u200b "]) {
				const sent = await note(invisible);
				expect(!existsSync(notePath), `零宽笔记不该创建 ${notePath}（内容 ${JSON.stringify(invisible)}）`).toBeTruthy();
				expect(sent.viz.length, `零宽笔记不该产生 note 事件：${JSON.stringify(sent.viz)}`).toBe(0);
				expect(sent.reply.includes("note content cannot be empty"), `零宽笔记的回执应说清不能为空，实际：${sent.reply}`).toBeTruthy();
			}

			// d) 纯空白沿用原文案（不回归）。
			for (const blank of ["   ", "\t\n"]) {
				let rejected = "";
				try {
					await rt.createTask("w1", blank, undefined, undefined, brief);
				} catch (error) {
					rejected = errorMessage(error);
				}
				expect(rejected.includes("task text cannot be empty"), `纯空白正文仍应被拒（内容 ${JSON.stringify(blank)}），实际 ${JSON.stringify(rejected)}`).toBeTruthy();
				let noteRejected = "";
				try {
					rt.writeNotes("w1", blank);
				} catch (error) {
					noteRejected = errorMessage(error);
				}
				expect(noteRejected.includes("note content cannot be empty"), `纯空白笔记仍应被拒（内容 ${JSON.stringify(blank)}），实际 ${JSON.stringify(noteRejected)}`).toBeTruthy();
			}
			expect(ledgerCount() === before && diskTaskIds().length === 0, "纯空白对照组也不得动账本").toBeTruthy();

			// e) 反向保护：零宽只是夹杂、确有可见字符时照常受理，且落盘正文逐字节保留零宽（不做清洗）。
			const mixedBody = "补上\u200b校验逻辑";
			const task = await rt.createTask("w1", mixedBody);
			const stored = rt.assignedTasksOf("w1").find((t) => t.taskId === task.taskId);
			expect(task.taskId !== undefined && stored !== undefined, "夹杂零宽的正文应正常建单").toBeTruthy();
			expect(stored?.text, `落盘正文必须逐字节保留零宽字符，实际 ${JSON.stringify(stored?.text)}`).toBe(mixedBody);
			expect(diskTaskIds().includes(task.taskId), "夹杂零宽的正文应进任务账本").toBeTruthy();

			const mixedNote = "先看\u200bsrc/index.ts";
			rt.writeNotes("w1", mixedNote);
			expect(readFileSync(join(paths.notes, "w1.md"), "utf8"), `夹杂零宽的笔记必须逐字节原样落盘，实际 ${JSON.stringify(readFileSync(join(paths.notes, "w1.md"), "utf8"))}`).toBe(mixedNote);
			const sentMixed = await note(mixedNote);
			expect(sentMixed.viz.length === 1 && sentMixed.viz[0]?.kind === "message" && sentMixed.viz[0].to === "w2", "夹杂零宽的笔记应产生一条 note 事件").toBeTruthy();
			expect(readFileSync(notePath, "utf8").startsWith(mixedNote), `delegate 笔记的正文也必须逐字节保留零宽，实际 ${JSON.stringify(readFileSync(notePath, "utf8"))}`).toBeTruthy();

			// f) sendTalk 与 sayFocused（含 waiting 状态）同样按可见字符判空，不向成员推送纯零宽消息。
			let inserted = 0;
			rt.pool.insert = async () => {
				inserted += 1;
				return "";
			};
			const talkRes = await rt.sendTalk("boss", "w1", "\u200b\u200d");
			expect(!talkRes.ok && talkRes.message.includes("must not be empty"), `sendTalk 应拒绝纯零宽输入：${JSON.stringify(talkRes)}`).toBeTruthy();
			rt.focusOn("w1");
			rt.tracker.begin("w1", task.taskId);
			rt.tracker.observe("w1", { kind: "waiting" });
			let focusRejected = "";
			try {
				await rt.sayFocused("\u200b\u2060");
			} catch (error) {
				focusRejected = errorMessage(error);
			}
			expect(focusRejected.includes("task text cannot be empty"), `waiting 状态下 sayFocused 也应拒绝纯零宽输入：${JSON.stringify(focusRejected)}`).toBeTruthy();
			expect(inserted, `被拒的纯零宽消息不得触发 pool.insert，实际 ${inserted}`).toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
