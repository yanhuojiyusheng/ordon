import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as memberTasks from "../../src/rack/member-tasks.js";
import * as bossGetWf from "../../src/tools/boss/get-wf.js";
import * as bossFire from "../../src/tools/boss/fire.js";
import * as memberGetWf from "../../src/tools/member/get-wf.js";
import * as runtimeTasks from "../../src/workflow/runtime-tasks.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

/** pi-steward repo root (the command layer locates itself via cwd when the CLI has no UI). */
const root = fileURLToPath(new URL("../../", import.meta.url));

/** The minimal shape of a tool receipt (the production type has more fields; assertions only look at these). */
interface ToolResult {
	isError?: boolean;
	details?: { ok?: boolean };
	content: Array<{ type?: string; text?: string }>;
}

/** The minimal assertable shape of a command/tool entry (both boss's 5-parameter and member's 2-parameter forms fit). */
type Tool = {
	execute: (id: string, params: Record<string, unknown>, ...rest: unknown[]) => Promise<ToolResult>;
};

// ---------------------------------------------------------------- M7: batch firing is side-effect free
it("M7: duplicate fire targets are side-effect free (without dedupe only one is removed and the call errors)", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m7-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborted: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	runtime.pool.abort = async (name: string) => {
		aborted.push(name);
	};
	const dup = await runtime.fire(["w1", "w1"]);
	expect(dup.ok, `duplicate targets must succeed after dedupe, actual: ${dup.message}`).toBe(true);
	expect(aborted.length, `exactly one abort must happen, actual: ${aborted.length}`).toBe(1);
	expect(!loadTeam(paths).members["w1"], "w1 must be removed").toBeTruthy();
	// In the product, "fire" means a leave of absence: the message states that work stops, the archive path and the 30-minute recall window.
	expect(/on temporary leave/.test(dup.message), dup.message).toBeTruthy();
	expect(/Archived/.test(dup.message), `the receipt must say where it was archived: ${dup.message}`).toBeTruthy();
	expect(/Can be recalled within 30 min/.test(dup.message), `the receipt must state the recall window: ${dup.message}`).toBeTruthy();
	// With an unknown name in the batch: the whole batch is untouched, not even abort happens.
	hireMembers(loadTeam(paths), paths, []); // the empty batch only exists so the file is present
	const team2 = loadTeam(paths);
	hireMembers(team2, paths, [{ name: "w2", codename: "Sam", role: "worker", department: "docs" }]);
	saveTeam(paths, team2);
	aborted.length = 0;
	const bad = await runtime.fire(["w2", "nobody"]);
	expect(bad.ok, "an unknown name must fail the whole batch").toBe(false);
	expect(aborted.length, `a failed pre-check must not abort anyone, actual aborted: ${aborted.length}`).toBe(0);
	expect(loadTeam(paths).members["w2"], "w2 must still be on the roster when the pre-check fails").not.toBe(undefined);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- fire: unknown flags must be refused on the spot
// The old code `rest.filter((r) => !r.startsWith("--"))` silently swallowed any flag: `fire --force w1`
// ran as an ordinary leave of absence while the user believed "forced removal" had taken effect -- worst of all, people vanish for no reason.
it("M7c: /steward fire rejects unknown flags on the spot with zero side effects", async () => {
	const notes: Array<{ text: string; level?: string }> = [];
	const fired: string[][] = [];
	const deps = {
		runtime: {
			fire: async (names: string[]) => {
				fired.push(names);
				return { ok: true, message: "fired" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notes.push({ text, level }) } },
	};
	await runStewardCommand("fire --force w1", deps as unknown as CommandDeps);
	expect(fired.length, `an unknown flag must be rejected before runtime.fire is called, actual calls: ${JSON.stringify(fired)}`).toBe(0);
	expect(
		notes.length === 1 && notes[0]?.level === "warning" && notes[0]?.text.includes("fire does not accept flags") && notes[0]?.text.includes("Usage:") && notes[0]?.text.includes("--force"),
		`must report the unsupported flag and print usage: ${JSON.stringify(notes)}`,
	).toBeTruthy();
	// The normal path is unaffected: multiple targets still go to the runtime as one batch.
	await runStewardCommand("fire w1 w2", deps as unknown as CommandDeps);
	expect(
		fired.length === 1 && fired[0]?.length === 2 && fired[0]?.[0] === "w1" && fired[0]?.[1] === "w2",
		`a normal fire must forward both targets as given: ${JSON.stringify(fired)}`,
	).toBeTruthy();
});

// ---------------------------------------------------------------- error marking for failed fire receipts
// The old code `fire({ names: ["missing"] })` only answered `details.ok=false`, and the tool layer had no isError:
// so both the model and the UI treated that failed receipt as a success. This pins the tool entry directly (including the success regression).
it("M7b: a failed fire receipt carries isError, the success state does not", async () => {
	const { createFireTool } = bossFire;
	let seen: string[] = [];
	const host = (() => ({
		async fire(names: string[]) {
			seen = names;
			return names.includes("nobody")
				? { ok: false, message: "unknown member: nobody" }
				: { ok: true, message: "w1 is on temporary leave" };
		},
	})) as unknown as Parameters<typeof createFireTool>[0];
	const tool = createFireTool(host) as unknown as Tool;
	const failed = await tool.execute("fire-fail", { names: ["nobody"] }, undefined, undefined, {});
	expect(seen.join(), `fire must hand names to the runtime as given, actual: ${seen.join()}`).toBe("nobody");
	expect(failed.details?.ok, "a failed receipt must have details.ok === false").toBe(false);
	expect(failed.isError, `a failed receipt must carry isError (old code: ${failed.isError})`).toBe(true);
	expect(failed.content[0]?.text, "the failure copy must not change").toBe("unknown member: nobody");
	const okRes = await tool.execute("fire-ok", { names: ["w1"] }, undefined, undefined, {});
	expect(okRes.details?.ok, "a success receipt must have details.ok === true").toBe(true);
	expect(!okRes.isError, `a success receipt must not carry isError, actual: ${okRes.isError}`).toBeTruthy();
	expect(okRes.content[0]?.text, "the success copy must not change").toBe("w1 is on temporary leave");
});

// ---------------------------------------------------------------- error marking for get_wf misses
// Both read-only entries must mark a failure on a miss while hits and lists stay successful.
it("M7d: a get_wf miss carries isError, hits and list states do not", async () => {
	const { createGetWfTool } = bossGetWf;
	const { createMemberGetWfTool } = memberGetWf;
	// The prefix reuses the constant exported from production, so copy drift invalidates the case and the tool together instead of silently slipping through.
	const { TASK_NOT_FOUND_PREFIX } = runtimeTasks;
	const { MEMBER_TASK_NOT_FOUND_PREFIX } = memberTasks;
	const bossMiss = `${TASK_NOT_FOUND_PREFIX}wf-missing`;
	const memberMiss = `${MEMBER_TASK_NOT_FOUND_PREFIX}wf-missing`;
	const boss = createGetWfTool(
		(() => ({
			getWfText: (_actor: string, options: { wfId?: string } = {}) =>
				options.wfId === "wf-live" ? "[WF wf-live]\nStatus: running" : bossMiss,
		})) as unknown as Parameters<typeof createGetWfTool>[0],
	) as unknown as Tool;
	const member = createMemberGetWfTool(
		((wfId?: string) =>
			wfId === undefined
				? "[MY TASKS]\nNo open tasks you can view."
				: wfId === "wf-live"
					? "[TASK wf-live]\nStatus: queued"
					: memberMiss) as unknown as Parameters<typeof createMemberGetWfTool>[0],
	) as unknown as Tool;
	const bossMissing = await boss.execute("boss-miss", { wfId: "wf-missing" }, undefined, undefined, {});
	expect(bossMissing.isError, `a boss miss must carry isError (old code: ${bossMissing.isError})`).toBe(true);
	expect(bossMissing.details?.ok, "a boss miss must have details.ok === false").toBe(false);
	expect(bossMissing.content[0]?.text, "the boss failure copy must not change").toBe(bossMiss);
	const bossHit = await boss.execute("boss-hit", { wfId: "wf-live" }, undefined, undefined, {});
	expect(!bossHit.isError && bossHit.details?.ok === true, `a boss hit must be a success, actual isError=${bossHit.isError}`).toBeTruthy();
	const memberMissing = await member.execute("member-miss", { wfId: "wf-missing" });
	expect(memberMissing.isError, `a member miss must carry isError (old code: ${memberMissing.isError})`).toBe(true);
	expect(memberMissing.details?.ok, "a member miss must have details.ok === false").toBe(false);
	expect(memberMissing.content[0]?.text, "the member failure copy must not change").toBe(memberMiss);
	const memberHit = await member.execute("member-hit", { wfId: "wf-live" });
	expect(!memberHit.isError && memberHit.details?.ok === true, `a member hit must be a success, actual isError=${memberHit.isError}`).toBeTruthy();
	const memberList = await member.execute("member-list", {});
	expect(!memberList.isError, `the list state without wfId must not carry isError, actual: ${memberList.isError}`).toBeTruthy();
});

// ---------------------------------------------------------------- fire: quoted codenames with spaces / ambiguity refusal
it("M7e: /steward fire supports quoted space-bearing codenames and refuses ambiguous unquoted spans", async () => {
	const fired: string[][] = [];
	const notices: Array<{ text: string; level?: string }> = [];
	const rows = [
		{ name: "w1", codename: "Ada Lovelace", role: "worker", department: "", state: "idle" },
		{ name: "Ada", codename: "Bob", role: "worker", department: "", state: "idle" },
		{ name: "Lovelace", codename: "Cy", role: "worker", department: "", state: "idle" },
	];
	const deps = {
		runtime: {
			lines: () => rows,
			fire: async (names: string[]) => {
				fired.push(names);
				return { ok: true, message: "fired" };
			},
			config: { bossDelivery: "steer", language: "en" as "en" | "zh" },
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
	};

	await runStewardCommand('fire "Ada Lovelace"', deps as unknown as CommandDeps);
	expect(
		fired.length === 1 && fired[0]?.length === 1 && fired[0]?.[0] === "w1",
		`a quoted space-bearing codename must resolve to its internal id and be forwarded once: ${JSON.stringify(fired)}`,
	).toBeTruthy();

	notices.length = 0;
	await runStewardCommand("fire Ada Lovelace", deps as unknown as CommandDeps);
	expect(fired.length, "an ambiguous unquoted fire must not call runtime.fire").toBe(1);
	expect(notices.length === 1 && notices[0]?.level === "warning", `ambiguous fire must warn: ${JSON.stringify(notices)}`).toBeTruthy();
	const enMessage = notices[0]?.text ?? "";
	expect(
		enMessage.includes("Ada Lovelace") && enMessage.includes("w1") && enMessage.includes("Quote"),
		`the refusal must name the candidate, its internal id and suggest quoting: ${enMessage}`,
	).toBeTruthy();

	deps.runtime.config.language = "zh";
	notices.length = 0;
	await runStewardCommand("fire Ada Lovelace", deps as unknown as CommandDeps);
	expect(fired.length, "ambiguous fire in zh must not call runtime.fire").toBe(1);
	expect(
		notices.length === 1 && notices[0]?.text.includes("Ada Lovelace") && notices[0]?.text.includes("w1") && notices[0]?.text !== enMessage,
		`the zh refusal must follow the configured language: ${JSON.stringify(notices)}`,
	).toBeTruthy();
	deps.runtime.config.language = "en";

	notices.length = 0;
	await runStewardCommand('fire "Ada Lovelace" w2', deps as unknown as CommandDeps);
	expect(fired.at(-1)?.join(",") === "w1,w2", `quoted + plain members must batch: ${JSON.stringify(fired.at(-1))}`).toBeTruthy();
	await runStewardCommand("fire w1 w2", deps as unknown as CommandDeps);
	expect(fired.at(-1)?.join(",") === "w1,w2", `unambiguous multi-member fire must stay unchanged: ${JSON.stringify(fired.at(-1))}`).toBeTruthy();

	notices.length = 0;
	const before = fired.length;
	await runStewardCommand('fire "Ada Lovelace', deps as unknown as CommandDeps);
	expect(fired.length === before, "an unclosed quote must not fire anyone").toBe(true);
	expect(notices.length === 1 && notices[0]?.level === "warning", `an unclosed quote must warn: ${JSON.stringify(notices)}`).toBeTruthy();
});

it("M7f: multi-space codenames match after whitespace normalization and unquoted spans are refused", async () => {
	const fired: string[][] = [];
	const notices: Array<{ text: string; level?: string }> = [];
	const rows = [
		{ name: "w9", codename: "Ada  Lovelace", role: "worker", department: "", state: "idle" },
		{ name: "Ada", codename: "Bob", role: "worker", department: "", state: "idle" },
		{ name: "Lovelace", codename: "Cy", role: "worker", department: "", state: "idle" },
	];
	const deps = {
		runtime: {
			lines: () => rows,
			fire: async (names: string[]) => {
				fired.push(names);
				return { ok: true, message: "fired" };
			},
			config: { bossDelivery: "steer", language: "en" },
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notices.push({ text, level }), confirm: async () => true } },
	};

	await runStewardCommand('fire "Ada Lovelace"', deps as unknown as CommandDeps);
	expect(
		fired.length === 1 && fired[0]?.length === 1 && fired[0]?.[0] === "w9",
		`a quoted collapsed codename must resolve to the multi-space member: ${JSON.stringify(fired)}`,
	).toBeTruthy();

	notices.length = 0;
	const before = fired.length;
	await runStewardCommand("fire Ada Lovelace", deps as unknown as CommandDeps);
	expect(fired.length === before, "an unquoted span matching a multi-space codename must not fire anyone").toBe(true);
	expect(
		notices.length === 1 && notices[0]?.level === "warning" && (notices[0]?.text ?? "").includes("w9") && (notices[0]?.text ?? "").includes("Quote"),
		`the refusal must name the multi-space member and suggest quoting/id: ${JSON.stringify(notices)}`,
	).toBeTruthy();
});
