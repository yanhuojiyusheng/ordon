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
	StewardRuntime,
	alignDepartments,
	applyHire,
	appointManager,
	assert,
	authorize,
	check,
	checkDepartments,
	createDepartment,
	departmentByLike,
	departmentLabel,
	departmentOf,
	ensureDirs,
	fireMembers,
	fixtureTeam,
	freshProject,
	hireApproved,
	hireMembers,
	load,
	loadTeam,
	membersOf,
	migrateDirect,
	moveInto,
	rolePrompt,
	runtimeModule,
	saveTeam,
	stewardPaths,
	upOfLike,
	vacancies,
} from "./lib/context.mjs";

// ---- 部门：谁在哪个口子上干活、归谁管 ----
await check("部门：只有 boss 能建部，且建部必须带在岗部长", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "阿管", role: "manager", department: "" }], hireMembers);
	// 部长必须在岗：先建一个指着陌生人的部门会被拒（否则部门是块没人认领的招牌）。
	let threw = "";
	try {
		createDepartment(team, paths, { name: "docs", manager: "ghost" });
	} catch (error) {
		threw = error.message;
	}
	assert(/没有成员/.test(threw), `点了不在岗的人当部长应被拒：${threw}`);
	const dept = createDepartment(team, paths, { name: "docs", manager: "m1" });
	assert(dept.name === "docs", "部门名不对");
	assert(dept.manager === "m1", "部长应是 m1");
	assert(team.members["m1"].role === "manager", "任命即升职，角色应是 manager");
	assert(dept.members.includes("m1"), "部长自己也是部门成员");
	assert(team.departments.filter((item) => item.name === "docs").length === 1, "建部只应写一条索引");
	// 重名建部要拒，不能悄悄覆盖。
	threw = "";
	try {
		createDepartment(team, paths, { name: "docs", manager: "m1" });
	} catch (error) {
		threw = error.message;
	}
	assert(/已存在/.test(threw), `重复建部应被拒：${threw}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("部门：建部/补任经 runtime 落盘后角色不丢，身份也重绑到会话", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-deptrt-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	// w1 先以 worker 身份入册：实测这一步是「旧 role 把新 role 覆盖回去」的触发条件。
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "" },
		{ name: "w2", codename: "阿副", role: "worker", department: "" },
	], hireMembers);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const rebound = [];
	runtime.pool.rebindRole = async (name) => {
		rebound.push(name);
	};
	const created = await runtime.createDepartment("docs", "w1");
	assert(created.ok, created.message);
	// 合并写会把磁盘上的旧 role 叠回来 —— 建完部必须真的是部长。
	const afterCreate = loadTeam(paths);
	assert(afterCreate.members.w1.role === "manager", `建部后角色应是 manager，实际 ${afterCreate.members.w1.role}`);
	assert(afterCreate.members.w1.department === "docs", `建部后应进 docs，实际 ${afterCreate.members.w1.department}`);
	assert(afterCreate.departments.find((d) => d.name === "docs").manager === "w1", "部门部长应是 w1");
	assert(rebound.includes("w1"), `建部要重绑会话身份（否则部长没有派活工具）：${rebound}`);
	// 上级要指向部长本人派出去的人，而不是「部长的上级是自己」。
	assert(upOfLike(afterCreate, afterCreate.members.w1) === "boss", "部长自己是直属 boss");
	// 补任换人：旧部长必须降回 worker 并同样重绑，否则它还抬着 manager 的工具集。
	rebound.length = 0;
	const swapped = await runtime.appointManager("docs", "w2");
	assert(swapped.ok, swapped.message);
	const afterSwap = loadTeam(paths);
	assert(afterSwap.departments.find((d) => d.name === "docs").manager === "w2", "新部长应是 w2");
	assert(afterSwap.members.w1.role === "worker", `旧部长应降回 worker，实际 ${afterSwap.members.w1.role}`);
	assert(afterSwap.members.w2.role === "manager", `新部长应是 manager，实际 ${afterSwap.members.w2.role}`);
	assert(rebound.includes("w1") && rebound.includes("w2"), `新旧部长都要重绑：${rebound}`);
	assert((await runtime.createDepartment("core", "w2")).ok, "部长可由 boss 跨部门调任");
	const oldDept = loadTeam(paths).departments.find((d) => d.name === "docs");
	assert(!oldDept.manager && oldDept.members.join() === "w1", "旧部门不能继续索引已调走的部长");
	assert((await runtime.suspendDepartment("docs")).ok, "旧部门可解散");
	assert(loadTeam(paths).members.w2?.department === "core", "不能停掉已调到另一部门的成员");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("部门：部长索引从成员表推回来（同批带 manager 进门也不会漏）", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-deptalign-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	// 走纯 `hireMembers()`（不经过 applyHire）：以前只有调用方记得写 dept.manager，
	// 这条路会留下「部门里有 manager、索引却空」的部门 → 回执被弹给 boss。
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
	], hireMembers);
	alignDepartments(team);
	saveTeam(paths, team);
	const saved = loadTeam(paths);
	assert(departmentByLike(saved, "docs")?.manager === "m1", `部长索引应补上，实际「${departmentByLike(saved, "docs")?.manager}」`);
	assert(upOfLike(saved, saved.members.w1) === "m1", "工人的上报对象应是部长");
	rmSync(dir, { recursive: true, force: true });
});

await check("部门：多人进新部门必须带部长，单人可以先落位等补任", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const many = checkDepartments(team, [
		{ name: "w1", role: "worker", department: "ops" },
		{ name: "w2", role: "worker", department: "ops" },
	]);
	assert(!many.ok, "多人进新部门却没带部长应被拒");
	assert(/部长/.test(many.reason), `拒绝理由要说清缺部长：${many.reason}`);
	assert(checkDepartments(team, [{ name: "w1", role: "worker", department: "ops" }]).ok, "单人进新部门应放行");
	assert(checkDepartments(team, [{ name: "boss-up", role: "worker", department: "" }]).ok, "直属 boss 不受部门规则限制");
	assert(!checkDepartments(team, [{ name: "w9", role: "worker", department: "general" }]).ok, "general 不再是合法部门名");
	// 入册（runtime-roster / authz）只经过 checkDepartments，必须与建部共用同一套名字校验：
	// 原型键会被当字典键破坏 handover 数据，换行会截断 rolePrompt 身份行并撑坏面板。
	for (const bad of ["__proto__", "constructor", "toString", "a\nb", "a\tb", "x".repeat(25)]) {
		const guard = checkDepartments(team, [{ name: "w1", role: "worker", department: bad }]);
		assert(!guard.ok, `非法部门名 ${JSON.stringify(bad)} 应在入册前被拒`);
		assert(guard.reason.length > 0, "拒绝理由不能为空");
	}
	assert(checkDepartments(team, [{ name: "w1", role: "worker", department: " 产品 体验 " }]).ok, "合法部门名（含空格）trim 后应放行");
	assert(checkDepartments(team, [{ name: "w1", role: "worker", department: "部".repeat(24) }]).ok, "24 字是合法上限");
	rmSync(dir, { recursive: true, force: true });
});

await check("部门：跨任务保存，老数据里的 general 迁成「直属 boss」", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	// 铺一份老花名册：人人挂在 general 上，部门表里也有个 general。
	const legacy = {
		version: 1,
		createdAt: new Date().toISOString(),
		root: dir,
		departments: [{ name: "general", manager: "g1", members: ["g1", "g2"] }],
		members: {
			g1: { name: "g1", codename: "老一", role: "manager", department: "general", hiredAt: "", sessionFile: "" },
			g2: { name: "g2", codename: "老二", role: "worker", department: "general", hiredAt: "", sessionFile: "" },
		},
	};
	writeFileSync(paths.team, JSON.stringify(legacy));
	const team = loadTeam(paths);
	assert(migrateDirect(team), "老数据应被迁移");
	assert(team.departments.length === 0, "general 这个假部门应被删掉");
	assert(departmentOf(team.members["g2"]) === "", "老成员应变成直属 boss");
	assert(departmentLabel(team.members["g2"]) === "boss 直属", "标签要写 boss 直属");
	assert(upOfLike(team, team.members["g2"]) === "boss", "直属成员直报 boss");
	// 部门与归属要能存回来（跨任务复用靠它）。
	const dept = { name: "docs", manager: "g1", members: ["g1"] };
	team.departments.push(dept);
	moveInto(team, dept, team.members["g1"], "manager");
	saveTeam(paths, team);
	const again = loadTeam(paths);
	assert(again.departments.some((d) => d.name === "docs" && d.manager === "g1"), "部门没存下来");
	assert(again.members["g1"].department === "docs", "归属没存下来");
	rmSync(dir, { recursive: true, force: true });
});

await check("部门：部长管本部门，兜底部门 general 已经不存在", () => {
	const team = fixtureTeam();
	// 本部门：放行；跨部门：拒。
	assert(authorize(team, { from: "dm", action: "talk", target: "dw" }).ok, "部长该能给自己人派活");
	assert(!authorize(team, { from: "dm", action: "talk", target: "cw" }).ok, "部长不能给外部门普通成员派活");
	for (const action of ["talk", "note"]) {
		assert(authorize(team, { from: "dm", action, target: "cm" }).ok, `部长可用 ${action} 联系同级`);
		assert(!authorize(team, { from: "dm", action, target: "cw" }).ok, `${action} 仍限本部门普通员工`);
	}
	assert(!authorize(team, { from: "dm", action: "fire", target: "cm" }).ok, "部长任免仍由 boss 负责");
	// 一级部长与 Boss 直属成员同处顶层（互为分形同级）：可对称 talk、部长可 create_task/note，但无权开除（fire）。
	const free = { name: "free", codename: "自由人", role: "worker", department: "", hiredAt: "", sessionFile: "" };
	team.members.free = free;
	assert(authorize(team, { from: "dm", action: "talk", target: "free" }).ok, "一级部长应可 talk 同级 Boss 直属成员");
	assert(authorize(team, { from: "dm", action: "create_task", target: "free" }).ok, "一级部长应可向同级 Boss 直属成员派单（2A）");
	assert(authorize(team, { from: "dm", action: "note", target: "free" }).ok, "一级部长应可向同级 Boss 直属成员留笔记");
	assert(!authorize(team, { from: "dm", action: "fire", target: "free" }).ok, "一级部长无权开除 Boss 直属成员");
	assert(!authorize(team, { from: "free", action: "create_task", target: "dm" }).ok, "Boss 直属非部长成员无 create_task 权（2A）");
	assert(!authorize(team, { from: "free", action: "talk", target: "dw" }).ok, "直属成员禁止直接联系部门普通成员");
	// 部门列表与「直属」名单要能分开列。
	assert(membersOf(team, "core").length === 3, "core 应有 3 人");
	assert(membersOf(team, "").length === 1, "直属 boss 应只有 free");
	assert(vacancies(team).length === 0, "两个部门都有部长");
	team.departments[0].manager = "";
	assert(vacancies(team).join(",") === "docs", `docs 应被列为部长空缺：${vacancies(team)}`);
});

await check("部门：部长不能靠「往新部门招人」凭空造部门（越权扩权）", () => {
	const team = fixtureTeam();
	// 往一个不存在的部门招人：等于自己建部 + 自己扩权，必须拒。
	const denied = authorize(team, { from: "dm", action: "hire", department: "fresh" });
	assert(!denied.ok, "部长往新部门招人应被拒");
	assert(/fresh/.test(denied.reason), `理由要指出越权部门：${denied.reason}`);
	// boss 可以往新部门招人（建部是 boss 的决定）。
	assert(authorize(team, { from: "boss", action: "hire", department: "fresh" }).ok, "boss 建新部门应放行");
	// 直属 boss 的成员既没有部门可给，也没有管理权。
	team.members.free = { name: "free", codename: "自由人", role: "worker", department: "", hiredAt: "", sessionFile: "" };
	const freeHire = authorize(team, { from: "free", action: "hire", department: "" });
	assert(!freeHire.ok, "直属成员不能给部门招人");
});

await check("部门：部长离任后部门留着空缺，补任时旧部长降回工人", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "docs" },
			{ name: "m2", codename: "阿贰", role: "manager", department: "" },
		],
		hireMembers,
	);
	alignDepartments(team);
	fireMembers(team, paths, ["m1"]);
	assert(team.departments.some((d) => d.name === "docs"), "部长离任后部门要留着（等补任或解散）");
	assert(vacancies(team).join(",") === "docs", "docs 应被列为部长空缺");
	// 空缺期间成员的上报仍指向 boss（不会投给空气），交接由 handover 负责。
	assert(upOfLike(team, team.members["w1"]) === "boss", "部长空缺时上报应回落到 boss");
	appointManager(team, paths, "docs", "m2");
	assert(team.departments.find((d) => d.name === "docs").manager === "m2", "补任应生效");
	assert(team.members["m2"].role === "manager", "补任即任命");
	rmSync(dir, { recursive: true, force: true });
});

await check("部门：成员提示词首行写清部门归属或 boss 直属身份", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "w1", codename: "阿岩", role: "worker", department: "docs", manager: "m1" },
			{ name: "f1", codename: "自由人", role: "worker", department: "" },
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
		],
		hireMembers,
	);
	alignDepartments(team);
	const inDept = rolePrompt(team, team.members["w1"], paths);
	assert(inDept.startsWith("你是「docs」部门的成员。"), `首行应写部门：${inDept.slice(0, 40)}`);
	const direct = rolePrompt(team, team.members["f1"], paths);
	assert(direct.startsWith("你是 boss 直属的成员。"), `首行应写直属：${direct.slice(0, 40)}`);
	assert(!/general/.test(direct), "提示词里不该再出现 general");
	assert(/直属上级 boss/.test(direct), "直属成员的上级应是 boss");
	rmSync(dir, { recursive: true, force: true });
});

await check("H3：解雇后同名重招是新人——代次+1、换新建 session 文件", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-gen-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const first = hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }])[0];
	assert(first.generation === 1, `首招代次应为 1，实际 ${first.generation}`);
	const firstSession = first.sessionFile;
	fireMembers(team, paths, ["lin"]);
	const second = hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }])[0];
	assert(second.generation === 2, `重招代次应为 2，实际 ${second.generation}`);
	assert(second.sessionFile !== firstSession, "重招不能复用旧 session 文件（否则新人继承旧上下文）");
	assert(second.sessionFile.endsWith("lin.2.jsonl"), `第 2 代 session 应为 lin.2.jsonl，实际 ${second.sessionFile}`);
});

await check("花名册：同名重聘与重复暂离保存后只有一个有效身份", async () => {
	const { dir, paths, team } = freshProject("roster-transitions");
	hireMembers(team, paths, [{ name: "lin", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		assert((await runtime.fire(["lin"])).ok, "先暂离原成员");
		const rehire = await hireApproved(runtime, [{ name: "lin" }]);
		let disk = loadTeam(paths);
		assert(rehire.ok && disk.members.lin?.generation === 2, "重聘的第二代必须实际入册");
		assert(!disk.recalls?.some((entry) => entry.name === "lin"), "重聘终止旧身份的召回记录");
		const session = disk.members.lin.sessionFile;
		assert((await runtime.fire(["lin"])).ok && (await runtime.recall("lin")).ok, "新人可暂离并召回");
		const stale = loadTeam(paths);
		assert(stale.members.lin?.sessionFile === session, "召回应保留第二代会话");
		assert((await runtime.fire(["lin"])).ok, "同一个人可以再次暂离");
		saveTeam(paths, stale);
		disk = loadTeam(paths);
		assert(!disk.members.lin && disk.recalls?.length === 1, "旧快照写入不能复活再次暂离的人");
		assert(disk.recalls[0].member.generation === 2 && disk.retired.lin >= 2, "保持召回代次与单调的重聘计数");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("H3：旧代次的事件不会进入新成员的面板状态（走真 runtime 的 onMemberEvent）", async () => {
	// 这条必须把事件喂给 runtime.start() 注册的那个 handler 才叫测了过滤；
	// 以前在测试里自己写一遍判据（accept = generation === member.generation），
	// 把生产代码删掉也不会红 —— 同义反复，审计驳回过一次。
	const dir = mkdtempSync(join(tmpdir(), "steward-gen2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }]);
	fireMembers(team, paths, ["lin"]);
	const second = hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "docs" }])[0];
	saveTeam(paths, team);
	assert(second.generation === 2, `前置：重招应是第 2 代，实际 ${second.generation}`);

	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	// 生产里的事件都从 RackPool.onMemberEvent 的注册表进来；这里直接投给同一批 handler，
	// 走的是 src/workflow/runtime.ts 里那段代次过滤（不是测试里重写的判据）。
	const deliver = (member, event) => {
		for (const handler of runtime.pool.eventHandlers) handler(member, event);
	};
	deliver("lin", { kind: "text_delta", text: "旧人的话", generation: 1 });
	const afterStale = runtime.tracker.get("lin");
	assert(
		!(afterStale?.lastText ?? "").includes("旧人的话"),
		`第 1 代的事件串到了第 2 代面板上：${afterStale?.lastText ?? "(空)"}`,
	);
	deliver("lin", { kind: "text_delta", text: "新人的话", generation: 2 });
	const afterFresh = runtime.tracker.get("lin");
	assert((afterFresh?.lastText ?? "").includes("新人的话"), `同代次的事件被误丢了：${afterFresh?.lastText ?? "(空)"}`);
	// 不带代次的旧协议帧仍然放行（兼容），不能被新判据顺手拦掉。
	deliver("lin", { kind: "text_delta", text: "无代次的帧" });
	assert((runtime.tracker.get("lin")?.lastText ?? "").includes("无代次的帧"), "没有 generation 字段的事件应当照收（协议兼容）");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("M8：新建部门的工人不会自己当主管，部长到岗后上报才指过去", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-mgr-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	// 只招工人进一个还不存在的部门：部门建成「部长空缺」，工人不当代理主管
	// （旧实现抓第一个进门的人当主管，于是它的上报投给自己）。
	// 单人一批可以进一个还不存在的部门（先招干活的，boss 再补任部长）。
	assert(checkDepartments(team, [{ name: "w1", role: "worker", department: "docs" }]).ok, "单人进新部门应放行");
	// 多人一批要有部长。
	const noManager = checkDepartments(team, [
		{ name: "w1", role: "worker", department: "ops" },
		{ name: "w2", role: "worker", department: "ops" },
	]);
	assert(!noManager.ok, "多人进新部门却没带部长应被拒");
	// 绕过 pose 直接落人（模拟历史数据），再补部长：部长必须由 boss 指定。
	applyHire(team, paths, [{ name: "w1", codename: "小一", role: "worker", department: "" }], hireMembers);
	assert(upOfLike(team, team.members["w1"]) === "boss", "直属 boss 的成员应直报 boss");
	const withManager = checkDepartments(team, [
		{ name: "w2", role: "worker", department: "docs" },
		{ name: "m1", role: "manager", department: "docs" },
	]);
	assert(withManager.ok, `同批带部长应放行：${withManager.reason ?? ""}`);
	applyHire(
		team,
		paths,
		[
			{ name: "w2", codename: "小二", role: "worker", department: "docs" },
			{ name: "m1", codename: "主管乙", role: "manager", department: "docs" },
		],
		hireMembers,
	);
	const dept = team.departments.find((d) => d.name === "docs");
	assert(dept.manager === "m1", `部长应是 m1，实际 ${dept.manager}`);
	assert(dept.members.includes("w2"), "w2 应进索引");
	assert(upOfLike(team, team.members["w2"]) === "m1", "w2 的上报目标应指向 m1");
});

await check("多级部门树：parent 持久化、maxDepartmentDepth 校验、直属/祖先链/兄弟部长与 upOf 汇报链", async () => {
	const deptMod = await load("team/department.js");
	const { dissolveDepartment } = await load("team/team.js");
	const { pickConfig } = await load("project/config.js");
	const { upOf } = await load("prompts/roles.js");
	const { DEFAULT_CONFIG } = await load("team/types.js");

	assert(DEFAULT_CONFIG.maxDepartmentDepth === 2, `默认最大部门深度应为 2（含 boss 共 3 级管理层），实际 ${DEFAULT_CONFIG.maxDepartmentDepth}`);
	assert(pickConfig({ maxDepartmentDepth: 3 }, "cfg.json").maxDepartmentDepth === 3, "配置应支持覆盖 maxDepartmentDepth");
	assert(pickConfig({ maxDepartmentDepth: 0 }, "cfg.json").maxDepartmentDepth === 2, "非法 maxDepartmentDepth 应回退默认值");

	const dir = mkdtempSync(join(tmpdir(), "steward-dept-tree-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "小直", role: "worker", department: "" },
			{ name: "l1a", codename: "林舟", role: "worker", department: "" },
			{ name: "l1b", codename: "周宁", role: "worker", department: "" },
			{ name: "l2a1", codename: "陈屿", role: "worker", department: "" },
			{ name: "l2a2", codename: "唐溪", role: "worker", department: "" },
			{ name: "l2b1", codename: "顾青", role: "worker", department: "" },
			{ name: "w_leaf", codename: "阿岩", role: "worker", department: "" },
			{ name: "w_l1", codename: "小陆", role: "worker", department: "" },
		]);

		// 一级部门：eng（林舟）、qa（周宁）
		const eng = deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		deptMod.moveInto(team, eng, team.members.w_l1);
		// 二级子部门：cache（陈屿，隶属 eng）、runtime（唐溪，隶属 eng）、e2e（顾青，隶属 qa）
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, team.members.w_leaf);

		// 默认深度上限 2：在二级部门下再建三级子部门必须报错，调高 maxDepth=3 则允许。
		let depthErr = "";
		try {
			deptMod.createDepartment(team, paths, { name: "leaf-sub", manager: "w_leaf", parent: "cache" });
		} catch (error) {
			depthErr = error.message;
		}
		assert(depthErr.includes("部门层级超出上限"), `超出默认 2 级必须拦截：${depthErr}`);

		saveTeam(paths, team);
		const reloaded = loadTeam(paths);
		assert(deptMod.parentOf(reloaded, "cache") === "eng", "持久化后二级部门 parent 应保留");
		assert(deptMod.departmentDepth(reloaded, "eng") === 1 && deptMod.departmentDepth(reloaded, "cache") === 2, "深度应分别为 1 与 2");

		// 1) 直属关系
		const bossDirect = deptMod.directReportsOf(reloaded, "boss").map((m) => m.name);
		assert(bossDirect.join(",") === "l1a,l1b,direct1", `boss 直属应为一级部长 + 直属员工：${bossDirect.join(",")}`);
		const engDirect = deptMod.directReportsOf(reloaded, "l1a").map((m) => m.name);
		assert(engDirect.join(",") === "l2a1,l2a2,w_l1", `一级部长直属应为直属二级部长 + 本部直属员工：${engDirect.join(",")}`);
		const cacheDirect = deptMod.directReportsOf(reloaded, "l2a1").map((m) => m.name);
		assert(cacheDirect.join(",") === "w_leaf", `二级部长直属应为本子部门员工：${cacheDirect.join(",")}`);

		// 2) 祖先汇报链与 upOf
		assert(upOf(reloaded, reloaded.members.w_leaf) === "l2a1", "底层员工 upOf 应指向二级部长");
		assert(upOf(reloaded, reloaded.members.l2a1) === "l1a", "二级部长 upOf 应指向一级部长，不能直跳 boss");
		assert(upOf(reloaded, reloaded.members.l1a) === "boss", "一级部长 upOf 应指向 boss");
		const leafChain = deptMod.ancestorManagersOf(reloaded, reloaded.members.w_leaf).map((x) => `${x.department}:${x.manager?.name}`);
		assert(leafChain.join("->") === "cache:l2a1->eng:l1a", `底层员工直线上级链应为 cache:l2a1->eng:l1a：${leafChain.join("->")}`);

		// 3) 同父部门兄弟部长隔离
		assert(deptMod.siblingManagersOf(reloaded, reloaded.members.l1a).map((m) => m.name).join(",") === "l1b", "一级部长兄弟为其他一级部长");
		assert(
			deptMod.siblingManagersOf(reloaded, reloaded.members.l2a1).map((m) => m.name).join(",") === "l2a2",
			"二级部长兄弟仅限同父部门下的二级部长（不得看到 qa 下的 l2b1）",
		);
		assert(deptMod.siblingManagersOf(reloaded, reloaded.members.l2b1).length === 0, "qa 下唯一二级部长无兄弟部长");

		// 4) 前序树遍历 + 解散父部门自动上挂子部门 + 环检测清理
		const order = deptMod.departmentTreeOrder(reloaded).map((item) => `${item.depth}:${item.dept.name}`);
		assert(order.join(",") === "1:eng,2:cache,2:runtime,1:qa,2:e2e", `树形前序顺序应稳定：${order.join(",")}`);
		dissolveDepartment(reloaded, "eng");
		assert(deptMod.parentOf(reloaded, "cache") === undefined, "父部门解散后子部门应自动上挂避免悬空 parent");

		// 5) 环检测容错
		reloaded.departments.find((d) => d.name === "cache").parent = "runtime";
		reloaded.departments.find((d) => d.name === "runtime").parent = "cache";
		alignDepartments(reloaded);
		assert(deptMod.departmentDepth(reloaded, "cache") === 1, "成环 parent 必须在 alignDepartments 中解环");

		// 6) 调回直属 boss
		deptMod.moveMemberToDirect(reloaded, reloaded.members.l2b1);
		assert(reloaded.members.l2b1.department === "" && reloaded.members.l2b1.role === "worker", "调回直属应清空部门并将原部长降为 worker");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("多级权限与汇报路由：部长硬拦跨级与跨分支、二级部长上报归一级部长（空缺进父部交接簿）、worktree 限两级", async () => {
	const deptMod = await load("team/department.js");
	const { isSuperiorOf } = await load("team/authz.js");
	const { readHandover } = await load("workflow/handover.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-dept-authz-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1a", codename: "林舟", role: "worker", department: "" },
			{ name: "l1b", codename: "周宁", role: "worker", department: "" },
			{ name: "l2a1", codename: "陈屿", role: "worker", department: "" },
			{ name: "l2a2", codename: "唐溪", role: "worker", department: "" },
			{ name: "l2b1", codename: "顾青", role: "worker", department: "" },
			{ name: "w_leaf", codename: "阿岩", role: "worker", department: "" },
		]);
		deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, team.members.w_leaf);
		saveTeam(paths, team);

		// 1) 上级判定沿祖先链
		assert(isSuperiorOf(team, "l1a", team.members.l2a1), "一级部长应是二级部长的上级");
		assert(isSuperiorOf(team, "l1a", team.members.w_leaf), "一级部长应是孙部门员工的上级");
		assert(!isSuperiorOf(team, "l1b", team.members.w_leaf), "外部门一级部长不是本部门上级");

		// 2) 一级部长权限：可派直属二级部长和兄弟一级部长；硬拦跨级派孙部门员工与跨分支找他部二级部长
		assert(authorize(team, { from: "l1a", action: "create_task", target: "l2a1" }).ok, "一级部长可派直属二级部长");
		assert(authorize(team, { from: "l1a", action: "create_task", target: "l1b" }).ok, "一级部长可派兄弟一级部长");
		assert(!authorize(team, { from: "l1a", action: "create_task", target: "w_leaf" }).ok, "一级部长不得跨级派孙部门底层员工");
		assert(!authorize(team, { from: "l1a", action: "talk", target: "w_leaf" }).ok, "一级部长不得跨级直接 talk 孙部门底层员工");
		assert(!authorize(team, { from: "l1a", action: "create_task", target: "l2b1" }).ok, "一级部长不得跨分支派他部二级部长");

		// 3) 二级部长权限：可 talk 一级部长、本子部员工、同父兄弟二级部长；硬拦直接 talk boss 与他部二级部长
		assert(authorize(team, { from: "l2a1", action: "talk", target: "l1a" }).ok, "二级部长可 talk 直属一级部长");
		assert(authorize(team, { from: "l2a1", action: "create_task", target: "w_leaf" }).ok, "二级部长可派本子部员工");
		assert(authorize(team, { from: "l2a1", action: "create_task", target: "l2a2" }).ok, "二级部长可与同父兄弟二级部长协作");
		assert(!authorize(team, { from: "l2a1", action: "talk", target: "boss" }).ok, "二级部长不得越级直接 talk boss");
		assert(!authorize(team, { from: "l2a1", action: "talk", target: "l2b1" }).ok, "不同大部门的二级部长彼此隔离不可 talk");
		assert(!authorize(team, { from: "l2a1", action: "create_task", target: "l1a" }).ok, "二级部长不得反向给一级部长派活");

		// 4) worktree 权限覆盖本部门 + 直属子部门（两级），跨分支拒绝
		assert(authorize(team, { from: "l1a", action: "worktree", department: "eng" }).ok, "一级部长可操作本部门 worktree");
		assert(authorize(team, { from: "l1a", action: "worktree", department: "cache" }).ok, "一级部长可操作直属二级子部门 worktree");
		assert(!authorize(team, { from: "l1a", action: "worktree", department: "e2e" }).ok, "一级部长不得操作他部子部门 worktree");
		assert(!authorize(team, { from: "l2a1", action: "worktree", department: "eng" }).ok, "二级部长不得操作父部门 worktree");

		// 5) 二级部长向上汇报路由：投给一级部长（不直跳 boss）；若一级部长空缺则落父部门交接簿
		const bossMsgs = [];
		const inserts = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => bossMsgs.push(text) });
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		runtime.pool.say = async () => {};
		runtime.pool.abort = async () => {};
		runtime.start();
		try {
			for (const handler of runtime.pool.eventHandlers) {
				handler("l2a1", { kind: "report", generation: 1, text: "缓存组完成压测" });
			}
			await new Promise((r) => setTimeout(r, 20));
			assert(bossMsgs.length === 0, `二级部长常规汇报不应直跳 boss：${JSON.stringify(bossMsgs)}`);
			assert(
				inserts.some((item) => item.name === "l1a" && item.text.includes("缓存组完成压测")),
				`二级部长汇报应投给一级部长 l1a：${JSON.stringify(inserts)}`,
			);

			// 一级部长暂离导致 eng 空缺：二级部长再汇报应进 eng 交接簿
			await runtime.fire(["l1a"]);
			inserts.length = 0;
			bossMsgs.length = 0;
			for (const handler of runtime.pool.eventHandlers) {
				handler("l2a1", { kind: "report", generation: 1, text: "空缺期汇总" });
			}
			await new Promise((r) => setTimeout(r, 20));
			assert(
				bossMsgs.some((t) => t.includes("已保存到「eng」")),
				`父部空缺时应落入 eng 交接簿并通知 boss 补任：${JSON.stringify(bossMsgs)}`,
			);
			const handoverItems = readHandover(paths, "eng");
			assert(
				handoverItems.some((item) => item.text.includes("空缺期汇总")),
				`父部空缺时应落入父部 eng 交接簿：${JSON.stringify(handoverItems)}`,
			);
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("两级可见与汇报链：boss 与各级部长向下只看两级、底层员工看完整直线上级链且外部门不可见、get_task 同步裁剪", async () => {
	const deptMod = await load("team/department.js");
	const { bossVisibleMembers, buildMemberState, buildStewardState } = await load("workflow/inject.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-dept-vis-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "小直", role: "worker", department: "" },
			{ name: "l1a", codename: "林舟", role: "worker", department: "" },
			{ name: "l1b", codename: "周宁", role: "worker", department: "" },
			{ name: "l2a1", codename: "陈屿", role: "worker", department: "" },
			{ name: "l2a2", codename: "唐溪", role: "worker", department: "" },
			{ name: "l2b1", codename: "顾青", role: "worker", department: "" },
			{ name: "w_l1", codename: "小陆", role: "worker", department: "" },
			{ name: "w_leaf1", codename: "阿岩", role: "worker", department: "" },
			{ name: "w_leaf2", codename: "何明", role: "worker", department: "" },
			{ name: "w_qa_leaf", codename: "沈砚", role: "worker", department: "" },
		]);
		const eng = deptMod.createDepartment(team, paths, { name: "eng", manager: "l1a" });
		deptMod.createDepartment(team, paths, { name: "qa", manager: "l1b" });
		deptMod.moveInto(team, eng, team.members.w_l1);
		const cache = deptMod.createDepartment(team, paths, { name: "cache", manager: "l2a1", parent: "eng" });
		deptMod.createDepartment(team, paths, { name: "runtime", manager: "l2a2", parent: "eng" });
		const e2e = deptMod.createDepartment(team, paths, { name: "e2e", manager: "l2b1", parent: "qa" });
		deptMod.moveInto(team, cache, team.members.w_leaf1);
		deptMod.moveInto(team, cache, team.members.w_leaf2);
		deptMod.moveInto(team, e2e, team.members.w_qa_leaf);
		saveTeam(paths, team);

		// 1) Boss 视角：看到直属（小直 + 林舟/eng + 周宁/qa）与第二级（小陆 + 陈屿/cache + 唐溪/runtime + 顾青/e2e），
		//    看不到第三级底层员工（阿岩、何明、沈砚）！
		const bossVis = bossVisibleMembers(team).allVisible.map((m) => m.name).sort();
		assert(
			bossVis.join(",") === "direct1,l1a,l1b,l2a1,l2a2,l2b1,w_l1",
			`boss 可见名单应仅含两级（不含三级底层员工）：${bossVis.join(",")}`,
		);
		const bossState = buildStewardState({ team, statuses: [], task: "多级部门验收" });
		assert(
			bossState.state.includes("Boss直属（优先派活）: 小直(worker)") &&
				bossState.state.includes("一级部门（优先派活）: 林舟(manager)/eng · 周宁(manager)/qa"),
			`boss [TEAM] 应按分形拆清 Boss直属 与 一级部门：\n${bossState.state}`,
		);
		assert(
			bossState.state.includes("eng下级（由林舟统筹）: worker×1 · 子部门: cache、runtime") &&
				!bossState.state.includes("小陆") &&
				!bossState.state.includes("陈屿"),
			`boss [TEAM] 在部长在任时应将二级折叠为角色编制与子部门概览，不暴露二级成员代号：\n${bossState.state}`,
		);
		assert(!bossState.state.includes("阿岩") && !bossState.state.includes("何明") && !bossState.state.includes("沈砚"), `boss [TEAM] 不得暴露第三级底层员工：\n${bossState.state}`);

		// 1b) Boss 直属成员（小直）：上级 boss + 同级 Boss直属 + 同级 一级部门；看不到任何部门内部员工
		const directState = buildMemberState({ member: team.members.direct1, team, statuses: [], tasks: [], bossState: "idle" }).state;
		assert(
			directState.includes("上级: boss") &&
				directState.includes("同级 · Boss直属: 小直(worker,你)") &&
				directState.includes("同级 · 一级部门: 林舟(manager)/eng · 周宁(manager)/qa"),
			`Boss 直属成员应见 boss、同级直属与一级部门部长：\n${directState}`,
		);
		assert(!directState.includes("小陆") && !directState.includes("陈屿") && !directState.includes("阿岩"), `Boss 直属成员不得见各部门下属：\n${directState}`);

		// 2) 一级部长（林舟/eng）：上级 boss + 同级 Boss直属（小直）+ 同级 一级部门（周宁/qa）+ 下级 eng直属（小陆）+ 下级 eng子部门（陈屿/cache、唐溪/runtime）+ 子部折叠编制；看不到 qa 下级（顾青、沈砚）
		const l1State = buildMemberState({ member: team.members.l1a, team, statuses: [], tasks: [], bossState: "idle" }).state;
		assert(
			l1State.includes("上级: boss") &&
				l1State.includes("同级 · Boss直属: 小直(worker)") &&
				l1State.includes("同级 · 一级部门: 周宁(manager)/qa") &&
				l1State.includes("下级 · eng直属（优先派活）: 小陆(worker)") &&
				l1State.includes("下级 · eng子部门（优先派活）: 陈屿(manager)/cache · 唐溪(manager)/runtime"),
			`一级部长应按分形三层坐标展示上级/同级/下级：\n${l1State}`,
		);
		assert(
			l1State.includes("cache下级（由陈屿统筹）: worker×2") && !l1State.includes("阿岩") && !l1State.includes("何明"),
			`一级部长在子部长在任时应见二级子部角色编制统计而不暴露个体代号：\n${l1State}`,
		);
		assert(!l1State.includes("顾青") && !l1State.includes("沈砚"), `一级部长不得见外部门子部与下属：\n${l1State}`);

		// 2b) 一级部门直属员工（小陆/eng）：上级 林舟/eng → boss + 同级 eng直属（自己）+ 同级 eng子部门（陈屿/cache、唐溪/runtime）；看不到小直/周宁/顾青/阿岩
		const l1StaffState = buildMemberState({ member: team.members.w_l1, team, statuses: [], tasks: [], bossState: "idle" }).state;
		assert(
			l1StaffState.includes("上级: 林舟(manager)/eng → boss") &&
				l1StaffState.includes("同级 · eng直属: 小陆(worker,你)") &&
				l1StaffState.includes("同级 · eng子部门: 陈屿(manager)/cache · 唐溪(manager)/runtime"),
			`一级部门直属员工应见上级部长、同部直属同事与同部二级部长：\n${l1StaffState}`,
		);
		assert(
			!l1StaffState.includes("小直") && !l1StaffState.includes("周宁") && !l1StaffState.includes("顾青") && !l1StaffState.includes("阿岩"),
			`一级部门员工不得见跨分支、Boss 直属或二级子部员工：\n${l1StaffState}`,
		);

		// 3) 二级部长（陈屿/cache）：上级 林舟/eng → boss + 同级 eng直属（小陆）+ 同级 eng子部门（唐溪/runtime）+ 下级 cache直属（阿岩、何明）；看不到周宁/顾青/沈砚/小直
		const l2State = buildMemberState({ member: team.members.l2a1, team, statuses: [], tasks: [], bossState: "idle" }).state;
		assert(
			l2State.includes("上级: 林舟(manager)/eng → boss") &&
				l2State.includes("同级 · eng直属: 小陆(worker)") &&
				l2State.includes("同级 · eng子部门: 唐溪(manager)/runtime") &&
				l2State.includes("下级 · cache直属: 阿岩(worker) · 何明(worker)"),
			`二级部长应按分形三层坐标展示上级/父部直属与兄弟部长/本组组员：\n${l2State}`,
		);
		assert(!l2State.includes("顾青") && !l2State.includes("周宁") && !l2State.includes("沈砚") && !l2State.includes("小直"), `二级部长不得跨分支见外部门或 Boss 直属：\n${l2State}`);

		// 4) 底层员工（阿岩/cache）：上级 陈屿/cache → 林舟/eng → boss + 同级 cache直属（阿岩、何明）；看不到唐溪/周宁/顾青/小陆/小直
		const leafState = buildMemberState({ member: team.members.w_leaf1, team, statuses: [], tasks: [], bossState: "idle" }).state;
		assert(leafState.includes("上级: 陈屿(manager)/cache → 林舟(manager)/eng → boss"), `底层员工应见完整直线上级链：\n${leafState}`);
		assert(leafState.includes("同级 · cache直属: 阿岩(worker,你) · 何明(worker)"), `底层员工应见本部门同级同事：\n${leafState}`);
		assert(
			!leafState.includes("唐溪") && !leafState.includes("周宁") && !leafState.includes("顾青") && !leafState.includes("小陆") && !leafState.includes("小直"),
			`底层员工不得见其他部门或跨级非直系成员：\n${leafState}`,
		);

		// 4b) 分形权限矩阵校验（对称 talk + 部长对同级直属员工 create_task/note + 跨分支拦截带归属提示）
		assert(authorize(team, { from: "l1b", action: "talk", target: "direct1" }).ok, "一级部长（周宁/qa）可 talk 同级 Boss 直属（小直）");
		assert(authorize(team, { from: "l1b", action: "create_task", target: "direct1" }).ok, "一级部长可给同级 Boss 直属派单");
		assert(authorize(team, { from: "l2a1", action: "talk", target: "w_l1" }).ok, "二级部长（陈屿/cache）可 talk 同属 eng 的一级直属员工（小陆）");
		assert(authorize(team, { from: "l2a1", action: "create_task", target: "w_l1" }).ok, "二级部长可给同属 eng 的一级直属员工派单");
		assert(authorize(team, { from: "w_l1", action: "talk", target: "l2a1" }).ok, "一级部门直属员工（小陆）可对称 talk 本部二级部长（陈屿）");
		assert(!authorize(team, { from: "w_l1", action: "create_task", target: "l2a1" }).ok, "非部长直属员工无 create_task 权");
		const crossDenied = authorize(team, { from: "w_leaf1", action: "talk", target: "direct1" });
		assert(!crossDenied.ok && crossDenied.reason.includes("Boss 直属"), `跨分支拦截应点明目标真实归属：${crossDenied.reason}`);
		assert(!authorize(team, { from: "l2a1", action: "talk", target: "direct1" }).ok, "二级部长不可跨级联系 Boss 直属");
		assert(!authorize(team, { from: "l2a1", action: "create_task", target: "direct1" }).ok, "二级部长不可跨级给 Boss 直属派单");

		// 5) get_task() 概览对 boss 同样按两级裁剪，显式传 taskId 仍可兜底查看底层任务
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.runTask = async () => new Promise(() => {});
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		try {
			const leafTask = await rt.createTask("w_leaf1", "底层子任务", "l2a1");
			const overview = rt.getTaskText();
			assert(!overview.includes("阿岩") && !overview.includes(leafTask.taskId), `boss get_task() 概览应隐藏三级底层成员工单：\n${overview}`);
			const explicit = rt.getTaskText({ taskId: leafTask.taskId });
			assert(explicit.includes(leafTask.taskId) && explicit.includes("底层子任务"), `boss 按 taskId 查询仍可兜底查看底层工单：\n${explicit}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("dept 工具与组织调整：boss 与部长建部/调人/换帅均静默通知、自动重绑且遵守层级边界", async () => {
	const { ROLE_TOOLS } = await load("rack/rack-protocol.js");
	const { createDeptTool } = await load("tools/boss/dept.js");
	const { createMemberTools } = await load("tools/member/index.js");
	assert(ROLE_TOOLS.manager.includes("dept"), "manager 应拥有 dept 工具");
	for (const role of ["worker", "reviewer", "planner"]) {
		assert(!ROLE_TOOLS[role].includes("dept"), `${role} 不应拥有 dept 工具`);
	}

	const dir = mkdtempSync(join(tmpdir(), "steward-dept-tool-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "worker", department: "" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "" },
			{ name: "w2", codename: "何明", role: "worker", department: "" },
			{ name: "w3", codename: "沈砚", role: "worker", department: "" },
			{ name: "w4", codename: "顾青", role: "worker", department: "" },
			{ name: "other", codename: "周宁", role: "worker", department: "" },
		], hireMembers);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const rebound = [];
		const dirtyMarked = [];
		const said = [];
		const inserted = [];
		const contexts = new Map();
		rt.pool.rebindRole = async (name) => { rebound.push(name); };
		rt.pool.markRoleDirty = (name) => { dirtyMarked.push(name); };
		rt.pool.say = async (name, text, opts) => { said.push({ name, text, opts }); return true; };
		rt.pool.insert = async (name, text) => { inserted.push({ name, text }); return ""; };
		rt.pool.setContext = async (name, ctx) => { contexts.set(name, ctx); };
		try {
			const bossDeptTool = createDeptTool(() => rt);
			// 1) boss 建一级部门并同步划入多名现有直属成员
			const c1 = await bossDeptTool.execute("t1", {
				action: "create",
				name: "eng",
				manager: "m1",
				members: ["w1", "w2", "w3"],
			}, undefined, undefined, {});
			assert(!c1.isError, `boss 建部应成功：${c1.content[0].text}`);
			const afterC1 = loadTeam(paths);
			assert(afterC1.members.m1.role === "manager" && afterC1.members.m1.department === "eng", "m1 应升为 eng 部长");
			assert(["w1", "w2", "w3"].every((n) => afterC1.members[n].department === "eng"), "w1/w2/w3 应进入 eng");
			assert(rebound.includes("m1") && rebound.includes("w1") && rebound.includes("w2") && rebound.includes("w3"), `全部受影响成员都应 rebind：${rebound}`);
			assert(said.length === 4 && said.every((s) => s.opts?.spawn === false && s.text.includes("组织调整通知") && s.text.includes("汇报链")), `受影响成员应收到静默组织调整通知：${JSON.stringify(said)}`);
			assert(inserted.length === 0, `组织调整不得触发 pool.insert 唤醒模型：${inserted.length}`);
			assert(contexts.get("w1")?.state?.includes("dept=eng") && contexts.get("w1")?.state?.includes("林舟(manager)"), `w1 的注入块应立即刷新所属部门与上级：${contexts.get("w1")?.state}`);

			// 2) 在跑成员调部门走延迟重绑，不阻断也不丢失通知
			rebound.length = 0;
			dirtyMarked.length = 0;
			said.length = 0;
			rt.tracker.begin("w4", "t-run");
			const mv1 = await bossDeptTool.execute("t2", { action: "move", department: "eng", members: ["w4"] }, undefined, undefined, {});
			assert(!mv1.isError, `boss 调入在跑成员应成功：${mv1.content[0].text}`);
			assert(dirtyMarked.includes("w4") && !rebound.includes("w4"), `在跑成员应标记延迟重绑而非阻塞 rebind：dirty=${dirtyMarked} rebound=${rebound}`);
			assert(said.some((s) => s.name === "w4" && s.text.includes("eng")), "在跑成员仍应收到静默通知");
			rt.tracker.finish("w4");

			// 3) 成员侧 dept 工具发事件 → 一级部长在 eng 下建二级子部门、调人、换帅
			const emitted = [];
			const [memberDeptTool] = createMemberTools(["dept"], 1, "manager", "eng", (ev) => { emitted.push(ev); return true; }, () => {});
			const subCall = await memberDeptTool.execute("m-1", { action: "create", name: "cache", manager: "w1", members: ["w2"] });
			assert(subCall.details.status === "submitted" && emitted.length === 1 && emitted[0].kind === "dept", "成员 dept 工具应产出 dept 事件");

			const replies = [];
			rt.delivery.replyToManager = async (_actor, text) => { replies.push(text); };
			said.length = 0;
			await rt.delivery.handleMemberDept({ name: "m1", generation: 1 }, emitted[0]);
			const afterSub = loadTeam(paths);
			assert(afterSub.departments.find((d) => d.name === "cache")?.parent === "eng", "m1 建的 cache 应隶属 eng");
			assert(afterSub.members.w1.role === "manager" && afterSub.members.w1.department === "cache", "w1 应升为 cache 部长");
			assert(afterSub.members.w2.department === "cache", "w2 应调入 cache");
			assert(said.some((s) => s.name === "w2" && s.text.includes("阿岩(w1)/cache → 林舟(m1)/eng → boss")), `w2 通知应带完整三级汇报链：${JSON.stringify(said)}`);

			// 4) 一级部长可在本部与直属子部间调非部长成员，且可更换直属子部部长
			await rt.delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-mv", generation: 1, action: "move", department: "cache", members: ["w3"],
			});
			assert(loadTeam(paths).members.w3.department === "cache", "m1 应能把本部直属 w3 调进 cache");

			await rt.delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-lead", generation: 1, action: "lead", department: "cache", manager: "w2",
			});
			const afterLead = loadTeam(paths);
			assert(afterLead.departments.find((d) => d.name === "cache")?.manager === "w2" && afterLead.members.w1.role === "worker", "m1 应能更换直属子部 cache 部长");

			// 5) 边界拦截：二级部长再建三级子部被层级上限拦；一级部长越界调外部成员或调回直属被拦；普通员工被拦
			replies.length = 0;
			await rt.delivery.handleMemberDept({ name: "w2", generation: 1 }, {
				kind: "dept", requestId: "r-deep", generation: 1, action: "create", name: "l3", manager: "w3",
			});
			assert(replies.at(-1)?.includes("层级超出上限"), `二级部长再建子部应被 maxDepartmentDepth 拦截：${replies.at(-1)}`);

			await rt.delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-out", generation: 1, action: "move", department: "eng", members: ["other"],
			});
			assert(replies.at(-1)?.includes("不在") && loadTeam(paths).members.other.department === "", `一级部长不得跨界调外部门成员：${replies.at(-1)}`);

			await rt.delivery.handleMemberDept({ name: "m1", generation: 1 }, {
				kind: "dept", requestId: "r-direct", generation: 1, action: "move", department: "direct", members: ["w4"],
			});
			assert(replies.at(-1)?.includes("仅 boss") && loadTeam(paths).members.w4.department === "eng", `主管不得把成员调回直属：${replies.at(-1)}`);

			await rt.delivery.handleMemberDept({ name: "w3", generation: 1 }, {
				kind: "dept", requestId: "r-worker", generation: 1, action: "create", name: "bad", manager: "w1",
			});
			assert(replies.at(-1)?.includes("主管"), `普通员工不得调用 dept：${replies.at(-1)}`);

			// 6) boss 可将成员调回直属 boss
			const back = await bossDeptTool.execute("t3", { action: "move", department: "", members: ["w4"] }, undefined, undefined, {});
			assert(!back.isError && loadTeam(paths).members.w4.department === "", `boss 应可将成员调回直属：${back.content[0].text}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("hire 超员提醒：直属人数超过 5 人时提示建部门/子部门，已达层级上限不误报", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-hire-hint-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d1", codename: "甲一", role: "worker", department: "" },
			{ name: "d2", codename: "甲二", role: "worker", department: "" },
			{ name: "d3", codename: "甲三", role: "worker", department: "" },
			{ name: "d4", codename: "甲四", role: "worker", department: "" },
		], hireMembers);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		try {
			// 第 5 人：正好 5 人，不触发提醒
			const h5 = await rt.hire([{ name: "d5", codename: "甲五", role: "worker", department: "" }]);
			assert(h5.ok && !h5.message.includes("组织建议"), `直属 5 人不应触发超员提醒：${h5.message}`);
			// 第 6 人：超过 5 人，触发 boss 建部建议
			const h6 = await rt.hire([{ name: "d6", codename: "甲六", role: "worker", department: "" }]);
			assert(h6.ok && h6.message.includes("组织建议") && h6.message.includes("dept"), `直属 6 人应提示用 dept 建部：${h6.message}`);

			// 建一级部 eng，L1 部长扩编到直属 6 人 → 触发子部门建议
			await rt.createDepartment("eng", "d1", { members: ["d2", "d3", "d4", "d5", "d6"] });
			const l1Hire = await rt.hire(
				[{ name: "e1", codename: "乙一", role: "worker", department: "eng" }],
				{ name: "d1", generation: 1, department: "eng" },
			);
			assert(l1Hire.ok && l1Hire.message.includes("组织建议") && l1Hire.message.includes("子部门"), `一级部长直属超 5 人应提示划分子部门：${l1Hire.message}`);

			// 建二级部 cache，L2 部长满 6 人（已达 maxDepartmentDepth=2）不误报划分子部门
			await rt.createDepartment("cache", "d2", { parent: "eng" });
			const l2Hire = await rt.hire(
				[
					{ name: "c1", codename: "丙一", role: "worker", department: "cache" },
					{ name: "c2", codename: "丙二", role: "worker", department: "cache" },
					{ name: "c3", codename: "丙三", role: "worker", department: "cache" },
					{ name: "c4", codename: "丙四", role: "worker", department: "cache" },
					{ name: "c5", codename: "丙五", role: "worker", department: "cache" },
					{ name: "c6", codename: "丙六", role: "worker", department: "cache" },
				],
				{ name: "d2", generation: 1, department: "cache" },
			);
			assert(l2Hire.ok && !l2Hire.message.includes("组织建议"), `已达最大部门层级的二级部长不应提示再建子部门：${l2Hire.message}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("hire 超 6 名直属下属：以 [from steward] 系统身份向 boss 与未达深度上限的部长投递划分部门提醒", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-hire-span-prompt-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d1", codename: "甲一", role: "worker", department: "" },
			{ name: "d2", codename: "甲二", role: "worker", department: "" },
			{ name: "d3", codename: "甲三", role: "worker", department: "" },
			{ name: "d4", codename: "甲四", role: "worker", department: "" },
			{ name: "d5", codename: "甲五", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const bossDeliveries = [];
		const memberInserts = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, delivery) => {
				bossDeliveries.push({ text, delivery });
				return true;
			},
			onChange: () => {},
		});
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		rt.pool.insert = async (target, text, _deliveryId, streaming) => {
			memberInserts.push({ target, text, streaming });
			return { disposition: "queued" };
		};
		try {
			// 1) 正好 6 名直属：未超过 6 人，不发 [from steward] 系统提示词。
			rt.setBossState("running");
			const h6 = await rt.hire([{ name: "d6", codename: "甲六", role: "worker", department: "" }]);
			assert(h6.ok && bossDeliveries.length === 0 && rt.steerBatcher.count("boss") === 0,
				`直属 6 人未超过 6 人，不应注入系统建部提醒：${JSON.stringify(bossDeliveries)}`);

			// 2) 第 7 名直属（>6）：boss running 时进入 steerBatcher，turn_end 冲刷为 [from steward] steer 提示词。
			const h7 = await rt.hire([{ name: "d7", codename: "甲七", role: "worker", department: "" }]);
			assert(h7.ok && rt.steerBatcher.count("boss") === 1,
				`直属 7 人应进入 boss steerBatcher 待 turn_end 注入：count=${rt.steerBatcher.count("boss")}`);
			assert(rt.flushSteers("boss") === true, "turn_end 应冲刷直属超 6 人系统提示词");
			assert(
				bossDeliveries.length === 1 &&
				bossDeliveries[0].delivery === "steer" &&
				bossDeliveries[0].text.startsWith("[from steward]\n") &&
				bossDeliveries[0].text.includes("超过 6 人") &&
				bossDeliveries[0].text.includes("最好将全部成员纳入对应部门") &&
				bossDeliveries[0].text.includes("如非有必要才保留部分直属下属") &&
				bossDeliveries[0].text.includes("甲七(d7, worker)"),
				`boss 系统提示词内容或投递方式不符：${JSON.stringify(bossDeliveries[0])}`,
			);

			// 3) 显式 notifyDirectSpan: false（模拟手工 /steward hire CLI）不触发自动系统唤醒。
			bossDeliveries.length = 0;
			rt.setBossState("idle");
			const h8Silent = await rt.hire(
				[{ name: "d8", codename: "甲八", role: "worker", department: "" }],
				undefined,
				{ notifyDirectSpan: false },
			);
			assert(h8Silent.ok && bossDeliveries.length === 0 && !rt.steerBatcher.has("boss"),
				`notifyDirectSpan=false 不应主动投递系统提醒：${JSON.stringify(bossDeliveries)}`);

			// 4) 一级部长 eng 直属超过 6 人（7 人）→ 以 [from steward] steer 投递给部长本人提醒划分子部门。
			await rt.createDepartment("eng", "d1", { members: ["d2", "d3", "d4", "d5", "d6", "d7"] });
			memberInserts.length = 0;
			const l1Hire = await rt.hire(
				[{ name: "e1", codename: "乙一", role: "worker", department: "eng" }],
				{ name: "d1", generation: 1, department: "eng" },
			);
			assert(l1Hire.ok, `一级部长扩编应成功：${l1Hire.message}`);
			const l1Prompt = memberInserts.find((m) => m.target === "d1" && m.text.startsWith("[from steward]\n"));
			assert(
				l1Prompt &&
				l1Prompt.streaming === "steer" &&
				l1Prompt.text.includes("超过 6 人") &&
				l1Prompt.text.includes("子部门") &&
				l1Prompt.text.includes("最好将全部成员纳入对应子部门") &&
				l1Prompt.text.includes("如非有必要才保留部分直属下属"),
				`一级部长直属超 6 人应收到 [from steward] 子部门提醒：${JSON.stringify(memberInserts)}`,
			);

			// 5) 二级部长 cache（已达 maxDepartmentDepth=2）直属 7 人不触发子部门提醒。
			await rt.createDepartment("cache", "d2", { parent: "eng" });
			memberInserts.length = 0;
			const l2Hire = await rt.hire(
				[
					{ name: "c1", codename: "丙一", role: "worker", department: "cache" },
					{ name: "c2", codename: "丙二", role: "worker", department: "cache" },
					{ name: "c3", codename: "丙三", role: "worker", department: "cache" },
					{ name: "c4", codename: "丙四", role: "worker", department: "cache" },
					{ name: "c5", codename: "丙五", role: "worker", department: "cache" },
					{ name: "c6", codename: "丙六", role: "worker", department: "cache" },
					{ name: "c7", codename: "丙七", role: "worker", department: "cache" },
				],
				{ name: "d2", generation: 1, department: "cache" },
			);
			assert(l2Hire.ok && !memberInserts.some((m) => m.target === "d2" && m.text.includes("组织跨度提醒")),
				`触达最大深度的二级部长不应收到划分子部门提醒：${JSON.stringify(memberInserts)}`);

			// 6) 若 boss 全部成员均已划入部门（无未归属直属成员），即使一级部长数 > 6 也不误发提醒。
			bossDeliveries.length = 0;
			await rt.moveMembers("eng", ["d8"]);
			for (let i = 1; i <= 6; i += 1) {
				await rt.hire([{ name: `m${i}`, codename: `部${i}`, role: "manager", department: `部门${i}` }]);
			}
			assert(bossDeliveries.length === 0 && !rt.steerBatcher.has("boss"),
				`boss 无未划入部门的直属成员时不应误发提醒：${JSON.stringify(bossDeliveries)}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("子部门部长越级 report：要求 critical+reason 才可直达 boss 并抄送父部长，一级部长维持拒传 to=boss", async () => {
	const { createReportTool } = await load("tools/member/report.js");
	const emitted = [];
	const l1Report = createReportTool(1, "manager", "eng", (ev) => { emitted.push(ev); return true; }, "");
	const l2Report = createReportTool(1, "manager", "cache", (ev) => { emitted.push(ev); return true; }, "eng");

	// 一级部长本来直报 boss，传 to="boss" 依然拒绝
	const l1Res = await l1Report.execute("r1", { text: "进展", kind: "blocker", to: "boss", severity: "critical", reason: "无需" });
	assert(l1Res.isError && l1Res.content[0].text.includes("无需传"), `一级部长传 to=boss 应继续拦截：${l1Res.content[0].text}`);

	// 子部门部长仅传 to="boss" 缺 critical+reason 必须拒绝
	const l2NoReason = await l2Report.execute("r2", { text: "异常", kind: "blocker", to: "boss" });
	assert(l2NoReason.isError && l2NoReason.content[0].text.includes("critical"), `子部门部长缺 critical+reason 应被拒：${l2NoReason.content[0].text}`);

	// 子部门部长传 to="boss" + severity="critical" + reason 放行并标记 escalate=true
	const l2Ok = await l2Report.execute("r3", {
		text: "核心存储发生死锁",
		kind: "blocker",
		to: "boss",
		severity: "critical",
		reason: "父部长长时间未响应且有数据损坏风险",
	});
	assert(!l2Ok.isError && l2Ok.details?.escalate === true, `子部门部长 critical+reason 应放行越级：${JSON.stringify(l2Ok)}`);
	assert(emitted.length === 1 && emitted[0].escalate === true && emitted[0].severity === "critical", "应发出 escalate=true 事件");

	// 运行时验证：deliverReport 把子部门部长紧急越级直达 boss 并抄送在岗父部长；父部长空缺时不自抄送
	const dir = mkdtempSync(join(tmpdir(), "steward-submgr-escalate-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "l2", codename: "陈屿", role: "worker", department: "eng" },
		], hireMembers);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "l2"] }];
		saveTeam(paths, team);

		const bossMsgs = [];
		const inserts = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, urgent) => bossMsgs.push({ text, urgent }),
			onChange: () => {},
		});
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		rt.pool.insert = async (who, text) => { inserts.push({ who, text }); };
		try {
			await rt.createDepartment("cache", "l2", { parent: "eng" });
			const subMgr = loadTeam(paths).members.l2;
			rt.delivery.deliverReport(subMgr, {
				kind: "report",
				generation: 1,
				reportKind: "blocker",
				text: "缓存写盘校验失败",
				escalate: true,
				severity: "critical",
				reason: "父部长失联且存在数据损坏风险",
			});
			assert(bossMsgs.length === 1 && bossMsgs[0].urgent === "steer", `子部门部长紧急越级应立即 steer 送达 boss：${JSON.stringify(bossMsgs)}`);
			assert(
				bossMsgs[0].text.includes("越级上报") && bossMsgs[0].text.includes("父部长失联"),
				`boss 消息应含越级标注与原因：${bossMsgs[0].text}`,
			);
			assert(
				inserts.some((x) => x.who === "l1" && x.text.includes("抄送") && x.text.includes("缓存写盘校验失败")),
				`应抄送在岗父部长 l1：${JSON.stringify(inserts)}`,
			);

			// 缺 reason/critical 时运行时兜底不越级，仍路由给父部长
			bossMsgs.length = 0;
			inserts.length = 0;
			rt.delivery.deliverReport(subMgr, {
				kind: "report",
				generation: 1,
				reportKind: "blocker",
				text: "普通阻塞",
				escalate: true,
				severity: "normal",
			});
			assert(bossMsgs.length === 0, "非 critical 越级不应送达 boss");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("换任 dept lead：职务工单原子过户新部长、防新部长自验、降职前部长不再误收 report", async () => {
	const { readTaskLedger } = await load("workflow/task-store.js");
	const { readHandover } = await load("workflow/handover.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-lead-transfer-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "old_m", codename: "旧帅", role: "worker", department: "eng" },
			{ name: "new_m", codename: "新帅", role: "worker", department: "eng" },
			{ name: "w1", codename: "小甲", role: "worker", department: "eng" },
		], hireMembers);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "old_m", "new_m", "w1"] }];
		saveTeam(paths, team);

		const inserts = [];
		const bossMsgs = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, mode) => bossMsgs.push({ text, mode }),
			onChange: () => {},
		});
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		rt.pool.insert = async (who, text) => { inserts.push({ who, text }); };
		try {
			// 在 eng 下建二级子部门 cache（部长 old_m，成员 new_m、w1）
			const mk = await rt.createDepartment("cache", "old_m", { parent: "eng", members: ["new_m", "w1"] });
			assert(mk.ok, `建子部门失败：${mk.message}`);

			// 写入两条由 old_m 以 cache 职务派出的未结单工单：一条给 w1，一条给即将升任的 new_m
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-sub-w1", {
					taskId: "t-sub-w1",
					target: "w1",
					assigner: "old_m",
					assignerLabel: "旧帅",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "修复缓存写锁",
					state: "active",
					reportPath: join(paths.reports, "t-sub-w1.md"),
					createdAt: Date.now() - 1000,
				});
				tasks.set("t-sub-self", {
					taskId: "t-sub-self",
					target: "new_m",
					assigner: "old_m",
					assignerLabel: "旧帅",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "补充基准测试",
					state: "active",
					reportPath: join(paths.reports, "t-sub-self.md"),
					createdAt: Date.now() - 900,
				});
				markDirty();
			});
			rt.reload();

			// 1) 一级部长 l1 将 cache 换帅为 new_m（old_m 降职为 worker，不 fire）
			const swap = await rt.appointManager("cache", "new_m", { actor: "l1" });
			assert(swap.ok && swap.message.includes("t-sub-w1") && swap.message.includes("t-sub-self"), `换任应返回过户摘要：${swap.message}`);

			const ledger = readTaskLedger(paths);
			assert(ledger.get("t-sub-w1")?.assigner === "new_m" && ledger.get("t-sub-w1")?.assignerDepartment === "cache", "下属工单应过户给新部长 new_m");
			assert(
				ledger.get("t-sub-self")?.assigner === "l1" && ledger.get("t-sub-self")?.assignerDepartment === "eng",
				`新部长本人原接工单不得过户给自己，应转归父部长 l1：${JSON.stringify(ledger.get("t-sub-self"))}`,
			);

			// 2) w1 交卷 report(done)：必须送给新部长 new_m，绝对不能送给已降职的 old_m
			inserts.length = 0;
			const w1 = loadTeam(paths).members.w1;
			rt.delivery.deliverReport(w1, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-sub-w1",
				text: "已完成修复并通过验证",
			});
			assert(
				inserts.some((x) => x.who === "new_m" && x.text.includes("t-sub-w1")),
				`w1 交卷应路由给新部长 new_m：${JSON.stringify(inserts)}`,
			);
			assert(!inserts.some((x) => x.who === "old_m"), `已降职前部长 old_m 不得再收到验收通知：${JSON.stringify(inserts)}`);

			// 3) 鉴权闭环：old_m 无权结单，new_m 可直接 update_task / finish_task 结单
			const oldFinish = await rt.finishTask("old_m", "t-sub-w1");
			assert(!oldFinish.ok, "已降职前部长不得再结单");
			const newUpdate = await rt.updateTask("new_m", "t-sub-w1", { verify: "pnpm unit" });
			assert(newUpdate.ok, `新部长应可直接 update_task 过户工单：${newUpdate.message}`);
			const newFinish = await rt.finishTask("new_m", "t-sub-w1");
			assert(newFinish.ok, `新部长应可直接 finish_task 过户工单：${newFinish.message}`);
			// 父部长 l1 可结掉转归上级的 t-sub-self
			const parentFinish = await rt.finishTask("l1", "t-sub-self");
			assert(parentFinish.ok, `父部长应可结单转归上级的原新部长工单：${parentFinish.message}`);

			// 4) 部长被 dept move 调离岗位致空缺（未 fire、未 dept lead）时，下属 report(done) 不得误投已降职前部长，应入交接簿
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-vacant-move", {
					taskId: "t-vacant-move",
					target: "w1",
					assigner: "new_m",
					assignerLabel: "新帅",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "空缺前派出的任务",
					state: "active",
					reportPath: join(paths.reports, "t-vacant-move.md"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			const moved = await rt.moveMembers("", ["new_m"]);
			assert(moved.ok && loadTeam(paths).members.new_m.role === "worker", `boss 调离部长应降为直属 worker：${moved.message}`);
			inserts.length = 0;
			rt.delivery.deliverReport(loadTeam(paths).members.w1, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-vacant-move",
				text: "空缺期交卷",
			});
			assert(!inserts.some((x) => x.who === "new_m"), `已调离降职的前部长 new_m 不得误收 report：${JSON.stringify(inserts)}`);
			assert(readHandover(paths, "cache").some((h) => h.taskId === "t-vacant-move"), "空缺部门的 report 应落入 cache 交接簿");

			// 5) 空缺后补任 old_m 回任 cache 部长 → 空缺前遗留工单 t-vacant-move 自动过户给 old_m 并可结单
			const reAppoint = await rt.appointManager("cache", "old_m", { actor: "l1" });
			assert(reAppoint.ok, `补任应成功：${reAppoint.message}`);
			assert(readTaskLedger(paths).get("t-vacant-move")?.assigner === "old_m", "空缺期遗留工单应在补任时过户给新任部长");
			const finVacant = await rt.finishTask("old_m", "t-vacant-move");
			assert(finVacant.ok, `补任部长应可直接结掉空缺期遗留工单：${finVacant.message}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部长空缺期代理穿透：upOf 与 authz 对齐、父部长可代管空缺子部门工单并收交接提醒、补任后自动收回", async () => {
	const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
	const { readHandover } = await load("workflow/handover.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-vacant-proxy-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "l2", codename: "陈屿", role: "worker", department: "eng" },
			{ name: "w_leaf", codename: "林叶", role: "worker", department: "eng" },
			{ name: "w_cand", codename: "苏禾", role: "worker", department: "eng" },
		], hireMembers);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "l2", "w_leaf", "w_cand"] }];
		saveTeam(paths, team);

		const inserts = [];
		const bossMsgs = [];
		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: (text, mode) => bossMsgs.push({ text, mode }),
			onChange: () => {},
		});
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		rt.pool.insert = async (who, text) => { inserts.push({ who, text }); };
		try {
			await rt.createDepartment("cache", "l2", { parent: "eng", members: ["w_leaf"] });
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-orphan-cache", {
					taskId: "t-orphan-cache",
					target: "w_leaf",
					assigner: "l2",
					assignerLabel: "陈屿",
					assignerDepartment: "cache",
					assignerGeneration: 1,
					text: "空缺前遗留的子部门任务",
					state: "active",
					reportPath: join(paths.reports, "t-orphan-cache.md"),
					createdAt: Date.now() - 1000,
				});
				markDirty();
			});
			rt.reload();

			// 空缺前：严格逐级隔离
			let snap = loadTeam(paths);
			assert(!authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "在岗时孙员工不得越级 talk 父部长");
			assert(!authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "在岗时父部长不得越级 talk 孙员工");
			assert(!authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "在岗时父部长不得越级派活孙员工");
			assert(!authorize(snap, { from: "l1", action: "finish_task", assigner: "l2", assignerDepartment: "cache" }).ok, "在岗时父部长不得代结子部长工单");
			assert(!readMemberTasksFromDisk(paths.root, "l1", "manager").includes("t-orphan-cache"), "在岗时父部长 get_task 不含子部门内部单");

			// 制造 cache 部长空缺（将 l2 调回直属 boss）
			const vac = await rt.moveMembers("", ["l2"]);
			assert(vac.ok, `制造空缺失败：${vac.message}`);
			snap = loadTeam(paths);

			// 1) 空缺期穿透：w_leaf <-> l1 互开 talk，l1 可对 w_leaf create_task / note，并可代管 cache 遗留单
			assert(authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "cache 空缺时 w_leaf 应可 talk 代理上级 l1");
			assert(!authorize(snap, { from: "w_leaf", action: "talk", target: "boss" }).ok, "父部长 l1 在岗时 w_leaf 仍不得直接 talk boss");
			assert(authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "cache 空缺时父部长 l1 应可 talk w_leaf");
			assert(authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "cache 空缺时父部长 l1 应可临时 create_task 给 w_leaf");
			assert(authorize(snap, { from: "l1", action: "note", target: "w_leaf" }).ok, "cache 空缺时父部长 l1 应可给 w_leaf 留 note");
			assert(
				authorize(snap, { from: "l1", action: "finish_task", assigner: "l2", assignerDepartment: "cache" }).ok,
				"cache 空缺时父部长 l1 应可代结 cache 遗留工单",
			);
			const l1Tasks = readMemberTasksFromDisk(paths.root, "l1", "manager");
			assert(l1Tasks.includes("t-orphan-cache"), `cache 空缺时父部长 get_task 应可见遗留工单：${l1Tasks}`);

			// 2) 空缺期 w_leaf 交卷 report(done)：进 cache 交接簿 + 同步给父部长 l1 发空缺交接提醒
			inserts.length = 0;
			rt.delivery.deliverReport(loadTeam(paths).members.w_leaf, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: "t-orphan-cache",
				text: "已完成遗留任务",
			});
			assert(readHandover(paths, "cache").some((h) => h.taskId === "t-orphan-cache"), "报告仍应存入 cache 交接簿");
			assert(
				inserts.some((x) => x.who === "l1" && x.text.includes("空缺部门交接提醒") && x.text.includes("t-orphan-cache")),
				`代理上级 l1 应收到空缺部门交接提醒：${JSON.stringify(inserts)}`,
			);

			// 父部长 l1 可直接代为 update_task & finish_task 结掉该遗留单
			const upd = await rt.updateTask("l1", "t-orphan-cache", { verify: "pnpm check" });
			assert(upd.ok, `代理上级应可 update_task 遗留单：${upd.message}`);
			const fin = await rt.finishTask("l1", "t-orphan-cache");
			assert(fin.ok, `代理上级应可 finish_task 遗留单：${fin.message}`);

			// 3) 补任新部长 w_cand 后，空缺结束，代理穿透立即自动收回
			const fill = await rt.appointManager("cache", "w_cand", { actor: "l1" });
			assert(fill.ok, `补任失败：${fill.message}`);
			snap = loadTeam(paths);
			assert(!authorize(snap, { from: "w_leaf", action: "talk", target: "l1" }).ok, "补任后 w_leaf 不得再越级 talk l1");
			assert(!authorize(snap, { from: "l1", action: "talk", target: "w_leaf" }).ok, "补任后 l1 不得再越级 talk w_leaf");
			assert(!authorize(snap, { from: "l1", action: "create_task", target: "w_leaf" }).ok, "补任后 l1 不得再越级派活 w_leaf");

			// 4) 若一级父部 eng 也空缺，二级部长 w_cand 可临时 talk boss；补任 eng 后自动收回
			await rt.moveMembers("", ["l1"]);
			snap = loadTeam(paths);
			assert(authorize(snap, { from: "w_cand", action: "talk", target: "boss" }).ok, "父部 eng 空缺时子部长应可临时 talk boss");
			await rt.appointManager("eng", "l1");
			snap = loadTeam(paths);
			assert(!authorize(snap, { from: "w_cand", action: "talk", target: "boss" }).ok, "父部补任后子部长应恢复禁止直连 talk boss");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("任务树逐级结单校验：多根任务与用户直派互不卡死、三级孙工单暴露部门与派活人、中间层结 done 拦未结子单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tree-finish-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "l2", codename: "陈屿", role: "worker", department: "eng" },
			{ name: "w_leaf", codename: "林叶", role: "worker", department: "eng" },
			{ name: "w_direct", codename: "阿直", role: "worker", department: "" },
		], hireMembers);
		team.departments = [{ name: "eng", manager: "l1", members: ["l1", "l2", "w_leaf"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			requestHireApproval: async () => true,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		try {
			await rt.createDepartment("cache", "l2", { parent: "eng", members: ["w_leaf"] });
			const now = Date.now();
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				// 根任务 A（无未结子单）
				tasks.set("t-root-a", {
					taskId: "t-root-a",
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-root-a",
					text: "目标 A：文档更新",
					state: "active",
					reportPath: join(paths.reports, "t-root-a.md"),
					createdAt: now - 5000,
				});
				// 根任务 B → 一级部长单 → 二级部长单 → 三级孙工单（对 boss 默认两级不可见）
				tasks.set("t-root-b", {
					taskId: "t-root-b",
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-root-b",
					text: "目标 B：缓存重构",
					state: "active",
					reportPath: join(paths.reports, "t-root-b.md"),
					createdAt: now - 4000,
				});
				tasks.set("t-l1", {
					taskId: "t-l1",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					parentTaskId: "t-root-b",
					rootTaskId: "t-root-b",
					text: "一级统筹",
					state: "pending_review",
					reportPath: join(paths.reports, "t-l1.md"),
					createdAt: now - 3000,
				});
				tasks.set("t-l2", {
					taskId: "t-l2",
					target: "l2",
					assigner: "l1",
					assignerLabel: "周宁",
					assignerDepartment: "eng",
					parentTaskId: "t-l1",
					rootTaskId: "t-root-b",
					text: "二级缓存拆分",
					state: "pending_review",
					reportPath: join(paths.reports, "t-l2.md"),
					createdAt: now - 2000,
				});
				tasks.set("t-leaf", {
					taskId: "t-leaf",
					target: "w_leaf",
					assigner: "l2",
					assignerLabel: "陈屿",
					assignerDepartment: "cache",
					parentTaskId: "t-l2",
					rootTaskId: "t-root-b",
					text: "三级写锁实现",
					state: "active",
					reportPath: join(paths.reports, "t-leaf.md"),
					createdAt: now - 1000,
				});
				// 用户直派独立单（独立 rootTaskId === 自身）
				tasks.set("t-user-indep", {
					taskId: "t-user-indep",
					target: "w_direct",
					assigner: "user",
					assignerLabel: "用户",
					rootTaskId: "t-user-indep",
					text: "用户临时直派单",
					state: "active",
					reportPath: join(paths.reports, "t-user-indep.md"),
					createdAt: now - 500,
				});
				markDirty();
			});
			rt.reload();

			// 1) 多根任务并行 & 用户直派独立单：根任务 A 无子单，可直接结单，不被 B 的子树或用户直派单卡死
			const finA = await rt.finishTask("boss", "t-root-a");
			assert(finA.ok, `根任务 A 不应被根任务 B 或用户直派单阻塞：${finA.message}`);

			// 2) 中间层逐级卡口：l1 试图在 t-leaf 未结前把 t-l2 结为 done → 被拦截并列出未结子单
			const finL2Early = await rt.finishTask("l1", "t-l2");
			assert(
				!finL2Early.ok && finL2Early.message.includes("t-leaf") && finL2Early.message.includes("cache"),
				`t-l2 名下有未结子单 t-leaf 时不得结为 done：${finL2Early.message}`,
			);

			// 3) 即使 boss 试图结根任务 B，报错要暴露被两级隐藏的三级孙工单部门与派活人，且支持按 taskId 查详情
			const finBEarly = await rt.finishTask("boss", "t-root-b");
			assert(
				!finBEarly.ok &&
				finBEarly.message.includes("t-leaf") &&
				finBEarly.message.includes("cache") &&
				finBEarly.message.includes("林叶") &&
				finBEarly.message.includes("陈屿"),
				`根任务 B 结单报错应明确给出隐藏孙工单的部门、负责人与派活人：${finBEarly.message}`,
			);
			const leafDetail = rt.getTaskText({ taskId: "t-leaf" });
			assert(leafDetail.includes("t-leaf") && leafDetail.includes("三级写锁实现"), `boss 按 taskId 应可穿透查孙工单详情：${leafDetail}`);

			// 4) 按自底向上顺序逐级结清后，根任务 B 顺利结单（此时用户直派单 t-user-indep 仍在途，不卡 B）
			assert((await rt.finishTask("l2", "t-leaf")).ok, "二级部长先结清三级孙工单");
			assert((await rt.finishTask("l1", "t-l2")).ok, "一级部长随后结清二级部长工单");
			assert((await rt.finishTask("boss", "t-l1")).ok, "boss 结清一级部长工单");
			const finB = await rt.finishTask("boss", "t-root-b");
			assert(finB.ok, `根任务 B 子树结清后应可顺利结单，不被用户直派单卡死：${finB.message}`);

			// 5) outcome: "cancelled" 允许直接作废带未结子单的分支（防死锁）
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-cancel-parent", {
					taskId: "t-cancel-parent",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-cancel-parent",
					text: "待取消父单",
					state: "active",
					reportPath: join(paths.reports, "t-cancel-parent.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-cancel-child", {
					taskId: "t-cancel-child",
					target: "l2",
					assigner: "l1",
					assignerLabel: "周宁",
					assignerDepartment: "eng",
					parentTaskId: "t-cancel-parent",
					rootTaskId: "t-cancel-parent",
					text: "未结子单",
					state: "active",
					reportPath: join(paths.reports, "t-cancel-child.md"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			rt.reload();
			const cancelParent = await rt.finishTask("boss", "t-cancel-parent", { outcome: "cancelled" });
			assert(cancelParent.ok, `outcome=cancelled 不应被未结子单阻塞：${cancelParent.message}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：跨部调任部长重定向回执、换任抽取 followUpBatcher 并在旧部长 running 时照常回放交接、move 调离部长登记空缺", async () => {
	const { departmentOfVacated, loadHandover, readHandover } = await load("workflow/handover.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-lead-edge-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_a", codename: "甲部长", role: "manager", department: "dept_a" },
			{ name: "w_a", codename: "甲员", role: "worker", department: "dept_a" },
			{ name: "m_b", codename: "乙部长", role: "manager", department: "dept_b" },
			{ name: "w_b", codename: "乙员", role: "worker", department: "dept_b" },
		]);
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const inserts = [];
		const rebound = [];
		const boundUps = [];
		try {
			const originalBindRole = rt.pool.bindRole.bind(rt.pool);
			rt.pool.bindRole = (name, role, prompt, identity) => {
				boundUps.push({ name, up: identity?.up });
				originalBindRole(name, role, prompt, identity);
			};
			rt.pool.insert = async (who, text) => {
				inserts.push({ who, text });
			};
			rt.pool.say = async () => {};
			rt.pool.rebind = async (who) => {
				rebound.push(who);
			};

			// 1) m_a 仍处于 running 态且在 followUpBatcher 中攒有 dept_a 回执；换任 w_a 为 dept_a 部长后：
			//    - 旧部长 followUpBatcher 中的 dept_a 回执应被抽取进交接簿并由新部长 w_a 收到（即使旧部长仍在 running！）
			//    - 本部门剩余下属/成员应被刷新绑定
			rt.tracker.begin("m_a", "t-ma-running");
			rt.followUpBatcher.enqueue("m_a", { from: "w_a", taskId: "t-old-a", department: "dept_a", text: "旧缓冲回执" });
			const swap = await rt.appointManager("dept_a", "w_a");
			assert(swap.ok, `换任应成功：${swap.message}`);
			assert(
				inserts.some((x) => x.who === "w_a" && x.text.includes("旧缓冲回执")),
				`旧部长 running 不得阻止新部长接收抽出的 followUp 交接回执：${JSON.stringify(inserts)}`,
			);

			// 2) 若前部长 w_a 又被 dept lead 跨部任命为 dept_b 部长（仍是 manager 角色！），且 dept_a 尚有归其名下的旧回执，
			//    deliverMemberDirect 必须识别 w_a 已不再是 dept_a 部长，重定向到 dept_a 现任部长或交接簿，而非误投到 dept_b。
			const moveToB = await rt.appointManager("dept_b", "w_a");
			assert(moveToB.ok, `跨部任免应成功：${moveToB.message}`);
			// 造一条旧 dept_a 归属 w_a 的工单，并把 dept_a 部长置空以验证重定向至 dept_a 交接簿。
			const tBefore = loadTeam(paths);
			const deptARec = tBefore.departments.find((d) => d.name === "dept_a");
			if (deptARec) deptARec.manager = "";
			saveTeam(paths, tBefore);
			rt.reload();
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-cross-mgr", {
					taskId: "t-cross-mgr",
					target: "m_a",
					assigner: "w_a",
					assignerLabel: "甲员",
					assignerDepartment: "dept_a",
					text: "旧部门任务",
					state: "pending_review",
					reportPath: join(paths.reports, "t-cross-mgr.md"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			inserts.length = 0;
			rt.delivery.deliverMemberDirect("w_a", "旧部门完工回执", {
				from: "m_a",
				taskId: "t-cross-mgr",
				department: "dept_a",
			});
			assert(!inserts.some((x) => x.who === "w_a"), `跨部调任他部部长后不得误收旧部门回执：${JSON.stringify(inserts)}`);
			assert(readHandover(paths, "dept_a").some((h) => h.taskId === "t-cross-mgr"), "旧部门回执应转入 dept_a 交接簿");

			// 3) dept move 直接把 dept_b 现任部长 w_a 调离为直属：必须释放 waitBarriers 并登记 dept_b 空缺。
			rt.armWaitBarrier("w_a", { seconds: 60, mode: "all", tasks: ["t-b-1"] });
			const movedOut = await rt.moveMembers("", ["w_a"]);
			assert(movedOut.ok, `调离部长应成功：${movedOut.message}`);
			assert(!rt.waitBarriers.has("w_a"), "move 调离部长后必须释放其 waitBarrier");
			assert(
				departmentOfVacated(loadHandover(paths), "w_a") === "dept_b",
				`move 调离部长后应登记 dept_b 空缺：${JSON.stringify(loadHandover(paths).departments.dept_b)}`,
			);
			const wbBinding = boundUps.filter((entry) => entry.name === "w_b").at(-1);
			assert(wbBinding?.up === "boss", `move 调走 dept_b 部长后 w_b 的上级绑定应刷新为 boss，实际 ${JSON.stringify(wbBinding)}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：中间单取消仍阻断祖父结单、用户直派单不误卡 soleBossRoot、多级空缺穿透与代理结单清交接簿", async () => {
	const { push: pushHandover, readHandover } = await load("workflow/handover.js");
	const { actingVacantDeptsOf } = await load("rack/member-tasks.js");
	const { authorize } = await load("team/authz.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-vacancy-tree-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "一级帅", role: "manager", department: "d1" },
			{ name: "w2", codename: "二级员", role: "worker", department: "d2" },
			{ name: "w3", codename: "三级员", role: "worker", department: "d3" },
		]);
		// 构造 3 级部门树：d1(l1在岗) -> d2(空缺) -> d3(空缺)
		team.departments = [
			{ name: "d1", manager: "l1", members: ["l1"] },
			{ name: "d2", parent: "d1", manager: "", members: ["w2"] },
			{ name: "d3", parent: "d2", manager: "", members: ["w3"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			rt.pool.insert = async () => {};
			rt.pool.say = async () => true;
			rt.pool.rebind = async () => {};
			rt.pool.rebindRole = async () => {};
			rt.pool.setContext = async () => {};

			// 1) 中间单 t-mid 取消进入历史后，仍活跃的孙单 t-grand 必须继续阻断祖父单 t-gp 结为 done
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-gp", {
					taskId: "t-gp",
					target: "l1",
					assigner: "boss",
					assignerLabel: "boss",
					rootTaskId: "t-gp",
					text: "祖父任务",
					state: "pending_review",
					reportPath: join(paths.reports, "t-gp.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-mid", {
					taskId: "t-mid",
					target: "w2",
					assigner: "l1",
					assignerLabel: "一级帅",
					assignerDepartment: "d1",
					parentTaskId: "t-gp",
					rootTaskId: "t-gp",
					text: "中间任务",
					state: "active",
					reportPath: join(paths.reports, "t-mid.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-grand", {
					taskId: "t-grand",
					target: "w3",
					assigner: "w2",
					assignerLabel: "二级员",
					assignerDepartment: "d2",
					parentTaskId: "t-mid",
					rootTaskId: "t-gp",
					text: "孙任务",
					state: "active",
					reportPath: join(paths.reports, "t-grand.md"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			rt.reload();
			const cancelMid = await rt.finishTask("l1", "t-mid", { outcome: "cancelled" });
			assert(cancelMid.ok, `取消中间单应成功：${cancelMid.message}`);
			const gpBlocked = await rt.finishTask("boss", "t-gp", { outcome: "done" });
			assert(
				!gpBlocked.ok && gpBlocked.message.includes("t-grand"),
				`中间单取消后，在途孙单仍应阻断祖父单 done：${gpBlocked.message}`,
			);

			// 2) 多级空缺：d2 与 d3 均空缺时，l1 是 d2/d3 的代理上级
			//    - actingVacantDeptsOf 含 d2 与 d3（供 rack wait 校验）
			//    - authz worktree/dept 放行 l1 操作 d3
			//    - l1 可通过 appointManager 直接任命 d3 部长
			const acting = actingVacantDeptsOf(paths.root, "l1", "manager");
			assert(acting.has("d2") && acting.has("d3"), `l1 应代理空缺 d2/d3：${JSON.stringify([...acting])}`);
			assert(authorize(loadTeam(paths), { from: "l1", action: "worktree", department: "d3" }).ok, "l1 应有权操作多级空缺 d3 的 worktree");
			assert(authorize(loadTeam(paths), { from: "l1", action: "dept", department: "d3" }).ok, "l1 应有权操作多级空缺 d3 的 dept");

			// 3) 代理上级提前结清 d2 名下工单 t-grand 后，d2 交接簿中该工单陈旧回执应同步清理
			pushHandover(paths, "d2", {
				kind: "receipt",
				from: "w3",
				to: "w2",
				taskId: "t-grand",
				text: "陈旧回执",
			});
			assert(readHandover(paths, "d2").some((h) => h.taskId === "t-grand"), "应先落盘交接簿条目");
			const finGrand = await rt.finishTask("l1", "t-grand", { outcome: "done" });
			assert(finGrand.ok, `代理上级 l1 应可结单 d2 派出的 t-grand：${finGrand.message}`);
			assert(!readHandover(paths, "d2").some((h) => h.taskId === "t-grand"), "结单后应清除 d2 交接簿内该工单陈旧回执");
			assert((await rt.finishTask("boss", "t-gp", { outcome: "done" })).ok, "孙单结清后祖父单应顺利结单");

			// l1 任命 w3 为 d3 部长（跨空缺 d2）
			const apptD3 = await rt.appointManager("d3", "w3", { actor: "l1" });
			assert(apptD3.ok && loadTeam(paths).departments.find((d) => d.name === "d3")?.manager === "w3", `l1 应可跨空缺 d2 任命 d3 部长：${apptD3.message}`);

			// 4) soleBossRoot 场景下，用户直派（assigner="boss", assignerLabel="你", 无 rootTaskId）不得误卡 boss 根单
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-boss-root", {
					taskId: "t-boss-root",
					target: "boss",
					assigner: "user",
					assignerLabel: "user",
					rootTaskId: "t-boss-root",
					text: "唯一 boss 根任务",
					state: "active",
					reportPath: join(paths.reports, "t-boss-root.md"),
					createdAt: Date.now(),
				});
				tasks.set("t-user-focus", {
					taskId: "t-user-focus",
					target: "l1",
					assigner: "boss",
					assignerLabel: "你",
					text: "用户 focus 直派单",
					state: "active",
					reportPath: join(paths.reports, "t-user-focus.md"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			rt.reload();
			const finRoot = await rt.finishTask("boss", "t-boss-root", { outcome: "done" });
			assert(finRoot.ok, `用户直派单（assignerLabel=你）不应误卡唯一 boss 根任务：${finRoot.message}`);

			// 5) L1+L2 双重空缺时，boss 默认 get_task() 应穿透展示底层空缺部门成员与任务
			const tVac = loadTeam(paths);
			tVac.departments.find((d) => d.name === "d1").manager = "";
			tVac.members.l1.role = "worker";
			saveTeam(paths, tVac);
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set("t-l2-orphan", {
					taskId: "t-l2-orphan",
					target: "w2",
					assigner: "old_d2_mgr",
					assignerLabel: "旧二级帅",
					assignerDepartment: "d2",
					text: "双空缺遗留工单",
					state: "pending_review",
					reportPath: join(paths.reports, "t-l2-orphan.md"),
					createdAt: Date.now(),
				});
				markDirty();
			});
			rt.reload();
			const bossView = rt.getTaskText();
			assert(
				bossView.includes("t-l2-orphan") && bossView.includes("二级员"),
				`L1+L2 双空缺时 boss 默认 get_task() 应可见底层代理工单与成员：${bossView}`,
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门：建部/换任腾空原部门时，留守成员与直属子部长绑定跟随（含中间空缺）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-vacate-bind-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "原部长", role: "manager", department: "src" },
			{ name: "w1", codename: "留守一", role: "worker", department: "src" },
			{ name: "c1", codename: "子部长一", role: "manager", department: "leaf" },
			{ name: "m2", codename: "调任部长", role: "manager", department: "src2" },
			{ name: "w2", codename: "留守二", role: "worker", department: "src2" },
			{ name: "c2", codename: "子部长二", role: "manager", department: "leaf2" },
			{ name: "w3", codename: "空缺处成员", role: "worker", department: "gap" },
		]);
		team.departments = [
			{ name: "mid", manager: "", members: [] },
			{ name: "src", parent: "mid", manager: "m1", members: ["m1", "w1", "c1"] },
			{ name: "leaf", parent: "src", manager: "c1", members: ["c1"] },
			{ name: "src2", parent: "mid", manager: "m2", members: ["m2", "w2", "c2"] },
			{ name: "leaf2", parent: "src2", manager: "c2", members: ["c2"] },
			{ name: "gap", parent: "src", manager: "", members: ["w3"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const boundUps = [];
		const originalBindRole = rt.pool.bindRole.bind(rt.pool);
		rt.pool.bindRole = (name, role, prompt, identity) => {
			boundUps.push({ name, up: identity?.up });
			originalBindRole(name, role, prompt, identity);
		};
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		const latestUp = (name) => boundUps.filter((entry) => entry.name === name).at(-1)?.up;
		try {
			// 1) boss 建新部，把 src 现任部长 m1 调走：src 的留守 worker 和直属子部长都要改绑 boss。
			const created = await rt.createDepartment("fresh", "m1");
			assert(created.ok, `建部应成功：${created.message}`);
			assert(latestUp("w1") === "boss", `建部调走 src 部长后 w1 的上级绑定应刷新为 boss，实际 ${latestUp("w1")}`);
			assert(latestUp("c1") === "boss", `建部调走 src 部长后子部长 c1 的上级绑定应刷新为 boss，实际 ${latestUp("c1")}`);
			assert(latestUp("w3") === "boss", `建部调走 src 部长后空缺子部门 gap 里 w3 的上级绑定应刷新为 boss，实际 ${latestUp("w3")}`);

			// 2) boss 把 src2 现任部长 m2 补任到本就空缺的 mid：src2 留守成员、隔一级的 leaf2 子部长，
			//    以及 mid 下面经空缺 src 代管的 leaf 子部长 c1，实际直属上级都随空缺填/腾空改变。
			const beforeAppoint = boundUps.length;
			const appointed = await rt.appointManager("mid", "m2");
			assert(appointed.ok, `补任应成功：${appointed.message}`);
			assert(loadTeam(paths).departments.find((d) => d.name === "mid").manager === "m2", "mid 部长应为 m2");
			// w2/c2 的直属上级本来就一直是 m2（m2 只是本人换了部门），不应因这次变更重连；见下方 afterAppoint 断言。
			assert(latestUp("c1") === "m2", `补任填上空缺 mid 后隔级子部长 c1 的上级绑定应刷新为 m2，实际 ${latestUp("c1")}`);
			assert(latestUp("w3") === "m2", `补任填上空缺 mid 后空缺 src 下 w3 的上级绑定应刷新为 m2，实际 ${latestUp("w3")}`);
			const afterAppoint = boundUps.slice(beforeAppoint).map((entry) => entry.name);
			assert(!afterAppoint.includes("w2"), "w2 的直属上级仍为 m2，不应重连");
			assert(!afterAppoint.includes("c2"), "c2 的直属上级仍为 m2，不应重连");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门：解散有成员的父部门时，上挂子部门的部长与普通成员绑定跟随", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-dissolve-bind-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mp", codename: "父部长", role: "manager", department: "p" },
			{ name: "wp", codename: "父成员", role: "worker", department: "p" },
			{ name: "mc", codename: "子部长", role: "manager", department: "c" },
			{ name: "wc", codename: "子成员", role: "worker", department: "c" },
			{ name: "wv", codename: "空缺子部门成员", role: "worker", department: "v" },
		]);
		team.departments = [
			{ name: "p", manager: "mp", members: ["mp", "wp"] },
			{ name: "c", parent: "p", manager: "mc", members: ["mc", "wc"] },
			{ name: "v", parent: "p", manager: "", members: ["wv"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound = [];
		const originalBindRole = rt.pool.bindRole.bind(rt.pool);
		rt.pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up, parentDepartment: identity?.parentDepartment });
			originalBindRole(name, role, prompt, identity);
		};
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		const latest = (name) => bound.filter((entry) => entry.name === name).at(-1);
		try {
			const beforeDissolve = bound.length;
			const dissolved = await rt.suspendDepartment("p", "父部解散绑定回归");
			assert(dissolved.ok, `解散应成功：${dissolved.message}`);
			const after = loadTeam(paths);
			assert(!after.departments.some((dept) => dept.name === "p"), "父部门 p 应已解散");
			assert(after.departments.find((dept) => dept.name === "c")?.parent === undefined, "子部门 c 应上挂到一级");
			assert(after.departments.find((dept) => dept.name === "v")?.parent === undefined, "子部门 v 应上挂到一级");

			// 空缺子部门的普通成员 wv：up 由父部长 mp 变为 boss，parentDepartment 由 p 变为空。
			assert(latest("wv")?.up === "boss", `解散后 wv 的上级绑定应为 boss，实际 ${JSON.stringify(latest("wv"))}`);
			assert(latest("wv")?.parentDepartment === "", `解散后 wv 的父级绑定应为空，实际 ${JSON.stringify(latest("wv"))}`);
			// 有部长的子部门 mc：up 由 mp 变为 boss，parentDepartment 由 p 变为空。
			assert(latest("mc")?.up === "boss", `解散后子部长 mc 的上级绑定应为 boss，实际 ${JSON.stringify(latest("mc"))}`);
			assert(latest("mc")?.parentDepartment === "", `解散后子部长 mc 的父级绑定应为空，实际 ${JSON.stringify(latest("mc"))}`);
			// wc 的直属上级始终是 mc，但父部门由 p 变为一级，也必须刷新 parentDepartment 闭包。
			const wcRebound = bound.slice(beforeDissolve).filter((entry) => entry.name === "wc").at(-1);
			assert(wcRebound?.up === "mc", `wc 的上级应保持 mc，实际 ${JSON.stringify(wcRebound)}`);
			assert(wcRebound?.parentDepartment === "", `wc 的父部门应刷新为空，实际 ${JSON.stringify(wcRebound)}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门：解散空父部门仍刷新上挂子部门的 parentDepartment 绑定", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-empty-dissolve-bind-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mc", codename: "子部长", role: "manager", department: "c" },
			{ name: "wc", codename: "子成员", role: "worker", department: "c" },
			{ name: "wv", codename: "空缺子部门成员", role: "worker", department: "v" },
		]);
		team.departments = [
			{ name: "e", manager: "", members: [] },
			{ name: "c", parent: "e", manager: "mc", members: ["mc", "wc"] },
			{ name: "v", parent: "e", manager: "", members: ["wv"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound = [];
		const originalBindRole = rt.pool.bindRole.bind(rt.pool);
		rt.pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up, parentDepartment: identity?.parentDepartment });
			originalBindRole(name, role, prompt, identity);
		};
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		const latest = (name) => bound.filter((entry) => entry.name === name).at(-1);
		try {
			const beforeDissolve = bound.length;
			const dissolved = await rt.suspendDepartment("e");
			assert(dissolved.ok, `解散空父部门应成功：${dissolved.message}`);
			const after = loadTeam(paths);
			assert(!after.departments.some((dept) => dept.name === "e"), "空父部门 e 应已解散");
			assert(after.departments.find((dept) => dept.name === "c")?.parent === undefined, "子部门 c 应上挂到一级");
			assert(after.departments.find((dept) => dept.name === "v")?.parent === undefined, "子部门 v 应上挂到一级");
			for (const name of ["mc", "wc", "wv"]) {
				const rebound = bound.slice(beforeDissolve).filter((entry) => entry.name === name).at(-1);
				assert(rebound?.parentDepartment === "", `解散空父部门后 ${name} 的 parentDepartment 应刷新为空，实际 ${JSON.stringify(rebound)}`);
			}
			assert(latest("wc")?.up === "mc", `wc 的上级应保持 mc，实际 ${JSON.stringify(latest("wc"))}`);
			assert(latest("wv")?.up === "boss", `wv 的上级应保持 boss，实际 ${JSON.stringify(latest("wv"))}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门：召回原部长后留守成员（含空缺子部门普通成员）绑定跟随", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-recall-bind-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "原部长", role: "manager", department: "d" },
			{ name: "w1", codename: "留守一", role: "worker", department: "d" },
			{ name: "w2", codename: "留守二", role: "worker", department: "c" },
		]);
		team.departments = [
			{ name: "d", manager: "m1", members: ["m1", "w1"] },
			{ name: "c", parent: "d", manager: "", members: ["w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const bound = [];
		const originalBindRole = rt.pool.bindRole.bind(rt.pool);
		rt.pool.bindRole = (name, role, prompt, identity) => {
			bound.push({ name, up: identity?.up });
			originalBindRole(name, role, prompt, identity);
		};
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		const latestUp = (name) => bound.filter((entry) => entry.name === name).at(-1)?.up;
		try {
			const fired = await rt.fire(["m1"]);
			assert(fired.ok, `fire 应成功：${fired.message}`);
			assert(latestUp("w1") === "boss", `部长暂离后 w1 应绑 boss，实际 ${latestUp("w1")}`);
			assert(latestUp("w2") === "boss", `部长暂离后空缺子部门 w2 应绑 boss，实际 ${latestUp("w2")}`);

			const recalled = await rt.recall("m1");
			assert(recalled.ok, `召回应成功：${recalled.message}`);
			assert(latestUp("w1") === "m1", `召回原部长后 w1 应改绑 m1，实际 ${latestUp("w1")}`);
			assert(latestUp("w2") === "m1", `召回原部长后空缺子部门 w2 应改绑 m1，实际 ${latestUp("w2")}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("scoped-board 工具与权限：部长读写本部门看板、上级只读查看直属子部门看板、越权与跨部写被拒", async () => {
	const { ROLE_TOOLS } = await load("rack/rack-protocol.js");
	const { createBoardTool } = await load("tools/boss/board.js");
	const { createMemberTools } = await load("tools/member/index.js");
	assert(ROLE_TOOLS.manager.includes("board"), "manager 应拥有 board 工具");
	for (const role of ["worker", "reviewer", "planner"]) {
		assert(!ROLE_TOOLS[role].includes("board"), `${role} 不应拥有 board 工具`);
	}

	const dir = mkdtempSync(join(tmpdir(), "steward-board-tool-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "m_qa", codename: "沈砚", role: "manager", department: "质量部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2"] },
			{ name: "质量部", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		const replies = [];
		rt.delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor.name, text });
		};
		try {
			// 1) 成员工具前端拦截跨部写，合法读写发出 board 事件
			const emitted = [];
			const [m1BoardTool] = createMemberTools(["board"], 1, "manager", "研发部", (ev) => {
				emitted.push(ev);
				return true;
			}, () => {});
			const badWrite = await m1BoardTool.execute("b-bad", { department: "前端组", content: "越权篡改" });
			assert(badWrite.isError && emitted.length === 0, "部长传其他部门同时写 content 应在工具层直接拒绝");

			const okWrite = await m1BoardTool.execute("b-1", { content: "# 研发目标\n按期交付" });
			assert(!okWrite.isError && emitted.length === 1 && emitted[0].kind === "board", "部长写本部门看板应产出 board 事件");
			await rt.delivery.handleMemberBoard({ name: "m1", generation: 1 }, emitted[0]);
			assert(rt.readDepartmentBoard("研发部").includes("按期交付"), "handleMemberBoard 应落盘本部门看板");
			assert(replies.at(-1)?.text.includes("已更新「研发部」部门看板"), `应回复写入成功：${replies.at(-1)?.text}`);

			// 2) L2 部长写自己子部门看板，L1 父部长可只读查看，兄弟部长（质量部）无权查看
			await rt.delivery.handleMemberBoard({ name: "m2", generation: 1 }, { kind: "board", requestId: "r-m2", generation: 1, content: "# 前端排期\nUI 组件" });
			await rt.delivery.handleMemberBoard({ name: "m1", generation: 1 }, { kind: "board", requestId: "r-read-child", generation: 1, department: "前端组" });
			assert(replies.at(-1)?.text.includes("UI 组件"), `父部长应能只读查看直属子部门看板：${replies.at(-1)?.text}`);

			await rt.delivery.handleMemberBoard({ name: "m_qa", generation: 1 }, { kind: "board", requestId: "r-qa-read", generation: 1, department: "研发部" });
			assert(replies.at(-1)?.text.includes("拒绝"), `兄弟部长不应查看外部门看板：${replies.at(-1)?.text}`);

			// 3) Boss 可只读查看一级部门看板，拒绝写部门看板，拒绝越级查看非空缺二级子部门看板
			const bossBoardTool = createBoardTool(() => rt);
			const bossReadL1 = await bossBoardTool.execute("boss-r1", { department: "研发部" }, undefined, undefined, {});
			assert(!bossReadL1.isError && bossReadL1.content[0].text.includes("按期交付"), `boss 应能只读查看直属一级部门看板：${bossReadL1.content[0].text}`);

			const bossWriteL1 = await bossBoardTool.execute("boss-w1", { department: "研发部", content: "越权覆盖" }, undefined, undefined, {});
			assert(bossWriteL1.isError, "boss 不应直接改写部门看板");
			assert(
				bossWriteL1.content[0].text.includes("不能同时传 content"),
				`同时传 department 与 content 应直接报参数互斥，而不是「看板应由该部门部长维护」这种权限文案：${bossWriteL1.content[0].text}`,
			);

			const bossReadL2 = await bossBoardTool.execute("boss-r2", { department: "前端组" }, undefined, undefined, {});
			assert(bossReadL2.isError && bossReadL2.content[0].text.includes("子部门"), `boss 不应越级查看在任二级子部门看板：${bossReadL2.content[0].text}`);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("dept(dissolve)：仅允许解散无成员、无子部门、无积压交接且无未合入改动的空壳部门（空部门工作树自动清理）", async () => {
	const { execFileSync } = await import("node:child_process");
	const { existsSync } = await import("node:fs");
	const { createDeptTool } = await load("tools/boss/dept.js");
	const { createMemberTools } = await load("tools/member/index.js");
	const { push: pushHandover, acknowledgeHandover } = await load("workflow/handover.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-dept-dissolve-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "init\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "m_qa", codename: "沈砚", role: "manager", department: "质量部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2"] },
			{ name: "质量部", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		const replies = [];
		rt.delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor.name, text });
		};
		try {
			const bossDeptTool = createDeptTool(() => rt);

			// 1) 仍有在岗成员时拒绝解散并提示 dept move 或 /steward dept suspend
			const hasMember = await bossDeptTool.execute("d-1", { action: "dissolve", department: "质量部" }, undefined, undefined, {});
			assert(
				hasMember.isError && hasMember.content[0].text.includes("在岗成员") && hasMember.content[0].text.includes("dept suspend"),
				`有在岗成员时必须拒绝解散：${hasMember.content[0].text}`,
			);

			// 2) 将 m2 调回父部门使「前端组」变空，但父部门「研发部」（把 m1 也临时调直属后）仍有子部门时仍拒绝解散父部门
			await rt.moveMembers("研发部", ["m2"]);
			await rt.moveMembers("", ["m1", "m2"]);
			const hasChild = await bossDeptTool.execute("d-2", { action: "dissolve", department: "研发部" }, undefined, undefined, {});
			assert(
				hasChild.isError && hasChild.content[0].text.includes("子部门"),
				`仍有下属子部门时必须拒绝解散：${hasChild.content[0].text}`,
			);
			// 把 m1 放回研发部任部长，验证部长解散直属空子部门
			await rt.moveMembers("研发部", ["m1"]);
			await rt.appointManager("研发部", "m1");

			// 3) handover.json 有积压交接消息时拒绝解散
			const savedHo = pushHandover(paths, "前端组", { kind: "report", from: "w_old", to: "m2", text: "遗留报告" });
			const hasHandover = await bossDeptTool.execute("d-3", { action: "dissolve", department: "前端组" }, undefined, undefined, {});
			assert(
				hasHandover.isError && hasHandover.content[0].text.includes("未投递交接消息"),
				`存在积压交接消息时必须拒绝解散：${hasHandover.content[0].text}`,
			);
			acknowledgeHandover(paths, "前端组", savedHo.id);

			// 4) 关联部门主分支 worktree 有未提交改动时拒绝解散；清理干净后由父部长用 dept(dissolve) 成功解散并自动删空部门 worktree
			const ensured = rt.ensureDepartmentWorktree("前端组", { owner: "m1" });
			assert(ensured.ok && existsSync(ensured.record.path), "应能建立前端组部门工作树");
			writeFileSync(join(ensured.record.path, "dirty.txt"), "unmerged\n", "utf8");
			const dirtyWt = await bossDeptTool.execute("d-4", { action: "dissolve", department: "前端组" }, undefined, undefined, {});
			assert(
				dirtyWt.isError && dirtyWt.content[0].text.includes("未合入内容"),
				`部门工作树有未合入改动时必须拒绝解散：${dirtyWt.content[0].text}`,
			);
			rmSync(join(ensured.record.path, "dirty.txt"), { force: true });

			// 兄弟部长无权解散研发部下的前端组；研发部部长 m1 可解散空直属子部门前端组
			const emitted = [];
			const [qaDeptTool] = createMemberTools(["dept"], 1, "manager", "质量部", (ev) => { emitted.push(ev); return true; }, () => {});
			await qaDeptTool.execute("m-bad", { action: "dissolve", department: "前端组" });
			await rt.delivery.handleMemberDept({ name: "m_qa", generation: 1 }, emitted.at(-1));
			assert(replies.at(-1)?.text.includes("无权操作"), `兄弟部长解散他人子部门必须被拒：${replies.at(-1)?.text}`);

			rt.writeDepartmentBoard("前端组", "# 历史看板");
			const [m1DeptTool] = createMemberTools(["dept"], 1, "manager", "研发部", (ev) => { emitted.push(ev); return true; }, () => {});
			await m1DeptTool.execute("m-ok", { action: "dissolve", department: "前端组" });
			await rt.delivery.handleMemberDept({ name: "m1", generation: 1 }, emitted.at(-1));
			assert(
				replies.at(-1)?.text.includes("已解散空部门「前端组」") && replies.at(-1)?.text.includes("已自动清理空部门工作树"),
				`父部长应能解散空直属子部门并自动清理空部门工作树：${replies.at(-1)?.text}`,
			);
			assert(!existsSync(ensured.record.path), "空部门工作树目录应已自动删除");
			assert(!rt.team.departments.some((d) => d.name === "前端组"), "花名册应已移除前端组");
			assert(rt.readDepartmentBoard("前端组") === "", "已解散部门的看板应同步清理");
			assert(Boolean(loadTeam(paths).dissolvedDep?.["前端组"]), "team.json 应记录 dissolvedDep 防并发复活");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("Boss 直属指挥门禁与空缺自动展开：拦截绕过在任部长越级 create_task/talk，支持 overrideManager 与部长空缺自动接管", async () => {
	const { createCreateTaskTool } = await load("tools/boss/create-task.js");
	const { createTalkTool: createBossTalkTool } = await load("tools/boss/talk.js");
	const { buildStewardState } = await load("workflow/inject.js");

	const dir = mkdtempSync(join(tmpdir(), "steward-boss-direct-gate-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "direct1", codename: "小直", role: "worker", department: "" },
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "小陆", role: "worker", department: "研发部" },
			{ name: "m2", codename: "陈屿", role: "manager", department: "缓存组" },
			{ name: "w2", codename: "阿岩", role: "worker", department: "缓存组" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "缓存组", parent: "研发部", manager: "m2", members: ["m2", "w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.runTask = async () => ({ status: "done", text: "ok" });
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		try {
			const bossCreate = createCreateTaskTool(() => rt);
			const bossTalk = createBossTalkTool(() => rt);
			const ctx = { cwd: dir };

			// 1) 直属成员与一级在任部长正常放行
			const rootRes = await bossCreate.execute("c-root", { target: "boss", goal: "统筹架构修复" }, undefined, undefined, ctx);
			assert(!rootRes.isError, `建根任务应放行：${JSON.stringify(rootRes)}`);
			const dRes = await bossCreate.execute("c-direct", { target: "小直", goal: "查一行配置" }, undefined, undefined, ctx);
			assert(!dRes.isError && dRes.details?.status === "accepted", `派给无部门直属成员应放行：${JSON.stringify(dRes)}`);
			const m1Res = await bossCreate.execute("c-m1", { target: "林舟", goal: "负责研发部改造" }, undefined, undefined, ctx);
			assert(!m1Res.isError && m1Res.details?.status === "accepted", `派给一级在任部长应放行：${JSON.stringify(m1Res)}`);

			// 2) 绕过一级在任部长林舟直接派给研发部员工小陆或二级子部长陈屿 → 默认硬拦并指路林舟(m1)
			const blockW1 = await bossCreate.execute("c-w1", { target: "小陆", goal: "越级派活" }, undefined, undefined, ctx);
			assert(
				blockW1.isError && blockW1.details?.status === "blocked" && blockW1.content[0].text.includes("林舟(m1)"),
				`绕过在任部长派单给部门员工必须拦截并指路林舟(m1)：${JSON.stringify(blockW1)}`,
			);
			const blockM2 = await bossCreate.execute("c-m2", { target: "陈屿", goal: "越级派子部" }, undefined, undefined, ctx);
			assert(
				blockM2.isError && blockM2.details?.status === "blocked" && blockM2.content[0].text.includes("林舟(m1)"),
				`绕过一级在任部长派单给二级子部长必须拦截并指路林舟(m1)：${JSON.stringify(blockM2)}`,
			);
			const blockTalkW1 = await bossTalk.execute("t-w1", { target: "小陆", text: "越级对话" }, undefined, undefined, ctx);
			assert(
				blockTalkW1.isError && blockTalkW1.details?.status === "blocked" && blockTalkW1.content[0].text.includes("林舟(m1)"),
				`绕过在任部长直接 talk 部门员工必须拦截：${JSON.stringify(blockTalkW1)}`,
			);

			// 3) 显式声明 overrideManager: true 时允许紧急越级介入
			const overrideOk = await bossTalk.execute("t-override", { target: "小陆", text: "紧急止损通知", overrideManager: true }, undefined, undefined, ctx);
			assert(!overrideOk.isError && overrideOk.details?.status === "sent", `显式 overrideManager:true 应放行紧急越级：${JSON.stringify(overrideOk)}`);

			// 4) 一级部长林舟调离导致「研发部」部长空缺后：[TEAM] 自动展开研发部成员，且 Boss 可免 override 直管小陆与陈屿，但仍不可越过在任陈屿直管阿岩
			await rt.settlePending(3000);
			await rt.moveMembers("", ["m1"]);
			const vacantState = buildStewardState({ team: rt.reload(), statuses: [], task: "空缺接管" }).state;
			assert(
				vacantState.includes("研发部下级（部长空缺，暂归直管）") &&
					vacantState.includes("小陆(worker)") &&
					vacantState.includes("陈屿(manager)/缓存组") &&
					!vacantState.includes("阿岩"),
				`部长空缺时 [TEAM] 应自动展开空缺部门成员、但仍折叠有在任子部长的缓存组员工：\n${vacantState}`,
			);
			const actingW1 = await bossCreate.execute("c-vac-w1", { target: "小陆", goal: "空缺期直管派单" }, undefined, undefined, ctx);
			const actingM2 = await bossCreate.execute("c-vac-m2", { target: "陈屿", goal: "空缺期直管子部长" }, undefined, undefined, ctx);
			assert(!actingW1.isError && !actingM2.isError, "一级部长空缺期间 Boss 应自动接管其直属员工与二级子部长");

			const stillBlockedLeaf = await bossCreate.execute("c-vac-w2", { target: "阿岩", goal: "越过陈屿派单" }, undefined, undefined, ctx);
			assert(
				stillBlockedLeaf.isError && stillBlockedLeaf.content[0].text.includes("陈屿(m2)"),
				`二级子部长陈屿仍在任时，Boss 仍不得越过陈屿直派阿岩：${JSON.stringify(stillBlockedLeaf)}`,
			);
			await rt.settlePending(3000);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("用量归集：成员任务执行中调离部门，结单指标不再归到旧部门", async () => {
	const { StewardRuntime, freshProject, hireMembers, loadTeam, saveTeam } = await import("./lib/context.mjs");
	const { dir, paths } = freshProject("usage-dept-move");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "乙一", role: "worker", department: "eng" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	try {
		// 真实时序：任务激活时用量桶按旧部门 eng 快照；执行中成员被调为直属（部门 ""），结单必须按新归属记账。
		runtime.pool.say = async () => {};
		runtime.pool.runTask = async () => {
			const moved = await runtime.moveMembers("", ["w1"]);
			assert(moved.ok && moved.moved?.includes("w1"), `执行中调动应成功：${JSON.stringify(moved)}`);
			for (const handler of runtime.pool.eventHandlers) {
				handler("w1", {
					kind: "usage",
					generation: 1,
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
					cost: 0.001,
				});
			}
			return { status: "done", text: "完工" };
		};
		await runtime.executeTask("t-usage-move", "w1", "测归集", `${paths.reports}/t-usage-move.md`);
		const rec = runtime.taskMetrics().find((m) => m.taskId === "t-usage-move");
		assert(rec, `应写入指标：${JSON.stringify(runtime.taskMetrics())}`);
		assert(rec.department === "", `调为直属后结单指标应归直属（旧部门 eng 的桶必须已迁移）：${JSON.stringify(rec)}`);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门解散：部门看板不可读时不得将告警文本存入召回快照，且保留原占位文件", async () => {
	const { existsSync, mkdirSync } = await import("node:fs");
	const { departmentBoardFile } = await load("project/paths.js");
	const { takeDepartmentBoardSnapshot } = await load("workflow/suspend.js");
	const { dir, paths } = freshProject("dept-dissolve-unreadable-board");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "甲一", role: "manager", department: "eng" },
		{ name: "w1", codename: "乙一", role: "worker", department: "eng" },
	]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);
	const boardPath = departmentBoardFile(paths, "eng");
	mkdirSync(boardPath, { recursive: true });
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	try {
		const res = await rt.suspendDepartment("eng", "测试不可读看板解散");
		assert(res.ok, `解散应成功：${JSON.stringify(res)}`);
		assert(res.message.includes("不可读"), `解散回执应显式告警看板不可读：${res.message}`);
		assert(existsSync(boardPath), "不可读占位路径不得在解散时被静默删除");
		const snapshot = takeDepartmentBoardSnapshot(paths, "eng", Date.now());
		assert(snapshot === undefined, `不可读告警文本不得被保存为部门看板召回快照：${JSON.stringify(snapshot)}`);
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("建部与调入工单过户：Boss/部长建部与 move 均自动移交调入成员未结单工单给目标部长收口", async () => {
	const { readHandover, loadHandover } = await load("workflow/handover.js");
	const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
	const { dir, paths } = freshProject("dept-create-transfer-tasks");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿诚", role: "worker" },
		{ name: "w1", codename: "阿宁", role: "worker" },
		{ name: "w2", codename: "阿澄", role: "worker" },
		{ name: "m2", codename: "阿明", role: "worker" },
		{ name: "w3", codename: "阿飞", role: "worker" },
		{ name: "q1", codename: "阿岚", role: "worker" },
		{ name: "w4", codename: "阿光", role: "worker" },
	]);
	saveTeam(paths, team);

	const bossDeliveries = [];
	const notices = new Map();
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => bossDeliveries.push(text) });
	rt.start();
	const recordSay = async (name, text) => {
		const list = notices.get(name) ?? [];
		list.push(text);
		notices.set(name, list);
	};
	rt.pool.say = recordSay;
	rt.pool.insert = async (name, text) => {
		await recordSay(name, text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.rebind = async () => {};
	try {
		// 1) 预置多条未结单工单：
		//    - t-m1-own: boss -> m1 (新部长本人名下工单，绝不过户给自己)
		//    - t-w1-act: boss -> w1 (active，含内存 pending + waitBarrier + 用量桶，应过户给 m1)
		//    - t-w2-rev: boss -> w2 (pending_review，应过户给 m1 并带待验收提示)
		//    - t-w1-usr: user -> w1 (/steward focus 用户直派，不得劫持)
		//    - t-w4-move: boss -> w4 (稍后测试两步 create + move 过户给 q1)
		const now = Date.now();
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m1-own", {
				taskId: "t-m1-own",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "m1 自己的任务",
				state: "active",
				reportPath: `${paths.reports}/t-m1-own.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w1-act", {
				taskId: "t-w1-act",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w1 进行中的任务",
				state: "active",
				reportPath: `${paths.reports}/t-w1-act.md`,
				createdAt: now,
				generation: 1,
				run: { sender: "boss", generation: 1, acceptedAt: now },
			});
			tasks.set("t-w2-rev", {
				taskId: "t-w2-rev",
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w2 待验收的任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-w2-rev.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w1-usr", {
				taskId: "t-w1-usr",
				target: "w1",
				assigner: "user",
				assignerLabel: "你",
				text: "用户直派任务",
				state: "active",
				reportPath: `${paths.reports}/t-w1-usr.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w4-move", {
				taskId: "t-w4-move",
				target: "w4",
				assigner: "boss",
				assignerLabel: "boss",
				text: "w4 待两步移交的任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-w4-move.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });
		rt.pending.set("t-w1-act", {
			taskId: "t-w1-act",
			target: "w1",
			text: "w1 进行中的任务",
			reportPath: `${paths.reports}/t-w1-act.md`,
			assigner: "boss",
			sender: "boss",
			generation: 1,
			acceptedAt: now,
			cancellation: new AbortController(),
		});
		// 模拟 Boss 正挂着等待 t-w1-act 的汇聚屏障，以及 w1/m1 在途用量桶
		rt.waitBarriers.arm("boss", ["t-w1-act"]);
		const zeroSnap = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
		rt.usageTracker.activatePrimary("t-m1-own", { member: "m1", generation: 1, role: "worker", department: "", worktree: false, startedAt: now }, zeroSnap);
		rt.usageTracker.activatePrimary("t-w1-act", { member: "w1", generation: 1, role: "worker", department: "", worktree: false, startedAt: now }, zeroSnap);

		const created = await rt.createDepartment("研发部", "m1", { members: ["w1", "w2", "m2", "w3"] });
		assert(created.ok, `Boss 建部应成功：${created.message}`);
		assert(
			created.message.includes("t-w1-act") && created.message.includes("t-w2-rev"),
			`建部回执应列出移交工单：${created.message}`,
		);
		assert(!created.message.includes("t-m1-own") && !created.message.includes("t-w1-usr"), `不应误移交部长自单或用户直派单：${created.message}`);

		// 核对账本与内存 pending
		assert(rt.assignedTasks.get("t-m1-own")?.assigner === "boss", "新部长本人名下旧单仍由 boss 验收");
		assert(rt.assignedTasks.get("t-w1-usr")?.assigner === "user", "用户直派工单不被劫持");
		assert(
			rt.assignedTasks.get("t-w1-act")?.assigner === "m1" && rt.assignedTasks.get("t-w1-act")?.assignerDepartment === "研发部",
			`t-w1-act 应过户给 m1/研发部：${JSON.stringify(rt.assignedTasks.get("t-w1-act"))}`,
		);
		assert(
			rt.assignedTasks.get("t-w1-act")?.run?.sender === "阿诚",
			`t-w1-act run.sender 应同步为新部长代号：${JSON.stringify(rt.assignedTasks.get("t-w1-act")?.run)}`,
		);
		assert(
			rt.pending.get("t-w1-act")?.assigner === "m1" && rt.pending.get("t-w1-act")?.assignerDepartment === "研发部",
			`内存 pending 应同步重绑到 m1/研发部：${JSON.stringify(rt.pending.get("t-w1-act"))}`,
		);
		assert(
			rt.assignedTasks.get("t-w2-rev")?.assigner === "m1" && rt.assignedTasks.get("t-w2-rev")?.assignerDepartment === "研发部",
			`t-w2-rev 应过户给 m1/研发部`,
		);
		assert(!rt.waitBarriers.has("boss"), "t-w1-act 移交后，boss 等待该单的屏障应自动结算不再死等");

		// 核对用量桶部门迁移（Bug A）
		const settledM1 = rt.usageTracker.consumeTask("m1", 1, "t-m1-own", zeroSnap);
		const settledW1 = rt.usageTracker.consumeTask("w1", 1, "t-w1-act", zeroSnap);
		assert(settledM1?.meta.department === "研发部", `新部长用量桶应迁移到研发部：${JSON.stringify(settledM1)}`);
		assert(settledW1?.meta.department === "研发部", `调入成员用量桶应迁移到研发部：${JSON.stringify(settledW1)}`);

		// 核对通知文案：m1 收到移交工单（含待验收标记），w1 收到汇报对象变更通知
		const m1Notices = (notices.get("m1") ?? []).join("\n");
		const w1Notices = (notices.get("w1") ?? []).join("\n");
		assert(
			m1Notices.includes("t-w1-act") && m1Notices.includes("t-w2-rev(待验收)"),
			`新部长通知应列出接管的工单与待验收状态：${m1Notices}`,
		);
		assert(w1Notices.includes("t-w1-act") && w1Notices.includes("阿诚"), `调入成员通知应提示原工单改向新部长汇报：${w1Notices}`);

		// 核对新部长 m1 可查看并结单已移交工单，且 w1 交卷回执路由到 m1 而非 boss
		const m1View = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-w2-rev");
		assert(m1View.includes("[TASK t-w2-rev]") && m1View.includes("负责人：w2"), `新部长应能 get_task 查看移交单：${m1View}`);
		const finishByNewMgr = await rt.finishTask("m1", "t-w2-rev", { outcome: "done", summary: "新部长验收通过" });
		assert(finishByNewMgr.ok, `新部长应可直接 finish_task 结单移交单：${finishByNewMgr.message}`);

		const bossCountBeforeReport = bossDeliveries.length;
		const m1NoticeBeforeReport = (notices.get("m1") ?? []).length;
		rt.delivery.deliverReport(rt.team.members.w1, { kind: "done", taskId: "t-w1-act", text: "w1 完工交卷" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert(bossDeliveries.length === bossCountBeforeReport, `移交后 w1 交卷不应再回给 boss：${JSON.stringify(bossDeliveries)}`);
		const m1AfterReport = (notices.get("m1") ?? []).slice(m1NoticeBeforeReport).join("\n");
		assert(m1AfterReport.includes("t-w1-act") && m1AfterReport.includes("w1 完工交卷"), `w1 交卷应路由给新部长 m1：${m1AfterReport}`);

		// 2) 一级部长 m1 建子部门「前端组」（部长 m2，调入 w3），m1 派给 w3 的工单应过户给 m2，m2 自己的工单仍归 m1
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m2-own", {
				taskId: "t-m2-own",
				target: "m2",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "m2 自己的一级部门任务",
				state: "active",
				reportPath: `${paths.reports}/t-m2-own.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-w3-sub", {
				taskId: "t-w3-sub",
				target: "w3",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "w3 一级部门任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-w3-sub.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const subCreated = await rt.createDepartment("前端组", "m2", { parent: "研发部", members: ["w3"], actor: "m1" });
		assert(subCreated.ok, `一级部长建子部门应成功：${subCreated.message}`);
		assert(rt.assignedTasks.get("t-m2-own")?.assigner === "m1", "子部长本人名下旧单仍由一级部长验收");
		assert(
			rt.assignedTasks.get("t-w3-sub")?.assigner === "m2" && rt.assignedTasks.get("t-w3-sub")?.assignerDepartment === "前端组",
			`w3 工单应过户给子部长 m2/前端组：${JSON.stringify(rt.assignedTasks.get("t-w3-sub"))}`,
		);
		const finishBySubMgr = await rt.finishTask("m2", "t-w3-sub", { outcome: "done", summary: "子部长验收通过" });
		assert(finishBySubMgr.ok, `子部长应可直接结单移交单：${finishBySubMgr.message}`);

		// 3) 两步建部（先 create 无 members，再 move）也应将 Boss 派给 w4 的工单过户给 q1
		const qaCreated = await rt.createDepartment("质量部", "q1");
		assert(qaCreated.ok, `建质量部应成功：${qaCreated.message}`);
		const q1NoticeBeforeMove = (notices.get("q1") ?? []).length;
		const movedW4 = await rt.moveMembers("质量部", ["w4"]);
		assert(movedW4.ok && movedW4.message.includes("t-w4-move"), `move 调入后应移交工单给目标部长：${movedW4.message}`);
		assert(
			rt.assignedTasks.get("t-w4-move")?.assigner === "q1" && rt.assignedTasks.get("t-w4-move")?.assignerDepartment === "质量部",
			`t-w4-move 应过户给 q1/质量部`,
		);
		const q1MoveNotice = (notices.get("q1") ?? []).slice(q1NoticeBeforeMove).join("\n");
		assert(q1MoveNotice.includes("t-w4-move(待验收)"), `目标部长 q1 应收到移交工单通知：${q1MoveNotice}`);
		assert((await rt.finishTask("q1", "t-w4-move", { outcome: "done" })).ok, "q1 应能结单 t-w4-move");

		// 4) 抽走原部门部长建新部（Bug B）：旧部门交接簿应登记空缺且排空旧部门缓冲；随原部长同迁下属的原单更新 assignerDepartment
		rt.followUpBatcher.enqueue("q1", {
			kind: "receipt",
			from: "qa-legacy",
			department: "质量部",
			taskId: "t-qa-leftover",
			text: "质量部旧回执",
		});
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-q1-follow", {
				taskId: "t-q1-follow",
				target: "w4",
				assigner: "q1",
				assignerLabel: "阿岚",
				assignerDepartment: "质量部",
				assignerGeneration: 1,
				text: "随 q1 一并迁入新部的工单",
				state: "active",
				reportPath: `${paths.reports}/t-q1-follow.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const migrated = await rt.createDepartment("平台质量部", "q1", { members: ["w4"] });
		assert(migrated.ok, `抽走原部长建新部应成功：${migrated.message}`);
		assert(
			rt.assignedTasks.get("t-q1-follow")?.assignerDepartment === "平台质量部",
			`随原部长同迁下属的原单 assignerDepartment 应同步更新为新部门：${JSON.stringify(rt.assignedTasks.get("t-q1-follow"))}`,
		);
		const qaHandover = readHandover(paths, "质量部");
		assert(
			qaHandover.some((item) => item.taskId === "t-qa-leftover"),
			`抽走原部长建新部时，旧部门未投出的缓冲回执应落入旧部门交接簿：${JSON.stringify(qaHandover)}`,
		);
		const book = loadHandover(paths);
		assert(
			typeof book.departments?.["质量部"]?.vacated?.q1 === "number",
			`抽走原部长建新部时，旧部门应在交接簿登记空缺：${JSON.stringify(book.departments?.["质量部"])}`,
		);
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
