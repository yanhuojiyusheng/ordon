/**
 * init template on disk: atomic creation, never overwriting a custom template, and no half-written file when the write is injected to fail.
 *
 * Failure injection uses file-level `vi.mock("node:fs")` + `vi.hoisted`: `src/team/team.ts` and the cases share one fs, so "throw / write half
 * then throw" can be injected for `.tmp` writes only, and every injection resets in afterEach. Cross-process contention runs through
 * `_receipt-probes/init-atomic-race.probe.ts` (a real child process, zero compilation).
 */
import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { stewardPaths } from "../../src/project/paths.ts";
import { writeTextAtomicIfAbsent } from "../../src/team/team.ts";
import type { StewardCommandDeps } from "../../src/extension/steward.ts";
import { runStewardCommand } from "../../src/extension/steward.ts";
import { spawnProbe } from "./_receipt-fixture.ts";

/** The injection switches and policy come from `vi.hoisted`: the mock factory is hoisted above the imports and cannot close over per-case variables. */
const hoisted = vi.hoisted(() => ({
	/** Applies to `.tmp` paths only; returning `null` means a normal write. */
	failWrite: null as null | ((path: string) => "throw" | "partial" | null),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const realWrite = actual.writeFileSync as unknown as (path: string, ...args: unknown[]) => void;
	const writeFileSyncWithFault = (path: string, ...args: unknown[]): void => {
		const mode = hoisted.failWrite?.(path) ?? null;
		if (mode === "throw") throw new Error("injected init write failure");
		if (mode === "partial") {
			// Write half of it and throw: the old implementation had not set wroteTmp yet, so a half-written tmp stayed on disk.
			realWrite(path, "half-written template");
			throw new Error("injected init partial write failure");
		}
		realWrite(path, ...args);
	};
	const patched = { ...actual, writeFileSync: writeFileSyncWithFault };
	return { ...actual, writeFileSync: writeFileSyncWithFault, default: patched };
});

/** The deps subset used by the `init` subcommand only; this case never touches the other fields, so the whole object is asserted as `StewardCommandDeps`. */
interface InitDepsDouble {
	runtime: { paths: { teamName: string }; config: { language: "zh" | "en" } };
	ui: { enter(): void; attach(): void; exit(): void; refresh(): void };
	ctx: { cwd: string; ui: { notify(text: string, level: string): void; confirm(): Promise<boolean> } };
	resetAll(): void;
	reviewPendingHire(): Promise<void>;
}

/** Build the minimal deps for init: notices go to `notices`, every UI is a side-effect-free stub. */
function initDeps(dir: string, notices: Array<{ text: string; level: string }>, language: "zh" | "en" = "zh"): StewardCommandDeps {
	const double: InitDepsDouble = {
		runtime: { paths: { teamName: "default" }, config: { language } },
		ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
		ctx: {
			cwd: dir,
			ui: {
				notify: (text, level) => {
					notices.push({ text, level });
				},
				confirm: async () => true,
			},
		},
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	return double as unknown as StewardCommandDeps;
}

/** Clear the injection after every case so later cases stay clean (the mock itself is file-level and lives as long as this file). */
afterEach(() => {
	hoisted.failWrite = null;
});

it("init template: atomic creation, a custom template is never overwritten, injected failures leave no half-written file, and retry works", async (ctx) => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-atomic-"));
	try {
		const paths = stewardPaths(dir);
		const file = join(paths.agents, "boss.md");
		const notices: Array<{ text: string; level: string }> = [];
		const deps = initDeps(dir, notices);

		await runStewardCommand("init", deps);
		expect(existsSync(file), `init must create ${file}`).toBeTruthy();
		expect(!existsSync(`${file}.${process.pid}.tmp`), "a successful init must leave no temp file behind").toBeTruthy();

		// A custom template already exists: never overwrite it, and later inits still warn.
		writeFileSync(file, "custom template\n", "utf8");
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "init must keep an existing custom template").toBe("custom template\n");
		expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), `an existing template must warn: ${JSON.stringify(notices.at(-1))}`).toBeTruthy();

		// Already exists with mode 0400: report "already exists" from a read-only stat first, never inherit the 0400 tmp and fail with EACCES.
		chmodSync(file, 0o400);
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "a 0400 template must be preserved as is").toBe("custom template\n");
		expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), "a 0400 existing template must warn without attempting a write").toBeTruthy();
		chmodSync(file, 0o600);

		// A template already exists in a read-only directory: not even mkdir or a temp file may be attempted.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(paths.agents, 0o500);
			try {
				await runStewardCommand("init", deps);
				expect(readFileSync(file, "utf8"), "a template in a read-only directory must be preserved as is").toBe("custom template\n");
			} finally {
				chmodSync(paths.agents, 0o700);
			}
		}

		// The exclusive-create EEXIST path: the later writer must not overwrite the earlier one.
		rmSync(file, { force: true });
		expect(writeTextAtomicIfAbsent(file, "first\n"), "the first exclusive creation must succeed").toBe(true);
		expect(writeTextAtomicIfAbsent(file, "later\n"), "exclusive creation must fail once the target exists").toBe(false);
		expect(readFileSync(file, "utf8"), "the later writer must not overwrite the earlier template").toBe("first\n");

		// The new template is still created per umask and must not borrow permissions from any old target.
		const oldUmask = process.umask(0o077);
		try {
			rmSync(file, { force: true });
			await runStewardCommand("init", deps);
			expect(statSync(file).mode & 0o777, `a new template must follow umask 077: ${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o600);
		} finally {
			process.umask(oldUmask);
		}

		// A same-named ordinary tmp in the same directory belongs to someone else: this creation switches to a private random tmp and must not delete it on success or failure.
		rmSync(file, { force: true });
		const staleTmp = `${file}.${process.pid}.tmp`;
		writeFileSync(staleTmp, "stale fragment\n", "utf8");
		expect(writeTextAtomicIfAbsent(file, "new template\n"), "an old tmp fragment must not block exclusive creation").toBe(true);
		expect(readFileSync(staleTmp, "utf8"), "an unrelated same-named old plain tmp must not be taken over or cleaned").toBe("stale fragment\n");
		expect(readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length, "this private tmp must be cleaned up, leaving only the stale fragment").toBe(1);
		rmSync(file, { force: true });
		rmSync(staleTmp, { force: true });

		// Inject a temp-file write failure: the target never appears, no tmp is left behind, and the same init can retry once the injection is over.
		rmSync(file, { force: true });
		hoisted.failWrite = (path) => (path.endsWith(".tmp") ? "throw" : null);
		let threw = false;
		try {
			await runStewardCommand("init", deps);
		} catch {
			threw = true;
		} finally {
			hoisted.failWrite = null;
		}
		expect(threw, "init must fail instead of pretending success when the write is injected to fail").toBeTruthy();
		expect(!existsSync(file), "a failed write must not leave a half-written boss.md").toBeTruthy();
		expect(!existsSync(`${file}.${process.pid}.tmp`), "no temp file may remain after a failed write").toBeTruthy();

		// Throw after a partial write: the old implementation had not set wroteTmp yet, so a half-written tmp stayed on disk.
		hoisted.failWrite = (path) => (path.endsWith(".tmp") ? "partial" : null);
		let partialThrew = false;
		try {
			await runStewardCommand("init", deps);
		} catch {
			partialThrew = true;
		} finally {
			hoisted.failWrite = null;
		}
		expect(partialThrew, "init must fail on a partial write failure").toBeTruthy();
		expect(!existsSync(file), "a partial write failure must not leave a half-written boss.md").toBeTruthy();
		expect(!existsSync(`${file}.${process.pid}.tmp`), "no temp file may remain after a partial write failure").toBeTruthy();
		expect(readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length, "no tmp from this run may remain after a partial write failure").toBe(0);

		// With umask 0222 a missing target opened O_EXCL gets 0444; it must be written through the already-open fd, never reopened by path and fail with EACCES.
		rmSync(file, { force: true });
		const oldInitUmask = process.umask(0o222);
		try {
			await runStewardCommand("init", deps);
			expect(existsSync(file) && readFileSync(file, "utf8").length > 0, "init must publish the template normally under umask 0222").toBeTruthy();
			expect(statSync(file).mode & 0o777, `a new template under umask 0222 must stay 0444: ${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o444);
			expect(readdirSync(paths.agents).every((name) => !name.endsWith(".tmp")), "no tmp may remain after success under umask 0222").toBeTruthy();
		} finally {
			process.umask(oldInitUmask);
			if (existsSync(file)) chmodSync(file, 0o600);
		}
		await runStewardCommand("init", deps);
		expect(existsSync(file) && readFileSync(file, "utf8").length > 0, "init must retry naturally once the fault clears").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	// The block above depends on POSIX permission bits and on "non-root is refused": these two environments are skipped explicitly, never silently passed.
	if (process.platform === "win32" || process.getuid?.() === 0) {
		ctx.skip("chmod cannot produce the EPERM probe as root; win32 has no POSIX permission bits");
	}
});

