import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { buildTaskStaffingPrompt } from "../../src/prompts/boss.js";
import type { RackEvent } from "../../src/rack/rack-protocol.js";

type DelegateEvent = Extract<RackEvent, { kind: "delegate" }>;
import { loadApproval } from "../../src/team/approval.js";
import { departmentBy } from "../../src/team/department.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.js";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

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
	options: { approve?: boolean; autoApprove?: boolean } = {},
): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		...(options.autoApprove === false
			? {}
			: { requestHireApproval: async () => options.approve ?? true }),
		deliverToBoss: () => {},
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

describe("按部门成组 hire 与直属 7 人软提醒", () => {
	it("boss hire({ departments, members }) 一次建齐多部门、嵌套子部门与直属成员，且 parentDepartment 跨审批持久化", async () => {
		const dir = makeTempDir("steward-hire-depts-boss-");
		const paths = stewardPaths(dir);

		// No auto prompt first: verify the pending-approval JSON persists parentDepartment correctly, then approve into the roster
		const rt = makeRuntime(dir, { autoApprove: false });
		try {
			const bossHire = createBossHireTool(() => rt);
			const pendingRes = await bossHire.execute(
				"call-1",
				{
					departments: [
						{
							name: "研发部",
							manager: { name: "rd_lead", codename: "老周" },
							members: [{ name: "rd_w1", codename: "阿岩", role: "worker" }],
						},
						{
							name: "前端部",
							parent: "研发部",
							manager: { name: "fe_lead", codename: "小安" },
							members: [{ name: "fe_w1", codename: "小陆", role: "worker" }],
						},
						{
							name: "质量部",
							manager: { name: "qa_lead", codename: "老陈" },
							members: [{ name: "qa_r1", codename: "小满", role: "reviewer" }],
						},
					],
					members: [{ name: "arch", codename: "阿宁", role: "planner" }],
				},
				undefined,
				undefined,
				dummyCtx,
			);

			expect(pendingRes.isError).toBeFalsy();
			expect(pendingRes.details?.status).toBe("pending");

			const savedApproval = loadApproval(paths);
			expect(savedApproval?.status).toBe("pending");
			expect(savedApproval?.members.find((m) => m.name === "fe_lead")?.parentDepartment).toBe("研发部");
			expect(savedApproval?.members.find((m) => m.name === "fe_w1")?.parentDepartment).toBe("研发部");

			const approved = await rt.approveHire(savedApproval?.id);
			expect(approved.ok).toBe(true);
			expect(approved.status).toBe("admitted");
			expect(approved.members).toHaveLength(7);

			const team = loadTeam(paths);
			expect(departmentBy(team, "研发部")?.manager).toBe("rd_lead");
			expect(departmentBy(team, "研发部")?.parent).toBeUndefined();
			expect(departmentBy(team, "前端部")?.manager).toBe("fe_lead");
			expect(departmentBy(team, "前端部")?.parent).toBe("研发部");
			expect(departmentBy(team, "质量部")?.manager).toBe("qa_lead");
			expect(team.members.rd_lead?.role).toBe("manager");
			expect(team.members.fe_lead?.role).toBe("manager");
			expect(team.members.fe_w1?.department).toBe("前端部");
			expect(team.members.qa_r1?.role).toBe("reviewer");
			expect(team.members.arch?.department).toBe("");
			expect(team.members.arch?.role).toBe("planner");

			// Adding members to an existing department may omit manager
			const expandRes = await bossHire.execute(
				"call-2",
				{
					departments: [
						{
							name: "前端部",
							members: [{ name: "fe_w2", codename: "阿舟", role: "worker" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(expandRes.isError).toBeFalsy();
			expect(expandRes.details?.status).toBe("admitted");
			expect(loadTeam(paths).members.fe_w2?.department).toBe("前端部");
			expect(departmentBy(loadTeam(paths), "前端部")?.parent).toBe("研发部");
		} finally {
			rt.stop();
		}
	});

	it("boss hire 校验：拒绝空批、拒绝在已有在任部长部门再招 manager、拒绝 dept.members 放 manager、拒绝超最大层级深度", async () => {
		const dir = makeTempDir("steward-hire-depts-guard-");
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
				{ departments: [{ name: "研发部" }] },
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
						{ name: "研发部", manager: { name: "m1", codename: "甲一" } },
						{ name: "前端部", parent: "研发部", manager: { name: "m2", codename: "甲二" } },
						{ name: "组件组", parent: "前端部", manager: { name: "m3", codename: "甲三" } },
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
							name: "研发部",
							manager: { name: "m1", codename: "老周" },
							members: [{ name: "w1", codename: "阿岩" }],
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
							name: "研发部",
							manager: { name: "m2", codename: "老李" },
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

	it("boss hire 工具直属软提醒阈值改为 7：6 人不提醒，第 7 人提醒但不拦截，按部门建制不误报", async () => {
		const dir = makeTempDir("steward-hire-span-7-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "甲一", role: "worker", department: "" },
			{ name: "w2", codename: "甲二", role: "worker", department: "" },
			{ name: "w3", codename: "甲三", role: "worker", department: "" },
			{ name: "w4", codename: "甲四", role: "worker", department: "" },
			{ name: "w5", codename: "甲五", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);

			// 6th direct member: the org span warning is not triggered
			const res6 = await bossHire.execute(
				"c-6",
				{ members: [{ name: "w6", codename: "甲六", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res6.isError).toBeFalsy();
			expect(res6.details?.status).toBe("admitted");
			expect(countOf(textOf(res6), "[org span warning]"), `直属 6 人不得出现 span warning：${textOf(res6)}`).toBe(0);
			expect(countOf(textOf(res6), "[org suggestion]"), `直属 6 人不得出现 roster 层组织建议：${textOf(res6)}`).toBe(0);

			// 7th direct member: still enrolled normally (soft reminder), carrying the org span warning
			const res7 = await bossHire.execute(
				"c-7",
				{ members: [{ name: "w7", codename: "甲七", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res7.isError).toBeFalsy();
			expect(res7.details?.status).toBe("admitted");
			expect(textOf(res7)).toContain("org span warning");
			expect(textOf(res7)).toContain("have 7 direct members");

			// Hiring by departments: no department-less direct member was hired, so no tool-side direct-span reminder is appended
			const deptRes = await bossHire.execute(
				"c-dept",
				{
					departments: [
						{
							name: "质量部",
							manager: { name: "qa_lead", codename: "老陈" },
							members: [{ name: "qa_r1", codename: "小满", role: "reviewer" }],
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

	it("boss hire 去重：roster 层 [org suggestion] 被工具层就地改写为 [org span warning]，同一提醒不叠加两次", async () => {
		const dir = makeTempDir("steward-hire-span-dedupe-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "甲一", role: "worker", department: "" },
			{ name: "w2", codename: "甲二", role: "worker", department: "" },
			{ name: "w3", codename: "甲三", role: "worker", department: "" },
			{ name: "w4", codename: "甲四", role: "worker", department: "" },
			{ name: "w5", codename: "甲五", role: "worker", department: "" },
			{ name: "w6", codename: "甲六", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);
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
				{ members: [{ name: "w7", codename: "甲七", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res7.isError).toBeFalsy();
			expect(res7.details?.status).toBe("admitted");
			expect(countOf(rosterMessage, "\n[org suggestion] "), `roster 层必须先产出组织建议（否则测的不是去重分支）：${rosterMessage}`).toBe(1);
			const toolText = textOf(res7);
			expect(countOf(rosterMessage, "[org span warning]"), `名单层不得自留 span warning：${rosterMessage}`).toBe(0);
			expect(countOf(toolText, "[org span warning]"), `工具层 span warning 必须恰好一次：${toolText}`).toBe(1);
			expect(countOf(toolText, "[org suggestion]"), `被改写的 roster 行不得残留，否则模型看到两条提醒：${toolText}`).toBe(0);
			expect(toolText.includes("have 7 direct members"), `保留下来的提醒必须仍是第 7 人阈值文案：${toolText}`).toBe(true);
		} finally {
			rt.stop();
		}
	});

	it("manager hire({ departments, members })：L1 部长可一次新建/扩编直属子部门，越权跨部与超深度被拒", async () => {
		const dir = makeTempDir("steward-hire-depts-mgr-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "rd_lead", codename: "老周", role: "manager", department: "研发部" },
			{ name: "qa_lead", codename: "老陈", role: "manager", department: "质量部" },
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
					members: [{ name: "rd_w1", codename: "阿岩", role: "worker" }],
					departments: [
						{
							name: "前端部",
							manager: { name: "fe_lead", codename: "小安" },
							members: [{ name: "fe_w1", codename: "小陆", role: "worker" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res1.isError, textOf(res1)).toBeFalsy();
			const after1 = loadTeam(paths);
			expect(after1.members.rd_w1?.department).toBe("研发部");
			expect(after1.members.fe_lead?.role).toBe("manager");
			expect(after1.members.fe_lead?.department).toBe("前端部");
			expect(after1.members.fe_w1?.department).toBe("前端部");
			expect(departmentBy(after1, "前端部")?.parent).toBe("研发部");

			// An L1 manager adds members to an existing direct sub-department (manager omitted)
			const res2 = await rdTool.execute(
				"m-2",
				{
					departments: [
						{
							name: "前端部",
							members: [{ name: "fe_r1", codename: "小满", role: "reviewer" }],
						},
					],
				},
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res2.isError).toBeFalsy();
			expect(loadTeam(paths).members.fe_r1?.department).toBe("前端部");

			// An L1 manager tries to hire into a sibling department (the quality dept) -> rejected
			const crossDept = await rdTool.execute(
				"m-cross",
				{
					departments: [
						{
							name: "质量部",
							members: [{ name: "qa_x", codename: "阿七", role: "worker" }],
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
							name: "组件组",
							manager: { name: "ui_lead", codename: "阿八" },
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

	it("directSpanRemindThreshold 可热配置：自定义阈值 4 提前提醒，设为 0 关闭全部直属提醒，建制指引同步反映", async () => {
		const dir = makeTempDir("steward-hire-span-config-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "甲一", role: "worker", department: "" },
			{ name: "w2", codename: "甲二", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = makeRuntime(dir, { approve: true });
		try {
			const bossHire = createBossHireTool(() => rt);

			// 1) Hot-swapped threshold 4: the 3rd person triggers no reminder, the 4th does
			rt.updateConfig({ directSpanRemindThreshold: 4 });
			expect(rt.config.directSpanRemindThreshold).toBe(4);
			expect(buildTaskStaffingPrompt(loadTeam(paths), { directSpanRemindThreshold: 4 })).toContain("4+ direct reports");

			const res3 = await bossHire.execute(
				"cfg-3",
				{ members: [{ name: "w3", codename: "甲三", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res3.isError).toBeFalsy();
			expect(countOf(textOf(res3), "[org span warning]"), `阈值 4 下第 3 人不得出 span warning：${textOf(res3)}`).toBe(0);
			expect(countOf(textOf(res3), "[org suggestion]"), `阈值 4 下第 3 人不得出 roster 层组织建议：${textOf(res3)}`).toBe(0);

			const res4 = await bossHire.execute(
				"cfg-4",
				{ members: [{ name: "w4", codename: "甲四", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res4.isError).toBeFalsy();
			expect(textOf(res4)).toContain("org span warning");
			expect(textOf(res4)).toContain("have 4 direct members");

			// 2) Hot-swapped threshold 0 (reminders off): hiring on up to the 5th person raises no org reminder at all
			rt.updateConfig({ directSpanRemindThreshold: 0 });
			expect(rt.config.directSpanRemindThreshold).toBe(0);
			expect(buildTaskStaffingPrompt(loadTeam(paths), { directSpanRemindThreshold: 0 })).not.toContain("7+ direct reports");

			const res5 = await bossHire.execute(
				"cfg-5",
				{ members: [{ name: "w5", codename: "甲五", role: "worker" }] },
				undefined,
				undefined,
				dummyCtx,
			);
			expect(res5.isError).toBeFalsy();
			expect(countOf(textOf(res5), "[org span warning]"), `阈值 0 关闭全部提醒，不得出 span warning：${textOf(res5)}`).toBe(0);
			expect(countOf(textOf(res5), "[org suggestion]"), `阈值 0 关闭全部提醒，不得出 roster 层组织建议：${textOf(res5)}`).toBe(0);
		} finally {
			rt.stop();
		}
	});
});

it("model-side hire tools omit model and thinkingLevel from schemas and ignore raw overrides", async () => {
	const dir = makeTempDir("steward-hire-no-model-thinking-");
	const paths = stewardPaths(dir);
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
		for (const name of ["m1", "w1", "w2"]) {
			expect(team.members[name]?.model, `${name} must not receive a model override from model-side hire`).toBeUndefined();
			expect(team.members[name]?.thinkingLevel, `${name} must not receive a thinkingLevel override from model-side hire`).toBeUndefined();
		}
	} finally {
		rt.stop();
	}
});
