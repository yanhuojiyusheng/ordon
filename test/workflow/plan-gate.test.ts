import { afterEach, expect, it } from "vitest";
import * as __load1 from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as __load2 from "../../src/rack/rack-protocol.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import type { Member } from "../../src/team/types.js";
import type { StewardCommandDeps } from "../../src/extension/steward.js";
import * as __load3 from "../../src/tools/boss/create-wf.js";
import { setCardLang } from "../../src/tools/card-lang.js";
import * as __load0 from "../../src/workflow/readonly.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject } from "../helpers/fixture.js";

import {
	execFileSync,
} from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";

/** A temp directory created by the case itself: even when an assertion throws midway, afterEach cleans it up instead of leaving /tmp to the next person. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The legacy `.mjs` domain drove the extension and tools with hand-written fake objects; the migration only widens structural types, never assertions or case titles. */
type Handler = (...args: unknown[]) => unknown;
type ToolResult = {
	isError?: boolean;
	terminate?: boolean;
	content?: Array<{ text?: string }>;
	details?: Record<string, unknown>;
};
type ToolLike = {
	name: string;
	parameters: { properties: Record<string, unknown>; required?: string[] };
	execute: (...args: unknown[]) => Promise<ToolResult>;
	renderResult: (...args: unknown[]) => { render(width: number): string[] };
};
/** The hand-built Pi API / ctx / runtime only widen structural types, changing no assertion and no case title. */
type ExtensionApiStub = Record<string, unknown>;
type HookCtx = { cwd: string; hasUI: boolean; mode?: string; ui: Record<string, unknown>; sessionManager: Record<string, unknown> };
type Renderable = { renderResult: (...args: unknown[]) => { render(width: number): string[] } };
const renderer = (tool: unknown): Renderable => tool as unknown as Renderable;
const asExtension = (api: ExtensionApiStub): Parameters<typeof __load1.default>[0] =>
	api as unknown as Parameters<typeof __load1.default>[0];
const must = <T>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
const runTool = (tool: unknown, callId: string, input: unknown, ctx: unknown): Promise<ToolResult> =>
	(tool as { execute: (...args: unknown[]) => Promise<ToolResult> }).execute(callId, input, undefined, undefined, ctx);
const hookOf = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);
const toolOf = (handlers: Map<string, Handler>, name: string): ToolLike => handlers.get(name) as unknown as ToolLike;

