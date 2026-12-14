import { expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memberDeliverableFile, memberDeliverablesDir } from "../../src/project/paths.ts";
import type { MemberRpcPayload } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { lastMessage, sseReply, startStubModel } from "../workflow/_worktree-fixture.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

it(
	"rack-ipc: a real rack child's deliver reaches the host end to end — persisted version file, ledger pointer, and superior receipt",
	async () => {
		// Defect site: `deliver` was absent from `RACK_EVENT_KINDS`, so the host's `isRackEvent` frame filter dropped the
		// member's deliver event at the IPC boundary — the deliverable was never persisted nor forwarded, while the member
		// was told "Delivered v1" (silent loss). Full path exercised here: real rack child → stub model tool call → event frame
		// on stdout → host `handleLine` → `StewardRuntime.delivery.deliverDeliverable` → `.vN.md` file + ledger pointer + receipt.
		const { dir, paths, team } = freshProject("deliver-ipc");
		hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const toolResults: string[] = [];
		const stub = await startStubModel(async (request, response) => {
			const last = await lastMessage(request);
			if (last.role === "tool") toolResults.push(last.text);
			// The first assistant step hands in the deliverable; the tool result then gets plain text so the turn can settle.
			const submit = last.role !== "tool" && last.text.includes("SUBMIT-NOW");
			if (submit) sseReply(response, "deliver-ipc", {
				tool_calls: [
					{
						index: 0,
						id: "deliver-ipc-call",
						type: "function",
						function: { name: "deliver", arguments: JSON.stringify({ summary: "ipc regression deliverable" }) },
					},
				],
			}, "tool_calls");
			else sseReply(response, "deliver-ipc", { content: submit ? "" : "turn complete" }, "stop");
		});
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const bossReceipts: string[] = [];
		const warnings: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-deliver-ipc",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossReceipts.push(text);
			},
			onWarning: (text) => {
				warnings.push(text);
			},
		});
		trackRuntime(rt);
		try {
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: { stub: { baseUrl: stub.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "probe", reasoning: false }] } },
				}),
			);
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "probe" }));
			process.env.PI_CODING_AGENT_DIR = agentDir;
			rt.start();

			const created = await rt.createTask("w1", "SUBMIT-NOW: hand in the deliverable");
			await rt.settlePending(60_000);
			// The host writes into the sender's lifecycle directory: a freshly hired member carries no generation yet, so it resolves to 1.
			const generation = team.members.w1?.generation ?? 1;
			const deliverablePath = memberDeliverableFile(paths, "w1", created.taskId, 1, generation);
			expect(
				await until(() => existsSync(deliverablePath), 10_000),
				`the deliverable must be persisted on the host: ${warnings.join(" | ")}`,
			).toBe(true);
			const doc = readFileSync(deliverablePath, "utf8");
			expect(doc).toContain(`# Deliverable: ${created.taskId} (v1)`);
			expect(doc).toContain("ipc regression deliverable");

			// Ledger pointer advances to the persisted version, so the next deliver/rework reads the right baseline.
			const rec = readTaskLedger(paths).get(created.taskId);
			expect(rec?.deliverableVersion, `the ledger must record the persisted version: ${JSON.stringify(rec)}`).toBe(1);
			expect(rec?.deliverablePath).toBe(deliverablePath);

			// The superior gets the receipt (inline for a short body), and the member is told the delivery was accepted.
			expect(await until(() => bossReceipts.length > 0, 5_000), `a receipt must reach the superior: ${warnings.join(" | ")}`).toBe(true);
			expect(bossReceipts.at(-1)).toContain(`[deliver v1 from Lin] (task ${created.taskId})`);
			expect(toolResults.some((text) => text.includes("Delivered v1")), `the member must be told its deliverable was accepted: ${JSON.stringify(toolResults)}`).toBe(true);
		} finally {
			try {
				chmodSync(memberDeliverablesDir(paths, "w1", 1, undefined), 0o755);
			} catch {
				// Best effort: the fixture removes the temp dir anyway.
			}
			await stub.close();
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	},
	60_000,
);
it(
	"rack-ipc: a real rack child's deliver is refused when the host cannot persist the ledger — no success claim, no deliverable file, no receipt",
	async () => {
		// Red/green for the original defect: with the ledger unpersistable the host used to answer nothing and the member still printed
		// "Delivered vN" (silent loss). Now the member's tool result must be an explicit refusal and nothing may be left behind.
		const { dir, paths, team } = freshProject("deliver-ipc-ledger-fail");
		hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const toolResults: string[] = [];
		let ledgerBroken = false;
		const stub = await startStubModel(async (request, response) => {
			const last = await lastMessage(request);
			if (last.role === "tool") toolResults.push(last.text);
			const submit = last.role !== "tool" && last.text.includes("SUBMIT-NOW");
			if (submit && !ledgerBroken) {
				// Break the persistence surface only after the task exists: the ledger stays readable (the member's local binding still works),
				// while the host cannot write the versioned deliverable file — the exact "persisted nothing but claimed success" case.
				ledgerBroken = true;
				const delDir = memberDeliverablesDir(paths, "w1", 1, undefined);
				mkdirSync(delDir, { recursive: true });
				chmodSync(delDir, 0o555);
			}
			if (submit) sseReply(response, "deliver-ipc-fail", {
				tool_calls: [
					{
						index: 0,
						id: "deliver-ipc-fail-call",
						type: "function",
						function: { name: "deliver", arguments: JSON.stringify({ summary: "must not be claimed" }) },
					},
				],
			}, "tool_calls");
			else sseReply(response, "deliver-ipc-fail", { content: submit ? "" : "turn complete" }, "stop");
		});
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const bossReceipts: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-deliver-ipc-fail",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossReceipts.push(text);
			},
			onWarning: () => {},
		});
		trackRuntime(rt);
		try {
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: { stub: { baseUrl: stub.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "probe", reasoning: false }] } },
				}),
			);
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "probe" }));
			process.env.PI_CODING_AGENT_DIR = agentDir;
			rt.start();
			const created = await rt.createTask("w1", "SUBMIT-NOW: hand in the deliverable");
			expect(await until(() => toolResults.length > 0, 30_000), `the member must get a deliver tool result: ${JSON.stringify(toolResults)}`).toBe(true);
			const deliverResult = toolResults.at(-1) ?? "";
			expect(deliverResult, "the member must be told the delivery was refused, never that it succeeded").not.toContain("Delivered v");
			expect(deliverResult.toLowerCase()).toContain("record");
			// Nothing was persisted: no deliverable file and no receipt to the superior.
			expect(existsSync(memberDeliverableFile(paths, "w1", created.taskId, 1, 1))).toBe(false);
			// The refusal must never surface upstream as a delivery (the member's ordinary turn-end reply receipt is not a deliver claim).
			expect(bossReceipts.join("\n")).not.toContain("Delivered v");
		} finally {
			try {
				chmodSync(memberDeliverablesDir(paths, "w1", 1, undefined), 0o755);
			} catch {
				// Best effort: the fixture removes the temp dir anyway.
			}
			await stub.close();
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	},
	60_000,
);

