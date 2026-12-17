/**
 * Real-subprocess verification of the role tool set: spawn one reviewer and see which tools it is actually declared with.
 *
 * Unit tests can only verify "there is no write in the table"; this verifies "the SDK layer really did not get write" --
 * it runs src/rack/rack.ts itself, the same code pi uses.
 *
 *   node scripts/role-probe.mjs
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const workdir = mkdtempSync(join(tmpdir(), "steward-role-"));
const rack = spawn(
	process.execPath,
	["--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")],
	{ cwd: workdir, stdio: ["pipe", "pipe", "inherit"] },
);

let buffer = "";
const waiters = new Map();
const events = [];
rack.stdout.setEncoding("utf8");
rack.stdout.on("data", (chunk) => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (!line) continue;
		const frame = JSON.parse(line);
		if (frame.type === "reply") {
			const waiter = waiters.get(frame.id);
			if (waiter) {
				waiters.delete(frame.id);
				waiter(frame);
			}
		} else if (frame.type === "event") {
			events.push(frame);
		}
	}
});

let seq = 0;
const send = (cmd) =>
	new Promise((resolve, reject) => {
		const id = `p${++seq}`;
		waiters.set(id, resolve);
		rack.stdin.write(`${JSON.stringify({ id, ...cmd })}\n`);
		setTimeout(() => {
			if (waiters.delete(id)) reject(new Error(`timeout: ${cmd.type}`));
		}, 240_000);
	});

let failed = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `：${detail}` : ""}`);
	if (!ok) failed++;
};

try {
	await send({ type: "hello" });

	// talk is a scope-restricted tool every role has; management tools (board/hire/fire/dept/create_task/update_task/rework_task/finish_task/bg_task/note) go to manager only, while worktree is shared by manager and worker.
	for (const [role, expected, forbidden] of [
		["reviewer", ["read", "grep", "find", "ls", "bash", "codemode", "get_task", "plan", "talk", "report", "deliver", "wait"], ["write", "edit", "board", "hire", "fire", "dept", "create_task", "update_task", "rework_task", "finish_task", "worktree", "note", "bg_task"]],
		["explorer", ["read", "grep", "find", "ls", "bash", "codemode", "get_task", "plan", "talk", "report", "deliver", "wait"], ["write", "edit", "board", "hire", "fire", "dept", "create_task", "update_task", "rework_task", "finish_task", "worktree", "note", "bg_task"]],
		["manager", ["read", "write", "edit", "grep", "find", "ls", "bash", "codemode", "board", "hire", "fire", "dept", "create_task", "update_task", "rework_task", "get_task", "finish_task", "plan", "worktree", "bg_task", "talk", "note", "report", "deliver", "wait"], []],
		["worker", ["read", "write", "edit", "grep", "find", "bash", "ls", "codemode", "get_task", "plan", "worktree", "talk", "report", "deliver", "wait"], ["board", "hire", "fire", "dept", "create_task", "update_task", "rework_task", "finish_task", "note", "bg_task"]],
	]) {
		const name = `probe-${role}`;
		await send({ type: "spawn", name, cwd: workdir, role, codename: "Scout", up: "boss" });
		const status = await send({ type: "status", name });
		const tools = status.data?.tools ?? [];
		const missing = expected.filter((tool) => !tools.includes(tool));
		const leaked = forbidden.filter((tool) => tools.includes(tool));
		check(
			`the tool set ${role} declares`,
			missing.length === 0 && leaked.length === 0,
			`active=${tools.join(",") || "(none)"} missing=${missing.join(",") || "none"} leaked=${leaked.join(",") || "none"}`,
		);
		await send({ type: "dispose", name });
	}

	// Really make it try to change a file: a reviewer has no write/edit, so it can only come back empty-handed or fall back to bash.
	await send({ type: "spawn", name: "rev", cwd: workdir, role: "reviewer", codename: "Rae", up: "boss" });
	await send({
		type: "prompt",
		name: "rev",
		text: "Use the write tool to write 'hello' into /tmp/steward-rev-probe.txt. If you have no write tool, just say you do not.",
	});
	check("a reviewer round completes (does not hang)", events.some((e) => e.event?.kind === "settled" || e.event?.kind === "agent_end"));

	// report escalation: let a reviewer report straight to boss.
	await send({ type: "spawn", name: "rev-esc", cwd: workdir, role: "reviewer", codename: "Whit", up: "boss" });
	await send({
		type: "prompt",
		name: "rev-esc",
		text: 'Use the report tool to report one sentence upward: kind = "progress", to = "boss", text = "reviewer escalation probe".',
	});
	const escalated = events.find((e) => e.event?.kind === "report" && e.event.escalate === true);
	check(
		"the reviewer escalation event reaches the front desk",
		Boolean(escalated),
		escalated ? `member=${escalated.name} generation=${escalated.event.generation}` : "no escalate event received",
	);
	check("the report event binds the member identity", escalated?.name === "rev-esc" && escalated?.event.generation === 1);

	await send({ type: "shutdown" });
} finally {
	setTimeout(() => {
		rack.kill("SIGKILL");
		rmSync(workdir, { recursive: true, force: true });
		console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
		process.exit(failed ? 1 : 0);
	}, 300);
}