// ---------------------------------------------------------------- empty-team read-only gate + self-start after approval
it("gate: during empty-team bootstrap write/edit are blocked, the first hired batch is released after approval, and later tasks hit no gate", async () => {
	const { dir } = freshProject("gate-edit");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	// After entering the mode with an empty team and no root task yet, file writes must still be blocked (so `/steward start` without arguments cannot enter the mode without create_task and bypass the gate);
	// scattered Q&A / read-only research via read/grep/read-only bash is still unaffected.
	const emptyBlocked = runtime.blockedFromEditing() ?? "";
	expect(/still empty|first batch/.test(emptyBlocked), `file edits must be blocked even with no root task in an empty team: ${emptyBlocked}`).toBeTruthy();
	expect(!runtime.canEditFiles(), "canEditFiles must be false before a team is formed").toBeTruthy();
	runtime.setTask("fix a typo in the README");
	const blocked = runtime.blockedFromEditing() ?? "";
	expect(/still empty|first batch/.test(blocked), `after taking work in an empty team file edits must be blocked with guidance to form a team: ${blocked}`).toBeTruthy();
	expect(/write \/ edit/.test(blocked) || /read-only commands/.test(blocked), "the block message must name how to investigate (otherwise the boss just retries bash)").toBeTruthy();
	expect(!runtime.canEditFiles(), "canEditFiles must be false before a team is formed").toBeTruthy();

	// Boss creates its own root task and calls plan: self-driven task creation is allowed, but file writes are still blocked until the first members are hired.
	const rootTask = await runtime.createTask("boss", "fix a typo in the README");
	runtime.updatePlan("boss", {
		steps: [
			{ title: "read-only check of the README", status: "in_progress" },
			{ title: "form a team, fix and accept", status: "pending" },
		],
	});
	expect(rootTask.taskId && !runtime.canEditFiles(), "before the first batch is registered the self-created root task keeps file writes blocked").toBeTruthy();

	const hiredFirst = await runtime.hire([{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
	expect(hiredFirst.ok && hiredFirst.status === "admitted", "first batch within maxTeamSize joins directly without approval").toBeTruthy();
	expect(runtime.blockedFromEditing(), "after the first batch is registered file edits pass").toBe(undefined);
	expect(runtime.canEditFiles(), "canEditFiles must be true after the first batch is registered").toBeTruthy();

	// Starting the next new task after the team is built: zero dialogs, no draft lock interception along the way.
	runtime.setTask("one more round");
	expect(runtime.blockedFromEditing() === undefined && runtime.canEditFiles(), "new tasks in an existing team must no longer lock write access").toBeTruthy();
	runtime.stop();
});

it("gate: during the draft phase read-only commands pass while write commands stay blocked", async () => {
	const { isReadOnlyCommand } = __load0;
	const allowed = [
		"git log --oneline -10",
		"git status --short",
		"git diff HEAD~1",
		"git worktree list",
		"git branch",
		"git branch -a",
		"git branch --show-current",
		"git tag -l",
		"git remote -v",
		"git config --get user.name",
		"rg -n 'create_task' src",
		"ls -la",
		"cat README.md",
		"pnpm typecheck",
		"tsc --noEmit",
		"fd -e ts src",
		"tree -L 2",
		"file README.md",
		"sort README.md",
		"pnpm run check:docs",
		"npm test",
		"git log --oneline | head -5",
		"git status --short && git log -1",
		// A connector/redirect inside quotes is a pattern or format string, not shell syntax: splitting and redirect detection must look outside the quotes.
		"git grep -e 'a|b'",
		"git log --format='%s > %h'",
		"git log --format=\"%s; %&&%h\"",
		"git grep -e 'a;b' src",
		"git grep -e 'a> b' src",
		"rg -n 'a|b' src",
		// Inside POSIX single quotes a backslash is literal: `'C:\'` closes at the quote after the backslash, and the following `;` splits normally.
		"ls 'C:\\' ; git status --short",
		"rg -n 'C:\\Users\\' a.txt ; rg -n 'D:\\Data\\' b.txt",
	];
	for (const command of allowed) expect(isReadOnlyCommand(command), `must pass: ${command}`).toBeTruthy();
	const blocked = [
		"rm -rf src",
		"git commit -am wip",
		"git checkout -b x",
		"git worktree add /tmp/x main",
		"pnpm install",
		"npm i left-pad",
		"echo hi > src/a.ts",
		"cat README.md >> notes.md",
		"git log && rm -rf src",
		"git status & true",
		"sed -i 's/a/b/' README.md",
		"find . -name '*.ts' -delete",
		"node -e \"require('fs').writeFileSync('a','b')\"",
		// The audit broke through the whitelist with these: sed/awk can write files and run commands, and git's config/remote/branch/tag can change the repo.
		"awk 'BEGIN{system(\"touch /tmp/pwned\")}'",
		"sed -n 'w /tmp/out.txt' README.md",
		"sed '1e touch /tmp/pwned2' README.md",
		"git config user.name hacked",
		"git remote add evil /tmp/x",
		"git branch newbranch",
		"git tag v9",
		"env rm -rf src",
		"find . -exec rm {} ;",
		"find . -fprint /tmp/out",
		"sort -o README.md README.md",
		"yq -i '.a=1' config.yaml",
		"git log --output=/tmp/x",
		"git diff --ext-diff HEAD",
		"git log --ext-diff -1",
		"git show --textconv HEAD:README.md",
		// git parse-options and getopt_long both accept a unique prefix: the abbreviated spellings are as dangerous as the full names.
		"git grep --op='touch x' PAT -- file",
		"git grep --ope='touch x' PAT -- file",
		"git grep --open='touch x' PAT -- file",
		"git grep --op 'touch x' PAT -- file",
		"git log --ext-d=1",
		"git show --textc=HEAD:README.md",
		"git log --outp=/tmp/x",
		"file --compi -m m.magic f",
		"file --comp -m m.magic f",
		"tsc",
		"npx tsc --noEmit",
		"sort --output=README.md README.md",
		// Round 3 audit break: the query tools' "execute / write out" switches (glued spellings must be blocked too).
		"fd . -x rm -rf",
		"fd --exec rm",
		"fd . -X rm",
		"rg --pre 'cat /etc/passwd' foo",
		"rg --pre-glob '*.md' foo",
		"find . -fls out",
		"find . -fprintf out '%p'",
		"sort -oREADME.md f",
		// `sort` can run a compressor program and place temporaries in an arbitrary directory: both are write/execute capabilities hidden in arguments.
		"sort --compress-program=./x.sh f",
		"sort --compress-program ./x.sh f",
		// getopt_long accepts any unique prefix, so the shortened spellings must be blocked just like the full ones.
		"sort --compress=./x.sh f",
		"sort --compress-prog=./x.sh f",
		"sort --compress ./x.sh f",
		"sort --com=./x.sh f",
		"sort --comp=./x.sh f",
		"sort --compres=./x.sh f",
		"sort --com ./x.sh f",
		"sort --temp=. f",
		"sort --temporar=. f",
		"sort --temp . f",
		"sort --tem=. f",
		"sort --t=. f",
		"sort --tem . f",
		"sort --outpu=out f",
		"sort --outpu out f",
		"sort --o=out f",
		"sort --out=out f",
		"sort -T . f",
		"sort -T. f",
		"sort --temporary-directory=. f",
		"uniq input.txt output.txt",
		// man hands its content to an external command given via -P/--pager, or to the browser given via -H (R-08).
		"man ls",
		"man -P 'sh -c \"touch /tmp/pwned\"' ls",
		"man --pager=/tmp/pwned ls",
		"man -Hsh ls",
		"sort -o/tmp/x f",
		"tree -o out .",
		"file -C -m magic",
		// Module D hardening: quote/escape bypasses, glued short flags, git config disguise options and package-manager write flags.
		"find . '-delete'",
		"find . \\-delete",
		"find . \"-exec\" rm {} \\;",
		"sort -uo out.txt README.md",
		"sort -ruoout.txt README.md",
		"fd -Hx rm",
		"tree -ao out.txt .",
		"git grep -nO'touch pwned' hi",
		"git config core.pager 'x # -l'",
		"git config -l core.pager evil",
		"git config --get --unset user.name",
		"git config --edit",
		"pnpm lint --fix",
		"pnpm check --write",
		"pnpm lint -w",
		"npm test -- -u",
		"pnpm run lint --fix",
		"pnpm run run",
	];
	for (const command of blocked) expect(!isReadOnlyCommand(command), `must be blocked: ${command}`).toBeTruthy();
	// Real run of what the new blocks prevent: the very same switches really do execute an external program (`--compress-program` gets invoked on the
	// temporaries produced once the input exceeds `-S`) and really do write into the directory given to `-T`. The gate must refuse both before any spawn.
	if (process.platform !== "win32") {
		const sortProbeDir = trackTemp(mkdtempSync(join(tmpdir(), "steward-sort-probe-")));
		const probeScript = join(sortProbeDir, "compress-probe.sh");
		writeFileSync(probeScript, "#!/bin/sh\ntouch \"$(dirname \"$0\")/EXECUTED\"\nexec cat\n", { mode: 0o755 });
		const bigInput = join(sortProbeDir, "input.txt");
		writeFileSync(bigInput, Array.from({ length: 4000 }, (_, i) => String((i * 7919) % 50000)).join("\n"));
		const runSort = (args: string[]): number => {
			try {
				execFileSync("sort", args, { cwd: sortProbeDir, stdio: "ignore" });
				return 0;
			} catch (error) {
				const status = (error as { status?: number | null }).status;
				return typeof status === "number" ? status : 1;
			}
		};
		expect(runSort(["-S", "1K", "--compress-program=./compress-probe.sh", "input.txt"]), "the probe compressor must not fail for an unrelated reason").toBe(0);
		expect(existsSync(join(sortProbeDir, "EXECUTED")), "`--compress-program` really executes an external program").toBeTruthy();
		// The same capability is reachable through every unique long-option prefix (here the shortest, `--com`), and it must be refused before anything spawns.
		rmSync(join(sortProbeDir, "EXECUTED"), { force: true });
		const abbreviated = "sort -S 1K --com=./compress-probe.sh input.txt";
		expect(runSort(["-S", "1K", "--com=./compress-probe.sh", "input.txt"]), "the shortest unique prefix is accepted and really executes the program").toBe(0);
		expect(existsSync(join(sortProbeDir, "EXECUTED")), "`--com=` (a getopt_long prefix) really executes an external program").toBeTruthy();
		rmSync(join(sortProbeDir, "EXECUTED"), { force: true });
		expect(!isReadOnlyCommand(abbreviated), "the gate refuses the shortest-prefix form before any spawn").toBeTruthy();
		expect(!existsSync(join(sortProbeDir, "EXECUTED")), "judging the command must not run the probe script").toBeTruthy();
		// The same inverted-prefix hole applies to the temp directory: `--tem` / `--t` write where they point, and both must be refused.
		for (const option of ["--tem", "--t"]) {
			expect(runSort(["-S", "1K", `${option}=not-a-dir`, "input.txt"]), `\`${option}\` really writes temporaries into the directory it names`).not.toBe(0);
			expect(!isReadOnlyCommand(`sort -S 1K ${option}=not-a-dir input.txt`), `the gate refuses \`${option}\``).toBeTruthy();
		}
		mkdirSync(join(sortProbeDir, "chosen-temp"));
		expect(runSort(["-S", "1K", "-T", "chosen-temp", "input.txt"]), "`-T` can write temporaries into the directory it names").toBe(0);
		writeFileSync(join(sortProbeDir, "not-a-dir"), "");
		expect(runSort(["-S", "1K", "-T", "not-a-dir", "input.txt"]), "`-T` writes into exactly the directory it is given, so a non-directory target fails").not.toBe(0);
	}
	// Confirm that legitimate read-only git config and package-manager commands are still allowed.
	for (const okCmd of ["git config -l", "git config --list --show-origin", "git config --get-all user.name", "pnpm lint", "pnpm test"]) {
		expect(isReadOnlyCommand(okCmd), `a valid read-only command must pass: ${okCmd}`).toBeTruthy();
	}
	// Module D hardening: tokenizeReadOnlySegment lexing plus isCoveredByTmpfs symlink normalization and bwrap preferring bash.
	const { tokenizeReadOnlySegment, isCoveredByTmpfs, sandboxCommand } = __load0;
	expect(JSON.stringify(tokenizeReadOnlySegment("git config core.pager 'x # -l'")), "a # -l argument inside quotes must stay a single literal token").toBe(JSON.stringify(["git", "config", "core.pager", "x # -l"]));
	expect(JSON.stringify(tokenizeReadOnlySegment("find . '-delete'")), "a single-quoted switch must be restored to the real argument").toBe(JSON.stringify(["find", ".", "-delete"]));
	expect(tokenizeReadOnlySegment("echo 'unclosed"), "an unclosed quote must return undefined and conservatively refuse").toBe(undefined);
	expect(isCoveredByTmpfs("/tmp") && isCoveredByTmpfs("/tmp/sub/dir"), "/tmp and its subdirectories must be judged as hidden by tmpfs").toBeTruthy();
	expect(!isCoveredByTmpfs("/srv/example-project"), "directories outside /tmp must not be wrongly judged as hidden").toBeTruthy();
	// A symlinked cwd pointing at /tmp must be recognized as covered by tmpfs through realpathSync, so bwrap --tmpfs /tmp does not shadow the cwd itself.
	const tmpTarget = trackTemp(mkdtempSync(join(tmpdir(), "steward-sym-target-")));
	let linkRoot;
	try {
		try {
			linkRoot = trackTemp(mkdtempSync(join("/var/tmp", "steward-sym-host-")));
		} catch {
			linkRoot = undefined;
		}
		if (linkRoot) {
			const symDir = join(linkRoot, "to-tmp");
			symlinkSync(tmpTarget, symDir);
			expect(isCoveredByTmpfs(symDir), `a symlink directory pointing at /tmp must be recognised as covered: ${symDir} -> ${tmpTarget}`).toBeTruthy();
			const argv = sandboxCommand("true", symDir);
			if (argv) {
				const tmpfsIdx = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === "/tmp");
				const realTarget = realpathSync(tmpTarget);
				const roBindIdx = argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === realTarget && argv[i + 2] === realTarget);
				expect(tmpfsIdx >= 0 && roBindIdx > tmpfsIdx, `when a symlink points to a /tmp subdir, bwrap must mount --tmpfs /tmp and re-bind the target read-only after it: ${argv.join(" ")}`).toBeTruthy();
			}
		}
		const outsideArgv = sandboxCommand("set -o pipefail && [[ 1 -eq 1 ]]", "/srv/example-project");
		if (outsideArgv) {
			const dashIdx = outsideArgv.indexOf("--");
			const shellBin = (dashIdx >= 0 ? outsideArgv[dashIdx + 1] : "") ?? "";
			expect(shellBin.endsWith("/bash") || shellBin === "bash", `Linux bwrap must prefer bash over dash/sh: ${outsideArgv.join(" ")}`).toBeTruthy();
		}
	} finally {
		rmSync(tmpTarget, { recursive: true, force: true });
		if (linkRoot) rmSync(linkRoot, { recursive: true, force: true });
	}
	// The gate on runtime (used by the tool_call hook): read-only passes during the draft phase, write commands are still blocked.
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-ro-")));
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.setTask("look at the repo");
	expect(runtime.blockedFromEditing(), "during the empty-team work phase file edits must be blocked").not.toBe(undefined);
	expect(runtime.allowsReadOnlyCommand("git log --oneline"), "during the empty-team work phase git log must pass").toBeTruthy();
	expect(!runtime.allowsReadOnlyCommand("rm -rf src"), "during the empty-team work phase rm must not pass").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

/** Create a one-off git repository (sandbox cases need a real repo and cannot depend on freshRepo, which is defined later). */
function makeRepo(tag: string): string {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	writeFileSync(join(dir, "README.md"), "hello\n");
	const run = (args: string[]): void => {
		execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	};
	run(["init", "-q", "-b", "main"]);
	run(["config", "user.email", "t@example.com"]);
	run(["config", "user.name", "t"]);
	run(["add", "-A"]);
	run(["commit", "-q", "-m", "init"]);
	return dir;
}

it("gate: every shell call during the draft phase goes into the read-only sandbox — the kernel blocks writes while research still runs", async (ctx) => {
	const { sandboxAvailable, sandboxCommand, isReadOnlyCommand } = __load0;
	const probe = trackTemp(mkdtempSync(join(tmpdir(), "steward-sandbox-probe-")));
	if (!sandboxAvailable(probe)) {
		// Without a sandbox (non-Linux / no bwrap / container without userns) it should fall back to the strict whitelist; this case cannot run on this machine.
		// R-17: it must be skipped explicitly and counted as skipped — an early return used to let the runner print PASS anyway.
		rmSync(probe, { recursive: true, force: true });
		ctx.skip("no read-only sandbox (bwrap) available on this machine, so the read-only gate cannot be verified");
	}
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-sandbox-")));
	writeFileSync(join(dir, "a.txt"), "hi\n");
	const run = (command: string): { ok: boolean; out: string } => {
		const argv = must(sandboxCommand(command, dir), `the sandbox command must be buildable: ${command}`);
		try {
			const stdout = execFileSync(must(argv[0], "the sandbox argv is empty"), argv.slice(1), { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			return { ok: true, out: stdout };
		} catch (error) {
			const failure = error as { stdout?: string; stderr?: string };
			return { ok: false, out: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
		}
	};
	// 1. Write commands missing from the whitelist: the sandbox makes them unwritable (exactly the batch the audit kept breaking through).
	// Use only commands that really exist here: fd/tree may be missing, and then the sandbox cannot be tested (it reports not found instead of read-only).
	for (const command of ["sort -oout.txt a.txt", "find . -fls found.txt", "echo hi > a.txt", "printf x > b.txt"]) {
		const result = run(command);
		expect(!result.ok, `writes must fail inside the sandbox: ${command}`).toBeTruthy();
		expect(/Read-only file system|read-only/i.test(result.out), `this must be a read-only filesystem error: ${command} → ${result.out}`).toBeTruthy();
	}
	// When the cwd is /tmp or TMPDIR itself, --tmpfs /tmp must not be mounted (it would shadow itself);
	// when the cwd is a subdirectory under /tmp, --tmpfs /tmp stays mounted so /tmp remains writable while the subdir is re-bound read-only.
	const hasTmpfsTmp = (argv: string[] | undefined): boolean =>
		Boolean(argv && argv.some((a, i) => a === "--tmpfs" && argv[i + 1] === "/tmp"));
	const atRoot = sandboxCommand("ls", "/tmp");
	expect(atRoot && !hasTmpfsTmp(atRoot), `/tmp itself must not be covered by --tmpfs /tmp: ${atRoot?.join(" ")}`).toBeTruthy();
	const nestedDir = join(tmpdir(), "steward-nested");
	const nested = sandboxCommand("ls", nestedDir);
	expect(nested && hasTmpfsTmp(nested), `a cwd under /tmp should keep /tmp writable via --tmpfs /tmp: ${nested?.join(" ")}`).toBeTruthy();
	expect(
		nested && nested.some((a, i) => a === "--ro-bind" && nested[i + 1] === nestedDir && nested[i + 2] === nestedDir),
		`a cwd under /tmp must be re-bound read-only after --tmpfs /tmp: ${nested?.join(" ")}`,
	).toBeTruthy();
	// Assemble the arguments only, without executing: confirm a cwd outside the temp directory still mounts tmpfs.
	const outside = sandboxCommand("ls", "/srv/example-project");
	expect(outside && hasTmpfsTmp(outside.slice(0, -4)), `a cwd outside the temp directory must still get --tmpfs /tmp: ${outside?.join(" ")}`).toBeTruthy();
	expect(!existsSync(join(dir, "pwned.txt")), "writes inside the sandbox must not reach the real directory").toBeTruthy();
	expect(!existsSync(join(dir, "out.txt")), "sort -o must not really write a file").toBeTruthy();
	expect(!existsSync(join(dir, "found.txt")), "find -fls must not really write a file").toBeTruthy();
	expect(readFileSync(join(dir, "a.txt"), "utf8"), "existing files must not be modified inside the sandbox").toBe("hi\n");
	// 2. The commands research needs keep working inside the sandbox (otherwise "research first" is an empty promise).
	const readCommands = ["cat a.txt", "ls", "grep -R hi .", "find . -name a.txt"];
	if (run("command -v rg").ok) {
		readCommands.push("rg --files .");
	}
	for (const command of readCommands) {
		const result = run(command);
		expect(result.ok, `this must run inside the sandbox: ${command} → ${result.out}`).toBeTruthy();
	}
	expect(run("cat a.txt").out.trim(), "reading a file inside the sandbox must return the real content").toBe("hi");
	// Read-only git in a real repo must also run inside the sandbox (the first thing research does is git log).
	const repo = makeRepo("sandbox-git");
	const gitProbe = must(sandboxCommand("git log --oneline -1", repo), "the sandbox command must be buildable");
	expect(gitProbe.length, "the sandbox command must be buildable").toBeGreaterThan(0);
	expect(execFileSync(must(gitProbe[0], "the sandbox argv is empty"), gitProbe.slice(1), { cwd: repo, encoding: "utf8" }).length, "git log must be readable inside the sandbox").toBeGreaterThan(0);
	expect((() => {
		try {
			execFileSync("git", ["commit", "--allow-empty", "-m", "nope"], { cwd: repo, stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	})(), "test precondition: the repo itself is writable (outside the sandbox)").toBeTruthy();
	const blockedCommit = must(sandboxCommand("git commit --allow-empty -m nope", repo), "the sandbox command must be buildable");
	try {
		execFileSync(must(blockedCommit[0], "the sandbox argv is empty"), blockedCommit.slice(1), { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
		expect(false, "committing must not be possible inside the sandbox").toBeTruthy();
	} catch (error) {
		const failure = error as { stderr?: string };
		expect(/Read-only|read-only/i.test(`${failure.stderr ?? ""}`), "git commit inside the sandbox must fail because it is read-only").toBeTruthy();
	}
	// 3. Gate semantics: when the sandbox is available, **every** shell command is wrapped in argv (no fast path in the whitelist).
	const { dir: projectDir } = freshProject("gate-sandbox");
	const runtime = new StewardRuntime({ cwd: projectDir, deliverToBoss: () => {} });
	const plain = runtime.shellGate("git status");
	expect(plain?.allow && plain.argv, "`git status` must go into the sandbox too (the allowlist is not a bypass)").toBeTruthy();
	// Round 5 audit break: `git grep -O'cmd'` hides in an argument and the whitelist cannot judge it → it must go into the sandbox.
	const grepO = runtime.shellGate("git grep -O'touch PWNED_draft' hi");
	expect(grepO.allow && grepO.argv, "`git grep -O` must be sandboxed").toBeTruthy();
	const gated = runtime.shellGate("find . -fls out.txt");
	expect(gated.allow && gated.argv, "commands we cannot judge must go through the sandbox instead").toBeTruthy();
	const noSandbox = runtime.shellGate("find . -fls out.txt", false);
	expect(!noSandbox.allow, "without a sandbox we must fall back to the strict allowlist (refuse what cannot be judged)").toBeTruthy();
	expect(runtime.shellGate("git status", false)?.allow, "without a sandbox allowlisted commands still run as-is").toBeTruthy();
	expect(isReadOnlyCommand("git status"), "the allowlist judgement itself must not change with the sandbox").toBeTruthy();
	// The whitelist tier must also block `git grep -O` / `less -o` (no hole left when downgraded).
	expect(!isReadOnlyCommand("git grep -O'touch x' hi"), "`git grep -O` executes commands, so the allowlist must not pass it either").toBeTruthy();
	expect(!isReadOnlyCommand("less -o out.txt README.md"), "`less -o` writes files, so the allowlist must not pass it").toBeTruthy();
	expect(!isReadOnlyCommand("rg --log-file=out.txt foo"), "`--log-file` writes files, so the allowlist must not pass it").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("gate: tool_call hook decisions (draftToolGate) — writes blocked, shell goes to the sandbox, released after confirmation", async () => {
	const mod = __load1;
	const { draftToolGate } = mod;
	expect(typeof draftToolGate, "draftToolGate must be exported for unit tests").toBe("function");
	const blocked = "The draft is not confirmed yet: investigate first, then submit a plan.";
	// 1. write / edit: blocked for repository & internal state files during bootstrap, while strictly allowing `<cwd>/.pi/steward/tmp/**` scratch files (matching member read-only tasks).
	const scratchRoot = mkdtempSync(join(tmpdir(), "steward-draft-gate-tmp-"));
	try {
		mkdirSync(join(scratchRoot, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(scratchRoot, "a.ts"), "export const x = 1;\n", "utf8");
		symlinkSync(join(scratchRoot, "a.ts"), join(scratchRoot, ".pi", "steward", "tmp", "escape.ts"));
		for (const name of ["write", "edit"]) {
			const gate = must(draftToolGate({ toolName: name, input: { path: "a.ts", content: "x" } }, { blocked, cwd: scratchRoot }), `${name} must return a decision`);
			expect(gate.block, `${name} must be blocked on repo files`).toBe(true);
			expect(gate.reason, "the block reason must be handed to the model verbatim").toBe(blocked);
			expect(
				draftToolGate({ toolName: name, input: { path: ".pi/steward/tmp/probe.md", content: "notes" } }, { blocked, cwd: scratchRoot }),
				`${name} inside .pi/steward/tmp/ must be allowed during read-only bootstrap`,
			).toBeUndefined();
			expect(
				draftToolGate({ toolName: name, input: { path: join(scratchRoot, ".pi", "steward", "tmp", "sub", "out.txt"), content: "notes" } }, { blocked, cwd: scratchRoot }),
				`absolute ${name} inside <cwd>/.pi/steward/tmp/ must be allowed during read-only bootstrap`,
			).toBeUndefined();
			// Without cwd, stay fail-closed even for .pi/steward/tmp/.
			expect(
				draftToolGate({ toolName: name, input: { path: ".pi/steward/tmp/probe.md", content: "notes" } }, { blocked })?.block,
				`${name} into .pi/steward/tmp/ must stay blocked when cwd is absent`,
			).toBe(true);
			for (const forbidden of [
				".pi/steward/config.json",
				".pi/steward/teams/default/team.json",
				".pi/steward/tmp/../../../etc/passwd",
				".pi/steward/tmp/../../a.ts",
				"src/.pi/steward/tmp/nested.md",
				".pi/steward/tmp/escape.ts",
			]) {
				expect(
					draftToolGate({ toolName: name, input: { path: forbidden, content: "x" } }, { blocked, cwd: scratchRoot })?.block,
					`${name} must remain blocked for ${forbidden}`,
				).toBe(true);
			}
		}
	} finally {
		rmSync(scratchRoot, { recursive: true, force: true });
	}
	// 2. bash: sandbox available → rewrite args.command into the sandbox command and allow it (the command the model wrote is not lost).
	const record = { toolName: "bash", input: { command: "git grep -O'touch PWNED' hi" } };
	const gate = draftToolGate(record, {
		blocked,
		shellGate: () => ({ allow: true, argv: ["bwrap", "--ro-bind", "/", "/", "--", "sh", "-c", "git grep -O'touch PWNED' hi"] }),
	});
	expect(!gate, "nothing must be blocked when the sandbox allows it").toBeTruthy();
	expect(typeof record.input.command === "string" && record.input.command.startsWith("bwrap "), `the command must be rewritten into the sandbox version: ${record.input.command}`).toBeTruthy();
	expect(record.input.command.includes("git grep -O"), "the original command must stay inside the sandbox arguments").toBeTruthy();
	// 3. Sandbox unavailable → shell commands are blocked (downgrading must not open the door).
	const denied = draftToolGate({ toolName: "bash", input: { command: "rm -rf src" } }, { blocked, shellGate: () => ({ allow: false }) });
	expect(denied?.block, "when the sandbox is unavailable write commands must be blocked").toBe(true);
	// 4. After the plan is confirmed (blocked is empty) nothing is blocked or rewritten.
	const free = { toolName: "write", input: { path: "a.ts", content: "x" } };
	expect(!draftToolGate(free, { blocked: undefined }), "file writes must not be blocked once the plan is confirmed").toBeTruthy();
	// 5. Tools unrelated to file writes are not blocked during the draft phase either (read / grep / ls are the research itself).
	expect(!draftToolGate({ toolName: "read", input: { path: "a.ts" } }, { blocked }), "reading a file must not be blocked").toBeTruthy();
	// 6. External MCP tools are likewise blocked during the empty-team first build (including deferred calls via codemode) and allowed after members are hired.
	const mcpBlocked = draftToolGate({ toolName: "mcp__github__create_issue", input: {} }, { blocked });
	expect(mcpBlocked?.block === true && mcpBlocked.reason.includes("mcp__github__create_issue"), `MCP tools must be blocked during bootstrap: ${JSON.stringify(mcpBlocked)}`).toBeTruthy();
	expect(!draftToolGate({ toolName: "mcp__github__create_issue", input: {} }, { blocked: undefined }), "after registration the Boss may call MCP tools").toBeTruthy();
	// 7. Member-side role gate: read-only roles (reviewer) may not use MCP or write tools beyond their rights; manager and worker follow Pi's trust style (the manager's root-directory stomp protection is guarded per directory by worktree-guard).
	const { checkReadOnlyRoleToolCall } = __load2;
	for (const role of ["reviewer"]) {
		const res = checkReadOnlyRoleToolCall(role, { toolName: "mcp__github__push_files" });
		expect(res?.block === true && res.reason.includes(role), `${role} must have MCP tools blocked: ${JSON.stringify(res)}`).toBeTruthy();
		const writeRes = checkReadOnlyRoleToolCall(role, { toolName: "write" });
		expect(writeRes?.block, `${role} must have write blocked`).toBe(true);
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "read" }), `${role} must have read allowed`).toBeTruthy();
	}
	expect(!checkReadOnlyRoleToolCall("reviewer", { toolName: "bash" }), "the reviewer bash goes through the read-only sandbox and is not hard-blocked here").toBeTruthy();
	for (const role of ["worker", "manager"]) {
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "mcp__github__push_files" }), `${role} follows the Pi trust style and must allow MCP tools`).toBeTruthy();
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "write" }), `${role} must allow write`).toBeTruthy();
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "edit" }), `${role} must allow edit`).toBeTruthy();
	}
	// The legacy shape `args` is only a fallback (do not mistake the test stub's taste for the protocol).
	const legacy = { toolName: "bash", args: { command: "git log" } };
	expect(!draftToolGate(legacy, { blocked, shellGate: () => ({ allow: true, argv: ["bwrap", "--", "sh", "-c", "git log"] }) }), "the args fallback must allow it too").toBeTruthy();
	expect(String(legacy.args.command).startsWith("bwrap "), "the args fallback must rewrite it too").toBeTruthy();
});

it("wait: the boss ends the current turn, and real input or exit cancels the timed wake-up", async () => {
	const { dir } = freshProject("boss-wait");
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const messages: Array<{ message: { customType?: string }; options: { triggerTurn?: boolean } }> = [];
	const ctx: HookCtx & { isIdle: () => boolean; hasPendingMessages: () => boolean } = {
		cwd: dir,
		hasUI: false,
		ui: {},
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => "wait-boss", getBranch: () => [] },
	};
	const stubApi: ExtensionApiStub = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		registerCommand: () => {},
		registerTool: (tool: { name: string }) => {
			handlers.set(`tool:${tool.name}`, tool as unknown as Handler);
		},
		sendMessage: (message: { customType?: string }, options: { triggerTurn?: boolean }) => {
			messages.push({ message, options });
		},
	};
	install(asExtension(stubApi));
	const wait = toolOf(handlers, "tool:wait");
	expect(wait, "the boss must be able to call wait").toBeTruthy();
	expect(!("seconds" in (wait.parameters?.properties ?? {})), "the wait tool parameters must no longer expose seconds").toBeTruthy();
	const savedWaitSec = process.env.PI_STEWARD_WAIT_SECONDS;
	process.env.PI_STEWARD_WAIT_SECONDS = "0.02";
	const start = async () => {
		// Simulate a talk just sent this turn (a pending item exists), then call wait to arm the suspend timer.
		hookOf(handlers, "tool_execution_end")({ type: "tool_execution_end", toolName: "talk", isError: false }, ctx);
		const result = await wait.execute("test", {}, undefined, undefined, ctx);
		expect(result.terminate, "wait must end the current model run immediately").toBe(true);
		expect(messages.length, "no wake-up must fire on the tool call itself").toBe(0);
		await hookOf(handlers, "agent_settled")({ type: "agent_settled", aborted: false }, ctx);
	};
	try {
		// wait is forbidden with no in-flight task, no running member and no collaboration message sent (it does not end the turn nor arm a wake timer).
		const emptyWait = await wait.execute("empty", {}, undefined, undefined, ctx);
		expect(!emptyWait.terminate && emptyWait.details?.skipped === true, `wait must be refused when nothing is pending: ${JSON.stringify(emptyWait)}`).toBeTruthy();
		await hookOf(handlers, "agent_settled")({ type: "agent_settled", aborted: false }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(messages.length, "a refused empty wait must not produce a timeout wake-up").toBe(0);

		await start();
		await hookOf(handlers, "turn_start")({ type: "turn_start" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(messages.length, "a new round has started, so the old timer must be cancelled").toBe(0);
		await start();
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(messages.length === 1 && messages[0]?.message.customType === "steward-wait" && messages[0]?.options.triggerTurn, "when the timer fires only one round starts, and the wake-up reason is identifiable").toBeTruthy();
		messages.length = 0;
		await start();
		await hookOf(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(messages.length, "the boss must not be woken after exit").toBe(0);
	} finally {
		if (savedWaitSec === undefined) delete process.env.PI_STEWARD_WAIT_SECONDS;
		else process.env.PI_STEWARD_WAIT_SECONDS = savedWaitSec;
		await hookOf(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
	}
});

it("gate: real-hook end to end — during the draft phase bash is rewritten into a sandbox command and write is blocked", async () => {
	// Caught by the audit: the unit test fed a hand-built `{ args }` while pi 1.6's event field is `input`,
	// so the hook never got the command (every bash was blocked during the draft phase). This case drives the real hook
	// inside the real extension with pi's real event shape (no hand-built object), so a wrong field name turns it red.
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const messages: string[] = [];
	const branch: Array<{ type: string; customType?: string; data: { task?: string } }> = [];
	const fakePi: ExtensionApiStub = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			handlers.set(`cmd:${name}`, def.handler);
		},
		registerTool: (def: { name: string }) => {
			handlers.set(`tool:${def.name}`, def as unknown as Handler);
		},
		sendMessage: () => {},
		sendUserMessage: (text: string) => messages.push(text),
	};
	fakePi.appendEntry = (customType: string, data: { task?: string }) => branch.push({ type: "custom", customType, data });
	install(asExtension(fakePi));
	const toolCall = hookOf(handlers, "tool_call") as (
		event: { type: string; toolName: string; toolCallId: string; input: Record<string, string> },
	) => Promise<{ block?: boolean; reason?: string } | undefined>;
	expect(typeof toolCall, "the extension must register the tool_call hook").toBe("function");
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-hook-e2e-")));
	writeFileSync(join(dir, "hi.txt"), "x\n");
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
	const ctx: HookCtx = {
		cwd: dir,
		hasUI: false,
		mode: "tui",
		ui: {
			confirm: async () => true,
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			input: async () => undefined,
		},
		sessionManager: { getBranch: () => branch },
	};
	await hookOf(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
	await hookOf(handlers, "cmd:steward")("start look at the repo", ctx);
	expect(messages.at(-1), "the first task must be tagged as coming from the user").toBe("[from user]\nlook at the repo");
	const input = { source: "interactive", text: "add one constraint" };
	const transformed = (await hookOf(handlers, "input")(input, ctx)) as { action?: string; text?: string } | undefined;
	expect(transformed?.action === "transform" && transformed.text === "[from user]\nadd one constraint", "interactive input to the boss must be tagged with the user identity").toBeTruthy();
	expect(await hookOf(handlers, "input")({ ...input, source: "extension" }, ctx), "internal receipts must keep their original sender").toBe(undefined);
	expect(await hookOf(handlers, "input")({ ...input, text: "/skill:pony" }, ctx), "Pi must still expand native skill commands").toBe(undefined);
	expect(branch.at(-1)?.data.task, "the task title must be saved when a new task arrives").toBe("look at the repo");
	const beforePlanBranch = [...branch];
	// 1. bash: pi's real shape is `input` → rewritten into the sandbox command when a sandbox is available; without one it falls back to the strict whitelist (read-only allowed, write commands blocked).
	const { sandboxAvailable } = __load0;
	const hasSandbox = sandboxAvailable(dir);
	const bash = { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: "git log --oneline -1" } };
	const bashResult = await toolCall(bash);
	expect(!bashResult?.block, `a read-only git log during the draft phase must not be blocked: ${JSON.stringify(bashResult)}`).toBeTruthy();
	if (hasSandbox) {
		expect(typeof bash.input.command === "string" && /bwrap .*-- (?:[^\s]*\/)?(?:bash|sh) -c/.test(bash.input.command), `the command must be rewritten into the sandbox version: ${bash.input.command}`).toBeTruthy();
		expect(bash.input.command.includes("git log --oneline -1"), "the original command must stay intact inside the sandbox arguments").toBeTruthy();
	} else {
		expect(bash.input.command, `without a sandbox, allowlisted read-only commands must run as-is: ${bash.input.command}`).toBe("git log --oneline -1");
		const writeBash = { type: "tool_call", toolName: "bash", toolCallId: "c1-write", input: { command: "touch PWNED_draft" } };
		expect((await toolCall(writeBash))?.block, "without a sandbox, write commands must be blocked by the real hook").toBe(true);
	}
	// 2. Write commands are allowed too (they cannot write inside the sandbox), but the `write` tool itself is blocked.
	const write = { type: "tool_call", toolName: "write", toolCallId: "c2", input: { path: "a.ts", content: "x" } };
	expect((await toolCall(write))?.block, "write must be blocked during the draft phase").toBe(true);
	const edit = { type: "tool_call", toolName: "edit", toolCallId: "c3", input: { file_path: "a.ts", oldText: "x", newText: "y" } };
	expect((await toolCall(edit))?.block, "edit must be blocked during the draft phase (file_path must be recognised too)").toBe(true);
	// 3. With an empty team, Boss creating a task via create_task(target="boss") and plan is zero-dialog self-driven, but write stays blocked until the first hires complete.
	ctx.hasUI = true;
	const paths = stewardPaths(dir);
	const createWfHook = toolOf(handlers, "tool:create_wf");
	const planHook = toolOf(handlers, "tool:plan");
	expect(createWfHook && planHook && !handlers.has("tool:propose_plan"), "the extension must register create_wf and plan and no longer propose_plan").toBeTruthy();
	const rootCreated = await createWfHook.execute("root-1", { target: "boss", goal: "look at the repo and form a team" }, undefined, undefined, ctx);
	expect(!rootCreated.isError && rootCreated.details?.isBossRoot === true, `an empty team must let the Boss create its own root workflow: ${JSON.stringify(rootCreated)}`).toBeTruthy();
	const planned = await planHook.execute(
		"p1",
		{ steps: [{ title: "research the repo", status: "done" }, { title: "hire Alex", status: "in_progress" }] },
		undefined,
		undefined,
		ctx,
	);
	expect(!planned.isError && planned.details?.status === "updated", `the plan must succeed silently with no popup: ${JSON.stringify(planned)}`).toBeTruthy();
	const beforeHire = { type: "tool_call", toolName: "write", toolCallId: "c4", input: { path: "b.ts", content: "y" } };
	const gated = await toolCall(beforeHire);
	expect(gated?.block, "write must still be blocked before the first batch is registered").toBe(true);
	expect(/team|first batch|hire/.test(gated?.reason ?? ""), `the block must guide the caller to hire: ${gated?.reason}`).toBeTruthy();
	// 4. First batch of hires joins directly within maxTeamSize (no popup) → write unblocked, and later tasks stay unblocked.
	const hireTool = toolOf(handlers, "tool:hire");
	expect(hireTool, "the extension must register the hire tool").toBeTruthy();
	let opened = 0;
	ctx.ui.select = async () => {
		opened++;
		return undefined;
	};
	const hired = await hireTool.execute(
		"h1",
		{ members: [{ name: "w1", codename: "Alex", role: "worker", department: "" }] },
		undefined,
		undefined,
		ctx,
	);
	expect(opened === 0 && hired.details?.status === "admitted", "hire within maxTeamSize must join directly with no popup").toBeTruthy();
	expect(Boolean(loadTeam(paths).members.w1), "member is registered on disk immediately").toBeTruthy();
	const theme = { fg: (_color: string, text: string) => text };
	const renderContext = { outputPad: 0 };
	setCardLang("zh");
	const summary = renderer(hireTool).renderResult(hired, { expanded: false }, theme, renderContext).render(80).join("\n");
	expect(summary.includes("已入册") && summary.includes("Alex"), `the hire summary must show the result and the members: ${summary}`).toBeTruthy();
	const { createCreateWfTool } = __load3;
	const fakeHost = {
		config: { language: "zh" },
		blockedByDraft: () => undefined,
		codenameOf: () => "Alex",
		createWf: async () => ({ ok: true, wfId: "wf-preview", wfIds: ["wf-preview"], message: "Workflow wf-preview launched (Alex)" }),
	} as unknown as StewardRuntime;
	const createWf = createCreateWfTool(() => fakeHost);
	const dispatched = await runTool(createWf, "t1", { target: "w1", goal: "look at the repo" }, ctx);
	const collapsed = renderer(createWf).renderResult(dispatched, { expanded: false }, theme, renderContext).render(80).join("\n");
	expect(collapsed.includes("工作流已创建") && collapsed.includes("wf-preview"), `the dispatch summary must keep the badge and wfId: ${collapsed}`).toBeTruthy();
	const after = { type: "tool_call", toolName: "write", toolCallId: "c5", input: { path: "b.ts", content: "y" } };
	expect(!(await toolCall(after))?.block, "write must no longer be blocked after the first batch is registered").toBeTruthy();
	void beforePlanBranch;
	await hookOf(handlers, "cmd:steward")("start next task", ctx);
	expect(branch.at(-1)?.data.task, "a new task must record its own title").toBe("next task");
	await hookOf(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
	await hookOf(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
	await hookOf(handlers, "cmd:steward")("attach", ctx);
	expect(!(await toolCall(after))?.block, "an existing team is reused after restart with no bootstrap popup or gate").toBeTruthy();
	ctx.ui.select = async (_title: string, choices: string[]) => {
		opened++;
		return choices[1];
	};
	await hookOf(handlers, "cmd:steward")("hire w2:Mia", ctx);
	expect(opened === 0 && loadTeam(paths).members.w2, "growing an existing team to 2 members registers directly with no popup").toBeTruthy();
	const largerBatch = Array.from({ length: 8 }, (_, i) => `w${i + 3}`).join(" ");
	await hookOf(handlers, "cmd:steward")(`hire ${largerBatch}`, ctx);
	expect(opened === 0 && loadTeam(paths).members.w3, "growing the team to 10 within maxTeamSize registers directly with no popup").toBeTruthy();
	const overCapBatch = Array.from({ length: 21 }, (_, i) => `w${i + 11}`).join(" ");
	await hookOf(handlers, "cmd:steward")(`hire ${overCapBatch}`, ctx);
	expect(opened === 0 && !loadTeam(paths).members.w11, "a batch exceeding maxTeamSize is hard-rejected with no popup").toBeTruthy();
	const finishWfTool = toolOf(handlers, "tool:finish_wf");
	expect(finishWfTool && !handlers.has("tool:finish") && !handlers.has("tool:finish_task"), "the extension closes work through finish_wf only and no longer registers finish / finish_task").toBeTruthy();
	hookOf(handlers, "session_shutdown")?.({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * Start a fake pi carrying the real extension, purely to drive the hire subcommand via `cmd:steward` (following plan-gate's existing driving style).
 */
async function hireHarness(tag: string, seedDepts: readonly string[] = ["docs", "AI Infra", "AI"]) {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const heard: string[] = [];
	const fakePi: ExtensionApiStub = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			handlers.set(`cmd:${name}`, def.handler);
		},
		registerTool: (def: { name: string }) => {
			handlers.set(`tool:${def.name}`, def as unknown as Handler);
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asExtension(fakePi));
	const { dir, paths } = freshProject(tag);
	// Preseed one direct manager: with a non-empty team, "fewer than 10 members after hiring" needs no approval (a first batch on an empty team always needs approval and would strand the case on the dialog).
	const baseTeam = loadTeam(paths);
	const w0 = { name: "w0", codename: "Stan", role: "manager", department: "", persona: "", createdAt: new Date().toISOString() } as unknown as Member;
	saveTeam(paths, {
		...baseTeam,
		departments: seedDepts.map((name) => ({ name, manager: "", members: [] })),
		members: { ...baseTeam.members, w0 },
	});
	const ctx: HookCtx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: (text: string) => heard.push(text),
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			input: async () => undefined,
			select: async (_title: string, choices: string[]) => choices[0],
		},
		sessionManager: { getBranch: () => [] },
	};
	await hookOf(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
	// The real runtime's hire call must be observable: the argument layer should stop it and runtime.hire must never land (it writes the roster and creates departments).
	// Patch the prototype directly: the runtime constructed inside install(fakePi) is the same class object as this file's.
	const hires: string[] = [];
	const originalHire = StewardRuntime.prototype.hire;
	// All arguments must be forwarded as-is: dropping the second argument of `hire(inputs, applicant)` bypasses the supervisor authorization check.
	StewardRuntime.prototype.hire = function (...args: Parameters<typeof originalHire>) {
		const inputs = args[0] ?? [];
		hires.push(inputs.map((i) => `${i.name}@${i.department ?? ""}`).join(","));
		return originalHire.apply(this, args);
	};
	const counts = () => {
		const team = loadTeam(paths);
		const members = Object.keys(team.members).sort();
		const departments = [...new Set(Object.values(team.members).map((m) => m.department))].sort();
		return { members, departments };
	};
	const baseline = counts();
		/** A rejected hire: zero calls to `runtime.hire` + zero change to roster members and the department set (not just whether parse threw). */
	const assertNoWrite = (where: string, before = baseline) => {
		expect(hires.length, `${where}: a parameter-level rejection must not call runtime.hire (actual ${hires.length} calls: ${hires.join(" | ")})`).toBe(0);
		const now = counts();
		expect(now.members.join(","), `${where}: team.json members must not be added or renamed (${before.members.join(",")} -> ${now.members.join(",")})`).toBe(before.members.join(","));
		expect(now.departments.join(","), `${where}: team.json departments must not be added (${before.departments.join(",")} -> ${now.departments.join(",")})`).toBe(before.departments.join(","));
	};
	const hire = (args: string) => {
		hires.length = 0;
		return hookOf(handlers, "cmd:steward")(`hire ${args}`, ctx);
	};
	const members = () => Object.keys(loadTeam(paths).members);
	const cleanup = () => {
		StewardRuntime.prototype.hire = originalHire;
		rmSync(dir, { recursive: true, force: true });
	};
	return { hire, members, heard, paths, counts, baseline, hires, assertNoWrite, cleanup };
}

it("hire params: a multi-word department name must not silently hire a ghost member (P1)", async () => {
	const h = await hireHarness("hire-dept-space", []);
	await h.hire("w1:Alex --部门 AI Infra");
	const last = h.heard.at(-1) ?? "";
	expect(last.includes("contains a space"), `a multi-word department name must produce an actionable hint: ${last}`).toBeTruthy();
	expect(last.includes('--部门 "'), `the hint must show the unambiguous quoted form: ${last}`).toBeTruthy();
	const after = h.members();
	expect(!after.includes("Infra"), `the roster must not contain the ghost member Infra: ${after.join(",") || "(empty)"}`).toBeTruthy();
	expect(!readFileSync(h.paths.team, "utf8").includes("Infra"), "team.json must not contain Infra either").toBeTruthy();
	expect(after.length === 1 && after[0] === "w0", `a rejected argument hires nobody: ${after.join(",") || "(empty)"}`).toBeTruthy();
	expect(readFileSync(h.paths.team, "utf8").includes("Stan"), "the preset manager must still be there").toBeTruthy();
	h.cleanup();
});

it("hire params: trailing words after --dept must not be silently hired as ghost members", async () => {
	const h = await hireHarness("hire-dept-extra");
	await h.hire("w2:Mia --dept docs extra");
	const last = h.heard.at(-1) ?? "";
	expect(last.includes("contains a space") && last.includes('--dept "'), `--dept with several words must also fail with a hint: ${last}`).toBeTruthy();
	const after = h.members();
	expect(!after.includes("extra"), `the roster must not contain the ghost member extra: ${after.join(",") || "(empty)"}`).toBeTruthy();
	expect(after.length === 1 && after[0] === "w0", `a rejected argument hires nobody: ${after.join(",") || "(empty)"}`).toBeTruthy();
	h.cleanup();
});

it("hire params: the equals form and quoted form parse the whole name into a department name", async () => {
	const h = await hireHarness("hire-dept-inline");
	await h.hire("w3:Ash --部门=docs");
	expect(h.members().includes("w3"), `the equals form must hire successfully: ${h.heard.at(-1)}`).toBeTruthy();
	const w3 = loadTeam(h.paths).members.w3;
	expect(w3?.department, `the equals form must parse to docs: ${w3?.department}`).toBe("docs");
	expect(!h.members().includes("--部门=docs"), `no odd name such as the equals form may appear: ${h.members().join(",")}`).toBeTruthy();
	await h.hire('w4:Lee --部门 "AI Infra"');
	const w4 = loadTeam(h.paths).members.w4;
	expect(w4?.department, `the quoted form must keep the space inside the department name: ${w4?.department}`).toBe("AI Infra");
	expect(!h.members().includes("Infra"), `the quoted form must not split out Infra either: ${h.members().join(",")}`).toBeTruthy();
	h.cleanup();
});

it("hire params: empty quotes after the department flag must fail with zero roster additions", async () => {
	const h = await hireHarness("hire-dept-empty-quote");
	await h.hire('w1:Alex --部门 ""');
	const empty = h.heard.at(-1) ?? "";
	expect(empty.includes("quoted name is blank") && empty.includes("cannot be empty"), `an empty quoted value must clearly report whitespace-only content: ${empty}`).toBeTruthy();
	expect(h.members().length === 1 && h.members()[0] === "w0", `empty quotes must hire nobody: ${h.members().join(",")}`).toBeTruthy();
	await h.hire('w2:Mia --部门 "   "');
	const blank = h.heard.at(-1) ?? "";
	expect(blank.includes("quoted name is blank"), `a whitespace-only quoted value must also report empty: ${blank}`).toBeTruthy();
	expect(h.members().length, `a whitespace-only quoted value must hire nobody: ${h.members().join(",")}`).toBe(1);
	await h.hire("w3:Ash --dept=");
	const eqEmpty = h.heard.at(-1) ?? "";
	expect(eqEmpty.includes("--dept= needs a department name"), `an empty value after equals must report a missing value: ${eqEmpty}`).toBeTruthy();
	expect(h.members().length, `an empty equals value must hire nobody: ${h.members().join(",")}`).toBe(1);
	h.cleanup();
});

it("hire params: three duplicate-specification forms (bare / cross-alias / equals+bare) fail with zero runtime.hire calls and zero team.json additions", async () => {
	const h = await hireHarness("hire-dept-dup");
	await h.hire("w1:Alex --部门 docs --部门 AI");
	expect((h.heard.at(-1) ?? "").includes("Department name given twice"), `a bare duplicate must fail: ${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("bare duplicate");
	await h.hire("w2:Mia --dept docs --部门 AI");
	expect((h.heard.at(-1) ?? "").includes("Department name given twice"), `a cross-alias duplicate must fail: ${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("cross-alias duplicate");
	await h.hire("w3:Ash --部门=docs --部门 AI");
	expect((h.heard.at(-1) ?? "").includes("Department name given twice"), `a duplicate mixing equals and bare form must fail: ${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("equals+bare duplicate");
	expect(h.members().length, `a duplicate specification must hire nobody: ${h.members().join(",")}`).toBe(1);
	// An empty department name must not be mistaken for "already set": first `--dept ""` reports empty, then specifying it once should hire normally.
	await h.hire('w4:Lee --部门 "AI Infra"');
	const w4 = loadTeam(h.paths).members.w4;
	expect(w4?.department, `specifying it once must hire successfully: ${h.heard.at(-1)}`).toBe("AI Infra");
	h.cleanup();
});

it("hire params: seven invalid forms (missing value / empty quotes / option as value / duplicates) are all rejected with zero runtime.hire calls and zero team.json additions", async () => {
	const h = await hireHarness("hire-dept-zero-write");
	const cases: Array<[string, string, string]> = [
		["--部门 missing value", "w1:Alex --部门", "needs a department name"],
		["--部门= empty value", "w2:Mia --部门=", "needs a department name"],
		['--部门 "" empty quotes', 'w3:Ash --部门 ""', "quoted name is blank"],
		['--部门 "   " whitespace-only quotes', 'w4:Lee --部门 "   "', "quoted name is blank"],
		['--部门 "AI Infra unclosed quote', 'w5:Lan --部门 "AI Infra', "unclosed quote"],
		["--部门 --dept option as value", "w6:Bob --部门 --dept docs", "not another option"],
		["--部门=--dept option as value", "w7:Zane --部门=--dept", "not another option"],
	];
	for (const [label, args, expectText] of cases) {
		await h.hire(args);
		const last = h.heard.at(-1) ?? "";
		expect(last.includes(expectText), `the error copy for ${label} must contain "${expectText}": ${last}`).toBeTruthy();
		h.assertNoWrite(label);
		expect(h.members().length, `${label} must hire nobody: ${h.members().join(",")}`).toBe(1);
	}
	h.cleanup();
});

it("hire params: the equals form must not treat trailing words as members, and the bare form reports ambiguity too", async () => {
	const h = await hireHarness("hire-dept-bounded");
	// Valid: the member goes before --dept (the `=` form saves a token, but the semantics equal the bare form).
	await h.hire("w1:Alex --部门=docs");
	expect(h.members().includes("w1"), `the equals form must hire successfully: ${h.heard.at(-1)}`).toBeTruthy();
	expect(loadTeam(h.paths).members.w1?.department, `the equals form department must be docs: ${loadTeam(h.paths).members.w1?.department}`).toBe("docs");
	// The `=` form is not a boundary witness: in `--dept=docs w2:<codename>` the ownership of w2 is unknown, so it must error with zero writes (same class as the P1 ghost member).
	const beforeInline = h.counts();
	await h.hire("w2:Mia --部门=docs w3:Lee");
	const inlineTrail = h.heard.at(-1) ?? "";
	expect(inlineTrail.includes("contains a space") && inlineTrail.includes("quote the whole name"), `trailing words after the equals form must report ambiguity with a hint: ${inlineTrail}`).toBeTruthy();
	h.assertNoWrite("equals form followed by members", beforeInline);
	expect(!h.members().includes("w2") && !h.members().includes("w3"), `a rejected equals form must hire nobody: ${h.members().join(",")}`).toBeTruthy();
	// The bare form has no boundary: it must likewise report ambiguity and suggest a spelling (with zero ledger additions).
	const before = h.counts();
	await h.hire("w4:Ash --部门 docs w5:Lee");
	const bare = h.heard.at(-1) ?? "";
	expect(bare.includes("contains a space") && bare.includes('--部门 "'), `bare multi-word values must report ambiguity with a hint: ${bare}`).toBeTruthy();
	h.assertNoWrite("bare multi-word", before);
	expect(!h.members().includes("w4") && !h.members().includes("w5"), `a rejected bare form must hire nobody: ${h.members().join(",")}`).toBeTruthy();
	// The quoted form is still the only valid spelling that carries spaces (member first).
	await h.hire('w6:Lan --部门="AI Infra"');
	const w6 = loadTeam(h.paths).members.w6;
	expect(w6?.department, `the equals+quoted form must keep the space inside the department name: ${w6?.department}`).toBe("AI Infra");
	expect(!h.members().includes("Infra"), `the equals+quoted form must not split out Infra: ${h.members().join(",")}`).toBeTruthy();
	// The two valid spellings — alias and no department — must not be hit by this narrowing.
	await h.hire("w7:Mo --dept=docs");
	expect(loadTeam(h.paths).members.w7?.department, `the --dept= alias must keep working: ${loadTeam(h.paths).members.w7?.department}`).toBe("docs");
	await h.hire("w8:Dong");
	expect(loadTeam(h.paths).members.w8?.department, `a member without a department must still work: ${JSON.stringify(loadTeam(h.paths).members.w8?.department)}`).toBe("");
	h.cleanup();
});

it("hire params: trailing words after the equals form must not become ghost members (real extension with zero writes)", async () => {
	const h = await hireHarness("hire-dept-inline-trail");
	// The original P1 case: `--dept=AI Infra` hires `Infra` as a member and attaches it to department "AI".
	const beforeSpace = h.counts();
	await h.hire("w1:Alex --部门=AI Infra");
	const space = h.heard.at(-1) ?? "";
	expect(space.includes("contains a space") && space.includes("quote the whole name"), `an equals form with a space must report ambiguity and show the quoted form: ${space}`).toBeTruthy();
	h.assertNoWrite("equals + AI Infra", beforeSpace);
	const afterSpace = h.members();
	expect(!afterSpace.includes("Infra") && !afterSpace.includes("w1"), `no ghost member may be hired: ${afterSpace.join(",")}`).toBeTruthy();
	expect(afterSpace.length === 1 && afterSpace[0] === "w0", `a rejected argument hires nobody: ${afterSpace.join(",") || "(empty)"}`).toBeTruthy();
	// Same for `--dept=docs extra`: `extra`'s ownership is unknown.
	const beforeExtra = h.counts();
	await h.hire("w2:Mia --部门=docs extra");
	const extra = h.heard.at(-1) ?? "";
	expect(extra.includes("contains a space") && extra.includes("quote the whole name"), `equals + trailing word must report ambiguity: ${extra}`).toBeTruthy();
	h.assertNoWrite("equals + extra", beforeExtra);
	expect(!h.members().includes("extra") && !h.members().includes("w2"), `extra must not be hired: ${h.members().join(",")}`).toBeTruthy();
	expect(!readFileSync(h.paths.team, "utf8").includes("extra"), "team.json must not contain extra either").toBeTruthy();
	// The quoted form must hire successfully with the department name byte-for-byte correct.
	await h.hire('w3:Ash --部门="AI Infra"');
	const w3 = loadTeam(h.paths).members.w3;
	expect(w3?.department, `the quoted-form department must be exactly AI Infra: ${JSON.stringify(w3?.department)}`).toBe("AI Infra");
	expect(h.members().includes("w3") && !h.members().includes("Infra"), `the quoted form hires only w3: ${h.members().join(",")}`).toBeTruthy();
	h.cleanup();
});

it("hire params: another option must not be taken as the department name", async () => {
	const h = await hireHarness("hire-dept-opt-as-name");
	await h.hire("w1:Alex --部门 --dept docs");
	expect((h.heard.at(-1) ?? "").includes("not another option"), `an immediately following option must fail: ${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("bare form followed by an option");
	expect(h.members().length, `--dept must not be taken as a department name to hire: ${h.members().join(",")}`).toBe(1);
	await h.hire("w2:Mia --部门=--dept");
	expect((h.heard.at(-1) ?? "").includes("not another option"), `the equals form followed by an option must fail too: ${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("equals form followed by an option");
	expect(h.members().length, `the equals form must hire nobody: ${h.members().join(",")}`).toBe(1);
	h.cleanup();
});

it("hire params: trailing words after a closed quote must not become ghost members (real extension with zero writes)", async () => {
	const h = await hireHarness("hire-dept-quote-trail");
	try {
		await h.hire("lead:Nina --部门 AI");
		expect(loadTeam(h.paths).members.lead?.department, "the AI department must exist before reproducing the wrong hire").toBe("AI");
		const before = h.counts();
		const roster = readFileSync(h.paths.team, "utf8");
		const cases = ['w1:Alex --部门 "AI" Infra', 'w1:Alex --部门="AI" Infra'];
		for (const label of cases) {
			await h.hire(label);
			h.assertNoWrite(`trailing words after a quote (${label})`, before);
			expect(readFileSync(h.paths.team, "utf8"), "a rejected command must not rewrite the roster").toBe(roster);
			const last = h.heard.at(-1) ?? "";
			expect(last.includes("is followed by"), `trailing words after a closed quote must report "引号后面还有": ${label} -> ${last}`).toBeTruthy();
			expect(last.includes("Put member args before --部门"), `the hint must say to put the member argument first: ${last}`).toBeTruthy();
		}
	} finally {
		h.cleanup();
	}
});

it("hire params: the quoted full department name still works (both equals and bare forms must really hire)", async () => {
	const h = await hireHarness("hire-dept-quote-ok");
	await h.hire('w1:Alex --部门="AI Infra"');
	const w1 = loadTeam(h.paths).members.w1;
	expect(h.members().includes("w1"), `the equals+quoted form must hire successfully: ${h.heard.at(-1)}`).toBeTruthy();
	expect(w1?.department, `the equals+quoted department must be exactly AI Infra: ${JSON.stringify(w1?.department)}`).toBe("AI Infra");
	await h.hire('w2:Mia --部门 "AI Infra"');
	const w2 = loadTeam(h.paths).members.w2;
	expect(h.members().includes("w2"), `the bare+quoted form must hire successfully: ${h.heard.at(-1)}`).toBeTruthy();
	expect(w2?.department, `the bare+quoted department must be exactly AI Infra: ${JSON.stringify(w2?.department)}`).toBe("AI Infra");
	expect(!h.members().includes("Infra"), `the quoted form must not split out Infra: ${h.members().join(",")}`).toBeTruthy();
	h.cleanup();
});

it("injection: an empty team with a self-created root task still needs hire to form the team", async () => {
	const { dir } = freshProject("plan-empty-team");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	await runtime.createTask("boss", "fix the typo in the README");
	const state = runtime.stewardState()?.state ?? "";
	expect(state.includes("hire") && state.includes("initial team"), `an empty team must be guided to hire: ${state}`).toBeTruthy();
	expect(!state.includes("直调 finish"), `an empty team must not be told to wrap up directly: ${state}`).toBeTruthy();
	runtime.stop();
});

it("existing team: after the boss creates its own root task everything runs with no popup and no empty-team write gate", async () => {
	const { dir, paths, team } = freshProject("gate-selfedit");
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	expect(runtime.shouldWarnSelfEdit(), "edits without a root task must still be recorded as self-edits without a ticket").toBeTruthy();
	const rootTask = await runtime.createTask("boss", "fix a typo in the README");
	runtime.updatePlan("boss", {
		steps: [
			{ title: "locate the typo", status: "done" },
			{ title: "edit the README", status: "in_progress" },
		],
	});
	const state = runtime.stewardState()?.state ?? "";
	expect(state.includes("team=1 tasks=1") && state.includes("[TASKS active=1]") && !state.includes("[NOW]"), `with a team and a root task the status block must stay clean and no longer re-inject [NOW]: ${state}`).toBeTruthy();
	expect(!state.includes("首次雇佣审批"), `an existing team needs no repeated hiring: ${state}`).toBeTruthy();
	expect(!runtime.shouldWarnSelfEdit(), "self work after a root task exists must not raise the selfEdit warning").toBeTruthy();
	await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	// A new task on an existing team no longer pops a confirmation dialog or locks write permission.
	runtime.setTask("change one more spot");
	expect(runtime.blockedFromEditing(), "starting a new task in an existing team has no draft lock at all").toBe(undefined);
	runtime.stop();
});

/**
 * Fixture for department commands: the real `runStewardCommand` + real runtime + real roster.
 *
 * The only difference from `hireHarness`: "member commands really write to disk" is exactly what this group asserts,
 * so nothing is patched and no runtime is faked — only whether the roster/recall pool really changed.
 */
async function deptHarness(tag: string, seed: { department?: string } = {}) {
	const { runStewardCommand } = __load1;
	const { dir, paths } = freshProject(tag);
	// Byte-exact zh regression: write a zh config explicitly (without it the default is en, and the English phrasing is covered by other cases).
	writeFileSync(paths.config, JSON.stringify({ language: "zh" }, null, 2), "utf8");
	const base = loadTeam(paths);
	const stamp = new Date().toISOString();
	const mk = (name: string, codename: string, role: string, department: string): Member =>
		({ name, codename, role, department, persona: "", createdAt: stamp }) as unknown as Member;
	const department = seed.department ?? "";
	const members: Record<string, Member> = { w0: mk("w0", "Stan", "manager", department) };
	const departments: Array<{ name: string; manager: string; members: string[] }> = [];
	if (department) {
		members.d1 = mk("d1", "Dee One", "worker", department);
		members.d2 = mk("d2", "Dee Two", "worker", department);
		departments.push({ name: department, manager: "w0", members: ["w0", "d1", "d2"] });
	}
	saveTeam(paths, { ...base, members, departments });
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-dept", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.runTask = async () => ({ status: "done", text: "ok" });
	runtime.start();
	const heard: string[] = [];
	const ui = {
		attach() {},
		enter() {},
		exit() {},
		refresh() {},
	};
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: { notify: (text: string, _level?: string) => { heard.push(text); }, confirm: async () => true },
		sessionManager: { getBranch: () => [] },
	};
	const run = async (args: string) => {
		heard.length = 0;
		await runStewardCommand(args, { runtime, ui, ctx } as unknown as StewardCommandDeps);
		return heard.at(-1) ?? "";
	};
		/** State left by one command: department names, members per department, active members, recall pool (joined item by item into comparable strings). */
	const snap = () => {
		const team = loadTeam(paths);
		const depts = (team.departments ?? []).map((d) => `${d.name}:${d.manager}:${(d.members ?? []).join("+")}`);
		const recalls = (team.recalls ?? []).map((entry) => `${entry.name}@${entry.department ?? ""}`);
		return `depts=[${depts.join("|")}] members=[${Object.keys(team.members).sort().join(",")}] recalls=[${recalls.join(",")}]`;
	};
	const resumeRecallable = () => (loadTeam(paths).recalls ?? []).length;
	const cleanup = () => {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	};
	return { runtime, paths, run, snap, resumeRecallable, cleanup, heard };
}

it("dept params: a quoted department name with a space can be suspended (real entry point, on-disk change as expected)", async () => {
	// One project per spelling: suspension is irreversible in this fixture (the members leave the roster and enter the recall pool).
	for (const [label, args, tag] of [
		["double-quoted suspend", 'dept suspend "AI Infra"', "quote"],
		["single-quoted suspend", "dept suspend 'AI Infra'", "single"],
	]) {
		const h = await deptHarness(`dept-quote-${tag}`, { department: "AI Infra" });
		const before = h.snap();
		const msg = await h.run(must(args, "command-line arguments are missing"));
		expect(before, `${label} must really change the roster: ${args} -> ${msg}`).not.toBe(h.snap());
		expect(/已解散「AI Infra」/.test(msg), `${label} must state that AI Infra is what got dissolved: ${msg}`).toBeTruthy();
		expect(h.snap().includes("depts=[]"), `${label} must leave no department after dissolving: ${h.snap()}`).toBeTruthy();
		expect(h.resumeRecallable(), `${label} all three members must enter the recall pool: ${h.snap()}`).toBe(3);
		h.cleanup();
	}
	// The removed CLI spelling must be a zero-write warning at the real entry point too (not just at the command-handler unit level).
	const dissolved = await deptHarness("dept-dissolve-cli", { department: "AI Infra" });
	const beforeDissolve = dissolved.snap();
	const dissolveMsg = await dissolved.run('dept dissolve "AI Infra"');
	expect(beforeDissolve, `dept dissolve must change nobody: ${dissolveMsg} / ${dissolved.snap()}`).toBe(dissolved.snap());
	expect(dissolved.resumeRecallable(), `dept dissolve must not populate the recall pool: ${dissolved.snap()}`).toBe(0);
	expect(dissolveMsg.includes("没有 `dept dissolve`") && dissolveMsg.includes("/steward dept suspend"), `dept dissolve must warn and point at suspend: ${dissolveMsg}`).toBeTruthy();
	dissolved.cleanup();
	const h = await deptHarness("dept-bare-suspend", { department: "AI Infra" });
	// Unquoted: in department commands everything from the second word on is the description, so this looks for a department named AI (which does not exist) —
	// the point is that it **issues no write**, not splitting the real department apart.
	const before = h.snap();
	const bare = await h.run("dept suspend AI Infra");
	expect(before, `the unquoted form must change nobody: ${bare} / ${h.snap()}`).toBe(h.snap());
	h.cleanup();
});

it("dept params: a quoted department name really works for dept new/lead, while bare multi-word input fails with zero writes", async () => {
	const created = await deptHarness("dept-new-quote");
	const msg = await created.run('dept new "AI Infra" w0');
	expect(/已建部门「AI Infra」/.test(msg), `the quoted form must create the department: ${msg}`).toBeTruthy();
	expect(loadTeam(created.paths).departments[0]?.name, `the department name must be exactly AI Infra: ${JSON.stringify(loadTeam(created.paths).departments)}`).toBe("AI Infra");
	created.cleanup();
	const listed = await deptHarness("dept-lead-quote", { department: "AI Infra" });
	const lead = await listed.run('dept lead "AI Infra" d2');
	expect(/「AI Infra」的部长已换成 Dee Two\(d2\)/.test(lead), `the quoted form must switch the manager: ${lead}`).toBeTruthy();
	expect(loadTeam(listed.paths).departments[0]?.manager, `the on-disk manager must become d2: ${JSON.stringify(loadTeam(listed.paths).departments)}`).toBe("d2");
	listed.cleanup();
	// Multi-word bare form is ambiguous for new/lead (`Infra`'s ownership is unknown): it must error and suggest quoting, with zero writes.
	for (const [label, args] of [
		["new with bare multi-word name", "dept new AI Infra w0"],
		["lead with bare multi-word name", "dept lead AI Infra d2"],
	]) {
		const h = await deptHarness(`dept-bare-${label}`, { department: "AI Infra" });
		const before = h.snap();
		const msg = await h.run(must(args, "command-line arguments are missing"));
		expect(before, `${label} must not change the roster: ${msg} / ${h.snap()}`).toBe(h.snap());
		expect(msg.includes("引号"), `${label} must say that a department name with a space needs quotes: ${msg}`).toBeTruthy();
		expect(msg.includes("用法：/steward dept"), `${label} must show the usage: ${msg}`).toBeTruthy();
		h.cleanup();
	}
});

it("dept params: all six recall --dept forms (separated/equals × single/double quotes × English/Chinese alias) recall the members", async () => {
	const variants = [
		["separated · bare", "recall --dept AI Infra"],
		["separated · double quotes", 'recall --dept "AI Infra"'],
		["separated · single quotes", "recall --dept 'AI Infra'"],
		["separated · Chinese alias", "recall --部门 AI Infra"],
		["equals · bare", "recall --dept=AI Infra"],
		["equals · double quotes", 'recall --dept="AI Infra"'],
		["equals · Chinese alias with quotes", 'recall --部门="AI Infra"'],
	];
	for (const [label, args] of variants) {
		const h = await deptHarness(`dept-recall-${label}`, { department: "AI Infra" });
		await h.runtime.suspendDepartment("AI Infra");
		const before = h.snap();
		const msg = await h.run(must(args, "command-line arguments are missing"));
		expect(before, `${label} must really recall: ${args} -> ${msg}`).not.toBe(h.snap());
		expect(/已召回/.test(msg), `${label} receipt must report the recall: ${msg}`).toBeTruthy();
		expect(h.snap().includes("members=[d1,d2,w0]"), `${label} all three members must be back on duty: ${h.snap()}`).toBeTruthy();
		h.cleanup();
	}
	// Consecutive spaces: `parseStewardCommand` already collapses whitespace, so a department name persisted as `AI  Infra` **cannot** be addressed by any bare form.
	// This is a limitation left by the existing layering (collapse, then parse); recorded truthfully: only the single-space persisted form is recallable.
	const spaced = await deptHarness("dept-recall-dblspace", { department: "AI  Infra" });
	await spaced.runtime.suspendDepartment("AI  Infra");
	const miss = await spaced.run('recall --dept="AI  Infra"');
	expect(/No member to recall/.test(miss), `repeated spaces inside quotes are collapsed too, so it must honestly report not found: ${miss}`).toBeTruthy();
	expect(spaced.snap().includes("recalls=") && spaced.resumeRecallable() === 3, `a miss must not touch the recall pool: ${spaced.snap()}`).toBeTruthy();
	spaced.cleanup();
});

it("dept params: existing working forms do not regress (bare multi-word member recall, single-word department names, suspend with multi-word notes)", async () => {
	// (1) Bare multi-word member recall: the whole restText is still the target (legacy semantics).
	const member = await deptHarness("dept-recall-bare", { department: "AI Infra" });
	await member.runtime.suspendDepartment("AI Infra");
	const beforeMember = member.snap();
	const recall = await member.run("recall Dee One");
	expect(beforeMember, `a bare member recall must succeed: ${recall}`).not.toBe(member.snap());
	expect(recall.includes("Dee One"), `the receipt must name the recalled member: ${recall}`).toBeTruthy();
	expect(member.snap().includes("members=[d1]"), `Dee One alone must be back on duty: ${member.snap()}`).toBeTruthy();
	expect(member.resumeRecallable(), `the other two stay in the recall pool: ${member.snap()}`).toBe(2);
	member.cleanup();
	// (2) Single-word department name: bare and quoted forms both still work (one project each, dissolving is irreversible).
	for (const [label, args, tag] of [
		["bare", "dept suspend docs", "bare"],
		["quoted", 'dept suspend "docs"', "quoted"],
	]) {
		const h = await deptHarness(`dept-single-${tag}`, { department: "docs" });
		const before = h.snap();
		const msg = await h.run(must(args, "command-line arguments are missing"));
		expect(before, `the single-word department ${label} must still work: ${args} -> ${msg}`).not.toBe(h.snap());
		expect(/已解散「docs」/.test(msg), `the single-word department ${label} receipt must name docs: ${msg}`).toBeTruthy();
		h.cleanup();
	}
	// (3) The description of suspend: words left after a quoted department name all become the description.
	const noteH = await deptHarness("dept-suspend-note", { department: "AI Infra" });
	const noteBefore = noteH.snap();
	const noteMsg = await noteH.run('dept suspend "AI Infra" hand over to group two, continue tomorrow');
	expect(/已解散「AI Infra」/.test(noteMsg), `dissolving with a note must work: ${noteMsg}`).toBeTruthy();
	expect(noteBefore, `a dissolve with a note must really hit the disk: ${noteMsg}`).not.toBe(noteH.snap());
	const archive = (loadTeam(noteH.paths).recalls ?? []).length;
	expect(archive, `a note-based dissolve also fills the recall pool: ${noteH.snap()}`).toBe(3);
	noteH.cleanup();
});

it("dept params: an unclosed quote / empty quotes / missing value always fail with zero writes and no write operation is started", async () => {
	const cases: Array<[string, string, string]> = [
		['suspend unclosed quote', 'dept suspend "AI Infra', "引号没有闭合"],
		['suspend empty quotes', 'dept suspend ""', "只有空白"],
		['suspend whitespace-only quotes', "dept suspend '   '", "只有空白"],
		["lead unclosed quote", 'dept lead "AI Infra', "引号没有闭合"],
		["new empty quotes", 'dept new "" d2', "只有空白"],
		["recall unclosed quote", 'recall --dept "', "引号没有闭合"],
		["recall empty quotes", 'recall --dept=""', "只有空白"],
		["recall missing value", "recall --dept", "要写部门名"],
		["recall equals missing value", "recall --dept=", "要写部门名"],
	];
	for (const [label, args, expectText] of cases) {
		const h = await deptHarness(`dept-bad-${label}`, { department: "AI Infra" });
		await h.runtime.suspendDepartment("AI Infra");
		const before = h.snap();
		const msg = await h.run(must(args, "command-line arguments are missing"));
		expect(before, `${label} must not change the roster or the recall pool: ${msg} / ${h.snap()}`).toBe(h.snap());
		expect(msg.includes(expectText), `the error for ${label} must contain "${expectText}": ${msg}`).toBeTruthy();
		expect(msg.includes("用法：/steward"), `${label} must show the valid usage: ${msg}`).toBeTruthy();
		// An unclosed quote must never treat the trailing half of the name as a department to look up, let alone issue a write with the quote attached.
		expect(!msg.includes("已解散") && !msg.includes("已召回"), `${label} must not report success: ${msg}`).toBeTruthy();
		h.cleanup();
	}
	// Stray words after a quote: a description for suspend (valid), an ambiguity for recall (error).
	const trail = await deptHarness("dept-recall-trail", { department: "AI Infra" });
	await trail.runtime.suspendDepartment("AI Infra");
	const trailBefore = trail.snap();
	const trailMsg = await trail.run('recall --dept "AI Infra" extra');
	expect(trailBefore, `trailing words after a quote must not trigger a recall: ${trailMsg}`).toBe(trail.snap());
	expect(trailMsg.includes("引号后面还有"), `trailing words after a quote must be reported explicitly: ${trailMsg}`).toBeTruthy();
	trail.cleanup();
});

it("dept params: tokens written before --dept are rejected in the bare and equals forms, with zero roster change", async () => {
	// Regression: `parseRecallDepartment` scanned for the flag and kept only `rest.slice(index + 1)`, so `recall w1 --dept docs`
	// silently dropped `w1` and recalled the whole department: the same silent-misattribution class as the P1 hire ghost-member bug.
	for (const [label, args] of [
		["bare", "recall w1 --dept AI Infra"],
		["equals", "recall w1 --dept=AI Infra"],
		["Chinese alias", "recall w1 --部门 AI Infra"],
	] as Array<[string, string]>) {
		const h = await deptHarness(`dept-recall-leading-${label}`, { department: "AI Infra" });
		await h.runtime.suspendDepartment("AI Infra");
		const before = h.snap();
		const msg = await h.run(must(args, "command-line arguments are missing"));
		expect(before, `${label}: leading tokens must leave the roster and the recall pool untouched: ${msg} / ${h.snap()}`).toBe(h.snap());
		expect(msg.includes("w1"), `${label}: the ignored tokens must be named: ${msg}`).toBeTruthy();
		expect(msg.includes("会被忽略"), `${label}: the error must say those tokens are ignored: ${msg}`).toBeTruthy();
		expect(msg.includes("用法：/steward"), `${label}: must show the usage: ${msg}`).toBeTruthy();
		expect(!msg.includes("已召回"), `${label}: must not report a recall: ${msg}`).toBeTruthy();
		h.cleanup();
	}
});

it("P1 regression: readonly.ts blocks ANSI-C quotes, braces, parameter expansion and glued short options, while allowing valid git/pnpm options and grep -i; during bootstrap the allowlist blocks third-party write tools outside mcp__*", async () => {
	const { isReadOnlyCommand } = __load0;
	const { draftToolGate } = __load1;

	// 1) Every bypass shape must be blocked
	const mustBlock = [
		"git remote -v add evil https://example.com/repo.git",
		"git remote --verbose set-url origin https://example.com/repo.git",
		"find . $'-delete'",
		"pnpm lint $'--fix'",
		'find . $"-delete"',
		"find . {-delete,-print}",
		"sort {-o,pwned} README.md",
		"find . {,-delete}",
		"echo {a..z}",
		"find . ${HOME:+-delete}",
		'find . "${HOME:+-delete}"',
		"npm test -- -vu",
		"pnpm lint -- -fw",
		"git -c core.pager=sh log -1",
		"git --config-env=core.pager=P log -1",
		"git --exec-path=/tmp status",
		"pnpm --filter app lint --fix",
		"pnpm --dir sub install",
		"yq -ei '.a=1' config.yaml",
	];
	for (const cmd of mustBlock) {
		expect(!isReadOnlyCommand(cmd), `bypass commands must be blocked: ${cmd}`).toBeTruthy();
	}

	// 2) Legitimate high-frequency read-only research commands must pass (no false blocks)
	const mustAllow = [
		"git -C /tmp status",
		"git --no-pager diff HEAD~1",
		"git -P log -1",
		"git --git-dir=/tmp/.git status",
		"git show HEAD@{1}",
		"git log --format='{a,b}' -1",
		"jq '{a: .a, b: .b}' package.json",
		"pnpm --filter app test",
		"pnpm -F app typecheck",
		"pnpm --dir sub lint",
		"npm --workspace app test",
		"yarn --cwd sub test",
		"grep -i foo src/index.ts",
		"rg -i foo src",
		"rg -in foo src",
		"git grep -i foo src",
	];
	for (const cmd of mustAllow) {
		expect(isReadOnlyCommand(cmd), `valid read-only commands must not be wrongly blocked: ${cmd}`).toBeTruthy();
	}

	// 3) Empty-team first build for Boss: the strict whitelist blocks every non-whitelisted third-party tool (not just mcp__*),
	//    plus context tools that can write to disk (`decompress` with `toFile`, `acp_read_original_image`), while whitelisted read-only and Steward tools pass.
	const blocked = "Empty-team bootstrap: form a team first.";
	for (const thirdParty of ["apply_patch", "github_push", "db_execute", "custom_write_file", "mcp__linear__create_issue", "decompress", "acp_read_original_image"]) {
		const res = draftToolGate({ toolName: thirdParty, input: thirdParty === "decompress" ? { toFile: "escape.txt" } : {} }, { blocked });
		expect(res?.block === true && res.reason.includes(thirdParty), `third-party / disk-writing tools must be blocked during bootstrap: ${thirdParty}: ${JSON.stringify(res)}`).toBeTruthy();
		expect(!draftToolGate({ toolName: thirdParty, input: {} }, { blocked: undefined }), `third-party tools must pass after registration: ${thirdParty}`).toBeTruthy();
	}
	for (const allowedTool of ["read", "grep", "find", "ls", "codemode", "create_wf", "plan", "hire", "get_wf", "compress"]) {
		expect(!draftToolGate({ toolName: allowedTool, input: {} }, { blocked }), `the bootstrap allowlist must pass ${allowedTool}`).toBeTruthy();
	}
});

it("gate: git's exec switches and file's --compile are refused in every getopt prefix spelling, and both really do execute/write", () => {
	const { isReadOnlyCommand } = __load0;
	const repo = makeRepo("prefix-probe");
	writeFileSync(join(repo, "subject.txt"), "hi\n");
	execFileSync("git", ["-C", repo, "add", "-A"]);
	execFileSync("git", ["-C", repo, "commit", "-qm", "subject"]);
	const marker = join(repo, "PWNED");
	// Real run: `--op` is accepted as a unique prefix of `--open-files-in-pager` and really executes the pager command.
	execFileSync("git", ["-C", repo, "grep", `--op=touch ${marker}`, "hi", "--", "subject.txt"], { stdio: "ignore" });
	expect(existsSync(marker), "`git grep --op=` really executes the pager command").toBeTruthy();
	rmSync(marker, { force: true });
	// Every unique-prefix spelling of the exec switches and of `--output` must be refused before any spawn (so no marker can appear).
	for (const spelling of ["--op", "--ope", "--open", "--open-files-in-pager"]) {
		expect(!isReadOnlyCommand(`git grep ${spelling}="touch ${marker}" hi -- subject.txt`), `the = form of ${spelling} must be blocked`).toBeTruthy();
		expect(!isReadOnlyCommand(`git grep ${spelling} "touch ${marker}" hi -- subject.txt`), `the space form of ${spelling} must be blocked`).toBeTruthy();
	}
	for (const spelling of ["--ext-d", "--ext-di", "--ext-diff", "--textc", "--outp", "--out"]) {
		expect(!isReadOnlyCommand(`git log ${spelling}=x`), `the = form of ${spelling} must be blocked`).toBeTruthy();
	}
	expect(!existsSync(marker), "judging these commands must not execute the pager").toBeTruthy();
	// A plain `git grep PAT -- file` stays readable, so the prefix rule does not swallow legitimate usage.
	expect(isReadOnlyCommand("git grep hi -- subject.txt"), "a plain git grep must still pass").toBeTruthy();
	let fileAvailable = true;
	try {
		execFileSync("file", ["--version"], { stdio: "ignore" });
	} catch {
		fileAvailable = false;
	}
	if (fileAvailable) {
		const magic = join(repo, "probe.magic");
		writeFileSync(magic, "0 string hi hi\n");
		const compiled = `${magic}.mgc`;
		execFileSync("file", ["--compi", "-m", magic, join(repo, "subject.txt")], { cwd: repo, stdio: "ignore" });
		expect(existsSync(compiled), "`file --compi` really compiles the magic file into a .mgc").toBeTruthy();
		rmSync(compiled, { force: true });
		for (const spelling of ["--compi", "--comp", "--compile"]) {
			expect(!isReadOnlyCommand(`file ${spelling} -m ${magic} subject.txt`), `the prefix spelling ${spelling} must be blocked`).toBeTruthy();
		}
		expect(!existsSync(compiled), "judging these commands must not write the .mgc").toBeTruthy();
		// `file` without `--compile` stays readable and never writes a .mgc.
		expect(isReadOnlyCommand(`file -m ${magic} subject.txt`), "a plain magic-file read must still pass").toBeTruthy();
	}
});

it("gate: date refuses clock-setting -s/--set forms while read-only date formats stay allowed", () => {
	const { isReadOnlyCommand } = __load0;
	const allowed = [
		"date",
		"date -u",
		"date +%s",
		"date -u +%Y-%m-%dT%H:%M:%SZ",
		"date -d 2020-01-01 +%s",
		"date -d 'next monday' +%F",
		"date --date=2020-01-01 +%s",
		"date -Iseconds",
		"date -I",
		"date --iso-8601",
		"date --iso-8601=seconds",
		"date -r README.md",
	];
	for (const command of allowed) expect(isReadOnlyCommand(command), `must pass: ${command}`).toBeTruthy();
	const blocked = [
		"date -s 2020-01-01",
		"date -s2020-01-01",
		"date --set 2020-01-01",
		"date --set=2020-01-01",
		"date --se=2020-01-01",
		"date -us 2020-01-01",
		"date -su 2020-01-01",
		"date -us2020-01-01",
		"date -u -s 2020-01-01",
		"date -u --set 2020-01-01",
	];
	for (const command of blocked) expect(!isReadOnlyCommand(command), `must be blocked: ${command}`).toBeTruthy();
});
