import { describe, expect, it } from "vitest";
import { RackProcess } from "../../src/rack/host.js";
import type { MemberRpcReply } from "../../src/rack/rack-protocol.js";
import { renderBgOverlayLines } from "../../src/tui/bg-overlay.js";
import { createPalette } from "../../src/tui/view/palette.js";
import { isLightweightBashCommand, wrapLowPriorityBashCommand } from "../../src/workflow/bash-admission.ts";
import { GateQueue, type SystemLoadSnapshot } from "../../src/workflow/gate-queue.js";

function makeLoad(overrides: Partial<SystemLoadSnapshot> = {}): SystemLoadSnapshot {
	return {
		cpuRatio: 0.2,
		availableMemRatio: 0.6,
		availableMemBytes: 8 * 1024 * 1024 * 1024,
		totalMemBytes: 16 * 1024 * 1024 * 1024,
		cpuCount: 8,
		...overrides,
	};
}

describe("isLightweightBashCommand", () => {
	it("fast-paths narrow deterministic POSIX file/text/metadata primitives and sleep", () => {
		expect(isLightweightBashCommand("")).toBe(true);
		expect(isLightweightBashCommand("   ")).toBe(true);
		expect(isLightweightBashCommand("pwd")).toBe(true);
		expect(isLightweightBashCommand("ls -la src/")).toBe(true);
		expect(isLightweightBashCommand("/bin/ls -la src/")).toBe(true);
		expect(isLightweightBashCommand("/usr/bin/cat package.json | head -n 20")).toBe(true);
		expect(isLightweightBashCommand("mkdir -p tmp/a && cp a.txt tmp/a/ && mv tmp/a/a.txt tmp/a/b.txt")).toBe(true);
		expect(isLightweightBashCommand("wc -l src/index.ts | cut -d' ' -f1")).toBe(true);
		expect(isLightweightBashCommand("sleep 10")).toBe(true);
		expect(isLightweightBashCommand("FOO=1 BAR=2")).toBe(true);
		expect(isLightweightBashCommand("FOO=1 echo hello")).toBe(true);
		expect(isLightweightBashCommand("command -v node")).toBe(true);
		expect(isLightweightBashCommand("command -p ls -la")).toBe(true);
		expect(isLightweightBashCommand("env")).toBe(true);
		expect(isLightweightBashCommand("env LANG=C ls -1")).toBe(true);
		expect(isLightweightBashCommand("grep -n 'foo|bar' src/index.ts")).toBe(true);
		expect(isLightweightBashCommand("rg pattern src/")).toBe(true);
		expect(isLightweightBashCommand("sed -n 25,75p tests/a.test.ts")).toBe(true);
		expect(isLightweightBashCommand("diff -u a.ts b.ts")).toBe(true);
		expect(isLightweightBashCommand("timeout 60 git status --short")).toBe(true);
	});

	it("fast-paths lightweight git metadata/index subcommands, redirects, and loop words inside arguments", () => {
		expect(isLightweightBashCommand("git status --short")).toBe(true);
		expect(isLightweightBashCommand("/usr/bin/git status --short")).toBe(true);
		expect(isLightweightBashCommand("git -C /repo diff --stat")).toBe(true);
		expect(isLightweightBashCommand("git -c core.quotepath=false log -n 5 --oneline")).toBe(true);
		expect(isLightweightBashCommand("git rev-parse HEAD")).toBe(true);
		expect(isLightweightBashCommand("git add -A && git commit -m 'fix while loop'")).toBe(true);
		expect(isLightweightBashCommand("env GIT_PAGER=cat git show HEAD --stat")).toBe(true);
		expect(isLightweightBashCommand("git > /tmp/out status")).toBe(true);
		expect(isLightweightBashCommand("ls > /tmp/out")).toBe(true);
		expect(isLightweightBashCommand('echo "for"')).toBe(true);
		expect(isLightweightBashCommand('echo "while until for"')).toBe(true);
	});

	it("routes builds, test runners, interpreters, unknown binaries, and heavy git commands to the pressure gate", () => {
		expect(isLightweightBashCommand("pnpm test")).toBe(false);
		expect(isLightweightBashCommand("vitest run test/workflow/")).toBe(false);
		expect(isLightweightBashCommand("tsc --noEmit")).toBe(false);
		expect(isLightweightBashCommand("node script.mjs")).toBe(false);
		expect(isLightweightBashCommand("python3 -m pytest")).toBe(false);
		expect(isLightweightBashCommand("cargo test")).toBe(false);
		expect(isLightweightBashCommand("make -j8")).toBe(false);
		expect(isLightweightBashCommand("rg --pre ./evil pattern src/")).toBe(false);
		expect(isLightweightBashCommand("sed -i 's/a/b/' file.ts")).toBe(false);
		expect(isLightweightBashCommand("sed -e '1e pnpm test' file.ts")).toBe(false);
		expect(isLightweightBashCommand("timeout 60 pnpm test")).toBe(false);
		expect(isLightweightBashCommand("find . -name '*.ts'")).toBe(false);
		expect(isLightweightBashCommand("ls && pnpm typecheck")).toBe(false);
		expect(isLightweightBashCommand("env NODE_ENV=test pnpm test")).toBe(false);
		expect(isLightweightBashCommand("command pnpm test")).toBe(false);
		expect(isLightweightBashCommand("git clone https://example.com/repo.git")).toBe(false);
		expect(isLightweightBashCommand("git gc --aggressive")).toBe(false);
		expect(isLightweightBashCommand("git fsck")).toBe(false);
	});

	it("rejects arbitrary binary paths, executable git config/env overrides, and command -- flag bypasses", () => {
		expect(isLightweightBashCommand("./ls -la")).toBe(false);
		expect(isLightweightBashCommand("/tmp/ls")).toBe(false);
		expect(isLightweightBashCommand("../bin/cat README.md")).toBe(false);
		expect(isLightweightBashCommand("command ./ls")).toBe(false);
		expect(isLightweightBashCommand("env /tmp/ls")).toBe(false);
		expect(isLightweightBashCommand("command -- -v")).toBe(false);
		expect(isLightweightBashCommand("command -- -V")).toBe(false);
		expect(isLightweightBashCommand('git -c core.pager="pnpm test" log')).toBe(false);
		expect(isLightweightBashCommand('git -c alias.status="!pnpm test" status')).toBe(false);
		expect(isLightweightBashCommand("git -c include.path=/tmp/x status")).toBe(false);
		expect(isLightweightBashCommand("git --exec-path=/tmp status")).toBe(false);
		expect(isLightweightBashCommand("git --exec-path /tmp status")).toBe(false);
		expect(isLightweightBashCommand("git --config-env=core.pager=MY_PAGER log")).toBe(false);
		expect(isLightweightBashCommand("git --paginate status")).toBe(false);
		expect(isLightweightBashCommand('GIT_PAGER="pnpm test" git log')).toBe(false);
		expect(isLightweightBashCommand('PAGER="pnpm test" git log')).toBe(false);
		expect(isLightweightBashCommand('env PAGER="pnpm test" git log')).toBe(false);
		expect(isLightweightBashCommand('EDITOR="pnpm test" git commit -m "x"')).toBe(false);
		expect(isLightweightBashCommand("git diff --ext-diff")).toBe(false);
		expect(isLightweightBashCommand("git show --textconv HEAD")).toBe(false);
		expect(isLightweightBashCommand('git commit -m "--ext-diff"')).toBe(true);
		expect(isLightweightBashCommand("PAGER=cat git log -n 3")).toBe(true);
		expect(isLightweightBashCommand('env GIT_SSH_COMMAND="pnpm test" git status')).toBe(false);
	});

	it("fails closed on loops, command/process substitutions, dynamic command basenames, and unbalanced quotes", () => {
		expect(isLightweightBashCommand('for f in *.ts; do cat "$f"; done')).toBe(false);
		expect(isLightweightBashCommand("while true; do sleep 1; done")).toBe(false);
		expect(isLightweightBashCommand("until false; do ls; done")).toBe(false);
		expect(isLightweightBashCommand("echo $(pnpm test)")).toBe(false);
		expect(isLightweightBashCommand("echo `node -v`")).toBe(false);
		expect(isLightweightBashCommand("cat <(node -v)")).toBe(false);
		expect(isLightweightBashCommand("$CMD --version")).toBe(false);
		expect(isLightweightBashCommand("env $CMD --version")).toBe(false);
		expect(isLightweightBashCommand("echo 'unterminated")).toBe(false);
	});
});

