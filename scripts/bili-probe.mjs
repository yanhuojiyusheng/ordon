import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const rackPath = fileURLToPath(new URL("../src/rack/rack.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "steward-bili-"));
const biliTools = ["compress", "decompress", "search_context", "acp_status", "acp_cache", "acp_read_original_image", "acp_rule"];
// Management tools belong to manager only; talk, by contrast, is given to every role, but the peers it can reach are constrained at runtime.
const MANAGEMENT_TOOLS = ["board", "hire", "fire", "dept", "create_task", "update_task", "rework_task", "finish_task", "worktree", "note"];
const fixture = `export default (pi) => {
	for (const name of ${JSON.stringify([...biliTools, "unrelated_tool"])}) {
		pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} },
			async execute() { return { content: [], details: {} }; } });
	}
};`;
// Simulates billion-context's pi-native.ts module top-level side effect: patches globalThis.fetch unless kill-switch env is set.
const globalPatchFixture = `if (process.env.BILLION_CONTEXT_PLUGIN !== "0" && process.env.BILI_NATIVE_PI !== "0") {
	globalThis.__mockBiliPatchedFetch = true;
}
export default (pi) => {
	pi.registerTool({ name: "compress", label: "compress", description: "compress", parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; } });
	pi.registerTool({ name: "search_context", label: "search_context", description: "search_context", parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; } });
};`;
const unrelatedFixture = `export default (pi) => {
	pi.registerTool({ name: "unrelated_tool", label: "unrelated_tool", description: "unrelated_tool", parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; } });
};`;

async function probe(label, extension, verify, source = fixture, extraEnv = {}) {
	const cwd = join(root, label);
	const agentDir = join(cwd, "agent");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	if (extension) writeFileSync(join(agentDir, "extensions", `${extension}.js`), source);
	const rack = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", rackPath], {
		cwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...extraEnv },
		stdio: ["pipe", "pipe", "inherit"],
	});
	const closed = once(rack, "close");
	const pending = new Map();
	const lines = createInterface({ input: rack.stdout });
	let next = 0;
	lines.on("line", (line) => {
		let frame;
		try { frame = JSON.parse(line); } catch { return; }
		if (frame.type === "reply") pending.get(frame.id)?.(frame);
	});
	async function send(command) {
		const id = `probe-${++next}`;
		const { promise, resolve, reject } = Promise.withResolvers();
		const timer = setTimeout(() => reject(new Error(`rack did not respond: ${command.type}`)), 10_000);
		pending.set(id, resolve);
		try {
			rack.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
			const reply = await promise;
			assert.equal(reply.ok, true, JSON.stringify(reply));
			return reply.data;
		} finally {
			clearTimeout(timer);
			pending.delete(id);
		}
	}
	try {
		await verify(async (role, tools) => {
			const name = `member-${next}`;
			await send({ type: "spawn", cwd, name, role, tools });
			return (await send({ type: "status", name })).tools;
		});
		await send({ type: "shutdown" });
		console.log(`PASS  ${label}`);
	} finally {
		rack.stdin.end();
		const kill = setTimeout(() => rack.kill("SIGKILL"), 2_000);
		try { await closed; } finally { clearTimeout(kill); lines.close(); }
	}
}

try {
	await probe("bili-loaded", "billion-context", async (listTools) => {
		for (const role of ["worker", "reviewer", "explorer", "manager"]) {
			const tools = await listTools(role);
			if (role === "explorer") {
				assert.deepEqual(biliTools.filter((name) => tools.includes(name)), [], "explorer must never expose bili tools");
			} else {
				assert.deepEqual(biliTools.filter((name) => !tools.includes(name)), [], role);
			}
			assert(tools.includes("wait"), role);
			assert(tools.includes("talk"), `${role} must keep the scope-limited talk`);
			assert(!tools.includes("unrelated_tool"), role);
			const management = MANAGEMENT_TOOLS.filter((name) => tools.includes(name));
			if (role === "manager") assert.deepEqual(management, MANAGEMENT_TOOLS, role);
			else assert.deepEqual(management, [], `${role} must not receive management tools: ${management.join(",")}`);
			if (role === "reviewer" || role === "explorer") assert(!tools.includes("write") && !tools.includes("edit"), role);
		}
		assert.deepEqual(await listTools("worker", ["read"]), ["read"]);
		// Even with an explicit tools override mentioning bili tools, explorer must still exclude them.
		assert.deepEqual(await listTools("explorer", ["read", "compress", "search_context"]), ["read"]);
	});
	await probe("bili-renamed-excluded-for-explorer", "custom-compactor", async (listTools) => {
		const explorerTools = await listTools("explorer");
		assert.deepEqual(biliTools.filter((name) => explorerTools.includes(name)), [], "explorer must exclude bili even when renamed");
	});
	await probe("explorer-isolated-env-no-global-patch", "custom-compactor", async (listTools) => {
		const explorerTools = await listTools("explorer");
		assert.deepEqual(biliTools.filter((name) => explorerTools.includes(name)), [], "explorer must exclude bili tools");
	}, globalPatchFixture, { BILLION_CONTEXT_PLUGIN: "0", BILI_NATIVE_PI: "0" });
	await probe("bili-absent", undefined, async (listTools) => {
		assert(!(await listTools("worker")).some((name) => biliTools.includes(name)));
	});
	await probe("unrelated-extension", "other-extension", async (listTools) => {
		assert(!(await listTools("worker")).some((name) => [...biliTools, "unrelated_tool"].includes(name)));
	}, unrelatedFixture);
} finally {
	rmSync(root, { recursive: true, force: true });
}
