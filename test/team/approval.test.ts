import { afterEach, expect, it } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as __load1 from "../../src/team/approval.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { spawnProbe } from "../helpers/child-probe.ts";

import type { ChildProcess } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import { fileURLToPath } from "node:url";

// Three behaviours of the first-time teaming approval (contract: processable after a restart, still blocking after a rejection, released once the hire is approved).
/** Bounded wait for the child process to write `ready` (12s cap, matching the old runner's waitForChildFile). */
async function waitForFile(path: string, child: ChildProcess): Promise<void> {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		if (existsSync(path)) return;
		if (child.exitCode !== null || child.signalCode !== null) throw new Error(`子进程提前退出（${child.exitCode ?? child.signalCode}），没写出 ${path}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`等待子进程写 ${path} 超时`);
}

/** The rest of this file's cases bring their own `try/finally`; these two miss it, so `afterEach` deletes them after registering. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});


it("门禁：空团队待审批或仍有下属工单未结清时，Boss 根任务 finish_task(done) 被拦", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-fin-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const missing = await runtime.finishTask("boss", "t-missing", { outcome: "done" });
	expect(!missing.ok, "不存在的根任务不能假结单").toBeTruthy();
	const rootTask = await runtime.createTask("boss", "整理仓库文档");
	await runtime.hire([{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	expect(runtime.pendingApproval(), "空团队首次雇佣应进入待审批").toBeTruthy();
	const whilePending = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	expect(!whilePending.ok && /user approval/.test(whilePending.message), `待审批期间不能结掉根任务：${whilePending.message}`).toBeTruthy();
	await runtime.approveHire();
	const closed = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	expect(closed.ok, `审批完成且无未结子单后应能结掉根任务：${closed.message}`).toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("审批：首批申请落盘，重启后仍然待处理", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-a-"));
	const paths = stewardPaths(dir);
	let shownId;
	const first = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		requestHireApproval: async (request) => {
			shownId = request.id;
			return undefined;
		},
	});
	const asked = await first.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	expect(!asked.ok && asked.status === "pending" && asked.requestId === shownId, `首批应返回待审批状态和编号：${asked.message}`).toBeTruthy();
	const pending = first.pendingApproval()!;
	expect(pending && pending.first && pending.id === shownId, "Esc 应保留已打开的首批申请").toBeTruthy();
	expect(pending.members.length === 1 && pending.members[0]!.name === "a1", "申请要带着完整名单").toBeTruthy();
	// Really written to disk (a restart trusts files only)
	expect(existsSync(paths.approval), `申请应落盘到 ${paths.approval}`).toBeTruthy();
	const raw = JSON.parse(readFileSync(paths.approval, "utf8"));
	expect(raw.status, `落盘状态应是 pending，实际 ${raw.status}`).toBe("pending");
	first.stop();

	const { default: install } = __load0;
	type Handler = (event: unknown, ctx: unknown) => unknown;
	const handlers = new Map<string, Handler>();
	const api = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		registerCommand() {},
		registerTool() {},
	};
	install(api as unknown as Parameters<typeof install>[0]);
	const restored: string[] = [];
	const ctx = {
		cwd: dir,
		hasUI: true,
		ui: {
			select: async (title: string, choices: string[]) => {
				restored.push(title);
				return choices[0];
			},
			notify() {},
		},
		sessionManager: { getBranch: () => [] },
	};
	await handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	expect(restored.length === 1 && restored[0]!.includes(pending.id), "重启后应自动打开同一份申请").toBeTruthy();
	expect(loadTeam(paths).members.a1, "批准后成员应入册").toBeTruthy();
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "落盘状态应更新成 approved").toBe("approved");
	await handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});

it("审批：跨进程提交和决定在同一批次上串行", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-process-"));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { paths } = runtime;
	async function compete(action: string, contender: () => Promise<void>) {
		const ready = join(paths.root, `${action}-ready`);
		const release = join(paths.root, `${action}-release`);
		const probe = spawnProbe(fileURLToPath(new URL("./probes/approval-race.ts", import.meta.url)), {
			args: [dir, ready, release, action],
		});
		try {
			await waitForFile(ready, probe.child);
			await contender();
		} finally {
			writeFileSync(release, "release");
			expect((await probe.done).code, `子进程没有成功保存 ${action}`).toBe(0);
		}
	}
	try {
		await compete("submit", async () => {
			await runtime.hire([{ name: "second", role: "worker" }]);
			expect(!existsSync(paths.approval), "第一批写盘期间，另一进程不可新增申请").toBeTruthy();
		});
		const request = runtime.pendingApproval()!;
		expect(request?.members[0]!.name, "第一批申请保存成功，成员名单保持原样").toBe("first");
		await compete("reject", async () => {
			expect(!(await runtime.approveHire(request.id)).ok, "拒绝写盘期间，另一进程不可批准同一批次").toBeTruthy();
		});
		const rejected = JSON.parse(readFileSync(paths.approval, "utf8"));
		expect(rejected.id === request.id && rejected.status === "rejected" && Object.keys(loadTeam(paths).members).length === 0, "终态必须与花名册一致").toBeTruthy();
		await runtime.hire([{ name: "later", role: "worker" }]);
		const next = runtime.pendingApproval()!;
		expect(next && next.id !== request.id, "应生成新一批申请").toBeTruthy();
		expect(!runtime.rejectHire("过期弹窗", request.id).ok && !(await runtime.approveHire(request.id)).ok, "过期的同意和拒绝都不能处理新申请").toBeTruthy();
		expect(runtime.pendingApproval()?.id, "过期决定不影响新申请").toBe(next.id);
		await compete("approve", async () => {
			expect(loadTeam(paths).members.later?.hireRequestId, "批准终态落盘之前，名册已提交批准的批次").toBe(next.id);
			expect(!runtime.rejectHire("并发拒绝", next.id).ok, "名册已提交时，另一进程不可覆盖该批次终态").toBeTruthy();
		});
		expect(runtime.pendingApproval() === undefined && runtime.lastRequest?.status === "approved" && runtime.lastRequest?.id === next.id, "批准终态与入册批次一致").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("审批：无 version 的旧申请按姓名+入职时间收敛，成员字段变更不再永久 pending", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const asked = await runtime.hire([{ name: "legacy1", codename: "阿一", role: "worker", department: "docs" }]);
	expect(!asked.ok && runtime.pendingApproval(), "首批应先进入待审批").toBeTruthy();
	// Simulate a pre-upgrade old request: no version and no hireRequestId; the member is already on the roster, but codename/role/department were changed later.
	const legacy = JSON.parse(readFileSync(paths.approval, "utf8"));
	delete legacy.version;
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "legacy1", codename: "阿一", role: "worker", department: "docs" }]);
	team.members.legacy1!.codename = "阿甲";
	team.members.legacy1!.role = "reviewer";
	team.members.legacy1!.department = "quality";
	saveTeam(paths, team);
	writeFileSync(paths.approval, JSON.stringify(legacy, null, 2));
	const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	expect(restarted.pendingApproval(), "旧申请应在名册+入职时间对上后收敛，不能永久 pending").toBe(undefined);
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "收敛后应落盘 approved").toBe("approved");
	runtime.stop();
	restarted.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("审批：旧申请对账不把同名成员在新批次重新入册误判为本批已入册", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-rehire-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	let restarted;
	try {
		await runtime.hire([{ name: "rehire", codename: "阿复", role: "worker", department: "docs" }]);
		// A pre-upgrade old request: no version; the member with the same name in the roster was re-registered elsewhere (in a new batch).
		const legacy = JSON.parse(readFileSync(paths.approval, "utf8"));
		delete legacy.version;
		expect(legacy.status, "前置：应先将本批落成待审批申请").toBe("pending");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "rehire", codename: "阿别", role: "worker", department: "quality" }]);
		// The new code always writes a batch number when approving: the join time is later than this request, but the batch number belongs elsewhere.
		team.members.rehire!.hireRequestId = "hire-other-batch";
		saveTeam(paths, team);
		writeFileSync(paths.approval, JSON.stringify(legacy, null, 2));
		restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const pending = restarted.pendingApproval();
		expect(pending, "别处重入册的同名成员不得让旧申请自动收敛为 approved").not.toBe(undefined);
		expect(pending!.id === legacy.id && pending!.status === "pending", `本批仍应待审批：${JSON.stringify(pending)}`).toBeTruthy();
		expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "盘上旧申请不得被自动改成 approved").toBe("pending");
	} finally {
		restarted?.stop();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("审批：别的实例改过审批文件，本实例读盘就能看到；缺部门的申请按直属 boss 批准", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-appr2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const a = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const asked = await a.hire([{ name: "w1", codename: "阿岩", role: "worker" }]);
	expect(asked.ok, "首批应落申请而不是直接入册").toBe(false);
	// Hand-edit the approval file to approved (simulating another instance or the user approving it): the old implementation only read the in-memory cache and hung forever.
	const file = JSON.parse(readFileSync(paths.approval, "utf8"));
	file.status = "approved";
	file.decidedAt = Date.now();
	writeFileSync(paths.approval, JSON.stringify(file, null, 2));
	const b = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	expect(b.pendingApproval(), "磁盘已批准，本实例不该还认为有待处理申请").toBe(undefined);
	expect(!/待批申请会自动打开审批框/.test(b.firstBatchBlock() ?? ""), "已批准后不应再提示待批审批框（但花名册仍空时继续要求入册）").toBeTruthy();
	// When the persisted request has no department, approving falls back to "directly under boss" and must not be rejected wholesale by general.
	const bare = JSON.parse(readFileSync(paths.approval, "utf8"));
	for (const member of bare.members) delete member.department;
	bare.status = "pending";
	writeFileSync(paths.approval, JSON.stringify(bare, null, 2));
	const c = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const approved = await c.approveHire();
	expect(approved.ok, `缺部门的申请应能批准：${approved.message}`).toBeTruthy();
	expect(loadTeam(paths).members.w1!.department, "缺部门 = 直属 boss").toBe("");
	expect(b.firstBatchBlock(), "另一实例批准入册后，本实例应自动刷新花名册并立即放行").toBe(undefined);
	a.stop();
	b.stop();
	c.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("审批：按当前花名册复核首批标记并恢复批准终态", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-first-"));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { paths } = runtime;
	try {
		await runtime.hire([{ name: "candidate" }]);
		const original = runtime.pendingApproval()!;
		expect(original?.first, "空团队提交时是首批").toBeTruthy();
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "prior", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const pending = runtime.pendingApproval();
		expect(pending?.id === original!.id && !pending!.first && !pending.reason.includes("first hire"), "名单变动后应显示为非首批申请").toBeTruthy();

		expect((await runtime.approveHire(original.id)).ok, "用户仍可批准已提交的同一批次").toBeTruthy();
		const approved = JSON.parse(readFileSync(paths.approval, "utf8"));
		expect(approved.status === "approved" && !approved.first && !approved.reason.includes("first hire"), "批准时应按录入前的花名册保存首批标记和理由").toBeTruthy();
		writeFileSync(paths.approval, JSON.stringify(original));
		expect(runtime.pendingApproval() === undefined && runtime.lastRequest?.status === "approved" && !runtime.lastRequest?.first, "从名册恢复终态时同批成员不能让首批标记失真").toBeTruthy();

		delete approved.decidedAt;
		writeFileSync(paths.approval, JSON.stringify(approved));
		const { loadApproval } = __load1;
		expect(loadApproval(paths), "缺决定时间的记录不应当作有效批准").toBe(undefined);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("审批：拒绝后继续拦截实施与派活，团队保持为空", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-approval-b-")));
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	runtime.setTask("整理仓库文档");
	const rootTask = await runtime.createTask("boss", "整理仓库文档");
	expect(rootTask.taskId, "Boss 自建根任务应成功").toBeTruthy();
	await runtime.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	expect(runtime.pendingApproval(), "应当有等批准的申请").toBeTruthy();

	// While awaiting approval: file edits, dispatches and wrap-ups are all blocked (only read-only research is let through).
	const blocked = runtime.blockedFromEditing() ?? "";
	expect(/user approval/i.test(blocked), `等审批时应拦改文件并说明原因：${blocked}`).toBeTruthy();
	expect(/team is not formed|first members/i.test(blocked) || /等用户批准/.test(blocked), `拦截文案要指向组队审批：${blocked}`).toBeTruthy();
	expect(runtime.blockedByDraft(), "等审批时 talk/hire 也要被拦").not.toBe(undefined);
	let talked = false;
	try {
		await runtime.talk("a1", "先干起来");
		talked = true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		expect(/unknown member/.test(message), `此时派活只会得到「没有这个成员」：${message}`).toBeTruthy();
	}
	expect(!talked, "团队为空时派活不该成功").toBeTruthy();

	// The user rejects: a terminal state, still blocking.
	const rejected = runtime.rejectHire("这版编制不合适");
	expect(rejected.ok, `应当能拒绝，实际：${rejected.message}`).toBeTruthy();
	expect(runtime.pendingApproval(), "拒绝后不该再有待处理申请").toBe(undefined);
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "落盘状态应更新成 rejected").toBe("rejected");
	expect(runtime.blockedFromEditing(), "拒绝之后仍然不许改文件").not.toBe(undefined);
	const again = await runtime.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	expect(!again.ok && runtime.pendingApproval(), "再提交只能重新立一份申请，不能自己入册").toBeTruthy();
	expect(Object.keys(runtime.team.members).length, "拒绝后团队应当还是空的").toBe(0);
	runtime.stop();
});

it("审批：批准入册后 boss 可以亲自执行计划里的任何环节", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-approval-c-")));
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => runtime.lines() });
	runtime.start();
	runtime.setTask("整理仓库文档");
	await runtime.createTask("boss", "整理仓库文档");
	const asked = await runtime.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	expect(!asked.ok, "首批应当先立申请").toBeTruthy();
	const request = runtime.pendingApproval()!;
	const approved = await runtime.approveHire();
	expect(approved.ok, `批准应成功：${approved.message}`).toBeTruthy();
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "界面刷新不能覆盖本次批准终态").toBe("approved");
	// Simulate exiting right after the roster was written but before the approval terminal state was written.
	writeFileSync(paths.approval, JSON.stringify(request));
	const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	expect(!restarted.pendingApproval() && restarted.lastRequest?.status === "approved" && restarted.lastRequest.first, "从已入册的首批恢复批准终态和首批标记").toBeTruthy();
	restarted.stop();
	// After registration: file writes are no longer blocked, and the "acting without a plan" reminder no longer lights up.
	expect(runtime.blockedFromEditing(), `批准后改文件应当放行：${runtime.blockedFromEditing()}`).toBe(undefined);
	expect(!runtime.shouldWarnSelfEdit(), "计划已确认，自干不该再亮 selfEdit 警示").toBeTruthy();
	expect(runtime.canEditFiles(), "批准后 boss 应当能亲自执行").toBeTruthy();
	// Approving twice: no duplicate registration and no throw.
	const twice = await runtime.approveHire();
	expect(!twice.ok, "没有待处理申请时重复批准应被温和拒绝").toBeTruthy();
	expect(Object.keys(runtime.team.members).length, "重复批准不该重复入册").toBe(1);
	runtime.stop();
});
