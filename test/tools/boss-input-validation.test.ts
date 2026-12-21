import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { createBoardTool } from "../../src/tools/boss/board.js";
import { createDeptTool } from "../../src/tools/boss/dept.js";
import { createFireTool } from "../../src/tools/boss/fire.js";
import { assertSafeName, InvalidNameError } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";

/**
 * P3 input-contract hardening for two Boss tools (reviewer findings):
 *
 * - `fire`'s schema accepted `names: []`, so the empty batch only failed after `roster.fire` had already reloaded the
 *   roster and answered "fire needs at least one name"; `names: ["   "]` went further and threw from `assertSafeName`
 *   (`src/project/paths.ts`), which escaped `execute` and left the host with an empty `details={}` card instead of the
 *   clean `unknown member` shape.
 * - `board` trimmed `department` before deciding, so `department: "  "` silently read the root board (and, combined with
 *   write args, would have written it) even though the caller asked for a department board.
 *
 * The cases below fail on the old implementation and also snapshot the real runtime fixture before/after to prove the
 * rejected inputs write nothing.
 */

type Executable = { execute: (...args: unknown[]) => Promise<Record<string, unknown>> };

const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
const ctx = { cwd: "/tmp" } as never;
const call = async (tool: unknown, params: unknown) =>
	(await (tool as Executable).execute("call-1", params, undefined, undefined, ctx)) as {
		isError?: boolean;
		content: { type: "text"; text: string }[];
		details: Record<string, unknown>;
	};
const text = (result: { content: { type: "text"; text: string }[] }) => result.content.map((part) => part.text).join("\n");

/** Real StewardRuntime fixture with one worker on the roster, nothing started (no rack, no timers). */
function fixture(tag: string) {
	const { dir, paths, team } = freshProject(`input-${tag}`);
	hireMembers(team, paths, [{ name: "w1", codename: "Al", role: "worker", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	return { dir, paths, runtime };
}

/** Content hash of every file under `dir`, keyed by relative path: any write changes this map. */
function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (current: string): void => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) out[relative(dir, full).split("\\").join("/")] = createHash("sha256").update(readFileSync(full)).digest("hex");
		}
	};
	walk(dir);
	return out;
}

it("fire schema rejects an empty names batch before execute can reload the roster", () => {
	const fire = createFireTool(() => ({}) as unknown as StewardRuntime);
	expect(Value.Check(fire.parameters, { names: [] }), "names: [] must be rejected by the tool schema (minItems: 1)").toBe(false);
	expect(Value.Check(fire.parameters, { names: ["w1"] }), "a single name still validates").toBe(true);
	expect(Value.Check(fire.parameters, {}), "names itself stays required").toBe(false);
});

it("fire with a whitespace-only name returns the clean isError card with an explicit reason and writes nothing", async () => {
	const { dir, runtime } = fixture("fire-blank");
	const before = snapshot(dir);
	const fire = createFireTool(() => runtime);
	const result = await call(fire, { names: ["   "] });
	expect(result.isError, "an invalid member name must not throw out of execute (host fallback loses the card)").toBe(true);
	expect(result.details.ok, "the clean failure shape carries ok=false like unknown member").toBe(false);
	expect(result.details.reason, "details carries the exact validation reason").toBeTypeOf("string");
	expect(result.details.reason).toMatch(/invalid member name/);
	expect(text(result), "the card text is the validation reason, so nothing is lost").toContain('invalid member name: "   "');
	// renderResult must still produce the red error card for the caught shape.
	const rendered = fire.renderResult!(result as never, { expanded: false, isPartial: false }, theme, { outputPad: 0 } as never);
	expect(String(rendered.render(80)), "the error card renders rather than disappearing").toContain("invalid member name");
	expect(snapshot(dir), "a rejected name must not write any state file").toEqual(before);
});

it("fire trims padded names, drops blank entries, and fires the resolved member", async () => {
	const { paths, runtime } = fixture("fire-padded");
	const result = await call(createFireTool(() => runtime), { names: ["  w1  ", "   "] });
	expect(result.isError, text(result)).toBeUndefined();
	expect(result.details.ok).toBe(true);
	expect(text(result)).toContain("w1");
	expect(loadTeam(paths).members.w1, "the padded name is trimmed before roster lookup and removed from the roster").toBeUndefined();
});

it("fire rejects all-blank and empty batches before calling runtime.fire", async () => {
	let calls = 0;
	const runtime = {
		config: { language: "en" },
		fire: async () => {
			calls += 1;
			return { ok: true, message: "should not run" };
		},
	} as unknown as StewardRuntime;
	const fire = createFireTool(() => runtime);

	const blank = await call(fire, { names: ["   ", "\t"] });
	expect(blank.isError).toBe(true);
	expect(blank.details.ok).toBe(false);
	expect(blank.details.reason).toBeTypeOf("string");
	expect(text(blank)).toContain("invalid member name");

	const empty = await call(fire, { names: [] });
	expect(empty.isError).toBe(true);
	expect(empty.details.ok).toBe(false);
	expect(empty.details.reason).toBe("fire requires at least one non-empty member name");
	expect(text(empty)).toBe("fire requires at least one non-empty member name");
	expect(calls, "rejected batches must never reach runtime.fire").toBe(0);
});

