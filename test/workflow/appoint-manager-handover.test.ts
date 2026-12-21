import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments, departmentBy } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { loadHandover, readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

/** The follow-up batch and the wait barriers are private on the runtime; the test only drives them, never relaxing production visibility. */
const followUpsOf = (runtime: StewardRuntime) =>
	(runtime as unknown as {
		followUpBatcher: {
			enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
			count(owner: string): number;
		};
	}).followUpBatcher;

const barriersOf = (runtime: StewardRuntime) =>
	(
		runtime as unknown as {
			waitBarriers: {
				arm(owner: string, activeTaskIds: readonly string[]): { collected: Array<Record<string, unknown>> } | undefined;
				get(owner: string): { collected: Array<Record<string, unknown>> } | undefined;
				has(owner: string): boolean;
			};
		}
	).waitBarriers;

it("appointManager: a cross-department transfer vacates the old department and parks its in-flight manager notices there", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-appoint-handover-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "q1", codename: "Quinn", role: "manager", department: "quality" },
		{ name: "wq", codename: "Wren", role: "worker", department: "quality" },
		{ name: "p1", codename: "Pia", role: "manager", department: "platform" },
		{ name: "wp", codename: "Wes", role: "worker", department: "platform" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);

	const inserts: Array<{ name?: string; text: string }> = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-appoint-handover",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	trackRuntime(rt);
	rt.pool.rebindRole = async () => true;
	rt.pool.say = async () => {};
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};

	// A receipt of the old department still buffered in the departing manager's follow-up batch, and the manager's own join barrier on the same department.
	followUpsOf(rt).enqueue(
		"q1",
		{ kind: "receipt", from: "Wren", department: "quality", taskId: "t-qa-leftover", text: "old quality receipt" },
		{ allowSteer: false },
	);
	const armed = barriersOf(rt).arm("q1", ["t-q1-barrier"]);
	expect(armed, "precondition: the departing manager holds a join barrier").toBeDefined();
	armed!.collected.push({ from: "Wren", taskId: "t-q1-barrier", text: "quality barrier receipt" });

	const result = await rt.appointManager("platform", "q1");
	expect(result.ok, result.message).toBe(true);

	const disk = loadTeam(paths);
	expect(departmentBy(disk, "platform")?.manager, "the transferred manager leads the target department").toBe("q1");
	expect(departmentBy(disk, "quality")?.manager, "the source department is left vacant").toBe("");
	expect(barriersOf(rt).has("q1"), "the departing manager's join barrier must be released instead of staying armed on the new seat").toBe(false);

	const book = loadHandover(paths);
	expect(
		typeof book.departments?.quality?.vacated?.q1,
		`the vacated source department must record the departed manager: ${JSON.stringify(book.departments?.quality)}`,
	).toBe("number");
	const parked = readHandover(paths, "quality");
	expect(
		book.departments?.platform?.vacated?.q1,
		`the vacancy must be registered only for the department the manager left, never for the one that now seats them: ${JSON.stringify(book.departments?.platform)}`,
	).toBe(undefined);
	expect(
		parked.some((item) => item.taskId === "t-qa-leftover"),
		`the old department's buffered receipt must land in its own handover book instead of following the manager to the target department: ${JSON.stringify(parked)}`,
	).toBe(true);
	expect(
		parked.some((item) => item.taskId === "t-q1-barrier"),
		`the released barrier receipt must also be parked for the old department: ${JSON.stringify(parked)}`,
	).toBe(true);
	expect(followUpsOf(rt).count("q1"), "the drained buffered receipt must not linger in the manager's follow-up batch").toBe(0);
	expect(inserts.some((entry) => entry.text.includes("old quality receipt")), `the old department's notice must not be replayed to the new seat: ${JSON.stringify(inserts)}`).toBe(false);
});
