import { existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));
const srcDir = resolve(root, "src");
const verbose = process.env.PI_UNIT_VERBOSE === "1";

/**
 * `src/` 内部按 NodeNext 约定写相对 `.js` 后缀（`rack.ts` 直跑链路还必须带 `.ts`）；
 * Vite 不会把 `./foo.js` 自动落到同目录 `foo.ts`，这里只对本项目 `src/` 下的相对 `.js`
 * 做同目录 `.ts` 回退，别处解析一概不碰。
 */
const srcTsSuffixFallback = (): Plugin => ({
	name: "pi-steward/src-ts-suffix-fallback",
	enforce: "pre",
	resolveId(source, importer) {
		const relative = source.startsWith("./") || source.startsWith("../");
		if (!importer || !relative || !source.endsWith(".js")) return null;
		const from = importer.split("?")[0];
		if (!from) return null;
		const target = resolve(dirname(from), source);
		if (!target.startsWith(`${srcDir}${sep}`)) return null;
		const ts = `${target.slice(0, -".js".length)}.ts`;
		return existsSync(ts) ? ts : null;
	},
});

export default defineConfig({
	plugins: [srcTsSuffixFallback()],
	test: {
		globals: false,
		environment: "node",
		include: ["test/**/*.test.ts"],
		setupFiles: ["test/helpers/setup.ts"],
		// forks：SQLite 文件锁、process.chdir、spawn 与信号竞态在独立进程池里最稳。
		pool: "forks",
		testTimeout: 60_000,
		hookTimeout: 15_000,
		teardownTimeout: 10_000,
		env: {
			PI_OFFLINE: "1",
			PI_STEWARD_GLOBAL_CONFIG: "",
			PI_STEWARD_CRASH_LOG: "none",
			PI_STEWARD_DISABLE_TMP_CLEANUP: "1",
		},
		unstubEnvs: true,
		restoreMocks: true,
		// PI_UNIT_VERBOSE=1：`pnpm check:verbose` 用同一开关同时展开单测与 check:docs 的逐条明细。
		reporters: [verbose ? "verbose" : "dot", ...(process.env.GITHUB_ACTIONS ? ["github-actions"] : [])],
		silent: verbose ? false : "passed-only",
	},
});
