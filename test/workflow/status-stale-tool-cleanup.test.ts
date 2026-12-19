import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { statusFile, stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StatusTracker } from "../../src/workflow/status.ts";

const dirs: string[] = [];

function freshPaths(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-stale-tool-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
	saveTeam(paths, team);
	return { dir, paths, file: statusFile(paths, "w1") };
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("interrupted recovery clears stale currentTool, currentToolName and lastOperation from memory and disk", () => {
	const { paths, file } = freshPaths("recover");
	setStatus(paths, {
		name: "w1",
		state: "running",
		lastEventAt: 1_000,
		runStartedAt: 1_000,
		currentTool: "bash: echo hi",
		currentToolName: "bash",
		lastOperation: "tool bash started",
	});
	const seeded = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	expect(seeded.currentTool, "precondition: stale tool line exists on disk").toBe("bash: echo hi");
	expect(seeded.currentToolName, "precondition: stale tool name exists on disk").toBe("bash");
	expect(seeded.lastOperation, "precondition: stale operation exists on disk").toBe("tool bash started");

	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.hydrate();
	const recovered = tracker.get("w1");
	expect(recovered?.state).toBe("interrupted");
	expect(recovered?.currentTool).toBeUndefined();
	expect(recovered?.currentToolName).toBeUndefined();
	expect(recovered?.lastOperation).toBeUndefined();

	const persisted = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	expect(persisted).not.toHaveProperty("currentTool");
	expect(persisted).not.toHaveProperty("currentToolName");
	expect(persisted).not.toHaveProperty("lastOperation");
});

it("markDead clears currentTool, currentToolName and lastOperation in memory and persisted status", () => {
	const { paths, file } = freshPaths("dead");
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1", "T-1");
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "echo hi" } });
	const running = tracker.get("w1");
	expect(running?.currentTool, "precondition: running status has a tool line").toBeTruthy();
	expect(running?.currentToolName, "precondition: running status has a tool name").toBe("bash");
	expect(running?.lastOperation, "precondition: running status has an operation").toBe("tool bash started");

	tracker.markDead("w1");
	const dead = tracker.get("w1");
	expect(dead?.state).toBe("dead");
	expect(dead?.currentTool).toBeUndefined();
	expect(dead?.currentToolName).toBeUndefined();
	expect(dead?.lastOperation).toBeUndefined();

	const persisted = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	expect(persisted).not.toHaveProperty("currentTool");
	expect(persisted).not.toHaveProperty("currentToolName");
	expect(persisted).not.toHaveProperty("lastOperation");
});

it("markPaused clears stale currentTool, currentToolName and lastOperation in memory and persisted status", () => {
	const { paths, file } = freshPaths("paused");
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1", "T-1");
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "echo hi" } });
	const running = tracker.get("w1");
	expect(running?.currentTool, "precondition: running status has a tool line").toBeTruthy();
	expect(running?.currentToolName, "precondition: running status has a tool name").toBe("bash");
	expect(running?.lastOperation, "precondition: running status has an operation").toBe("tool bash started");

	tracker.markPaused("w1", "T-1");
	const paused = tracker.get("w1");
	expect(paused?.state).toBe("interrupted");
	expect(paused?.currentTool).toBeUndefined();
	expect(paused?.currentToolName).toBeUndefined();
	expect(paused?.lastOperation).toBeUndefined();

	const persisted = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	expect(persisted).not.toHaveProperty("currentTool");
	expect(persisted).not.toHaveProperty("currentToolName");
	expect(persisted).not.toHaveProperty("lastOperation");
});
