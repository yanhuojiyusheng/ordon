import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createBoardTool } from "../../src/tools/boss/board.ts";
import { createMemberBoardTool } from "../../src/tools/member/board.ts";
import { boardToolDocs } from "../../src/tools/org-tool-schemas.ts";
import {
	applyBoardMutation,
	BOARD_PREVIEW_CHARS,
	BOARD_WRITE_MAX_CHARS,
	formatBoardWriteNote,
	MANAGER_OWN_BOARD_PREVIEW_CHARS,
} from "../../src/workflow/board-edit.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((item) => item.text ?? "").join("\n");
}

it("board-edit: supports overwrite, prepend-at-top, targeted edit/delete, and enforces the 2000-char cap", () => {
	expect(BOARD_WRITE_MAX_CHARS).toBe(2000);
	expect(BOARD_PREVIEW_CHARS).toBe(800);
	expect(MANAGER_OWN_BOARD_PREVIEW_CHARS).toBe(400);

	// 1) Full overwrite + clear
	const replaced = applyBoardMutation("old", { content: "# Goal\nKeep it small" });
	expect(replaced.ok && replaced.mode === "replace" && replaced.next === "# Goal\nKeep it small").toBe(true);
	const cleared = applyBoardMutation("old", { content: "" });
	expect(cleared.ok && cleared.next === "").toBe(true);

	// 2) Prepend inserts newest entry at the top so it always appears inside the 800-char [BOARD] slice
	const prependedEmpty = applyBoardMutation("", { prepend: "- First rule" });
	expect(prependedEmpty.ok && prependedEmpty.mode === "prepend" && prependedEmpty.next === "- First rule").toBe(true);
	const prepended = applyBoardMutation("# Goal\nOld baseline", { prepend: "## Alert\nDo not touch vitest.config.ts" });
	expect(prepended.ok && prepended.mode === "prepend").toBe(true);
	if (prepended.ok) {
		expect(prepended.next).toBe("## Alert\nDo not touch vitest.config.ts\n\n# Goal\nOld baseline");
	}

	// 3) Targeted edit: unique replacement preserves `$&` literally, and empty newText deletes cleanly
	const edited = applyBoardMutation("# Goal\nBase: old-sha\n\n# Rules\nNo push", {
		oldText: "Base: old-sha",
		newText: "Base: $&-new-sha",
	});
	expect(edited.ok && edited.mode === "edit" && edited.next.includes("Base: $&-new-sha")).toBe(true);

	const deleted = applyBoardMutation("# Top\n\n- Obsolete rule\n\n# Bottom", {
		oldText: "- Obsolete rule",
		newText: "",
	});
	expect(deleted.ok && deleted.next === "# Top\n\n# Bottom").toBe(true);

	// 4) Validation failures: missing match, ambiguous match, half-edit, conflicting modes, empty prepend
	const missing = applyBoardMutation("# Goal", { oldText: "absent", newText: "x" });
	expect(missing.ok).toBe(false);
	const ambiguous = applyBoardMutation("dup\ndup", { oldText: "dup", newText: "one" });
	expect(!ambiguous.ok && ambiguous.message.includes("matched 2 places")).toBe(true);
	// Overlapping occurrences make the needle ambiguous too: a non-overlapping scan would count `aa` inside `aaa` once and
	// silently rewrite the first spot instead of asking for more context.
	const overlapping = applyBoardMutation("aaa", { oldText: "aa", newText: "X" });
	expect(!overlapping.ok && overlapping.message.includes("matched 2 places"), `overlapping matches must be refused: ${JSON.stringify(overlapping)}`).toBe(true);
	const uniqueInsideWord = applyBoardMutation("baaab", { oldText: "aaa", newText: "X" });
	expect(uniqueInsideWord.ok && uniqueInsideWord.next === "bXb", `a genuinely unique match must still apply: ${JSON.stringify(uniqueInsideWord)}`).toBe(true);
	const halfEdit = applyBoardMutation("# Goal", { oldText: "# Goal" });
	expect(!halfEdit.ok && halfEdit.message.includes("both oldText and newText")).toBe(true);
	const conflicting = applyBoardMutation("# Goal", { content: "a", prepend: "b" });
	expect(!conflicting.ok && conflicting.message.includes("only one board write mode")).toBe(true);
	const emptyPrepend = applyBoardMutation("# Goal", { prepend: "   \n  " });
	expect(!emptyPrepend.ok && emptyPrepend.message.includes("non-empty")).toBe(true);

	// 5) Hard 2000-character limit across all 3 write modes
	const exactLimit = applyBoardMutation("", { content: "a".repeat(2000) });
	expect(exactLimit.ok && exactLimit.next.length === 2000).toBe(true);

	const overReplace = applyBoardMutation("", { content: "a".repeat(2001) });
	expect(!overReplace.ok && overReplace.message.includes("2000-character limit") && overReplace.message.includes("condense the board")).toBe(true);

	const overPrepend = applyBoardMutation("a".repeat(1995), { prepend: "123456" });
	expect(!overPrepend.ok && overPrepend.message.includes("condense the board")).toBe(true);

	const overEdit = applyBoardMutation(`head ${"a".repeat(1990)}`, { oldText: "head", newText: "header-too-long" });
	expect(!overEdit.ok && overEdit.message.includes("condense the board")).toBe(true);

	// 6) Receipt notes
	expect(formatBoardWriteNote(0)).toContain("cleared");
	expect(formatBoardWriteNote(500)).toBe("(500/2000 chars)");
	expect(formatBoardWriteNote(1200)).toContain("first 800 chars");
	expect(formatBoardWriteNote(500, MANAGER_OWN_BOARD_PREVIEW_CHARS)).toContain("first 400 chars");
	expect(formatBoardWriteNote(1200, MANAGER_OWN_BOARD_PREVIEW_CHARS)).toContain("first 400 chars");

	// Tool descriptions state the real per-scope [BOARD] preview limit (manager's own department board: 400).
	expect(boardToolDocs("boss").description).toContain("first 800 chars shown inline in [BOARD]");
	expect(boardToolDocs("boss").description).not.toContain("400");
	expect(boardToolDocs("member", "eng").description).toContain("first 800 chars shown inline in [BOARD]");
	expect(boardToolDocs("member", "eng").description).toContain("400 for your own department board");
});

