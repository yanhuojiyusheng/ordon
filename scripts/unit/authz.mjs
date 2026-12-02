import {
	rmSync,
} from "node:fs";
import {
	assert,
	authorize,
	check,
	fixtureTeam,
	freshProject,
	hireDepartment,
	hireMembers,
	loadTeam,
	runtimeModule,
	saveTeam,
} from "./lib/context.mjs";

await check("H2：主管不能解雇别的部门的人（越权被拒）", () => {
	const team = fixtureTeam();
	const denied = authorize(team, { from: "dm", action: "fire", target: "cw" });
	assert(!denied.ok, "跨部门解雇被放行了");
	assert(denied.reason.includes("core"), `拒绝理由要指出对方部门，实际：${denied.reason}`);
	const allowed = authorize(team, { from: "dm", action: "fire", target: "dw" });
	assert(allowed.ok, `本部门解雇应放行，实际拒绝：${allowed.reason}`);
});

await check("H2：主管不能给越权部门的人写交接笔记", () => {
	const team = fixtureTeam();
	const denied = authorize(team, { from: "cm", action: "note", target: "dw" });
	// 跨部门写笔记：docm 的人被别的部门塞上下文是真实风险，必须拒。
	assert(!denied.ok, "跨部门写笔记被放行了");
	const self = authorize(team, { from: "dm", action: "note", target: "dw" });
	assert(self.ok, `本部门写笔记应放行，实际：${self.reason}`);
});

await check("H2：主管往别的部门招人被拒，往自己部门招人放行", () => {
	const team = fixtureTeam();
	const denied = authorize(team, { from: "dm", action: "hire", department: "core" });
	assert(!denied.ok, "跨部门招人被放行了");
	const allowed = authorize(team, { from: "dm", action: "hire", department: "docs" });
	assert(allowed.ok, `本部门招人应放行，实际：${allowed.reason}`);
	// 省略部门时默认自己部门（模型经常不写）。
	assert(hireDepartment(team, "dm", undefined) === "docs", "缺省部门应是发起者的部门");
	// 部门留空的成员直属 boss：它们没有部门可给，也不能替部门招人。
	assert(hireDepartment(team, "boss", undefined) === "", "boss 不写部门 = 不进部门（空串）");
	assert(hireDepartment(team, "boss", "core") === "core", "boss 写部门就按写的来");
	const direct = authorize(team, { from: "dm", action: "note", target: "free" });
	assert(!direct.ok, `主管不该能动外部门/直属成员，实际放行：${JSON.stringify(direct)}`);
});

await check("H2：worker 没有管理权限，被解雇的发起者一律被拒", () => {
	const team = fixtureTeam();
	const worker = authorize(team, { from: "cw", action: "fire", target: "cr" });
	assert(!worker.ok, "worker 竟然能解雇人");
	assert(worker.reason.includes("没有管理权限"), `理由要说明权限，实际：${worker.reason}`);
	const ghost = authorize(team, { from: "gone", action: "note", target: "dw" });
	assert(!ghost.ok, "已解雇的成员仍能发号施令");
	const boss = authorize(team, { from: "boss", action: "fire", target: "dm" });
	assert(boss.ok, "前台/boss 应全权");
});

await check("H2：主管不能开除自己或别的主管", () => {
	const team = fixtureTeam();
	const self = authorize(team, { from: "dm", action: "fire", target: "dm" });
	assert(!self.ok, "竟然允许自己开除自己");
	const peer = authorize(team, { from: "dm", action: "fire", target: "cm" });
	assert(!peer.ok, "竟然允许开除别的主管");
});

await check("授权：只接受现任主管的普通成员招聘，批准前复核申请人", async () => {
	const { dir, paths, team } = freshProject("managed-hire");
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿满", role: "manager", department: "docs" },
		{ name: "m2", codename: "小汪", role: "worker", department: "docs" },
		...Array.from({ length: 8 }, (_, i) => ({ name: `staff-${i}`, role: "worker", department: "" })),
	]);
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		runtime.pool.insert = async () => "";
		runtime.start();
		const request = async (sender, members, tag, generation = 1) => {
			for (const handler of runtime.pool.eventHandlers) {
				handler(sender, { kind: "delegate", generation, requestId: `hire-${tag}`, from: "阿满", target: "", task: "", hire: members });
			}
			await new Promise((resolve) => setImmediate(resolve));
		};
		await request("m2", [{ name: "fake", role: "worker" }], "fake");
		assert(!runtime.pendingApproval(), "显示代号不能把普通成员当成主管");
		await request("m1", [{ name: "bad", role: "boss" }], "bad");
		await request("m1", [{ name: "bad2", role: "manager" }], "bad2");
		assert(!runtime.pendingApproval(), "主管不能招聘 boss 或另一名主管");
		// 满 10 人后一次招 3 人达到 30%（向上取整）阈值，进入待批申请以验证重启后权限复核。
		await request("m1", [
			{ name: "valid", role: "worker" },
			{ name: "valid2", role: "worker" },
			{ name: "valid3", role: "reviewer" },
		], "valid");
		assert(runtime.pendingApproval()?.members[0]?.name === "valid", "现任主管可以申请本部门普通成员");
		assert((await runtime.fire(["m1"])).ok, "申请期间原主管暂离");
		runtime.stop();
		const reopened = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			assert((await reopened.appointManager("docs", "m2")).ok, "换任主管");
			assert((await reopened.recall("m1")).ok, "原主管可召回");
			const disk = loadTeam(paths);
			assert(disk.members.m1.role === "worker" && disk.departments[0].manager === "m2", "召回保留身份和会话，管理权限由现任主管持有");
			const result = await reopened.approveHire();
			assert(!result.ok && !loadTeam(paths).members.valid, "重启后批准也必须复核原申请人是否仍在任");
			assert(reopened.lastRequest?.decidedBy === "recheck", "权限复核失败应落盘终态");
		} finally {
			reopened.stop();
		}
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
