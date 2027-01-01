import { expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/suspend.ts";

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

it("fire: permanently removes the member, stops live work, writes a departure archive, and stamps tombstones + archived", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "ordon-fire-"));
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborts: string[] = [];
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborts.push(name);
	};
	// Simulate an in-flight task while firing (the archive captures it).
	runtime.pool.runTask = async () => new Promise(() => {});
	void runtime.talk("w1", "finish the README");
	await new Promise((r) => setTimeout(r, 20));
	const result = await runtime.fire(["w1"]);
	expect(result.ok, result.message).toBeTruthy();
	expect(aborts.includes("w1"), "firing must abort the running work first").toBeTruthy();
	expect(/^Fired /.test(result.message), result.message).toBeTruthy();
	expect(result.message).not.toContain("/ordon recall");
	const archivePath = /Archived: (.+)/.exec(result.message)?.[1]?.split(", ")[0];
	expect(archivePath && archivePath.length > 0, `the message should carry the archive path: ${result.message}`).toBeTruthy();
	const text = readFileSync(archivePath!, "utf8");
	expect(text.includes("Abe"), "the archive should say who departed").toBeTruthy();
	expect(text.includes("finish the README"), `the archive should record the work in hand at the time: ${text.slice(0, 400)}`).toBeTruthy();
	expect(text.includes("members/docs-worker-Abe-w1/session.jsonl"), "the archive should record the session file").toBeTruthy();
	expect(text).not.toContain("Recall deadline");
	expect(text).not.toContain("/ordon recall");

	const after = loadTeam(paths);
	expect(after.members.w1, "the fired member must be removed from the roster").toBeUndefined();
	expect(after.tombstones?.w1, "tombstone must be stamped").toBeGreaterThan(0);
	expect(after.archived?.w1, "archived timestamp must be stamped").toBeGreaterThan(0);
	expect(Object.hasOwn(after, "recalls"), "no recalls array may exist").toBe(false);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("dissolveDepartment: dissolves a Chinese-named department, fires its members, returns the archive path, and leaves boss-direct intact", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "ordon-dissolve-"));
	const paths = ordonPaths(dir);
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
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async (name) => {
		aborted.push(name);
	};
	const result = await runtime.dissolveDepartment("研发", "project pivot");
	expect(result.ok, result.message).toBeTruthy();
	expect(result.message).not.toContain("/ordon recall");
	expect(aborted.includes("m1") && aborted.includes("w1"), "the whole department should have its work stopped").toBeTruthy();
	expect(!aborted.includes("w9"), "a boss-direct member must not be dragged in").toBeTruthy();
	expect(result.archive && existsSync(result.archive), `the archive path should be returned: ${result.message}`).toBeTruthy();
	const archiveText = readFileSync(result.archive!, "utf8");
	expect(archiveText.includes("Lead") && archiveText.includes("Abe"), "the department archive should list its members").toBeTruthy();
	expect(archiveText).not.toContain("/ordon recall");
	const after = loadTeam(paths);
	expect(!after.members.m1 && !after.members.w1, "the whole department should leave the roster").toBeTruthy();
	expect(after.archived?.m1 && after.archived?.w1, "all dissolved department members must be archived").toBeTruthy();
	expect(after.members.w9, "other members are unaffected").toBeTruthy();
	expect(!after.departments.some((d) => d.name === "研发"), "the department itself is dissolved too").toBeTruthy();
	expect(after.dissolvedDep?.["研发"], "the dissolvedDep marker must be recorded").toBeGreaterThan(0);
	const { departmentArchiveFile } = __load0;
	expect(departmentArchiveFile(paths, "研发", 0), "different Chinese departments must not archive into the same file").not.toBe(departmentArchiveFile(paths, "测试", 0));
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("handover: appointing a replacement manager after firing delivers the vacancy handover backlog", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "ordon-handover-reappoint-"));
	const paths = ordonPaths(dir);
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
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.abort = async () => {};
	runtime.pool.rebindRole = async () => true;
	runtime.pool.say = async () => {};
	runtime.pool.setContext = async () => {};
	const inserted: { name: string; text: string }[] = [];
	runtime.pool.insert = async (name, text) => {
		inserted.push({ name, text });
		return "";
	};
	await runtime.fire(["m1"]);
	runtime.deliverReceipt("m1", "[reply from Abe] finished");
	const handoverFile = join(paths.root, "handover.json");
	expect(readFileSync(handoverFile, "utf8").includes("finished"), "receipts during the absence should enter the handover book").toBeTruthy();
	const appointed = await runtime.appointManager("docs", "w1");
	expect(appointed.ok, appointed.message).toBeTruthy();
	expect(inserted.some((m) => m.name === "w1" && /finished/.test(m.text)), `the handover should be delivered to the new manager: ${JSON.stringify(inserted)}`).toBeTruthy();
	expect(!readFileSync(handoverFile, "utf8").includes("finished"), "delivery should clear the book so nothing is delivered twice").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("backwards compatibility: legacy team.json containing a recalls array loads cleanly without errors", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-legacy-recalls-"));
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	writeFileSync(
		paths.team,
		JSON.stringify({
			version: 1,
			createdAt: "2026-01-01T00:00:00.000Z",
			root: dir,
			departments: [],
			members: {
				w1: {
					name: "w1",
					codename: "Abe",
					role: "worker",
					department: "",
					hiredAt: "2026-01-01T00:00:00.000Z",
					generation: 1,
					sessionFile: join(paths.members, "worker-Abe-w1", "session.jsonl"),
				},
			},
			recalls: [
				{
					name: "w2",
					member: { name: "w2", codename: "Bo", role: "worker", department: "", generation: 1 },
					firedAt: 1000,
					deadline: 9999999999999,
					reason: "fire",
				},
			],
		}),
		"utf8",
	);
	const loaded = loadTeam(paths);
	expect(loaded.members.w1?.codename).toBe("Abe");
	expect(Object.hasOwn(loaded, "recalls")).toBe(false);
	rmSync(dir, { recursive: true, force: true });
});
