import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import * as teamModule from "../../src/team/team.ts";
import { ensureDirs, fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { upOf as upOfLike } from "../../src/prompts/roles.ts";
import * as __load0 from "../../src/workflow/suspend.ts";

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

it("暂离：解雇会停活、归档现场并给出归档路径与召回窗口", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborts.push(name);
	};
	// Pretend there is still one open task in hand (the archive writes it down).
	runtime.pool.runTask = async () => new Promise(() => {}); // Hang it: simulate being suspended while running
	void runtime.talk("w1", "把 README 改完");
	await new Promise((r) => setTimeout(r, 20));
	const result = await runtime.fire(["w1"]);
	expect(result.ok, result.message).toBeTruthy();
	expect(aborts.includes("w1"), "解雇必须先 abort 在跑的活").toBeTruthy();
	expect(/on temporary leave/.test(result.message), result.message).toBeTruthy();
	const archivePath = /Archived: (.+)/.exec(result.message)?.[1]?.split(", ")[0];
	expect(archivePath && archivePath.length > 0, `消息里要有归档路径：${result.message}`).toBeTruthy();
	const text = readFileSync(archivePath!, "utf8");
	expect(text.includes("阿一"), "归档要写明是谁").toBeTruthy();
	expect(text.includes("Recall deadline"), "归档要写召回截止时间").toBeTruthy();
	expect(text.includes("把 README 改完"), `归档要记下当时手上的活：${text.slice(0, 400)}`).toBeTruthy();
	expect(readFileSync(archivePath!, "utf8").includes(paths.sessions.split("/").pop()!), "归档要记会话文件").toBeTruthy();
	// The temporary-leave record is kept, so recall is possible.
	expect(runtime.recalls().some((r) => r.name === "w1"), "暂离记录应可查").toBeTruthy();
	const recall = await runtime.recall("w1");
	expect(recall.ok, recall.message).toBeTruthy();
	expect(Object.keys(loadTeam(paths).members).includes("w1"), "召回后应回到花名册").toBeTruthy();
	expect(loadTeam(paths).members.w1!.sessionFile, "召回要恢复原会话文件").toBe(team.members.w1!.sessionFile);
	expect(loadTeam(paths).members.w1!.codename, "召回要恢复原代号").toBe("阿一");
	expect(!runtime.recalls().some((r) => r.name === "w1"), "召回后不再在暂离表里").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：30 分钟窗口按实际时间算，逾期自动离职且召回被拒", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-sus2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const member = team.members.w1!;
	// A temporary-leave record comes after "the person has left the roster": really fire first, then record the window.
	fireMembers(team, paths, ["w1"]);
	saveTeam(paths, team);
	const entry = teamModule.addRecall(team, member!, "fire", { now: 1_000_000, windowMs: 30 * 60 * 1000 });
	expect(entry.deadline, "截止点 = 暂离时刻 + 30 分钟").toBe(1_000_000 + 30 * 60 * 1000);
	// Recall still works at 25 minutes.
	expect(teamModule.recallsOf(team, 1_000_000 + 25 * 60 * 1000).length, "窗口内应可召回").toBe(1);
	// Expired at 31 minutes: leaves automatically.
	const expired = teamModule.expireRecalls(team, 1_000_000 + 31 * 60 * 1000);
	expect(expired.length === 1 && expired[0]!.name === "w1", "逾期应被清出暂离表").toBeTruthy();
	expect(teamModule.recallsOf(team, 1_000_000 + 31 * 60 * 1000).length, "过期后不可召回").toBe(0);
	expect(!team.members.w1, "逾期的人不该回到花名册").toBeTruthy();
	// Persist then read back: the window and deadline survive a restart (a different person is used to test since w1 is already archived as expired).
	hireMembers(team, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const w2 = loadTeam(paths).members.w2!;
	fireMembers(team, paths, ["w2"]);
	teamModule.addRecall(team, w2, "fire", { now: 2_000_000 });
	saveTeam(paths, team);
	const reloaded = loadTeam(paths);
	expect(reloaded.recalls!.length, "暂离表要落盘").toBe(1);
	expect(reloaded.recalls![0]!.name, "盘上应是 w2").toBe("w2");
	expect(reloaded.recalls![0]!.deadline, "截止点要原样保存").toBe(2_000_000 + 30 * 60 * 1000);
	// The expired w1 must not be brought back by the merge write.
	expect(!reloaded.recalls!.some((r) => r.name === "w1"), "过期归档的人不该重新出现在暂离表").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：在岗成员占用同代号时拒绝召回，盘面保持原样", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-dupcode-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	const snapshot = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, snapshot, "fire");
	// Disk state left behind by an older version that bypassed the new-hire check: someone with the same codename is already on duty (the new-hire side already blocks it, so the state is built directly here).
	team.members.w2 = { ...snapshot, name: "w2", generation: 1, sessionFile: join(paths.sessions, "w2.jsonl") };
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const denied = await runtime.recall("w1");
	expect(!denied.ok, "同代号冲突必须拒绝召回").toBeTruthy();
	expect(/is held by/.test(denied.message) && /w2/.test(denied.message), `回执要指名冲突者：${denied.message}`).toBeTruthy();
	expect(!loadTeam(paths).members.w1, "被拒时不得把 w1 写回盘面").toBeTruthy();
	expect(loadTeam(paths).members.w2?.codename, "在岗成员不受影响").toBe("阿一");
	expect(runtime.recalls().some((r) => r.name === "w1"), "被拒后暂离记录保留").toBeTruthy();
	// Recalling by codename hits the same temporary-leave record and must be refused just the same.
	const deniedByCode = await runtime.recall("阿一");
	expect(!deniedByCode.ok, "按代号召回同样要拒绝").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：解散中文部门整批暂离并返回归档路径，整部门召回恢复部长", async () => {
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
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const aborted: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborted.push(name);
	};
	const result = await runtime.suspendDepartment("研发", "项目转向");
	expect(result.ok, result.message).toBeTruthy();
	expect(aborted.includes("m1") && aborted.includes("w1"), "整部门都要停活").toBeTruthy();
	expect(!aborted.includes("w9"), "直属 boss 的人不该被牵连").toBeTruthy();
	expect(result.archive && existsSync(result.archive), `要返回归档路径：${result.message}`).toBeTruthy();
	const archiveText = readFileSync(result.archive!, "utf8");
	expect(archiveText.includes("阿管") && archiveText.includes("阿一"), "部门归档要列出成员").toBeTruthy();
	const after = loadTeam(paths);
	expect(!after.members.m1 && !after.members.w1, "整部门应离开花名册").toBeTruthy();
	expect(after.members.w9, "别的成员不受影响").toBeTruthy();
	expect(!after.departments.some((d) => d.name === "研发"), "部门本身也解散了").toBeTruthy();
	expect(runtime.recalls().filter((r) => r.department === "研发").length, "两人都进暂离表").toBe(2);
	const { departmentArchiveFile } = __load0;
	expect(departmentArchiveFile(paths, "研发", 0), "不同中文部门不能归档到同一文件").not.toBe(departmentArchiveFile(paths, "测试", 0));
	// Whole-department recall: the department is rebuilt and its manager restored.
	const recalled = await runtime.recall("研发", { department: true });
	expect(recalled.ok, recalled.message).toBeTruthy();
	const finalTeam = loadTeam(paths);
	expect(finalTeam.members.m1 && finalTeam.members.w1, "两人都回来").toBeTruthy();
	const restored = finalTeam.departments.find((d) => d.name === "研发")!;
	expect(restored, "部门要重建").toBeTruthy();
	expect(restored.manager, `原部长应补回，实际 ${restored.manager}`).toBe("m1");
	expect(restored.members.sort().join(","), `成员索引要恢复：${restored.members}`).toBe("m1,w1");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：部门解散后单独召回普通成员，成员直属 boss，不重建空部门", async () => {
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
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const dissolved = await runtime.suspendDepartment("docs", "项目转向");
	expect(dissolved.ok, dissolved.message).toBeTruthy();
	expect(!loadTeam(paths).departments.some((d) => d.name === "docs"), "解散后部门不该还在").toBeTruthy();
	// Recall the worker only: the original department is dissolved, so it should return to "directly under boss" instead of joining an empty department with no manager.
	const recalled = await runtime.recall("w1");
	expect(recalled.ok, recalled.message).toBeTruthy();
	expect(/now boss direct/.test(recalled.message), `要说明他失业归 boss 直属：${recalled.message}`).toBeTruthy();
	const after = loadTeam(paths);
	expect(after.members.w1, "人被召回").toBeTruthy();
	expect(after.members.w1!.department, `原部门已解散时应直属 boss，实际「${after.members.w1!.department}」`).toBe("");
	expect(!after.departments.some((d) => d.name === "docs"), "不该为一个普通成员重建空部门").toBeTruthy();
	expect(upOfLike(after, after.members.w1!), "汇报对象应是 boss").toBe("boss");
	// The conclusion must survive a restart: the merge write must not bring back the dissolved department or the old affiliation.
	const again = loadTeam(paths);
	expect(again.members.w1!.department === "" && !again.departments.some((d) => d.name === "docs"), "重启后仍是直属 boss").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：部长召回后自动收下空缺期间的交接，不用再点补任", async () => {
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
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const inserted: { name: string; text: string }[] = [];
	runtime.pool.insert = async (name, text) => {
		inserted.push({ name, text });
		return "";
	};
	// The manager leaves -> the worker's receipts land in the handover book (previously they were lost for good).
	await runtime.fire(["m1"]);
	runtime.deliverReceipt("m1", "[reply from 阿一] 改完了");
	const handoverFile = join(paths.root, "handover.json");
	expect(readFileSync(handoverFile, "utf8").includes("改完了"), "暂离期间回执应进交接本").toBeTruthy();
	// Recall the former manager: the post is restored and the backlog is handed over at the same time — no need to wait for boss to appoint one again.
	const recalled = await runtime.recall("m1");
	expect(recalled.ok, recalled.message).toBeTruthy();
	expect(recalled.message.includes("Handed over 1 item(s)."), `消息里要说已交接：${recalled.message}`).toBeTruthy();
	expect(inserted.some((m) => m.name === "m1" && /改完了/.test(m.text)), `交接要投给部长：${JSON.stringify(inserted)}`).toBeTruthy();
	expect(!readFileSync(handoverFile, "utf8").includes("改完了"), "交完即清，不能重复投递").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：召回只校验在岗硬上限（不重新走审批），超额直接拒", async () => {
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
	);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	await runtime.fire(["w2"]);
	// Pin the hard cap to 1: one person is on duty now, so recalling a second must be refused.
	runtime.config.maxTeamSize = 1;
	const denied = await runtime.recall("w2");
	expect(!denied.ok && /hard active limit/.test(denied.message), `应被硬上限挡住：${denied.message}`).toBeTruthy();
	expect(!loadTeam(paths).members.w2, "被拒时不该有人回到花名册").toBeTruthy();
	expect(runtime.recalls().some((r) => r.name === "w2"), "被拒后仍在暂离表里").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("暂离：重启后过期的暂离自动离职（start() 按实际时间清理）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus5-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	// Hand-build a temporary-leave record that "expired long ago".
	const member = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member!, "fire", { now: Date.now() - 40 * 60 * 1000 });
	saveTeam(paths, team);
	expect(loadTeam(paths).recalls?.length, "先确认记录在盘上").toBe(1);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	expect(!runtime.recalls().some((r) => r.name === "w1"), "过期记录应被清掉").toBeTruthy();
	expect(loadTeam(paths).recalls, "清理结果要落盘").toBe(undefined);
	const denied = await runtime.recall("w1");
	expect(!denied.ok, "过期后不能召回").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});
