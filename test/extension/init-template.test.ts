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
			realWrite(path, "半截模板");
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

it("init 模板：原子创建、不覆盖自定义、注入失败不留半截且可重试", async (ctx) => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-atomic-"));
	try {
		const paths = stewardPaths(dir);
		const file = join(paths.agents, "boss.md");
		const notices: Array<{ text: string; level: string }> = [];
		const deps = initDeps(dir, notices);

		await runStewardCommand("init", deps);
		expect(existsSync(file), `init 应创建 ${file}`).toBeTruthy();
		expect(!existsSync(`${file}.${process.pid}.tmp`), "init 成功后不得残留临时文件").toBeTruthy();

		// A custom template already exists: never overwrite it, and later inits still warn.
		writeFileSync(file, "自定义模板\n", "utf8");
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "init 必须保留已有自定义模板").toBe("自定义模板\n");
		expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), `已存在时应告警：${JSON.stringify(notices.at(-1))}`).toBeTruthy();

		// Already exists with mode 0400: report "already exists" from a read-only stat first, never inherit the 0400 tmp and fail with EACCES.
		chmodSync(file, 0o400);
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "0400 模板必须原样保留").toBe("自定义模板\n");
		expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), "0400 已存在时应告警且不尝试写").toBeTruthy();
		chmodSync(file, 0o600);

		// A template already exists in a read-only directory: not even mkdir or a temp file may be attempted.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(paths.agents, 0o500);
			try {
				await runStewardCommand("init", deps);
				expect(readFileSync(file, "utf8"), "只读目录中的模板必须原样保留").toBe("自定义模板\n");
			} finally {
				chmodSync(paths.agents, 0o700);
			}
		}

		// The exclusive-create EEXIST path: the later writer must not overwrite the earlier one.
		rmSync(file, { force: true });
		expect(writeTextAtomicIfAbsent(file, "先到\n"), "首个独占创建应成功").toBe(true);
		expect(writeTextAtomicIfAbsent(file, "后到\n"), "目标已存在时独占创建必须失败").toBe(false);
		expect(readFileSync(file, "utf8"), "后到者不得覆盖先到者的模板").toBe("先到\n");

		// The new template is still created per umask and must not borrow permissions from any old target.
		const oldUmask = process.umask(0o077);
		try {
			rmSync(file, { force: true });
			await runStewardCommand("init", deps);
			expect(statSync(file).mode & 0o777, `新模板应遵循 umask 077：${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o600);
		} finally {
			process.umask(oldUmask);
		}

		// A same-named ordinary tmp in the same directory belongs to someone else: this creation switches to a private random tmp and must not delete it on success or failure.
		rmSync(file, { force: true });
		const staleTmp = `${file}.${process.pid}.tmp`;
		writeFileSync(staleTmp, "旧残片\n", "utf8");
		expect(writeTextAtomicIfAbsent(file, "新模板\n"), "旧 tmp 残片不应阻止独占创建").toBe(true);
		expect(readFileSync(staleTmp, "utf8"), "不得接管或清理同名旧普通 tmp").toBe("旧残片\n");
		expect(readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length, "本次私有 tmp 应清理，目录里只留下旧残片").toBe(1);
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
		expect(threw, "注入写失败时 init 应失败，不能假装成功").toBeTruthy();
		expect(!existsSync(file), "写失败不得留下半截 boss.md").toBeTruthy();
		expect(!existsSync(`${file}.${process.pid}.tmp`), "写失败后不得残留临时文件").toBeTruthy();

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
		expect(partialThrew, "部分写失败时 init 应失败").toBeTruthy();
		expect(!existsSync(file), "部分写失败不得留下半截 boss.md").toBeTruthy();
		expect(!existsSync(`${file}.${process.pid}.tmp`), "部分写失败后不得残留临时文件").toBeTruthy();
		expect(readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length, "部分写失败后目录不得残留任何本次 tmp").toBe(0);

		// With umask 0222 a missing target opened O_EXCL gets 0444; it must be written through the already-open fd, never reopened by path and fail with EACCES.
		rmSync(file, { force: true });
		const oldInitUmask = process.umask(0o222);
		try {
			await runStewardCommand("init", deps);
			expect(existsSync(file) && readFileSync(file, "utf8").length > 0, "umask 0222 下 init 应正常发布模板").toBeTruthy();
			expect(statSync(file).mode & 0o777, `umask 0222 新模板应保持 0444：${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o444);
			expect(readdirSync(paths.agents).every((name) => !name.endsWith(".tmp")), "umask 0222 成功后不得残留 tmp").toBeTruthy();
		} finally {
			process.umask(oldInitUmask);
			if (existsSync(file)) chmodSync(file, 0o600);
		}
		await runStewardCommand("init", deps);
		expect(existsSync(file) && readFileSync(file, "utf8").length > 0, "故障恢复后 init 应可自然重试").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	// The block above depends on POSIX permission bits and on "non-root is refused": these two environments are skipped explicitly, never silently passed.
	if (process.platform === "win32" || process.getuid?.() === 0) {
		ctx.skip("root 下 chmod 造不出 EPERM；win32 无 POSIX 权限位");
	}
});

