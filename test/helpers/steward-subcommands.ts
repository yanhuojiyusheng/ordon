/**
 * Fail-closed extraction of the `/steward` subcommand registry from `src/extension/steward.ts`.
 *
 * The old gates regex-scraped a code block: when the pattern stopped matching, the extracted block was empty and
 * `[...empty]` produced zero entries, so every downstream assertion vacuously passed (`missing = []`). This helper:
 * - parses with the TypeScript AST (a rename/reformat of the constant cannot silently degrade the extraction), and
 * - throws a descriptive error when the declaration, the `new Set([...])` shape, or the literal list is missing,
 *   so a broken extraction turns the test red instead of green.
 *
 * The returned list is the single runtime source for the README gate and the bilingual gate, so a newly registered
 * subcommand is automatically covered by both.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/** The current registry size (28 at HEAD): extraction must never silently shrink it. */
export const MIN_SUBCOMMANDS = 28;

/** Read `src/extension/steward.ts` and return the literal entries of `const SUBCOMMANDS = new Set([...])`. */
export function readStewardSubcommands(srcDir: string): string[] {
	const file = join(srcDir, "extension", "steward.ts");
	const source = readFileSync(file, "utf8");
	const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

	let entries: string[] | undefined;
	const visit = (node: ts.Node): void => {
		if (
			entries === undefined &&
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === "SUBCOMMANDS" &&
			node.initializer &&
			ts.isNewExpression(node.initializer) &&
			ts.isIdentifier(node.initializer.expression) &&
			node.initializer.expression.text === "Set" &&
			node.initializer.arguments?.length === 1 &&
			ts.isArrayLiteralExpression(node.initializer.arguments[0]!)
		) {
			entries = node.initializer.arguments[0]!.elements.map((element) => {
				if (!ts.isStringLiteral(element)) {
					throw new Error(`SUBCOMMANDS contains a non-string entry: ${element.getText(sf)}`);
				}
				return element.text;
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);

	if (entries === undefined) {
		throw new Error("cannot extract `const SUBCOMMANDS = new Set([...])` from src/extension/steward.ts: the gate must fail closed instead of passing with an empty list");
	}
	const list = entries;
	if (list.length < MIN_SUBCOMMANDS) {
		throw new Error(`SUBCOMMANDS extraction returned only ${list.length} entries (< ${MIN_SUBCOMMANDS}); the registry must not silently shrink: ${list.join(", ")}`);
	}
	const duplicate = list.find((entry, index) => list.indexOf(entry) !== index);
	if (duplicate !== undefined) {
		throw new Error(`SUBCOMMANDS contains the duplicate entry ${JSON.stringify(duplicate)}; a duplicated command would silently shrink the visible registry`);
	}
	return list;
}
