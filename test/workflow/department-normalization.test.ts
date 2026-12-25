import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadApproval } from "../../src/team/approval.ts";
import { authorize } from "../../src/team/authz.ts";
import { departmentBy } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, writeDepartmentBoard } from "../../src/team/team.ts";
import type { Member } from "../../src/team/types.ts";
import { createMemberTools } from "../../src/tools/member/index.ts";
import { acknowledgeHandover, backlog, handoverFile, push as pushHandover, readHandover, removeHandoverByTaskId } from "../../src/workflow/handover.ts";
import { profileKey, profileStorageOf } from "../../src/workflow/member-profile.ts";
import { approveHireForHost, type HiringHooks } from "../../src/workflow/roster/hiring.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";
import { runtimeInternals } from "./_ledger-fixture.ts";
import { freshRepo, internals } from "./_worktree-fixture.ts";

describe("approval-department-normalization", () => {
	/**
	 * Legacy pending approval requests may persist `applicant.department` with outer whitespace
	 * (e.g. " Research "). Parsing and the manager hire gate must normalize it to the canonical
	 * department name; otherwise a legitimate manager hire is rejected during approval recheck.
	 */
	type RuntimeRosterAccess = {
		readonly host: RuntimeHost;
		readonly roster: { hiringHooks(): HiringHooks };
	};

	it("approving a legacy pending hire with a padded applicant department admits the member into the canonical department", async () => {
		const { dir, paths } = freshProject("approval-dept-normalization");
		writeFileSync(
			paths.team,
			`${JSON.stringify(
				{
					departments: [{ name: "Research", manager: "lead" }],
					members: {
						lead: { name: "lead", codename: "Lead", role: "manager", department: "Research", generation: 1 },
					},
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
		writeFileSync(
			paths.approval,
			`${JSON.stringify(
				{
					version: 1,
					id: "hire-legacy-padded-applicant",
					kind: "hire",
					status: "pending",
					requestedAt: Date.now(),
					reason: "pending legacy request",
					first: false,
					members: [{ name: "w1", codename: "Wen", role: "worker", department: "Research" }],
					applicant: { name: "lead", generation: 1, department: " Research " },
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {}, onWarning: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "" });
		rt.pool.insert = async () => "";
		trackRuntime(rt);

		const access = rt as unknown as RuntimeRosterAccess;
		const result = await approveHireForHost(access.host, access.roster.hiringHooks());

		expect(result.status, `a padded legacy applicant department must not reject the hire: ${result.message}`).not.toBe("rejected");
		expect(result.ok && result.status === "admitted", result.message).toBe(true);
		const team = loadTeam(paths);
		expect(team.members.w1?.department).toBe("Research");
		expect(departmentBy(team, "Research")?.members).toContain("w1");
		const approval = loadApproval(paths);
		expect(approval?.status).toBe("approved");
		expect(approval?.applicant?.department).toBe("Research");
	});
});

describe("manager-receipt-department-normalization", () => {
	/**
	 * Regression test: a manager receipt must be stored under the canonical (trimmed) department key even when a legacy
	 * roster member carries whitespace around `member.department` (e.g. " Research "). Otherwise the handover book key
	 * diverges from the canonical department name and the receipt can never be read, replayed, or cleaned up.
	 */

	const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

	it("manager-receipt-department-normalization: a legacy whitespace department still lands in the canonical handover book", async () => {
		const { dir, paths, team } = freshProject("manager-receipt-dept-norm");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
			{ name: "w1", codename: "Alex", role: "worker", department: "Research" },
		]);
		// Legacy roster data: the department card is canonical "Research" while the member entry still carries padding.
		team.members.m1!.department = " Research ";
		saveTeam(paths, team);

		const inserts: { name: string; text: string }[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => {},
		});
		try {
			runtime.tracker.hydrate();
			runtime.pool.setMemberDir = async () => {};
			runtime.pool.releaseMemberDir = async () => {};
			runtime.pool.setContext = async () => {};
			runtime.pool.abort = async () => {};
			runtime.pool.say = async () => {};
			runtime.pool.insert = async (name, text) => {
				inserts.push({ name, text });
				return "";
			};

			// Loading normalizes the legacy whitespace department to the canonical name, so the paused replies land in the canonical book.
			const loaded = runtime.reload().members.m1!;
			expect(loaded.department, "loadTeam must normalize legacy member.department to the canonical department").toBe("Research");
			const generation = loaded.generation ?? 1;

			// Pause the manager so replyToManagerForHost takes the silent durable handover branch.
			runtime.tracker.begin("m1");
			await runtime.pauseWork();
			expect(runtime.tracker.get("m1")?.state, "m1 must be interrupted after pauseWork").toBe("interrupted");

			const delivery = runtimeInternals(runtime).delivery;
			await delivery.replyToManager({ name: "m1", generation }, "receipt: first paused reply");
			await delivery.replyToManager({ name: "m1", generation }, "receipt: second paused reply");

			// Backlog and read must find the receipts under the canonical department, never the raw whitespace key.
			expect(backlog(paths), "backlog must report only the canonical department key").toEqual([
				{ department: "Research", count: 2, vacated: [] },
			]);
			const persistedDepartments = Object.keys(
				(JSON.parse(readFileSync(handoverFile(paths), "utf8")) as { departments: Record<string, unknown> }).departments,
			);
			expect(persistedDepartments, "no handover entry may be written under the raw whitespace key").toEqual(["Research"]);

			const stored = readHandover(paths, "Research");
			expect(stored, "canonical read must return both pause-stored receipts").toHaveLength(2);
			expect(stored.map((item) => item.text).join("\n")).toContain("receipt: first paused reply");
			expect(stored.map((item) => item.text).join("\n")).toContain("receipt: second paused reply");
			expect(stored.every((item) => item.kind === "receipt" && item.from === "steward" && item.to === "m1")).toBe(true);

			// Explicit remove by canonical key: acknowledge one receipt, then remove a task-tagged stale entry by task id.
			const second = stored.find((item) => item.text.includes("receipt: second paused reply"))!;
			expect(acknowledgeHandover(paths, "Research", second.id), "acknowledge must remove by canonical department").toBe(true);
			expect(readHandover(paths, "Research"), "only the remaining receipt stays in the canonical book").toHaveLength(1);
			pushHandover(paths, "Research", {
				kind: "receipt",
				from: "w1",
				to: "m1",
				taskId: "task-stale-legacy",
				text: "receipt: stale task entry",
			});
			expect(removeHandoverByTaskId(paths, "Research", "task-stale-legacy"), "removeHandoverByTaskId must clean the canonical book").toBe(1);
			expect(readHandover(paths, "Research")).toHaveLength(1);

			// Replay: resume the paused manager; the remaining receipt must be delivered from the canonical book and then acked.
			const resumed = await runtime.resumeWork();
			expect(resumed.ok, "resumeWork must succeed").toBe(true);
			await tick();
			expect(
				inserts.some((item) => item.name === "m1" && item.text.includes("receipt: first paused reply")),
				`the paused receipt must replay to m1 after resume, actual inserts: ${JSON.stringify(inserts)}`,
			).toBe(true);
			expect(readHandover(paths, "Research"), "replay must acknowledge and clear the canonical handover entry").toHaveLength(0);
			expect(backlog(paths), "backlog must be empty after replay").toEqual([]);
		} finally {
			runtime.stop();
		}
	});
});

