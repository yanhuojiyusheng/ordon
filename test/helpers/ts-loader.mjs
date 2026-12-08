/**
 * Node 原生 strip-types 子进程的极轻量模块解析钩子。
 *
 * `src/` 内部按 NodeNext 写相对 `.js` 后缀，Node 直跑 `.ts` 不会自动把 `./foo.js`
 * 落到同目录 `foo.ts`。这里只在解析后仍位于本项目 `src/` 的相对 `.js` 导入上做该回退，
 * `./` 与 `../` 都覆盖，其余解析原样交给 Node。
 * 用法：`node --import ./test/helpers/ts-loader.mjs path/to/probe.ts`
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const srcRoot = new URL("../../src/", import.meta.url).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		const relative = specifier.startsWith("./") || specifier.startsWith("../");
		if (!relative || !specifier.endsWith(".js") || !context.parentURL?.startsWith(srcRoot)) return nextResolve(specifier, context);
		const url = new URL(specifier, context.parentURL);
		// `../` 可能跨出 `src/`，解析后必须仍落在 srcRoot 内才做 `.ts` 回退。
		if (!url.href.startsWith(srcRoot)) return nextResolve(specifier, context);
		const ts = new URL(`${url.href.slice(0, -".js".length)}.ts`);
		if (existsSync(fileURLToPath(ts))) return nextResolve(ts.href, context);
		return nextResolve(specifier, context);
	},
});
