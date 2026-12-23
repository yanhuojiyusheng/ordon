/**
 * Bidirectional code <-> documentation contract & auto-sync suite.
 *
 * - Normal runs (`pnpm check` / `pnpm unit`): strictly read-only; fails if `README.md` or
 *   `README.zh-CN.md` auto-generated reference blocks drift from live TypeScript schemas,
 *   `ROLE_TOOLS`, `command-help.ts`, or `DEFAULT_CONFIG` (run `pnpm docs:sync` to refresh).
 * - Sync runs (`PI_DOCS_SYNC_WRITE=1` via `pnpm docs:sync`): atomically updates the marked
 *   reference blocks in both bilingual READMEs and verifies every bidirectional invariant.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	AUTO_REFERENCE_END,
	AUTO_REFERENCE_START,
	collectLiveToolSpecs,
	renderReadmeReference,
	replaceAutoReferenceBlock,
} from "../../src/docs/reference-renderer.js";
import { listPrimarySubcommands } from "../../src/extension/command-help.js";
import { ROLE_TOOLS } from "../../src/rack/rack-protocol.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const writeMode = process.env.PI_DOCS_SYNC_WRITE === "1";

function readPkgMeta(): { version: string; nodeEngine: string } {
	const raw = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		version?: string;
		engines?: { node?: string };
	};
	return {
		version: raw.version ?? "0.0.0",
		nodeEngine: raw.engines?.node ?? ">=22.19.0",
	};
}

describe("bidirectional code <-> docs single-source-of-truth contract", () => {
	const targets = [
		{ file: "README.md", lang: "en" as const },
		{ file: "README.zh-CN.md", lang: "zh" as const },
	] as const;

	it("keeps bilingual README auto-generated reference blocks in exact sync with live source exports", () => {
		const pkg = readPkgMeta();
		for (const { file, lang } of targets) {
			const absPath = join(root, file);
			const current = readFileSync(absPath, "utf8");
			expect(current, `${file} must contain ${AUTO_REFERENCE_START}`).toContain(AUTO_REFERENCE_START);
			expect(current, `${file} must contain ${AUTO_REFERENCE_END}`).toContain(AUTO_REFERENCE_END);

			const rendered = renderReadmeReference(lang, pkg);
			const updated = replaceAutoReferenceBlock(current, rendered);
			expect(updated, `${file} reference markers must be well-formed`).toBeDefined();

			if (writeMode && updated && updated !== current) {
				writeFileSync(absPath, updated, "utf8");
			}

			const actual = readFileSync(absPath, "utf8");
			expect(
				actual,
				`${file} auto-generated reference block is out of sync with live code; run "pnpm docs:sync" to update it.`,
			).toBe(updated);
		}
	});

	it("forward coverage: every live tool, key parameter/enum, role, subcommand, and config default appears in both READMEs", () => {
		const liveTools = collectLiveToolSpecs();
		const liveSubcommands = listPrimarySubcommands("en").map((s) => s.name);
		const configKeys = Object.keys(DEFAULT_CONFIG);

		for (const { file } of targets) {
			const text = readFileSync(join(root, file), "utf8");
			const start = text.indexOf(AUTO_REFERENCE_START);
			const end = text.indexOf(AUTO_REFERENCE_END);
			const refBlock = text.slice(start, end + AUTO_REFERENCE_END.length);

			for (const tool of liveTools) {
				expect(refBlock, `${file} reference block missing tool "${tool.name}"`).toContain(`\`${tool.name}(`);
				for (const param of tool.params) {
					expect(refBlock, `${file} reference block missing parameter "${tool.name}.${param.name}"`).toContain(param.name);
					for (const val of param.enumValues ?? []) {
						expect(refBlock, `${file} reference block missing enum "${tool.name}.${param.name}=${val}"`).toContain(
							`\`${val}\``,
						);
					}
				}
			}

			for (const role of Object.keys(ROLE_TOOLS) as Array<keyof typeof ROLE_TOOLS>) {
				expect(refBlock, `${file} reference block missing role "${role}"`).toContain(`\`${role}\``);
			}

			for (const sub of liveSubcommands) {
				expect(refBlock, `${file} reference block missing /steward subcommand "${sub}"`).toContain(`\`/steward ${sub}\``);
			}

			for (const key of configKeys) {
				expect(refBlock, `${file} reference block missing DEFAULT_CONFIG key "${key}"`).toContain(`\`${key}\``);
			}
		}
	});

	it("reverse anti-zombie check: no broken doc links, no retired REVIEW-RESOLUTION.md, and no retired v1 tool names", () => {
		expect(
			existsSync(join(root, "docs/REVIEW-RESOLUTION.md")),
			"Historical docs/REVIEW-RESOLUTION.md has been retired; keep invariants in Vitest tests instead.",
		).toBe(false);

		const markdownDocs = ["README.md", "README.zh-CN.md", "docs/DESIGN.md", "AGENTS.md"];
		for (const relDoc of markdownDocs) {
			const absDoc = join(root, relDoc);
			const content = readFileSync(absDoc, "utf8");
			expect(content, `${relDoc} must not link retired REVIEW-RESOLUTION.md`).not.toContain("REVIEW-RESOLUTION.md");

			// Every relative markdown link to a local .md file must resolve to a real file on disk.
			for (const match of content.matchAll(/\[[^\]]+\]\(([^)#\s]+\.md)(?:#[^)\s]+)?\)/g)) {
				const target = match[1]!;
				if (/^https?:\/\//i.test(target)) continue;
				const resolved = resolve(dirname(absDoc), target);
				expect(existsSync(resolved), `${relDoc} links missing local doc "${target}"`).toBe(true);
			}
		}

		// Retired v1 tool names must not reappear in user docs or model prompts.
		const retiredToolsRe = /`(?:create_task|update_task|finish_task|get_task|rework_task|delegate)\s*\(/;
		const promptFiles = readdirSync(join(root, "src/prompts"))
			.filter((f) => f.endsWith(".md"))
			.map((f) => join("src/prompts", f));
		for (const rel of ["README.md", "README.zh-CN.md", "docs/DESIGN.md", ...promptFiles]) {
			const content = readFileSync(join(root, rel), "utf8");
			expect(content, `${rel} references retired v1 tool signature`).not.toMatch(retiredToolsRe);
		}
	});
});
