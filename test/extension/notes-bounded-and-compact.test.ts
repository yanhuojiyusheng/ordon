import { hireStaff, isWellFormed, errorMessage, MemberMessage, NoticeRecord } from "./_receipt-fixture.ts";
import type { VizEvent } from "../../src/tui/view/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load1 from "../../src/extension/steward.ts";
import * as __load2 from "../../src/project/paths.ts";
import * as __load3 from "../../src/tools/member/index.ts";
import * as __load4 from "../../src/workflow/inject.ts";
import * as __load5 from "../../src/rack/member-tasks.ts";
import * as __load0 from "../../src/workflow/report.ts";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";


it("note cap: prependBoundedNote puts newest at 1. and trims the oldest entries from the tail when over the char cap", async () => {
	const { prependBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-"));
	try {
		const file = join(dir, "w1.md");
		for (let i = 1; i <= 10; i++) {
			prependBoundedNote(file, `2026-11-30 #${i}\nNote ${i}: ${"A".repeat(40)}`, 240);
		}
		const content = readFileSync(file, "utf8");
		expect(content.length, `the notes file must stay within the cap, actual ${content.length}`).toBeLessThanOrEqual(240);
		expect(content.startsWith("1. 2026-11-30 #10\n"), `the newest entry must sit at 1.: ${content}`).toBeTruthy();
		expect(content.includes("Note 10:") && content.includes("2. 2026-11-30 #9\n"), `second newest must sit at 2.: ${content}`).toBeTruthy();
		expect(!content.includes("#1\n") && !content.includes("Note 1: "), `the earliest entry must be trimmed: ${content}`).toBeTruthy();
		expect(content.trimEnd().endsWith("(earlier handover notes were trimmed to the cap)"), `a trailing trimming hint must be kept at the bottom: ${content}`).toBeTruthy();
		// R-19: the "hard cut from the start" fallback must not split a surrogate pair either, even when the budget cannot fit the middle marker
		// (writing UTF-8 turns a lone surrogate into U+FFFD, so the absence of replacement chars proves the pair stayed intact).
		const tight = join(dir, "w2.md");
		prependBoundedNote(tight, `${"x".repeat(17)}😀`, 19);
		const tightContent = readFileSync(tight, "utf8");
		expect(tightContent.length <= 19 && isWellFormed(tightContent) && !tightContent.includes("\uFFFD"), `a tight-budget fallback cut must not split an emoji: ${JSON.stringify(tightContent)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: with one oversized note next to old entries the final text stays within the 4000-char cap", async () => {
	const { prependBoundedNote, MAX_NOTES_CHARS } = __load0;
	expect(MAX_NOTES_CHARS, "default note cap must be 4000").toBe(4_000);
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-long-"));
	try {
		const file = join(dir, "w1.md");
		prependBoundedNote(file, "2026-11-30 old entry: do not touch exported names", 4_000);
		prependBoundedNote(file, `2026-12-01 new entry\n${"B".repeat(4_080)}`, 4_000);
		const content = readFileSync(file, "utf8");
		expect(content.length, `the notes must stay within the cap, actual ${content.length}`).toBeLessThanOrEqual(4_000);
		expect(content.startsWith("1. 2026-12-01 new entry\n") && content.includes("B".repeat(100)) && !content.includes("old entry: do not touch"), `the newest entry must be kept at 1. and the old one trimmed`).toBeTruthy();
		// The newest entry is clipped just enough to leave room for the trailing notice, so dropping the old entry is not silent.
		expect(content.includes("(earlier handover notes were trimmed to the cap)"), `dropping an old entry must write the trim notice footer: ${content.slice(-120)}`).toBeTruthy();
		// R-19: both cut points of the head+tail split can break surrogate pairs — the head ends on the high half of one emoji and the tail starts on the low half of another.
		const wide = join(dir, "w2.md");
		const entry = `${"x".repeat(1990)}😀${"y".repeat(100)}😀${"z".repeat(1990)}`;
		prependBoundedNote(wide, entry, 4_000);
		const clipped = readFileSync(wide, "utf8");
		expect(clipped.length <= 4_000 && isWellFormed(clipped) && !clipped.includes("\uFFFD") && clipped.includes("the middle was elided")
				&& clipped.startsWith(`1. ${"x".repeat(20)}`) && clipped.trimEnd().endsWith("z".repeat(20)), `head+tail trimming must not split a surrogate pair and must keep 1. head, tail and elision marker: len=${clipped.length}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: when everything fits already, no old entry may be dropped to reserve room for the hint footer", async () => {
	const { prependBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-fit-"));
	try {
		const file = join(dir, "w1.md");
		const first = "A".repeat(87);
		const second = "B".repeat(87);
		prependBoundedNote(file, first, 200);
		prependBoundedNote(file, second, 200);
		const content = readFileSync(file, "utf8");
		expect(content.length, `the cap must hold even without trimming, actual ${content.length}`).toBeLessThanOrEqual(200);
		expect(content, `newest must be 1. and older must be 2.`).toBe(`1. ${second}\n2. ${first}\n`);
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `no hint footer may be written when nothing was really trimmed`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: when maxChars is shorter than the hint footer, skip the footer rather than exceed the cap", async () => {
	const { prependBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-tiny-"));
	try {
		const file = join(dir, "w1.md");
		prependBoundedNote(file, "2026-11-30 old entry", 20);
		prependBoundedNote(file, "ABCDEFGHIJK", 20);
		const content = readFileSync(file, "utf8");
		expect(content.length, `a tiny cap must still be a hard cap, actual ${content.length}`).toBeLessThanOrEqual(20);
		expect(content, `the newest entry must survive as 1.`).toBe("1. ABCDEFGHIJK\n");
		expect(!content.includes("(earlier handover notes were trimmed to the cap)"), `the hint footer must be omitted when it does not fit: ${content}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: an explicit maxChars=0 writes nothing and never degrades to a newline or drops history", async () => {
	const { prependBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-zero-"));
	try {
		const file = join(dir, "w1.md");
		prependBoundedNote(file, "2026-11-30 old entry", 0);
		const content = readFileSync(file, "utf8");
		expect(content, `maxChars=0 must produce an empty file, actual ${JSON.stringify(content)}`).toBe("");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: when old entries are really trimmed the text ends with the hint footer and the footer counts against the cap", async () => {
	const { prependBoundedNote } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-cap-notice-"));
	try {
		const file = join(dir, "w1.md");
		// 60 chars per entry ("N. " + 60 = 63 chars/line): three entries (192 chars, no footer) fit in 200; a fourth triggers trimming.
		const body = (tag: string) => `${tag}${"C".repeat(56)}`;
		for (let i = 1; i <= 4; i++) prependBoundedNote(file, body(`#${i} `), 200);
		const content = readFileSync(file, "utf8");
		expect(content.length, `the kept entries plus footer must stay within the cap, actual ${content.length}`).toBeLessThanOrEqual(200);
		expect(content.startsWith("1. #4 "), `newest entry #4 must be 1.: ${content.slice(0, 40)}`).toBeTruthy();
		expect(content.includes("\n2. #3 "), `second newest #3 must be 2.: ${content}`).toBeTruthy();
		expect(content.trimEnd().endsWith("(earlier handover notes were trimmed to the cap)"), `once an old entry is dropped the text must end with the hint footer: ${content}`).toBeTruthy();
		expect(!content.includes("#1 "), `the earliest entry must be trimmed`).toBeTruthy();
		// The hint footer really eats the budget: 3 entries fit without footer, but 3 entries + footer > 200, so only 2 entries survive.
		expect(!content.includes("#2 "), `an uncounted footer budget would wrongly keep one extra entry: ${content}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("note cap: clipped newest entry renders the trim notice when prior non-empty notes were dropped", async () => {
	const { prependBoundedNoteEntries, NOTES_TRIM_NOTICE, MAX_NOTES_CHARS } = __load0;
	const longEntry = `new entry\n${"X".repeat(MAX_NOTES_CHARS + 200)}`;

	const dropped = prependBoundedNoteEntries(["old prior note"], longEntry, MAX_NOTES_CHARS);
	expect(dropped.trimmed, "dropping prior notes while clipping the newest must report trimmed: true").toBe(true);
	expect(dropped.entries.length, "only the clipped newest entry survives").toBe(1);
	expect(dropped.text.length, `text plus notice must stay within the cap, actual ${dropped.text.length}`).toBeLessThanOrEqual(MAX_NOTES_CHARS);
	expect(dropped.text.startsWith("1. new entry\n"), `newest entry must stay at 1.: ${dropped.text.slice(0, 40)}`).toBe(true);
	expect(dropped.text.trimEnd().endsWith(NOTES_TRIM_NOTICE), `dropped prior notes must render the trim notice: ${dropped.text.slice(-80)}`).toBe(true);

	// Clipping a lone newest entry drops nothing, so no notice may be rendered.
	const solo = prependBoundedNoteEntries([], longEntry, MAX_NOTES_CHARS);
	expect(solo.trimmed, "clipping a lone newest entry must not report trimming").toBe(false);
	expect(!solo.text.includes(NOTES_TRIM_NOTICE), "a lone clipped entry must not render the trim notice").toBe(true);
	// Whitespace-only prior entries are not real notes, so they do not trigger the notice either.
	const blanks = prependBoundedNoteEntries(["   ", ""], longEntry, MAX_NOTES_CHARS);
	expect(blanks.trimmed, "whitespace-only prior entries must not count as dropped notes").toBe(false);
	expect(!blanks.text.includes(NOTES_TRIM_NOTICE), "whitespace-only prior entries must not render the trim notice").toBe(true);
	// When the cap is too small for the notice, the hard cap wins and no over-budget footer is appended.
	const tiny = prependBoundedNoteEntries(["old prior note"], longEntry, 40);
	expect(tiny.text.length, `tiny cap must still be enforced, actual ${tiny.text.length}`).toBeLessThanOrEqual(40);
	expect(!tiny.text.includes(NOTES_TRIM_NOTICE), "a notice that cannot fit must not exceed the cap").toBe(true);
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
		await runtime.executeTask("t-c1", "w1", "first round", reportFile(paths, "t-c1", "w1"));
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
		await runtime.executeTask("t-c2", "w1", "post-compaction task", reportFile(paths, "t-c2", "w1"));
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

			// b) Valid content (inner blank lines and preserved spaces included) prepended as numbered item 1. with compact `[codename]` attribution;
			// parsing back recovers the exact multiline entry byte-for-byte.
			const legal = "first line: do not touch exported names\n\n  indented line keeps two spaces\ntrailing spaces kept  ";
			const sentLegal = await note(legal);
			expect(existsSync(file), "a valid note must be persisted").toBeTruthy();
			const written = readFileSync(file, "utf8");
			expect(written.startsWith("1. [Mia] first line: do not touch exported names\n"), `the legal note must be numbered with inline author: ${JSON.stringify(written)}`).toBeTruthy();
			expect(__load0.parseNoteEntries(written), "parseNoteEntries must round-trip multiline note whitespace byte-for-byte").toEqual([`[Mia] ${legal}`]);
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
			expect(!existsSync(notesFile(paths, "w1")), "a zero-width note must not create a file").toBeTruthy();
			const legalNote = "handoff note: check src/index.ts first";
			rt.writeNotes("w1", legalNote);
			expect(readFileSync(notesFile(paths, "w1"), "utf8"), "a legal note must be persisted as is").toBe(legalNote);
			try {
				rt.writeNotes("w1", "\u200b");
			} catch {
				// Verified, not overwritten
			}
			expect(readFileSync(notesFile(paths, "w1"), "utf8"), `a zero-width note must not overwrite existing content, actual ${JSON.stringify(readFileSync(notesFile(paths, "w1"), "utf8"))}`).toBe(legalNote);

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
			expect(readFileSync(notesFile(paths, "w1"), "utf8"), `a note with interspersed zero-width characters must persist byte for byte, actual ${JSON.stringify(readFileSync(notesFile(paths, "w1"), "utf8"))}`).toBe(mixedNote);
			const sentMixed = await note(mixedNote);
			expect(sentMixed.viz.length === 1 && sentMixed.viz[0]?.kind === "message" && sentMixed.viz[0].to === "w2", "a note with interspersed zero-width characters must emit one note event").toBeTruthy();
			expect(readFileSync(notePath, "utf8"), `the delegate note body must also keep the zero-width bytes, actual ${JSON.stringify(readFileSync(notePath, "utf8"))}`).toBe(`1. [Mia] ${mixedNote}\n`);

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

it("notes two-tier lifecycle: task notes render ahead of project notes as numbered 1. 2. 3., survive rework, and auto-clean on finish_task", async () => {
	const { readMemberTasksFromDisk } = __load5;
	const { MAX_NOTES_CHARS } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-task-notes-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
			{ name: "w1", codename: "Alex", role: "worker", department: "eng" },
			{ name: "w2", codename: "Sam", role: "worker", department: "eng" },
			{ name: "m2", codename: "Leo", role: "manager", department: "ops" },
		]);
		saveTeam(paths, team);

		const replies: MemberMessage[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		let releaseRun: (() => void) | undefined;
		const runGate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		rt.pool.runTask = async () => {
			await runGate;
			return { status: "done", text: "done" };
		};
		rt.pool.insert = async (name, text) => {
			replies.push({ name, text });
			return "";
		};
		rt.start();
		try {
			const created = await rt.createTask("w1", "Implement parser", undefined, undefined, { title: "Parser" });
			const otherTask = await rt.createTask("w2", "Update docs");

			// Validation: missing/closed taskId, wrong target owner, and over-cap replace are rejected.
			expect(() => rt.prependNotes("w1", "orphan", "boss", "t-nonexistent")).toThrow(/not found or already closed/);
			expect(() => rt.prependNotes("w1", "wrong owner", "boss", otherTask.taskId)).toThrow(/belongs to w2, not w1/);
			expect(() => rt.writeNotes("w1", "x".repeat(MAX_NOTES_CHARS + 1))).toThrow(/exceeds the 4000-character cap/);
			expect(() => rt.writeNotes("w1", "x".repeat(MAX_NOTES_CHARS + 1), created.taskId)).toThrow(/exceeds the 4000-character cap/);

			// Independent prepend per category: project notes (no taskId) and task notes (with taskId).
			rt.prependNotes("w1", "project tip old", "boss");
			rt.prependNotes("w1", "project tip new", "boss");
			rt.prependNotes("w1", "task tip old", "boss", created.taskId);
			rt.prependNotes("w1", "task tip new", "boss", created.taskId);

			// Manager in same dept can prepend task note to subordinate's task; other dept manager is denied.
			const emitNote = async (from: string, target: string, text: string, taskId?: string) => {
				replies.length = 0;
				for (const handler of rt.pool.eventHandlers) {
					handler(from, { kind: "note", requestId: "note-t", generation: 1, target, text, ...(taskId ? { taskId } : {}) });
				}
				await new Promise((resolve) => setTimeout(resolve, 0));
				return replies.map((r) => r.text).join("\n");
			};
			const mgrOk = await emitNote("m1", "w1", "manager task tip", created.taskId);
			expect(mgrOk.includes("Note recorded on task"), `same-dept manager task note must succeed: ${mgrOk}`).toBeTruthy();
			expect(mgrOk.includes("finish_wf") && !mgrOk.includes("finish_task"), `task note receipt must reference finish_wf, not finish_task: ${mgrOk}`).toBeTruthy();
			const crossDeptDenied = await emitNote("m2", "w1", "unauthorized tip", created.taskId);
			expect(!crossDeptDenied.includes("Note recorded"), `cross-dept manager task note must be denied: ${crossDeptDenied}`).toBeTruthy();

			// [NOTES] in member state block shows task notes FIRST (1. 2. 3.), then project notes (1. 2. 3.) while task is active.
			const ctx = rt.memberContextOf("w1");
			expect(ctx, "memberContextOf must return a context block").toBeTruthy();
			const state = ctx!.state;
			const taskHdrIdx = state.indexOf(`Task notes (${created.taskId} · Parser):`);
			const projHdrIdx = state.indexOf("Project notes:");
			expect(taskHdrIdx > 0 && projHdrIdx > taskHdrIdx, `Task notes must render before Project notes:\n${state}`).toBeTruthy();
			expect(
				state.includes("1. [Mia] manager task tip\n2. [boss] task tip new\n3. [boss] task tip old"),
				`task notes must be prepended newest-first as 1. 2. 3.:\n${state}`,
			).toBeTruthy();
			expect(
				state.includes("Project notes:\n1. [boss] project tip new\n2. [boss] project tip old"),
				`project notes must be prepended newest-first as 1. 2. 3.:\n${state}`,
			).toBeTruthy();

			// Both Boss getTaskText and Member readMemberTasksFromDisk expose full [TASK NOTES].
			const bossDetail = rt.getTaskText({ taskId: created.taskId });
			expect(
				bossDetail.includes("[TASK NOTES]\n1. [Mia] manager task tip\n2. [boss] task tip new\n3. [boss] task tip old"),
				`boss get_task must show full numbered [TASK NOTES]:\n${bossDetail}`,
			).toBeTruthy();
			const memberDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", created.taskId);
			expect(
				memberDetail.includes("[TASK NOTES]\n1. [Mia] manager task tip\n2. [boss] task tip new\n3. [boss] task tip old"),
				`member get_task must show full numbered [TASK NOTES]:\n${memberDetail}`,
			).toBeTruthy();

			// Release first run to enter pending_review; task notes stay attached until settled.
			releaseRun?.();
			await new Promise((resolve) => setTimeout(resolve, 50));
			const afterReview = rt.getTaskText({ taskId: created.taskId });
			expect(
				afterReview.includes("[TASK NOTES]\n1. [Mia] manager task tip"),
				`pending_review must preserve existing task notes:\n${afterReview}`,
			).toBeTruthy();

			// Mode "replace" on taskId replaces task notes cleanly.
			rt.writeNotes("w1", "1. [boss] condensed task tip", created.taskId);
			const afterReplace = rt.getTaskText({ taskId: created.taskId });
			expect(
				afterReplace.includes("[TASK NOTES]\n1. [boss] condensed task tip") && !afterReplace.includes("task tip old"),
				`writeNotes with taskId should replace task notes:\n${afterReplace}`,
			).toBeTruthy();

			// finish_task removes the task and auto-cleans task notes, while project notes stay intact.
			const finished = await rt.finishTask("boss", created.taskId, { outcome: "done", summary: "accepted" });
			expect(finished.ok, `finishTask should succeed: ${JSON.stringify(finished)}`).toBeTruthy();
			const afterFinish = rt.memberContextOf("w1")!.state;
			expect(!afterFinish.includes("condensed task tip") && !afterFinish.includes("Task notes ("), `finished task notes must be auto-cleaned:\n${afterFinish}`).toBeTruthy();
			expect(
				afterFinish.includes("[NOTES]\n1. [boss] project tip new\n2. [boss] project tip old"),
				`project notes must persist after finish_task:\n${afterFinish}`,
			).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("notes injection truncation: task notes + project notes cap at 800 chars with get_task and read pointers, and prepending invalidates scope", () => {
	const { buildMemberState } = __load4;
	const team = {
		version: 1 as const,
		createdAt: "",
		root: "/tmp/proj",
		departments: [],
		members: {
			w1: { name: "w1", codename: "Alex", role: "worker" as const, department: "", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const longTaskNote = `[boss] ${"T".repeat(600)}`;
	const longProjectNote = `1. [boss] ${"P".repeat(500)}`;
	const base = buildMemberState({
		member: team.members.w1,
		team,
		statuses: [],
		notes: longProjectNote,
		tasks: [
			{
				taskId: "t-1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				text: "do work",
				notes: [longTaskNote],
			},
		],
	});
	expect(
		base.state.includes("Task notes (t-1):") && base.state.includes("get_wf({ wfId }) / read "),
		`truncated combined [NOTES] must point to both get_wf and read:\n${base.state}`,
	).toBeTruthy();

	// Prepending a fresh task note changes the head inside the 800-char window and invalidates scope.
	const updated = buildMemberState({
		member: team.members.w1,
		team,
		statuses: [],
		notes: longProjectNote,
		tasks: [
			{
				taskId: "t-1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				text: "do work",
				notes: ["[boss] urgent fresh tip", longTaskNote],
			},
		],
	});
	expect(updated.state.includes("1. [boss] urgent fresh tip"), `fresh prepended task note must appear at 1.:\n${updated.state}`).toBeTruthy();
	expect(updated.scope, "prepending a fresh task note must invalidate scope").not.toBe(base.scope);
	expect(updated.taskScopeEntries?.["t-1"], "prepending a task note must update taskScopeEntries").not.toBe(base.taskScopeEntries?.["t-1"]);
});

it("M13: note helpers, boss/member notes, and task rec.notes redact credentials before disk and measure after redaction", async () => {
	const { writeNoteFile, prependBoundedNote } = __load0;
	const { notesFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-redact-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
			{ name: "w1", codename: "Alex", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);

		const rawSecret = String.fromCharCode(115, 107, 45, 110, 111, 116, 101, 115);
		const rawPass = String.fromCharCode(112, 119, 45, 110, 111, 116, 101, 115);
		const secret = `API_KEY=${rawSecret}`;
		const url = `https://alice:${rawPass}@example.com/repo`;
		const rawMarkers = [rawSecret, rawPass];
		const assertRedacted = (text: string, label: string) => {
			expect(!rawMarkers.some((marker) => text.includes(marker)), `${label} leaked plaintext credentials: ${text}`).toBeTruthy();
			expect(text.includes("[REDACTED]"), `${label} must contain [REDACTED]: ${text}`).toBeTruthy();
		};

		const direct = join(dir, "direct-notes.md");
		writeNoteFile(direct, `${secret} ${url}`);
		assertRedacted(readFileSync(direct, "utf8"), "writeNoteFile");
		const prepended = join(dir, "prepend-notes.md");
		prependBoundedNote(prepended, `${secret} ${url}`, 400);
		assertRedacted(readFileSync(prepended, "utf8"), "prependBoundedNote");

		// Redaction must happen before the length cap: a long URL credential clipped before its closing `@` would escape URL_CRED_RE and leak its password.
		const cappedFile = join(dir, "cap-notes.md");
		prependBoundedNote(cappedFile, `https://alice:${"p".repeat(100)}@example.com/repo`, 50);
		const capped = readFileSync(cappedFile, "utf8");
		expect(capped.length <= 50, `capped note must stay within 50 chars, actual ${capped.length}: ${capped}`).toBeTruthy();
		expect(!capped.includes("pppp") && capped.includes("[REDACTED]"), `redaction must precede clipping: ${capped}`).toBeTruthy();

		const replies: MemberMessage[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		let releaseRun: (() => void) | undefined;
		const runGate = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		rt.pool.runTask = async () => {
			await runGate;
			return { status: "done", text: "done" };
		};
		rt.pool.insert = async (name, text) => {
			replies.push({ name, text });
			return "";
		};
		rt.start();
		try {
			const noteFile = notesFile(paths, "w1");
			rt.writeNotes("w1", `boss replace ${secret} ${url}`);
			assertRedacted(readFileSync(noteFile, "utf8"), "boss writeNotes replace");
			rt.prependNotes("w1", `boss prepend ${secret} ${url}`, "boss");
			assertRedacted(readFileSync(noteFile, "utf8"), "boss prependNotes");
			for (const handler of rt.pool.eventHandlers) {
				handler("m1", { kind: "note", requestId: "note-redact-project", generation: 1, target: "w1", text: `member project ${secret} ${url}` });
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			assertRedacted(readFileSync(noteFile, "utf8"), "member project note");

			const created = await rt.createTask("w1", "Handle notes", undefined, undefined, { title: "Notes" });
			rt.writeNotes("w1", `boss task replace ${secret} ${url}`, created.taskId);
			assertRedacted(readFileSync(paths.tasks, "utf8"), "boss task writeNotes replace");
			rt.prependNotes("w1", `boss task prepend ${secret} ${url}`, "boss", created.taskId);
			assertRedacted(readFileSync(paths.tasks, "utf8"), "boss task prependNotes");
			for (const handler of rt.pool.eventHandlers) {
				handler("m1", {
					kind: "note",
					requestId: "note-redact-task",
					generation: 1,
					target: "w1",
					text: `member task ${secret} ${url}`,
					taskId: created.taskId,
				});
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			assertRedacted(readFileSync(paths.tasks, "utf8"), "member task note");
			const stored = rt.assignedTasksOf("w1").find((task) => task.taskId === created.taskId);
			expect((stored?.notes?.length ?? 0) > 0, "task rec.notes must be populated").toBeTruthy();
			assertRedacted((stored?.notes ?? []).join("\n"), "task rec.notes");
		} finally {
			releaseRun?.();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("session compaction CLI: quoted space-bearing codenames work, ambiguous unquoted targets are refused, and free-text instructions stay verbatim", async () => {
	const { runStewardCommand } = __load1;
	const compacted: Array<{ target: string; instructions?: string }> = [];
	const notices: NoticeRecord[] = [];
	const rows = [
		{ name: "w1", codename: "Ada Lovelace", role: "worker", department: "", state: "idle" },
		{ name: "Ada", codename: "Bob", role: "worker", department: "", state: "idle" },
		{ name: "w2", codename: "Sam", role: "worker", department: "", state: "idle" },
	];
	const deps = {
		runtime: {
			lines: () => rows,
			compactWork: async (target: string, instructions?: string) => {
				compacted.push({ target, instructions });
				return { ok: true, message: "compacted" };
			},
			config: { bossDelivery: "steer", language: "en" as "en" | "zh" },
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: process.cwd(), ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	const run = (command: string) => runStewardCommand(command, deps as unknown as Parameters<typeof runStewardCommand>[1]);

	await run('compact "Ada Lovelace" keep API notes');
	expect(
		compacted.at(-1)?.target === "w1" && compacted.at(-1)?.instructions === "keep API notes",
		`a quoted space-bearing target must resolve and reach compactWork with its instructions: ${JSON.stringify(compacted.at(-1))}`,
	).toBeTruthy();

	await run('compact w2 keep "API" notes');
	expect(
		compacted.at(-1)?.target === "w2" && compacted.at(-1)?.instructions === 'keep "API" notes',
		`free-text instructions must stay verbatim (including quotes): ${JSON.stringify(compacted.at(-1))}`,
	).toBeTruthy();

	await run("compact all keep interface changes");
	expect(
		compacted.at(-1)?.target === "all" && compacted.at(-1)?.instructions === "keep interface changes",
		`the all keyword with instructions must stay unchanged: ${JSON.stringify(compacted.at(-1))}`,
	).toBeTruthy();

	const beforeAmbiguous = compacted.length;
	notices.length = 0;
	await run("compact Ada Lovelace");
	expect(compacted.length, "an ambiguous unquoted compact target must not reach compactWork").toBe(beforeAmbiguous);
	const enMessage = notices.at(-1)?.text ?? "";
	expect(
		notices.at(-1)?.level === "warning" && enMessage.includes("Ada Lovelace") && enMessage.includes("w1") && enMessage.includes("Quote"),
		`ambiguous compact must refuse with candidate, internal id and quoting hint: ${JSON.stringify(notices)}`,
	).toBeTruthy();

	deps.runtime.config.language = "zh";
	notices.length = 0;
	await run("compact Ada Lovelace");
	expect(compacted.length, "ambiguous compact in zh must not reach compactWork").toBe(beforeAmbiguous);
	expect(
		notices.at(-1)?.level === "warning" && (notices.at(-1)?.text ?? "").includes("Ada Lovelace") && (notices.at(-1)?.text ?? "").includes("w1") && notices.at(-1)?.text !== enMessage,
		`the zh refusal must follow the configured language: ${JSON.stringify(notices)}`,
	).toBeTruthy();
	deps.runtime.config.language = "en";

	notices.length = 0;
	const beforeUnclosed = compacted.length;
	await run('compact "Ada Lovelace keep');
	expect(compacted.length, "an unclosed quote must not reach compactWork").toBe(beforeUnclosed);
	expect(notices.at(-1)?.level === "warning", `an unclosed quote must warn: ${JSON.stringify(notices)}`).toBeTruthy();
});

it("session compaction CLI: unmatched quotes in free-text instructions are accepted and multi-space codenames match after whitespace normalization", async () => {
	const { runStewardCommand } = __load1;
	const compacted: Array<{ target: string; instructions?: string }> = [];
	const notices: NoticeRecord[] = [];
	const rows = [
		{ name: "bob", codename: "Bob", role: "worker", department: "", state: "idle" },
		{ name: "w9", codename: "Ada  Lovelace", role: "worker", department: "", state: "idle" },
	];
	const deps = {
		runtime: {
			lines: () => rows,
			compactWork: async (target: string, instructions?: string) => {
				compacted.push({ target, instructions });
				return { ok: true, message: "compacted" };
			},
			config: { bossDelivery: "steer", language: "en" as "en" | "zh" },
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: process.cwd(), ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	const run = (command: string) => runStewardCommand(command, deps as unknown as Parameters<typeof runStewardCommand>[1]);

	await run('compact bob explain "foo');
	expect(
		compacted.at(-1)?.target === "bob" && compacted.at(-1)?.instructions === 'explain "foo',
		`an unmatched quote inside instructions must be kept verbatim: ${JSON.stringify(compacted.at(-1))}`,
	).toBeTruthy();

	await run('compact "Ada Lovelace" keep notes');
	expect(
		compacted.at(-1)?.target === "w9" && compacted.at(-1)?.instructions === "keep notes",
		`a quoted collapsed codename must resolve to the multi-space member: ${JSON.stringify(compacted.at(-1))}`,
	).toBeTruthy();

	notices.length = 0;
	const before = compacted.length;
	await run("compact Ada Lovelace");
	expect(compacted.length === before, "an unquoted span matching a multi-space codename must not compact anyone").toBe(true);
	expect(
		notices.at(-1)?.level === "warning" && (notices.at(-1)?.text ?? "").includes("w9") && (notices.at(-1)?.text ?? "").includes("Quote"),
		`the refusal must name the multi-space member and suggest quoting/id: ${JSON.stringify(notices)}`,
	).toBeTruthy();
});
