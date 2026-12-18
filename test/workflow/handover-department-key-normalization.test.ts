/**
 * Regression test: handover book keys and the callers deriving a department from buffered items must canonicalize
 * (trim) legacy padded department names at load, write, and query boundaries, while preserving the null-prototype
 * dictionary guarantees for prototype-like keys.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	acknowledgeHandover,
	backlog,
	clearDepartmentHandover,
	departmentOfVacated,
	handoverFile,
	loadHandover,
	push as pushHandover,
	readHandover,
	removeHandoverByTaskId,
	vacate,
} from "../../src/workflow/handover.ts";
import { freshProject } from "../helpers/fixture.ts";

const legacyItem = (id: string, taskId: string, text: string) => ({
	id,
	kind: "receipt" as const,
	from: "w1",
	to: "m1",
	taskId,
	text,
	at: 100,
});

const readRawDepartments = (paths: ReturnType<typeof freshProject>["paths"]) =>
	(
		JSON.parse(readFileSync(handoverFile(paths), "utf8")) as {
			departments: Record<
				string,
				{ vacated: Record<string, number>; items: Array<{ id: string; taskId?: string; text: string }> }
			>;
		}
	).departments;

const stubRuntimePool = (runtime: StewardRuntime): void => {
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async () => "";
};

describe("handover department key normalization", () => {
	it("loadHandover trims and merges legacy padded keys, skips empty keys, and keeps null-prototype inboxes", () => {
		const { paths } = freshProject("handover-load-trim");
		writeFileSync(
			handoverFile(paths),
			JSON.stringify({
				version: 1,
				departments: {
					" Research ": { vacated: { m1: 10 }, items: [legacyItem("a", "t-a", "first")] },
					"Research ": { vacated: { m1: 25, m2: 5 }, items: [legacyItem("b", "t-b", "second")] },
					Research: { vacated: { m3: 7 }, items: [legacyItem("c", "t-c", "third")] },
					"   ": { vacated: { ghost: 1 }, items: [legacyItem("empty", "t-empty", "empty key")] },
					"   Ops": { vacated: {}, items: [legacyItem("ops", "t-ops", "ops item")] },
				},
			}),
		);

		const book = loadHandover(paths);
		expect(Object.getPrototypeOf(book.departments), "department map stays null-prototype").toBeNull();
		expect(Object.keys(book.departments)).toEqual(["Research", "Ops"]);
		const research = book.departments.Research!;
		expect(Object.getPrototypeOf(research.vacated), "vacated map stays null-prototype").toBeNull();
		expect({ ...research.vacated }).toEqual({ m1: 25, m2: 5, m3: 7 });
		expect(research.items.map((item) => item.text)).toEqual(["first", "second", "third"]);

		expect(departmentOfVacated(book, "m1")).toBe("Research");
		expect(departmentOfVacated(book, "m2")).toBe("Research");
		expect(departmentOfVacated(book, "m3")).toBe("Research");
		expect(departmentOfVacated(book, "ghost"), "empty legacy keys are skipped").toBeUndefined();

		expect(readHandover(paths, "Research").map((item) => item.text)).toEqual(["first", "second", "third"]);
		expect(readHandover(paths, " Research ").map((item) => item.text)).toEqual(["first", "second", "third"]);
		expect(readHandover(paths, "   ")).toEqual([]);
		expect(backlog(paths).map((entry) => entry.department)).toEqual(["Research", "Ops"]);
	});

	it("write and query boundaries canonicalize department keys in the persisted book", () => {
		const { paths } = freshProject("handover-boundary-trim");
		const blank = pushHandover(paths, "   ", { kind: "receipt", from: "w1", to: "m1", text: "blank" });
		expect(blank, "push into an empty department is a no-op").toBeUndefined();
		vacate(paths, "  ", "m0");
		expect(existsSync(handoverFile(paths)), "blank writes do not create a book").toBe(false);

		vacate(paths, "  Ops  ", "m1");
		const first = pushHandover(paths, " Ops ", {
			kind: "receipt",
			from: "w1",
			to: "m1",
			taskId: "task-1",
			text: "first",
		})!;
		pushHandover(paths, "Ops ", {
			kind: "receipt",
			from: "w1",
			to: "m1",
			taskId: "task-2",
			text: "second",
		});
		pushHandover(paths, "Ops", {
			kind: "receipt",
			from: "w1",
			to: "m1",
			taskId: "task-3",
			text: "third",
		});

		// Raw disk keys must already be canonical; loadHandover's merge must not mask a padded write.
		const raw = readRawDepartments(paths);
		expect(Object.keys(raw)).toEqual(["Ops"]);
		expect(Object.keys(raw.Ops!.vacated)).toEqual(["m1"]);
		expect(raw.Ops!.items).toHaveLength(3);

		expect(departmentOfVacated(loadHandover(paths), "m1")).toBe("Ops");
		expect(readHandover(paths, "Ops")).toHaveLength(3);
		expect(readHandover(paths, " Ops ")).toHaveLength(3);
		expect(readHandover(paths, "   ")).toEqual([]);

		expect(acknowledgeHandover(paths, " Ops ", first.id), "acknowledge trims the queried department").toBe(true);
		expect(acknowledgeHandover(paths, "   ", first.id)).toBe(false);
		expect(readHandover(paths, "Ops").map((item) => item.taskId)).toEqual(["task-2", "task-3"]);

		expect(removeHandoverByTaskId(paths, "  Ops  ", "task-2"), "removeByTaskId trims the queried department").toBe(1);
		expect(removeHandoverByTaskId(paths, "Ops", "task-2")).toBe(0);
		expect(removeHandoverByTaskId(paths, "   ", "task-3")).toBe(0);
		expect(readHandover(paths, "Ops").map((item) => item.taskId)).toEqual(["task-3"]);

		clearDepartmentHandover(paths, " Ops ");
		expect(readHandover(paths, "Ops"), "clear trims the queried department").toEqual([]);
		expect(Object.hasOwn(loadHandover(paths).departments, "Ops")).toBe(false);
		expect(departmentOfVacated(loadHandover(paths), "m1")).toBeUndefined();
	});

	it("preserveFollowUps trims legacy padded fallback departments and applies LEGACY_DIRECT_NAMES to the canonical value", () => {
		const { dir, paths, team } = freshProject("handover-preserve-trim");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
			{ name: "w1", codename: "Wendy", role: "worker", department: "Research" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			stubRuntimePool(runtime);
			const internals = runtime as unknown as {
				team: { members: Record<string, { department?: string }> };
				followUpBatcher: {
					enqueue(
						owner: string,
						item: { kind: "receipt"; from: string; to?: string; department?: string; text: string },
						options?: { allowSteer?: boolean },
					): unknown;
					items(owner: string): readonly { text: string }[];
				};
				roster: { preserveFollowUps(): void };
			};
			// Legacy in-memory member carrying padding around a direct-report alias: the canonical value must hit LEGACY_DIRECT_NAMES.
			internals.team.members.w1!.department = " general ";
			internals.followUpBatcher.enqueue(
				"w1",
				{ kind: "receipt", from: "Wendy", text: "legacy direct buffer" },
				{ allowSteer: false },
			);
			// Owner is not on the roster, so the fallback comes from the item's legacy padded department.
			internals.followUpBatcher.enqueue(
				"ghost",
				{ kind: "receipt", from: "Wendy", to: "ghost", department: "  Research  ", text: "padded fallback" },
				{ allowSteer: false },
			);

			internals.roster.preserveFollowUps();

			expect(
				internals.followUpBatcher.items("w1").map((item) => item.text),
				"canonical `general` is a legacy direct alias, so its buffer is handed back instead of persisted",
			).toEqual(["legacy direct buffer"]);
			expect(internals.followUpBatcher.items("ghost")).toEqual([]);
			const raw = readRawDepartments(paths);
			expect(Object.keys(raw), "fallback department is trimmed before the write").toEqual(["Research"]);
			expect(readHandover(paths, "  Research  ").map((item) => item.text)).toEqual(["padded fallback"]);
			expect(readHandover(paths, "general")).toEqual([]);
			expect(readHandover(paths, " general ")).toEqual([]);
		} finally {
			runtime.stop();
		}
	});

	it("wait-barrier handover trims the department before persisting during shutdown", () => {
		const { dir, paths, team } = freshProject("handover-wait-barrier-trim");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
			{ name: "w1", codename: "Wendy", role: "worker", department: "Research" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			stubRuntimePool(runtime);
			const internals = runtime as unknown as {
				closing: boolean;
				followUpBatcher: {
					enqueue(
						owner: string,
						item: { kind: "receipt"; from: string; text: string },
						options?: { allowSteer?: boolean },
					): unknown;
					items(owner: string): readonly { text: string }[];
				};
				delivery: {
					handoverWaitBarrier(owner: string, department?: string, options?: { silent?: boolean }): void;
				};
			};
			internals.closing = true;
			try {
				internals.followUpBatcher.enqueue(
					"w1",
					{ kind: "receipt", from: "Wendy", text: "barrier follow-up" },
					{ allowSteer: false },
				);
				internals.delivery.handoverWaitBarrier("w1", "  Research  ");
				expect(Object.keys(readRawDepartments(paths))).toEqual(["Research"]);
				expect(readHandover(paths, "Research").map((item) => item.text)).toEqual(["barrier follow-up"]);
				expect(internals.followUpBatcher.items("w1")).toEqual([]);
			} finally {
				internals.closing = false;
			}
		} finally {
			runtime.stop();
		}
	});
});
