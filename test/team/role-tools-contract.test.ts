import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { docToolsOfRow, roleRowOf } from "../../scripts/check-docs-lib.mjs";
import { ROLE_TOOLS } from "../../src/rack/rack-protocol.ts";

type DocRole = "manager" | "worker" | "reviewer" | "explorer";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Parse the tool cell of a doc's role row (shared with check:docs to support both compact and backtick-formatted tables). */
const docToolsOf = (doc: string, role: DocRole): Set<string> => {
	const row = roleRowOf(readFileSync(join(root, doc), "utf8"), role);
	expect(row, `${doc} must keep a ${role} role-tool row`).toBeTruthy();
	return docToolsOfRow(row);
};

describe("role tool contract", () => {
	// Bidirectional exactness: docs must list precisely what ROLE_TOOLS withholds/provides, so a stale extra
	// entry (e.g. worktree on worker, board on reviewer) fails just as loudly as a missing one.
	const docs = ["README.md", "docs/DESIGN.md"];
	const roles: DocRole[] = ["manager", "worker", "reviewer", "explorer"];
	for (const doc of docs) {
		for (const role of roles) {
			it(`${doc}: the ${role} role-tool row exactly matches ROLE_TOOLS.${role}`, () => {
				const documented = docToolsOf(doc, role);
				const code = new Set(ROLE_TOOLS[role]);
				const missing = [...code].filter((tool) => !documented.has(tool));
				const extra = [...documented].filter((tool) => !code.has(tool));
				expect(missing, `${doc} is missing ${missing.join(", ")} for ${role}`).toEqual([]);
				expect(extra, `${doc} lists tools absent from ROLE_TOOLS for ${role}: ${extra.join(", ")}`).toEqual([]);
			});
		}
	}
});
