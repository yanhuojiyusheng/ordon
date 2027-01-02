import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import {
	normalizeStructuredDeliverableData,
	validateOutputData,
	validateOutputSchemaDefinition,
} from "../../src/workflow/output-schema.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

function freshRepo(tag: string): string {
	return freshTemplateRepo(tag, {
		branch: "master",
		files: { "a.ts": "export const a = 1;\n" },
		userName: "Test",
		userEmail: "test@example.com",
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

type GateFn = (outcome: {
	status: "done" | "failed";
	text: string;
	error?: string;
	timeoutContext?: { kind: "idle" | "max" | "overall"; elapsedSeconds: number };
}) => void;

function makeHarness(
	tag: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "explorer" | "manager"; department?: string }>,
) {
	const dir = freshRepo(tag);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		members.map((m) => ({ ...m, department: m.department ?? "" })),
	);
	saveTeam(paths, team);

	const bossNotices: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossNotices.push(text);
			return true;
		},
	});
	trackRuntime(rt);

	const promptsByMember = new Map<string, string[]>();
	const gates = new Map<string, GateFn[]>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member, prompt, _timeoutMs, signal) => {
		const list = promptsByMember.get(member) ?? [];
		list.push(prompt);
		promptsByMember.set(member, list);
		return await new Promise<{
			status: "done" | "failed";
			text: string;
			error?: string;
			timeoutContext?: { kind: "idle" | "max" | "overall"; elapsedSeconds: number };
		}>((resolve) => {
			let settled = false;
			const gate: GateFn = (outcome) => {
				if (settled) return;
				settled = true;
				const q = gates.get(member);
				if (q) {
					const idx = q.indexOf(gate);
					if (idx >= 0) q.splice(idx, 1);
				}
				resolve(outcome);
			};
			const q = gates.get(member) ?? [];
			q.push(gate);
			gates.set(member, q);
			const onAbort = () => gate({ status: "failed", text: "", error: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	const deliverAs = (
		member: string,
		taskId: string,
		summary: string,
		extra: { verdict?: "pass" | "fail"; data?: Record<string, unknown> } = {},
	) => {
		const m = loadTeam(paths).members[member]!;
		const delivery = (
			rt as unknown as {
				delivery: {
					deliverDeliverable(
						sender: typeof m,
						event: Record<string, unknown>,
					): { ok: boolean; text: string; path?: string };
				};
			}
		).delivery;
		return delivery.deliverDeliverable(m, {
			kind: "deliver",
			taskId,
			fields: {
				summary,
				...(extra.verdict ? { verdict: extra.verdict } : {}),
				...(extra.data !== undefined ? { data: extra.data } : {}),
			},
			body: summary,
		});
	};

	const finishTurn = (member: string, outcome: Parameters<GateFn>[0] = { status: "done", text: "done" }) => {
		gates.get(member)?.shift()?.(outcome);
	};

	return { dir, paths, rt, bossNotices, promptsByMember, gates, deliverAs, finishTurn };
}

describe("outputSchema validator", () => {
	it("enforces the deterministic JSON Schema subset and redacts secrets in structured data", () => {
		expect(validateOutputSchemaDefinition({ type: "array" }).ok).toBe(false);
		expect(
			validateOutputSchemaDefinition({
				type: "object",
				properties: { email: { type: "string", format: "email" } },
			}),
		).toMatchObject({ ok: false });
		expect(
			validateOutputSchemaDefinition({
				type: "object",
				properties: { code: { type: "string", pattern: "^[a-z]+$" } },
			}),
		).toMatchObject({ ok: false });

		const schemaRes = validateOutputSchemaDefinition({
			type: "object",
			additionalProperties: false,
			required: ["findings"],
			properties: {
				findings: {
					type: "array",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["severity", "path"],
						properties: {
							severity: { type: "string", enum: ["high", "medium", "low"] },
							path: { type: "string" },
							line: { type: "integer" },
						},
					},
				},
			},
		});
		expect(schemaRes.ok).toBe(true);
		if (!schemaRes.ok) return;

		const bad = validateOutputData(schemaRes.schema, {
			findings: [{ severity: "critical", path: "src/a.ts", line: 1.5 }],
			extra: true,
		});
		expect(bad.ok).toBe(false);
		if (!bad.ok) {
			expect(bad.errors.some((e) => e.includes("data.findings[0].severity"))).toBe(true);
			expect(bad.errors.some((e) => e.includes("data.findings[0].line"))).toBe(true);
			expect(bad.errors.some((e) => e.includes("data.extra"))).toBe(true);
		}

		const redacted = normalizeStructuredDeliverableData({
			note: "leaked ghp_1234567890abcdef1234567890abcdef1234",
		});
		expect(redacted.ok).toBe(true);
		if (redacted.ok) {
			expect(String(redacted.data?.note)).not.toContain("ghp_1234567890");
			expect(String(redacted.data?.note)).toContain("[REDACTED]");
		}
	});

	it("preserves prototype-named own keys in normalized structured data and validates with own-key semantics", () => {
		const raw = JSON.parse(
			'{"__proto__":{"token":"[REDACTED]","nested":{"__proto__":"v"}},"constructor":"c","ok":"v"}',
		) as Record<string, unknown>;
		// A real Bearer token built at runtime: redaction must still apply inside a preserved own-key value.
		(raw["__proto__"] as Record<string, unknown>).token = ["Bear", "er ", "runtimevalue123"].join("");
		const normalized = normalizeStructuredDeliverableData(raw);
		expect(normalized.ok).toBe(true);
		if (!normalized.ok) return;
		const data = normalized.data!;
		expect(Object.hasOwn(data, "__proto__")).toBe(true);
		expect(Object.hasOwn(data, "constructor")).toBe(true);
		expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
		const preserved = data["__proto__"] as Record<string, unknown>;
		expect(String(preserved.token)).not.toContain("runtimevalue123");
		expect(String(preserved.token)).toContain("[REDACTED]");
		expect(Object.hasOwn(preserved.nested as Record<string, unknown>, "__proto__")).toBe(true);
		expect(JSON.stringify(data)).toContain('"__proto__"');

		const schemaRes = validateOutputSchemaDefinition(
			JSON.parse(
				'{"type":"object","additionalProperties":false,"required":["__proto__","constructor"],"properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"}}}',
			),
		);
		expect(schemaRes.ok).toBe(true);
		if (!schemaRes.ok) return;
		expect(validateOutputData(schemaRes.schema, JSON.parse('{"__proto__":"v","constructor":"c"}')).ok).toBe(true);
		const wrongType = validateOutputData(schemaRes.schema, JSON.parse('{"__proto__":1,"constructor":"c"}'));
		expect(wrongType.ok).toBe(false);
		if (!wrongType.ok) expect(wrongType.errors.some((e) => e.includes("data.__proto__"))).toBe(true);
		const missing = validateOutputData(schemaRes.schema, JSON.parse('{"__proto__":"v"}'));
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.errors.some((e) => e.includes("data.constructor: missing required property"))).toBe(true);

		// Inherited prototype keywords are not schema declarations.
		const inheritedSchema = Object.assign(Object.create({ const: { a: 1 } }), { type: "object" });
		expect(validateOutputData(inheritedSchema, { a: 2 }).ok).toBe(true);
	});
});

describe("structured delivery (outputSchema + deliver.data) and join: 'settle'", () => {
	it("validates deliver({ data }) in-turn against node outputSchema, pipes data downstream, and exposes outputData in get_wf JSON (live + archived)", async () => {
		const h = makeHarness("struct-deliv", [
			{ name: "e1", codename: "Orion", role: "explorer" },
			{ name: "e2", codename: "Lyra", role: "explorer" },
			{ name: "r1", codename: "Nova", role: "reviewer" },
		]);

		// Reject unsupported JSON Schema keyword and outputSchema on `{ run }` nodes at compile time.
		const badSchema = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "e1", goal: "Audit", outputSchema: { type: "object", properties: { k: { type: "string", pattern: ".*" } } } },
			},
		});
		expect(badSchema.ok).toBe(false);
		expect(badSchema.message).toMatch(/unsupported JSON Schema keyword/i);

		const onRun = await h.rt.createWf("boss", {
			nodes: {
				gate: { run: ["echo ok"], outputSchema: { type: "object" } },
			},
		});
		expect(onRun.ok).toBe(false);

		const auditSchema = {
			type: "object",
			additionalProperties: false,
			required: ["module", "findings"],
			properties: {
				module: { type: "string" },
				findings: {
					type: "array",
					items: {
						type: "object",
						required: ["severity", "path"],
						properties: {
							severity: { type: "string", enum: ["high", "medium", "low"] },
							path: { type: "string" },
						},
					},
				},
			},
		};

		const created = await h.rt.createWf("boss", {
			title: "Structured Fan-Out Audit",
			presets: {
				audit: { readOnly: true, outputSchema: auditSchema },
			},
			nodes: {
				modA: { use: "audit", target: "e1", goal: "Audit module A" },
				modB: { use: "audit", target: "e2", goal: "Audit module B" },
				merge: { join: "settle" },
				agg: { target: "r1", goal: "Synthesize findings" },
			},
			edges: ["modA -> merge", "modB -> merge", "merge -> agg"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		await waitFor(
			() => Boolean(h.gates.get("e1")?.length && h.gates.get("e2")?.length),
			5_000,
			"both explorers running",
		);
		const wfLive = readWorkflowLedger(h.paths).workflows[wfId]!;
		const taskA = wfLive.nodes.modA!.taskId!;
		expect(wfLive.nodes.modB!.taskId).toBeTruthy();
		// Persisted task contract must carry the [OUTPUT SCHEMA] block.
		expect(readTaskLedger(h.paths).get(taskA)?.text).toContain("[OUTPUT SCHEMA — required in deliver({ summary, data })]");

		// 1) Missing `data` or invalid `data` is refused in-turn before persistence.
		const missingRes = h.deliverAs("e1", taskA, "Audited A");
		expect(missingRes.ok).toBe(false);
		expect(missingRes.text).toContain("failed [OUTPUT SCHEMA] validation");

		const invalidRes = h.deliverAs("e1", taskA, "Audited A", {
			data: { module: "auth", findings: [{ severity: "blocker", path: "src/auth.ts" }] },
		});
		expect(invalidRes.ok).toBe(false);
		expect(invalidRes.text).toContain("data.findings[0].severity");

		// 2) Valid `data` succeeds, M13-redacts secrets, persists in deliverable Markdown, and appears in live get_wf JSON.
		const okA = h.deliverAs("e1", taskA, "Audited auth", {
			verdict: "pass",
			data: {
				module: "auth",
				findings: [{ severity: "high", path: "src/auth.ts (leaked ghp_1234567890abcdef1234567890abcdef1234)" }],
			},
		});
		expect(okA.ok, okA.text).toBe(true);
		if (okA.path) {
			const md = readFileSync(okA.path, "utf8");
			expect(md).toContain("## Data");
			expect(md).not.toContain("ghp_1234567890");
			expect(md).toContain("[REDACTED]");
		}
		h.finishTurn("e1");

		const liveSnap = JSON.parse(h.rt.getWfText("boss", { wfId, format: "json" })) as GetWfJsonSnapshot;
		const modANode = liveSnap.workflow?.nodes?.find((n) => n.id === "modA");
		expect(modANode?.outputData).toEqual({
			module: "auth",
			findings: [{ severity: "high", path: "src/auth.ts (leaked [REDACTED])" }],
		});

		// 3) Branch modB fails at runtime (timeout/crash) -> `join: "settle"` absorbs the read-only failure,
		//    does NOT block the workflow, and advances to `agg` with modA's structured data!
		h.finishTurn("e2", { status: "failed", text: "", error: "timed out", timeoutContext: { kind: "overall", elapsedSeconds: 30 } });
		await waitFor(() => Boolean(h.gates.get("r1")?.length), 5_000, "aggregator activated via settle join");

		const wfAfterJoin = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wfAfterJoin.nodes.modB!.state).toBe("failed");
		expect(wfAfterJoin.nodes.merge!.state).toBe("passed");
		expect(wfAfterJoin.nodes.merge!.outputSummary).toContain("[modB FAILED]");

		const aggTaskId = wfAfterJoin.nodes.agg!.taskId!;
		const aggTaskText = readTaskLedger(h.paths).get(aggTaskId)?.text ?? "";
		expect(aggTaskText).toContain("[UPSTREAM]");
		expect(aggTaskText).toContain('"module":"auth"');
		expect(h.deliverAs("r1", aggTaskId, "Synthesized 1/2 modules (modB timed out)", { verdict: "pass" }).ok).toBe(true);
		h.finishTurn("r1");

		// Pure read-only workflow auto-completes and archives cleanly, preserving `outputData` in history & archived JSON view!
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfId], 5_000, "workflow archived");
		const hist = readWorkflowHistory(h.paths).find((r) => r.id === wfId);
		expect(hist?.status).toBe("completed");
		expect(hist?.nodeSummary.find((n) => n.id === "modA")?.outputData).toEqual({
			module: "auth",
			findings: [{ severity: "high", path: "src/auth.ts (leaked [REDACTED])" }],
		});

		const archivedSnap = JSON.parse(h.rt.getWfText("boss", { wfId, format: "json" })) as GetWfJsonSnapshot;
		expect(archivedSnap.workflow?.nodes?.find((n) => n.id === "modA")?.outputData).toEqual({
			module: "auth",
			findings: [{ severity: "high", path: "src/auth.ts (leaked [REDACTED])" }],
		});
	});

	it("join: 'settle' rejects cancelRest: true and fails cleanly when every incoming branch fails", async () => {
		const h = makeHarness("settle-all-fail", [
			{ name: "e1", codename: "Orion", role: "explorer" },
			{ name: "e2", codename: "Lyra", role: "explorer" },
		]);

		const badCancelRest = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "e1", goal: "A" },
				b: { target: "e2", goal: "B" },
				m: { join: "settle", cancelRest: true },
			},
			edges: ["a -> m", "b -> m"],
		});
		expect(badCancelRest.ok).toBe(false);
		expect(badCancelRest.message).toMatch(/cancelRest cannot be combined with join: "settle"/i);

		const created = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "e1", goal: "Audit A" },
				b: { target: "e2", goal: "Audit B" },
				m: { join: "settle" },
			},
			edges: ["a -> m", "b -> m"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		await waitFor(
			() => Boolean(h.gates.get("e1")?.length && h.gates.get("e2")?.length),
			5_000,
			"both branches running",
		);
		// Fail branch a first: join must stay waiting while b is still running.
		h.finishTurn("e1", { status: "failed", text: "", error: "branch a timed out", timeoutContext: { kind: "overall", elapsedSeconds: 30 } });
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.a?.state === "failed",
			5_000,
			"branch a marked failed",
		);
		expect(readWorkflowLedger(h.paths).workflows[wfId]?.status).toBe("running");
		expect(readWorkflowLedger(h.paths).workflows[wfId]?.nodes.m?.state).toBe("waiting");

		// Now fail branch b too: 0/2 passed -> settle join fails and blocks the workflow cleanly.
		h.finishTurn("e2", { status: "failed", text: "", error: "branch b timed out", timeoutContext: { kind: "overall", elapsedSeconds: 30 } });
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "blocked",
			5_000,
			"workflow blocked when all settle branches failed",
		);
		const blockedWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(blockedWf.nodes.m!.state).toBe("blocked");
		expect(blockedWf.nodes.m!.blockReason).toContain("settle: 0/2 passed");
	});
});
