import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	alignDepartments,
	assert,
	check,
	ensureDirs,
	fireMembers,
	hireMembers,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	stewardPaths,
	teamModule,
	upOfLike,
} from "./lib/context.mjs";

await check("暂离：解雇会停活、归档现场并给出归档路径与召回窗口", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborts = [];
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborts.push(name);
	};
	// 假装手上还有一条活（归档要把它写进去）。
	runtime.pool.runTask = async () => new Promise(() => {}); // 挂住：模拟运行中被停
	void runtime.talk("w1", "把 README 改完");
	await new Promise((r) => setTimeout(r, 20));
	const result = await runtime.fire(["w1"]);
	assert(result.ok, result.message);
	assert(aborts.includes("w1"), "解雇必须先 abort 在跑的活");
	assert(/已暂离/.test(result.message), result.message);
	const archivePath = /归档：(.+)/.exec(result.message)?.[1]?.split("、")[0];
	assert(archivePath && archivePath.length > 0, `消息里要有归档路径：${result.message}`);
	const text = readFileSync(archivePath, "utf8");
	assert(text.includes("阿一"), "归档要写明是谁");
	assert(text.includes("召回截止"), "归档要写召回截止时间");
	assert(text.includes("把 README 改完"), `归档要记下当时手上的活：${text.slice(0, 400)}`);
	assert(readFileSync(archivePath, "utf8").includes(paths.sessions.split("/").pop()), "归档要记会话文件");
	// 暂离记录留着，可以召回。
	assert(runtime.recalls().some((r) => r.name === "w1"), "暂离记录应可查");
	const recall = await runtime.recall("w1");
	assert(recall.ok, recall.message);
	assert(Object.keys(loadTeam(paths).members).includes("w1"), "召回后应回到花名册");
	assert(loadTeam(paths).members.w1.sessionFile === team.members.w1.sessionFile, "召回要恢复原会话文件");
	assert(loadTeam(paths).members.w1.codename === "阿一", "召回要恢复原代号");
	assert(!runtime.recalls().some((r) => r.name === "w1"), "召回后不再在暂离表里");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：30 分钟窗口按实际时间算，逾期自动离职且召回被拒", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-sus2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const member = team.members.w1;
	// 暂离记录是「人已经离开花名册」之后的事：先真解雇，再记窗口。
	fireMembers(team, paths, ["w1"]);
	saveTeam(paths, team);
	const entry = teamModule.addRecall(team, member, "fire", { now: 1_000_000, windowMs: 30 * 60 * 1000 });
	assert(entry.deadline === 1_000_000 + 30 * 60 * 1000, "截止点 = 暂离时刻 + 30 分钟");
	// 25 分钟时还能召回。
	assert(teamModule.recallsOf(team, 1_000_000 + 25 * 60 * 1000).length === 1, "窗口内应可召回");
	// 31 分钟时过期：自动离职。
	const expired = teamModule.expireRecalls(team, 1_000_000 + 31 * 60 * 1000);
	assert(expired.length === 1 && expired[0].name === "w1", "逾期应被清出暂离表");
	assert(teamModule.recallsOf(team, 1_000_000 + 31 * 60 * 1000).length === 0, "过期后不可召回");
	assert(!team.members.w1, "逾期的人不该回到花名册");
	// 落盘再读：窗口与截止点跨重启保留（换一个人来测，w1 已过期归档）。
	hireMembers(team, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const w2 = loadTeam(paths).members.w2;
	fireMembers(team, paths, ["w2"]);
	teamModule.addRecall(team, w2, "fire", { now: 2_000_000 });
	saveTeam(paths, team);
	const reloaded = loadTeam(paths);
	assert(reloaded.recalls?.length === 1, "暂离表要落盘");
	assert(reloaded.recalls[0].name === "w2", "盘上应是 w2");
	assert(reloaded.recalls[0].deadline === 2_000_000 + 30 * 60 * 1000, "截止点要原样保存");
	// 已过期的 w1 不该被合并写带回来。
	assert(!reloaded.recalls.some((r) => r.name === "w1"), "过期归档的人不该重新出现在暂离表");
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：在岗成员占用同代号时拒绝召回，盘面保持原样", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-dupcode-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	const snapshot = team.members.w1;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, snapshot, "fire");
	// 旧版本绕过新招校验留下的盘面：同代号的人已经在岗（新招一侧已拦，这里直接造盘面）。
	team.members.w2 = { ...snapshot, name: "w2", generation: 1, sessionFile: join(paths.sessions, "w2.jsonl") };
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const denied = await runtime.recall("w1");
	assert(!denied.ok, "同代号冲突必须拒绝召回");
	assert(/占用/.test(denied.message) && /w2/.test(denied.message), `回执要指名冲突者：${denied.message}`);
	assert(!loadTeam(paths).members.w1, "被拒时不得把 w1 写回盘面");
	assert(loadTeam(paths).members.w2?.codename === "阿一", "在岗成员不受影响");
	assert(runtime.recalls().some((r) => r.name === "w1"), "被拒后暂离记录保留");
	// 按代号召回命中同一条暂离记录，同样要拒。
	const deniedByCode = await runtime.recall("阿一");
	assert(!deniedByCode.ok, "按代号召回同样要拒绝");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：解散中文部门整批暂离并返回归档路径，整部门召回恢复部长", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus3-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "研发" },
			{ name: "w1", codename: "阿一", role: "worker", department: "研发" },
			{ name: "w9", codename: "阿九", role: "worker", department: "" },
		],
		hireMembers,
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const aborted = [];
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborted.push(name);
	};
	const result = await runtime.suspendDepartment("研发", "项目转向");
	assert(result.ok, result.message);
	assert(aborted.includes("m1") && aborted.includes("w1"), "整部门都要停活");
	assert(!aborted.includes("w9"), "直属 boss 的人不该被牵连");
	assert(result.archive && existsSync(result.archive), `要返回归档路径：${result.message}`);
	const archiveText = readFileSync(result.archive, "utf8");
	assert(archiveText.includes("阿管") && archiveText.includes("阿一"), "部门归档要列出成员");
	const after = loadTeam(paths);
	assert(!after.members.m1 && !after.members.w1, "整部门应离开花名册");
	assert(after.members.w9, "别的成员不受影响");
	assert(!after.departments.some((d) => d.name === "研发"), "部门本身也解散了");
	assert(runtime.recalls().filter((r) => r.department === "研发").length === 2, "两人都进暂离表");
	const { departmentArchiveFile } = await load("workflow/suspend.js");
	assert(departmentArchiveFile(paths, "研发", 0) !== departmentArchiveFile(paths, "测试", 0), "不同中文部门不能归档到同一文件");
	// 整部门召回：部门重建，部长补回。
	const recalled = await runtime.recall("研发", { department: true });
	assert(recalled.ok, recalled.message);
	const finalTeam = loadTeam(paths);
	assert(finalTeam.members.m1 && finalTeam.members.w1, "两人都回来");
	const restored = finalTeam.departments.find((d) => d.name === "研发");
	assert(restored, "部门要重建");
	assert(restored.manager === "m1", `原部长应补回，实际 ${restored.manager}`);
	assert(restored.members.sort().join(",") === "m1,w1", `成员索引要恢复：${restored.members}`);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：部门解散后单独召回普通成员，成员直属 boss，不重建空部门", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus3b-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		],
		hireMembers,
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const dissolved = await runtime.suspendDepartment("docs", "项目转向");
	assert(dissolved.ok, dissolved.message);
	assert(!loadTeam(paths).departments.some((d) => d.name === "docs"), "解散后部门不该还在");
	// 只召回工人：原部门已解散，他应回「直属 boss」，而不是挂进一个没有部长的空部门。
	const recalled = await runtime.recall("w1");
	assert(recalled.ok, recalled.message);
	assert(/直属 boss/.test(recalled.message), `要说明他失业归 boss 直属：${recalled.message}`);
	const after = loadTeam(paths);
	assert(after.members.w1, "人被召回");
	assert(after.members.w1.department === "", `原部门已解散时应直属 boss，实际「${after.members.w1.department}」`);
	assert(!after.departments.some((d) => d.name === "docs"), "不该为一个普通成员重建空部门");
	assert(upOfLike(after, after.members.w1) === "boss", "汇报对象应是 boss");
	// 结论要经得起重启：合并写不能把解散的部门或旧归属带回来。
	const again = loadTeam(paths);
	assert(again.members.w1.department === "" && !again.departments.some((d) => d.name === "docs"), "重启后仍是直属 boss");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：部长召回后自动收下空缺期间的交接，不用再点补任", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus3c-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		],
		hireMembers,
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const inserted = [];
	runtime.pool.insert = async (name, text) => {
		inserted.push({ name, text });
		return "";
	};
	// 部长离任 → 工人发出的回执落进交接本（以前掉了就永久丢了）。
	await runtime.fire(["m1"]);
	runtime.deliverReceipt("m1", "[reply from 阿一] 改完了");
	const handoverFile = join(paths.root, "handover.json");
	assert(readFileSync(handoverFile, "utf8").includes("改完了"), "暂离期间回执应进交接本");
	// 召回原部长：恢复岗位，同时把积压交给他 —— 不必再等 boss 补任一次。
	const recalled = await runtime.recall("m1");
	assert(recalled.ok, recalled.message);
	assert(recalled.message.includes("已交接 1 条"), `消息里要说已交接：${recalled.message}`);
	assert(inserted.some((m) => m.name === "m1" && /改完了/.test(m.text)), `交接要投给部长：${JSON.stringify(inserted)}`);
	assert(!readFileSync(handoverFile, "utf8").includes("改完了"), "交完即清，不能重复投递");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：召回只校验在岗硬上限（不重新走审批），超额直接拒", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus4-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "w1", codename: "阿一", role: "worker", department: "" },
			{ name: "w2", codename: "阿二", role: "worker", department: "" },
		],
		hireMembers,
	);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	await runtime.fire(["w2"]);
	// 硬上限压到 1：现在在岗 1 人，召回第 2 人必被拒。
	runtime.config.maxTeamSize = 1;
	const denied = await runtime.recall("w2");
	assert(!denied.ok && /硬上限/.test(denied.message), `应被硬上限挡住：${denied.message}`);
	assert(!loadTeam(paths).members.w2, "被拒时不该有人回到花名册");
	assert(runtime.recalls().some((r) => r.name === "w2"), "被拒后仍在暂离表里");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("暂离：重启后过期的暂离自动离职（start() 按实际时间清理）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus5-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	// 手工造一条「很久以前就过期」的暂离记录。
	const member = team.members.w1;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member, "fire", { now: Date.now() - 40 * 60 * 1000 });
	saveTeam(paths, team);
	assert(loadTeam(paths).recalls?.length === 1, "先确认记录在盘上");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	assert(!runtime.recalls().some((r) => r.name === "w1"), "过期记录应被清掉");
	assert(loadTeam(paths).recalls === undefined, "清理结果要落盘");
	const denied = await runtime.recall("w1");
	assert(!denied.ok, "过期后不能召回");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});
