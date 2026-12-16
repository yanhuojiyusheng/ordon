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

it("suspend: firing stops live work, archives the scene, and returns the archive path and recall window", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborts.push(name);
	};
	// Pretend there is still one open task in hand (the archive writes it down).
	runtime.pool.runTask = async () => new Promise(() => {}); // Hang it: simulate being suspended while running
	void runtime.talk("w1", "finish the README");
	await new Promise((r) => setTimeout(r, 20));
	const result = await runtime.fire(["w1"]);
	expect(result.ok, result.message).toBeTruthy();
	expect(aborts.includes("w1"), "firing must abort the running work first").toBeTruthy();
	expect(/on temporary leave/.test(result.message), result.message).toBeTruthy();
	const archivePath = /Archived: (.+)/.exec(result.message)?.[1]?.split(", ")[0];
	expect(archivePath && archivePath.length > 0, `the message should carry the archive path: ${result.message}`).toBeTruthy();
	const text = readFileSync(archivePath!, "utf8");
	expect(text.includes("Abe"), "the archive should say who it was").toBeTruthy();
	expect(text.includes("Recall deadline"), "the archive should record the recall deadline").toBeTruthy();
	expect(text.includes("finish the README"), `the archive should record the work in hand at the time: ${text.slice(0, 400)}`).toBeTruthy();
	expect(readFileSync(archivePath!, "utf8").includes("members/docs-worker-Abe-w1/session.jsonl"), "the archive should record the session file").toBeTruthy();
	// The temporary-leave record is kept, so recall is possible.
	expect(runtime.recalls().some((r) => r.name === "w1"), "the suspension record should be queryable").toBeTruthy();
	const recall = await runtime.recall("w1");
	expect(recall.ok, recall.message).toBeTruthy();
	expect(Object.keys(loadTeam(paths).members).includes("w1"), "after recall the member should be back on the roster").toBeTruthy();
	expect(loadTeam(paths).members.w1!.sessionFile, "recall should restore the original session file").toBe(team.members.w1!.sessionFile);
	expect(loadTeam(paths).members.w1!.codename, "recall should restore the original codename").toBe("Abe");
	expect(!runtime.recalls().some((r) => r.name === "w1"), "after recall the member is no longer suspended").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: the 30-minute window uses real time; past it the member leaves and recall is refused", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-sus2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const member = team.members.w1!;
	// A temporary-leave record comes after "the person has left the roster": really fire first, then record the window.
	fireMembers(team, paths, ["w1"]);
	saveTeam(paths, team);
	const entry = teamModule.addRecall(team, member!, "fire", { now: 1_000_000, windowMs: 30 * 60 * 1000 });
	expect(entry.deadline, "deadline = suspension time + 30 minutes").toBe(1_000_000 + 30 * 60 * 1000);
	// Recall still works at 25 minutes.
	expect(teamModule.recallsOf(team, 1_000_000 + 25 * 60 * 1000).length, "within the window recall should be possible").toBe(1);
	// Expired at 31 minutes: leaves automatically.
	const expired = teamModule.expireRecalls(team, 1_000_000 + 31 * 60 * 1000);
	expect(expired.length === 1 && expired[0]!.name === "w1", "an expired member should be cleared from the suspension list").toBeTruthy();
	expect(teamModule.recallsOf(team, 1_000_000 + 31 * 60 * 1000).length, "after expiry recall is impossible").toBe(0);
	expect(!team.members.w1, "an expired member should not return to the roster").toBeTruthy();
	// Persist then read back: the window and deadline survive a restart (a different person is used to test since w1 is already archived as expired).
	hireMembers(team, paths, [{ name: "w2", codename: "Bo", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const w2 = loadTeam(paths).members.w2!;
	fireMembers(team, paths, ["w2"]);
	teamModule.addRecall(team, w2, "fire", { now: 2_000_000 });
	saveTeam(paths, team);
	const reloaded = loadTeam(paths);
	expect(reloaded.recalls!.length, "the suspension list must be persisted").toBe(1);
	expect(reloaded.recalls![0]!.name, "the persisted entry should be w2").toBe("w2");
	expect(reloaded.recalls![0]!.deadline, "the deadline should be stored as-is").toBe(2_000_000 + 30 * 60 * 1000);
	// The expired w1 must not be brought back by the merge write.
	expect(!reloaded.recalls!.some((r) => r.name === "w1"), "an expired archived member should not reappear on the suspension list").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: recall is refused while an active member holds the same codename, and the disk state stays untouched", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-dupcode-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "" }]);
	const snapshot = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, snapshot, "fire");
	// Disk state left behind by an older version that bypassed the new-hire check: someone with the same codename is already on duty (the new-hire side already blocks it, so the state is built directly here).
	team.members.w2 = { ...snapshot, name: "w2", generation: 1, sessionFile: join(paths.members, "w2", "session.jsonl") };
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const denied = await runtime.recall("w1");
	expect(!denied.ok, "a codename clash must refuse the recall").toBeTruthy();
	expect(/is held by/.test(denied.message) && /w2/.test(denied.message), `the receipt should name the clashing member: ${denied.message}`).toBeTruthy();
	expect(!loadTeam(paths).members.w1, "when refused, w1 must not be written back to disk").toBeTruthy();
	expect(loadTeam(paths).members.w2?.codename, "the active member is unaffected").toBe("Abe");
	expect(runtime.recalls().some((r) => r.name === "w1"), "after a refusal the suspension record is kept").toBeTruthy();
	// Recalling by codename hits the same temporary-leave record and must be refused just the same.
	const deniedByCode = await runtime.recall("Abe");
	expect(!deniedByCode.ok, "recalling by codename must be refused the same way").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: recall is refused while the same scope already holds another explorer, and succeeds once that explorer leaves", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus-explorer-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	// Two scopes, each with an explorer that is fired and then replaced by a freshly hired explorer of the same scope.
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lin", role: "manager", department: "dev" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "dev" },
		{ name: "d1", codename: "Mina", role: "explorer", department: "" },
	]);
	const e1 = team.members.e1!;
	const d1 = team.members.d1!;
	fireMembers(team, paths, ["e1", "d1"]);
	teamModule.addRecall(team, e1, "fire");
	teamModule.addRecall(team, d1, "fire");
	hireMembers(team, paths, [
		{ name: "e2", codename: "Nova", role: "explorer", department: "dev" },
		{ name: "d2", codename: "Iris", role: "explorer", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	// The old explorer's snapshot predates the new hire, so recall must re-check explorer uniqueness per scope.
	const deniedDept = await runtime.recall("e1");
	expect(!deniedDept.ok, "a department already holding another explorer must refuse the recall").toBeTruthy();
	expect(
		/department "dev" already has explorer "e2"/.test(deniedDept.message) && /e1/.test(deniedDept.message),
		`the receipt should name the scope, the blocking explorer and the recalled member: ${deniedDept.message}`,
	).toBeTruthy();
	const deniedDirect = await runtime.recall("d1");
	expect(!deniedDirect.ok, "the boss direct tier already holding another explorer must refuse the recall").toBeTruthy();
	expect(
		/boss direct tier already has explorer "d2"/.test(deniedDirect.message),
		`the direct-tier refusal should name the blocking explorer: ${deniedDirect.message}`,
	).toBeTruthy();
	const afterDenied = loadTeam(paths);
	expect(!afterDenied.members.e1 && !afterDenied.members.d1, "refused recalls must not write the old explorers back").toBeTruthy();
	expect(afterDenied.recalls!.some((r) => r.name === "e1") && afterDenied.recalls!.some((r) => r.name === "d1"), "after a refusal both recall records stay").toBeTruthy();
	// Once the current explorer leaves its scope, the old explorer can be recalled again.
	fireMembers(afterDenied, paths, ["e2", "d2"]);
	saveTeam(paths, afterDenied);
	const okDept = await runtime.recall("e1");
	expect(okDept.ok, okDept.message).toBeTruthy();
	const okDirect = await runtime.recall("d1");
	expect(okDirect.ok, okDirect.message).toBeTruthy();
	const finalTeam = loadTeam(paths);
	expect(finalTeam.members.e1?.role === "explorer" && finalTeam.members.e1?.department === "dev", "the recalled explorer returns to its department").toBeTruthy();
	expect(finalTeam.members.d1?.role === "explorer" && finalTeam.members.d1?.department === "", "the recalled direct explorer returns to the boss direct tier").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: dissolving a Chinese-named department suspends the whole batch and returns the archive path; a department-wide recall restores the manager", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus3-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Lead", role: "manager", department: "研发" },
			{ name: "w1", codename: "Abe", role: "worker", department: "研发" },
			{ name: "w9", codename: "Ix", role: "worker", department: "" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const aborted: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborted.push(name);
	};
	const result = await runtime.suspendDepartment("研发", "project pivot");
	expect(result.ok, result.message).toBeTruthy();
	expect(aborted.includes("m1") && aborted.includes("w1"), "the whole department should have its work stopped").toBeTruthy();
	expect(!aborted.includes("w9"), "a boss-direct member must not be dragged in").toBeTruthy();
	expect(result.archive && existsSync(result.archive), `the archive path should be returned: ${result.message}`).toBeTruthy();
	const archiveText = readFileSync(result.archive!, "utf8");
	expect(archiveText.includes("Lead") && archiveText.includes("Abe"), "the department archive should list its members").toBeTruthy();
	const after = loadTeam(paths);
	expect(!after.members.m1 && !after.members.w1, "the whole department should leave the roster").toBeTruthy();
	expect(after.members.w9, "other members are unaffected").toBeTruthy();
	expect(!after.departments.some((d) => d.name === "研发"), "the department itself is dissolved too").toBeTruthy();
	expect(runtime.recalls().filter((r) => r.department === "研发").length, "both members should be suspended").toBe(2);
	const { departmentArchiveFile } = __load0;
	expect(departmentArchiveFile(paths, "研发", 0), "different Chinese departments must not archive into the same file").not.toBe(departmentArchiveFile(paths, "测试", 0));
	// Whole-department recall: the department is rebuilt and its manager restored.
	const recalled = await runtime.recall("研发", { department: true });
	expect(recalled.ok, recalled.message).toBeTruthy();
	const finalTeam = loadTeam(paths);
	expect(finalTeam.members.m1 && finalTeam.members.w1, "both should come back").toBeTruthy();
	const restored = finalTeam.departments.find((d) => d.name === "研发")!;
	expect(restored, "the department should be recreated").toBeTruthy();
	expect(restored.manager, `the original manager should be restored, got ${restored.manager}`).toBe("m1");
	expect(restored.members.sort().join(","), `the member index should be restored: ${restored.members}`).toBe("m1,w1");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: after department dissolution, recalling a plain member alone leaves it boss-direct and does not recreate an empty department", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus3b-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Lead", role: "manager", department: "docs" },
			{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	const dissolved = await runtime.suspendDepartment("docs", "project pivot");
	expect(dissolved.ok, dissolved.message).toBeTruthy();
	expect(!loadTeam(paths).departments.some((d) => d.name === "docs"), "after dissolution the department should be gone").toBeTruthy();
	// Recall the worker only: the original department is dissolved, so it should return to "directly under boss" instead of joining an empty department with no manager.
	const recalled = await runtime.recall("w1");
	expect(recalled.ok, recalled.message).toBeTruthy();
	expect(/now boss direct/.test(recalled.message), `it should state that the member is jobless and boss-direct: ${recalled.message}`).toBeTruthy();
	const after = loadTeam(paths);
	expect(after.members.w1, "the member is recalled").toBeTruthy();
	expect(after.members.w1!.department, `with the original department dissolved it should be boss-direct, got "${after.members.w1!.department}"`).toBe("");
	expect(!after.departments.some((d) => d.name === "docs"), "no empty department should be recreated for a plain member").toBeTruthy();
	expect(upOfLike(after, after.members.w1!), "the superior should be boss").toBe("boss");
	// The conclusion must survive a restart: the merge write must not bring back the dissolved department or the old affiliation.
	const again = loadTeam(paths);
	expect(again.members.w1!.department === "" && !again.departments.some((d) => d.name === "docs"), "after a restart it is still boss-direct").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: a recalled manager automatically takes over the handovers from its absence, with no extra appointment step", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus3c-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "Lead", role: "manager", department: "docs" },
			{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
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
	runtime.deliverReceipt("m1", "[reply from Abe] finished");
	const handoverFile = join(paths.root, "handover.json");
	expect(readFileSync(handoverFile, "utf8").includes("finished"), "receipts during the absence should enter the handover book").toBeTruthy();
	// Recall the former manager: the post is restored and the backlog is handed over at the same time — no need to wait for boss to appoint one again.
	const recalled = await runtime.recall("m1");
	expect(recalled.ok, recalled.message).toBeTruthy();
	expect(recalled.message.includes("Handed over 1 item(s)."), `the message should say the handover happened: ${recalled.message}`).toBeTruthy();
	expect(inserted.some((m) => m.name === "m1" && /finished/.test(m.text)), `the handover should be delivered to the manager: ${JSON.stringify(inserted)}`).toBeTruthy();
	expect(!readFileSync(handoverFile, "utf8").includes("finished"), "delivery should clear the book so nothing is delivered twice").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: recall only checks the active hard cap (no new approval round) and refuses outright when over it", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus4-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "w1", codename: "Abe", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		],
	);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	await runtime.fire(["w2"]);
	// Pin the hard cap to 1: one person is on duty now, so recalling a second must be refused.
	runtime.config.maxTeamSize = 1;
	const denied = await runtime.recall("w2");
	expect(!denied.ok && /hard active limit/.test(denied.message), `the hard cap should block it: ${denied.message}`).toBeTruthy();
	expect(!loadTeam(paths).members.w2, "when refused nobody should return to the roster").toBeTruthy();
	expect(runtime.recalls().some((r) => r.name === "w2"), "after a refusal the member is still suspended").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("suspend: after a restart an expired suspension leaves automatically (start() cleans up by real time)", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-sus5-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "" }]);
	saveTeam(paths, team);
	// Hand-build a temporary-leave record that "expired long ago".
	const member = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member!, "fire", { now: Date.now() - 40 * 60 * 1000 });
	saveTeam(paths, team);
	expect(loadTeam(paths).recalls?.length, "first confirm the record is on disk").toBe(1);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	expect(!runtime.recalls().some((r) => r.name === "w1"), "the expired record should be cleaned up").toBeTruthy();
	expect(loadTeam(paths).recalls, "the cleanup result must be persisted").toBe(undefined);
	const denied = await runtime.recall("w1");
	expect(!denied.ok, "after expiry recall is impossible").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});
