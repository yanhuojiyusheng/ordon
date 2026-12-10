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


it("note cap: appendBoundedNote trims the earliest entries and keeps the newest note when over the char cap", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-"));
	try {
		const file = join(dir, "w1.md");
		for (let i = 1; i <= 10; i++) {
			appendBoundedNote(file, `2026-11-30 #${i}\nNote ${i}: ${"A".repeat(40)}`, 220);
		}
		const content = readFileSync(file, "utf8");
		expect(content.length, `the notes file must stay within the cap, actual ${content.length}`).toBeLessThanOrEqual(220);
		expect(content.includes("#10") && content.includes("Note 10:"), `the newest entry must survive: ${content}`).toBeTruthy();
		expect(!content.includes("#1\n") && !content.includes("Note 1: "), `the earliest entry must be trimmed: ${content}`).toBeTruthy();
		expect(content.includes("(earlier handover notes were trimmed to the cap)"), `a trimming hint header must be kept: ${content}`).toBeTruthy();
		// R-19: the "hard cut from the start" fallback must not split a surrogate pair either, even when the budget cannot fit the middle marker
		// (writing UTF-8 turns a lone surrogate into U+FFFD, so the absence of replacement chars proves the pair stayed intact).
		const tight = join(dir, "w2.md");
		appendBoundedNote(tight, `${"x".repeat(17)}😀`, 19);
		const tightContent = readFileSync(tight, "utf8");
		expect(tightContent.length <= 19 && isWellFormed(tightContent) && !tightContent.includes("\uFFFD"), `a tight-budget fallback cut must not split an emoji: ${JSON.stringify(tightContent)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: with one oversized note next to old entries the final text including the trimming hint stays within the cap", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-long-"));
	try {
		const file = join(dir, "w1.md");
		// Old plain entry plus a new 8080-char entry: the old implementation truncated the new entry at maxChars-1 and still measured 8021 chars once the hint header was added.
		appendBoundedNote(file, "2026-11-30 old entry: do not touch exported names", 8000);
		appendBoundedNote(file, `2026-12-01 new entry\n${"B".repeat(8080)}`, 8000);
		const content = readFileSync(file, "utf8");
		expect(content.length, `the notes with the hint header must also stay within the cap, actual ${content.length}`).toBeLessThanOrEqual(8000);
		expect(content.includes("B".repeat(100)) && !content.includes("old entry: do not touch"), `the newest entry must be kept and the old one trimmed`).toBeTruthy();
		// When a single entry cannot fit at all only its head is trimmed and no older entry survives, so the output must not claim that early notes were trimmed.
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `trimming only one entry must not write a hint header`).toBeTruthy();
		// R-19: both cut points of the head+tail split can break surrogate pairs — the head ends on the high half of one emoji and the tail starts on the low half of another.
		const wide = join(dir, "w2.md");
		const entry = `${"x".repeat(3990)}😀${"y".repeat(100)}😀${"z".repeat(3990)}`;
		appendBoundedNote(wide, entry, 8000);
		const clipped = readFileSync(wide, "utf8");
		expect(clipped.length <= 8000 && isWellFormed(clipped) && !clipped.includes("\uFFFD") && clipped.includes("the middle was elided")
				&& clipped.startsWith("x".repeat(20)) && clipped.trimEnd().endsWith("z".repeat(20)), `head+tail trimming must not split a surrogate pair and must keep the head, tail and elision marker: len=${clipped.length}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: when everything fits already, no old entry may be dropped to reserve room for the hint header", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-fit-"));
	try {
		const file = join(dir, "w1.md");
		// Two entries of about 87 chars render to 182 chars; the old implementation added the 22-char hint header, hit 203 > 200 and trimmed wrongly.
		const first = "A".repeat(87);
		const second = "B".repeat(87);
		appendBoundedNote(file, first, 200);
		appendBoundedNote(file, second, 200);
		const content = readFileSync(file, "utf8");
		expect(content.length, `the cap must hold even without trimming, actual ${content.length}`).toBeLessThanOrEqual(200);
		expect(content.includes(first) && content.includes(second), `when both fit, both must be kept: ${content.length}`).toBeTruthy();
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `no hint header may be written when nothing was really trimmed`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: when maxChars is shorter than the hint header, skip the header rather than exceed the cap", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-tiny-"));
	try {
		const file = join(dir, "w1.md");
		// The hint header plus separator plus newline already exceeds 20 chars, yet the old logic still appended it and overflowed.
		appendBoundedNote(file, "2026-11-30 old entry", 20);
		appendBoundedNote(file, "ABCDEFGHIJK", 20);
		const content = readFileSync(file, "utf8");
		expect(content.length, `a tiny cap must still be a hard cap, actual ${content.length}`).toBeLessThanOrEqual(20);
		expect(content.trim().includes("CDEFGHIJK"), `the tail of the newest entry must survive: ${content}`).toBeTruthy();
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `the hint header must be omitted when it does not fit: ${content}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: an explicit maxChars=0 writes nothing and never degrades to a newline or drops history", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-zero-"));
	try {
		const file = join(dir, "w1.md");
		appendBoundedNote(file, "2026-11-30 old entry", 0);
		const content = readFileSync(file, "utf8");
		expect(content, `maxChars=0 must produce an empty file, actual ${JSON.stringify(content)}`).toBe("");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: when old entries are really trimmed the text starts with the hint header and the header counts against the cap", async () => {
	const { appendBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-notice-"));
	try {
		const file = join(dir, "w1.md");
		// 60 chars per entry: three entries (192 chars, no hint header) just fit; a fourth one triggers trimming.
		const body = (tag: string) => `${tag}${"C".repeat(56)}`;
		for (let i = 1; i <= 4; i++) appendBoundedNote(file, body(`#${i} `), 200);
		const content = readFileSync(file, "utf8");
		expect(content.length, `the hint header plus kept entries must stay within the cap, actual ${content.length}`).toBeLessThanOrEqual(200);
		expect(content.startsWith("(earlier handover notes were trimmed to the cap)"), `once an old entry is dropped the text must start with the hint header: ${content.slice(0, 40)}`).toBeTruthy();
		expect(content.includes("#4 "), `the newest entry must survive`).toBeTruthy();
		expect(!content.includes("#1 "), `the earliest entry must be trimmed`).toBeTruthy();
		// The hint header really eats the budget: 192 (three entries, no header) fits, but 192+21 overflows, so only two entries survive.
		expect(!content.includes("#2 "), `an uncounted header budget would wrongly keep one extra entry: ${content}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("session compaction: /steward compact refuses running members and resets the dedupe snapshot after compacting an idle one", async () => {
	const { runStewardCommand } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-compact-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);
		writeFileSync(paths.board, "shared board content", "utf8");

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

		// Run one round so the status block gets written.
		await runtime.executeTask("t-c1", "w1", "first round", join(paths.reports, "t-c1.md"));
		expect((runtime.memberContextOf("w1")?.state ?? "").includes("shared board content"), "the first-round status block must inject the board").toBeTruthy();

		// compact is refused while running.
		runtime.tracker.begin("w1", "t-busy");
		const busy = await runtime.compactWork("Alex", "keep only interface changes");
		expect(!busy.ok && (busy.message ?? "").includes("running"), `a running member must be refused: ${busy.message ?? ""}`).toBeTruthy();
		expect(compacted.length, "a refusal must not call pool.compact").toBe(0);

		// Once idle, `/steward compact` triggers compaction and clears the snapshot cache.
		runtime.tracker.finish("w1", "done", false);
		const notices: NoticeRecord[] = [];
		await runStewardCommand("compact Alex keep unfinished items only", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		});
		expect(compacted.length === 1 && compacted[0]?.name === "w1" && compacted[0]?.instructions === "keep unfinished items only", `the target name and instructions must be forwarded: ${JSON.stringify(compacted)}`).toBeTruthy();
		expect(notices.at(-1)?.level === "info" && notices.at(-1)?.text.includes("12345"), `the command must report the compaction result: ${JSON.stringify(notices)}`).toBeTruthy();

		// After compaction the next dispatch status block still carries the full up-to-date board.
		await runtime.executeTask("t-c2", "w1", "post-compaction task", join(paths.reports, "t-c2.md"));
		expect((sent[1] ?? "").includes("New task t-c2"), "a dispatch after compaction must use the slim trigger message").toBeTruthy();
		expect((runtime.memberContextOf("w1")?.state ?? "").includes("shared board content"), "the status block after compaction must still carry the full board").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M11: whitespace-only manager notes are not persisted and emit no note event, legal notes are kept byte for byte", async () => {
	const { notesFile } = __load2;
	const { createMemberTools } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-note-blank-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
			{ name: "w2", codename: "Sam", role: "worker", department: "docs" },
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
			// In production events arrive through the RackPool.onMemberEvent registry (same as deliver in department.mjs).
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

			// a) Whitespace only: no note may be persisted and no note event may be emitted.
			for (const blank of ["   ", "\n\t"]) {
				const sent = await note(blank);
				expect(!existsSync(file), `a whitespace-only note must not create ${file} (content ${JSON.stringify(blank)})`).toBeTruthy();
				expect(runtime.readNotes("w2"), "a whitespace-only note must not become readable notes content").toBe(undefined);
				expect(sent.viz.length, `a whitespace-only note must emit no note event: ${JSON.stringify(sent.viz)}`).toBe(0);
				expect(sent.reply.includes("note content cannot be empty"), `the whitespace-only reply must say the content cannot be empty, actual: ${sent.reply}`).toBeTruthy();
			}

			for (const invalid of [undefined, null, 123, {}]) {
				const sent = await note(invalid);
				expect(!existsSync(file), "a non-string note must not be persisted").toBeTruthy();
				expect(sent.viz.length, "a non-string note must emit no note event").toBe(0);
				expect(sent.reply.includes("note content must be a string"), `actual reply: ${sent.reply}`).toBeTruthy();
			}

			// The schema layer blocks it too (same minLength rule as boss create_task).
			const [noteTool] = createMemberTools(["note"], 1, "manager", "docs", () => true, () => {});
			expect(noteTool?.parameters.properties.text.minLength, "the member note tool text must carry minLength: 1").toBe(1);

			// b) Valid content (inner blank lines and preserved spaces included) plus a signature line: byte-for-byte identical, with only the signature and a trailing newline added.
			const legal = "first line: do not touch exported names\n\n  indented line keeps two spaces\ntrailing spaces kept  ";
			const sentLegal = await note(legal);
			expect(existsSync(file), "a valid note must be persisted").toBeTruthy();
			const written = readFileSync(file, "utf8");
			expect(written.startsWith(legal), `the legal note body must be preserved byte for byte, actual: ${JSON.stringify(written)}`).toBeTruthy();
			const signature = written.slice(legal.length);
			expect(/^\n\n—— Mia · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n$/.test(signature), `the signature line must keep the "—— <codename> · <ISO>" shape, actual: ${JSON.stringify(signature)}`).toBeTruthy();
			expect(sentLegal.viz.length === 1 && sentLegal.viz[0]?.kind === "message" && sentLegal.viz[0].to === "w2", "a legal note must emit one note event").toBeTruthy();
			expect(sentLegal.reply.includes("Note recorded"), `the legal-note reply must say it was recorded, actual: ${sentLegal.reply}`).toBeTruthy();

			// c) Valid first, whitespace-only later: no signature line may be appended and the content must not grow by a single character.
			const before = readFileSync(file, "utf8");
			const sentBlank = await note("  \n ");
			expect(readFileSync(file, "utf8"), `a whitespace-only note must not change an existing file, actual: ${JSON.stringify(readFileSync(file, "utf8"))}`).toBe(before);
			expect(sentBlank.viz.length, `a whitespace-only note must emit no note event: ${JSON.stringify(sentBlank.viz)}`).toBe(0);
			expect(sentBlank.reply.includes("note content cannot be empty"), `the whitespace-only reply must say the content cannot be empty, actual: ${sentBlank.reply}`).toBeTruthy();
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M14: zero-width bodies and notes are judged empty by visible characters, and interspersed zero-width bytes persist untouched", async () => {
	const { notesFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-invisible-body-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
			{ name: "w2", codename: "Sam", role: "worker", department: "docs" },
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
		// In production events arrive through the RackPool.onMemberEvent registry (same as M11's deliver).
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
			context: "verified the entry point is createTask",
			boundaries: "only src/workflow/runtime.ts",
			verify: "pnpm unit",
		};
		try {
			// a) Three visually empty bodies plus a complete contract: the contract must not revive them into tasks — zero ledger change, no body file.
			const before = ledgerCount();
			expect(diskTaskIds().length, "precondition: the ledger must be empty").toBe(0);
			for (const invisible of ["\u200b", "\u200d\u200c", " \u200b "]) {
				let rejected = "";
				try {
					await rt.createTask("w1", invisible, undefined, undefined, brief);
				} catch (error) {
					rejected = errorMessage(error);
				}
				expect(rejected.includes("task text cannot be empty"), `zero-width task text must be rejected readably (content ${JSON.stringify(invisible)}), actual ${JSON.stringify(rejected)}`).toBeTruthy();
				expect(ledgerCount(), `a zero-width body must not enter the ledger (content ${JSON.stringify(invisible)}), actual ${before} -> ${ledgerCount()}`).toBe(before);
				expect(diskTaskIds().length, `a zero-width body must not be persisted (content ${JSON.stringify(invisible)}), actual ${JSON.stringify(diskTaskIds())}`).toBe(0);
				expect(taskFiles().length, `a zero-width body must not produce tasks/<id>.md, actual ${JSON.stringify(taskFiles())}`).toBe(0);
				expect(!existsSync(paths.tasks), `a zero-width body must not produce tasks.json, actual exists: ${paths.tasks}`).toBeTruthy();
			}

			// b) Notes side: `writeNotes()` applies the same rule — zero-width text is not persisted and does not overwrite an existing valid note.
			for (const invisible of ["\u200b", "\u2060", " \u200b\u200c "]) {
				let rejected = "";
				try {
					rt.writeNotes("w1", invisible);
				} catch (error) {
					rejected = errorMessage(error);
				}
				expect(rejected.includes("note content cannot be empty"), `zero-width notes must be rejected (content ${JSON.stringify(invisible)}), actual ${JSON.stringify(rejected)}`).toBeTruthy();
			}
			expect(!existsSync(join(paths.notes, "w1.md")), "a zero-width note must not create a file").toBeTruthy();
			const legalNote = "handoff note: check src/index.ts first";
			rt.writeNotes("w1", legalNote);
			expect(readFileSync(join(paths.notes, "w1.md"), "utf8"), "a legal note must be persisted as is").toBe(legalNote);
			try {
				rt.writeNotes("w1", "\u200b");
			} catch {
				// Verified, not overwritten
			}
			expect(readFileSync(join(paths.notes, "w1.md"), "utf8"), `a zero-width note must not overwrite existing content, actual ${JSON.stringify(readFileSync(join(paths.notes, "w1.md"), "utf8"))}`).toBe(legalNote);

			// c) The delegate note path (members go through note events): same rule, same copy, and nothing is persisted.
			for (const invisible of ["\u200b", " \u200b "]) {
				const sent = await note(invisible);
				expect(!existsSync(notePath), `zero-width notes must not create ${notePath} (content ${JSON.stringify(invisible)}`).toBeTruthy();
				expect(sent.viz.length, `a zero-width note must emit no note event: ${JSON.stringify(sent.viz)}`).toBe(0);
				expect(sent.reply.includes("note content cannot be empty"), `the zero-width reply must say the content cannot be empty, actual: ${sent.reply}`).toBeTruthy();
			}

			// d) Whitespace-only input keeps the original copy (no regression).
			for (const blank of ["   ", "\t\n"]) {
				let rejected = "";
				try {
					await rt.createTask("w1", blank, undefined, undefined, brief);
				} catch (error) {
					rejected = errorMessage(error);
				}
				expect(rejected.includes("task text cannot be empty"), `whitespace-only task text must still be rejected (content ${JSON.stringify(blank)}), actual ${JSON.stringify(rejected)}`).toBeTruthy();
				let noteRejected = "";
				try {
					rt.writeNotes("w1", blank);
				} catch (error) {
					noteRejected = errorMessage(error);
				}
				expect(noteRejected.includes("note content cannot be empty"), `whitespace-only notes must still be rejected (content ${JSON.stringify(blank)}), actual ${JSON.stringify(noteRejected)}`).toBeTruthy();
			}
			expect(ledgerCount() === before && diskTaskIds().length === 0, "the whitespace control group must not touch the ledger either").toBeTruthy();

			// e) Inverse guard: when zero-width chars are merely interspersed and visible characters exist the text is accepted, and the persisted body keeps the zero-width bytes untouched (no sanitising).
			const mixedBody = "add \u200bvalidation logic";
			const task = await rt.createTask("w1", mixedBody);
			const stored = rt.assignedTasksOf("w1").find((t) => t.taskId === task.taskId);
			expect(task.taskId !== undefined && stored !== undefined, "a body with interspersed zero-width characters must create a task normally").toBeTruthy();
			expect(stored?.text, `the persisted body must keep the zero-width bytes, actual ${JSON.stringify(stored?.text)}`).toBe(mixedBody);
			expect(diskTaskIds().includes(task.taskId), "a body with interspersed zero-width characters must enter the task ledger").toBeTruthy();

			const mixedNote = "look at \u200bsrc/index.ts";
			rt.writeNotes("w1", mixedNote);
			expect(readFileSync(join(paths.notes, "w1.md"), "utf8"), `a note with interspersed zero-width characters must persist byte for byte, actual ${JSON.stringify(readFileSync(join(paths.notes, "w1.md"), "utf8"))}`).toBe(mixedNote);
			const sentMixed = await note(mixedNote);
			expect(sentMixed.viz.length === 1 && sentMixed.viz[0]?.kind === "message" && sentMixed.viz[0].to === "w2", "a note with interspersed zero-width characters must emit one note event").toBeTruthy();
			expect(readFileSync(notePath, "utf8").startsWith(mixedNote), `the delegate note body must also keep the zero-width bytes, actual ${JSON.stringify(readFileSync(notePath, "utf8"))}`).toBeTruthy();

			// f) sendTalk and sayFocused (waiting state included) also judge emptiness by visible characters, so no zero-width-only message reaches a member.
			let inserted = 0;
			rt.pool.insert = async () => {
				inserted += 1;
				return "";
			};
			const talkRes = await rt.sendTalk("boss", "w1", "\u200b\u200d");
			expect(!talkRes.ok && talkRes.message.includes("must not be empty"), `sendTalk must reject zero-width-only input: ${JSON.stringify(talkRes)}`).toBeTruthy();
			rt.focusOn("w1");
			rt.tracker.begin("w1", task.taskId);
			rt.tracker.observe("w1", { kind: "waiting" });
			let focusRejected = "";
			try {
				await rt.sayFocused("\u200b\u2060");
			} catch (error) {
				focusRejected = errorMessage(error);
			}
			expect(focusRejected.includes("task text cannot be empty"), `sayFocused must reject zero-width-only input even in the waiting state: ${JSON.stringify(focusRejected)}`).toBeTruthy();
			expect(inserted, `a rejected zero-width-only message must not trigger pool.insert, actual ${inserted}`).toBe(0);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
