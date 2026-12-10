import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ephemeralNodeModulesMounts, sandboxAvailable, sandboxCommand } from "../../src/workflow/readonly.js";

it("ephemeralNodeModulesMounts：overlay 覆盖 cwd 与命令引用的 worktree node_modules；无 overlay 时仅对已存在缓存子目录挂 tmpfs", () => {
	const root = mkdtempSync(join(tmpdir(), "steward-ro-nm-"));
	try {
		const nm = join(root, "node_modules");
		const viteTemp = join(nm, ".vite-temp");
		mkdirSync(viteTemp, { recursive: true });
		// Symlinked cache directories must be ignored and must never get a --tmpfs mount
		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(nm, ".cache"));

		// A freshly created worktree has only node_modules, no .vite-temp
		const wt = join(root, ".pi", "steward", "teams", "default", "worktrees", "t-demo");
		const wtNm = join(wt, "node_modules");
		mkdirSync(wtNm, { recursive: true });

		// 1) --tmp-overlay mode: covers both cwd and the node_modules referenced by `cd <worktree>`
		const overlayArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: true,
		});
		expect(overlayArgs).toEqual([
			"--overlay-src", nm, "--tmp-overlay", nm,
			"--overlay-src", wtNm, "--tmp-overlay", wtNm,
		]);

		// 2) Degraded --tmpfs mode: mount tmpfs only onto the existing real directory `.vite-temp`, skipping the `.cache` symlink and the absent `.vite`/worktree `.vite-temp`
		const tmpfsArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: false,
		});
		expect(tmpfsArgs).toEqual(["--tmpfs", viteTemp]);

		// 3) When `--tmpfs /tmp` is active, skip node_modules living under `/tmp` so the mount target is not shadowed
		const skippedInTmp = ephemeralNodeModulesMounts(root, "pnpm unit", {
			tmpfsCoversTmp: true,
			useTmpOverlay: true,
		});
		expect(skippedInTmp).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("只读 bwrap 沙箱内：允许 node_modules/.vite-temp 临时写（不落盘），同时继续硬拦仓库源码写入", (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "steward-ro-bwrap-vite-"));
	try {
		if (!sandboxAvailable(root)) {
			ctx.skip("当前环境不可用 Linux bwrap userns，跳过实机沙箱验证");
		}
		const nm = join(root, "node_modules");
		mkdirSync(join(nm, ".vite-temp"), { recursive: true });
		writeFileSync(join(root, "src.ts"), "export const a = 1;\n");

		// 1) Inside the read-only sandbox simulate Vitest writing node_modules/.vite-temp/config.mjs: it must succeed with zero host writes afterwards
		const probeFile = join(nm, ".vite-temp", "vitest.config.ts.timestamp-test.mjs");
		const writeTempCmd = "printf 'export default {}' > node_modules/.vite-temp/vitest.config.ts.timestamp-test.mjs && test -f node_modules/.vite-temp/vitest.config.ts.timestamp-test.mjs";
		const argv1 = sandboxCommand(writeTempCmd, root);
		expect(argv1, "应生成 bwrap 命令").toBeTruthy();
		execFileSync(argv1![0]!, argv1!.slice(1), { cwd: root, stdio: "pipe" });
		expect(existsSync(probeFile), "沙箱内写入 node_modules/.vite-temp 必须仅存在内存层、绝不落盘").toBe(false);

		// 2) The repository source tree stays read-only: any write must fail with EROFS / Read-only
		const argv2 = sandboxCommand("echo bad > src.ts", root);
		expect(argv2).toBeTruthy();
		let failed = false;
		let output = "";
		try {
			execFileSync(argv2![0]!, argv2!.slice(1), { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			failed = true;
			const err = error as { stdout?: string; stderr?: string };
			output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
		}
		expect(failed, "沙箱内改写仓库源码仍必须失败").toBe(true);
		expect(/read-only/i.test(output), `应报只读文件系统错误：${output}`).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