describe("wrapLowPriorityBashCommand", () => {
	it("wraps POSIX commands in nice -n 10 bash -c with safe single-quote escaping", () => {
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'pnpm test'",
		);
		expect(wrapLowPriorityBashCommand("node -e 'console.log(1)'", { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'node -e '\\''console.log(1)'\\'''",
		);
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "darwin", hasNice: true, niceness: 15 })).toBe(
			"nice -n 15 bash -c 'pnpm test'",
		);
	});

	it("prefixes bare and guard-preamble bwrap commands directly without introducing an extra subshell", () => {
		const bare = "bwrap --ro-bind / / -- sh -c 'pnpm test'";
		expect(wrapLowPriorityBashCommand(bare, { platform: "linux", hasNice: true })).toBe(`nice -n 10 ${bare}`);

		const withGuardPreamble = [
			"export PAGER=cat GIT_PAGER=cat MANPAGER=cat GIT_TERMINAL_PROMPT=0 CI=1 DEBIAN_FRONTEND=noninteractive",
			"exec </dev/null",
			"export pnpm_config_verify_deps_before_run=false",
			`export PATH='/repo/node_modules/.bin':"$PATH"`,
			"bwrap --ro-bind / / -- sh -c 'pnpm test && echo $(node -v)'",
		].join("\n");
		const wrapped = wrapLowPriorityBashCommand(withGuardPreamble, { platform: "linux", hasNice: true });
		expect(wrapped).toBe(
			[
				"export PAGER=cat GIT_PAGER=cat MANPAGER=cat GIT_TERMINAL_PROMPT=0 CI=1 DEBIAN_FRONTEND=noninteractive",
				"exec </dev/null",
				"export pnpm_config_verify_deps_before_run=false",
				`export PATH='/repo/node_modules/.bin':"$PATH"`,
				"nice -n 10 bwrap --ro-bind / / -- sh -c 'pnpm test && echo $(node -v)'",
			].join("\n"),
		);
		const withMultilineBwrap = [
			"export PAGER=cat GIT_PAGER=cat",
			"exec </dev/null",
			"bwrap --ro-bind / / -- sh -c 'echo a\npnpm test'",
		].join("\n");
		expect(wrapLowPriorityBashCommand(withMultilineBwrap, { platform: "linux", hasNice: true })).toBe(
			[
				"export PAGER=cat GIT_PAGER=cat",
				"exec </dev/null",
				"nice -n 10 bwrap --ro-bind / / -- sh -c 'echo a\npnpm test'",
			].join("\n"),
		);
	});

	it("does not allow compound bwrap/nice chains or zero-niceness prefixes to bypass priority lowering", () => {
		const compoundBwrap = "bwrap --ro-bind / / -- sh -c 'ls' && pnpm test";
		expect(wrapLowPriorityBashCommand(compoundBwrap, { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'bwrap --ro-bind / / -- sh -c '\\''ls'\\'' && pnpm test'",
		);

		const compoundNice = "nice -n 10 ls && pnpm test";
		expect(wrapLowPriorityBashCommand(compoundNice, { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'nice -n 10 ls && pnpm test'",
		);

		const zeroNice = "nice -n 0 pnpm test";
		expect(wrapLowPriorityBashCommand(zeroNice, { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'nice -n 0 pnpm test'",
		);

		const repeatedZeroNice = "nice -n 10 -n 0 pnpm test";
		expect(wrapLowPriorityBashCommand(repeatedZeroNice, { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'nice -n 10 -n 0 pnpm test'",
		);

		const repeatedAdjZeroNice = "nice -n 10 --adjustment=0 pnpm test";
		expect(wrapLowPriorityBashCommand(repeatedAdjZeroNice, { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'nice -n 10 --adjustment=0 pnpm test'",
		);

		expect(wrapLowPriorityBashCommand("nice -n 0 -n 12 pnpm test", { platform: "linux", hasNice: true })).toBe(
			"nice -n 0 -n 12 pnpm test",
		);
	});

	it("is idempotent on single positive-niceness commands and a no-op on win32, missing nice, or empty commands", () => {
		expect(wrapLowPriorityBashCommand("nice -n 10 bash -c 'pnpm test'", { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'pnpm test'",
		);
		expect(wrapLowPriorityBashCommand("nice --adjustment=12 pnpm test", { platform: "linux", hasNice: true })).toBe(
			"nice --adjustment=12 pnpm test",
		);
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "win32", hasNice: true })).toBe("pnpm test");
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "linux", hasNice: false })).toBe("pnpm test");
		expect(wrapLowPriorityBashCommand("   ", { platform: "linux", hasNice: true })).toBe("   ");
	});
});

describe("GateQueue.acquirePressureGate", () => {
	it("always admits immediately when both channels are empty, even under heavy OS load", async () => {
		const nowMs = 1_000;
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 500, pollMs: 50, maxCpuRatio: 0.8, minFreeMemRatio: 0.2 },
			sampleLoad: () => makeLoad({ cpuRatio: 0.99, availableMemRatio: 0.02, availableMemBytes: 64 * 1024 * 1024 }),
			now: () => nowMs,
		});

		const permit = await queue.acquirePressureGate("bash:w1:bl-1");
		expect(permit).not.toBeNull();
		expect(queue.pressureRunningCount).toBe(1);
		expect(queue.snapshot().runningCount).toBe(0);

		permit!.release();
		// Idempotent double-release.
		permit!.release();
		expect(queue.pressureRunningCount).toBe(0);
	});

	it("does not consume fixed maxConcurrency slots reserved for { run } / bg_task", async () => {
		let nowMs = 1_000;
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 0, pollMs: 50, maxCpuRatio: 0.9, minFreeMemRatio: 0.1 },
			sampleLoad: () => makeLoad({ cpuRatio: 0.1, availableMemRatio: 0.7, availableMemBytes: 11 * 1024 * 1024 * 1024 }),
			now: () => nowMs,
		});

		// Hold 4 pressure leases (e.g. long-running low-CPU commands past their initial startup ramp-up window).
		const p1 = await queue.acquirePressureGate("bash:w1:bl-1");
		const p2 = await queue.acquirePressureGate("bash:w2:bl-2");
		const p3 = await queue.acquirePressureGate("bash:w3:bl-3");
		const p4 = await queue.acquirePressureGate("bash:w4:bl-4");
		expect(queue.pressureRunningCount).toBe(4);
		expect(queue.snapshot().runningCount).toBe(0);
		nowMs += 20_000;

		// Fixed-slot callers still receive their full maxConcurrency = 2 slots immediately.
		const s1 = await queue.acquire("gate-1");
		const s2 = await queue.acquire("gate-2");
		expect(s1).not.toBeNull();
		expect(s2).not.toBeNull();
		expect(queue.snapshot().runningCount).toBe(2);

		p1!.release();
		p2!.release();
		p3!.release();
		p4!.release();
		s1!.release();
		s2!.release();
		expect(queue.pressureRunningCount).toBe(0);
		expect(queue.snapshot().runningCount).toBe(0);
	});

	it("staggers simultaneous pressure admissions by warmupMs and brakes under OS pressure until load drops or active permit releases", async () => {
		let nowMs = 10_000;
		let load = makeLoad({ cpuRatio: 0.2, availableMemRatio: 0.6 });
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 120, pollMs: 25, maxCpuRatio: 0.85, minFreeMemRatio: 0.15 },
			sampleLoad: () => load,
			now: () => nowMs,
		});

		const p1 = await queue.acquirePressureGate("bash:w1:bl-1");
		expect(p1).not.toBeNull();

		// Immediately request a second command while within warmupMs AND under memory pressure.
		load = makeLoad({ cpuRatio: 0.2, availableMemRatio: 0.05, availableMemBytes: 256 * 1024 * 1024 });
		let p2Resolved = false;
		const p2Promise = queue.acquirePressureGate("bash:w2:bl-2").then((permit) => {
			p2Resolved = true;
			return permit;
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(p2Resolved).toBe(false);
		expect(queue.pressureQueuedCount).toBe(1);
		expect(queue.pressureQueuePosition("bash:w2:bl-2")).toBe(1);
		expect(queue.snapshot().pressureRunningCount).toBe(1);
		expect(queue.snapshot().pressureQueuedCount).toBe(1);

		const overlayLines = renderBgOverlayLines(110, 12, createPalette(undefined, true, "en"), {
			tasks: [
				{
					id: "bash-1",
					owner: "w1",
					command: "pnpm test",
					label: "bash",
					dir: "/repo",
					dirLabel: "root",
					status: "running",
					startedAt: 10_000,
					lastOutputAt: 10_000,
					taintedByMerge: false,
					taintReasons: [],
					logFile: "",
					logTruncated: false,
				},
				{
					id: "bash-2",
					owner: "w2",
					command: "vitest run",
					label: "bash",
					dir: "/repo",
					dirLabel: "root",
					status: "queued",
					queuePosition: 1,
					enqueuedAt: 10_000,
					startedAt: 10_000,
					lastOutputAt: 10_000,
					taintedByMerge: false,
					taintReasons: [],
					logFile: "",
					logTruncated: false,
				},
			],
			queueSnapshot: queue.snapshot(),
			selectedId: "bash-1",
			focus: "list",
			listScroll: 0,
			outputScroll: 0,
			followBottom: true,
			output: { lines: ["# member bash admission bash-1"], totalLines: 1, truncated: false },
			ownerLabel: (o) => o,
			now: 12_000,
			lang: "en",
		});
		expect(overlayLines[0]).toContain("Bash 1+1q");
		expect(overlayLines.join("\n")).toContain("bash-1");
		expect(overlayLines.join("\n")).toContain("bash-2");

		// Advance clock past warmupMs, still under memory pressure -> stays held.
		nowMs += 500;
		await new Promise((r) => setTimeout(r, 40));
		expect(p2Resolved).toBe(false);

		// Release p1 -> non-starving floor admits p2 immediately even while memory is still low.
		p1!.release();
		const p2 = await p2Promise;
		expect(p2).not.toBeNull();
		expect(queue.pressureRunningCount).toBe(1);
		expect(queue.pressureQueuedCount).toBe(0);

		p2!.release();
		expect(queue.pressureRunningCount).toBe(0);
	});

	it("invalidates cached load sample on permit admission and staggers fixed-slot and pressure channels symmetrically", async () => {
		let nowMs = 10_000;
		let sampleCalls = 0;
		let load = makeLoad({ cpuRatio: 0.2, availableMemRatio: 0.7 });
		const queue = new GateQueue({
			config: { maxConcurrency: 3, warmupMs: 100, pollMs: 25, maxCpuRatio: 0.85, minFreeMemRatio: 0.15 },
			sampleLoad: () => {
				sampleCalls += 1;
				return load;
			},
			now: () => nowMs,
		});

		// Admit first fixed-slot gate on the non-starving floor.
		const s1 = queue.tryAcquireImmediate("gate-1");
		expect(s1).not.toBeNull();

		// Advance past warmupMs -> s2 samples low load and starts (invalidating the sample cache).
		nowMs += 150;
		const s2 = queue.tryAcquireImmediate("gate-2");
		expect(s2).not.toBeNull();
		expect(sampleCalls).toBe(1);

		// Advance 110ms (past warmupMs = 100, still < 250ms cache TTL) and spike load:
		// pressure channel MUST re-sample instead of reusing s2's pre-launch low-load snapshot!
		nowMs += 110;
		load = makeLoad({ cpuRatio: 0.96, availableMemRatio: 0.7 });
		let p1Resolved = false;
		const p1Promise = queue.acquirePressureGate("bash:w1:bl-1").then((permit) => {
			p1Resolved = true;
			return permit;
		});
		await new Promise((r) => setTimeout(r, 35));
		expect(sampleCalls).toBeGreaterThanOrEqual(2);
		expect(p1Resolved).toBe(false);

		// Drop load so p1 admits, then immediately check fixed-slot tryAcquireImmediate -> MUST respect lastPressureAdmitAt stagger!
		load = makeLoad({ cpuRatio: 0.2, availableMemRatio: 0.7 });
		nowMs += 30;
		const p1 = await p1Promise;
		expect(p1).not.toBeNull();
		expect(queue.tryAcquireImmediate("gate-3")).toBeUndefined();

		nowMs += 120;
		const s3 = queue.tryAcquireImmediate("gate-3");
		expect(s3).not.toBeUndefined();

		s1!.release();
		s2!.release();
		s3!.release();
		p1!.release();
	});

	it("cancels waiting pressure requests cleanly on AbortSignal or clear()", async () => {
		const nowMs = 10_000;
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 5_000, pollMs: 50 },
			sampleLoad: () => makeLoad({ cpuRatio: 0.95 }),
			now: () => nowMs,
		});

		const p1 = await queue.acquirePressureGate("bash:w1:bl-1");
		expect(p1).not.toBeNull();

		const ac = new AbortController();
		const p2Promise = queue.acquirePressureGate("bash:w2:bl-2", ac.signal);
		const p3Promise = queue.acquirePressureGate("bash:w3:bl-3");
		expect(queue.pressureQueuedCount).toBe(2);

		ac.abort();
		expect(await p2Promise).toBeNull();
		expect(queue.pressureQueuedCount).toBe(1);

		queue.clear();
		expect(await p3Promise).toBeNull();
		expect(queue.pressureQueuedCount).toBe(0);
		p1!.release();
		expect(queue.pressureRunningCount).toBe(0);
	});
});