it("board-edit: deletion normalizes only the seam and preserves fenced code blocks and edge blank lines", () => {
	// Regression: the old delete path ran replace(/\n{3,}/g, "\n\n").trim() over the whole board, collapsing
	// consecutive blank lines inside fenced code blocks and stripping leading/trailing blank lines.
	const board = "\n\n# Board\n\n```ts\nfunc a\n\n\nfunc b\n```\n\n- obsolete\n\n## Tail\n\n";
	const deleted = applyBoardMutation(board, { oldText: "- obsolete", newText: "" });
	const expected = "\n\n# Board\n\n```ts\nfunc a\n\n\nfunc b\n```\n\n## Tail\n\n";
	expect(deleted.ok && deleted.next === expected, `delete must keep the code block byte-identical: ${JSON.stringify(deleted)}`).toBe(
		true,
	);

	// A seam without any blank line must not gain one, and an inline deletion must not introduce newlines.
	const tightSeam = applyBoardMutation("# Top\n- old\n# Bottom", { oldText: "- old\n", newText: "" });
	expect(tightSeam.ok && tightSeam.next === "# Top\n# Bottom").toBe(true);
	const inline = applyBoardMutation("baaab", { oldText: "aaa", newText: "" });
	expect(inline.ok && inline.next === "bb").toBe(true);
});

