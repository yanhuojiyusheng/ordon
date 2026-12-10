/**
 * init 模板落盘：原子创建、不覆盖自定义模板、注入写失败不留半截。
 *
 * 故障注入用文件级 `vi.mock("node:fs")` + `vi.hoisted`：`src/team/team.ts` 与用例都拿同一份 fs，
 * 因此能只对 `.tmp` 写入注入「抛错 / 写一半再抛」，且每次注入都在 afterEach 复位。
 * 跨进程抢占走 `_receipt-probes/init-atomic-race.probe.ts`（真子进程，零编译）。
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

/** 注入开关与策略由 `vi.hoisted` 提供：mock 工厂被提升到导入之前，不能直接闭包用例内的变量。 */
const hoisted = vi.hoisted(() => ({
	/** 只对 `.tmp` 路径生效；返回 `null` 表示照常写。 */
	failWrite: null as null | ((path: string) => "throw" | "partial" | null),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const realWrite = actual.writeFileSync as unknown as (path: string, ...args: unknown[]) => void;
	const writeFileSyncWithFault = (path: string, ...args: unknown[]): void => {
		const mode = hoisted.failWrite?.(path) ?? null;
		if (mode === "throw") throw new Error("injected init write failure");
		if (mode === "partial") {
			// 先写下半截再抛：旧实现此时 wroteTmp 尚未置位，会把半截 tmp 留在盘上。
			realWrite(path, "半截模板");
			throw new Error("injected init partial write failure");
		}
		realWrite(path, ...args);
	};
	const patched = { ...actual, writeFileSync: writeFileSyncWithFault };
	return { ...actual, writeFileSync: writeFileSyncWithFault, default: patched };
});

/** 仅 `init` 子命令用到的依赖子集；其余字段本用例不触达，故整体断言成 `StewardCommandDeps`。 */
interface InitDepsDouble {
	runtime: { paths: { teamName: string }; config: { language: "zh" | "en" } };
	ui: { enter(): void; attach(): void; exit(): void; refresh(): void };
	ctx: { cwd: string; ui: { notify(text: string, level: string): void; confirm(): Promise<boolean> } };
	resetAll(): void;
	reviewPendingHire(): Promise<void>;
}

/** 造一份 init 用的最小依赖：通知收进 `notices`，UI 全为无副作用桩。 */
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

/** 每个用例结束都清掉注入，避免污染后续用例（mock 本身是文件级的，生命周期同文件）。 */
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

		// 已有自定义模板：绝不覆盖，且后续 init 仍给 warning。
		writeFileSync(file, "自定义模板\n", "utf8");
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "init 必须保留已有自定义模板").toBe("自定义模板\n");
		expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), `已存在时应告警：${JSON.stringify(notices.at(-1))}`).toBeTruthy();

		// 已存在且 0400：先只读 stat 直接回报已存在，不能继承 0400 的 tmp 再写 EACCES。
		chmodSync(file, 0o400);
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "0400 模板必须原样保留").toBe("自定义模板\n");
		expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.text.includes("没有覆盖"), "0400 已存在时应告警且不尝试写").toBeTruthy();
		chmodSync(file, 0o600);

		// 只读目录里已有模板：连 mkdir/临时文件都不应尝试。
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(paths.agents, 0o500);
			try {
				await runStewardCommand("init", deps);
				expect(readFileSync(file, "utf8"), "只读目录中的模板必须原样保留").toBe("自定义模板\n");
			} finally {
				chmodSync(paths.agents, 0o700);
			}
		}

		// 独占创建的 EEXIST 路径：后到者不能覆盖先到者。
		rmSync(file, { force: true });
		expect(writeTextAtomicIfAbsent(file, "先到\n"), "首个独占创建应成功").toBe(true);
		expect(writeTextAtomicIfAbsent(file, "后到\n"), "目标已存在时独占创建必须失败").toBe(false);
		expect(readFileSync(file, "utf8"), "后到者不得覆盖先到者的模板").toBe("先到\n");

		// 新模板仍按 umask 建，不得偷用任何旧目标的权限。
		const oldUmask = process.umask(0o077);
		try {
			rmSync(file, { force: true });
			await runStewardCommand("init", deps);
			expect(statSync(file).mode & 0o777, `新模板应遵循 umask 077：${(statSync(file).mode & 0o777).toString(8)}`).toBe(0o600);
		} finally {
			process.umask(oldUmask);
		}

		// 同目录已有的同名普通 tmp 是别人的残片：本次创建改用私有随机 tmp，成功/失败都不能删它。
		rmSync(file, { force: true });
		const staleTmp = `${file}.${process.pid}.tmp`;
		writeFileSync(staleTmp, "旧残片\n", "utf8");
		expect(writeTextAtomicIfAbsent(file, "新模板\n"), "旧 tmp 残片不应阻止独占创建").toBe(true);
		expect(readFileSync(staleTmp, "utf8"), "不得接管或清理同名旧普通 tmp").toBe("旧残片\n");
		expect(readdirSync(paths.agents).filter((name) => name.endsWith(".tmp")).length, "本次私有 tmp 应清理，目录里只留下旧残片").toBe(1);
		rmSync(file, { force: true });
		rmSync(staleTmp, { force: true });

		// 注入临时文件写失败：目标不出现、不残留 tmp；恢复后同一 init 可自然重试。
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

		// 部分写入后再抛：旧实现 wroteTmp 尚未置位，会把半截 tmp 留在盘上。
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

		// umask 0222 下缺失目标 O_EXCL 得到 0444；必须用已打开的 fd 写入，不能按路径重开 EACCES。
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
	// 上面整段依赖 POSIX 权限位与「非 root 才能被拒」：这两类环境显式跳过而不是静默通过。
	if (process.platform === "win32" || process.getuid?.() === 0) {
		ctx.skip("root 下 chmod 造不出 EPERM；win32 无 POSIX 权限位");
	}
});

it("init 并发：同目标独占创建只成功一个，内容不混写", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-init-race-"));
	try {
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "boss.md");
		// 两路探针都忙等到同一时刻起跑，才可能真的同时撞上 O_EXCL。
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

/** 起两路并发探针：数据不同，起跑时刻相同；返回各自 stdout 与退出码。 */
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
		// 未配置 language → 默认 en：提示词正文同源，回显走英文。
		const deps = initDeps(dir, notices, "en");

		await runStewardCommand("init", deps);
		expect(existsSync(file), `en 默认下 init 应创建 ${file}`).toBeTruthy();

		writeFileSync(file, "自定义模板\n", "utf8");
		await runStewardCommand("init", deps);
		expect(readFileSync(file, "utf8"), "en 默认下 init 仍必须保留已有自定义模板").toBe("自定义模板\n");
		expect(notices.at(-1)?.level, `en 默认下已存在仍应告警：${JSON.stringify(notices.at(-1))}`).toBe("warning");
		// 两路：zh 夹具必须逐字回显迁移前的中文，en 默认不得再输出中文。
		expect(notices.at(-1)?.text, `en 默认下 init 告警应走英文：${notices.at(-1)?.text}`).toBe(`Already exists: ${file} — not overwritten`);
		const zhNotices: Array<{ text: string; level: string }> = [];
		const zhDeps = initDeps(dir, zhNotices, "zh");
		await runStewardCommand("init", zhDeps);
		expect(zhNotices.at(-1)?.text, `zh 夹具下 init 告警必须逐字保留中文：${zhNotices.at(-1)?.text}`).toBe(`已存在 ${file}，没有覆盖`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
