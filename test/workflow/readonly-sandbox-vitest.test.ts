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
		// 软链缓存目录必须被忽略，不能对其挂 --tmpfs
		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(nm, ".cache"));

		// 新建 worktree 只有 node_modules，没有 .vite-temp
		const wt = join(root, ".pi", "steward", "teams", "default", "worktrees", "t-demo");
		const wtNm = join(wt, "node_modules");
		mkdirSync(wtNm, { recursive: true });

		// 1) --tmp-overlay 模式：同时覆盖 cwd 与 `cd <worktree>` 引用的 node_modules
		const overlayArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: true,
		});
		expect(overlayArgs).toEqual([
			"--overlay-src", nm, "--tmp-overlay", nm,
			"--overlay-src", wtNm, "--tmp-overlay", wtNm,
		]);

		// 2) 降级 --tmpfs 模式：仅对已存在的真实目录 `.vite-temp` 挂 tmpfs，跳过软链 `.cache` 与不存在的 `.vite`/worktree `.vite-temp`
		const tmpfsArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: false,
		});
		expect(tmpfsArgs).toEqual(["--tmpfs", viteTemp]);

		// 3) 当 `--tmpfs /tmp` 生效时，跳过落在 `/tmp` 下的 node_modules，避免 mount 目标被遮蔽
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

		// 1) 在只读沙箱内模拟 Vitest 写 node_modules/.vite-temp/config.mjs：必须成功且退出后宿主机零落盘
		const probeFile = join(nm, ".vite-temp", "vitest.config.ts.timestamp-test.mjs");
		const writeTempCmd = "printf 'export default {}' > node_modules/.vite-temp/vitest.config.ts.timestamp-test.mjs && test -f node_modules/.vite-temp/vitest.config.ts.timestamp-test.mjs";
		const argv1 = sandboxCommand(writeTempCmd, root);
		expect(argv1, "应生成 bwrap 命令").toBeTruthy();
		execFileSync(argv1![0]!, argv1!.slice(1), { cwd: root, stdio: "pipe" });
		expect(existsSync(probeFile), "沙箱内写入 node_modules/.vite-temp 必须仅存在内存层、绝不落盘").toBe(false);

		// 2) 仓库源码目录仍处于只读状态，任何写入必须报 EROFS / Read-only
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