it("boss board tool: supports prepend, partial edit, 2000-char refusal, and department read-only guard", async () => {
	const { dir, paths } = freshProject("boss-board-modes");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Alex", role: "manager", department: "eng" }]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	rt.pool.setContext = async () => {};
	const tool = createBoardTool(() => rt);
	const call = (params: Record<string, unknown>) =>
		tool.execute("call-1", params as never, undefined as never, undefined as never, undefined as never);
	try {
		const w1 = await call({ content: "# Goal\nShip board v2" });
		expect(w1.isError).not.toBe(true);
		expect(textOf(w1)).toContain("(20/2000 chars)");

		const w2 = await call({ prepend: "## New rule\nKeep under 800 chars" });
		expect(w2.isError).not.toBe(true);
		expect(rt.readBoard()).toBe("## New rule\nKeep under 800 chars\n\n# Goal\nShip board v2");

		const w3 = await call({ oldText: "Ship board v2", newText: "Ship board v3" });
		expect(w3.isError).not.toBe(true);
		expect(rt.readBoard()).toContain("Ship board v3");

		// Root board preview stays 800 chars.
		const wLong = await call({ content: "r".repeat(900) });
		expect(wLong.isError).not.toBe(true);
		expect(textOf(wLong)).toContain("first 800 chars");

		// Over 2000 chars is refused without mutating disk
		const beforeOver = rt.readBoard();
		const over = await call({ prepend: "x".repeat(2000) });
		expect(over.isError).toBe(true);
		expect(textOf(over)).toContain("condense the board");
		expect(rt.readBoard()).toBe(beforeOver);

		// Combining department with prepend or oldText/newText is refused
		const badDeptPrepend = await call({ department: "eng", prepend: "nope" });
		expect(badDeptPrepend.isError).toBe(true);
		const badDeptEdit = await call({ department: "eng", oldText: "a", newText: "b" });
		expect(badDeptEdit.isError).toBe(true);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("member board tool + RPC: manager prepends, edits, deletes, and hits 2000-char cap cleanly", async () => {
	const { dir, paths } = freshProject("member-board-modes");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Alex", role: "manager", department: "eng" },
		{ name: "w1", codename: "Sam", role: "worker", department: "eng" },
	]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	rt.pool.setContext = async () => {};
	const memberTool = createMemberBoardTool(
		1,
		"eng",
		() => true,
		async (payload) => rt.handleMemberRpc("m1", payload),
	);
	const call = (params: Record<string, unknown>) =>
		memberTool.execute("call-m", params as never, undefined as never, undefined as never, undefined as never);
	try {
		const init = await call({ content: "# Eng baseline\nKeep API stable" });
		expect(init.isError).not.toBe(true);
		expect(textOf(init)).toContain("direct sub-department managers were notified");

		const prep = await call({ prepend: "## Urgent\nFreeze schema" });
		expect(prep.isError).not.toBe(true);
		expect(rt.readDepartmentBoard("eng")).toBe("## Urgent\nFreeze schema\n\n# Eng baseline\nKeep API stable");

		const patch = await call({ oldText: "Keep API stable", newText: "Keep RPC stable" });
		expect(patch.isError).not.toBe(true);
		expect(rt.readDepartmentBoard("eng")).toContain("Keep RPC stable");

		const del = await call({ oldText: "## Urgent\nFreeze schema", newText: "" });
		expect(del.isError).not.toBe(true);
		expect(rt.readDepartmentBoard("eng")).toBe("# Eng baseline\nKeep RPC stable");

		// Explicit department is read-only even when it names the caller's own department; omit department to edit.
		const beforeExplicit = rt.readDepartmentBoard("eng");
		const ownDeptWrite = await call({ department: "eng", content: "should not apply" });
		expect(ownDeptWrite.isError).toBe(true);
		expect(textOf(ownDeptWrite)).toContain("omit department to edit your own board");
		const paddedOwnDeptWrite = await call({ department: " eng ", prepend: "should not apply" });
		expect(paddedOwnDeptWrite.isError).toBe(true);
		expect(rt.readDepartmentBoard("eng")).toBe(beforeExplicit);

		// Blank department must be refused before dispatch instead of silently falling back to the caller's own board.
		const beforeBlank = rt.readDepartmentBoard("eng");
		const blankRead = await call({ department: "   " });
		expect(blankRead.isError).toBe(true);
		expect(blankRead.details.ok).toBe(false);
		expect(textOf(blankRead)).toContain("blank after trimming");
		const blankWrite = await call({ department: "  ", prepend: "accidental own-board write" });
		expect(blankWrite.isError).toBe(true);
		expect(textOf(blankWrite)).toContain("blank after trimming");
		expect(rt.readDepartmentBoard("eng")).toBe(beforeBlank);

		// department "" keeps the documented own-board behavior.
		const emptyDeptRead = await call({ department: "" });
		expect(emptyDeptRead.isError).not.toBe(true);
		expect(textOf(emptyDeptRead)).toContain("# Eng baseline");

		// A manager's own department board is injected at 400 chars, so an 850-char write must report the 400-char preview.
		const longBoard = await call({ content: "b".repeat(850) });
		expect(longBoard.isError).not.toBe(true);
		expect(textOf(longBoard)).toContain("first 400 chars");
		expect(textOf(longBoard)).not.toContain("first 800 chars");
		expect(rt.readDepartmentBoard("eng")).toBe("b".repeat(850));
		await call({ content: "# Eng baseline\nKeep RPC stable" });

		const over = await call({ content: "z".repeat(2005) });
		expect(over.isError).toBe(true);
		expect(textOf(over)).toContain("condense the board");
		expect(rt.readDepartmentBoard("eng")).toBe("# Eng baseline\nKeep RPC stable");

		const crossDept = await call({ department: "qa", prepend: "nope" });
		expect(crossDept.isError).toBe(true);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("host-board-validation: executeMemberBoard rejects whitespace-only department on raw BoardEvent without touching own board", async () => {
	const { dir, paths } = freshProject("host-board-blank");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Ada", role: "manager", department: "core" }]);
	team.departments = [{ name: "core", manager: "m1", members: ["m1"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-host-board", deliverToBoss: () => {} });
	try {
		rt.writeDepartmentBoard("core", "original core board");

		const rpc = (rt as unknown as {
			handleMemberRpc(member: string, payload: MemberRpcPayload): Promise<MemberRpcReply>;
		}).handleMemberRpc.bind(rt);

		const blankRead = await rpc("m1", { kind: "board", requestId: "req-1", generation: 1, department: "   " });
		expect(blankRead.ok).toBe(false);
		expect(blankRead.text).toContain("blank after trimming");

		const blankWrite = await rpc("m1", {
			kind: "board",
			requestId: "req-2",
			generation: 1,
			department: "\t \n",
			content: "overwritten by mistake",
		});
		expect(blankWrite.ok).toBe(false);
		expect(blankWrite.text).toContain("blank after trimming");
		expect(rt.readDepartmentBoard("core")).toBe("original core board");

		// Explicit empty string still targets the manager's own department board.
		const ownRead = await rpc("m1", { kind: "board", requestId: "req-3", generation: 1, department: "" });
		expect(ownRead.ok).toBe(true);
		expect(ownRead.text).toContain("original core board");

		// Explicit non-empty department cannot be combined with any write, even for the caller's own department.
		const explicitOwnWrite = await rpc("m1", {
			kind: "board",
			requestId: "req-4",
			generation: 1,
			department: "core",
			content: "explicit own department write",
		});
		expect(explicitOwnWrite.ok).toBe(false);
		expect(explicitOwnWrite.text).toContain("cannot be combined with any board write argument");
		expect(rt.readDepartmentBoard("core")).toBe("original core board");

		// Omitting department still writes the caller's own department board normally.
		const omittedDeptWrite = await rpc("m1", {
			kind: "board",
			requestId: "req-5",
			generation: 1,
			content: "updated core board",
		});
		expect(omittedDeptWrite.ok).toBe(true);
		expect(rt.readDepartmentBoard("core")).toBe("updated core board");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