describe("member-profile-department-normalization", () => {
	function freshGitRepo(tag: string): string {
		return freshTemplateRepo(tag, { branch: "master", files: { ".gitignore": ".steward-tmp-owner.json\n", "README.md": "# fixture\n" }, userName: "Test", userEmail: "test@example.com", commitMessage: "init repo" });
	}

	function setupRuntime(tag: string) {
		const dir = freshGitRepo(tag);
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: `sess-${tag}`,
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		return { dir, rt };
	}

	function profileRecord(name: string, modules: Record<string, { count: number; lastAt: number }>) {
		return {
			name,
			generation: 1,
			doneCount: 1,
			firstPassCount: 1,
			reworkCount: 0,
			modules,
			recentTasks: [],
			updatedAt: 1_000,
		};
	}

	describe("member profile department normalization", () => {
		it("aggregates manager department modules when a legacy department snapshot carries outer whitespace", () => {
			const { rt } = setupRuntime("profile-dept-normalization");
			hireMembers(rt.team, rt.paths, [
				{ name: "lead", codename: "Lead", role: "manager", department: "Research" },
				{ name: "submgr", codename: "Submgr", role: "manager", department: "Research Sub", parentDepartment: "Research" },
				{ name: "w1", codename: "W1", role: "worker", department: "Research" },
				{ name: "w2", codename: "W2", role: "worker", department: "Research Sub" },
				{ name: "w3", codename: "W3", role: "worker", department: "" },
			]);
			saveTeam(rt.paths, rt.team);
			// Simulate a legacy roster snapshot whose manager department was persisted with outer whitespace.
			rt.team.members.lead!.department = " Research ";
			saveTeam(rt.paths, rt.team);

			const storage = profileStorageOf(rt.paths);
			mkdirSync(storage.profilesPath.replace(/\/[^/]+$/, ""), { recursive: true });
			writeFileSync(
				storage.profilesPath,
				JSON.stringify({
					version: 1,
					profiles: {
						[profileKey("w1", 1)]: profileRecord("w1", { workflow: { count: 2, lastAt: 2_000 } }),
						[profileKey("w2", 1)]: profileRecord("w2", { team: { count: 3, lastAt: 3_000 } }),
						[profileKey("w3", 1)]: profileRecord("w3", { outsider: { count: 9, lastAt: 4_000 } }),
					},
				}),
				"utf8",
			);

			const detailed = rt.getMemberProfilesText({ member: "lead", includeAll: true });
			expect(detailed).toContain("[dept: Research]");
			expect(detailed).not.toContain("[dept:  Research ]");
			expect(detailed).toContain("dept modules:");
			expect(detailed).toMatch(/workflow\s+2 tasks/);
			expect(detailed).toMatch(/team\s+3 tasks/);
			expect(detailed).not.toContain("outsider");

			const list = rt.getMemberProfilesText({ includeAll: true });
			expect(list).toContain("dept modules: team (3), workflow (2)");
			expect(list).not.toContain("dept modules: team (3), workflow (2), outsider");
		});
	});
});