it("init concurrency: only one exclusive creation per target succeeds and contents never interleave", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-race-"));
	try {
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "boss.md");
		// Both probes busy-wait until the same instant before starting, which is the only way they can really collide on O_EXCL.
		const start = Date.now() + 800;
		const baseEnv = { PI_INIT_TARGET: target, PI_INIT_START: String(start) };
		const { results, exits } = await runRaceProbes(baseEnv);
		expect(exits.every((code) => code === 0), `both probes must exit cleanly: ${JSON.stringify(exits)}`).toBeTruthy();
		expect(results.filter((item) => item === "true").length, `exactly one concurrent creation may succeed: ${JSON.stringify(results)}`).toBe(1);
		expect(results.includes("false"), `the later writer must return false: ${JSON.stringify(results)}`).toBeTruthy();
		const finalText = readFileSync(target, "utf8");
		expect(finalText === "first writer\n" || finalText === "later writer\n", `the target must not interleave contents: ${JSON.stringify(finalText)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Start two concurrent probes with different data and the same start instant; return each stdout and exit code. */
async function runRaceProbes(env: Record<string, string>): Promise<{ results: string[]; exits: Array<number | null> }> {
	const probeFile = fileURLToPath(new URL("./_receipt-probes/init-atomic-race.probe.ts", import.meta.url));
	const first = spawnProbe(probeFile, { env: { ...env, PI_INIT_DATA: "first writer\n" } });
	const second = spawnProbe(probeFile, { env: { ...env, PI_INIT_DATA: "later writer\n" } });
	const [one, two] = await Promise.all([first.done, second.done]);
	return { results: [one.stdout.trim(), two.stdout.trim()], exits: [one.code, two.code] };
}

it("command: init behaves identically under the default language (no configured language), and en/zh warnings each use their own language", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-en-"));
	try {
		const paths = stewardPaths(dir);
		const file = join(paths.agents, "boss.md");
		const notices: Array<{ text: string; level: string }> = [];
		// No language configured -> en by default: the prompt body is the same source, and the echo comes back in English.
		const deps = initDeps(dir, notices, "en");

		await runStewardCommand("init", deps);
		expect(existsSync(file), `init must create ${file} under the en default`).toBeTruthy();

		writeFileSync(file, "custom template\n", "utf8");
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "init must still keep an existing custom template under the en default").toBe("custom template\n");
		expect(notices.at(-1)?.level, `an existing template must still warn under the en default: ${JSON.stringify(notices.at(-1))}`).toBe("warning");
		// Both tracks: the zh fixture must echo the pre-migration Chinese verbatim, while the en default must no longer print Chinese.
		expect(notices.at(-1)?.text, `the init warning must be English under the en default: ${notices.at(-1)?.text}`).toBe(`Already exists: ${file} — not overwritten`);
		const zhNotices: Array<{ text: string; level: string }> = [];
		const zhDeps = initDeps(dir, zhNotices, "zh");
		await runStewardCommand("init", zhDeps);
		expect(zhNotices.at(-1)?.text, `the init warning must keep the Chinese copy verbatim under the zh fixture: ${zhNotices.at(-1)?.text}`).toBe(`已存在 ${file}，没有覆盖`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
