import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boardFile, departmentBoardFile } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createBoardTool } from "../../src/tools/boss/board.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

/**
 * Simulate a second process performing a board `prepend` under the cross-process board lock.
 * Returns "WROTE" when it acquired the lock and wrote, or "LOCKED" when the lock was held by another process.
 */
function childPrepend(lockPath: string, targetPath: string, entry: string): "WROTE" | "LOCKED" {
	const script = `
import { DatabaseSync } from "node:sqlite";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
const [lockPath, targetPath, entry] = process.argv.slice(1);
const db = new DatabaseSync(lockPath);
db.exec("PRAGMA busy_timeout = 0");
try {
	db.exec("BEGIN EXCLUSIVE");
} catch {
	db.close();
	console.log("LOCKED");
	process.exit(0);
}
try {
	const current = readFileSync(targetPath, "utf8");
	const existing = current.trim();
	const next = existing ? \`\${entry}\\n\\n\${existing}\` : entry;
	const tmp = \`\${targetPath}.child-\${process.pid}.tmp\`;
	writeFileSync(tmp, next, "utf8");
	renameSync(tmp, targetPath);
} finally {
	db.close();
}
console.log("WROTE");
`;
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, lockPath, targetPath, entry], {
		encoding: "utf8",
	});
	return out.trim() === "WROTE" ? "WROTE" : "LOCKED";
}

function makeRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-board-lock-${Date.now().toString(36)}`,
		deliverToBoss: () => true,
		onChange: () => {},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.rebindRole = async () => true;
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	return rt;
}

describe("Board writes serialize read-modify-write under a cross-process lock", () => {
	it("keeps both interleaved boss root board prepends when another process writes between A's read and write", async () => {
		const { dir, paths } = freshProject("board-lock-root");
		const rt = makeRuntime(dir);
		const tool = createBoardTool(() => rt);
		const originalRead = rt.readBoard.bind(rt);
		const lockPath = join(paths.locks, "boards.sqlite");
		let retryB = false;
		let readCalls = 0;
		rt.readBoard = () => {
			const snapshot = originalRead();
			readCalls += 1;
			if (readCalls === 1) {
				// Process B tries to prepend right after A took its read snapshot.
				if (childPrepend(lockPath, boardFile(paths), "## From B") === "LOCKED") retryB = true;
			}
			return snapshot;
		};

		// Seed via the tool so the board + lock exist.
		const seed = await tool.execute("seed", { content: "# Base" } as never, undefined as never, undefined as never, undefined as never);
		expect(seed.isError).not.toBe(true);
		readCalls = 0;

		const res = await tool.execute("a", { prepend: "## From A" } as never, undefined as never, undefined as never, undefined as never);
		expect(res.isError).not.toBe(true);
		if (retryB) expect(childPrepend(lockPath, boardFile(paths), "## From B")).toBe("WROTE");

		const finalBoard = rt.readBoard();
		expect(finalBoard).toContain("## From A");
		expect(finalBoard).toContain("## From B");
	});

	it("keeps both interleaved department board prepends through member-rpc when another process writes between read and write", async () => {
		const { dir, paths } = freshProject("board-lock-dept");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Ada", role: "manager", department: "eng" }]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1"] }];
		saveTeam(paths, team);

		const rt = makeRuntime(dir);
		const lockPath = join(paths.locks, "boards.sqlite");
		const deptBoard = departmentBoardFile(paths, "eng");
		const rpc = (
			rt as unknown as {
				handleMemberRpc(member: string, payload: unknown): Promise<{ ok: boolean; text: string }>;
			}
		).handleMemberRpc.bind(rt);

		// Seed the department board + lock via the runtime write path.
		rt.writeDepartmentBoard("eng", "# Eng base");

		const originalRead = rt.readDepartmentBoard.bind(rt);
		let retryB = false;
		let readCalls = 0;
		rt.readDepartmentBoard = (department: string) => {
			const snapshot = originalRead(department);
			if (department === "eng") {
				readCalls += 1;
				if (readCalls === 1) {
					if (childPrepend(lockPath, deptBoard, "## From B") === "LOCKED") retryB = true;
				}
			}
			return snapshot;
		};

		const res = await rpc("m1", { kind: "board", requestId: "req-lock-dept", generation: 1, prepend: "## From A" });
		expect(res.ok, res.text).toBe(true);
		if (retryB) expect(childPrepend(lockPath, deptBoard, "## From B")).toBe("WROTE");

		const finalBoard = rt.readDepartmentBoard("eng");
		expect(finalBoard).toContain("## From A");
		expect(finalBoard).toContain("## From B");
	});
});
