import { expect, it } from "vitest";
import { execFileSync, type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import {
	ALL_RACK_EVENT_KINDS,
	isRackEvent,
	memberLanguageOf,
	memberRpcCancelReply,
	memberRpcNotSentReply,
	memberRpcTimeoutReply,
	resolveConfiguredModelForMember,
} from "../../src/rack/rack-protocol.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StatusTracker } from "../../src/workflow/status.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { type FakeTimer, poolState, rackState, } from "./_rack-internals.ts";
import { RACK_HANDSHAKE_MS, portOf, sleep, timerHost, until } from "./_rack-routing-fixture.ts";

const { RackProcess } = hostModule;

it("rack-routing: a lost member-registered directory must warn explicitly and refuse to start a session in the root main directory, and rebuilds recover automatically", async () => {
	// Defect site: `ensureBoundMember` dropped a member from the Map as soon as its registered directory was missing, `memberDirOf` fell back to `options.cwd`,
	// and the member silently started a session in the **root main directory** — the next write/bash changed the root main branch, while the front desk only saw "fell back".
	// After the fix: keep the registration, warn naming the missing directory and the root main directory, and throw a rejection; `setMemberDir` to a new worktree restores it.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-stale-dir-"));
	trackTempDir(dir);
	// A real git repo: a member writing in the root main directory leaves a detectable dirty file, and the "not a git directory" branch can be compared against a real repository too.
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "the temporary repo must init").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "the temporary repo needs one commit").toBe(0);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const stale = join(dir, "wt-stale");
	mkdirSync(stale, { recursive: true });
	// The model answers with a single bash file-write call: where it really lands is visible at a glance.
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const content = messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");
		const writing = text.includes("write into the directory");
		const delta = writing
			? { tool_calls: [{ index: 0, id: "stale-cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf stale > who.txt" }) } }] }
			: { content: "write complete" };
		const frame = (data: Record<string, unknown>, finish: string | null): string => `data: ${JSON.stringify({ id: "stale-probe", object: "chat.completion.chunk", model: "stale-probe", choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, writing ? "tool_calls" : "stop") + "data: [DONE]\n\n");
	});
	const warnings: string[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions"), onWarning: (message) => warnings.push(message) });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${portOf(server)}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "stale-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stale-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/stale-probe", thinkingLevel: "low" });
		// The rack opens worktreeLock as SQLite (the shared-checkout release probe), so this must be a real database file.
		const makeLock = (name: string): string => {
			const file = join(dir, name);
			new DatabaseSync(file).close();
			return file;
		};
		const lockFile = makeLock("wt-stale.lock");
		await pool.setMemberDir("w1", stale, lockFile);
		rmSync(stale, { recursive: true, force: true });
		// 1. The dispatch must fail and name the problem: it must never quietly land in the root main directory.
		const refused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(refused instanceof Error, `a lost directory must fail the dispatch: ${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `the refusal reason must name the safety semantics: ${refused.message}`).toBeTruthy();
		expect(refused.message.includes(stale), `the refusal reason must point at the lost directory: ${refused.message}`).toBeTruthy();
		expect(refused.message.includes(dir), `the refusal reason must point at the project main directory: ${refused.message}`).toBeTruthy();
		// The warning must really reach the host (it is silent only when RackPool injects no onWarning).
		expect(warnings.some((message) => message.includes(stale) && message.includes("refusing")), `a warning must be emitted explicitly: ${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "no file written by a member may appear in the root main directory").toBeTruthy();
		expect(git("status", "--porcelain", "--untracked-files=no").stdout.trim(), "the root main directory must stay clean (no tracked file was miswritten)").toBe("");
		// 2. The same dispatch is still refused before the registration is updated (not a one-off flake).
		const stillRefused = await pool.ensureMember("w1").catch((error) => error);
		expect(stillRefused instanceof Error && stillRefused.message.includes("refusing to fall back to the project root"), `it must keep refusing until the registration is updated: ${stillRefused}`).toBeTruthy();
		// 3. A registered directory that exists but is not a git worktree is refused the same way (otherwise edits land in a detached directory and are lost just the same).
		const fakeWt = join(dir, "wt-not-git");
		mkdirSync(fakeWt, { recursive: true });
		const fakeLock = makeLock("wt-not-git.lock");
		await pool.setMemberDir("w1", fakeWt, fakeLock);
		const notGit = await pool.ensureMember("w1").catch((error) => error);
		expect(notGit instanceof Error && notGit.message.includes("git worktree metadata is stale"), `a non-git directory must be refused: ${notGit}`).toBeTruthy();
		// 4. After rebuilding the worktree and registering it again, dispatch recovers, with traces only in the isolated directory.
		const wt = join(dir, "wt-rebuilt");
		expect(git("worktree", "add", "-q", "-b", "steward/stale-rebuilt", wt).status, "rebuilding the worktree must succeed").toBe(0);
		const rebuiltLock = makeLock("wt-rebuilt.lock");
		await pool.setMemberDir("w1", wt, rebuiltLock);
		const reply = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof reply, `dispatch must recover after the rebuild: ${reply instanceof Error ? reply.message : reply}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "this write must land in the newly built worktree").toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "no file written by a member may appear in the root main directory either").toBeTruthy();
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("rack-routing: a directory that still exists but whose git worktree metadata is stale must refuse the dispatch (never write a scene that cannot be merged)", async () => {
	// Defect site: after `git worktree prune` or deletion of the parent repo's `.git/worktrees/<name>`, the worktree directory and its `.git`
	// pointer file still exist and `existsSync(.git)` is true -> the pool lets it through, members write into a directory git no longer recognizes,
	// and only the merge reports "not a git repository". After the fix liveness is judged in three steps (pointer -> gitdir -> commondir), failing closed once broken.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-git-meta-"));
	trackTempDir(dir);
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "the temporary repo must init").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "the temporary repo needs one commit").toBe(0);
	const wt = join(dir, "wt-meta");
	expect(git("worktree", "add", "-q", "-b", "steward/meta", wt).status, "the worktree must build").toBe(0);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const content = messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n");
		const writing = text.includes("write into the directory");
		const delta = writing
			? { tool_calls: [{ index: 0, id: "meta-cwd", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf meta > who.txt" }) } }] }
			: { content: "write complete" };
		const frame = (data: Record<string, unknown>, finish: string | null): string => `data: ${JSON.stringify({ id: "meta-probe", object: "chat.completion.chunk", model: "meta-probe", choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, writing ? "tool_calls" : "stop") + "data: [DONE]\n\n");
	});
	const warnings: string[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const lockFile = join(dir, "wt-meta.lock");
	new DatabaseSync(lockFile).close();
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions"), onWarning: (message) => warnings.push(message) });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${portOf(server)}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "meta-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "meta-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/meta-probe", thinkingLevel: "low" });
		// 1. A healthy worktree must still be allowed (no false rejection).
		await pool.setMemberDir("w1", wt, lockFile);
		const ok = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof ok, `a healthy worktree must still accept dispatches: ${ok instanceof Error ? ok.message : ok}`).toBe("string");
		expect(existsSync(join(wt, "who.txt")), "the write must land in the worktree").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 2. Delete only `commondir` first: a linked worktree's gitdir depends on it by design, and git itself no longer recognizes the directory without it.
		const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: wt, encoding: "utf8" }).stdout.trim();
		expect(gitDir.includes(".git/worktrees/"), `the worktree gitdir must be locatable: ${gitDir}`).toBeTruthy();
		const commonFile = join(gitDir, "commondir");
		const commonText = readFileSync(commonFile, "utf8");
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "git must recognize this worktree before commondir is deleted").toBe(0);
		rmSync(commonFile, { force: true });
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "git itself must refuse this directory after commondir is deleted (evidence)").not.toBe(0);
		const noCommon = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(noCommon instanceof Error && noCommon.message.includes("git worktree metadata is stale"), `a stale commondir must be refused: ${noCommon}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "no write may happen while commondir is stale").toBeTruthy();
		// Once commondir is restored no re-registration is needed (every dispatch revalidates).
		writeFileSync(commonFile, commonText);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }).status, "git must recognize this worktree again once commondir is written back").toBe(0);
		const healed = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof healed, `it must be allowed again once commondir is written back: ${healed instanceof Error ? healed.message : healed}`).toBe("string");
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. A `.git` pointer occupied by a FIFO: it must be judged invalid at once, without blocking the front desk on a read (the old existsSync did not block; this is the regression guard).
		const pointerFile = join(wt, ".git");
		const pointerText = readFileSync(pointerFile, "utf8");
		rmSync(pointerFile, { force: true });
		const fifo = spawnSync("mkfifo", [pointerFile], { encoding: "utf8" });
		if (fifo.status === 0) {
			const started = Date.now();
			const fifoRefused = await pool.prompt("w1", "write into the directory").catch((error) => error);
			const elapsed = Date.now() - started;
			expect(fifoRefused instanceof Error && fifoRefused.message.includes("git worktree metadata is stale"), `a FIFO in place of the pointer must be refused: ${fifoRefused}`).toBeTruthy();
			expect(elapsed, `a FIFO pointer must not block the dispatch (took ${elapsed}ms)`).toBeLessThan(5_000);
			expect(!existsSync(join(wt, "who.txt")), "no write may happen while a FIFO occupies the pointer").toBeTruthy();
			rmSync(pointerFile, { force: true });
		}
		writeFileSync(pointerFile, pointerText);
		// 4. The whole gitdir is deleted (directory and `.git` pointer file both left behind) — the exact site of the previous regression.
		rmSync(gitDir, { recursive: true, force: true });
		expect(existsSync(join(wt, ".git")), "the `.git` pointer file must still exist (this is the real defect scene)").toBeTruthy();
		rmSync(join(wt, "who.txt"), { force: true });
		// 3. The dispatch must be refused, naming the invalid metadata.
		const refused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(refused instanceof Error, `stale metadata must fail the dispatch: ${refused}`).toBeTruthy();
		expect(refused.message.includes("refusing to fall back to the project root"), `the refusal reason must name the safety semantics: ${refused.message}`).toBeTruthy();
		expect(refused.message.includes("git worktree metadata is stale"), `the refusal reason must point at the stale metadata: ${refused.message}`).toBeTruthy();
		expect(warnings.some((message) => message.includes("git worktree metadata is stale")), `a warning must be emitted explicitly: ${warnings.join(" | ")}`).toBeTruthy();
		expect(!existsSync(join(wt, "who.txt")), "no member write may happen in a directory with stale metadata").toBeTruthy();
		// 4. The registration is kept: the same dispatch keeps being refused (not a one-off flake), and recovery comes from re-registering.
		const again = await pool.ensureMember("w1").catch((error) => error);
		expect(again instanceof Error && again.message.includes("git worktree metadata is stale"), `it must keep refusing until the registration is updated: ${again}`).toBeTruthy();
		// 5. Rebuilding and re-registering restores it.
		git("worktree", "prune");
		const wt2 = join(dir, "wt-meta-2");
		expect(git("worktree", "add", "-q", "-b", "steward/meta-2", wt2).status, "rebuilding the worktree must succeed").toBe(0);
		const lock2 = join(dir, "wt-meta-2.lock");
		new DatabaseSync(lock2).close();
		await pool.setMemberDir("w1", wt2, lock2);
		const recovered = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof recovered, `re-registering must recover it: ${recovered instanceof Error ? recovered.message : recovered}`).toBe("string");
		expect(existsSync(join(wt2, "who.txt")), "after recovery the write must land in the new worktree").toBeTruthy();
		// 6. A legitimate symlink: with `.git` symlinked to a gitfile or a repository directory git works as usual (rc=0), so the gate must follow and not falsely refuse.
		const soft = join(dir, "wt-soft");
		expect(git("worktree", "add", "-q", "-b", "steward/soft", soft).status, "the symlink case worktree must build").toBe(0);
		const softLock = join(dir, "wt-soft.lock");
		new DatabaseSync(softLock).close();
		const softPointer = readFileSync(join(soft, ".git"), "utf8");
		const softLink = join(dir, "wt-soft.gitfile");
		writeFileSync(softLink, softPointer);
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(softLink, join(soft, ".git"));
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: soft, encoding: "utf8" }).status, "git itself must accept a symlink to a gitfile (rc=0)").toBe(0);
		await pool.setMemberDir("w1", soft, softLock);
		const viaLink = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof viaLink, `a legitimate gitfile symlink must be allowed: ${viaLink instanceof Error ? viaLink.message : viaLink}`).toBe("string");
		expect(existsSync(join(soft, "who.txt")), "a symlinked worktree must accept writes").toBeTruthy();
		// A broken (dangling) link must be refused, citing git rc=128 as evidence.
		rmSync(join(soft, ".git"), { force: true });
		symlinkSync(join(dir, "does-not-exist"), join(soft, ".git"));
		// Git searches upward for a parent repository: the temp repo is itself a repository, so a ceiling is required to see "dangling link = unusable".
		const ceiling = { cwd: soft, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } };
		expect(spawnSync("git", ["status", "--porcelain"], ceiling).status, "git must refuse a dangling symlink (evidence)").not.toBe(0);
		const dangling = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(dangling instanceof Error && dangling.message.includes("git worktree metadata is stale"), `a dangling symlink must be refused: ${dangling}`).toBeTruthy();
		// 7. An unborn branch (HEAD pointing at a ref that does not exist yet) is a legitimate live repository: it must not be refused just because "the ref is missing".
		const unborn = join(dir, "wt-unborn");
		expect(git("worktree", "add", "-q", "-b", "steward/unborn-base", unborn).status, "the unborn-branch worktree must build").toBe(0);
		expect(spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/brand-new"], { cwd: unborn, encoding: "utf8" }).status, "HEAD must point at the unborn branch").toBe(0);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: unborn, encoding: "utf8" }).status, "git status must be rc=0 under an unborn branch (evidence)").toBe(0);
		const unbornLock = join(dir, "wt-unborn.lock");
		new DatabaseSync(unbornLock).close();
		await pool.setMemberDir("w1", unborn, unbornLock);
		const unbornOk = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof unbornOk, `an unborn branch must be allowed: ${unbornOk instanceof Error ? unbornOk.message : unbornOk}`).toBe("string");
		// 8. A "half gitdir" with HEAD+objects but no refs/: the structural criterion must refuse it consistently with git (evidence rc=128).
		const half = join(dir, "wt-half");
		mkdirSync(half, { recursive: true });
		const halfGitDir = join(dir, "half-gitdir");
		mkdirSync(halfGitDir, { recursive: true });
		writeFileSync(join(halfGitDir, "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(join(halfGitDir, "objects"), { recursive: true });
		writeFileSync(join(half, ".git"), `gitdir: ${halfGitDir}\n`);
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: half, encoding: "utf8" }).status, "git must report not a git repository under a half gitdir (evidence)").not.toBe(0);
		const halfLock = join(dir, "wt-half.lock");
		new DatabaseSync(halfLock).close();
		await pool.setMemberDir("w1", half, halfLock);
		const halfRefused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(halfRefused instanceof Error && halfRefused.message.includes("git worktree metadata is stale"), `a half gitdir must be refused: ${halfRefused}`).toBeTruthy();
		expect(!existsSync(join(half, "who.txt")), "no write may happen in a half gitdir").toBeTruthy();
		// 9. A file-clean `git init` (the pointer-directory entry): when `.git` is a directory its metadata directory is itself, and it must be allowed as usual.
		const fresh = join(dir, "wt-fresh");
		expect(git("init", "-q", "-b", "main", fresh).status === 0 && !existsSync(join(fresh, ".git", "refs", "heads", "main")), "the fresh repo must not have birthed any branch yet").toBeTruthy();
		expect(spawnSync("git", ["status", "--porcelain"], { cwd: fresh, encoding: "utf8" }).status, "git must accept an empty git init directory (evidence)").toBe(0);
		const freshLock = join(dir, "wt-fresh.lock");
		new DatabaseSync(freshLock).close();
		await pool.setMemberDir("w1", fresh, freshLock);
		const freshOk = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof freshOk, `an empty git init directory must be allowed: ${freshOk instanceof Error ? freshOk.message : freshOk}`).toBe("string");
		expect(existsSync(join(fresh, "who.txt")), "the write must land in that directory").toBeTruthy();
		// 10. `.git` symlinked to another repository's metadata directory: git rc=0, so the gate must follow and allow it.
		const metaRepo = join(dir, "meta-repo");
		expect(git("init", "-q", "-b", "main", metaRepo).status, "the target repo must init").toBe(0);
		const linkDir = join(dir, "wt-linkdir");
		mkdirSync(linkDir, { recursive: true });
		symlinkSync(join(metaRepo, ".git"), join(linkDir, ".git"));
		const ceilingOf = (target: string): SpawnSyncOptionsWithStringEncoding => ({ cwd: target, encoding: "utf8" as const, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } });
		expect(spawnSync("git", ["status", "--porcelain"], ceilingOf(linkDir)).status, "git must accept a symlink to a metadata directory (evidence)").toBe(0);
		const linkLock = join(dir, "wt-linkdir.lock");
		new DatabaseSync(linkLock).close();
		await pool.setMemberDir("w1", linkDir, linkLock);
		const linkOk = await pool.prompt("w1", "write into the directory").catch((error) => error);
		expect(typeof linkOk, `a symlinked directory must be allowed: ${linkOk instanceof Error ? linkOk.message : linkOk}`).toBe("string");
		// 11. A symlink cycle (ELOOP): refused without throwing an uncaught exception and without blocking.
		const loopDir = join(dir, "wt-loop");
		mkdirSync(loopDir, { recursive: true });
		symlinkSync(join(loopDir, ".git"), join(loopDir, ".git"));
		const loopLock = join(dir, "wt-loop.lock");
		new DatabaseSync(loopLock).close();
		// Switching directories may itself be blocked first by the rack's fail-closed check (`worktree is gone`), so the error must be visible rather than thrown through the host.
		const loopSet = await pool.setMemberDir("w1", loopDir, loopLock).then(() => undefined, (error) => error);
		const loopRefused = await pool.prompt("w1", "write into the directory").catch((error) => error);
		const loopMessage = `${loopSet instanceof Error ? loopSet.message : ""}${loopRefused instanceof Error ? loopRefused.message : ""}`;
		expect(loopMessage.includes("worktree missing") || loopMessage.includes("git worktree metadata is stale"), `a symlink cycle must be refused visibly: ${loopMessage || "no error at all"}`).toBeTruthy();
		expect(!existsSync(join(loopDir, "who.txt")), "no write may happen in a symlink-cycle directory").toBeTruthy();
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("member model-degradation warnings echo the on-disk config language: a zh team config replies in Chinese, en contains no CJK", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-lang-"));
	trackTempDir(dir);
	const stewardRoot = join(dir, ".pi", "steward", "teams", "default");
	mkdirSync(stewardRoot, { recursive: true });
	const cjk = /[\u4e00-\u9fff]/;
	// This hits the very wrapper the real call site in rack.ts uses: the language is read from the member's own steward root, defaulting to en when unreadable.
	const resolve = () =>
		resolveConfiguredModelForMember("nope/missing", undefined, [], () => false, stewardRoot);

	// 1) No config: English by default, and no Chinese may leak.
	expect(memberLanguageOf(stewardRoot), "with no config the language defaults to en").toBe("en");
	expect(cjk.test(resolve().warning ?? ""), `an en warning must not contain Chinese: ${resolve().warning}`).toBe(false);

	// 2) With zh in the team config: both the language and the warnings the real call site gets must be Chinese (the historical Chinese shape kept verbatim).
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "the team config language must be read first").toBe("zh");
	const zh = resolve().warning ?? "";
	expect(zh.includes("模型配置回退"), `a degradation warning under a zh config must reply in Chinese: ${zh}`).toBe(true);

	// 3) A project-level config (with no language under the team) works too; an explicit en on the team overrides the project's zh.
	rmSync(join(stewardRoot, "config.json"), { force: true });
	writeFileSync(join(dir, ".pi", "steward", "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	expect(memberLanguageOf(stewardRoot), "the project-level config language must be read too").toBe("zh");
	writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
	const en = resolve().warning ?? "";
	expect(memberLanguageOf(stewardRoot), "the team en must override the project zh").toBe("en");
	expect(cjk.test(en), `an en warning must not contain Chinese: ${en}`).toBe(false);
	expect(en).not.toBe(zh);

	// 4) Global fallback: when neither team nor project sets language, read the global config PI_STEWARD_GLOBAL_CONFIG points at; the team still wins.
	const savedGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	try {
		const globalConfig = join(dir, "global-config.json");
		for (const stale of [join(stewardRoot, "config.json"), join(dir, ".pi", "steward", "config.json")]) {
			rmSync(stale, { force: true });
		}
		writeFileSync(globalConfig, JSON.stringify({ language: "zh" }), "utf8");
		process.env.PI_STEWARD_GLOBAL_CONFIG = globalConfig;
		expect(memberLanguageOf(stewardRoot), "the global config language must be read too").toBe("zh");
		expect((resolve().warning ?? "").includes("模型配置回退"), "the degradation warning under a global zh config should reply in Chinese").toBe(true);
		writeFileSync(join(stewardRoot, "config.json"), JSON.stringify({ language: "en" }), "utf8");
		expect(memberLanguageOf(stewardRoot), "the team en must override the global zh").toBe("en");
	} finally {
		if (savedGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = savedGlobal;
	}
});

it("memberLanguageOf reads the project-level config only for a teams/<name> steward root", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-lang-root-layout-"));
	trackTempDir(dir);
	const projectRoot = join(dir, ".pi", "steward");
	const teamRoot = join(projectRoot, "teams", "default");
	mkdirSync(teamRoot, { recursive: true });
	// A stray <repo>/config.json (a plain repo config) must never be read as the project steward config.
	writeFileSync(join(dir, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
	const savedGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	try {
		process.env.PI_STEWARD_GLOBAL_CONFIG = "none";
		expect(memberLanguageOf(projectRoot), "a project-level steward root ignores <repo>/config.json").toBe("en");
		expect(memberLanguageOf(teamRoot), "a teams/<name> root ignores <repo>/config.json too").toBe("en");
		// The project's own .pi/steward/config.json still applies to both layouts.
		writeFileSync(join(projectRoot, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
		expect(memberLanguageOf(projectRoot), "the project steward config itself is read").toBe("zh");
		expect(memberLanguageOf(teamRoot), "a teams/<name> root reads the project-level config two levels up").toBe("zh");
	} finally {
		if (savedGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = savedGlobal;
	}
});

it("tool_update heartbeat: accepted by protocol, refreshes idle watchdog without tripping no-settle, and keeps StatusTracker fresh without bumping revision", async () => {
	// 1) Protocol IPC boundary accepts lightweight `tool_update`
	expect(isRackEvent({ kind: "tool_update", tool: "bash", generation: 1 })).toBe(true);

	// 2) StatusTracker updates lastEventAt without bumping revisionCount (zero prompt-cache churn)
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-tool-update-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.markAlive("w1");
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "pnpm check" } });
	const revBefore = tracker.revisionCount;
	const tsBefore = tracker.get("w1")?.lastEventAt ?? 0;
	await sleep(15);
	tracker.observe("w1", { kind: "tool_update", tool: "bash" });
	expect(tracker.revisionCount).toBe(revBefore);
	expect(tracker.get("w1")?.lastEventAt ?? 0).toBeGreaterThanOrEqual(tsBefore);

	// 3) RackPool idle watchdog renews on `tool_update`: heartbeats spaced 30 virtual ms apart across 180 virtual ms,
	//    with a 110ms idle timeout — the task must survive and settle cleanly instead of hitting `no settle (idle)`.
	const pool = new hostModule.RackPool({
		rackSize: 2,
		cwd: dir,
		sessionsDir: paths.members,
		stewardRoot: paths.root,
	});
	const allocated = (pool as unknown as { rackFor(member: string): InstanceType<typeof hostModule.RackProcess> }).rackFor("w1");
	let activePromptId = "";
	allocated.send = (async (cmd: Record<string, unknown>) => {
		if (cmd.type === "prompt") {
			activePromptId = String(cmd.promptId ?? "");
			return { queued: true };
		}
		return { ok: true };
	}) as unknown as typeof allocated.send;
	pool.ensureMember = (async () => allocated) as unknown as typeof pool.ensureMember;

	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const perfHost = performance as unknown as { now: () => number };
	const realPerfNow = performance.now.bind(performance);
	type ClockTimer = FakeTimer & { dueAt: number };
	let virtualNow = 0;
	const virtualTimers: ClockTimer[] = [];
	const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
	// Controllable clock: the idle watchdog arms setTimeout only; time is advanced explicitly, so the test never races a real 110ms wall-clock window.
	timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): ClockTimer => {
		const timer: ClockTimer = { fn, ms, args, cleared: false, dueAt: virtualNow + Number(ms ?? 0), unref: () => timer, hasRef: () => false, _idleTimeout: ms };
		virtualTimers.push(timer);
		return timer;
	}) as unknown;
	timerHost.clearTimeout = ((timer?: unknown): void => {
		if (timer && typeof timer === "object" && "dueAt" in timer) (timer as ClockTimer).cleared = true;
		else realClearTimeout(timer as NodeJS.Timeout);
	}) as unknown;
	perfHost.now = () => virtualNow;

	try {
		const runPromise = pool.runTask("w1", "run long check", 110, undefined, 0);
		for (let i = 0; i < 200 && activePromptId.length === 0; i += 1) await realSleep(5);
		expect(activePromptId.length, "the dispatch must be acknowledged before the clock is driven").toBeGreaterThan(0);
		const pushEvent = (event: Record<string, unknown>) => {
			rackState(allocated).handleLine(JSON.stringify({ type: "event", name: "w1", event }));
		};
		const idleTimers = () => virtualTimers.filter((timer) => timer.ms === 110);
		const liveIdleTimer = () => idleTimers().find((timer) => !timer.cleared);

		pushEvent({ kind: "tool_start", tool: "bash" });
		expect(liveIdleTimer(), "tool_start must arm the idle watchdog").toBeTruthy();
		for (let i = 0; i < 6; i += 1) {
			virtualNow += 30;
			pushEvent({ kind: "tool_update", tool: "bash" });
			const live = liveIdleTimer();
			expect(live, `heartbeat ${i + 1} must keep exactly one idle timer armed`).toBeTruthy();
			expect((live?.dueAt ?? 0) > virtualNow, `heartbeat ${i + 1} must rearm the watchdog: due ${live?.dueAt} vs now ${virtualNow} virtual ms`).toBe(true);
		}
		// Six heartbeats span 180 virtual ms > the 110ms cap, so surviving proves the timer was renewed; the initial timer must have been replaced, not fired.
		expect(virtualNow, "the heartbeats must span longer than the idle timeout").toBeGreaterThan(110);
		expect(idleTimers().length, "the initial arm plus one rearm per heartbeat").toBe(7);
		expect(idleTimers().filter((timer) => !timer.cleared).length, "stale idle timers must be cleared on rearm, only the newest stays live").toBe(1);
		pushEvent({ kind: "tool_end", tool: "bash", isError: false });
		pushEvent({ kind: "settled", id: activePromptId, text: "heartbeat-ok" });

		const outcome = await runPromise;
		expect(outcome.status, `tool_update heartbeats should prevent idle timeout: ${JSON.stringify(outcome)}`).toBe("done");
		expect(outcome.text).toBe("heartbeat-ok");
		expect(idleTimers().filter((timer) => !timer.cleared).length, "settling must clear the last idle timer").toBe(0);
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		perfHost.now = realPerfNow;
		await pool.shutdownAndWait().catch(() => undefined);
	}
});

