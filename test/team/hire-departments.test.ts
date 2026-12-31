import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { buildBossPrompt } from "../../src/prompts/boss.js";
import type { RackEvent } from "../../src/rack/rack-protocol.js";

type DelegateEvent = Extract<RackEvent, { kind: "delegate" }>;
import { loadApproval } from "../../src/team/approval.js";
import { departmentBy } from "../../src/team/department.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.js";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

const dummyCtx = {} as ExtensionToolContext;

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

/** Occurrences of a marker in a text: the span reminders must appear at most once, so a plain `includes` would be too weak. */
function countOf(text: string, marker: string): number {
	return text.split(marker).length - 1;
}

function makeRuntime(
	dir: string,
	options: { approve?: boolean; autoApprove?: boolean; onBoss?: (msg: string) => void } = {},
): OrdonRuntime {
	const rt = new OrdonRuntime({
		cwd: dir,
		...(options.autoApprove === false
			? {}
			: { requestHireApproval: async () => options.approve ?? true }),
		deliverToBoss: (msg) => {
			options.onBoss?.(msg);
		},
		onChange: () => {},
	});
	const internal = rt as unknown as {
		pool: {
			rebindRole: () => Promise<boolean>;
			say: () => Promise<boolean>;
			setContext: () => Promise<void>;
		};
	};
	internal.pool.rebindRole = async () => true;
	internal.pool.say = async () => true;
	internal.pool.setContext = async () => {};
	return rt;
}

