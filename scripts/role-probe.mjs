/**
 * Real-subprocess verification of the role tool set: spawn one member of each rack role and see which tools it is actually declared with.
 *
 * Unit tests can only verify "there is no write in the table"; this verifies "the SDK layer really did not get write" --
 * it runs src/rack/rack.ts itself, the same code pi uses.
 *
 * The expected and forbidden tool sets are derived from the single authoritative `ROLE_TOOLS` table in
 * src/rack/rack-protocol.ts, never hardcoded, so a contract change cannot leave the assertions behind
 * (the v1 task tools are gone and the v3 management tools must not leak into non-manager roles).
 *
 *   node scripts/role-probe.mjs             # full probe (the prompt rounds need a working model)
 *   node scripts/role-probe.mjs --selfcheck # offline contract self-check only (no model, no rack)
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Load the authoritative role contract from the strip-types sources the rack itself runs (same loader, same bytes). */
function loadRoleContract() {
	const specifier = (rel) => JSON.stringify(pathToFileURL(join(root, rel)).href);
	const source = `Promise.all([import(${specifier("src/rack/rack-protocol.ts")}), import(${specifier("src/rack/member-cwd.ts")})]).then(([protocol, cwd]) => process.stdout.write(JSON.stringify({ roleTools: protocol.ROLE_TOOLS, preambles: Object.keys(cwd.ROLE_PREAMBLES) })))`;
	const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "-e", source], {
		encoding: "utf8",
	});
	return JSON.parse(raw);
}

const { roleTools: ROLE_TOOLS, preambles: PREAMBLE_ROLES } = loadRoleContract();
const ROLE_NAMES = Object.keys(ROLE_TOOLS);
const ALL_ROLE_TOOLS = [...new Set(ROLE_NAMES.flatMap((role) => [...ROLE_TOOLS[role]]))];

/** Expected = what ROLE_TOOLS grants the role; forbidden = every tool the other roles own but this one does not. */
function expectationsFor(role) {
	const expected = [...ROLE_TOOLS[role]];
	const forbidden = ALL_ROLE_TOOLS.filter((tool) => !expected.includes(tool));
	return { expected, forbidden };
}

let failed = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `：${detail}` : ""}`);
	if (!ok) failed++;
};
const finish = () => {
	console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
	process.exit(failed ? 1 : 0);
};

/** Offline contract self-check: the derived tables must cover every microkernel role and guard the v3 management tools. */
function selfcheck() {
	const fiveRoles = ["boss", ...ROLE_NAMES].sort();
	check(
		"the tool contract covers all five microkernel roles (boss foreground plus the rack member roles)",
		ROLE_NAMES.length === 4 && JSON.stringify([...PREAMBLE_ROLES].sort()) === JSON.stringify(fiveRoles),
		`boss=foreground preambles=${PREAMBLE_ROLES.join(",")} member_roles=${ROLE_NAMES.join(",")}`,
	);
	for (const role of ROLE_NAMES) {
		const { expected, forbidden } = expectationsFor(role);
		check(
			`role ${role} derives its v3 contract from ROLE_TOOLS`,
			expected.length > 0 && expected.every((tool) => !forbidden.includes(tool)),
			`expected=${expected.join(",")} forbidden=${forbidden.join(",") || "none"}`,
		);
	}
	const guards = ["write", "edit", "create_wf", "update_wf", "finish_wf", "pool", "board", "worktree"];
	for (const role of ["reviewer", "explorer"]) {
		const { expected, forbidden } = expectationsFor(role);
		const unguarded = guards.filter((tool) => !forbidden.includes(tool) || expected.includes(tool));
		check(
			`role ${role} derived forbidden set guards the v3 management tools and writes`,
			unguarded.length === 0,
			`unguarded=${unguarded.join(",") || "none"}`,
		);
	}
}

if (process.argv.includes("--selfcheck")) {
	selfcheck();
	finish();
}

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

try {
	await send({ type: "hello" });

	// talk/get_wf/plan/report/deliver/wait are shared; management tools (board/hire/fire/dept/pool/create_wf/update_wf/finish_wf/bg_task/note) go to manager only, while worktree is shared by manager and worker.
	for (const role of ROLE_NAMES) {
		const { expected, forbidden } = expectationsFor(role);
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
		finish();
	}, 300);
}
