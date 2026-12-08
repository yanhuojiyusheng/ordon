import {
	spawn,
} from "node:child_process";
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
import {
	pathToFileURL,
} from "node:url";
import {
	StewardRuntime,
	assert,
	buildDir,
	check,
	ensureDirs,
	hireMembers,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	stewardPaths,
	waitForChildFile,
} from "./lib/context.mjs";

// 首次组队审批的三条行为（契约：重启后可处理、拒绝后继续拦截、批准入册后放行）。
await check("门禁：空团队待审批或仍有下属工单未结清时，Boss 根任务 finish_task(done) 被拦", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-fin-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const missing = await runtime.finishTask("boss", "t-missing", { outcome: "done" });
	assert(!missing.ok, "不存在的根任务不能假结单");
	const rootTask = await runtime.createTask("boss", "整理仓库文档");
	await runtime.hire([{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	assert(runtime.pendingApproval(), "空团队首次雇佣应进入待审批");
	const whilePending = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	assert(!whilePending.ok && /用户批准|审批/.test(whilePending.message), `待审批期间不能结掉根任务：${whilePending.message}`);
	await runtime.approveHire();
	const closed = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	assert(closed.ok, `审批完成且无未结子单后应能结掉根任务：${closed.message}`);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("审批：首批申请落盘，重启后仍然待处理", async () => {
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
	assert(!asked.ok && asked.status === "pending" && asked.requestId === shownId, `首批应返回待审批状态和编号：${asked.message}`);
	const pending = first.pendingApproval();
	assert(pending && pending.first && pending.id === shownId, "Esc 应保留已打开的首批申请");
	assert(pending.members.length === 1 && pending.members[0].name === "a1", "申请要带着完整名单");
	// 真的写到磁盘上了（重启只认文件）
	assert(existsSync(paths.approval), `申请应落盘到 ${paths.approval}`);
	const raw = JSON.parse(readFileSync(paths.approval, "utf8"));
	assert(raw.status === "pending", `落盘状态应是 pending，实际 ${raw.status}`);
	first.stop();

	const { default: install } = await load("extension/steward.js");
	const handlers = new Map();
	install({ on: (name, fn) => handlers.set(name, fn), registerCommand() {}, registerTool() {} });
	const restored = [];
	const ctx = {
		cwd: dir,
		hasUI: true,
		ui: {
			select: async (title, choices) => {
				restored.push(title);
				return choices[0];
			},
			notify() {},
		},
		sessionManager: { getBranch: () => [] },
	};
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	assert(restored.length === 1 && restored[0].includes(pending.id), "重启后应自动打开同一份申请");
	assert(loadTeam(paths).members.a1, "批准后成员应入册");
	assert(JSON.parse(readFileSync(paths.approval, "utf8")).status === "approved", "落盘状态应更新成 approved");
	await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});

await check("审批：跨进程提交和决定在同一批次上串行", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-process-"));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { paths } = runtime;
	async function compete(action, contender) {
		const ready = join(paths.root, `${action}-ready`);
		const release = join(paths.root, `${action}-release`);
		const child = spawn(process.execPath, ["--input-type=module", "-e", `
			import fs from "node:fs";
			import { basename } from "node:path";
			import { syncBuiltinESMExports } from "node:module";
			const [module, cwd, ready, release, action] = process.argv.slice(1);
			const rename = fs.renameSync;
			fs.renameSync = (source, target) => {
				if (basename(target) === "approval.json" && !fs.existsSync(ready)) {
					fs.writeFileSync(ready, "ready");
					const deadline = Date.now() + 10_000;
					const pause = new Int32Array(new SharedArrayBuffer(4));
					while (!fs.existsSync(release) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
					if (!fs.existsSync(release)) throw new Error("wait for approval race timed out");
				}
				rename(source, target);
			};
			syncBuiltinESMExports();
			const { StewardRuntime } = await import(module);
			const owner = new StewardRuntime({ cwd, deliverToBoss: () => {} });
			try {
				if (action === "submit") await owner.hire([{ name: "first", role: "worker" }]);
				else if (action === "reject") {
					if (!owner.rejectHire().ok) throw new Error("rejection was not saved");
				} else if (!(await owner.approveHire()).ok) throw new Error("approval was not saved");
			} finally {
				owner.stop();
			}
		`, pathToFileURL(join(buildDir, "workflow/runtime.js")).href, dir, ready, release, action], { stdio: ["ignore", "ignore", "inherit"] });
		const exited = new Promise((resolve) => child.once("exit", resolve));
		try {
			await waitForChildFile(ready, child);
			await contender();
		} finally {
			writeFileSync(release, "release");
			assert(await exited === 0, `子进程没有成功保存 ${action}`);
		}
	}
	try {
		await compete("submit", async () => {
			await runtime.hire([{ name: "second", role: "worker" }]);
			assert(!existsSync(paths.approval), "第一批写盘期间，另一进程不可新增申请");
		});
		const request = runtime.pendingApproval();
		assert(request?.members[0].name === "first", "第一批申请保存成功，成员名单保持原样");
		await compete("reject", async () => {
			assert(!(await runtime.approveHire(request.id)).ok, "拒绝写盘期间，另一进程不可批准同一批次");
		});
		const rejected = JSON.parse(readFileSync(paths.approval, "utf8"));
		assert(rejected.id === request.id && rejected.status === "rejected" && Object.keys(loadTeam(paths).members).length === 0, "终态必须与花名册一致");
		await runtime.hire([{ name: "later", role: "worker" }]);
		const next = runtime.pendingApproval();
		assert(next && next.id !== request.id, "应生成新一批申请");
		assert(!runtime.rejectHire("过期弹窗", request.id).ok && !(await runtime.approveHire(request.id)).ok, "过期的同意和拒绝都不能处理新申请");
		assert(runtime.pendingApproval()?.id === next.id, "过期决定不影响新申请");
		await compete("approve", () => {
			assert(loadTeam(paths).members.later?.hireRequestId === next.id, "批准终态落盘之前，名册已提交批准的批次");
			assert(!runtime.rejectHire("并发拒绝", next.id).ok, "名册已提交时，另一进程不可覆盖该批次终态");
		});
		assert(runtime.pendingApproval() === undefined && runtime.lastRequest?.status === "approved" && runtime.lastRequest.id === next.id, "批准终态与入册批次一致");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("审批：无 version 的旧申请按姓名+入职时间收敛，成员字段变更不再永久 pending", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const asked = await runtime.hire([{ name: "legacy1", codename: "阿一", role: "worker", department: "docs" }]);
	assert(!asked.ok && runtime.pendingApproval(), "首批应先进入待审批");
	// 模拟升级前的旧申请：没有 version，也没有 hireRequestId；成员已入册，但 codename/role/部门后来被改过。
	const legacy = JSON.parse(readFileSync(paths.approval, "utf8"));
	delete legacy.version;
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "legacy1", codename: "阿一", role: "worker", department: "docs" }]);
	team.members.legacy1.codename = "阿甲";
	team.members.legacy1.role = "reviewer";
	team.members.legacy1.department = "quality";
	saveTeam(paths, team);
	writeFileSync(paths.approval, JSON.stringify(legacy, null, 2));
	const restarted = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	assert(restarted.pendingApproval() === undefined, "旧申请应在名册+入职时间对上后收敛，不能永久 pending");
	assert(JSON.parse(readFileSync(paths.approval, "utf8")).status === "approved", "收敛后应落盘 approved");
	runtime.stop();
	restarted.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("审批：旧申请对账不把同名成员在新批次重新入册误判为本批已入册", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-rehire-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	let restarted;
	try {
		await runtime.hire([{ name: "rehire", codename: "阿复", role: "worker", department: "docs" }]);
		// 升级前的旧申请：没有 version；名册里同名成员是在别处（新批次）重新入册的。
		const legacy = JSON.parse(readFileSync(paths.approval, "utf8"));
		delete legacy.version;
		assert(legacy.status === "pending", "前置：应先将本批落成待审批申请");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "rehire", codename: "阿别", role: "worker", department: "quality" }]);
		// 新代码批准时都会写批次号：入职时间已晚于本申请，但批次号是别处的。
		team.members.rehire.hireRequestId = "hire-other-batch";
		saveTeam(paths, team);
		writeFileSync(paths.approval, JSON.stringify(legacy, null, 2));
		restarted = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
		const pending = restarted.pendingApproval();
		assert(pending !== undefined, "别处重入册的同名成员不得让旧申请自动收敛为 approved");
		assert(pending.id === legacy.id && pending.status === "pending", `本批仍应待审批：${JSON.stringify(pending)}`);
		assert(
			JSON.parse(readFileSync(paths.approval, "utf8")).status === "pending",
			"盘上旧申请不得被自动改成 approved",
		);
	} finally {
		restarted?.stop();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("审批：别的实例改过审批文件，本实例读盘就能看到；缺部门的申请按直属 boss 批准", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-appr2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const a = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const asked = await a.hire([{ name: "w1", codename: "阿岩", role: "worker" }]);
	assert(asked.ok === false, "首批应落申请而不是直接入册");
	// 手工把审批文件改成 approved（模拟另一个实例/用户自己批准）：旧实现只看内存缓存会一直卡住。
	const file = JSON.parse(readFileSync(paths.approval, "utf8"));
	file.status = "approved";
	file.decidedAt = Date.now();
	writeFileSync(paths.approval, JSON.stringify(file, null, 2));
	const b = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	assert(b.pendingApproval() === undefined, "磁盘已批准，本实例不该还认为有待处理申请");
	assert(!/待批申请会自动打开审批框/.test(b.firstBatchBlock() ?? ""), "已批准后不应再提示待批审批框（但花名册仍空时继续要求入册）");
	// 落盘的申请里没有 department 时，批准走的是「直属 boss」，不能被 general 整批拒掉。
	const bare = JSON.parse(readFileSync(paths.approval, "utf8"));
	for (const member of bare.members) delete member.department;
	bare.status = "pending";
	writeFileSync(paths.approval, JSON.stringify(bare, null, 2));
	const c = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const approved = await c.approveHire();
	assert(approved.ok, `缺部门的申请应能批准：${approved.message}`);
	assert(loadTeam(paths).members.w1.department === "", "缺部门 = 直属 boss");
	assert(b.firstBatchBlock() === undefined, "另一实例批准入册后，本实例应自动刷新花名册并立即放行");
	a.stop();
	b.stop();
	c.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("审批：按当前花名册复核首批标记并恢复批准终态", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-first-"));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { paths } = runtime;
	try {
		await runtime.hire([{ name: "candidate" }]);
		const original = runtime.pendingApproval();
		assert(original?.first, "空团队提交时是首批");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "prior", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const pending = runtime.pendingApproval();
		assert(pending?.id === original.id && !pending.first && !pending.reason.includes("first hire"), "名单变动后应显示为非首批申请");

		assert((await runtime.approveHire(original.id)).ok, "用户仍可批准已提交的同一批次");
		const approved = JSON.parse(readFileSync(paths.approval, "utf8"));
		assert(approved.status === "approved" && !approved.first && !approved.reason.includes("first hire"), "批准时应按录入前的花名册保存首批标记和理由");
		writeFileSync(paths.approval, JSON.stringify(original));
		assert(runtime.pendingApproval() === undefined && runtime.lastRequest?.status === "approved" && !runtime.lastRequest.first, "从名册恢复终态时同批成员不能让首批标记失真");

		delete approved.decidedAt;
		writeFileSync(paths.approval, JSON.stringify(approved));
		const { loadApproval } = await load("team/approval.js");
		assert(loadApproval(paths) === undefined, "缺决定时间的记录不应当作有效批准");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("审批：拒绝后继续拦截实施与派活，团队保持为空", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-b-"));
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	runtime.setTask("整理仓库文档");
	const rootTask = await runtime.createTask("boss", "整理仓库文档");
	assert(rootTask.taskId, "Boss 自建根任务应成功");
	await runtime.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	assert(runtime.pendingApproval(), "应当有等批准的申请");

	// 等审批期间：改文件、派活、收尾都要被拦（只读调研才放行）。
	const blocked = runtime.blockedFromEditing() ?? "";
	assert(/批准/.test(blocked), `等审批时应拦改文件并说明原因：${blocked}`);
	assert(/first|首批|组队/.test(blocked) || /等用户批准/.test(blocked), `拦截文案要指向组队审批：${blocked}`);
	assert(runtime.blockedByDraft() !== undefined, "等审批时 talk/hire 也要被拦");
	let talked = false;
	try {
		await runtime.talk("a1", "先干起来");
		talked = true;
	} catch (error) {
		assert(/unknown member/.test(error.message), `此时派活只会得到「没有这个成员」：${error.message}`);
	}
	assert(!talked, "团队为空时派活不该成功");

	// 用户拒绝：终态，继续拦。
	const rejected = runtime.rejectHire("这版编制不合适");
	assert(rejected.ok, `应当能拒绝，实际：${rejected.message}`);
	assert(runtime.pendingApproval() === undefined, "拒绝后不该再有待处理申请");
	assert(JSON.parse(readFileSync(paths.approval, "utf8")).status === "rejected", "落盘状态应更新成 rejected");
	assert(runtime.blockedFromEditing() !== undefined, "拒绝之后仍然不许改文件");
	const again = await runtime.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	assert(!again.ok && runtime.pendingApproval(), "再提交只能重新立一份申请，不能自己入册");
	assert(Object.keys(runtime.team.members).length === 0, "拒绝后团队应当还是空的");
	runtime.stop();
});

await check("审批：批准入册后 boss 可以亲自执行计划里的任何环节", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-c-"));
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => runtime.lines() });
	runtime.start();
	runtime.setTask("整理仓库文档");
	await runtime.createTask("boss", "整理仓库文档");
	const asked = await runtime.hire([{ name: "a1", codename: "阿一", role: "worker", department: "docs" }]);
	assert(!asked.ok, "首批应当先立申请");
	const request = runtime.pendingApproval();
	const approved = await runtime.approveHire();
	assert(approved.ok, `批准应成功：${approved.message}`);
	assert(JSON.parse(readFileSync(paths.approval, "utf8")).status === "approved", "界面刷新不能覆盖本次批准终态");
	// 模拟花名册已经写入、审批终态还没来得及写入就退出。
	writeFileSync(paths.approval, JSON.stringify(request));
	const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	assert(!restarted.pendingApproval() && restarted.lastRequest?.status === "approved" && restarted.lastRequest.first, "从已入册的首批恢复批准终态和首批标记");
	restarted.stop();
	// 入册之后：写文件不再被拦，也不再亮「没计划就自己动手」的提醒。
	assert(runtime.blockedFromEditing() === undefined, `批准后改文件应当放行：${runtime.blockedFromEditing()}`);
	assert(!runtime.shouldWarnSelfEdit(), "计划已确认，自干不该再亮 selfEdit 警示");
	assert(runtime.canEditFiles(), "批准后 boss 应当能亲自执行");
	// 重复批准：不重复入册、不抛错。
	const twice = await runtime.approveHire();
	assert(!twice.ok, "没有待处理申请时重复批准应被温和拒绝");
	assert(Object.keys(runtime.team.members).length === 1, "重复批准不该重复入册");
	runtime.stop();
});
