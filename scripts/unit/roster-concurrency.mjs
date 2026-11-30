import {
	mkdtempSync,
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
	assert,
	check,
	freshProject,
	hireMembers,
	loadTeam,
	runtimeModule,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

// ---------------------------------------------------------------- M1：并发招聘不越限
await check("M1：两批并发招聘不会一起越过硬上限", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m1-"));
	const paths = stewardPaths(dir);
	// 硬上限 2：两批各 2 人，任何一批单独看都「刚好等于上限」，
	// 两批一起提交就会到 4 —— 必须有一批在提交时就被拒。
	saveTeam(paths, loadTeam(paths));
	writeFileSync(
		join(dir, ".pi/steward/config.json"),
		JSON.stringify({ maxTeamSize: 2, absoluteApprovalThreshold: 2, growthApprovalThreshold: 1 }),
	);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	// 部门留空 = 直属 boss：这条用例测的是人数硬上限，别让部门规则先把它挡住。
	const batch = (tag) => [
		{ name: `${tag}1`, codename: `${tag}一`, role: "worker", department: "" },
		{ name: `${tag}2`, codename: `${tag}二`, role: "worker", department: "" },
	];
	const [a, b] = await Promise.all([runtime.hire(batch("a")), runtime.hire(batch("b"))]);
	assert(Object.keys(loadTeam(paths).members).length === 0, "审批前不能入册");
	const pending = runtime.pendingApproval();
	assert(pending?.members.map((m) => m.name).join(",") === "a1,a2", "待批申请仍然是第一批");
	assert(!a.ok && /申请已提交/.test(a.message), "首批已提交并等待用户决定");
	assert(!b.ok && b.message.includes(pending.id), "第二批应指出已有申请");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("M1：申请期间队伍被改过，批准时按当时的花名册复核（额度/重名）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m1b-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, Array.from({ length: 9 }, (_, i) => ({ name: `x${i + 1}`, role: "worker", department: "" })));
	saveTeam(paths, team);
	writeFileSync(paths.config, JSON.stringify({ maxTeamSize: 10 }));
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const asked = await runtime.hire([{ name: "z1", codename: "阿贼", role: "worker", department: "" }]);
	assert(!asked.ok, "超出阈值，应当先立申请而不是直接入册");
	assert(runtime.pendingApproval(), "应当留下待处理的申请");

	// 等审批的这段时间里，另一边把额度用完了（模拟并发提交/人手改文件）。
	const now = loadTeam(paths);
	hireMembers(now, paths, [{ name: "y1", codename: "阿歪", role: "worker", department: "" }]);
	saveTeam(paths, now);

	const result = await runtime.approveHire();
	assert(result.ok === false, `超出复核后的容量，批准时应当拒绝，实际：${result.message}`);
	assert(/未通过/.test(result.message), `拒绝原因要写明复核没过：${result.message}`);
	assert(!loadTeam(paths).members["z1"], "被拒的人不该出现在花名册里");
	assert(runtime.pendingApproval() === undefined, "复核失败后申请要落地成终态，不能一直挂着");
	assert(runtime.lastRequest?.status === "rejected", "申请应记成 rejected");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });

	const again = freshProject("approval-codename-recheck");
	const approvalRuntime = new StewardRuntime({ cwd: again.dir, deliverToBoss: () => {} });
	await approvalRuntime.hire([{ name: "a", codename: "小满" }]);
	hireMembers(again.team, again.paths, [{ name: "b", codename: "小满", role: "worker", department: "" }]);
	saveTeam(again.paths, again.team);
	const clash = await approvalRuntime.approveHire();
	assert(!clash.ok && clash.message.includes("小满") && !loadTeam(again.paths).members.a, "代号被占用时整批不能入册");
	assert(approvalRuntime.lastRequest?.decidedBy === "recheck" && !approvalRuntime.pendingApproval(), "代号冲突也应记录复核终态");
	approvalRuntime.stop();
	rmSync(again.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- M6：用量写入不覆盖成员
await check("M6：旧花名册覆盖写入时，成员不会丢（合并 + revision）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m6-"));
	const paths = stewardPaths(dir);
	const mine = loadTeam(paths);
	hireMembers(mine, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, mine);
	// 另一侧（rack/另一个前台）此时也改了花名册：多了一个成员 + 写了用量。
	const other = loadTeam(paths);
	hireMembers(other, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "docs" }]);
	other.members["w1"].usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 };
	other.members["w1"].cost = 0.5;
	saveTeam(paths, other);
	const diskRevision = loadTeam(paths).revision;
	// 现在内存里那份（缺 w2 与用量）再写一次：不能把它们抹掉。
	// 注意：mem 里成员表是「我读到的旧快照」，所以这里用 other（同进程里的另一份）
	// 原样写出磁盘内容后再覆盖 —— 模拟「前台拿着旧队写盘」。
	const stale = JSON.parse(JSON.stringify(loadTeam(paths)));
	delete stale.members["w2"]; // 旧快照：还没有 w2
	stale.members["w1"].usage = undefined; // 旧快照：用量还是空的
	delete stale.members["w1"].usage;
	saveTeam(paths, stale);
	const merged = loadTeam(paths);
	assert(merged.members["w2"] !== undefined, "磁盘上刚招的人被旧花名册覆盖掉了（M6）");
	assert(merged.members["w1"].usage?.total === 120, `用量被覆盖：${JSON.stringify(merged.members["w1"].usage)}`);
	assert(merged.members["w1"] !== undefined, "w1 应当还在");
	assert((merged.revision ?? 0) > (diskRevision ?? 0), `revision 应当递增：${diskRevision} → ${merged.revision}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("花名册：用量事件更新实际落盘的同代成员", () => {
	const { dir, paths, team } = freshProject("roster-usage");
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	team.members.w1.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 };
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		runtime.start();
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "usage", generation: 1, usage: { input: 20, output: 40, total: 60 }, cost: 0.2 });
			handler("w1", { kind: "usage", generation: 1, usage: { input: 10, output: 20, total: 30 }, cost: 0.1 });
		}
		const member = loadTeam(paths).members.w1;
		assert(member.usage?.total === 60 && member.cost === 0.2, "用量与费用应按最新事件落盘");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