describe("Department-grouped hire and the soft reminder at 9 direct reports", () => {
	it("boss hire({ departments, members }) creates multiple departments, nested sub-departments and direct members in one call, and parentDepartment persists across approval", async () => {
		const dir = makeTempDir("ordon-hire-depts-boss-");
		const paths = ordonPaths(dir);

		// No auto prompt first: verify the pending-approval JSON persists parentDepartment correctly, then approve into the roster
		const rt = makeRuntime(dir, { autoApprove: false });
		try {
			const bossHire = createBossHireTool(() => rt);
			const pendingRes = await bossHire.execute(
				"call-1",
				{
					departments: [
						{
							name: "research",
							manager: { name: "rd_lead", codename: "Joel" },
							members: [{ name: "rd_w1", codename: "Yan", role: "worker" }],
						},
						{
							name: "frontend",
							parent: "research",
							manager: { name: "fe_lead", codename: "Ann" },
							members: [{ name: "fe_w1", codename: "Luna", role: "worker" }],
						},
						{
							name: "quality",
							manager: { name: "qa_lead", codename: "Cole" },
							members: [{ name: "qa_r1", codename: "Mia", role: "reviewer" }],
						},
					],
					members: [{ name: "arch", codename: "Nina", role: "reviewer" }],
				},
				undefined,
				undefined,
				dummyCtx,
			);

			expect(pendingRes.isError).toBeFalsy();
			expect(pendingRes.details?.status).toBe("admitted");
			expect(pendingRes.details?.members).toHaveLength(7);
			expect(loadApproval(paths)).toBeUndefined();

			const team = loadTeam(paths);
			expect(departmentBy(team, "research")?.manager).toBe("rd_lead");
			expect(departmentBy(team, "research")?.parent).toBeUndefined();
			expect(departmentBy(team, "frontend")?.manager).toBe("fe_lead");
			expect(departmentBy(team, "frontend")?.parent).toBe("research");
			expect(departmentBy(team, "quality")?.manager).toBe("qa_lead");
			expect(team.members.rd_lead?.role).toBe("manager");
			expect(team.members.fe_lead?.role).toBe("manager");
			expect(team.members.fe_w1?.department).toBe("frontend");
			expect(team.members.qa_r1?.role).toBe("reviewer");
			expect(team.members.arch?.department).toBe("");
			expect(team.members.arch?.role).toBe("reviewer");

			// Adding members to an existing department may omit manager
			const expandRes = await bossHire.execute(
				"call-2",
				{
					departments: [
						{
							name: "frontend",
							members: [{ name: "fe_w2", codename: "Dory", role: "worker" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(expandRes.isError).toBeFalsy();
			expect(expandRes.details?.status).toBe("admitted");
			expect(loadTeam(paths).members.fe_w2?.department).toBe("frontend");
			expect(departmentBy(loadTeam(paths), "frontend")?.parent).toBe("research");
		} finally {
			rt.stop();
		}
	});

	it("boss hire validation: reject empty batches, a manager into a department that already has a sitting manager, a manager inside dept.members, and exceeding the maximum nesting depth", async () => {
		const dir = makeTempDir("ordon-hire-depts-guard-");
		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);

			// An empty batch is rejected
			const emptyRes = await bossHire.execute("c-empty", {}, undefined, undefined, dummyCtx);
			expect(emptyRes.isError).toBe(true);
			expect(textOf(emptyRes)).toContain("at least");

			// An empty department entry is rejected
			const emptyDept = await bossHire.execute(
				"c-empty-dept",
				{ departments: [{ name: "research" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(emptyDept.isError).toBe(true);
			expect(textOf(emptyDept)).toContain("manager or members");

			// Exceeding the default maxDepartmentDepth=2 (a 3-level department) is rejected
			const deepRes = await bossHire.execute(
				"c-deep",
				{
					departments: [
						{ name: "research", manager: { name: "m1", codename: "Adam" } },
						{ name: "frontend", parent: "research", manager: { name: "m2", codename: "Bea" } },
						{ name: "widgets", parent: "frontend", manager: { name: "m3", codename: "Cid" } },
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(deepRes.isError).toBe(true);
			expect(textOf(deepRes)).toContain("department nesting exceeds the limit");

			// First establish the R&D department legally, then try to hire another manager into it while a manager is in office -> rejected
			const okRes = await bossHire.execute(
				"c-ok",
				{
					departments: [
						{
							name: "research",
							manager: { name: "m1", codename: "Joel" },
							members: [{ name: "w1", codename: "Yan" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(okRes.isError).toBeFalsy();

			const dupMgr = await bossHire.execute(
				"c-dup-mgr",
				{
					departments: [
						{
							name: "research",
							manager: { name: "m2", codename: "Lee" },
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(dupMgr.isError).toBe(true);
			expect(textOf(dupMgr)).toContain("already has a serving manager");
		} finally {
			rt.stop();
		}
	});

	it("boss hire tool direct-report soft reminder threshold: no reminder at 7, a reminder (non-blocking) at the 8th, and no false positive for department organization", async () => {
		const dir = makeTempDir("ordon-hire-span-8-");
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Adam", role: "worker", department: "" },
			{ name: "w2", codename: "Bea", role: "worker", department: "" },
			{ name: "w3", codename: "Cid", role: "worker", department: "" },
			{ name: "w4", codename: "Dan", role: "worker", department: "" },
			{ name: "w5", codename: "Eve", role: "worker", department: "" },
			{ name: "w6", codename: "Hana", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);

			// 7th direct member: the org span warning is not triggered
			const res7 = await bossHire.execute(
				"c-7",
				{ members: [{ name: "w7", codename: "Ian", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res7.isError).toBeFalsy();
			expect(res7.details?.status).toBe("admitted");
			expect(countOf(textOf(res7), "[org span warning]"), `7 direct reports must not raise a span warning: ${textOf(res7)}`).toBe(0);
			expect(countOf(textOf(res7), "[org suggestion]"), `7 direct reports must not raise a roster-level org suggestion: ${textOf(res7)}`).toBe(0);

			expect(rt.ordonState()?.state).not.toContain("Before dispatch");

			// 8th direct member: still enrolled normally (soft reminder), carrying the org span warning
			const res8 = await bossHire.execute(
				"c-8",
				{ members: [{ name: "w8", codename: "Fay", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res8.isError).toBeFalsy();
			expect(res8.details?.status).toBe("admitted");
			expect(textOf(res8)).toContain("org span warning");
			expect(textOf(res8)).toContain("have 8 direct members");
			expect(textOf(res8)).toContain("Before dispatch");
			expect(rt.ordonState()?.state).toContain("8 direct reports");
			expect(rt.ordonState()?.state).toContain("Before dispatch");

			// Hiring by departments: no department-less direct member was hired, so no tool-side direct-span reminder is appended
			const deptRes = await bossHire.execute(
				"c-dept",
				{
					departments: [
						{
							name: "quality",
							manager: { name: "qa_lead", codename: "Cole" },
							members: [{ name: "qa_r1", codename: "Mia", role: "reviewer" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(deptRes.isError).toBeFalsy();
			expect(deptRes.details?.status).toBe("admitted");
			expect(textOf(deptRes)).not.toContain("org span warning");
		} finally {
			rt.stop();
		}
	});

	it("boss hire dedup: a roster-level [org suggestion] is rewritten in place by the tool layer into an [org span warning], so the same reminder is not stacked twice", async () => {
		const dir = makeTempDir("ordon-hire-span-dedupe-");
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Adam", role: "worker", department: "" },
			{ name: "w2", codename: "Bea", role: "worker", department: "" },
			{ name: "w3", codename: "Cid", role: "worker", department: "" },
			{ name: "w4", codename: "Dan", role: "worker", department: "" },
			{ name: "w5", codename: "Eve", role: "worker", department: "" },
			{ name: "w6", codename: "Fay", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);
			rt.updateConfig({ directSpanRemindThreshold: 7 });
			// Capture the runtime-level message: the roster layer really appends `[org suggestion] …` before the tool sees it,
			// so the dedupe branch (not the append branch) is the one under test.
			let rosterMessage = "";
			const originalHire = rt.hire.bind(rt) as (...args: unknown[]) => ReturnType<typeof rt.hire>;
			(rt as unknown as { hire: unknown }).hire = async (...args: unknown[]) => {
				const result = await originalHire(...args);
				rosterMessage = result.message;
				return result;
			};

			const res7 = await bossHire.execute(
				"dedupe-7",
				{ members: [{ name: "w7", codename: "Gus", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res7.isError).toBeFalsy();
			expect(res7.details?.status).toBe("admitted");
			expect(countOf(rosterMessage, "\n[org suggestion] "), `the roster layer must first produce an org suggestion (otherwise this is not testing the dedup branch): ${rosterMessage}`).toBe(1);
			const toolText = textOf(res7);
			expect(countOf(rosterMessage, "[org span warning]"), `the roster layer must not keep its own span warning: ${rosterMessage}`).toBe(0);
			expect(countOf(toolText, "[org span warning]"), `the tool layer must emit exactly one span warning: ${toolText}`).toBe(1);
			expect(countOf(toolText, "[org suggestion]"), `the rewritten roster line must not linger, otherwise the model sees two reminders: ${toolText}`).toBe(0);
			expect(toolText.includes("have 7 direct members"), `the retained reminder must still use the 7th-member threshold wording: ${toolText}`).toBe(true);
		} finally {
			rt.stop();
		}
	});

	it("manager hire({ departments, members }): an L1 manager can create or expand direct sub-departments in one call, while cross-department overreach and over-deep nesting are rejected", async () => {
		const dir = makeTempDir("ordon-hire-depts-mgr-");
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "rd_lead", codename: "Joel", role: "manager", department: "research" },
			{ name: "qa_lead", codename: "Cole", role: "manager", department: "quality" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const dispatchFor = (actor: { name: string; generation: number }) => {
				const tool = createMemberHireTool(
					actor.generation,
					() => true,
					async (req) => {
						if (req.kind !== "delegate") return { ok: false, text: "unexpected rpc" };
						const outcome = await (
							rt as unknown as {
								delivery: {
									executeDelegate: (
										who: { name: string; generation: number },
										event: DelegateEvent,
										opts?: { fromRpc?: boolean },
									) => Promise<{ ok: boolean; text: string; details?: Record<string, unknown> }>;
								};
							}
						).delivery.executeDelegate(actor, req, { fromRpc: true });
						return {
							ok: outcome.ok,
							text: outcome.text,
							details: outcome.details,
						};
					},
				);
				return tool;
			};

			const rdTool = dispatchFor({ name: "rd_lead", generation: 1 });

			// An L1 manager hires, in the same batch, 1 direct member of its own department + 1 direct sub-department (with its sub-manager and members)
			const res1 = await rdTool.execute(
				"m-1",
				{
					members: [{ name: "rd_w1", codename: "Yan", role: "worker" }],
					departments: [
						{
							name: "frontend",
							manager: { name: "fe_lead", codename: "Ann" },
							members: [{ name: "fe_w1", codename: "Luna", role: "worker" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res1.isError, textOf(res1)).toBeFalsy();
			const after1 = loadTeam(paths);
			expect(after1.members.rd_w1?.department).toBe("research");
			expect(after1.members.fe_lead?.role).toBe("manager");
			expect(after1.members.fe_lead?.department).toBe("frontend");
			expect(after1.members.fe_w1?.department).toBe("frontend");
			expect(departmentBy(after1, "frontend")?.parent).toBe("research");

			// An L1 manager adds members to an existing direct sub-department (manager omitted)
			const res2 = await rdTool.execute(
				"m-2",
				{
					departments: [
						{
							name: "frontend",
							members: [{ name: "fe_r1", codename: "Mia", role: "reviewer" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res2.isError).toBeFalsy();
			expect(loadTeam(paths).members.fe_r1?.department).toBe("frontend");

			// An L1 manager tries to hire into a sibling department (the quality dept) -> rejected
			const crossDept = await rdTool.execute(
				"m-cross",
				{
					departments: [
						{
							name: "quality",
							members: [{ name: "qa_x", codename: "Hank", role: "worker" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(crossDept.isError).toBe(true);
			expect(textOf(crossDept)).toContain("is not your direct sub-department");

			// An L2 sub-manager (frontend dept, already at the default maxDepartmentDepth=2) tries to create a third-level sub-department -> rejected
			const feTool = dispatchFor({ name: "fe_lead", generation: 1 });
			const tooDeep = await feTool.execute(
				"m-deep",
				{
					departments: [
						{
							name: "widgets",
							manager: { name: "ui_lead", codename: "Ivan" },
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(tooDeep.isError).toBe(true);
			expect(textOf(tooDeep)).toContain("department nesting exceeds the limit");
		} finally {
			rt.stop();
		}
	});

	it("directSpanRemindThreshold is hot-configurable: static org guidance stays threshold-agnostic while dynamic reminders follow thresholds 4 and 0", async () => {
		const dir = makeTempDir("ordon-hire-span-config-");
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Adam", role: "worker", department: "" },
			{ name: "w2", codename: "Bea", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);

			const basePrompt = buildBossPrompt(paths);
			expect(basePrompt).not.toContain("8+ direct reports");
			expect(basePrompt).not.toContain("Span of control");

			// 1) Hot-swapped threshold 4: static prompt stays threshold-agnostic; the 3rd person triggers no reminder, the 4th does
			rt.updateConfig({ directSpanRemindThreshold: 4 });
			expect(rt.config.directSpanRemindThreshold).toBe(4);
			expect(buildBossPrompt(paths, { directSpanRemindThreshold: 4 })).toBe(basePrompt);

			const res3 = await bossHire.execute(
				"cfg-3",
				{ members: [{ name: "w3", codename: "Cid", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res3.isError).toBeFalsy();
			expect(countOf(textOf(res3), "[org span warning]"), `with threshold 4 the 3rd member must not raise a span warning: ${textOf(res3)}`).toBe(0);
			expect(countOf(textOf(res3), "[org suggestion]"), `with threshold 4 the 3rd member must not raise a roster-level org suggestion: ${textOf(res3)}`).toBe(0);

			const res4 = await bossHire.execute(
				"cfg-4",
				{ members: [{ name: "w4", codename: "Dan", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res4.isError).toBeFalsy();
			expect(textOf(res4)).toContain("org span warning");
			expect(textOf(res4)).toContain("have 4 direct members");

			expect(rt.ordonState()?.state).toContain("4 direct reports");
			expect(rt.ordonState()?.state).toContain("Before dispatch");
			// 2) Hot-swapped threshold 0 (reminders off): static prompt stays identical; hiring on up to the 5th person raises no org reminder at all
			rt.updateConfig({ directSpanRemindThreshold: 0 });
			expect(rt.config.directSpanRemindThreshold).toBe(0);
			expect(buildBossPrompt(paths, { directSpanRemindThreshold: 0 })).toBe(basePrompt);
			expect(rt.ordonState()?.state).not.toContain("Before dispatch");

			const res5 = await bossHire.execute(
				"cfg-5",
				{ members: [{ name: "w5", codename: "Eve", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res5.isError).toBeFalsy();
			expect(countOf(textOf(res5), "[org span warning]"), `threshold 0 disables all reminders and must not raise a span warning: ${textOf(res5)}`).toBe(0);
			expect(countOf(textOf(res5), "[org suggestion]"), `threshold 0 disables all reminders and must not raise a roster-level org suggestion: ${textOf(res5)}`).toBe(0);
		} finally {
			rt.stop();
		}
	});
});

it("model-side hire tools omit model and thinkingLevel from schemas and ignore raw overrides", async () => {
	const dir = makeTempDir("ordon-hire-no-model-thinking-");
	const paths = ordonPaths(dir);
	const rt = makeRuntime(dir, { approve: true });
	try {
		const bossTool = createBossHireTool(() => rt);
		const bossSchemaJson = JSON.stringify(bossTool.parameters);
		expect(bossSchemaJson.includes('"model"') || bossSchemaJson.includes('"thinkingLevel"')).toBe(false);

		const memberTool = createMemberHireTool(
			1,
			() => true,
			async (req) => {
				if (req.kind !== "delegate") return { ok: false, text: "unexpected rpc" };
				const outcome = await (
					rt as unknown as {
						delivery: {
							executeDelegate: (
								who: { name: string; generation: number },
								event: DelegateEvent,
								opts?: { fromRpc?: boolean },
							) => Promise<{ ok: boolean; text: string; details?: Record<string, unknown> }>;
						};
					}
				).delivery.executeDelegate({ name: "m1", generation: 1 }, req, { fromRpc: true });
				return { ok: outcome.ok, text: outcome.text, details: outcome.details };
			},
		);
		const memberSchemaJson = JSON.stringify(memberTool.parameters);
		expect(memberSchemaJson.includes('"model"') || memberSchemaJson.includes('"thinkingLevel"')).toBe(false);

		// Even if a model injects raw `model` / `thinkingLevel` keys, both Boss and Member hire drop them so user settings remain authoritative.
		const bossRes = await bossTool.execute(
			"no-mt-boss",
			{
				departments: [
					{
						name: "eng",
						manager: { name: "m1", codename: "Alex", model: "openai/gpt-5", thinkingLevel: "high" } as never,
						members: [{ name: "w1", codename: "Sam", role: "worker", model: "openai/gpt-5", thinkingLevel: "xhigh" } as never],
					},
				],
				pools: [
					{
						name: "auditors",
						role: "reviewer",
						members: [{ name: "r1", codename: "Lin", model: "openai/gpt-5", thinkingLevel: "xhigh" } as never],
					},
				],
			},
			undefined,
			undefined,
			dummyCtx,
		);
		expect(bossRes.isError, textOf(bossRes)).toBeFalsy();

		const memberRes = await memberTool.execute(
			"no-mt-member",
			{
				members: [{ name: "w2", codename: "Lee", role: "worker", model: "openai/gpt-5", thinkingLevel: "max" } as never],
			},
			undefined,
			undefined,
			dummyCtx,
		);
		expect(memberRes.isError, textOf(memberRes)).toBeFalsy();

		const team = loadTeam(paths);
		for (const name of ["m1", "w1", "r1", "w2"]) {
			expect(team.members[name]?.model, `${name} must not receive a model override from model-side hire`).toBeUndefined();
			expect(team.members[name]?.thinkingLevel, `${name} must not receive a thinkingLevel override from model-side hire`).toBeUndefined();
		}
	} finally {
		rt.stop();
	}
});

it("hire({ pools }) rejects pool name colliding with a same-batch new member codename before hiring anyone", async () => {
	const dir = makeTempDir("ordon-hire-pool-codename-");
	const paths = ordonPaths(dir);
	const rt = makeRuntime(dir, { approve: true });
	try {
		const bossTool = createBossHireTool(() => rt);
		const res = await bossTool.execute(
			"pool-codename-collision",
			{
				pools: [
					{
						name: "ada",
						role: "worker",
						members: [{ name: "w1", codename: "Ada" }],
					},
				],
			},
			undefined,
			undefined,
			dummyCtx,
		);
		expect(res.isError, `collision with same-batch codename must fail closed: ${textOf(res)}`).toBe(true);
		expect(textOf(res)).toContain('pool name "ada" collides');
		const team = loadTeam(paths);
		expect(Object.keys(team.members), "no stray member may be hired when pool precheck fails").toEqual([]);
		expect(team.pools ?? [], "no pool may be created on collision").toEqual([]);
	} finally {
		rt.stop();
	}
});

it("hire fails closed on departmentless managers and managerless new departments while still allowing top-ups of existing departments", async () => {
	const dir = makeTempDir("ordon-hire-dept-guard-");
	const paths = ordonPaths(dir);
	const rt = makeRuntime(dir, { approve: true });
	try {
		const bossTool = createBossHireTool(() => rt);

		// 1) Manager without a department in members[] must be refused cleanly with departments[] guidance.
		const strayMgr = await bossTool.execute(
			"stray-mgr",
			{ members: [{ name: "m0", codename: "M0", role: "manager" }] },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(strayMgr.isError).toBe(true);
		expect(textOf(strayMgr)).toContain("departments:");
		expect(Object.keys(loadTeam(paths).members)).toEqual([]);

		// 2) Opening a brand-new department with 1 staff member and no manager must be refused (no vacant new dept).
		const vacantNew = await bossTool.execute(
			"vacant-new-dept",
			{ departments: [{ name: "eng", members: [{ name: "w1", codename: "Ada" }] }] },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(vacantNew.isError).toBe(true);
		expect(textOf(vacantNew)).toContain("must include a manager");
		expect(loadTeam(paths).departments).toEqual([]);

		// 3) Opening a new department WITH a manager succeeds, and topping up that existing department without repeating manager succeeds.
		const created = await bossTool.execute(
			"valid-new-dept",
			{ departments: [{ name: "eng", manager: { name: "m1", codename: "Mia" }, members: [{ name: "w1", codename: "Ada" }] }] },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(created.isError, textOf(created)).toBeFalsy();
		const topup = await bossTool.execute(
			"valid-topup",
			{ departments: [{ name: "eng", members: [{ name: "w2", codename: "Bo" }] }] },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(topup.isError, textOf(topup)).toBeFalsy();
		expect(Object.keys(loadTeam(paths).members).sort()).toEqual(["m1", "w1", "w2"]);
	} finally {
		rt.stop();
	}
});

it("hire({ departments: [{ existingMembers }] }) defers direct-span check until after moving existingMembers into departments", async () => {
	const dir = makeTempDir("ordon-hire-dept-span-defer-");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "e1", codename: "E1", role: "explorer", department: "" },
		{ name: "e2", codename: "E2", role: "explorer", department: "" },
		{ name: "e3", codename: "E3", role: "explorer", department: "" },
		{ name: "e4", codename: "E4", role: "explorer", department: "" },
		{ name: "e5", codename: "E5", role: "explorer", department: "" },
		{ name: "e6", codename: "E6", role: "explorer", department: "" },
		{ name: "e7", codename: "E7", role: "explorer", department: "" },
	]);
	saveTeam(paths, team);

	const bossNotices: string[] = [];
	const rt = makeRuntime(dir, { approve: true, onBoss: (msg) => bossNotices.push(msg) });
	try {
		const bossTool = createBossHireTool(() => rt);
		// Boss has 7 direct staff; hiring 2 managers while moving 5 direct staff into those 2 new departments
		// drops Boss's direct span from 7 to 4 (2 ungrouped + 2 L1 managers < 8). Must NOT emit a stale span reminder.
		const res = await bossTool.execute(
			"reorg-into-depts",
			{
				departments: [
					{ name: "reliability", manager: { name: "wei", codename: "Wei" }, existingMembers: ["e1", "e2"] },
					{ name: "quality", manager: { name: "an", codename: "An" }, existingMembers: ["e3", "e4", "e5"] },
				],
			},
			undefined,
			undefined,
			dummyCtx,
		);
		expect(res.isError, textOf(res)).toBeFalsy();
		const text = textOf(res);
		expect(text).not.toContain("[org suggestion]");
		expect(text).not.toContain("[org span warning]");
		expect(bossNotices.some((n) => n.includes("[span reminder]"))).toBe(false);
	} finally {
		rt.stop();
	}
});
