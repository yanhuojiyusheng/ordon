/**
 * Structured `{ run }` gate failure reporting & stateless `&&` step attribution tests:
 * - Multi-step `{ run: [...] }` arrays return exact `stepIndex`, `totalSteps`, `command`, `exitCode`,
 *   `durationMs`, `stderrTail`, and `logRef` across `AcceptanceRunner`, `formatGateSummary`, loop feedback,
 *   blocked cards, and `get_wf({ format: "json" })`.
 * - Pure stateless top-level `&&` chains (e.g. `biome check ... && ... && pnpm test:pi`) automatically expand
 *   into individual steps so step #7's real failing command is reported instead of truncating to step #1.
 * - Stateful `&&` chains (`cd subdir && ...`, `export FOO=1 && ...`, `||`, `;`, subshells) stay unsplit to
 *   preserve exact shell semantics while still capturing bottom-up `stderrTail` and real error lines.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	AcceptanceRunner,
	expandRunCheckSteps,
	splitStatelessAndChain,
} from "../../src/workflow/acceptance-runner.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { formatGateFailureDetail, formatGateSummary } from "../../src/workflow/graph/context.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

describe("structured run-gate failure reporting and step attribution", () => {
	it("splits pure stateless top-level && chains while keeping stateful or control-flow shell commands intact", () => {
		expect(
			splitStatelessAndChain(
				'biome check --error-on-warnings . && pnpm typecheck && pnpm test:pi',
			),
		).toEqual(["biome check --error-on-warnings .", "pnpm typecheck", "pnpm test:pi"]);

		// Quoted `&&` inside arguments is preserved.
		expect(
			splitStatelessAndChain('node -e "console.log(\'a && b\')" && node -e "process.exit(1)"'),
		).toEqual(['node -e "console.log(\'a && b\')"', 'node -e "process.exit(1)"']);

		// Stateful commands (`cd`, `export`, bare assignment, `||`, `;`, subshell, control-flow) MUST NOT split.
		expect(splitStatelessAndChain("cd packages/app && pnpm test")).toEqual(["cd packages/app && pnpm test"]);
		expect(splitStatelessAndChain("export FOO=bar && echo $FOO")).toEqual(["export FOO=bar && echo $FOO"]);
		expect(splitStatelessAndChain("FOO=bar && echo $FOO")).toEqual(["FOO=bar && echo $FOO"]);
		expect(splitStatelessAndChain('FOO="hello world" && echo "$FOO"')).toEqual(['FOO="hello world" && echo "$FOO"']);
		expect(splitStatelessAndChain("cmd1 && cmd2 || cmd3")).toEqual(["cmd1 && cmd2 || cmd3"]);
		expect(splitStatelessAndChain("cmd1; cmd2 && cmd3")).toEqual(["cmd1; cmd2 && cmd3"]);
		expect(splitStatelessAndChain("(cmd1) && cmd2")).toEqual(["(cmd1) && cmd2"]);
		expect(splitStatelessAndChain("if true; then echo ok; fi && cmd2")).toEqual([
			"if true; then echo ok; fi && cmd2",
		]);

		// Leading per-command env prefix (`CI=1 cmd1 && cmd2`) IS stateless and splits cleanly.
		expect(expandRunCheckSteps(["CI=1 echo one && echo two", "echo three"])).toEqual([
			"CI=1 echo one",
			"echo two",
			"echo three",
		]);
	});

	it("attributes a failing compound && chain to the real failing step with exitCode, durationMs, bottom-up stderrTail, and logRef", async () => {
		const dir = freshTemplateRepo("gate-compound-attribution", {
			branch: "master",
			files: { "a.ts": "export const a = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = stewardPaths(dir);
		ensureDirs(paths);

		const runner = new AcceptanceRunner();
		// Step 1 prints a benign line containing "error" and passes; Step 2 passes; Step 3 fails with real stderr.
		const cmd = [
			`node -e 'console.log("PASS handles error case cleanly")'`,
			`node -e 'console.log("typecheck ok")'`,
			`node -e 'console.log("running pi e2e"); console.error("AssertionError: pi e2e expected 200 got 500"); process.exit(7)'`,
		].join(" && ");

		const run = await runner.runChecks({
			paths,
			taskId: "wf-compound:checks",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: [cmd],
			logTag: "gate",
		});

		expect(run.aborted).toBe(false);
		expect(run.ok).toBe(false);
		expect(run.results).toHaveLength(3);
		expect(run.results[0]!.ok).toBe(true);
		expect(run.results[1]!.ok).toBe(true);
		expect(run.firstFailure).toBeDefined();
		expect(run.firstFailure!.stepIndex).toBe(3);
		expect(run.firstFailure!.totalSteps).toBe(3);
		expect(run.firstFailure!.exitCode).toBe(7);
		expect(run.firstFailure!.command).toContain("AssertionError: pi e2e expected 200 got 500");
		expect(run.firstFailure!.errorSnippet).toContain("AssertionError: pi e2e expected 200 got 500");
		expect(run.firstFailure!.stderrTail).toContain("AssertionError: pi e2e expected 200 got 500");
		expect(run.firstFailure!.logPath).toContain("acceptance/");

		const summary = formatGateSummary(run.results);
		expect(summary).toContain("✗ [step 3/3]");
		expect(summary).toContain("exit 7");
		expect(summary).toContain("2 prior passed");
		expect(summary).not.toContain("handles error case cleanly");

		const detail = formatGateFailureDetail(run.firstFailure!);
		expect(detail).toContain("step 3/3, exit 7");
		expect(detail).toContain(`Log: ${run.firstFailure!.logPath}`);
		expect(detail).toContain("AssertionError: pi e2e expected 200 got 500");
	});

	it("preserves stateful cd && chains intact while capturing bottom-up stderrTail instead of benign top stdout lines", async () => {
		const dir = freshTemplateRepo("gate-stateful-cd", {
			branch: "master",
			files: { "a.ts": "export const a = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		mkdirSync(join(dir, "subpkg"), { recursive: true });
		writeFileSync(join(dir, "subpkg", "marker.txt"), "SUBPKG_OK", "utf8");

		const runner = new AcceptanceRunner();
		const run = await runner.runChecks({
			paths,
			taskId: "wf-stateful:checks",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: [
				`cd subpkg && node -e 'const fs = require("node:fs"); console.log("✓ test error handler"); if (fs.readFileSync("marker.txt","utf8") !== "SUBPKG_OK") process.exit(9); console.error("FAIL subpkg integration mismatch"); process.exit(3)'`,
			],
		});
		expect(run.ok).toBe(false);
		expect(run.results).toHaveLength(1);
		expect(run.firstFailure!.exitCode).toBe(3);
		expect(run.firstFailure!.errorSnippet).toContain("FAIL subpkg integration mismatch");
		expect(run.firstFailure!.stderrTail).toContain("FAIL subpkg integration mismatch");
	});

	it("exposes structured failedCheck (exitCode, failedStep, totalSteps, command, durationMs, stderrTail, logRef) in get_wf JSON and blocked card for multi-step run gates", async () => {
		const dir = freshTemplateRepo("gate-json-structured", {
			branch: "master",
			files: { "a.ts": "export const a = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Min", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMessages.push(text);
				return true;
			},
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);

		const created = await rt.createWf("boss", {
			name: "multi-step-gate",
			nodes: {
				checks: {
					run: [
						`node -e 'console.log("step1 biome ok")'`,
						`node -e 'console.log("step2 tsc ok")'`,
						`node -e 'console.error("ERR_E2E: pi test failed at line 42"); process.exit(2)'`,
					],
				},
			},
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		await waitFor(
			() => {
				const st = readWorkflowLedger(paths).workflows[wfId]?.nodes.checks?.state;
				return st === "blocked" || st === "failed";
			},
			10_000,
			"checks blocked",
		);

		// Verify Boss [WF BLOCKED] card carries the exact failing step, exit code, stderr tail, and log path.
		await waitFor(() => bossMessages.some((m) => m.includes("[WF BLOCKED]")), 5_000, "boss blocked receipt");
		const receipt = bossMessages.join("\n");
		expect(receipt).toContain("[step 3/3]");
		expect(receipt).toContain("exit 2");
		expect(receipt).toContain("ERR_E2E: pi test failed at line 42");
		expect(receipt).toContain("Log:");

		// Verify `get_wf({ wfId, format: "json" })` exposes the structured `failedCheck` payload.
		const jsonText = rt.getWfText("boss", { wfId, format: "json" });
		const parsed = JSON.parse(jsonText) as {
			workflows?: Array<{
				nodes?: Array<{
					id: string;
					failedCheck?: {
						exitCode: number | null;
						failedStep: number;
						totalSteps: number;
						command: string;
						durationMs: number;
						errorSnippet?: string;
						stderrTail?: string;
						logRef?: string;
					};
				}>;
			}>;
			workflow?: {
				nodes?: Array<{
					id: string;
					failedCheck?: {
						exitCode: number | null;
						failedStep: number;
						totalSteps: number;
						command: string;
						durationMs: number;
						errorSnippet?: string;
						stderrTail?: string;
						logRef?: string;
					};
				}>;
			};
		};
		const wfObj = parsed.workflow ?? parsed.workflows?.[0];
		const checksNode = wfObj?.nodes?.find((n) => n.id === "checks");
		expect(checksNode?.failedCheck).toBeDefined();
		expect(checksNode!.failedCheck!.exitCode).toBe(2);
		expect(checksNode!.failedCheck!.failedStep).toBe(3);
		expect(checksNode!.failedCheck!.totalSteps).toBe(3);
		expect(checksNode!.failedCheck!.command).toContain("ERR_E2E: pi test failed at line 42");
		expect(checksNode!.failedCheck!.stderrTail).toContain("ERR_E2E: pi test failed at line 42");
		expect(checksNode!.failedCheck!.logRef).toContain("acceptance/");
		expect(checksNode!.failedCheck!.durationMs).toBeGreaterThanOrEqual(0);

		// Also verify a single compound stateless `&&` command auto-expands into per-step attribution in `failedCheck`.
		const createdCompound = await rt.createWf("boss", {
			name: "compound-and-gate",
			nodes: {
				checks: {
					run: [
						`node -e 'console.log("biome ok")' && node -e 'console.log("tsc ok")' && node -e 'console.error("FAIL pi-e2e compound"); process.exit(4)'`,
					],
				},
			},
		});
		expect(createdCompound.ok, createdCompound.message).toBe(true);
		const compoundId = createdCompound.wfId!;
		await waitFor(
			() => readWorkflowLedger(paths).workflows[compoundId]?.nodes.checks?.state === "blocked",
			10_000,
			"compound checks blocked",
		);
		const compoundParsed = JSON.parse(rt.getWfText("boss", { wfId: compoundId, format: "json" })) as typeof parsed;
		const compoundChecks = (compoundParsed.workflow ?? compoundParsed.workflows?.[0])?.nodes?.find(
			(n) => n.id === "checks",
		);
		expect(compoundChecks?.failedCheck?.failedStep).toBe(3);
		expect(compoundChecks?.failedCheck?.totalSteps).toBe(3);
		expect(compoundChecks?.failedCheck?.exitCode).toBe(4);
		expect(compoundChecks?.failedCheck?.command).toContain("FAIL pi-e2e compound");
		expect(compoundChecks?.failedCheck?.command).not.toContain("biome ok");
		expect(compoundChecks?.failedCheck?.stderrTail).toContain("FAIL pi-e2e compound");
	});
});
