import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { mergeTaskBrief, resolveTaskContract, resolveTaskGoal } from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("structured goal + contract persistence without splitBriefTail reverse-parsing", () => {
	it("persists goal and contract as independent JSON fields and preserves field-shaped lines in goal across updateTask", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-contract-storage-"));
		tmpDirs.push(dir);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.releaseMemberDir = async () => {};
		let release: (() => void) | undefined;
		rt.pool.runTask = async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { status: "done", text: "done" };
		};

		const trickyGoal = [
			"Refactor parser documentation.",
			"- files: example-in-goal.ts",
			"- verify: keep this literal line in goal",
			"API_KEY=ghp_1234567890abcdef123456",
		].join("\n");

		const created = await rt.createTask("w1", trickyGoal, "boss", undefined, {
			files: ["src/token-trace.ts", "src/secret-helper.ts"],
			writeScope: ["src/token-trace.ts"],
			context: "Use TOKEN=sk-secretvalue12345 only in test mocks.",
			boundaries: ["Do not touch src/other.ts", "Keep grep a | b intact"],
			verify: "pnpm unit",
		});

		const rawJson = JSON.parse(readFileSync(paths.tasks, "utf8")) as {
			tasks: Array<{ taskId: string; goal?: string; contract?: Record<string, unknown>; text: string }>;
		};
		const diskRow = rawJson.tasks.find((t) => t.taskId === created.taskId)!;
		expect(diskRow.goal).toBeDefined();
		expect(diskRow.goal).toContain("- files: example-in-goal.ts");
		expect(diskRow.goal).toContain("- verify: keep this literal line in goal");
		expect(diskRow.goal).not.toContain("ghp_1234567890abcdef123456");
		expect(diskRow.contract).toEqual({
			files: ["src/token-trace.ts", "src/secret-helper.ts"],
			writeScope: ["src/token-trace.ts"],
			context: "Use TOKEN=[REDACTED] only in test mocks.",
			boundaries: ["Do not touch src/other.ts", "Keep grep a | b intact"],
			verify: "pnpm unit",
		});

		// Update only `verify`: structured goal and boundaries (including `|`) must survive completely intact!
		const updated = await rt.updateTask("boss", created.taskId, { verify: "pnpm check" });
		expect(updated.ok, updated.message).toBe(true);

		const after = readTaskLedger(paths).get(created.taskId)!;
		expect(after.goal).toContain("- files: example-in-goal.ts");
		expect(after.goal).toContain("- verify: keep this literal line in goal");
		expect(after.contract?.files).toEqual(["src/token-trace.ts", "src/secret-helper.ts"]);
		expect(after.contract?.boundaries).toEqual(["Do not touch src/other.ts", "Keep grep a | b intact"]);
		expect(after.contract?.verify).toBe("pnpm check");
		expect(resolveTaskGoal(after)).toBe(after.goal);
		expect(resolveTaskContract(after)).toEqual(after.contract);

		release?.();
	});

	it("mergeTaskBrief prefers structured goal/contract and skips reverse-parsing currentText", () => {
		const merged = mergeTaskBrief(
			"corrupted display text\n- files: wrong.ts",
			{ verify: "pnpm unit" },
			{ files: ["src/part, draft.ts"], boundaries: ["a | b"] },
			"Real goal\n- files: literal line in goal",
		);
		expect(merged.goal).toBe("Real goal\n- files: literal line in goal");
		expect(merged.files).toEqual(["src/part, draft.ts"]);
		expect(merged.contract?.boundaries).toEqual(["a | b"]);
		expect(merged.contract?.verify).toBe("pnpm unit");
	});

	it("remains backward-compatible when reading legacy tasks.json rows without goal/contract", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-contract-legacy-"));
		tmpDirs.push(dir);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{
						taskId: "t-legacy-1",
						target: "w1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "Legacy goal line\n- files: src/a.ts, src/b.ts\n- verify: pnpm test",
						reportPath: join(dir, "r.md"),
						state: "active",
						createdAt: Date.now(),
					},
				],
			}),
			"utf8",
		);

		const row = readTaskLedger(paths).get("t-legacy-1")!;
		expect(resolveTaskGoal(row)).toBe("Legacy goal line");
		expect(resolveTaskContract(row)).toEqual({
			files: ["src/a.ts", "src/b.ts"],
			verify: "pnpm test",
		});
	});
});