describe("RackProcess bash_admit member_rpc handling", () => {
	it("does not mark an idle member busy on bash_admit release, and tags missing rpcHandler replies with noHandler", () => {
		const rack = new RackProcess("test-rack", process.cwd());
		const replies: MemberRpcReply[] = [];
		const fakeChild = { pid: 12345 };
		const internal = rack as unknown as {
			child?: unknown;
			handleLine(line: string): void;
			replyMemberRpc(rpcId: string, reply: MemberRpcReply, owner?: unknown): void;
		};
		internal.child = fakeChild;
		internal.replyMemberRpc = (_rpcId, reply) => {
			replies.push(reply);
		};

		// Cleanup release frame for an already-idle member must NOT re-mark busyMembers.
		internal.handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-1",
				name: "w1",
				request: {
					kind: "bash_admit",
					requestId: "rel-bl-1",
					generation: 1,
					action: "release",
					leaseId: "bl-1",
				},
			}),
		);
		expect(rack.isMemberBusy("w1")).toBe(false);
		expect(replies[0]?.ok).toBe(false);
		expect(replies[0]?.details?.noHandler).toBe(true);

		// Active acquire frame DOES mark the member busy.
		internal.handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-2",
				name: "w1",
				request: {
					kind: "bash_admit",
					requestId: "bl-2",
					generation: 1,
					action: "acquire",
					leaseId: "bl-2",
				},
			}),
		);
		expect(rack.isMemberBusy("w1")).toBe(true);
		expect(replies[1]?.ok).toBe(false);
		expect(replies[1]?.details?.noHandler).toBe(true);

		// Unknown member_rpc kind must reply with `unsupported: true` instead of silently dropping and stalling the rack.
		internal.handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-3",
				name: "w2",
				request: {
					kind: "future_unknown_rpc",
					requestId: "u-1",
					generation: 1,
				},
			}),
		);
		expect(rack.isMemberBusy("w2")).toBe(false);
		expect(replies[2]?.ok).toBe(false);
		expect(replies[2]?.details?.unsupported).toBe(true);
	});
});