it("fire with an unknown member keeps its existing clean result", async () => {
	const { runtime } = fixture("fire-ghost");
	const result = await call(createFireTool(() => runtime), { names: ["ghost"] });
	expect(result.isError).toBe(true);
	expect(result.details, "unchanged existing shape: only ok=false").toEqual({ ok: false });
	expect(text(result)).toBe("unknown member: ghost");
});

it("board with a whitespace-only department refuses instead of silently reading the root board", async () => {
	const { dir, runtime } = fixture("board-read-blank");
	const before = snapshot(dir);
	const result = await call(createBoardTool(() => runtime), { department: "   " });
	expect(result.isError, "a blank department is an input error, not a root-board read").toBe(true);
	expect(result.details.ok).toBe(false);
	expect(text(result), "the refusal names the blank department").toContain("blank after trimming");
	expect(text(result)).toContain("omit department");
	expect(snapshot(dir), "refusing a read also writes nothing").toEqual(before);
});

it("board with a blank department plus write args refuses instead of writing the root board", async () => {
	const { dir, runtime } = fixture("board-write-blank");
	const before = snapshot(dir);
	const result = await call(createBoardTool(() => runtime), { department: "  ", content: "accidental root write" });
	expect(result.isError).toBe(true);
	expect(result.details.ok).toBe(false);
	expect(text(result)).toContain("blank after trimming");
	expect(runtime.readBoard(), "the root board must not be touched").not.toContain("accidental root write");
	expect(snapshot(dir), "no state file changed").toEqual(before);
});

it('board with department:"" keeps the documented root-board read/write behavior (no false rejection)', async () => {
	const { runtime } = fixture("board-empty-dept");
	const read = await call(createBoardTool(() => runtime), { department: "" });
	expect(read.isError, "an empty string means \"no department\" and still reads the root board").toBeUndefined();
	expect(text(read), "the empty root board is reported as empty").toBe("(the root board is empty)");
	const write = await call(createBoardTool(() => runtime), { department: "", content: "root note from empty department" });
	expect(write.isError, "department \"\" must not block a root-board write").toBeUndefined();
	expect(write.details.path, "the write reports the root board path").toBeTypeOf("string");
	expect(runtime.readBoard(), "the root board received the write").toContain("root note from empty department");
});

it("dept move with a whitespace-only or missing department refuses and leaves the roster untouched", async () => {
	const { dir, paths, team } = freshProject("dept-move-blank");
	hireMembers(team, paths, [
		{ name: "m1", codename: "Ming", role: "manager", department: "ops" },
		{ name: "w1", codename: "Yan", role: "worker", department: "ops", manager: "m1" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	const dept = createDeptTool(() => runtime);
	const before = snapshot(dir);
	const rejected = [
		{ action: "move", department: "   ", members: ["m1"] },
		{ action: "move", department: " \t ", members: ["w1"] },
		{ action: "move", name: "   ", members: ["w1"] },
		{ action: "move", members: ["w1"] },
	];
	for (const params of rejected) {
		const result = await call(dept, params);
		expect(result.isError, `blank or missing department must be refused: ${JSON.stringify(params)}`).toBe(true);
		expect(result.details.ok).toBe(false);
		expect(text(result), "the refusal explains what dept move needs").toContain("dept move");
	}
	const after = loadTeam(paths);
	expect(after.members.m1?.role, "the manager must not be demoted to worker").toBe("manager");
	expect(after.members.m1?.department, "the manager must stay in ops").toBe("ops");
	expect(after.members.w1?.department, "the worker must stay in ops").toBe("ops");
	expect(after.departments.find((d) => d.name === "ops")?.manager, "the manager seat must stay filled").toBe("m1");
	expect(snapshot(dir), "refused moves write no state file").toEqual(before);

	// Explicit "" and "direct" keep their documented contract: move back to boss direct.
	const backEmpty = await call(dept, { action: "move", department: "", members: ["w1"] });
	expect(backEmpty.isError, text(backEmpty)).toBeFalsy();
	expect(loadTeam(paths).members.w1?.department, 'department "" moves w1 back to boss direct').toBe("");
	const backDirect = await call(dept, { action: "move", department: "direct", members: ["m1"] });
	expect(backDirect.isError, text(backDirect)).toBeFalsy();
	const afterDirect = loadTeam(paths);
	expect(afterDirect.members.m1?.department, '"direct" moves m1 back to boss direct').toBe("");
	expect(afterDirect.members.m1?.role, "existing contract: a manager moved back to direct is demoted to worker").toBe("worker");
});

it("assertSafeName throws the tagged InvalidNameError type", () => {
	expect(() => assertSafeName("   ", "member name"), "tagged type, not a message prefix").toThrow(InvalidNameError);
	expect(() => assertSafeName("w1", "member name")).not.toThrow();
});

it("fire only converts InvalidNameError, not an unrelated error whose message happens to match", async () => {
	const runtime = {
		config: { language: "en" },
		fire: async () => {
			throw new Error('invalid member name: "x" (allowed: A-Z a-z 0-9 . _ -)');
	},
	} as unknown as StewardRuntime;
	await expect(call(createFireTool(() => runtime), { names: ["x"] }), "message-prefix matching must be gone; only the tagged type is converted").rejects.toThrow(/invalid member name/);
});
