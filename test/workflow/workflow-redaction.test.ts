import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as pathsModule from "../../src/project/paths.ts";
import { bossBufferFile, pauseStateFile, stewardPaths } from "../../src/project/paths.ts";
import { RackNotSentError } from "../../src/rack/host.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { buildSharedFact, formatFacts, readFacts, recordFact } from "../../src/workflow/facts.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { handoverFile } from "../../src/workflow/handover.ts";
import * as metricsModule from "../../src/workflow/metrics.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";
import { buildTeam, freshGitProject, runtimeInternals, stubPool } from "./_ledger-fixture.ts";

describe("facts-redaction", () => {
	const SECRET = "{{SECRET_r3td7m4k}}";

	function freshFactsPaths(tag: string) {
		const dir = mkdtempSync(join(tmpdir(), `steward-facts-redaction-${tag}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		return { dir, paths };
	}

	it("buildSharedFact and recordFact redact credentials from task goals before persisting to facts.json", () => {
		const { dir, paths } = freshFactsPaths("build");
		try {
			const fact = buildSharedFact({
				taskId: "t-fact-1",
				member: "w1",
				codename: "Ada",
				taskText: `Deploy with --api-key ${SECRET} and Authorization: Bearer ${SECRET}`,
				reply: `Finished with --password ${SECRET}`,
				reportFileName: "report.md",
				at: 1,
			});
			expect(fact.goal, "normalizeGoal must redact credentials before clipping").not.toContain(SECRET);
			expect(fact.goal).toContain("[REDACTED]");
			expect(fact.summary, "summary redaction stays intact through buildSharedFact").not.toContain(SECRET);

			recordFact(paths, fact);
			const stored = readFileSync(paths.facts, "utf8");
			expect(stored, "facts.json must never persist raw credentials").not.toContain(SECRET);
			const injected = formatFacts(readFacts(paths));
			expect(injected, "formatFacts must not inject raw credentials").not.toContain(SECRET);
			expect(injected).toContain("[REDACTED]");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("recordFact, readFacts, and formatFacts redact direct and legacy stored fact credentials", () => {
		const { dir, paths } = freshFactsPaths("legacy");
		try {
			recordFact(paths, {
				taskId: "t-fact-2",
				member: "w1",
				codename: "Ada",
				goal: `Run --token ${SECRET}`,
				summary: `Leaked Authorization: Bearer ${SECRET}`,
				report: "report.md",
				at: 1,
			});
			expect(readFileSync(paths.facts, "utf8")).not.toContain(SECRET);
			expect(formatFacts(readFacts(paths))).not.toContain(SECRET);

			writeFileSync(
				paths.facts,
				JSON.stringify({
					version: 1,
					facts: [
						{
							taskId: "t-fact-3",
							member: "w1",
							codename: "Ada",
							goal: `Use --password ${SECRET}`,
							summary: `Call curl --user deploy:${SECRET} https://example.com`,
							report: "report.md",
							worktreeBranch: `feature-token=${SECRET}`,
							touchedFiles: [`src/token=${SECRET}/file.ts`],
							at: 1,
						},
					],
				}),
			);
			const legacy = readFacts(paths);
			expect(legacy[0]?.goal).not.toContain(SECRET);
			expect(legacy[0]?.summary).not.toContain(SECRET);
			expect(legacy[0]?.worktreeBranch).not.toContain(SECRET);
			expect(legacy[0]?.touchedFiles?.join(" ")).not.toContain(SECRET);
			const rendered = formatFacts(legacy);
			expect(rendered).not.toContain(SECRET);
			expect(formatFacts([{ ...legacy[0]!, goal: `Manual --api-key ${SECRET}` }])).not.toContain(SECRET);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("finish-merge-message-redaction", () => {
	/**
	 * Regression for Rhea R4 (M13 redaction red line): finish_wf(merge: true) custom commit messages
	 * (and the worktree snapshot commit that carries them) were passed to git verbatim, persisting
	 * credentials in git history. Every commit message must go through `redactCommandSecrets` before
	 * reaching git, matching `checkpointWorktreeCommit`.
	 */

	const RAW_MESSAGE = "feat: update config Authorization: Bearer tok_live_abcdef123456";

	function git(cwd: string, args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	}

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (member: string, taskId: string, summary: string, edit: () => void) => {
			edit();
			const sender = rt.reload().members[member]!;
			const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
			const out = (
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							m: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion?: number;
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			if (out.ok) {
				const done = gates.get(member);
				if (done) {
					gates.delete(member);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};
		return { dir, paths, rt, waitRunning, deliverAs };
	}

	it("redacts the finish_wf(merge:true) squash commit message before writing git history", async () => {
		const h = makeHarness("steward-merge-msg-squash-");
		const created = await h.rt.createWf("boss", {
			nodes: { write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const taskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.write!.taskId!;
		const delivered = h.deliverAs("w1", taskId, "Edited a.ts", () => {
			writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
		});
		expect(delivered.ok, delivered.text).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "awaiting settlement");

		const fin = await h.rt.finishWf("boss", { wfId, merge: true, message: RAW_MESSAGE });
		expect(fin.ok, fin.message).toBe(true);
		const body = git(h.dir, ["log", "-1", "--format=%B"]);
		expect(body, "raw credential must never reach git history").not.toContain("tok_live_abcdef123456");
		expect(body).toBe(redactCommandSecrets(RAW_MESSAGE));
	});

	it("redacts snapshot and no-ff merge commit messages of finish_wf(merge:true)", async () => {
		const h = makeHarness("steward-merge-msg-noff-");
		const created = await h.rt.createWf("boss", {
			nodes: { write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const taskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.write!.taskId!;
		const delivered = h.deliverAs("w1", taskId, "Edited a.ts", () => {
			writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
		});
		expect(delivered.ok, delivered.text).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "awaiting settlement");

		const fin = await h.rt.finishWf("boss", { wfId, merge: true, strategy: "no-ff", message: RAW_MESSAGE });
		expect(fin.ok, fin.message).toBe(true);
		// Both the worktree snapshot commit and the --no-ff merge commit carry the custom message.
		const bodies = git(h.dir, ["log", "--format=%B"]);
		expect(bodies, "raw credential must never reach git history").not.toContain("tok_live_abcdef123456");
		expect(bodies).toContain(redactCommandSecrets(RAW_MESSAGE));
	});
});

describe("metrics-redaction", () => {
	/** Build one minimal metric row for redaction tests. */
	function metricRecord(overrides: Partial<TaskMetricRecord> = {}): TaskMetricRecord {
		return {
			version: 1,
			taskId: "t-1",
			member: "worker-1",
			codename: "worker-1",
			role: "worker",
			department: "dept",
			status: "done",
			startedAt: 1_000,
			finishedAt: 2_000,
			durationMs: 1_000,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
			cost: 0.01,
			worktree: false,
			retries: 0,
			...overrides,
		};
	}

	it("metrics persistence: a secret pattern in a model-supplied task title is redacted on disk and on read", () => {
		const { appendTaskMetric, readTaskMetrics } = metricsModule;
		const dir = mkdtempSync(join(tmpdir(), "steward-metrics-redact-"));
		try {
			const paths = pathsModule.stewardPaths(dir);
			const rawTitle = "Fix GITHUB_TOKEN=ghp_abcdefghijklmnop leak";
			const expectedTitle = "Fix GITHUB_TOKEN=[REDACTED] leak";
			appendTaskMetric(paths, metricRecord({ taskId: "t-secret", title: rawTitle }));
			appendTaskMetric(paths, metricRecord({ taskId: "t-redacted", title: expectedTitle }));

			const rawLines = readFileSync(paths.metrics, "utf8")
				.split(/\r?\n/)
				.filter((line) => line.trim());
			expect(rawLines).toHaveLength(2);
			const persisted = JSON.parse(rawLines[0]!) as { title?: string };
			expect(persisted.title).toBe(expectedTitle);
			expect(rawLines[0]).not.toContain("ghp_abcdefghijklmnop");
			// The helper is idempotent, so already-redacted titles stay unchanged through write and read.
			expect(redactCommandSecrets(expectedTitle)).toBe(expectedTitle);

			const rows = readTaskMetrics(paths);
			expect(rows.find((row) => row.taskId === "t-secret")?.title).toBe(expectedTitle);
			expect(rows.find((row) => row.taskId === "t-redacted")?.title).toBe(expectedTitle);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("metrics reads: pre-existing detail and rollup rows with unredacted titles are redacted without double-redaction", () => {
		const { readTaskMetrics, rollupRows } = metricsModule;
		const dir = mkdtempSync(join(tmpdir(), "steward-metrics-legacy-redact-"));
		try {
			const paths = pathsModule.stewardPaths(dir);
			mkdirSync(dirname(paths.metrics), { recursive: true });
			const rawTitle = "Legacy sk-abcdef1234567890 title";
			const expectedTitle = "Legacy [REDACTED] title";
			writeFileSync(paths.metrics, `${JSON.stringify(metricRecord({ taskId: "t-legacy", title: rawTitle }))}\n`, "utf8");
			const rollupTask = {
				...metricRecord({ taskId: "t-folded", title: rawTitle }),
				rows: 2,
				reworkRounds: 1,
				intervals: [[1_000, 2_000] as [number, number]],
			};
			writeFileSync(join(paths.logs, "metrics-rollup.json"), `${JSON.stringify({ version: 1, tasks: [rollupTask] })}\n`, "utf8");

			expect(readTaskMetrics(paths).find((row) => row.taskId === "t-legacy")?.title).toBe(expectedTitle);
			expect(rollupRows(paths).find((row) => row.taskId === "t-folded")?.title).toBe(expectedTitle);
			expect(redactCommandSecrets(expectedTitle)).toBe(expectedTitle);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pause-reason-redaction", () => {
	/**
	 * M13 regression: the pause reason (user/model-supplied text) must be redacted before it is persisted to `pause.json`
	 * and before it is injected into the `[STEWARD ACTIVE]` state block, including when an older build already wrote a
	 * raw reason to disk.
	 */

	const RAW_SECRET = "s3cr3t-pause-reason-value";

	/** A runtime whose member turn stays "running" until `release()` is called, so the team has real work to pause. */
	function makeBusyRuntime(dir: string, sessionId: string) {
		const runtime = runtimeInternals(new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} }));
		stubPool(runtime);
		let release = () => {};
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let startedRunTask = false;
		runtime.pool.abort = async () => {
			release();
		};
		runtime.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
			startedRunTask = true;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			const onAbort = () => release();
			signal?.addEventListener("abort", onAbort, { once: true });
			await hold;
			signal?.removeEventListener("abort", onAbort);
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "finished after the pause window" };
		};
		runtime.start();
		return { runtime, release: () => release(), started: () => startedRunTask };
	}

	async function busyTeam(dir: string, sessionId: string, prompt: string) {
		const entry = makeBusyRuntime(dir, sessionId);
		const runtime = entry.runtime;
		const task = await runtime.createTask("w1", prompt);
		for (let i = 0; i < 2_000 && !entry.started(); i += 1) await new Promise((r) => setImmediate(r));
		return { runtime, release: entry.release, taskId: task.taskId };
	}

	it("redacts a secret in the pause reason before persisting pause.json and injecting the state block", async () => {
		const fixture = freshGitProject("pause-reason-redaction");
		buildTeam(fixture);
		const busy = await busyTeam(fixture.dir, "sess-pause-redact", "long work to pause");
		const reason = `manual pause API_KEY=${RAW_SECRET}`;
		const paused = await busy.runtime.pauseWork(reason);
		expect(paused.ok, `precondition: pause succeeds: ${JSON.stringify(paused)}`).toBe(true);

		const expected = redactCommandSecrets(`manual pause API_KEY=${RAW_SECRET}`);
		expect(expected, "precondition: the helper recognizes the probe secret as credential-shaped").toContain("[REDACTED]");

		const fileText = readFileSync(pauseStateFile(fixture.paths), "utf8");
		expect(fileText, "pause.json must not persist the raw secret").not.toContain(RAW_SECRET);
		expect(JSON.parse(fileText).reason).toBe(expected);

		const block = busy.runtime.stewardState()?.state ?? "";
		expect(block, "the injected state block must carry the redacted reason").toContain(expected);
		expect(block, "the injected state block must not leak the raw secret").not.toContain(RAW_SECRET);
		expect(paused.message, "the pause summary must not echo the raw secret").not.toContain(RAW_SECRET);

		await busy.runtime.resumeWork();
		busy.release();
	});

	it("redacts a raw reason read from a legacy pause.json before injecting it, and keeps benign/empty reasons intact", async () => {
		const fixture = freshGitProject("pause-reason-legacy");
		buildTeam(fixture);
		const file = pauseStateFile(fixture.paths);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				paused: true,
				reason: `legacy pause TOKEN=${RAW_SECRET}`,
				tasks: [],
				talkMembers: [],
				updatedAt: Date.now(),
			}),
			"utf8",
		);

		const runtime = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-pause-legacy", deliverToBoss: () => {} }));
		stubPool(runtime);
		runtime.start();
		expect(runtime.isPaused, "precondition: the legacy pause state is restored").toBe(true);
		const block = runtime.stewardState()?.state ?? "";
		expect(block, "a legacy raw reason must be redacted at injection").toContain(redactCommandSecrets(`legacy pause TOKEN=${RAW_SECRET}`));
		expect(block).not.toContain(RAW_SECRET);

		// A benign reason keeps its exact text; whitespace-only reasons still collapse to "no reason".
		const benign = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-pause-benign", deliverToBoss: () => {} }));
		stubPool(benign);
		benign.start();
		expect(benign.isPaused).toBe(true);
		writeFileSync(file, JSON.stringify({ version: 1, paused: true, reason: "  waiting for user input  ", tasks: [], talkMembers: [], updatedAt: Date.now() }), "utf8");
		benign.reload();
		const benignBlock = benign.stewardState()?.state ?? "";
		expect(benignBlock).toContain("reason: waiting for user input");
		expect(benignBlock).not.toContain("reason:  ");

		writeFileSync(file, JSON.stringify({ version: 1, paused: true, reason: "   ", tasks: [], talkMembers: [], updatedAt: Date.now() }), "utf8");
		benign.reload();
		const emptyBlock = benign.stewardState()?.state ?? "";
		expect(emptyBlock).toContain("Team work is paused");
		expect(emptyBlock).not.toContain("reason:");
	});
});

describe("talk-redaction", () => {
	/**
	 * M13 redaction red line: talk text is model/user content, so every persisted or delivered copy must be redacted
	 * (recipient session, boss-buffer.json, handover.json), exactly like report/deliver.
	 */

	const TOKEN_SUFFIX_36 = "abcdefghijklmnopqrstuvwxyz0123456789";
	const GHP = `ghp_${TOKEN_SUFFIX_36}`;
	const TALK_TEXT = `please check GITHUB_TOKEN=${GHP} before retry`;
	const REDACTED_MARK = "[REDACTED]";

	function stubRuntimePool(runtime: StewardRuntime): void {
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.say = async () => {};
	}

	describe("talk text redaction (M13)", () => {
		it("redacts secrets in the recipient session, the persisted boss buffer and the handover book", async () => {
			const { dir, paths, team } = freshProject("talk-redaction");
			hireMembers(team, paths, [
				{ name: "w1", codename: "Wendy", role: "worker", department: "" },
				{ name: "m1", codename: "Mia", role: "manager", department: "ops" },
				{ name: "w2", codename: "Wally", role: "worker", department: "ops", manager: "m1" },
			]);
			saveTeam(paths, team);

			const inserted: Array<{ target: string; text: string }> = [];
			const runtime = new StewardRuntime({
				cwd: dir,
				deliverToBoss: () => false,
			});
			try {
				stubRuntimePool(runtime);
				runtime.pool.insert = async (target, text) => {
					inserted.push({ target, text });
					if (target === "m1") throw new RackNotSentError("manager rack offline");
					return "";
				};

				// 1) boss -> member talk: the recipient session receives the redacted text.
				const toMember = await runtime.sendTalk("boss", "w1", TALK_TEXT);
				expect(toMember.ok, toMember.message).toBe(true);
				expect(inserted.some((entry) => entry.target === "w1"), "the member session must have been inserted").toBe(true);
				for (const entry of inserted) {
					expect(entry.text, `inserted talk text to ${entry.target} must not carry the plaintext token`).not.toContain(TOKEN_SUFFIX_36);
				}
				expect(inserted[0]?.text).toContain(REDACTED_MARK);

				// 2) member -> boss talk: the persisted boss buffer must be redacted.
				const toBoss = await runtime.sendTalk("w1", "boss", TALK_TEXT);
				expect(toBoss.ok, toBoss.message).toBe(true);
				expect(runtime.persistBossBuffer(), "the undelivered boss copy must be persisted").toBe(1);
				const bufferPath = bossBufferFile(paths);
				expect(existsSync(bufferPath)).toBe(true);
				const bufferJson = readFileSync(bufferPath, "utf8");
				expect(bufferJson, "boss-buffer.json must not contain the plaintext token").not.toContain(TOKEN_SUFFIX_36);
				expect(bufferJson).toContain(REDACTED_MARK);

				// 3) member -> manager talk whose delivery is not sent: the department handover book must be redacted.
				const toManager = await runtime.sendTalk("w2", "m1", TALK_TEXT);
				expect(toManager.ok, toManager.message).toBe(true);
				const handoverPath = handoverFile(paths);
				expect(existsSync(handoverPath), "the unsent manager message must land in handover.json").toBe(true);
				const handoverJson = readFileSync(handoverPath, "utf8");
				expect(handoverJson, "handover.json must not contain the plaintext token").not.toContain(TOKEN_SUFFIX_36);
				expect(handoverJson).toContain(REDACTED_MARK);
			} finally {
				runtime.stop();
			}
		});
	});
});
