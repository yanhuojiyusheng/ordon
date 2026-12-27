import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { renderRoster } from "../../src/extension/commands.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { departmentBy, directPoolSpanUnits, directReportsOf, permanentDirectSpan } from "../../src/team/department.ts";
import { evaluateHire } from "../../src/team/hire.ts";
import { hireMembers, loadTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { createDeptTool as createBossDeptTool } from "../../src/tools/boss/dept.ts";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.ts";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.ts";
import { hireApprovalDialog } from "../../src/tui/dialog.ts";
import { ViewFeed } from "../../src/tui/view/feed.ts";
import { buildViewSnapshot } from "../../src/tui/view/snapshot.ts";
import { buildMemberState, buildStewardState } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistoryAll } from "../../src/workflow/task-history.ts";
import { freshTemplateRepo, trackRuntime, trackTempDir } from "../helpers/fixture.ts";

const dummyToolCtx = {} as ExtensionToolContext;

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(`temp-${tag}`, {
		branch: "master",
		files: {
			".gitignore": ".steward-tmp-owner.json\n.pi/\n",
			"app.ts": "export const v = 1;\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
}

function makeRuntime(
	dir: string,
	options: {
		autoApprove?: boolean;
		approve?: boolean;
		deliverToBoss?: (text: string) => void;
	} = {},
): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-temp-${Date.now().toString(36)}`,
		idleCoalesceMs: 0,
		...(options.autoApprove === false ? {} : { requestHireApproval: async () => options.approve ?? true }),
		deliverToBoss: (text) => {
			options.deliverToBoss?.(text);
			return true;
		},
		onChange: () => {},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.rebindRole = async () => true;
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	return rt;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("Temporary members and temporary task-force departments", () => {
	it("approval relaxation: all hires within maxTeamSize join directly (0->N, temporary, mixed, and permanent) while maxTeamSize remains a hard cap", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-temp-eval-")));
		const paths = stewardPaths(dir);
		const emptyTeam = loadTeam(paths);

		// Empty team (0 -> N): temporary, mixed, and permanent hires within maxTeamSize all join directly without approval.
		const firstTemp = evaluateHire(emptyTeam, DEFAULT_CONFIG, 3, { temporaryCount: 3 });
		expect(firstTemp.allowed).toBe(true);
		expect(firstTemp.needsApproval).toBe(false);
		expect(firstTemp.smallQuota).toBe(true);
		expect(firstTemp.reason).toContain("temporary expansion");

		const firstMixed = evaluateHire(emptyTeam, DEFAULT_CONFIG, 3, { temporaryCount: 2 });
		expect(firstMixed.allowed).toBe(true);
		expect(firstMixed.needsApproval).toBe(false);
		const firstPerm = evaluateHire(emptyTeam, DEFAULT_CONFIG, 3, { temporaryCount: 0 });
		expect(firstPerm.allowed).toBe(true);
		expect(firstPerm.needsApproval).toBe(false);

		// Hard cap maxTeamSize STILL blocks hires on an empty team exceeding the ceiling.
		const emptyOverCap = evaluateHire(emptyTeam, { ...DEFAULT_CONFIG, maxTeamSize: 2 }, 3, { temporaryCount: 3 });
		expect(emptyOverCap.allowed).toBe(false);
		expect(emptyOverCap.reason).toContain("hard cap");

		// Populate 10 permanent members.
		const names = Array.from({ length: 10 }, (_, i) => ({
			name: `w${i + 1}`,
			codename: `Staff${i + 1}`,
			role: "worker" as const,
			department: "",
		}));
		hireMembers(emptyTeam, paths, names);

		// Expansions within maxTeamSize (temporary, mixed, or permanent) all join directly without approval.
		const pureTemp = evaluateHire(emptyTeam, DEFAULT_CONFIG, 5, { temporaryCount: 5 });
		expect(pureTemp.allowed).toBe(true);
		expect(pureTemp.needsApproval).toBe(false);
		expect(pureTemp.reason).toContain("temporary expansion");

		const mixedSmallPerm = evaluateHire(emptyTeam, DEFAULT_CONFIG, 5, { temporaryCount: 4 });
		expect(mixedSmallPerm.allowed).toBe(true);
		expect(mixedSmallPerm.needsApproval).toBe(false);

		const mixedBigPerm = evaluateHire(emptyTeam, DEFAULT_CONFIG, 5, { temporaryCount: 2 });
		expect(mixedBigPerm.allowed).toBe(true);
		expect(mixedBigPerm.needsApproval).toBe(false);

		// Hard cap maxTeamSize STILL blocks batches exceeding the ceiling.
		const overCap = evaluateHire(emptyTeam, { ...DEFAULT_CONFIG, maxTeamSize: 12 }, 3, { temporaryCount: 3 });
		expect(overCap.allowed).toBe(false);
		expect(overCap.reason).toContain("hard cap");
	});

	it("runtime admits direct hires, temporary departments, and mixed batches from an empty team without approval within maxTeamSize", async () => {
		// 1) Pure temporary direct hire on an empty team (autoApprove: false -> no approval prompt available).
		const dir1 = freshGitRepo("empty-temp-direct");
		const rt1 = makeRuntime(dir1, { autoApprove: false });
		const directRes = await rt1.hire([
			{ name: "tmp_w1", codename: "XiaoLin", role: "worker", department: "", temporary: true },
		]);
		expect(directRes.ok, directRes.message).toBe(true);
		expect(directRes.status).toBe("admitted");
		expect(rt1.pendingApproval()).toBeUndefined();
		expect(loadTeam(rt1.paths).members.tmp_w1?.temporary).toBe(true);

		// 2) Pure temporary department on an empty team via boss hire tool.
		const dir2 = freshGitRepo("empty-temp-dept");
		const rt2 = makeRuntime(dir2, { autoApprove: false });
		const bossHire2 = createBossHireTool(() => rt2);
		const deptRes = await bossHire2.execute(
			"call-empty-temp-dept",
			{
				departments: [
					{
						name: "audit-squad",
						temporary: true,
						manager: { name: "aud_lead", codename: "LaoLi" },
						members: [{ name: "aud_r1", codename: "XiaoA", role: "reviewer" }],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(deptRes.isError).toBe(false);
		expect(deptRes.details?.status).toBe("admitted");
		expect(rt2.pendingApproval()).toBeUndefined();
		expect(departmentBy(loadTeam(rt2.paths), "audit-squad")?.temporary).toBe(true);

		// 3) Mixed batch (1 permanent + 1 temporary) on an empty team also joins directly within maxTeamSize.
		const dir3 = freshGitRepo("empty-mixed");
		const rt3 = makeRuntime(dir3, { autoApprove: false });
		const mixedRes = await rt3.hire([
			{ name: "perm_w1", codename: "XiaoMing", role: "worker", department: "" },
			{ name: "tmp_r1", codename: "XiaoHong", role: "reviewer", department: "", temporary: true },
		]);
		expect(mixedRes.ok, mixedRes.message).toBe(true);
		expect(mixedRes.status).toBe("admitted");
		expect(rt3.pendingApproval()).toBeUndefined();
	});

	it("enforces temporary department invariants across hire, member RPC hire, and dept create/move/lead", async () => {
		const dir = freshGitRepo("invariants");
		const rt = makeRuntime(dir);
		const bossHire = createBossHireTool(() => rt);
		const bossDept = createBossDeptTool(() => rt);

		// Seed a standing department and a permanent direct worker.
		const seed = await rt.hire([
			{ name: "eng_lead", codename: "LaoZhou", role: "manager", department: "eng" },
			{ name: "eng_w1", codename: "XiaoLin", role: "worker", department: "eng" },
			{ name: "perm_w", codename: "XiaoMing", role: "worker", department: "" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		// 1) Boss creates a temporary department in one call via hire({ departments: [{ temporary: true }] }).
		const createTemp = await bossHire.execute(
			"call-temp-dept",
			{
				departments: [
					{
						name: "audit-squad",
						temporary: true,
						manager: { name: "aud_lead", codename: "LaoLi" },
						members: [
							{ name: "aud_r1", codename: "XiaoA", role: "reviewer" },
							{ name: "aud_r2", codename: "XiaoB", role: "reviewer" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(createTemp.isError).toBe(false);
		const loaded = loadTeam(rt.paths);
		expect(departmentBy(loaded, "audit-squad")?.temporary).toBe(true);
		expect(loaded.members.aud_lead?.temporary).toBe(true);
		expect(loaded.members.aud_r1?.temporary).toBe(true);
		expect(loaded.members.aud_r2?.temporary).toBe(true);

		// 2) Rejects explicit temporary: false inside a temporary department block (boss tool & member tool).
		const explicitFalse = await bossHire.execute(
			"call-false",
			{
				departments: [
					{
						name: "bad-temp",
						temporary: true,
						manager: { name: "bad_m", codename: "BadMgr" },
						members: [{ name: "bad_w", codename: "BadW", role: "worker", temporary: false }],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(explicitFalse.isError).toBe(true);
		expect(textOf(explicitFalse)).toContain("cannot hire non-temporary");

		const memberHireTool = createMemberHireTool(1, () => true);
		const memberFalse = await memberHireTool.execute(
			"m-false",
			{
				departments: [
					{
						name: "bad-sub",
						temporary: true,
						manager: { name: "sub_m", codename: "SubMgr", temporary: false },
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(memberFalse.isError).toBe(true);

		// 3) Rejects hiring a non-temporary member into an existing temporary department (both Boss and temporary manager RPC).
		const hirePermIntoTemp = await rt.hire([
			{ name: "sneak_perm", codename: "Sneak", role: "reviewer", department: "audit-squad" },
		]);
		expect(hirePermIntoTemp.ok).toBe(false);
		expect(hirePermIntoTemp.message).toContain('temporary department "audit-squad" cannot hire non-temporary');

		const rpcNonTemp = await rt.handleMemberRpc("aud_lead", {
			kind: "delegate",
			requestId: "req-non-temp",
			generation: 1,
			target: "",
			task: "",
			hire: [{ name: "sneak_rpc", codename: "SneakRpc", role: "reviewer" }],
		});
		expect(rpcNonTemp.ok).toBe(false);
		expect(rpcNonTemp.text).toContain("cannot hire non-temporary");

		// Hiring WITH temporary: true into the temporary department succeeds.
		const rpcTempOk = await rt.handleMemberRpc("aud_lead", {
			kind: "delegate",
			requestId: "req-temp-ok",
			generation: 1,
			target: "",
			task: "",
			hire: [{ name: "aud_r3", codename: "XiaoC", role: "reviewer", temporary: true }],
		});
		expect(rpcTempOk.ok, rpcTempOk.text).toBe(true);
		expect(loadTeam(rt.paths).members.aud_r3?.temporary).toBe(true);

		// 4) Rejects creating a non-temporary sub-department under a temporary department.
		const nonTempSub = await rt.handleMemberRpc("aud_lead", {
			kind: "delegate",
			requestId: "req-sub-perm",
			generation: 1,
			target: "",
			task: "",
			hire: [
				{ name: "sub_m", codename: "SubM", role: "manager", department: "audit-sub" },
				{ name: "sub_r", codename: "SubR", role: "reviewer", department: "audit-sub" },
			],
		});
		expect(nonTempSub.ok).toBe(false);
		expect(nonTempSub.text).toContain("must also be temporary");

		// 5) Rejects creating a new temporary department without a manager (even solo).
		const managerlessTemp = await bossHire.execute(
			"call-mgrless",
			{
				departments: [
					{
						name: "orphan-temp",
						temporary: true,
						members: [{ name: "solo_r", codename: "SoloR", role: "reviewer" }],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(managerlessTemp.isError).toBe(true);
		expect(textOf(managerlessTemp)).toContain("must include a manager");

		// 6) Rejects turning an existing standing department temporary or hiring a temporary manager into a standing department.
		const flipStanding = await bossHire.execute(
			"call-flip",
			{
				departments: [
					{
						name: "eng",
						temporary: true,
						members: [{ name: "eng_r", codename: "EngR", role: "reviewer" }],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(flipStanding.isError).toBe(true);
		expect(textOf(flipStanding)).toContain("already a standing department");

		// 7) Rejects dept move / lead putting a non-temporary member into a temporary department, or a temporary member as standing manager.
		const movePermToTemp = await bossDept.execute(
			"call-move-perm",
			{ action: "move", department: "audit-squad", members: ["perm_w"] },
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(movePermToTemp.isError).toBe(true);
		expect(textOf(movePermToTemp)).toContain("cannot accept non-temporary member");

		const leadPermToTemp = await bossDept.execute(
			"call-lead-perm",
			{ action: "lead", department: "audit-squad", manager: "perm_w" },
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(leadPermToTemp.isError).toBe(true);
		expect(textOf(leadPermToTemp)).toContain("cannot appoint non-temporary member");

		const leadTempToStanding = await bossDept.execute(
			"call-lead-temp",
			{ action: "lead", department: "eng", manager: "aud_r1" },
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(leadTempToStanding.isError).toBe(true);
		expect(textOf(leadTempToStanding)).toContain("cannot appoint temporary member");

		// 8) Allows hiring standalone temporary staff inside a standing department.
		const standaloneInStanding = await rt.hire([
			{ name: "eng_temp_rev", codename: "XiaoTemp", role: "reviewer", department: "eng", temporary: true },
		]);
		expect(standaloneInStanding.ok, standaloneInStanding.message).toBe(true);
		const afterStanding = loadTeam(rt.paths);
		expect(departmentBy(afterStanding, "eng")?.temporary).toBeUndefined();
		expect(afterStanding.members.eng_temp_rev?.temporary).toBe(true);
	});

	it("exempts temporary members and temporary departments from permanent [span reminder] across hire and [STEWARD ACTIVE]", async () => {
		const dir = freshGitRepo("span-exempt");
		const bossMessages: string[] = [];
		const rt = makeRuntime(dir, { deliverToBoss: (msg) => bossMessages.push(msg) });
		rt.updateConfig({ directSpanRemindThreshold: 4, hireApprovalMinSize: 5 });

		// Start with 3 permanent direct members (below threshold 4).
		const first = await rt.hire([
			{ name: "p1", codename: "PermOne", role: "worker", department: "" },
			{ name: "p2", codename: "PermTwo", role: "worker", department: "" },
			{ name: "p3", codename: "PermThree", role: "worker", department: "" },
		]);
		expect(first.ok, first.message).toBe(true);
		bossMessages.length = 0;

		// Hire 4 temporary direct reviewers + 1 temporary department (total direct reports = 8 >= 4, but permanent = 3 < 4).
		const bossHire = createBossHireTool(() => rt);
		const tempBatch = await bossHire.execute(
			"call-temp-burst",
			{
				departments: [
					{
						name: "temp-qa",
						temporary: true,
						manager: { name: "tq_lead", codename: "TempLead" },
						members: [{ name: "tq_r1", codename: "TempQa1", role: "reviewer" }],
					},
				],
				members: [
					{ name: "tr1", codename: "TempRev1", role: "reviewer", temporary: true },
					{ name: "tr2", codename: "TempRev2", role: "reviewer", temporary: true },
					{ name: "tr3", codename: "TempRev3", role: "reviewer", temporary: true },
					{ name: "tr4", codename: "TempRev4", role: "reviewer", temporary: true },
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(tempBatch.isError).toBe(false);
		expect(tempBatch.details?.status).toBe("admitted");
		expect(textOf(tempBatch)).not.toContain("[org span warning]");
		expect(textOf(tempBatch)).not.toContain("[org suggestion]");
		expect(bossMessages.some((m) => m.includes("[span reminder]"))).toBe(false);

		const stateBefore = buildStewardState({
			team: loadTeam(rt.paths),
			statuses: [],
			spanConfig: { directSpanRemindThreshold: 4, maxDepartmentDepth: 2 },
		});
		expect(stateBefore?.scope).not.toContain("span:high");
		expect(stateBefore?.state).not.toContain("direct reports. Before dispatch");
		// Temporary tags are visible in [TEAM].
		expect(stateBefore?.state).toContain("TempRev1(reviewer,temp)");
		expect(stateBefore?.state).toContain("TempLead(manager,temp)/temp-qa[temp]");

		// Hiring a 4th permanent direct member crosses permanent span threshold 4 -> triggers reminder naming ONLY permanent direct staff.
		const fourthPerm = await bossHire.execute(
			"call-perm-4",
			{ members: [{ name: "p4", codename: "PermFour", role: "worker" }] },
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(fourthPerm.isError).toBe(false);
		expect(textOf(fourthPerm)).toContain("[org span warning]");
		expect(textOf(fourthPerm)).toContain("PermFour(p4)");
		expect(textOf(fourthPerm)).not.toContain("TempRev1");
		const spanMsg = bossMessages.find((m) => m.includes("[span reminder]")) ?? "";
		expect(spanMsg).toContain("PermFour(p4, worker)");
		expect(spanMsg).not.toContain("TempRev1");
	});

	it("surfaces active pools in [TEAM] / rosterSig / rosterSummary and exempts standing pool members from ungrouped direct-span warnings", async () => {
		const dir = freshGitRepo("pool-visibility-and-span");
		const bossMessages: string[] = [];
		const rt = makeRuntime(dir, { deliverToBoss: (msg) => bossMessages.push(msg) });
		rt.updateConfig({ directSpanRemindThreshold: 5 });
		const bossHire = createBossHireTool((_ctx: ExtensionContext) => rt);

		// 1) Hiring a 5-member standing pool contributes ceil(5 * 0.5) = 3 span units (< threshold 5 -> no warning).
		const poolHire = await bossHire.execute(
			"call-pool-5",
			{
				pools: [
					{
						name: "fix-pool",
						role: "worker",
						members: [
							{ name: "pw1", codename: "Ada" },
							{ name: "pw2", codename: "Bo" },
							{ name: "pw3", codename: "Cid" },
							{ name: "pw4", codename: "Dan" },
							{ name: "pw5", codename: "Eve" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(poolHire.isError).toBe(false);
		expect(textOf(poolHire)).not.toContain("[org span warning]");
		expect(textOf(poolHire)).not.toContain("[org suggestion]");
		expect(bossMessages.some((m) => m.includes("[span reminder]"))).toBe(false);

		const stateAfterPool = buildStewardState({
			team: loadTeam(rt.paths),
			statuses: [],
			spanConfig: { directSpanRemindThreshold: 5, maxDepartmentDepth: 2 },
		});
		expect(stateAfterPool?.state).toContain("Pools: fix-pool(worker×5)");
		expect(stateAfterPool?.state).not.toContain("Direct reports:");
		expect(stateAfterPool?.state).not.toContain("Ada(worker)");
		expect(stateAfterPool?.scope).not.toContain("span:high");
		expect(stateAfterPool?.state).not.toContain("direct reports. Before dispatch");

		// 2) Hiring 1 standing direct explorer alongside the 5-member standing pool gives effective span = 3 + 1 = 4 (< 5) -> still no warning.
		const explorerHire = await bossHire.execute(
			"call-exp-1",
			{ members: [{ name: "e1", codename: "Echo", role: "explorer" }] },
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(explorerHire.isError).toBe(false);
		expect(textOf(explorerHire)).not.toContain("[org span warning]");
		expect(textOf(explorerHire)).not.toContain("[org suggestion]");
		expect(bossMessages.some((m) => m.includes("[span reminder]"))).toBe(false);

		const stateWithExplorer = buildStewardState({
			team: loadTeam(rt.paths),
			statuses: [],
			spanConfig: { directSpanRemindThreshold: 5, maxDepartmentDepth: 2 },
		});
		expect(stateWithExplorer?.state).toContain("Direct reports: Echo(explorer)");
		expect(stateWithExplorer?.state).toContain("Pools: fix-pool(worker×5)");
		expect(stateWithExplorer?.lazyScope).not.toBe(stateAfterPool?.lazyScope);

		// 3) Adding a temporary explorer burst pool updates lazyScope, stays exempt from span, and shows `, temp` in [TEAM].
		const tempPoolHire = await bossHire.execute(
			"call-temp-exp-pool",
			{
				pools: [
					{
						name: "blind-squad",
						role: "explorer",
						temporary: true,
						members: [
							{ name: "te1", codename: "Fay" },
							{ name: "te2", codename: "Gus" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(tempPoolHire.isError).toBe(false);
		expect(textOf(tempPoolHire)).not.toContain("[org span warning]");
		const stateWithTempPool = buildStewardState({
			team: loadTeam(rt.paths),
			statuses: [],
			spanConfig: { directSpanRemindThreshold: 5, maxDepartmentDepth: 2 },
		});
		expect(stateWithTempPool?.state).toContain("Pools: fix-pool(worker×5) · blind-squad(explorer×2, temp)");
		expect(stateWithTempPool?.lazyScope).not.toBe(stateWithExplorer?.lazyScope);
		expect(stateWithTempPool?.scope).not.toContain("span:high");

		// 4) Adding 2 more unpooled permanent workers crosses threshold 5 (3 from fix-pool + 3 ungrouped = 6 >= 5):
		// warning names ONLY the 3 ungrouped direct members (never pooled workers), discloses the 50% pool contribution, and mentions both dept and pool.
		const crossThreshold = await bossHire.execute(
			"call-ungrouped-2",
			{
				members: [
					{ name: "u1", codename: "Hana", role: "worker" },
					{ name: "u2", codename: "Ian", role: "worker" },
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(crossThreshold.isError).toBe(false);
		expect(textOf(crossThreshold)).toContain("[org span warning]");
		expect(textOf(crossThreshold)).not.toContain("[org suggestion]");
		expect(textOf(crossThreshold)).toContain("have 6 direct members");
		expect(textOf(crossThreshold)).toContain("includes 3 from 1 direct pool(s) [5 members at 50%]");
		expect(textOf(crossThreshold)).toContain("Echo(e1)");
		expect(textOf(crossThreshold)).toContain("Hana(u1)");
		expect(textOf(crossThreshold)).toContain("Ian(u2)");
		expect(textOf(crossThreshold)).not.toContain("Ada(pw1)");
		expect(textOf(crossThreshold)).toContain("pool(");
		const spanMsg = bossMessages.find((m) => m.includes("[span reminder]")) ?? "";
		expect(spanMsg).toContain("3 ungrouped:");
		expect(spanMsg).toContain("3 from direct pool(s) at 50%: fix-pool(worker×5→3)");
		expect(spanMsg).not.toContain("Ada(pw1");
		expect(spanMsg).toContain("pool(");

		// 5) Department pool visibility in Manager [TEAM] and Boss rosterSummary.
		const deptHire = await bossHire.execute(
			"call-dept-eng",
			{
				departments: [
					{
						name: "eng",
						manager: { name: "m1", codename: "Mia" },
						members: [
							{ name: "dw1", codename: "Kai", role: "worker" },
							{ name: "dw2", codename: "Leo", role: "worker" },
							{ name: "dr1", codename: "Nia", role: "reviewer" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(deptHire.isError).toBe(false);
		const mgrPoolRes = await rt.handlePoolAction("m1", {
			action: "create",
			name: "eng-fix",
			role: "worker",
			members: ["dw1", "dw2"],
		});
		expect(mgrPoolRes.ok, mgrPoolRes.message).toBe(true);

		const latestTeam = loadTeam(rt.paths);
		const mgrState = buildMemberState({
			member: latestTeam.members["m1"]!,
			team: latestTeam,
			statuses: [],
			tasks: [],
		});
		expect(mgrState.state).toContain("Reports · eng direct: Nia(reviewer)");
		expect(mgrState.state).toContain("Reports · eng pools: eng-fix(worker×2)");
		expect(mgrState.state).not.toContain("Kai(worker)");
		expect(mgrState.state).not.toContain("Leo(worker)");
		// Pooled Boss-direct workers must also stay hidden from Manager's Peers line (only unpooled peers appear).
		expect(mgrState.state).not.toContain("Ada(worker)");
		expect(mgrState.state).not.toContain("Fay(explorer");
		expect(mgrState.state).toContain("Echo(explorer)");

		// Leaf member in eng likewise sees no pooled workers in Peers.
		const leafState = buildMemberState({
			member: latestTeam.members["dr1"]!,
			team: latestTeam,
			statuses: [],
			tasks: [],
		});
		expect(leafState.state).not.toContain("Kai(worker)");
		expect(leafState.state).not.toContain("Leo(worker)");

		// Even when a department manager is vacant, Boss [TEAM] keeps its pooled members folded under pool:<name>.
		const vacantTeam = structuredClone(latestTeam);
		vacantTeam.departments.find((d) => d.name === "eng")!.manager = "";
		const vacantBossState = buildStewardState({
			team: vacantTeam,
			statuses: [],
			spanConfig: { directSpanRemindThreshold: 4, maxDepartmentDepth: 2 },
		});
		expect(vacantBossState?.state).toContain("pool:eng-fix(worker×2)");
		expect(vacantBossState?.state).not.toContain("Kai(worker)");
		expect(vacantBossState?.state).not.toContain("Leo(worker)");
		expect(vacantBossState?.state).toContain("fix-pool(worker×5)");
		expect(vacantBossState?.state).toContain("blind-squad(explorer×2, temp)");
	});

	it("standalone temporary member stays alive on deliver/cancel/multi-task and auto-releases when last task finishes done (including finish_task merge:true)", async () => {
		const dir = freshGitRepo("standalone-release");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "perm_anchor", codename: "Anchor", role: "worker", department: "" },
			{ name: "temp_rev", codename: "XiaoKe", role: "reviewer", department: "", temporary: true },
			{ name: "temp_fix", codename: "XiaoFix", role: "worker", department: "", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		rt.pool.runTask = async (member) => {
			if (member === "temp_fix") {
				const wtDir = boundDirs.get(member) ?? dir;
				writeFileSync(join(wtDir, "app.ts"), "export const v = 2;\n", "utf8");
			}
			return { status: "done", text: "done" };
		};

		// Dispatch two tasks to temp_rev (parallel reviewer tasks) and one isolated write task to temp_fix.
		const t1 = await rt.createTask("temp_rev", "Review module A", "boss");
		const t2 = await rt.createTask("temp_rev", "Review module B", "boss");
		const tFix = await rt.createTask("temp_fix", "Patch app.ts to v2", "boss", undefined, { isolate: true });
		await rt.settlePending(5_000);

		// Deliver t1 -> still in pending_review, member MUST NOT auto-release on deliver!
		const del1 = await rt.handleMemberRpc("temp_rev", {
			kind: "deliver",
			requestId: "del-t1",
			generation: 1,
			taskId: t1.taskId,
			fields: { summary: "Module A looks good." },
			body: "## Summary\n\nModule A looks good.",
			expectedVersion: 1,
		});
		expect(del1.ok, del1.text).toBe(true);
		expect(loadTeam(rt.paths).members.temp_rev).toBeDefined();

		// Finish t1 (done) while t2 is still open -> temp_rev MUST remain on the roster.
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done" });
		expect(fin1.ok, fin1.message).toBe(true);
		expect(loadTeam(rt.paths).members.temp_rev).toBeDefined();

		// Cancel t2 -> cancellation must NOT auto-release temp_rev so Boss can re-dispatch if needed.
		const cancel2 = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(cancel2.ok, cancel2.message).toBe(true);
		expect(loadTeam(rt.paths).members.temp_rev).toBeDefined();

		// Dispatch a 3rd task t3 to temp_rev, deliver, and finish(done) -> now 0 open tasks -> auto-releases!
		const t3 = await rt.createTask("temp_rev", "Final review C", "boss");
		await rt.settlePending(5_000);
		const del3 = await rt.handleMemberRpc("temp_rev", {
			kind: "deliver",
			requestId: "del-t3",
			generation: 1,
			taskId: t3.taskId,
			fields: { summary: "Final review C approved." },
			body: "## Summary\n\nFinal review C approved.",
			expectedVersion: 1,
		});
		expect(del3.ok, del3.text).toBe(true);
		const fin3 = await rt.finishTask("boss", t3.taskId, { outcome: "done" });
		expect(fin3.ok, fin3.message).toBe(true);
		expect(fin3.message).toContain("[temp released]");

		const teamAfterRev = loadTeam(rt.paths);
		expect(teamAfterRev.members.temp_rev).toBeUndefined();
		expect(teamAfterRev.recalls?.some((r) => r.name === "temp_rev")).not.toBe(true);
		expect(teamAfterRev.archived?.temp_rev).toBeGreaterThan(0);
		// Deliverable, archive, and task history are all preserved!
		const history = readTaskHistoryAll(rt.paths);
		const h3 = history.find((h) => h.taskId === t3.taskId);
		expect(h3?.outcome).toBe("done");
		expect(h3?.deliverablePath && existsSync(h3.deliverablePath)).toBe(true);
		expect(readdirSync(rt.paths.archive).some((f) => f.startsWith("temp_rev-"))).toBe(true);

		// One-shot finish_task({ merge: true }) on isolated temp_fix -> merges to master AND auto-releases in one call!
		const delFix = await rt.handleMemberRpc("temp_fix", {
			kind: "deliver",
			requestId: "del-fix",
			generation: 1,
			taskId: tFix.taskId,
			fields: { summary: "Bumped v to 2." },
			body: "## Summary\n\nBumped v to 2.",
			expectedVersion: 1,
		});
		expect(delFix.ok, delFix.text).toBe(true);
		const finFix = await rt.finishTask("boss", tFix.taskId, { outcome: "done", merge: true });
		expect(finFix.ok, finFix.message).toBe(true);
		expect(finFix.message).toContain("[merge]");
		expect(finFix.message).toContain("[temp released]");
		expect(readFileSync(join(dir, "app.ts"), "utf8")).toContain("v = 2");
		expect(loadTeam(rt.paths).members.temp_fix).toBeUndefined();
	});

	it("standalone temporary explorer auto-releases on explorer auto-close without running context reset", async () => {
		const dir = freshGitRepo("temp-explorer");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "perm_anchor", codename: "Anchor", role: "worker", department: "" },
			{ name: "temp_exp", codename: "Scout", role: "explorer", department: "", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		let postTaskResetCalled = 0;
		rt.pool.resetExplorerContext = async (_name, opts) => {
			if (!opts?.ensure) postTaskResetCalled += 1;
			return { ok: true };
		};
		rt.pool.runTask = async () => ({ status: "done", text: "Recon complete: architecture verified." });

		const tExp = await rt.createTask("temp_exp", "Cold-start recon of repo layout", "boss");
		await rt.settlePending(5_000);

		expect(postTaskResetCalled).toBe(0);
		const teamAfter = loadTeam(rt.paths);
		expect(teamAfter.members.temp_exp).toBeUndefined();
		expect(teamAfter.archived?.temp_exp).toBeGreaterThan(0);
		expect(teamAfter.recalls?.some((r) => r.name === "temp_exp")).not.toBe(true);
		expect(readTaskHistoryAll(rt.paths).some((h) => h.taskId === tExp.taskId && h.outcome === "done")).toBe(true);
	});

	it("temporary department keeps staff warm across waves, dissolves entire nested subtree when manager finishes, and defers safely until unmerged department worktree settles", async () => {
		const dir = freshGitRepo("temp-dept-lifecycle");
		const rt = makeRuntime(dir);
		const bossHire = createBossHireTool(() => rt);

		// Seed standing anchor + temporary department with nested temporary sub-department.
		const seed = await rt.hire([{ name: "perm_w", codename: "Anchor", role: "worker", department: "" }]);
		expect(seed.ok, seed.message).toBe(true);

		const tempOrg = await bossHire.execute(
			"call-nested-temp",
			{
				departments: [
					{
						name: "release-squad",
						temporary: true,
						manager: { name: "rel_lead", codename: "LaoChen" },
						members: [{ name: "rel_r1", codename: "XiaoYu", role: "reviewer" }],
					},
					{
						name: "sub-verify",
						parent: "release-squad",
						temporary: true,
						manager: { name: "sub_lead", codename: "XiaoHe" },
						members: [{ name: "sub_r1", codename: "XiaoLin", role: "reviewer" }],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(tempOrg.isError, textOf(tempOrg)).toBe(false);

		rt.pool.runTask = async () => ({ status: "done", text: "done" });

		// Boss assigns mission to rel_lead; rel_lead assigns subtask to rel_r1.
		const mgrTask = await rt.createTask("rel_lead", "Coordinate release audit", "boss");
		const staffTask = await rt.createTask("rel_r1", "Audit authz module", "rel_lead", undefined, {
			parentTaskId: mgrTask.taskId,
		});
		await rt.settlePending(5_000);

		// rel_lead finishes rel_r1's task -> rel_r1 MUST stay warm inside release-squad (NOT auto-released!).
		const staffFin = await rt.finishTask("rel_lead", staffTask.taskId, { outcome: "done" });
		expect(staffFin.ok, staffFin.message).toBe(true);
		expect(staffFin.message).not.toContain("[temp released]");
		expect(loadTeam(rt.paths).members.rel_r1).toBeDefined();

		// Initialize a department worktree for release-squad and make a real unmerged change inside it.
		const initWt = rt.ensureDepartmentWorktree("release-squad", { owner: "rel_lead", assigner: "boss" });
		expect(initWt.ok).toBe(true);
		if (!initWt.ok) throw new Error(initWt.message);
		writeFileSync(join(initWt.record.path, "app.ts"), "export const v = 99;\n", "utf8");
		gitIn(initWt.record.path, "add", "app.ts");
		gitIn(initWt.record.path, "commit", "-m", "release squad patch");

		// Order B: Boss calls finish_task(done) on rel_lead BEFORE merging the department worktree!
		// Must DEFER dissolve safely with [temp hold] and keep the worktree + code intact.
		const holdFin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(holdFin.ok, holdFin.message).toBe(true);
		expect(holdFin.message).toContain("[temp hold]");
		expect(departmentBy(loadTeam(rt.paths), "release-squad")?.autoReleasePending).toBe(true);
		expect(loadTeam(rt.paths).members.rel_lead).toBeDefined();
		expect(existsSync(initWt.record.path)).toBe(true);

		// Dispatching a new task to rel_lead while held clears autoReleasePending so Boss can continue work.
		const mgrTask2 = await rt.createTask("rel_lead", "Follow-up polish", "boss");
		await rt.settlePending(5_000);
		expect(departmentBy(loadTeam(rt.paths), "release-squad")?.autoReleasePending).toBeUndefined();

		// Finish the 2nd task while dept worktree is still unmerged -> deferred again.
		const holdFin2 = await rt.finishTask("boss", mgrTask2.taskId, { outcome: "done" });
		expect(holdFin2.ok, holdFin2.message).toBe(true);
		expect(holdFin2.message).toContain("[temp hold]");
		expect(departmentBy(loadTeam(rt.paths), "release-squad")?.autoReleasePending).toBe(true);

		// Now Boss merges the department worktree -> merge lands AND release-squad + sub-verify auto-dissolve automatically!
		const merged = await rt.settleWorktree(initWt.record.taskId, "merge");
		expect(merged.ok, merged.message).toBe(true);
		expect(merged.message).toContain("[temp released]");
		expect(readFileSync(join(dir, "app.ts"), "utf8")).toContain("v = 99");

		const finalTeam = loadTeam(rt.paths);
		expect(departmentBy(finalTeam, "release-squad")).toBeUndefined();
		expect(departmentBy(finalTeam, "sub-verify")).toBeUndefined();
		expect(finalTeam.members.rel_lead).toBeUndefined();
		expect(finalTeam.members.rel_r1).toBeUndefined();
		expect(finalTeam.members.sub_lead).toBeUndefined();
		expect(finalTeam.members.sub_r1).toBeUndefined();
		// Standing member untouched!
		expect(finalTeam.members.perm_w).toBeDefined();
		// No 30-min recall clutter; archived cleanly.
		expect(finalTeam.recalls).toBeUndefined();
		expect(finalTeam.archived?.rel_lead).toBeGreaterThan(0);
		expect(finalTeam.archived?.sub_r1).toBeGreaterThan(0);
		expect(readdirSync(rt.paths.archive).some((f) => f.startsWith("dept-release-squad-"))).toBe(true);
	});

	it("temporary department hold survives new work dispatched to staff and releases when the last staff task finishes", async () => {
		const dir = freshGitRepo("temp-staff-dispatch-hold");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "hold_lead", codename: "HoldLead", role: "manager", department: "hold-squad", temporary: true, departmentTemporary: true },
			{ name: "hold_staff", codename: "HoldStaff", role: "reviewer", department: "hold-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		rt.pool.runTask = async () => ({ status: "done", text: "done" });

		const mgrTask = await rt.createTask("hold_lead", "Coordinate hold-squad", "boss");
		const staffTask1 = await rt.createTask("hold_staff", "Audit part one", "boss");
		await rt.settlePending(5_000);
		const mgrFin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(mgrFin.ok, mgrFin.message).toBe(true);
		expect(mgrFin.message).toContain("[temp hold]");
		expect(departmentBy(loadTeam(rt.paths), "hold-squad")?.autoReleasePending).toBe(true);

		// New work for subordinate staff must keep the department hold: the manager already finished, so the staff task is what the hold watches.
		const staffTask2 = await rt.createTask("hold_staff", "Audit part two", "boss");
		await rt.settlePending(5_000);
		expect(departmentBy(loadTeam(rt.paths), "hold-squad")?.autoReleasePending).toBe(true);

		const fin1 = await rt.finishTask("boss", staffTask1.taskId, { outcome: "done" });
		expect(fin1.ok, fin1.message).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "hold-squad")?.autoReleasePending).toBe(true);

		const fin2 = await rt.finishTask("boss", staffTask2.taskId, { outcome: "done" });
		expect(fin2.ok, fin2.message).toBe(true);
		expect(fin2.message).toContain("[temp released]");
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "hold-squad")).toBeUndefined();
		expect(after.members.hold_lead).toBeUndefined();
		expect(after.members.hold_staff).toBeUndefined();
	});

	it("retries deferred temporary department release after its bg_task is cancelled", async () => {
		const dir = freshGitRepo("temp-bg-cancel-retry");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "bg_lead", codename: "BgLead", role: "manager", department: "bg-squad", temporary: true, departmentTemporary: true },
			{ name: "bg_staff", codename: "BgStaff", role: "reviewer", department: "bg-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const initWt = rt.ensureDepartmentWorktree("bg-squad", { owner: "bg_lead", assigner: "boss" });
		expect(initWt.ok).toBe(true);
		rt.pool.runTask = async () => ({ status: "done", text: "done" });

		const mgrTask = await rt.createTask("bg_lead", "Hold on background work", "boss");
		await rt.settlePending(5_000);
		const bg = rt.runBgTask("bg_lead", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "hold" }, 1);
		expect(bg.ok, bg.text).toBe(true);
		const bgId = bg.task?.id;
		if (!bgId) throw new Error("bg_task start did not return a task id");

		const fin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.message).toContain("[temp hold]");
		expect(departmentBy(loadTeam(rt.paths), "bg-squad")?.autoReleasePending).toBe(true);

		const cancel = rt.runBgTask("bg_lead", { action: "cancel", id: bgId }, 1);
		expect(cancel.ok, cancel.text).toBe(true);
		await waitFor(() => departmentBy(loadTeam(rt.paths), "bg-squad") === undefined);
		const after = loadTeam(rt.paths);
		expect(after.members.bg_lead).toBeUndefined();
		expect(after.members.bg_staff).toBeUndefined();
	});

	it("does not release a deferred temporary department during shutdown, and releases it on restart", async () => {
		const dir = freshGitRepo("temp-restart-retry");
		const first = makeRuntime(dir);
		const seed = await first.hire([
			{ name: "rs_lead", codename: "RsLead", role: "manager", department: "rs-squad", temporary: true, departmentTemporary: true },
			{ name: "rs_staff", codename: "RsStaff", role: "reviewer", department: "rs-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const initWt = first.ensureDepartmentWorktree("rs-squad", { owner: "rs_lead", assigner: "boss" });
		expect(initWt.ok).toBe(true);
		first.pool.runTask = async () => ({ status: "done", text: "done" });

		const mgrTask = await first.createTask("rs_lead", "Hold across restart", "boss");
		await first.settlePending(5_000);
		const bg = first.runBgTask("rs_lead", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "restart-hold" }, 1);
		expect(bg.ok, bg.text).toBe(true);
		const fin = await first.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(departmentBy(loadTeam(first.paths), "rs-squad")?.autoReleasePending).toBe(true);

		// Stopping cancels bg_task, but must not dissolve the held department on its way out.
		first.stop();
		await new Promise((resolve) => setTimeout(resolve, 80));
		const afterStop = loadTeam(first.paths);
		expect(departmentBy(afterStop, "rs-squad")).toBeDefined();
		expect(departmentBy(afterStop, "rs-squad")?.autoReleasePending).toBe(true);
		expect(afterStop.members.rs_lead).toBeDefined();

		// A fresh runtime has no in-memory bg_task left; startup must retry the durable hold and release.
		const second = makeRuntime(dir);
		second.pool.runTask = async () => ({ status: "done", text: "done" });
		second.start();
		await waitFor(() => departmentBy(loadTeam(second.paths), "rs-squad") === undefined);
		expect(loadTeam(second.paths).members.rs_lead).toBeUndefined();
		expect(loadTeam(second.paths).members.rs_staff).toBeUndefined();
	});

	it("pause does not release deferred temp departments; resume restores paused tasks first and retries cleared holds", async () => {
		const dir = freshGitRepo("temp-pause-resume-retry");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "pa_lead", codename: "PaLead", role: "manager", department: "pause-squad", temporary: true, departmentTemporary: true },
			{ name: "pa_staff", codename: "PaStaff", role: "reviewer", department: "pause-squad", temporary: true, departmentTemporary: true },
			{ name: "pb_lead", codename: "PbLead", role: "manager", department: "resume-squad", temporary: true, departmentTemporary: true },
			{ name: "pb_staff", codename: "PbStaff", role: "reviewer", department: "resume-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const initWt = rt.ensureDepartmentWorktree("resume-squad", { owner: "pb_lead", assigner: "boss" });
		expect(initWt.ok).toBe(true);

		let paStarted = false;
		let paRuns = 0;
		rt.pool.runTask = async (target, _prompt, _timeout, signal) => {
			if (target === "pa_staff") {
				paRuns += 1;
				if (paRuns === 1) {
					paStarted = true;
					await new Promise<void>((resolve) => {
						if (!signal || signal.aborted) resolve();
						else signal.addEventListener("abort", () => resolve(), { once: true });
					});
				}
			}
			return { status: "done" as const, text: "done" };
		};

		const paMgrTask = await rt.createTask("pa_lead", "Lead pause-squad", "boss");
		await rt.settlePending(5_000);
		const paStaffTask = await rt.createTask("pa_staff", "Open staff work", "boss");
		await waitFor(() => paStarted);
		const paFin = await rt.finishTask("boss", paMgrTask.taskId, { outcome: "done" });
		expect(paFin.ok, paFin.message).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "pause-squad")?.autoReleasePending).toBe(true);

		const pbMgrTask = await rt.createTask("pb_lead", "Lead resume-squad", "boss");
		await rt.settlePending(5_000);
		const bg = rt.runBgTask("pb_lead", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "resume-hold" }, 1);
		expect(bg.ok, bg.text).toBe(true);
		const pbFin = await rt.finishTask("boss", pbMgrTask.taskId, { outcome: "done" });
		expect(pbFin.ok, pbFin.message).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "resume-squad")?.autoReleasePending).toBe(true);

		const paused = await rt.pauseWork("pause retry test");
		expect(paused.ok, paused.message).toBe(true);
		expect(paused.pausedTasks).toBeGreaterThan(0);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(departmentBy(loadTeam(rt.paths), "pause-squad")?.autoReleasePending).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "resume-squad")?.autoReleasePending).toBe(true);

		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		expect(resumed.resumedTasks).toBe(1);
		// pause-squad's restored staff task is still open, so resume must keep the hold instead of releasing it.
		expect(departmentBy(loadTeam(rt.paths), "pause-squad")?.autoReleasePending).toBe(true);
		expect(loadTeam(rt.paths).members.pa_staff).toBeDefined();
		// resume-squad's only blocker was the bg_task cancelled by pause: resume retries and releases it.
		expect(departmentBy(loadTeam(rt.paths), "resume-squad")).toBeUndefined();
		expect(loadTeam(rt.paths).members.pb_lead).toBeUndefined();
		expect(loadTeam(rt.paths).members.pb_staff).toBeUndefined();

		const paStaffFin = await rt.finishTask("boss", paStaffTask.taskId, { outcome: "done" });
		expect(paStaffFin.ok, paStaffFin.message).toBe(true);
		expect(paStaffFin.message).toContain("[temp released]");
		expect(departmentBy(loadTeam(rt.paths), "pause-squad")).toBeUndefined();
	});

	it("worktree settle during pause does not release a held temporary department, and resume retries it", async () => {
		const dir = freshGitRepo("temp-paused-settle");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "anchor_lead", codename: "AnchorLead", role: "manager", department: "anchor-dept" },
			{ name: "anchor_staff", codename: "AnchorStaff", role: "worker", department: "anchor-dept" },
			{ name: "ps_lead", codename: "PsLead", role: "manager", department: "settle-squad", temporary: true, departmentTemporary: true },
			{ name: "ps_staff", codename: "PsStaff", role: "reviewer", department: "settle-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		let keeperStarted = false;
		let keeperRuns = 0;
		rt.pool.runTask = async (target, _prompt, _timeout, signal) => {
			if (target === "anchor_lead") {
				keeperRuns += 1;
				if (keeperRuns === 1) {
					keeperStarted = true;
					await new Promise<void>((resolve) => {
						if (!signal || signal.aborted) resolve();
						else signal.addEventListener("abort", () => resolve(), { once: true });
					});
				}
			}
			return { status: "done" as const, text: "done" };
		};

		const anchorWt = rt.ensureDepartmentWorktree("anchor-dept", { owner: "anchor_lead", assigner: "boss" });
		expect(anchorWt.ok, anchorWt.ok ? "" : anchorWt.message).toBe(true);
		if (!anchorWt.ok) throw new Error(anchorWt.message);
		writeFileSync(join(anchorWt.record.path, "app.ts"), "export const v = 42;\n", "utf8");
		gitIn(anchorWt.record.path, "add", "app.ts");
		gitIn(anchorWt.record.path, "commit", "-m", "anchor patch");

		const initWt = rt.ensureDepartmentWorktree("settle-squad", { owner: "ps_lead", assigner: "boss" });
		expect(initWt.ok).toBe(true);
		const mgrTask = await rt.createTask("ps_lead", "Hold settle-squad on background work", "boss");
		await rt.settlePending(5_000);
		const bg = rt.runBgTask("ps_lead", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "pause-settle-hold" }, 1);
		expect(bg.ok, bg.text).toBe(true);
		const fin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "settle-squad")?.autoReleasePending).toBe(true);

		// A real running task is required for pauseWork to enter paused state and cancel the background task.
		await rt.createTask("anchor_lead", "Keep pause active", "boss");
		await waitFor(() => keeperStarted);
		const paused = await rt.pauseWork("paused settle test");
		expect(paused.ok, paused.message).toBe(true);
		expect(paused.pausedTasks).toBeGreaterThan(0);

		const merged = await rt.settleWorktree(anchorWt.record.taskId, "merge");
		expect(merged.ok, merged.message).toBe(true);
		expect(merged.message).not.toContain("[temp released]");
		expect(departmentBy(loadTeam(rt.paths), "settle-squad")?.autoReleasePending).toBe(true);
		expect(loadTeam(rt.paths).members.ps_lead).toBeDefined();
		expect(readFileSync(join(dir, "app.ts"), "utf8")).toContain("v = 42");

		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		expect(resumed.resumedTasks).toBe(1);
		expect(departmentBy(loadTeam(rt.paths), "settle-squad")).toBeUndefined();
		expect(loadTeam(rt.paths).members.ps_lead).toBeUndefined();
		expect(loadTeam(rt.paths).members.ps_staff).toBeUndefined();
	});

	it("persists a temporary department hold before worktree settlement so closing mid-release retries on restart", async () => {
		const dir = freshGitRepo("temp-close-race-dept");
		const first = makeRuntime(dir);
		const seed = await first.hire([
			{ name: "cr_lead", codename: "CrLead", role: "manager", department: "race-squad", temporary: true, departmentTemporary: true },
			{ name: "cr_staff", codename: "CrStaff", role: "reviewer", department: "race-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		first.pool.runTask = async () => ({ status: "done", text: "done" });
		const initWt = first.ensureDepartmentWorktree("race-squad", { owner: "cr_lead", assigner: "boss" });
		expect(initWt.ok).toBe(true);
		if (!initWt.ok) throw new Error(initWt.message);

		let intercepted = false;
		const originalSettle = first.settleWorktree.bind(first);
		first.settleWorktree = async (taskId, action, options) => {
			if (!intercepted && taskId === initWt.record.taskId && action === "drop") {
				intercepted = true;
				first.stop();
				return { ok: true, message: "simulated close during worktree drop" };
			}
			return originalSettle(taskId, action, options);
		};

		const mgrTask = await first.createTask("cr_lead", "Finish and release immediately", "boss");
		await first.settlePending(5_000);
		await first.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(intercepted).toBe(true);
		const afterStop = loadTeam(first.paths);
		expect(departmentBy(afterStop, "race-squad")).toBeDefined();
		expect(departmentBy(afterStop, "race-squad")?.autoReleasePending).toBe(true);

		const second = makeRuntime(dir);
		second.pool.runTask = async () => ({ status: "done", text: "done" });
		second.start();
		await waitFor(() => departmentBy(loadTeam(second.paths), "race-squad") === undefined);
		expect(loadTeam(second.paths).members.cr_lead).toBeUndefined();
		expect(loadTeam(second.paths).members.cr_staff).toBeUndefined();
	});

	it("persists a standalone temporary member hold before stop-member work so closing mid-release retries on restart", async () => {
		const dir = freshGitRepo("temp-close-race-member");
		const first = makeRuntime(dir);
		const seed = await first.hire([{ name: "cr_fix", codename: "CrFix", role: "worker", department: "", temporary: true }]);
		expect(seed.ok, seed.message).toBe(true);
		first.pool.runTask = async () => ({ status: "done", text: "done" });
		const task = await first.createTask("cr_fix", "Finish and release immediately", "boss");
		await first.settlePending(5_000);

		let intercepted = false;
		const originalAbort = first.pool.abort.bind(first.pool);
		first.pool.abort = async (name) => {
			if (!intercepted) {
				intercepted = true;
				first.stop();
			}
			return originalAbort(name);
		};

		await first.finishTask("boss", task.taskId, { outcome: "done" });
		expect(intercepted).toBe(true);
		const afterStop = loadTeam(first.paths);
		expect(afterStop.members.cr_fix).toBeDefined();
		expect(afterStop.members.cr_fix?.autoReleasePending).toBe(true);

		const second = makeRuntime(dir);
		second.pool.runTask = async () => ({ status: "done", text: "done" });
		second.start();
		await waitFor(() => loadTeam(second.paths).members.cr_fix === undefined);
	});

	it("manual fire/recall clears stale department hold markers so a recalled temporary manager is not purged on the next sweep", async () => {
		const dir = freshGitRepo("temp-recall-dept-marker");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "rc_lead", codename: "RcLead", role: "manager", department: "recall-squad", temporary: true, departmentTemporary: true },
			{ name: "rc_staff", codename: "RcStaff", role: "reviewer", department: "recall-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		rt.pool.runTask = async () => ({ status: "done", text: "done" });

		const mgrTask = await rt.createTask("rc_lead", "Coordinate recall-squad", "boss");
		await rt.settlePending(5_000);
		const staffTask = await rt.createTask("rc_staff", "Staff work", "boss");
		await rt.settlePending(5_000);
		const mgrFin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(mgrFin.ok, mgrFin.message).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "recall-squad")?.autoReleasePending).toBe(true);

		const fired = await rt.fire(["rc_lead"]);
		expect(fired.ok, fired.message).toBe(true);
		const recalled = await rt.recall("rc_lead");
		expect(recalled.ok, recalled.message).toBe(true);
		expect(loadTeam(rt.paths).members.rc_lead).toBeDefined();
		expect(departmentBy(loadTeam(rt.paths), "recall-squad")?.autoReleasePending).toBeUndefined();

		// The staff finish would trigger a sweep if the stale pending flag survived recall, purging the just-recalled manager.
		const staffFin = await rt.finishTask("boss", staffTask.taskId, { outcome: "done" });
		expect(staffFin.ok, staffFin.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "recall-squad")).toBeDefined();
		expect(after.members.rc_lead).toBeDefined();
		expect(after.members.rc_staff).toBeDefined();
	});

	it("manual fire/recall clears a standalone temporary member hold marker so a later worktree settle does not purge the recalled member", async () => {
		const dir = freshGitRepo("temp-recall-member-marker");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "perm_anchor", codename: "Anchor", role: "worker", department: "" },
			{ name: "temp_fix", codename: "TempFix", role: "manager", department: "", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		rt.pool.runTask = async (member) => {
			if (member === "perm_anchor") {
				const wtDir = boundDirs.get(member) ?? dir;
				writeFileSync(join(wtDir, "app.ts"), "export const v = 3;\n", "utf8");
				gitIn(wtDir, "add", "app.ts");
				gitIn(wtDir, "commit", "-m", "anchor fix");
			}
			return { status: "done", text: "done" };
		};

		let bg: ReturnType<typeof rt.runBgTask> | undefined;
		const anchorTask = await rt.createTask("perm_anchor", "Patch app.ts", "temp_fix", undefined, { isolate: true });
		rt.pool.runTask = async (member) => {
			if (member === "perm_anchor") {
				const wtDir = boundDirs.get(member) ?? dir;
				writeFileSync(join(wtDir, "app.ts"), "export const v = 3;\n", "utf8");
				gitIn(wtDir, "add", "app.ts");
				gitIn(wtDir, "commit", "-m", "anchor fix");
				// Start the hold bg_task while anchorTask is still active (before delivery freezes its worktree).
				bg = rt.runBgTask("temp_fix", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "hold", taskId: anchorTask.taskId }, 1);
			}
			return { status: "done", text: "done" };
		};
		const mgrTask = await rt.createTask("temp_fix", "Coordinate background work", "boss");
		await rt.settlePending(5_000);
		expect(bg?.ok, bg?.text).toBe(true);
		const fin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.message).toContain("[temp hold]");
		expect(loadTeam(rt.paths).members.temp_fix?.autoReleasePending).toBe(true);

		const fired = await rt.fire(["temp_fix"]);
		expect(fired.ok, fired.message).toBe(true);
		const recalled = await rt.recall("temp_fix");
		expect(recalled.ok, recalled.message).toBe(true);
		expect(loadTeam(rt.paths).members.temp_fix?.autoReleasePending).toBeUndefined();

		// Settling an unrelated worktree triggers the deferred-release sweep; a stale hold marker would purge the recalled temp manager here.
		const merged = await rt.settleWorktree(anchorTask.taskId, "merge");
		expect(merged.ok, merged.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(after.members.temp_fix).toBeDefined();
		expect(after.recalls?.some((entry) => entry.name === "temp_fix")).not.toBe(true);
	});

	it("surfaces [temp] badges across View snapshot, CLI roster lines, departmentLines, and approval dialog", async () => {
		const dir = freshGitRepo("ui-badges");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "aud_lead", codename: "LaoLi", role: "manager", department: "audit-squad", temporary: true, departmentTemporary: true },
			{ name: "aud_r1", codename: "XiaoA", role: "reviewer", department: "audit-squad", temporary: true, departmentTemporary: true },
			{ name: "temp_solo", codename: "XiaoSolo", role: "reviewer", department: "", temporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const lines = rt.lines();
		const depts = rt.departmentLines();
		expect(depts.find((d) => d.name === "audit-squad")?.temporary).toBe(true);
		expect(lines.find((m) => m.name === "temp_solo")?.temporary).toBe(true);

		const rosterEn = renderRoster(lines, undefined, depts, "en").join("\n");
		const rosterZh = renderRoster(lines, undefined, depts, "zh").join("\n");
		expect(rosterEn).toContain("[temp]");
		expect(rosterZh).toContain("[\u4e34\u65f6]");

		const snap = buildViewSnapshot(
			{
				cwd: dir,
				team: loadTeam(rt.paths),
				pendingApproval: () => undefined,
				statuses: () => new Map(),
				handoverCounts: () => new Map(),
				recalls: () => [],
				worktreeBranches: () => new Map(),
				pendingTasks: () => new Map(),
				reload: () => {},
			},
			new ViewFeed(),
			{ inMode: true, bossCost: 0, bossTokens: 0 },
		);
		const auditDeptView = snap.departments.find((d) => d.name === "audit-squad");
		expect(auditDeptView?.temporary).toBe(true);
		expect(auditDeptView?.members.every((m) => m.temporary === true)).toBe(true);

		let capturedTitle = "";
		const mockCtx = {
			hasUI: true,
			ui: {
				select: async (title: string, options: string[]) => {
					capturedTitle = title;
					return options[0];
				},
			},
		} as unknown as ExtensionContext;
		await hireApprovalDialog(
			mockCtx,
			{
				version: 1,
				id: "hire-temp-1",
				kind: "hire",
				status: "pending",
				requestedAt: Date.now(),
				reason: "first hire",
				first: true,
				members: [{ name: "t1", codename: "XiaoT", role: "reviewer", department: "", temporary: true }],
			},
			new AbortController().signal,
			"zh",
		);
		expect(capturedTitle).toContain("[\u4e34\u65f6]");
	});

	it("directSpanRemindThreshold defaults to 8 and weights standing direct pools at 50% (rounded up, min 1) with pool-only overflow support and no false alarms", async () => {
		expect(DEFAULT_CONFIG.directSpanRemindThreshold).toBe(8);
		expect(directPoolSpanUnits(0)).toBe(1);
		expect(directPoolSpanUnits(1)).toBe(1);
		expect(directPoolSpanUnits(2)).toBe(1);
		expect(directPoolSpanUnits(3)).toBe(2);
		expect(directPoolSpanUnits(4)).toBe(2);
		expect(directPoolSpanUnits(5)).toBe(3);
		expect(directPoolSpanUnits(6)).toBe(3);
		expect(directPoolSpanUnits(8)).toBe(4);
		expect(directPoolSpanUnits(10)).toBe(5);
		expect(directPoolSpanUnits(16)).toBe(8);

		// A) 4 ungrouped + 1 standing 8-member pool = 4 + 4 = 8 -> triggers under default threshold 8
		const dirMixed = freshGitRepo("span-pool-mixed-8");
		const mixedBossMsgs: string[] = [];
		const rtMixed = makeRuntime(dirMixed, { deliverToBoss: (msg) => mixedBossMsgs.push(msg) });
		const bossHireMixed = createBossHireTool((_ctx: ExtensionContext) => rtMixed);
		const pool8Res = await bossHireMixed.execute(
			"mix-pool-8",
			{
				pools: [
					{
						name: "dev-pool",
						role: "worker",
						members: Array.from({ length: 8 }, (_, i) => ({ name: `mp${i + 1}`, codename: `P${i + 1}` })),
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(pool8Res.isError).toBe(false);
		expect(textOf(pool8Res)).not.toContain("[org span warning]");
		expect(textOf(pool8Res)).not.toContain("[org suggestion]");

		const ungrouped3Res = await bossHireMixed.execute(
			"mix-u-3",
			{
				members: [
					{ name: "mu1", codename: "U1", role: "worker" },
					{ name: "mu2", codename: "U2", role: "worker" },
					{ name: "mu3", codename: "U3", role: "reviewer" },
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(ungrouped3Res.isError).toBe(false);
		// 4 (from 8-member pool) + 3 ungrouped = 7 < 8 -> still quiet
		expect(textOf(ungrouped3Res)).not.toContain("[org span warning]");
		expect(textOf(ungrouped3Res)).not.toContain("[org suggestion]");
		expect(rtMixed.permanentDirectSpanCount()).toBe(7);

		// 4th ungrouped member crosses default threshold 8 (4 + 4 = 8)
		const ungrouped4Res = await bossHireMixed.execute(
			"mix-u-4",
			{ members: [{ name: "mu4", codename: "U4", role: "explorer" }] },
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(ungrouped4Res.isError).toBe(false);
		expect(textOf(ungrouped4Res)).toContain("[org span warning]");
		expect(textOf(ungrouped4Res)).not.toContain("[org suggestion]");
		expect(textOf(ungrouped4Res)).toContain("have 8 direct members");
		expect(textOf(ungrouped4Res)).toContain("includes 4 from 1 direct pool(s) [8 members at 50%]");
		expect(mixedBossMsgs.some((m) => m.includes("[span reminder]") && m.includes("dev-pool(worker×8→4)"))).toBe(true);
		const mixedState = buildStewardState({ team: loadTeam(rtMixed.paths), statuses: [] });
		expect(mixedState?.scope).toContain("span:high");
		expect(mixedState?.state).toContain("8 direct reports (includes 4 from 1 direct pool(s) at 50%)");

		// B) 0 ungrouped + 1 standing 16-member pool = 8 -> closes the ungrouped === 0 blind spot
		const dirPoolOnly = freshGitRepo("span-pool-only-16");
		const poolOnlyBossMsgs: string[] = [];
		const rtPoolOnly = makeRuntime(dirPoolOnly, { deliverToBoss: (msg) => poolOnlyBossMsgs.push(msg) });
		const bossHirePoolOnly = createBossHireTool((_ctx: ExtensionContext) => rtPoolOnly);
		const bigPoolRes = await bossHirePoolOnly.execute(
			"big-pool-16",
			{
				pools: [
					{
						name: "mega-pool",
						role: "worker",
						members: Array.from({ length: 16 }, (_, i) => ({ name: `bp${i + 1}`, codename: `B${i + 1}` })),
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(bigPoolRes.isError).toBe(false);
		expect(textOf(bigPoolRes)).toContain("[org span warning]");
		expect(textOf(bigPoolRes)).not.toContain("[org suggestion]");
		expect(textOf(bigPoolRes)).toContain("have 8 direct span units");
		expect(textOf(bigPoolRes)).toContain("mega-pool(worker×16→8)");
		expect(textOf(bigPoolRes)).toContain("dept({ action:");
		expect(textOf(bigPoolRes)).not.toContain("pool({ action:");
		expect(poolOnlyBossMsgs.some((m) => m.includes("[span reminder]") && m.includes("mega-pool(worker×16→8)"))).toBe(true);
		const poolOnlyState = buildStewardState({ team: loadTeam(rtPoolOnly.paths), statuses: [] });
		expect(poolOnlyState?.scope).toContain("span:high");
		expect(poolOnlyState?.state).toContain("8 direct span units (direct pools at 50%: mega-pool(16→8))");

		// Topping up an existing temporary pool without repeating `temporary: true` must NOT trigger a span warning
		const dirTempTopup = freshGitRepo("span-temp-pool-topup");
		const rtTempTopup = makeRuntime(dirTempTopup);
		rtTempTopup.updateConfig({ directSpanRemindThreshold: 2 });
		const bossHireTempTopup = createBossHireTool((_ctx: ExtensionContext) => rtTempTopup);
		const tempCreate = await bossHireTempTopup.execute(
			"temp-pool-create",
			{
				pools: [
					{
						name: "burst-pool",
						role: "explorer",
						temporary: true,
						members: [
							{ name: "tp1", codename: "T1" },
							{ name: "tp2", codename: "T2" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(tempCreate.isError).toBe(false);
		const tempTopup = await bossHireTempTopup.execute(
			"temp-pool-topup",
			{
				pools: [
					{
						name: "burst-pool",
						members: [
							{ name: "tp3", codename: "T3" },
							{ name: "tp4", codename: "T4" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(tempTopup.isError).toBe(false);
		expect(textOf(tempTopup)).not.toContain("[org span warning]");
		expect(textOf(tempTopup)).not.toContain("[org suggestion]");

		// C) L1 manager hiring into a standing department pool with 0 ungrouped triggers sub-dept span reminder
		const dirMgrPool = freshGitRepo("span-mgr-pool-only");
		const rtMgrPool = makeRuntime(dirMgrPool);
		rtMgrPool.updateConfig({ directSpanRemindThreshold: 3 });
		const bossHireMgr = createBossHireTool((_ctx: ExtensionContext) => rtMgrPool);
		const deptInit = await bossHireMgr.execute(
			"dept-init",
			{
				departments: [{ name: "eng", manager: { name: "m1", codename: "Mia" } }],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(deptInit.isError).toBe(false);
		const mgrHireRes = await rtMgrPool.hireWithExistingMoves(
			Array.from({ length: 6 }, (_, i) => ({ name: `dw${i + 1}`, codename: `D${i + 1}`, role: "worker" as const })),
			[],
			{ name: "m1", generation: 1, department: "eng" },
			undefined,
			[{ name: "eng-workers", role: "worker", hiredMembers: Array.from({ length: 6 }, (_, i) => `dw${i + 1}`) }],
		);
		expect(mgrHireRes.ok, mgrHireRes.message).toBe(true);
		expect(mgrHireRes.message).toContain("[org suggestion]");
		expect(mgrHireRes.message).toContain("have 3 direct span units in \"eng\"");
		expect(mgrHireRes.message).toContain("eng-workers(worker×6→3)");
		const mgrTeam = loadTeam(rtMgrPool.paths);
		const mgrState = buildMemberState({
			member: mgrTeam.members["m1"]!,
			team: mgrTeam,
			statuses: [],
			tasks: [],
			spanConfig: { directSpanRemindThreshold: 3, maxDepartmentDepth: 2 },
		});
		expect(mgrState.state).toContain("3 direct span units (direct pools at 50%: eng-workers(6→3))");

		// D) No false alarm when span >= 8 comes solely from child managers + tiny (1-2 member, spanUnits === 1) pools
		const dirNoFalse = freshGitRepo("span-no-false-alarm");
		const rtNoFalse = makeRuntime(dirNoFalse);
		const bossHireNoFalse = createBossHireTool((_ctx: ExtensionContext) => rtNoFalse);
		const sevenDeptsAndTinyPool = await bossHireNoFalse.execute(
			"depts-and-tiny-pool",
			{
				departments: Array.from({ length: 7 }, (_, i) => ({
					name: `dept${i + 1}`,
					manager: { name: `mgr${i + 1}`, codename: `M${i + 1}` },
				})),
				pools: [
					{
						name: "tiny-exp",
						role: "explorer",
						members: [
							{ name: "ex1", codename: "E1" },
							{ name: "ex2", codename: "E2" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyToolCtx,
		);
		expect(sevenDeptsAndTinyPool.isError).toBe(false);
		expect(textOf(sevenDeptsAndTinyPool)).not.toContain("[org span warning]");
		expect(textOf(sevenDeptsAndTinyPool)).not.toContain("[org suggestion]");
		const noFalseTeam = loadTeam(rtNoFalse.paths);
		const noFalseSpan = permanentDirectSpan(noFalseTeam, "", directReportsOf(noFalseTeam, "boss"));
		expect(noFalseSpan.spanCount).toBe(8);
		expect(noFalseSpan.ungrouped).toHaveLength(0);
		expect(noFalseSpan.oversizedDirectPools).toHaveLength(0);
		const noFalseState = buildStewardState({ team: noFalseTeam, statuses: [] });
		expect(noFalseState?.scope).not.toContain("span:high");
		expect(noFalseState?.state).not.toContain("Before dispatch");
	});
});
