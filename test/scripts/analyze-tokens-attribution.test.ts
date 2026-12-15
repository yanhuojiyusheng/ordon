import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = join(root, "scripts/analyze-tokens.mjs");

type Attributed = { name: string; codename: string; generation?: number };

/** Real CLI run: one fixture project with `team.json` plus one `members/<dir>/session.jsonl` per directory. */
function scan(members: Record<string, unknown>, dirs: string[]): Attributed[] {
	const project = mkdtempSync(join(tmpdir(), "analyze-tokens-"));
	try {
		const teamDir = join(project, ".pi/steward/teams/t1");
		mkdirSync(join(teamDir, "members"), { recursive: true });
		writeFileSync(join(teamDir, "team.json"), JSON.stringify({ members }));
		for (const dir of dirs) {
			const memberDir = join(teamDir, "members", dir);
			mkdirSync(memberDir, { recursive: true });
			writeFileSync(
				join(memberDir, "session.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 10, output: 5 } } })}\n`,
			);
		}
		const out = execFileSync(
			"node",
			[script, "--cwd", project, "--team", "t1", "--sessions", join(teamDir, "members"), "--json"],
			{ cwd: root, encoding: "utf8" },
		);
		const summary = JSON.parse(out).summary as { byAgent: Attributed[] };
		return summary.byAgent;
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

describe("analyze-tokens session attribution", () => {
	it("a current-layout directory wins over a legacy recorded sessionFile", () => {
		const byAgent = scan(
			{ "audit-member": { codename: "Quinn", sessionFile: "members/audit-member/session.jsonl" } },
			["Quinn-audit-member"],
		);
		expect(byAgent).toEqual([expect.objectContaining({ name: "audit-member", codename: "Quinn" })]);
	});

	it("a directory whose codename prefix belongs to someone else stays a separate member", () => {
		// `delta-alpha` must never be folded into roster member `alpha` just because the suffix matches.
		const byAgent = scan({ alpha: { codename: "alpha" } }, ["delta-alpha"]);
		expect(byAgent).toEqual([expect.objectContaining({ name: "delta-alpha", codename: "delta-alpha" })]);
		expect(byAgent.some((entry) => entry.name === "alpha")).toBe(false);
	});

	it("a retired generation-1 directory is not merged into the active generation-2 member", () => {
		// The gen-1 directory (`<codename>-<name>`) was retired; the active gen 2 lives in `<codename>-<name>-g2`.
		const byAgent = scan({ w1: { codename: "ming", generation: 2 } }, ["ming-w1", "ming-w1-g2"]);
		expect(byAgent).toHaveLength(2);
		expect(byAgent).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "ming-w1", codename: "ming-w1" }),
				expect.objectContaining({ name: "w1", codename: "ming" }),
			]),
		);
	});

	it("sanitizes spaces and path separators in department and codename during fallback directory attribution", () => {
		const byAgent = scan(
			{
				"fix-one": {
					codename: "Ada / Core",
					role: "worker",
					department: "platform / core",
					sessionFile: "members/fix-one/session.jsonl",
				},
			},
			["platform-core-worker-Ada-Core-fix-one"],
		);
		expect(byAgent).toEqual([expect.objectContaining({ name: "fix-one", codename: "Ada / Core" })]);
	});
});