it("resolveHostCodingAgentEntry forwards the host pi SDK entry via PI_STEWARD_HOST_SDK and model_info updates StatusTracker", () => {
	const { resolveHostCodingAgentEntry, rackSpawnEnv } = hostModule;
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-host-sdk-")));
	try {
		const pkgRoot = join(dir, "pi-host", "packages", "coding-agent");
		const cliPath = join(pkgRoot, "dist", "bundle", "cli.js");
		const indexPath = join(pkgRoot, "dist", "index.js");
		const binDir = join(dir, "bin");
		const symlinkBin = join(binDir, "pi");
		mkdirSync(join(pkgRoot, "dist", "bundle"), { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFileSync(
			join(pkgRoot, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				version: "1.9.0",
				exports: { ".": { import: "./dist/index.js" } },
			}),
			"utf8",
		);
		writeFileSync(cliPath, "// cli\n", "utf8");
		writeFileSync(indexPath, "export {};\n", "utf8");
		symlinkSync(cliPath, symlinkBin);

		const expectedHref = pathToFileURL(indexPath).href;
		expect(resolveHostCodingAgentEntry(symlinkBin, {})).toBe(expectedHref);
		expect(rackSpawnEnv(4, {}, symlinkBin).PI_STEWARD_HOST_SDK).toBe(expectedHref);
		expect(resolveHostCodingAgentEntry(symlinkBin, { PI_STEWARD_HOST_SDK: "file:///override/index.js" })).toBe(
			"file:///override/index.js",
		);
		expect(rackSpawnEnv(4, {}, symlinkBin).NODE_USE_ENV_PROXY).toBeUndefined();
		const proxiedEnv = rackSpawnEnv(4, { HTTPS_PROXY: "http://127.0.0.1:10810", NO_PROXY: "127.*,localhost" }, symlinkBin);
		expect(proxiedEnv.NODE_USE_ENV_PROXY).toBe("1");
		expect(proxiedEnv.NO_PROXY?.split(",")).toContain("127.0.0.1");
		expect(proxiedEnv.no_proxy?.split(",")).toContain("127.0.0.1");
		expect(rackSpawnEnv(4, { https_proxy: "http://127.0.0.1:10810", NODE_USE_ENV_PROXY: "0" }, symlinkBin).NODE_USE_ENV_PROXY).toBe("0");

		// Headless rack children always get non-interactive git defaults even when the host shell exported an interactive editor.
		const gitEnv = rackSpawnEnv(4, { GIT_EDITOR: "vim", GIT_SEQUENCE_EDITOR: "vim", GIT_TERMINAL_PROMPT: "1" }, symlinkBin);
		expect(gitEnv.GIT_EDITOR).toBe("true");
		expect(gitEnv.GIT_SEQUENCE_EDITOR).toBe("true");
		expect(gitEnv.GIT_TERMINAL_PROMPT).toBe("0");
		const rebaseRepo = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-git-editor-")));
		execFileSync("git", ["init", "-q"], { cwd: rebaseRepo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: rebaseRepo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: rebaseRepo });
		// Configure a deliberately blocking core.editor to prove rackSpawnEnv prevents git rebase --continue from invoking it.
		execFileSync("git", ["config", "core.editor", "exit 42"], { cwd: rebaseRepo });
		writeFileSync(join(rebaseRepo, "f.txt"), "base\n", "utf8");
		execFileSync("git", ["add", "f.txt"], { cwd: rebaseRepo });
		execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: rebaseRepo });
		const baseBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: rebaseRepo, encoding: "utf8" }).trim();
		execFileSync("git", ["checkout", "-q", "-b", "feat"], { cwd: rebaseRepo });
		writeFileSync(join(rebaseRepo, "f.txt"), "feat\n", "utf8");
		execFileSync("git", ["commit", "-q", "-am", "feat change"], { cwd: rebaseRepo });
		execFileSync("git", ["checkout", "-q", baseBranch], { cwd: rebaseRepo });
		writeFileSync(join(rebaseRepo, "f.txt"), "main\n", "utf8");
		execFileSync("git", ["commit", "-q", "-am", "main change"], { cwd: rebaseRepo });
		execFileSync("git", ["checkout", "-q", "feat"], { cwd: rebaseRepo });
		const conflict = spawnSync("git", ["rebase", baseBranch], { cwd: rebaseRepo, env: { ...process.env, ...gitEnv }, encoding: "utf8" });
		expect(conflict.status).not.toBe(0);
		writeFileSync(join(rebaseRepo, "f.txt"), "resolved\n", "utf8");
		execFileSync("git", ["add", "f.txt"], { cwd: rebaseRepo });
		const continued = spawnSync("git", ["rebase", "--continue"], { cwd: rebaseRepo, env: { ...process.env, ...gitEnv }, encoding: "utf8" });
		expect(continued.status, `git rebase --continue should succeed without invoking core.editor: ${continued.stderr}`).toBe(0);

		const unrelatedScript = join(dir, "other.js");
		writeFileSync(unrelatedScript, "// unrelated\n", "utf8");
		expect(resolveHostCodingAgentEntry(unrelatedScript, {})).toBeUndefined();

		// model_info is a valid RackEvent and updates StatusTracker without altering idle state or being wiped by begin().
		expect(isRackEvent({ kind: "model_info", model: "magpie/group/general", thinkingLevel: "high", fallback: true })).toBe(true);
		const projDir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-actual-model-")));
		const paths = stewardPaths(projDir);
		ensureDirs(paths);
		const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
		tracker.ensureIdle("ning");
		tracker.setActualModel("ning", { model: "magpie/group/general", thinkingLevel: "medium", fallback: true });
		expect(tracker.get("ning")?.state).toBe("idle");
		expect(tracker.get("ning")?.actualModel).toBe("magpie/group/general");
		expect(tracker.get("ning")?.actualThinkingLevel).toBe("medium");
		expect(tracker.get("ning")?.modelFallback).toBe(true);
		tracker.begin("ning", "t-1");
		expect(tracker.get("ning")?.actualModel).toBe("magpie/group/general");
		expect(tracker.get("ning")?.modelFallback).toBe(true);
		tracker.clearActualModel("ning");
		expect(tracker.get("ning")?.actualModel).toBeUndefined();
		expect(tracker.get("ning")?.modelFallback).toBeUndefined();
		rmSync(projDir, { recursive: true, force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol: a cancelled in-flight request is 'unknown' and a pre-send refusal is 'not-sent' — never a bare rejection that invites a blind retry", () => {
	// The mirror of the rack's three cancel sites: an entry only sits in `pendingHostRpcs` after `send()` accepted it, so a cancellation there
	// always means "already sent, outcome unknown"; the early return and the send failure never left this process and stay retryable.
	const cancelled = memberRpcCancelReply("The member session was aborted.", "mrpc-7");
	expect(cancelled.ok).toBe(false);
	expect(cancelled.details?.status, "a cancelled in-flight request must be flagged unknown").toBe("unknown");
	expect(cancelled.text).toContain("already been sent");
	expect(cancelled.text).toContain("outcome is unknown");
	expect(cancelled.text).toContain("Check the task state first instead of retrying directly");
	expect(cancelled.text).toContain("mrpc-7");

	const notSent = memberRpcNotSentReply("The foreground connection is closed or the rack is shutting down.", "mrpc-8");
	expect(notSent.ok).toBe(false);
	expect(notSent.details?.status, "a never-sent request stays retryable").toBe("not-sent");
	expect(notSent.text).toContain("never reached the foreground");
	expect(notSent.text, "a pre-send refusal must not claim an unknown outcome").not.toContain("outcome is unknown");

	const timedOut = memberRpcTimeoutReply(30_000, "mrpc-9");
	expect(timedOut.details?.status, "a wait timeout keeps the unknown semantics").toBe("unknown");
});

