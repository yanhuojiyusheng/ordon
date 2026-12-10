import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import {
	ackSeize,
	claimPath,
	freshRepo,
	SEIZE_GATE_BUDGET_MS,
	spawnGatedCreateWorktreeProbe,
	spawnSeizeChild,
	staleClaimTime,
	waitForChildFile,
} from "./_worktree-fixture.ts";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface SeizeResult {
	ok: boolean;
	message?: string;
	path?: string;
}

/** The result file the child process writes (JSON): the parent asserts on the payload instead of guessing from the exit code. */
const readJSON = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

/** A genuinely dead pid: spawn an empty node and wait for it to exit, leaving a real leftover pid in the placeholder. */
const deadPid = async (): Promise<number> => {
	const dying = spawn(process.execPath, ["-e", ""]);
	const pid = dying.pid;
	if (pid === undefined) throw new Error("cannot construct a dead-pid scene");
	await new Promise<void>((resolve) => dying.on("close", () => resolve()));
	return pid;
};

it("worktree: stale claim reclamation goes through atomic seize, and a loser must not roll back the winner's checkout (R-24)", async () => {
	// Two processes hit the same dead-pid debris at the same instant: if reclamation did rmSync then wx, both would delete each other's new placeholder and both would enter add,
	// and the loser, after hitting the ref lock and finding no path in stderr, would roll back the checkout the winner had just built.
	for (let round = 0; round < 6; round += 1) {
		const raceDir = freshRepo(`wt-seize-${round}`);
		try {
			const taskPath = wt.worktreePath(raceDir, "t-seize");
			mkdirSync(dirname(taskPath), { recursive: true });
			writeFileSync(claimPath(raceDir, "t-seize"), String(await deadPid()));
			const gated = (["a", "b"] as const).map((tag) => ({ tag, probe: spawnGatedCreateWorktreeProbe(raceDir, tag) }));
			await Promise.all(gated.map(({ tag, probe }) => waitForChildFile(join(raceDir, `ready-${tag}`), probe.child, { label: "starting-line signal" })));
			// Wait until both are on the starting line, then open the gate so the takeover windows really overlap.
			writeFileSync(join(raceDir, "go"), "");
			await Promise.all(gated.map(({ probe }) => probe.done));
			const results = ["a", "b"].map((tag) => readJSON<SeizeResult>(join(raceDir, `out-${tag}`)));
			const winners = results.filter((result) => result.ok);
			expect(winners.length, `two processes racing for the same wreck can only have one successful tree creation: ${JSON.stringify(results)}`).toBe(1);
			const winnerPath = winners[0]?.path;
				if (winnerPath === undefined) throw new Error(`the winner must provide a checkout path: ${JSON.stringify(results)}`);
			expect(existsSync(winnerPath), "a loser must not roll back the checkout the winner just created").toBeTruthy();
			expect(wt.loadWorktrees(raceDir).length, "the winner's registration should be exactly one record").toBe(1);
			const only = wt.loadWorktrees(raceDir)[0];
				if (only === undefined) throw new Error("the winner's registration is missing");
			wt.removeWorktree(only, { force: true });
		} finally {
			rmSync(raceDir, { recursive: true, force: true });
		}
	}
});

