/**
 * Bidirectional code <-> documentation contract & auto-sync suite.
 *
 * - Normal runs (`pnpm check` / `pnpm unit`): strictly read-only; fails if any of the four in-place
 *   auto-generated blocks (`COMMANDS`, `ROLES`, `TOOLS`, `CONFIG`) in `README.md` or `README.zh-CN.md`
 *   drift from live TypeScript exports (run `pnpm docs:sync` to refresh).
 * - Sync runs (`PI_DOCS_SYNC_WRITE=1` via `pnpm docs:sync`): atomically updates all four in-place
 *   blocks in both bilingual READMEs and verifies every bidirectional invariant.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	AUTO_DOC_BLOCKS,
	autoBlockEnd,
	autoBlockStart,
	collectLiveToolSpecs,
	syncAllAutoDocBlocks,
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

function sliceAutoBlock(markdown: string, kind: (typeof AUTO_DOC_BLOCKS)[number]): string {
	const start = autoBlockStart(kind);
	const end = autoBlockEnd(kind);
	const s = markdown.indexOf(start);
	const e = markdown.indexOf(end);
	if (s < 0 || e < 0 || e < s) return "";
	return markdown.slice(s, e + end.length);
}

describe("bidirectional code <-> docs single-source-of-truth contract", () => {
	const targets = [
		{ file: "README.md", lang: "en" as const },
		{ file: "README.zh-CN.md", lang: "zh" as const },
	] as const;

	it("keeps all four in-place bilingual README blocks (COMMANDS, ROLES, TOOLS, CONFIG) in exact sync with live source exports", () => {
		const pkg = readPkgMeta();
		for (const { file, lang } of targets) {
			const absPath = join(root, file);
			const current = readFileSync(absPath, "utf8");
			const synced = syncAllAutoDocBlocks(current, lang, pkg);
			expect(
				synced.ok,
				`${file} is missing auto-generated block markers for ${synced.ok ? "" : synced.missingKind}`,
			).toBe(true);
			if (!synced.ok) continue;

			if (writeMode && synced.text !== current) {
				writeFileSync(absPath, synced.text, "utf8");
			}

			const actual = readFileSync(absPath, "utf8");
			expect(
				actual,
				`${file} auto-generated blocks are out of sync with live code; run "pnpm docs:sync" to update them.`,
			).toBe(synced.text);
		}
	});

	it("forward coverage: every live tool, parameter, enum, role, subcommand, and config default appears once in its dedicated README block", () => {
		const liveTools = collectLiveToolSpecs();
		const liveSubcommands = listPrimarySubcommands("en").map((s) => s.name);
		const configKeys = Object.keys(DEFAULT_CONFIG);

		for (const { file } of targets) {
			const text = readFileSync(join(root, file), "utf8");
			const commandsBlock = sliceAutoBlock(text, "COMMANDS");
			const rolesBlock = sliceAutoBlock(text, "ROLES");
			const toolsBlock = sliceAutoBlock(text, "TOOLS");
			const configBlock = sliceAutoBlock(text, "CONFIG");

			for (const tool of liveTools) {
				expect(toolsBlock, `${file} TOOLS block missing tool "${tool.name}"`).toContain(`\`${tool.name}(`);
				for (const param of tool.params) {
					expect(toolsBlock, `${file} TOOLS block missing parameter "${tool.name}.${param.name}"`).toContain(param.name);
					for (const val of param.enumValues ?? []) {
						expect(toolsBlock, `${file} TOOLS block missing enum "${tool.name}.${param.name}=${val}"`).toContain(
							`\`${val}\``,
						);
					}
				}
			}

			for (const role of Object.keys(ROLE_TOOLS) as Array<keyof typeof ROLE_TOOLS>) {
				expect(rolesBlock, `${file} ROLES block missing role "${role}"`).toContain(`**${role}**`);
			}

			for (const sub of liveSubcommands) {
				expect(commandsBlock, `${file} COMMANDS block missing /steward subcommand "${sub}"`).toContain(
					`\`/steward ${sub}\``,
				);
			}

			for (const key of configKeys) {
				expect(configBlock, `${file} CONFIG block missing DEFAULT_CONFIG key "${key}"`).toContain(`\`${key}\``);
			}
		}
	});

	it("reverse anti-zombie check: docs/ holds only DESIGN.md, all local doc links resolve, and no retired v1 tools reappear", () => {
		const docsFiles = readdirSync(join(root, "docs"))
			.filter((name) => name.endsWith(".md"))
			.sort();
		expect(
			docsFiles,
			"docs/ must converge to the single architecture document DESIGN.md (TASK-MODEL.md, VIEW.md, and REVIEW-RESOLUTION.md are retired).",
		).toEqual(["DESIGN.md"]);

		const markdownDocs = ["README.md", "README.zh-CN.md", "docs/DESIGN.md", "AGENTS.md"];
		for (const relDoc of markdownDocs) {
			const absDoc = join(root, relDoc);
			const content = readFileSync(absDoc, "utf8");
			for (const retired of ["REVIEW-RESOLUTION.md", "TASK-MODEL.md", "VIEW.md"]) {
				expect(content, `${relDoc} must not link retired ${retired}`).not.toContain(`(${retired})`);
				expect(content, `${relDoc} must not link retired docs/${retired}`).not.toContain(`(docs/${retired})`);
			}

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