it("rack-routing: real RackProcess IPC forwards `deliver` frames end-to-end into `<taskId>.v1.md` without falling back to `## Result` `<taskId>.md`", async () => {
	// Every compile-time RackEvent kind (including `deliver`) must pass `isRackEvent` at the IPC boundary.
	expect(ALL_RACK_EVENT_KINDS).toContain("deliver");
	for (const kind of ALL_RACK_EVENT_KINDS) {
		expect(isRackEvent({ kind }), `RackEvent kind "${kind}" must be accepted by isRackEvent`).toBe(true);
	}

	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-deliver-ipc-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Aria", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossReceipts: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-deliver-ipc",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossReceipts.push(text);
			return true;
		},
	});
	await rt.start();

	const probeEntry = join(dir, "probe-deliver-rack.mjs");
	writeFileSync(
		probeEntry,
		[
			'import { createInterface } from "node:readline";',
			"const rl = createInterface({ input: process.stdin });",
			'const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
			'rl.on("line", (line) => {',
			"\tconst cmd = JSON.parse(line);",
			'\tif (cmd.type === "hello") { emit({ id: cmd.id, type: "reply", ok: true, data: {} }); return; }',
			'\tif (cmd.type === "deliver-probe") {',
			'\t\temit({ id: cmd.id, type: "reply", ok: true, data: {} });',
			"\t\temit({",
			'\t\t\ttype: "event",',
			'\t\t\tname: "w1",',
			"\t\t\tevent: {",
			'\t\t\t\tkind: "deliver",',
			"\t\t\t\tgeneration: 1,",
			"\t\t\t\ttaskId: cmd.taskId,",
			"\t\t\t\tfields: {",
			'\t\t\t\t\tsummary: "Path escape containment fixed and verified.",',
			'\t\t\t\t\tapproach: "Added realpath boundary check at memberDir exit.",',
			'\t\t\t\t\tchanges: "- src/project/paths.ts:593-604 realpath containment",',
			'\t\t\t\t\tverification: "- npx vitest run 4/4 green",',
			'\t\t\t\t\trisks: "- None in scope",',
			"\t\t\t\t},",
			'\t\t\t\tbody: "## Summary\\n\\nPath escape containment fixed and verified.\\n\\n## Approach\\n\\nAdded realpath boundary check at memberDir exit.\\n\\n## Changes\\n\\n- src/project/paths.ts:593-604 realpath containment\\n\\n## Verification\\n\\n- npx vitest run 4/4 green\\n\\n## Risks\\n\\n- None in scope",',
			"\t\t\t\texpectedVersion: 1,",
			"\t\t\t},",
			"\t\t});",
			"\t\treturn;",
			"\t}",
			'\temit({ id: cmd.id, type: "reply", ok: true, data: {} });',
			"});",
		].join("\n"),
		"utf8",
	);

	const rack = new RackProcess("rack-deliver-probe", dir, true, undefined, false, { entry: probeEntry });
	try {
		// Wire real RackProcess stdout events straight into StewardRuntime's pool event listeners (exercising `RackProcess.handleLine` -> `isRackEvent` -> `StewardRuntime`).
		const listeners = poolState(rt.pool).eventHandlers;
		rack.onEvent((member, event) => {
			for (const fn of listeners) fn(member, event);
		});

		let finishRunTask!: (res: { status: "done"; text: string }) => void;
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.runTask = () =>
			new Promise((resolve) => {
				finishRunTask = resolve;
			});

		const created = await rt.createTask("w1", "Fix path containment");
		expect(created.taskId).toBeTruthy();
		const taskId = created.taskId;

		await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		await rack.send({ type: "deliver-probe", taskId }, RACK_HANDSHAKE_MS);

		const delivDir = join(paths.members, "worker-Aria-w1", "deliverables");
		const v1Path = join(delivDir, `${taskId}.v1.md`);
		const fallbackPath = join(delivDir, `${taskId}.md`);
		expect(await until(() => existsSync(v1Path), 5_000), "real IPC deliver frame must write <taskId>.v1.md").toBe(true);

		// Settle the member's closing turn text ("Closing line after deliver.") and verify `settleTaskOutcome` does NOT overwrite or write fallback `<taskId>.md` (`## Result`).
		finishRunTask({ status: "done", text: "Closing line after deliver." });
		await rt.settlePending(3000);
		const v1Doc = readFileSync(v1Path, "utf8");
		expect(v1Doc).toContain(`# Deliverable: ${taskId} (v1)`);
		expect(v1Doc).toContain("## Summary\n\nPath escape containment fixed and verified.");
		expect(v1Doc).toContain("## Approach\n\nAdded realpath boundary check at memberDir exit.");
		expect(v1Doc).toContain("## Changes\n\n- src/project/paths.ts:593-604 realpath containment");
		expect(v1Doc).toContain("## Verification\n\n- npx vitest run 4/4 green");
		expect(v1Doc).toContain("## Risks\n\n- None in scope");
		expect(v1Doc).not.toContain("## Result");
		expect(existsSync(fallbackPath)).toBe(false);
		expect(bossReceipts.some((r) => r.includes("[deliver v1 from Aria]"))).toBe(true);

		const closed = await rt.finishTask("boss", taskId, { outcome: "done" });
		expect(closed.ok).toBe(true);
		expect(existsSync(v1Path)).toBe(true);
		expect(existsSync(fallbackPath)).toBe(false);
	} finally {
		await rack.shutdown().catch(() => undefined);
		await rt.stopAndWait().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