it("worktree: a crash wreck hitting PID reuse does not hold the taskId forever, and prune reclaims only stale claims (R-25)", () => {
	const dir = freshRepo("wt-pid-reuse");
	try {
		const old = staleClaimTime();
		const taskPath = wt.worktreePath(dir, "t-pid");
		mkdirSync(dirname(taskPath), { recursive: true });
		// The placeholder holds my own live pid, but really the debris of a crash whose PID was reused by another process: kill(pid,0) alone would call it live forever.
		writeFileSync(claimPath(dir, "t-pid"), String(process.pid));
		utimesSync(claimPath(dir, "t-pid"), old, old);
		const rebuilt = wt.createWorktree({ root: dir, taskId: "t-pid" });
			expect(existsSync(rebuilt.path), "an over-age claim (PID reuse) should be judged stale and must not hold the taskId forever").toBeTruthy();
		wt.removeWorktree(rebuilt, { force: true });

		const stale = claimPath(dir, "t-prune");
		const live = claimPath(dir, "t-live");
		writeFileSync(stale, String(process.pid));
		utimesSync(stale, old, old);
		writeFileSync(live, String(process.pid));
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
			expect(pruned >= 1 && !existsSync(stale), "prune must also reclaim stale claim wrecks inside a git repo").toBeTruthy();
			expect(existsSync(live), "a live holder's claim must never be touched").toBeTruthy();
		rmSync(live, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: when a claim is swapped after being judged stale, the seizer must hand it back unchanged and concede (R-24)", async () => {
	const dir = freshRepo("wt-seize-handover");
	const claim = claimPath(dir, "t-handover");
	try {
		mkdirSync(dirname(claim), { recursive: true });
		writeFileSync(claim, String(await deadPid()));
		const outFile = join(dir, "out.json");
		const spawned = spawnSeizeChild(dir, { taskId: "t-handover", outFile });
		const done = new Promise<void>((resolve) => spawned.child.on("close", () => resolve()));
		// Wait for the child to report "judged stale, stopped inside the takeover window", then swap in a live pid:
		// the debris was just reclaimed and someone grabbed it at once -- the taker must not carry that new placeholder away with it.
		// Ack only after the hand-off is written, so the child never acts before the swap lands (a fixed sleep would miss the window when the parent is blocked).
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "seize window signal" });
		writeFileSync(claim, String(process.pid));
		ackSeize(spawned.ackFile);
		// Second window: the child has renamed away "the debris it judged" and stopped for confirmation. Nothing changes here
		// (the placeholder is already our live pid), so ack at once and let it hand it back -- handing back can only use linkSync, and it concedes on EEXIST.
			await waitForChildFile(spawned.restoreSignalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "seize hand-back window signal" });
		ackSeize(spawned.restoreAckFile);
		await done;
		const result = readJSON<SeizeResult>(outFile);
			expect(!result.ok, `the claim was swapped by someone else, so the seizer must concede: ${JSON.stringify(result)}`).toBeTruthy();
			expect(/already awaiting review/.test(result.message ?? ""), `conceding must give the scene path: ${result.message}`).toBeTruthy();
			expect(existsSync(claim) && readFileSync(claim, "utf8").trim() === String(process.pid), "a swapped live claim must be handed back unchanged, never moved or deleted by the seizer").toBeTruthy();
			expect(!existsSync(wt.worktreePath(dir, "t-handover")), "a conceding claimant should not create a checkout for itself").toBeTruthy();
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: an over-age claim is re-checked against /proc for PID reuse, and a genuinely long-lived holder must never be seized (R-24/R-25)", (ctx) => {
		if (!existsSync("/proc/self/stat")) ctx.skip("no /proc, so it is impossible to re-check whether the pid started after the claim was written");
	const dir = freshRepo("wt-pid-watchdog");
	try {
		const old = staleClaimTime();
		const oldMs = old * 1000;
		// Reuse scene: the live pid in the placeholder is the test process itself, but it was born after the placeholder -> it must not count as a live holder.
		const reuse = claimPath(dir, "t-reuse");
		mkdirSync(dirname(reuse), { recursive: true });
		writeFileSync(reuse, String(process.pid));
		utimesSync(reuse, old, old);
		// On containers / isolated PID namespaces or a freshly booted machine pid 1 may be younger than the age threshold (10 minutes),
		// so first check whether pid 1 started before the placeholder; when it did, test a real long-lived holder too, otherwise assert reuse reclamation first and then skip explicitly.
		let pid1OlderThanClaim = false;
		try {
			const stat = readFileSync("/proc/1/stat", "utf8");
			const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
			const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
			if (Number.isFinite(ticks) && Number.isFinite(uptimeSec)) {
				const pid1StartMs = Date.now() - (uptimeSec - ticks / 100) * 1000;
				pid1OlderThanClaim = pid1StartMs < oldMs - 2_000;
			}
		} catch {
			pid1OlderThanClaim = false;
		}
		const keeper = claimPath(dir, "t-init");
		if (pid1OlderThanClaim) {
			writeFileSync(keeper, "1");
			utimesSync(keeper, old, old);
		}
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
			expect(!existsSync(reuse), "the pid in the claim is newer than the claim file, hence PID reuse, so it should be judged stale and reclaimed").toBeTruthy();
			expect(pruned, `the reused wreck should be reclaimed: pruned=${pruned}`).toBeGreaterThanOrEqual(1);
			if (!pid1OlderThanClaim) ctx.skip("pid 1 in the current PID namespace has not been alive for 10 minutes, so no long-lived holder older than the over-age claim can be constructed");
			expect(existsSync(keeper), "a real holder (started before the claim) is alive even when over-age, so it must never be seized").toBeTruthy();
		rmSync(keeper, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: prune skips EACCES claims while still reclaiming directory wrecks, without aborting the whole round (R-24)", async () => {
	const dir = freshRepo("wt-prune-unreadable");
	const worktrees = join(dir, ".pi/steward/teams/default/worktrees");
	const denied = join(worktrees, "t-denied.claim");
	try {
		mkdirSync(worktrees, { recursive: true });
		// EACCES: a 000 mode is unreadable for a non-root user.
		writeFileSync(denied, "999999");
		chmodSync(denied, 0o000);
		// EISDIR: the placeholder name is occupied by a directory, so reading it fails with a directory error.
		const isDir = join(worktrees, "t-isdir.claim");
		mkdirSync(isDir, { recursive: true });
		const dead = join(worktrees, "t-dead.claim");
		writeFileSync(dead, String(await deadPid()));
		const old = Date.now() / 1000 - 11 * 60;
		utimesSync(dead, old, old);
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
			expect(!existsSync(dead), "an unreadable claim should not hold up reclaiming other wrecks").toBeTruthy();
			expect(existsSync(denied), "an unreadable claim only needs to be skipped, not deleted").toBeTruthy();
			expect(!existsSync(isDir), "a claim name occupied by a directory is reclaimed as a wreck, so the taskId is not blocked forever").toBeTruthy();
			expect(pruned, `the remaining wrecks should be reclaimed: pruned=${pruned}`).toBeGreaterThanOrEqual(1);
	} finally {
		chmodSync(denied, 0o600);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: the claim stores a pid:starttimeTicks fingerprint, the reader compares ticks directly to detect PID reuse, and the old plain-pid format is still readable (R-24/25 closure)", (ctx) => {
		if (!existsSync("/proc/self/stat")) ctx.skip("no /proc, so no starttimeTicks fingerprint can be constructed");
	const ticksOf = (pid: number): number => {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const parts = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(parts[19]);
	};
	const dir = freshRepo("wt-fingerprint");
	const claim = claimPath(dir, "t-fp");
	try {
		const mine = ticksOf(process.pid);
			expect(Number.isFinite(mine), "one should be able to read one's own starttimeTicks").toBeTruthy();
		mkdirSync(dirname(claim), { recursive: true });
		// 1) Fingerprint matches: a live placeholder, no matter how fresh, must not be touched.
		writeFileSync(claim, `${process.pid}:${mine}`);
		let refused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-fp" });
		} catch (error) {
			refused = (error as Error).message;
		}
			expect(/already awaiting review/.test(refused), `a live claim with a matching fingerprint must not be seized: ${refused}`).toBeTruthy();
		// 2) Fingerprint does not match: the pid was reused by the system for another process, so it is stale even under the age threshold.
		writeFileSync(claim, `${process.pid}:${mine + 999}`);
		const rec = wt.createWorktree({ root: dir, taskId: "t-fp" });
			expect(existsSync(rec.path), "a fingerprint mismatch means PID reuse, so it should be judged stale and re-seized successfully").toBeTruthy();
			expect(!existsSync(claim), "after a successful tree creation the fingerprint claim written by the claimant itself should be reclaimed").toBeTruthy();
		wt.removeWorktree(rec, { force: true });
		// 3) Old-format plain pid: nothing to compare fingerprints with, so a fresh and live pid must still read as a live placeholder.
		const legacy = claimPath(dir, "t-legacy");
		mkdirSync(dirname(legacy), { recursive: true });
		writeFileSync(legacy, String(process.pid));
		let legacyRefused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-legacy" });
		} catch (error) {
			legacyRefused = (error as Error).message;
		}
			expect(/already awaiting review/.test(legacyRefused), `a live legacy plain-pid claim must not be seized: ${legacyRefused}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a claim turned into a directory (EISDIR) is reclaimed as a wreck, and the next tree creation still works (R-24/25 closure)", () => {
	const dir = freshRepo("wt-claim-dir");
	try {
		const claim = claimPath(dir, "t-dir");
		mkdirSync(claim, { recursive: true });
		const rec = wt.createWorktree({ root: dir, taskId: "t-dir" });
			expect(existsSync(rec.path), "even when the claim is a directory it must be judged stale, cleared, and the tree created").toBeTruthy();
		wt.removeWorktree(rec, { force: true });
		// prune side: directory-shaped debris must be reclaimed too, so a taskId is never blocked forever.
		const stray = claimPath(dir, "t-dir2");
		mkdirSync(stray, { recursive: true });
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
			expect(!existsSync(stray), `the directory wreck should be reclaimed by prune: pruned=${pruned}`).toBeTruthy();
			expect(pruned, `one reclamation should be recorded: pruned=${pruned}`).toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: seize hand-back uses linkSync, and when a third party has re-claimed it gives up instead of overwriting (R-24/25 closure)", async () => {
	// Run both the normal start and the slow start: the wait must be driven by the child's signals, not by the luck of a fixed sleep.
	for (const [label, bootDelayMs] of [
			["normal startup", 0],
			["slow startup", 1800],
	] as const) {
		const dir = freshRepo(`wt-restore-eexist-${bootDelayMs}`);
		const claim = claimPath(dir, "t-restore");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
		let child: ReturnType<typeof spawnSeizeChild>["child"] | undefined;
		try {
			mkdirSync(dirname(claim), { recursive: true });
			writeFileSync(claim, String(await deadPid()));
			const outFile = join(dir, "out.json");
			const spawned = spawnSeizeChild(dir, { bootDelayMs, taskId: "t-restore", outFile });
			child = spawned.child;
			const done = new Promise<void>((resolve) => child?.on("close", () => resolve()));
			// First window (handshake): the child has judged the placeholder stale and stopped, and here we ack only after a live pid has seized the placeholder.
			// With a bare signal plus a fixed sleep, a paused or loaded process would miss the window and the case would misread it as some other failure.
				await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `seize window signal at ${label}` });
			rmSync(claim, { force: true });
			writeFileSync(claim, String(process.pid));
			ackSeize(spawned.ackFile);
			// Second window (handshake): the child has renamed the placeholder away and stopped, and here we ack only after another live pid has taken it back.
				await waitForChildFile(spawned.restoreSignalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `seize hand-back window signal at ${label}` });
			writeFileSync(claim, String(sleeper.pid));
			ackSeize(spawned.restoreAckFile);
			await done;
			const result = readJSON<SeizeResult>(outFile);
				expect(!result.ok, `${label}: when the hand-back fails it must concede: ${JSON.stringify(result)}`).toBeTruthy();
				expect(/already awaiting review/.test(result.message ?? ""), `${label}: conceding must give the scene path: ${result.message}`).toBeTruthy();
				expect(readFileSync(claim, "utf8").trim(), `${label}: the hand-back may only use linkSync, and a claim just created by a third party must never be overwritten by rename`).toBe(String(sleeper.pid));
				expect(!existsSync(wt.worktreePath(dir, "t-restore")), `${label}: a conceding claimant should not create a checkout for itself`).toBeTruthy();
		} finally {
			if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			sleeper.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("worktree: when the seize child exits early, report the failure quickly with stderr instead of waiting forever on the signal file", async () => {
	const dir = freshRepo("wt-seize-early-exit");
	try {
		const outFile = join(dir, "out.json");
		// The child blows up before reading the module (simulating a typo/import failure): the parent must get the diagnostic within a few hundred milliseconds,
		// not hang inside `while (!existsSync(...))` until the whole case times out.
		const spawned = spawnSeizeChild(dir, { bootDelayMs: 0, mode: "crash", outFile });
		const started = Date.now();
		let message = "";
		try {
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: 20_000, label: "seize window signal" });
		} catch (error) {
			message = (error as Error).message;
		}
		const elapsed = Date.now() - started;
		// The child may already have closed before waitForChildFile throws: check the exit scene first instead of blindly waiting for an exit event that already passed (which never comes).
		if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
			await new Promise<void>((resolve) => spawned.child.once("close", () => resolve()));
		}
			expect(/the child exited first/.test(message), `should report "the child exited first" directly: ${message}`).toBeTruthy();
			expect(/boom from seize child/.test(message), `the diagnosis should include the child stderr: ${message}`).toBeTruthy();
			expect(elapsed, `an early exit must be reported within seconds, but it actually waited ${elapsed}ms: ${message}`).toBeLessThan(5_000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
