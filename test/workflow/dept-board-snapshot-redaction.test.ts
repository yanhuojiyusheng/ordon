/**
 * Regression for Yara Y3: department board snapshots stored in `archive/dept-board-<hash>.json` must pass through M13
 * redaction like every other board/archive write, so credentials from legacy or hand-edited boards never persist
 * unredacted in the archive JSON; a legacy unredacted snapshot is also sanitized on read.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { departmentBoardFile } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { redactCommandSecrets } from "../../src/workflow/report.js";
import {
	departmentBoardSnapshotFile,
	saveDepartmentBoardSnapshot,
	takeDepartmentBoardSnapshot,
} from "../../src/workflow/suspend.js";
import { freshProject } from "../helpers/fixture.js";

const SECRET = "dept_board_snapshot_secret_9f8e7d";
const BEARER_SECRET = "dept_board_bearer_secret_123";
const LEGACY_BOARD = [
	"# docs board",
	`API_KEY=${SECRET}`,
	`Authorization: Bearer ${BEARER_SECRET}`,
	"- keep this plain note",
].join("\n");

it("saveDepartmentBoardSnapshot redacts credentials before writing the archive JSON and take returns the redacted body", () => {
	const { paths } = freshProject("dept-board-snapshot-redact-save");
	const file = saveDepartmentBoardSnapshot(paths, "docs", LEGACY_BOARD, Date.now() + 60_000);
	const raw = readFileSync(file, "utf8");
	expect(raw, "the archive snapshot JSON must never contain the raw API key").not.toContain(SECRET);
	expect(raw, "the archive snapshot JSON must never contain the raw bearer token").not.toContain(BEARER_SECRET);
	expect(raw).toContain("- keep this plain note");
	const parsed = JSON.parse(raw) as { content: string };
	expect(parsed.content).toBe(redactCommandSecrets(LEGACY_BOARD));
	expect(takeDepartmentBoardSnapshot(paths, "docs", Date.now())).toBe(redactCommandSecrets(LEGACY_BOARD));
});

it("a legacy unredacted snapshot file on disk is redacted when taken for recall", () => {
	const { paths } = freshProject("dept-board-snapshot-redact-legacy");
	mkdirSync(paths.archive, { recursive: true });
	const file = departmentBoardSnapshotFile(paths, "docs");
	writeFileSync(file, JSON.stringify({ department: "docs", content: LEGACY_BOARD, deadline: Date.now() + 60_000 }), "utf8");
	const taken = takeDepartmentBoardSnapshot(paths, "docs", Date.now());
	expect(taken, "the unexpired snapshot must still restore").toBeTruthy();
	expect(taken, "a legacy snapshot must not restore the raw API key").not.toContain(SECRET);
	expect(taken, "a legacy snapshot must not restore the raw bearer token").not.toContain(BEARER_SECRET);
	expect(taken).toBe(redactCommandSecrets(LEGACY_BOARD));
});

it("suspendDepartment writes a redacted dept-board snapshot for a hand-edited legacy board", async () => {
	const { dir, paths } = freshProject("dept-board-snapshot-redact-suspend");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "docs" },
		{ name: "w1", codename: "Rusty", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	mkdirSync(paths.boards, { recursive: true });
	// Simulate a legacy/hand-edited board that bypassed writeDepartmentBoard's redaction.
	writeFileSync(departmentBoardFile(paths, "docs"), LEGACY_BOARD, "utf8");

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onChange: () => {} });
	rt.pool.abort = async () => {};
	rt.pool.rebindRole = async () => true;
	rt.pool.say = async () => {};
	rt.pool.setContext = async () => {};
	try {
		const dissolved = await rt.suspendDepartment("docs");
		expect(dissolved.ok, `dissolving docs must succeed: ${dissolved.message}`).toBeTruthy();
		const snapshotFile = departmentBoardSnapshotFile(paths, "docs");
		expect(existsSync(snapshotFile), "an unexpired board snapshot must exist after the dissolve").toBe(true);
		const raw = readFileSync(snapshotFile, "utf8");
		expect(raw, "archive/dept-board-*.json must not contain the raw API key").not.toContain(SECRET);
		expect(raw, "archive/dept-board-*.json must not contain the raw bearer token").not.toContain(BEARER_SECRET);
		const parsed = JSON.parse(raw) as { content: string };
		expect(parsed.content).toBe(redactCommandSecrets(LEGACY_BOARD));
	} finally {
		rt.stop();
	}
});
