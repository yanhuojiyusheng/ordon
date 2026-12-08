import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `createOwnedTempFd` 的 EEXIST → lstat 竞态窗口（`src/project/atomic-file.ts`）：
 * `openSync(tmp, "wx")` 报 EEXIST 只说明「此刻被占」，紧接着的 `lstatSync` 之间并发方可能已经清掉那份占位。
 * 旧码把「lstat 读不到」当致命错误抛出（ENOENT），整次原子写盘失败、拒不到废弃降级到私有随机名分支。
 *
 * 这里用 `vi.mock("node:fs")` 拦 `openSync`：目标 tmp 上真放一个普通文件（模拟并发占位），
 * 在 `wx` 报 EEXIST 的那一刻把它删掉（模拟并发方清理），随后 `lstatSync` 走的是**真实现**——
 * 于是完全复现真实竞态，而不是靠打桩 lstat 伪造返回值。目录/符号链接占位走真文件系统。
 */
const fsRace = vi.hoisted(() => ({ vanishOnEexist: null as string | null, triggered: 0 }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const openSync = ((target: string, flags: string, mode?: number) => {
		if (fsRace.vanishOnEexist !== null && String(target) === fsRace.vanishOnEexist) {
			// 并发方在「我们撞 EEXIST」与「我们 lstat」之间清理掉残留占位，然后 O_EXCL 照常报 EEXIST。
			rmSync(String(target), { force: true });
			fsRace.triggered += 1;
			const error = new Error(`EEXIST: file already exists, open '${String(target)}'`) as NodeJS.ErrnoException;
			error.code = "EEXIST";
			error.errno = -17;
			error.path = String(target);
			error.syscall = "open";
			throw error;
		}
		return (real.openSync as (...args: unknown[]) => number)(target, flags, mode);
	}) as unknown as typeof real.openSync;
	const wrapped = { ...real, openSync };
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	fsRace.vanishOnEexist = null;
	fsRace.triggered = 0;
});

it("atomic-file：EEXIST 后占位 tmp 已被并发方清掉（lstat 撞 ENOENT）时仍降级到私有名写成功", async () => {
	const { replaceFileAtomic } = await import("../../src/project/atomic-file.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-toctou-"));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		// 并发方占着同名 tmp：真实普通文件（旧码会在 lstat 前被钩子删掉，所以这里只是「曾被占」的现场）。
		writeFileSync(tmp, "并发方的占位");
		fsRace.vanishOnEexist = tmp;

		replaceFileAtomic(tmp, target, (ownedTmp) => {
			expect(ownedTmp, "占位消失后必须降级到私有随机名，不能接管已消失的原路径").not.toBe(tmp);
			expect(ownedTmp.startsWith(`${tmp}.`), `降级名应为 tmp 的私有随机名：${ownedTmp}`).toBeTruthy();
			writeFileSync(ownedTmp, "竞态恢复后的正文", "utf8");
		});

		expect(fsRace.triggered, "用例必须真的撞到 EEXIST 竞态").toBe(1);
		expect(readFileSync(target, "utf8"), "竞态恢复后目标仍要原子落盘").toBe("竞态恢复后的正文");
		expect(readdirSync(dir), "只允许保留目标文件，不得残留本次私有 tmp").toEqual(["ledger.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file：同名 tmp 被目录占住时仍按写盘失败抛出，不接管也不清理占位", async () => {
	const { replaceFileAtomic } = await import("../../src/project/atomic-file.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-dirtmp-"));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		mkdirSync(tmp);
		let failed: unknown;
		try {
			replaceFileAtomic(tmp, target, () => {
				throw new Error("不应进入写回调");
			});
		} catch (error) {
			failed = error;
		}
		expect(failed, "目录占位不是崩溃残留，必须按写盘失败抛出").toBeTruthy();
		expect((failed as NodeJS.ErrnoException).code, "应保留原始 EEXIST 语义").toBe("EEXIST");
		expect(readdirSync(dir), "目录占位与目标都不得被改动").toEqual(["ledger.json.tmp"]);
		expect(readdirSync(tmp), "目录占位内容不得被改动").toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file：同名 tmp 被符号链接占住时仍拒写，链接本身原样保留", async () => {
	const { replaceFileAtomic } = await import("../../src/project/atomic-file.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-linktmp-"));
	try {
		const target = join(dir, "ledger.json");
		const decoy = join(dir, "decoy.json");
		const tmp = join(dir, "ledger.json.tmp");
		writeFileSync(decoy, "诱饵文件", "utf8");
		symlinkSync(decoy, tmp);
		let failed: unknown;
		try {
			replaceFileAtomic(tmp, target, () => {
				throw new Error("不应进入写回调");
			});
		} catch (error) {
			failed = error;
		}
		expect(failed, "符号链接占位必须按写盘失败抛出").toBeTruthy();
		expect((failed as NodeJS.ErrnoException).code, "应保留原始 EEXIST 语义").toBe("EEXIST");
		expect(readFileSync(decoy, "utf8"), "软链目标不得被写入或删除").toBe("诱饵文件");
		expect(readdirSync(dir).sort(), "软链占位本身必须保留").toEqual(["decoy.json", "ledger.json.tmp"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
