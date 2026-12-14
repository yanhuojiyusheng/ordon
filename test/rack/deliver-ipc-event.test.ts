import { expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memberDeliverableFile } from "../../src/project/paths.ts";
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
			await stub.close();
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	},
	60_000,
);
