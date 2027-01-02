import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfigForHost, patchConfigFile } from "../../src/project/config.js";
import { ordonPaths } from "../../src/project/paths.js";
import {
	clearProviderExtensionCache,
	detectProviderExtensionFile,
	discoverGlobalExtensionOptions,
	normalizeMemberExtensionAllowlist,
	selectAllowedMemberExtensionPaths,
} from "../../src/rack/member-extensions.ts";
import { isBiliPackageSource } from "../../src/rack/rack-protocol.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { formatSettingsSummary, parseSettingCliAssignment } from "../../src/tui/settings.js";

describe("member-extensions filtering and Provider auto-detection", () => {
	it("normalizes allowlists and short-circuits wildcard '*'", () => {
		expect(normalizeMemberExtensionAllowlist(undefined)).toEqual([]);
		expect(normalizeMemberExtensionAllowlist([" magpie ", "", "MAGPIE", "my-ext"])).toEqual(["magpie", "my-ext"]);
		expect(normalizeMemberExtensionAllowlist(["magpie", "*", "other"])).toEqual(["*"]);
	});

	it("auto-detects direct, bundled (>64KB), re-exported, and locally imported Provider extensions and invalidates on edits", () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-prov-ext-"));
		try {
			clearProviderExtensionCache();
			const directProvider = join(dir, "magpie.ts");
			const realProvider = join(dir, "real-provider.ts");
			const reexportProvider = join(dir, "wrapper-provider.ts");
			const largeBundle = join(dir, "bundle.js");
			const modularEntry = join(dir, "modular.ts");
			const subDir = join(dir, "providers");
			mkdirSync(subDir, { recursive: true });
			const subProvider = join(subDir, "index.ts");
			const cycleA = join(dir, "cycle-a.ts");
			const cycleB = join(dir, "cycle-b.ts");
			const tuiPlugin = join(dir, "ask-dialog.ts");

			writeFileSync(directProvider, `export default function (pi) { pi.registerProvider("magpie-x", {}); }\n`, "utf8");
			writeFileSync(realProvider, `export default function (pi) { pi.registerNativeProvider("native-x", {}); }\n`, "utf8");
			writeFileSync(reexportProvider, `export { default } from "${pathToFileURL(realProvider).href}";\n`, "utf8");
			// Bundled extension with >100 KB of code before registerProvider at the tail.
			writeFileSync(
				largeBundle,
				`${"// ".padEnd(100_000, "x")}\nexport default function (pi) { pi.registerProvider("tail-bundle", {}); }\n`,
				"utf8",
			);
			// Modular entry importing a local helper directory (`./providers` -> `./providers/index.ts`).
			writeFileSync(
				modularEntry,
				`import { setupProviders } from "./providers";\nexport default function (pi) { setupProviders(pi); }\n`,
				"utf8",
			);
			writeFileSync(
				subProvider,
				`export function setupProviders(pi) { pi.registerProvider("modular-prov", {}); }\n`,
				"utf8",
			);
			// Circular local imports must terminate cleanly as false.
			writeFileSync(cycleA, `import "./cycle-b";\nexport default function () {}\n`, "utf8");
			writeFileSync(cycleB, `import "./cycle-a";\nexport const x = 1;\n`, "utf8");
			writeFileSync(tuiPlugin, `export default function (pi) { pi.registerTool({ name: "ask_user" }); }\n`, "utf8");

			// Multi-file npm:-installed Provider extension living inside `.../node_modules/@scope/my-prov/`.
			const npmPkgDir = join(dir, "npm", "node_modules", "@scope", "my-prov");
			const npmNestedDep = join(npmPkgDir, "node_modules", "third-party");
			mkdirSync(npmNestedDep, { recursive: true });
			writeFileSync(join(npmPkgDir, "package.json"), JSON.stringify({ name: "@scope/my-prov" }), "utf8");
			const npmEntry = join(npmPkgDir, "index.js");
			const npmHelper = join(npmPkgDir, "provider.js");
			writeFileSync(npmEntry, `import { register } from "./provider.js";\nexport default (pi) => register(pi);\n`, "utf8");
			writeFileSync(npmHelper, `export function register(pi) { pi.registerProvider("npm-prov", {}); }\n`, "utf8");
			const npmSafeEntry = join(npmPkgDir, "safe.js");
			writeFileSync(npmSafeEntry, `import "./node_modules/third-party/dep.js";\nexport default () => {};\n`, "utf8");
			writeFileSync(join(npmNestedDep, "dep.js"), `export const x = () => pi.registerProvider("nested-dep", {});\n`, "utf8");

			expect(detectProviderExtensionFile(directProvider)).toBe(true);
			expect(detectProviderExtensionFile(reexportProvider)).toBe(true);
			expect(detectProviderExtensionFile(largeBundle)).toBe(true);
			expect(detectProviderExtensionFile(modularEntry)).toBe(true);
			expect(detectProviderExtensionFile(npmEntry)).toBe(true);
			expect(detectProviderExtensionFile(npmSafeEntry)).toBe(false);
			expect(detectProviderExtensionFile(cycleA)).toBe(false);
			expect(detectProviderExtensionFile(tuiPlugin)).toBe(false);

			// Editing an imported helper file must invalidate the root entry's cached detection immediately.
			writeFileSync(subProvider, `export function setupProviders() {}\n`, "utf8");
			expect(detectProviderExtensionFile(modularEntry)).toBe(false);

			// Editing tuiPlugin on disk to register a provider must invalidate the nanosecond stat cache immediately.
			writeFileSync(
				tuiPlugin,
				`export default function (pi) { pi.registerProvider("live-added", {}); }\n`,
				"utf8",
			);
			expect(detectProviderExtensionFile(tuiPlugin)).toBe(true);
		} finally {
			clearProviderExtensionCache();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("strips foreground plugins by default while preserving bili (when allowed), Provider extensions, and explicit allowlists", () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-ext-select-"));
		try {
			clearProviderExtensionCache();
			const magpie = join(dir, "magpie.ts");
			const contextLoom = join(dir, "context-loom.ts");
			const askUser = join(dir, "rpiv-ask-user-question.ts");
			const bili = join(dir, "billion-context", "index.ts");

			writeFileSync(magpie, `export default (pi) => { pi.registerProvider("magpie-systemone", {}); };\n`, "utf8");
			writeFileSync(contextLoom, `export default (pi) => { pi.on("session_start", () => {}); };\n`, "utf8");
			writeFileSync(askUser, `export default (pi) => { pi.registerTool({ name: "ask_user_question" }); };\n`, "utf8");

			const candidates = [
				{ path: magpie, enabled: true },
				{ path: contextLoom, enabled: true },
				{ path: askUser, enabled: true, metadata: { source: "npm:@juicesharp/rpiv-ask-user-question" } },
				{ path: bili, enabled: true, metadata: { source: "/opt/billion-context" } },
				{ path: "builtin:core", enabled: true },
				{ path: join(dir, "disabled.ts"), enabled: false },
			];

			// Default allowlist with allowBili = true: keeps magpie (Provider) + bili, drops context-loom & ask-user.
			const withBili = selectAllowedMemberExtensionPaths(candidates, {
				allowlist: [],
				allowBili: true,
				isBiliSource: isBiliPackageSource,
			});
			expect(withBili).toEqual({ loadAll: false, paths: [magpie, bili] });

			// Explorer (allowBili = false): keeps magpie (Provider), drops bili + context-loom + ask-user.
			const explorer = selectAllowedMemberExtensionPaths(candidates, {
				allowlist: [],
				allowBili: false,
				isBiliSource: isBiliPackageSource,
			});
			expect(explorer).toEqual({ loadAll: false, paths: [magpie] });

			// Explicit allowlist adds context-loom while still excluding bili when allowBili = false.
			const custom = selectAllowedMemberExtensionPaths(candidates, {
				allowlist: ["context-loom"],
				allowBili: false,
				isBiliSource: isBiliPackageSource,
			});
			expect(custom).toEqual({ loadAll: false, paths: [magpie, contextLoom] });

			// Wildcard "*" restores full Pi extension loading.
			const all = selectAllowedMemberExtensionPaths(candidates, {
				allowlist: ["*"],
				allowBili: true,
				isBiliSource: isBiliPackageSource,
			});
			expect(all).toEqual({ loadAll: true, paths: [] });
		} finally {
			clearProviderExtensionCache();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("config.memberExtensions layering and null clearing", () => {
	it("merges global and project memberExtensions and supports null clearing in project layer", () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-cfg-ext-"));
		try {
			const globalCfg = join(dir, "global-config.json");
			const paths = ordonPaths(dir);
			patchConfigFile(globalCfg, { memberExtensions: ["magpie", "custom-tool"] });
			const fromGlobal = loadConfigForHost(paths, globalCfg);
			expect(fromGlobal.config.memberExtensions).toEqual(["magpie", "custom-tool"]);

			// Project layer overrides global list.
			patchConfigFile(paths.config, { memberExtensions: ["*"] }, { clearWithNull: true });
			const overridden = loadConfigForHost(paths, globalCfg);
			expect(overridden.config.memberExtensions).toEqual(["*"]);

			// Project layer `null` clears inherited global allowlist back to default (undefined).
			patchConfigFile(paths.config, { memberExtensions: null }, { clearWithNull: true });
			const cleared = loadConfigForHost(paths, globalCfg);
			expect(cleared.config.memberExtensions).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("discovers global/project extensions for /ordon settings and parses memberExtensions CLI assignments", () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-settings-ext-"));
		try {
			clearProviderExtensionCache();
			const agentDir = join(dir, "agent");
			const extDir = join(agentDir, "extensions");
			mkdirSync(extDir, { recursive: true });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					packages: [
						"npm:@juicesharp/rpiv-ask-user-question@1.2.3",
						"git:https://github.com/org/my-git-ext.git",
						"/opt/billion-context",
					],
				}),
				"utf8",
			);
			writeFileSync(join(extDir, "magpie.ts"), `export default (pi) => { pi.registerProvider("m1", {}); };\n`, "utf8");
			writeFileSync(join(extDir, "context-loom.ts"), `export default (pi) => { pi.on("turn_end", () => {}); };\n`, "utf8");

			const discovered = discoverGlobalExtensionOptions(agentDir, undefined, isBiliPackageSource);
			expect(discovered).toEqual([
				{ name: "rpiv-ask-user-question", kind: "extension", source: "global" },
				{ name: "my-git-ext", kind: "extension", source: "global" },
				{ name: "billion-context", kind: "bili", source: "global" },
				{ name: "context-loom", kind: "extension", source: "global" },
				{ name: "magpie", kind: "provider", source: "global" },
			]);

			const setList = parseSettingCliAssignment("memberExtensions", "context-loom,my-ext", "en");
			expect(setList.ok).toBe(true);
			if (setList.ok) expect(setList.patch).toEqual({ memberExtensions: ["context-loom", "my-ext"] });

			const setAll = parseSettingCliAssignment("memberExtensions", "*", "en");
			expect(setAll.ok).toBe(true);
			if (setAll.ok) expect(setAll.patch).toEqual({ memberExtensions: ["*"] });

			const setClear = parseSettingCliAssignment("memberExtensions", "default", "en");
			expect(setClear.ok).toBe(true);
			if (setClear.ok) expect(setClear.patch).toEqual({ memberExtensions: null });

			const summary = formatSettingsSummary({ ...DEFAULT_CONFIG, memberExtensions: ["context-loom"] }, "/tmp/config.json");
			expect(summary).toContain("memberExtensions");
			expect(summary).toContain("context-loom");
		} finally {
			clearProviderExtensionCache();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
