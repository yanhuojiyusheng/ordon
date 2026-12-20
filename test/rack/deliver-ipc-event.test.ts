import { expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memberDeliverableFile, memberDeliverablesDir, sessionFile } from "../../src/project/paths.ts";
import type { MemberRpcPayload } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { poolState, rackState } from "./_rack-internals.ts";
import { lastMessage, sseReply, startStubModel } from "../workflow/_worktree-fixture.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The member's own persisted tool-result records: the only structured proof of what the child tool really returned. */
type SessionToolResult = { text: string; toolName?: string; status?: string };
function readSessionToolResults(file: string): SessionToolResult[] {
	if (!existsSync(file)) return [];
	const results: SessionToolResult[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let entry: { type?: string; message?: { role?: string; toolName?: string; content?: unknown; details?: unknown } };
		try {
			entry = JSON.parse(line) as typeof entry;
		} catch {
			continue; // A session tail may be half-written while the child is still flushing.
		}
		if (entry.type !== "message" || entry.message?.role !== "toolResult") continue;
		const content = entry.message.content;
		const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
		const details = entry.message.details as { status?: unknown } | undefined;
		results.push({
			text,
			toolName: entry.message.toolName,
			...(typeof details?.status === "string" ? { status: details.status } : {}),
		});
	}
	return results;
}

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

			// The superior gets the receipt (inline for a short body), and the member's session records the accepted deliver
			// result while ending the turn terminally without an extra follow-up LLM request.
			expect(await until(() => bossReceipts.length > 0, 5_000), `a receipt must reach the superior: ${warnings.join(" | ")}`).toBe(true);
			expect(bossReceipts.at(-1)).toContain(`[deliver v1 from Lin] (task ${created.taskId})`);
			const memberSession = sessionFile(paths, "w1", generation, team.members.w1?.sessionFile);
			expect(
				await until(
					() => readSessionToolResults(memberSession).some((entry) => entry.toolName === "deliver" && entry.text.includes("Delivered v1")),
					5_000,
				),
				`the member's session must record that its deliverable was accepted: ${JSON.stringify(readSessionToolResults(memberSession))}`,
			).toBe(true);
			expect(toolResults, "a terminal deliver must end the turn without sending an extra follow-up LLM request").toEqual([]);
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