it("init 并发：同目标独占创建只成功一个，内容不混写", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-race-"));
	try {
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "boss.md");
		// Both probes busy-wait until the same instant before starting, which is the only way they can really collide on O_EXCL.
		const start = Date.now() + 800;
		const baseEnv = { PI_INIT_TARGET: target, PI_INIT_START: String(start) };
		const { results, exits } = await runRaceProbes(baseEnv);
		expect(exits.every((code) => code === 0), `两路探针都应正常退出：${JSON.stringify(exits)}`).toBeTruthy();
		expect(results.filter((item) => item === "true").length, `并发创建只能成功一个：${JSON.stringify(results)}`).toBe(1);
		expect(results.includes("false"), `后到者应返回 false：${JSON.stringify(results)}`).toBeTruthy();
		const finalText = readFileSync(target, "utf8");
		expect(finalText === "先到者\n" || finalText === "后到者\n", `目标不得混写：${JSON.stringify(finalText)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Start two concurrent probes with different data and the same start instant; return each stdout and exit code. */
async function runRaceProbes(env: Record<string, string>): Promise<{ results: string[]; exits: Array<number | null> }> {
	const probeFile = fileURLToPath(new URL("./_receipt-probes/init-atomic-race.probe.ts", import.meta.url));
	const first = spawnProbe(probeFile, { env: { ...env, PI_INIT_DATA: "先到者\n" } });
	const second = spawnProbe(probeFile, { env: { ...env, PI_INIT_DATA: "后到者\n" } });
	const [one, two] = await Promise.all([first.done, second.done]);
	return { results: [one.stdout.trim(), two.stdout.trim()], exits: [one.code, two.code] };
}

it("命令：默认语言（未配置 language）下 init 行为等价，且 en/zh 告警回显各走本语种", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-en-"));
	try {
		const paths = stewardPaths(dir);
		const file = join(paths.agents, "boss.md");
		const notices: Array<{ text: string; level: string }> = [];
		// No language configured -> en by default: the prompt body is the same source, and the echo comes back in English.
		const deps = initDeps(dir, notices, "en");

		await runStewardCommand("init", deps);
		expect(existsSync(file), `en 默认下 init 应创建 ${file}`).toBeTruthy();

		writeFileSync(file, "自定义模板\n", "utf8");
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "en 默认下 init 仍必须保留已有自定义模板").toBe("自定义模板\n");
		expect(notices.at(-1)?.level, `en 默认下已存在仍应告警：${JSON.stringify(notices.at(-1))}`).toBe("warning");
		// Both tracks: the zh fixture must echo the pre-migration Chinese verbatim, while the en default must no longer print Chinese.
		expect(notices.at(-1)?.text, `en 默认下 init 告警应走英文：${notices.at(-1)?.text}`).toBe(`Already exists: ${file} — not overwritten`);
		const zhNotices: Array<{ text: string; level: string }> = [];
		const zhDeps = initDeps(dir, zhNotices, "zh");
		await runStewardCommand("init", zhDeps);
		expect(zhNotices.at(-1)?.text, `zh 夹具下 init 告警必须逐字保留中文：${zhNotices.at(-1)?.text}`).toBe(`已存在 ${file}，没有覆盖`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