it(
	"rack-ipc: an aborted in-flight deliver persists nothing, and once the host does persist it an identical retry never writes a second version",
	async () => {
		// Red/green for the rework P1: `cancelPendingHostRpcs` used to answer a bare "aborted" text with no `details.status`, so the member's deliver
		// tool reported a plain refusal and the model was invited to retry — while the host may already have persisted. Real path exercised: rack child
		// → member_rpc frame → the host deliberately withholds the reply → session abort at the rack → cancellation reply → member's tool result.
		const { dir, paths, team } = freshProject("deliver-ipc-cancel");
		hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const toolResults: string[] = [];
		const stub = await startStubModel(async (request, response) => {
			const last = await lastMessage(request);
			if (last.role === "tool") toolResults.push(last.text);
			const submit = last.role !== "tool" && last.text.includes("SUBMIT-NOW");
			if (submit)
				sseReply(
					response,
					"deliver-ipc-cancel",
					{
						tool_calls: [
							{
								index: 0,
								id: "deliver-ipc-cancel-call",
								type: "function",
								function: { name: "deliver", arguments: JSON.stringify({ summary: "must stay unknown" }) },
							},
						],
					},
					"tool_calls",
				);
			else sseReply(response, "deliver-ipc-cancel", { content: submit ? "" : "turn complete" }, "stop");
		});
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const bossReceipts: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-deliver-ipc-cancel",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossReceipts.push(text);
			},
			onWarning: () => {},
		});
		trackRuntime(rt);
		try {
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: { stub: { baseUrl: stub.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "probe", reasoning: false }] } },
				}),
			);
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "probe" }));
			process.env.PI_CODING_AGENT_DIR = agentDir;
			rt.start();
			// Withhold every member RPC: the deliver stays in flight until the session abort cancels it.
			const originalHandle = rt.handleMemberRpc.bind(rt);
			let rpcStarted = false;
			let withheld: [string, MemberRpcPayload] | undefined;
			rt.handleMemberRpc = (member, request) => {
				rpcStarted = true;
				withheld = [member, request];
				return new Promise<never>(() => {});
			};

			const created = await rt.createTask("w1", "SUBMIT-NOW: hand in the deliverable");
			const generation = team.members.w1?.generation ?? 1;
			expect(await until(() => rpcStarted, 20_000), `the member must reach the host RPC before the abort: ${JSON.stringify(toolResults)}`).toBe(true);
			await rt.pool.abort("w1");

			const deliverablePath = memberDeliverableFile(paths, "w1", created.taskId, 1, generation);
			expect(existsSync(deliverablePath), "an in-flight deliver that was cancelled must not appear on disk").toBe(false);
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion ?? 0).toBe(0);
			expect(bossReceipts.some((text) => text.includes("[deliver v1")), `no receipt may claim a cancelled delivery: ${JSON.stringify(bossReceipts)}`).toBe(false);

			// The aborted turn discards its tool message, so the member-visible wording is asserted at the tool layer
			// (test/tools/deliver-and-report.test.ts). Here the data invariant stands: a cancellation that had persisted nothing stays clean.
			// Now the ambiguous half of P1: the host *does* persist the withheld request after the abort (the race the member cannot see).
			rt.handleMemberRpc = originalHandle;
			if (!withheld) throw new Error("Precondition: the deliver request must have been withheld");
			const [withheldMember, withheldRequest] = withheld;
			const late = await originalHandle(withheldMember, withheldRequest);
			expect(late.ok, `the withheld deliver must persist once the host lets it through: ${late.text}`).toBe(true);
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion).toBe(1);

			// P1 red/green: the member only ever learned "outcome unknown", so it retries the identical body under a fresh requestId — which used
			// to write a second version next to the persisted one. The host must recognize the identical delivery and answer with the committed reply.
			const retry = await originalHandle(withheldMember, { ...withheldRequest, requestId: "retry-after-unknown" });
			expect(retry.ok, `an identical retry after an unknown outcome must not be rejected: ${retry.text}`).toBe(true);
			expect(retry.text, "the retry must be answered with the committed reply, not a new version").toBe(late.text);
			expect(retry.details?.version).toBe(1);
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion, "a duplicate version must never be written").toBe(1);
			const versionedFiles = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
				(name) => name.includes(created.taskId) && /\.v\d+\.md$/.test(name),
			);
			expect(versionedFiles, `exactly one versioned file must exist: ${versionedFiles.join(", ")}`).toHaveLength(1);
		} finally {
			await stub.close();
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	},
	90_000,
);