it(
	"rack-ipc: a real session abort leaves the member an 'outcome unknown' deliver result, and a stale-view identical retry after a late persist is replayed instead of re-versioned",
	async () => {
		// P1 test gap called out by review: the member-visible wording after a real abort was only asserted at the tool layer, so deleting the
		// `memberRpcCancelReply` mapping in `cancelPendingHostRpcs` (src/rack/rack.ts:403-411) left every real-IPC case green. Here the real rack
		// child's own persisted session file must carry the unknown-outcome guidance (with its request id), and the stale-view retry that follows
		// must not allocate a second version.
		const { dir, paths, team } = freshProject("deliver-ipc-unknown");
		hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const toolResults: string[] = [];
		let retryTaskId = "";
		let phase: "initial" | "retry" | "done" = "initial";
		const stub = await startStubModel(async (request, response) => {
			const last = await lastMessage(request);
			if (last.role === "tool") toolResults.push(last.text);
			if (last.role !== "tool" && phase === "retry") {
				phase = "done";
				sseReply(
					response,
					"deliver-ipc-unknown",
					{
						tool_calls: [
							{
								index: 0,
								id: "deliver-ipc-unknown-retry-call",
								type: "function",
								function: {
									name: "deliver",
									arguments: JSON.stringify({ taskId: retryTaskId, summary: "revised ambiguous body" }),
								},
							},
						],
					},
					"tool_calls",
				);
			} else if (last.role !== "tool" && phase === "initial" && last.text.includes("SUBMIT-NOW")) {
				sseReply(
					response,
					"deliver-ipc-unknown",
					{
						tool_calls: [
							{
								index: 0,
								id: "deliver-ipc-unknown-call",
								type: "function",
								function: { name: "deliver", arguments: JSON.stringify({ summary: "ambiguous body" }) },
							},
						],
					},
					"tool_calls",
				);
			} else {
				sseReply(response, "deliver-ipc-unknown", { content: "turn complete" }, "stop");
			}
		});
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const bossReceipts: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-deliver-ipc-unknown",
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

			// The rack persists the cancelled tool result into the member's own session file: that text is the only thing the member can act on.
			const memberSession = sessionFile(paths, "w1", generation);
			const sessionText = (): string => (existsSync(memberSession) ? readFileSync(memberSession, "utf8") : "");
			expect(
				await until(() => sessionText().includes("outcome is unknown"), 10_000),
				`the aborted request must be recorded as outcome-unknown in ${memberSession}: ${sessionText().slice(-800)}`,
			).toBe(true);
			expect(sessionText(), "the cancellation must say the request already left this process").toContain("already been sent");
			const cancelledRequestId = withheld?.[1].requestId;
			expect(cancelledRequestId, "Precondition: the withheld deliver carries a request id").toBeTruthy();
			expect(sessionText(), "the cancellation must carry the request id so the member can correlate it").toContain(cancelledRequestId as string);
			expect(sessionText(), "a cancelled request must never be reported as delivered").not.toContain("Delivered v1");
			// Structured proof, not wording: the child's own tool result record must carry `details.status = "unknown"`.
			const cancelledToolResults = readSessionToolResults(memberSession).filter((entry) => entry.toolName === "deliver");
			expect(cancelledToolResults.length, `the deliver tool result must be persisted in ${memberSession}`).toBeGreaterThan(0);
			expect(
				cancelledToolResults.at(-1)?.status,
				`the real child deliver result must carry details.status=unknown: ${JSON.stringify(cancelledToolResults.at(-1))}`,
			).toBe("unknown");
			expect(toolResults.at(-1) ?? "", `the aborted turn discards its tool message, so nothing may claim success: ${toolResults.at(-1)}`).not.toContain(
				"Delivered v1",
			);
			const deliverablePath = memberDeliverableFile(paths, "w1", created.taskId, 1, generation);
			expect(existsSync(deliverablePath), "an aborted in-flight deliver persists nothing").toBe(false);
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion ?? 0).toBe(0);
			expect(bossReceipts.some((text) => text.includes("[deliver v1")), "no receipt may claim a cancelled delivery").toBe(false);

			// The ambiguous half: the host persists the withheld request after the abort, exactly the race the member could not observe.
			rt.handleMemberRpc = originalHandle;
			if (!withheld) throw new Error("Precondition: the deliver request must have been withheld");
			const [withheldMember, withheldRequest] = withheld;
			const late = await originalHandle(withheldMember, withheldRequest);
			expect(late.ok, `the late-persisted deliver must commit: ${late.text}`).toBe(true);
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion).toBe(1);
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableDigest, "the committed digest is the durable idempotency key").toMatch(
				/^[0-9a-f]{64}$/,
			);

			// A late retry from the *refreshed* view with a different body (no `reworkResponse`) must stay fail-closed at the host:
			// no second version is allocated and no duplicate of the committed body is written. A *stale-view* identical retry
			// (same `expectedVersion`, digest match) is replayed instead; that half is covered by the restarted-host and withheld-reply cases.
			retryTaskId = created.taskId;
			phase = "retry";
			await rt.settlePending(20_000);
			const followUp = await rt.sendTalk("boss", "w1", "RETRY-CHANGED: hand in a revised deliverable");
			expect(followUp.ok, `the follow-up talk must reach the member: ${JSON.stringify(followUp)}`).toBe(true);
			expect(
				await until(() => toolResults.some((text) => text.includes("reworkResponse")), 20_000),
				`a late retry must be refused, not silently re-versioned: ${JSON.stringify(toolResults.slice(-3))}`,
			).toBe(true);
			expect(toolResults.at(-1) ?? "", "the refusal must state the missing requirement").toContain("reworkResponse");
			expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion, "no second version may be allocated").toBe(1);
			const versioned = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
				(name) => name.includes(created.taskId) && /\.v\d+\.md$/.test(name),
			);
			expect(versioned.sort(), `exactly one versioned file: ${versioned.join(", ")}`).toEqual([`${created.taskId}.v1.md`]);
		} finally {
			await stub.close();
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	},
	120_000,
);
/** Shared harness for the two remaining real cancel call sites (rack shutdown, foreground pipe close). */
async function inFlightDeliverProject(
	label: string,
	body: (ctx: {
		rt: StewardRuntime;
		paths: ReturnType<typeof freshProject>["paths"];
		taskId: string;
		generation: number;
	}) => Promise<void>,
): Promise<void> {
	const { dir, paths, team } = freshProject(label);
	hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const stub = await startStubModel(async (request, response) => {
		const last = await lastMessage(request);
		const submit = last.role !== "tool" && last.text.includes("SUBMIT-NOW");
		if (submit)
			sseReply(
				response,
				label,
				{
					tool_calls: [
						{
							index: 0,
							id: `${label}-call`,
							type: "function",
							function: { name: "deliver", arguments: JSON.stringify({ summary: "must stay unknown" }) },
						},
					],
				},
				"tool_calls",
			);
		else sseReply(response, label, { content: submit ? "" : "turn complete" }, "stop");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const bossReceipts: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${label}`,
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
		let rpcStarted = false;
		let withheld: [string, MemberRpcPayload] | undefined;
		rt.handleMemberRpc = (member, request) => {
			rpcStarted = true;
			withheld = [member, request];
			return new Promise<never>(() => {});
		};
		const created = await rt.createTask("w1", "SUBMIT-NOW: hand in the deliverable");
		const generation = team.members.w1?.generation ?? 1;
		expect(await until(() => rpcStarted, 20_000), "the member must reach the host RPC before the cancel").toBe(true);
		await body({ rt, paths, taskId: created.taskId, generation });
		// Host-side invariants hold for every cancel call site: nothing persisted, nothing notified.
		expect(existsSync(memberDeliverableFile(paths, "w1", created.taskId, 1, generation)), "a cancelled deliver persists nothing").toBe(false);
		expect(readTaskLedger(paths).get(created.taskId)?.deliverableVersion ?? 0).toBe(0);
		expect(bossReceipts.some((text) => text.includes("[deliver v1")), `no receipt may claim a cancelled delivery: ${JSON.stringify(bossReceipts)}`).toBe(
			false,
		);
		expect(withheld, "Precondition: the deliver request must have been withheld").toBeTruthy();
	} finally {
		await stub.close();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
}

it(
	"rack-ipc: a closed foreground input pipe cancels an in-flight deliver with the pipe-close reason at the real call site",
	async () => {
		// The rack's own `process.stdin.on("end")` handler is the call site; ending the rack child's stdin from the host is the real trigger.
		await inFlightDeliverProject("deliver-ipc-pipe-close", async ({ rt, paths, generation }) => {
			const rackName = poolState(rt.pool).memberRack.get("w1");
			const rack = rackName ? poolState(rt.pool).racks.get(rackName) : undefined;
			const child = rackState(rack).child;
			expect(child, "the rack child must be running").toBeTruthy();
			(child!.stdin as unknown as { end(): void }).end();
			const memberSession = sessionFile(paths, "w1", generation);
			const cancelled = (): boolean =>
				readSessionToolResults(memberSession).some((entry) => entry.status === "unknown" && entry.text.includes("input pipe is closed"));
			expect(await until(cancelled, 15_000), `the child must record the pipe-close cancel: ${readSessionToolResults(memberSession).at(-1)?.text}`).toBe(true);
		});
	},
	60_000,
);

it(
	"rack-ipc: a rack shutdown cancels an in-flight deliver as an unknown outcome at the real call site",
	async () => {
		await inFlightDeliverProject("deliver-ipc-shutdown", async ({ rt, paths, generation }) => {
			await rt.pool.shutdownAndWait();
			const memberSession = sessionFile(paths, "w1", generation);
			const cancelled = (): boolean =>
				readSessionToolResults(memberSession).some((entry) => entry.status === "unknown" && entry.text.includes("rack is shutting down"));
			expect(await until(cancelled, 15_000), `the child must record the shutdown cancel: ${readSessionToolResults(memberSession).at(-1)?.text}`).toBe(true);
		});
	},
	60_000,
);
