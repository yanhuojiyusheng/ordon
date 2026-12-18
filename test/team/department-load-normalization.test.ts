import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadTeam } from "../../src/team/team.ts";
import { handoverFile, readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { runtimeInternals } from "../workflow/_ledger-fixture.ts";

/**
 * Legacy `team.json` may store member / recall departments with outer whitespace
 * (e.g. " Research "). Loading must normalize both the roster and recall snapshots to the
 * canonical department name so every downstream consumer (worktree RPC, manager hire RPC,
 * report routing, pause handover) matches canonical department records.
 */
function legacyRuntime(tag: string, raw: unknown) {
	const { dir, paths } = freshProject(tag);
	writeFileSync(paths.team, `${JSON.stringify(raw, null, "\t")}\n`, "utf8");
	const bossInbox: string[] = [];
	const inserts: Array<{ name: string; text: string }> = [];
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossInbox.push(text);
		},
		onChange: () => {},
		onWarning: () => {},
		idleCoalesceMs: 0,
	});
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setContext = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.say = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "" });
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text: String(text) });
		return "";
	};
	trackRuntime(rt);
	return { dir, paths, rt, bossInbox, inserts };
}

type RuntimeFollowUpInternals = {
	readonly followUpBatcher: {
		enqueue(
			owner: string,
			item: { kind: "receipt"; from: string; text: string },
			options?: { allowSteer?: boolean },
		): void;
	};
};

const lead = (department = " Research ") => ({
	name: "lead",
	codename: "Lead",
	role: "manager",
	department,
	generation: 1,
});

it("loadTeam trims legacy padded member and recall departments", () => {
	const { rt, paths } = legacyRuntime("dept-load-basic", {
		departments: [{ name: " Research ", manager: "lead" }],
		members: {
			lead: lead(),
			w1: { name: "w1", codename: "W1", role: "worker", department: " Research ", generation: 1 },
		},
		recalls: [
			{
				name: "old",
				member: { name: "old", codename: "Old", role: "worker", department: " Research ", generation: 1 },
				firedAt: Date.now() - 1_000,
				deadline: Date.now() + 60_000,
				reason: "suspend",
				department: " Research ",
			},
		],
	});
	const team = rt.reload();
	expect(team.members.lead?.department).toBe("Research");
	expect(team.members.w1?.department).toBe("Research");
	expect(team.recalls?.[0]?.department).toBe("Research");
	expect(team.recalls?.[0]?.member.department).toBe("Research");

	const reloaded = loadTeam(paths);
	expect(reloaded.members.lead?.department).toBe("Research");
	expect(reloaded.recalls?.[0]?.member.department).toBe("Research");
});

it("manager worktree RPC list succeeds for a legacy padded manager department", async () => {
	const { rt } = legacyRuntime("dept-load-worktree", {
		departments: [{ name: " Research ", manager: "lead" }],
		members: {
			lead: lead(),
			w1: { name: "w1", codename: "W1", role: "worker", department: " Research ", generation: 1 },
		},
	});
	const reply = await runtimeInternals(rt).delivery.executeMemberWorktree(
		{ name: "lead", generation: 1 },
		{ kind: "worktree", action: "list", requestId: "r-wt-list", generation: 1 },
		{ fromRpc: true },
	);
	expect(reply.ok, reply.text).toBe(true);
	expect(reply.text).toContain('Your department "Research"');
});

it("manager hire RPC into Research succeeds for a legacy padded manager department", async () => {
	const { rt, paths } = legacyRuntime("dept-load-hire", {
		departments: [{ name: " Research ", manager: "lead" }],
		members: { lead: lead() },
	});
	const reply = await rt.handleMemberRpc("lead", {
		kind: "delegate",
		requestId: "r-hire",
		generation: 1,
		target: "",
		task: "",
		hire: [{ name: "w2", codename: "Wen", role: "worker", department: "Research" }],
	});
	expect(reply.ok, reply.text).toBe(true);
	const reloaded = loadTeam(paths);
	expect(reloaded.members.w2?.department).toBe("Research");
	expect(reloaded.departments.find((dept) => dept.name === "Research")?.members).toContain("w2");
});

it("routes a legacy padded sub-manager progress report to its direct superior instead of boss", async () => {
	const { rt, bossInbox, inserts } = legacyRuntime("dept-load-report", {
		departments: [
			{ name: " Research ", manager: "lead" },
			{ name: " Sub ", parent: " Research ", manager: "submgr" },
		],
		members: {
			lead: lead(),
			submgr: { name: "submgr", codename: "SubMgr", role: "manager", department: " Sub ", generation: 1 },
		},
	});
	const sender = runtimeInternals(rt).team.members.submgr!;
	expect(sender.department).toBe("Sub");
	runtimeInternals(rt).delivery.deliverReport(sender, {
		kind: "report",
		generation: 1,
		reportKind: "progress",
		escalate: false,
		text: "sub progress milestone",
	});
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(bossInbox).toEqual([]);
	expect(
		inserts.some((entry) => entry.name === "lead" && entry.text.includes("sub progress milestone")),
		`progress must route to the direct superior lead, actual inserts: ${JSON.stringify(inserts)}`,
	).toBe(true);
});

it("persists pause handover under the canonical Research key for a legacy padded member", async () => {
	const { rt, paths } = legacyRuntime("dept-load-pause-handover", {
		departments: [{ name: " Research ", manager: "lead" }],
		members: {
			lead: lead(),
			w1: { name: "w1", codename: "W1", role: "worker", department: " Research ", generation: 1 },
		},
	});
	(rt as unknown as RuntimeFollowUpInternals).followUpBatcher.enqueue(
		"w1",
		{ kind: "receipt", from: "lead", text: "paused handover receipt" },
		{ allowSteer: false },
	);
	rt.tracker.hydrate();
	rt.tracker.begin("w1");
	const paused = await rt.pauseWork("handover test");
	expect(paused.ok, paused.message).toBe(true);
	const rawBook = JSON.parse(readFileSync(handoverFile(paths), "utf8")) as { departments?: Record<string, unknown> };
	expect(Object.keys(rawBook.departments ?? {}), "raw handover book must persist only the canonical department key").toEqual(["Research"]);
	const stored = readHandover(paths, "Research");
	expect(stored).toHaveLength(1);
	expect(readHandover(paths, " Research "), "reading through a legacy padded name normalizes to the same canonical book").toEqual(stored);
	expect(stored[0]?.text).toContain("paused handover receipt");
});