describe("member-wire-department-normalization", () => {
	/** Captured bindRole identity for one member (the subset the rack forwards into createMemberTools). */
	type BoundIdentity = { name: string; up?: string; department?: string; parentDepartment?: string };
	/** Pool methods the case wraps to observe wire()'s binding without spawning rack children. */
	type PoolHooks = {
		bindRole: (
			name: string,
			role: string,
			prompt?: string,
			identity?: { codename?: string; up?: string; department?: string; parentDepartment?: string },
		) => void;
		setContext: (name: string, context: unknown) => Promise<void>;
	};
	/** Minimal shape of the private wire() entry point under test. */
	type WireHost = { wire(member: Member): void };
	/** Minimal view of the report tool's model-facing contract. */
	type ReportToolView = { name?: string; description?: string; promptSnippet?: string };

	it("workflow/member-wire-department-normalization: legacy whitespace department binds trimmed department/parentDepartment and keeps nested manager report docs", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-wire-dept-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			const team = loadTeam(paths);
			hireMembers(team, paths, [
				{ name: "m1", codename: "Corey", role: "manager", department: "Core" },
				{ name: "m2", codename: "Rita", role: "manager", department: "Research" },
				{ name: "w1", codename: "Wren", role: "worker", department: "Research" },
			]);
			team.departments = [
				{ name: "Core", manager: "m1", members: ["m1"] },
				{ name: "Research", parent: "Core", manager: "m2", members: ["m2", "w1"] },
			];
			// Legacy roster on disk: the department table uses the canonical name, while the member still carries surrounding whitespace.
			team.members.m2!.department = " Research ";
			saveTeam(paths, team);
			writeDepartmentBoard(paths, "Core", "Global core board");
			writeDepartmentBoard(paths, "Research", "Research team board");

			const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
			const bound: BoundIdentity[] = [];
			const contexts: Array<{ name: string; context: unknown }> = [];
			const pool = rt.pool as unknown as PoolHooks;
			const originalBindRole = pool.bindRole.bind(pool);
			pool.bindRole = (name, role, prompt, identity) => {
				bound.push({ name, up: identity?.up, department: identity?.department, parentDepartment: identity?.parentDepartment });
				originalBindRole(name, role, prompt, identity);
			};
			pool.setContext = async (name, context) => {
				contexts.push({ name, context });
			};
			try {
				const manager = rt.team.members.m2;
				expect(manager?.department, "loading legacy data should normalize the whitespace department").toBe("Research");
				expect(rt.team.departments.find((dept) => dept.name === "Research")?.manager, "m2 should still be seated in Research").toBe("m2");

				(rt as unknown as WireHost).wire(manager!);

				const identity = bound.filter((entry) => entry.name === "m2").at(-1);
				expect(identity?.up, "nested manager superior should resolve to the parent department manager").toBe("m1");
				expect(identity?.department, "bindRole department should be the canonical trimmed department").toBe("Research");
				expect(identity?.parentDepartment, "bindRole parentDepartment should resolve through the trimmed department").toBe("Core");

				const reportTool = (createMemberTools(
					["report"],
					manager!.generation ?? 1,
					manager!.role,
					identity?.department,
					() => true,
					() => undefined,
					undefined,
					undefined,
					identity?.parentDepartment,
				) as unknown as ReportToolView[]).find((tool) => tool.name === "report");
				expect(reportTool?.description).toContain('to the "Core" manager or task assigner');
				expect(reportTool?.promptSnippet).toBe('Report mid-task progress or blockers to the "Core" manager or assigner.');

				const context = rt.memberContextOf("m2", false);
				expect(context?.state).toContain("[STEWARD ACTIVE role=manager dept=Research tasks=0]");
				expect(context?.state).toContain("This department board (Research):");
				expect(context?.state).toContain("Research team board");
				expect(context?.state).toContain('Superior board (superior "Core" board):');
				expect(context?.state).toContain("Global core board");
				expect(contexts.filter((entry) => entry.name === "m2").at(-1)?.context).toEqual(context);
			} finally {
				rt.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("worktree-record-department-normalization", () => {
	/**
	 * Regression test: a legacy worktree index record whose `department` carries outer whitespace must load as the
	 * canonical trimmed department, so `resolveWorktreeDepartment` / `departmentWorktreeOf` / member worktree
	 * authorization and `createWorktree` writes all agree on the canonical name.
	 */

	it("worktree-record-department-normalization: legacy padded department loads canonical, authorizes, and new records persist canonical", async () => {
		const dir = freshRepo("wt-record-dept-norm");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
			{ name: "w1", codename: "Alex", role: "worker", department: "Research" },
		]);
		team.departments = [{ name: "Research", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		// New worktree creation trims the incoming department before persisting the record and index.
		const canonicalTask = wt.createWorktree({
			root: dir,
			taskId: "t-canonical-dept",
			department: " Research ",
			allowDirty: true,
		});
		expect(canonicalTask.department, "createWorktree must write the trimmed canonical department").toBe("Research");
		const canonicalStored = JSON.parse(readFileSync(join(paths.root, "worktree-index", "t-canonical-dept.json"), "utf8")) as {
			department?: string;
		};
		expect(canonicalStored.department, "the persisted index must store the canonical department").toBe("Research");

		const noDept = wt.createWorktree({ root: dir, taskId: "t-no-dept", allowDirty: true });
		expect(noDept.department, "an absent department stays undefined").toBeUndefined();

		// Department main-branch record, then rewrite its legacy index snapshot with padded department.
		const deptId = wt.departmentWorktreeId("Research");
		const deptRecord = wt.createWorktree({
			root: dir,
			taskId: deptId,
			department: "Research",
			kind: "department",
			allowDirty: true,
		});
		const deptIndex = join(paths.root, "worktree-index", `${deptId}.json`);
		const legacy = JSON.parse(readFileSync(deptIndex, "utf8")) as Record<string, unknown>;
		writeFileSync(deptIndex, JSON.stringify({ ...legacy, department: " Research " }, null, 2), "utf8");

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const coordinator = internals(rt).worktrees;
			const listed = coordinator.worktreeList();
			const loadedDept = listed.find((record) => record.taskId === deptId);
			expect(loadedDept?.department, "loadWorktreesDetailed must trim legacy string department values").toBe("Research");
			expect(
				listed.find((record) => record.taskId === "t-canonical-dept")?.department,
				"a normally created record keeps its canonical department",
			).toBe("Research");
			expect(
				listed.find((record) => record.taskId === "t-no-dept")?.department,
				"loading an index record without department must keep undefined semantics",
			).toBeUndefined();

			expect(coordinator.departmentWorktreeOf("Research")?.taskId, "departmentWorktreeOf must match the legacy department record").toBe(
				deptId,
			);

			// resolveWorktreeDepartment also trims a padded record passed directly (in-memory legacy record).
			const resolved = coordinator.resolveWorktreeDepartment({ ...deptRecord, department: " Research " }, rt.team);
			expect(resolved, "resolveWorktreeDepartment must return the canonical trimmed department").toBe("Research");
			expect(
				authorize(rt.team, { from: "m1", action: "worktree", department: resolved }).ok,
				"department authorization must accept the resolved canonical department",
			).toBe(true);

			// End-to-end manager sync authorization through member RPC (previously refused because record.department !== dept).
			const replies: string[] = [];
			internals(rt).delivery.replyToManager = async (_actor, text) => {
				replies.push(text);
			};
			await internals(rt).delivery.handleMemberWorktree(
				{ name: "m1", generation: 1 },
				{ kind: "worktree", requestId: "r-sync", generation: 1, action: "sync", taskId: deptId },
			);
			const reply = replies.at(-1) ?? "";
			expect(reply, `member sync of the canonical department main branch should not be refused: ${reply}`).not.toContain("Refused");
			expect(reply, `member sync should report the synced/up-to-date state: ${reply}`).toMatch(/already contains|synced/);
		} finally {
			rt.stop();
		}
	});
});
