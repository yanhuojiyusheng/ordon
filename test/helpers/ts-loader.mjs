/**
 * Tiny module-resolution hook for Node's native strip-types subprocesses.
 *
 * `src/` writes relative imports with the NodeNext `.js` suffix, and Node running `.ts` directly does not map `./foo.js`
 * onto `foo.ts` in the same dir. Here that fallback applies only to relative `.js` imports that, after resolution, still sit
 * inside this project's `src/`, covering both `./` and `../`; every other resolution is handed back to Node untouched.
 * Usage: `node --import ./test/helpers/ts-loader.mjs path/to/probe.ts`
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
		// `../` may leave `src/`: only apply the `.ts` fallback when resolution still lands inside srcRoot.
		if (!url.href.startsWith(srcRoot)) return nextResolve(specifier, context);
		const ts = new URL(`${url.href.slice(0, -".js".length)}.ts`);
		if (existsSync(fileURLToPath(ts))) return nextResolve(ts.href, context);
		return nextResolve(specifier, context);
	},
});
