/**
 * Static, fail-closed guard for the `with*Lock` synchronous-callback contract.
 *
 * The lock helpers unlock in `finally`, so an `async` callback (or a callback whose thenable is returned indirectly
 * through a function reference) would release the lock at the first `await`. `NotPromise` catches this at compile time,
 * but the real hazard the audit found is a *registered* file whitelist: it silently stopped covering new call sites and
 * a function reference (`src/workflow/report.ts:376` passes `write`) is invisible to a regex over inline literals.
 *
 * This scanner walks every `src/**\/*.ts` file with the TypeScript AST (comments and strings can never produce false
 * call sites), collects every call to a lock helper together with its callback argument, and resolves identifier
 * callbacks to their declaration in the *nearest enclosing scope* (local shadowing wins over module-level names)
 * before deciding whether the callback is asynchronous.
 *
 * Coverage is limited on purpose: direct helper calls, identifier aliases (`const l = withStateLock`), and property or
 * string-literal element access (`lockMod.withStateLock`, `lockMod["withStateLock"]`). Object-literal aliases
 * (`const locks = { s: withStateLock }; locks.s(...)`), higher-order wrappers (`wrap(withStateLock)`) and other callees
 * that never spell a helper name are *not* in this table and are not reported. Those shapes stay guarded by tsc's
 * `NotPromise` constraint instead (see `test/project/lock-notpromise-union.test.ts` and
 * `test/workflow/task-store-sync-mutate.test.ts`). A callee that does spell a helper name but cannot be resolved
 * statically is reported as suspicious (fail-closed) rather than skipped.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/** Lock helper name → index of the callback argument in the call expression. */
const LOCK_CALLBACK_ARGS: Readonly<Record<string, number>> = {
	withStateLock: 1,
	withPathLock: 2,
	withFileLock: 1,
	tryFileLock: 1,
	withWorktreeLockRegistry: 1,
};

const LOCK_HELPER_NAMES = new Set(Object.keys(LOCK_CALLBACK_ARGS));

/** The lock module itself only defines these helpers; its own comments mention them and must not be scanned as call sites. */
const LOCK_MODULE = "project/lock.ts";

export interface LockCallbackSite {
	/** Path relative to the scanned `src` directory. */
	file: string;
	/** 1-based source line of the helper call. */
	line: number;
	helper: string;
	/** Callback argument source text (truncated for messages). */
	callback: string;
	/** `undefined` when proven synchronous; otherwise the reason it is not (or cannot be proven). */
	problem?: string;
}

/** Recursively list every `.ts` file under `dir` (deterministic order so failures are stable). */
function listTsFiles(dir: string): string[] {
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	const files: string[] = [];
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...listTsFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
	}
	return files;
}

/** Whether a function-like node can return a thenable (async modifier or an explicit Promise return annotation). */
function functionProblem(node: ts.SignatureDeclaration & { modifiers?: ts.NodeArray<ts.ModifierLike> }, sf: ts.SourceFile): string | undefined {
	if (node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return "async callback";
	const returnType = node.type?.getText(sf);
	if (returnType && /^\s*(Promise|PromiseLike|Thenable)\b/.test(returnType)) return `callback returns ${returnType.trim()}`;
	return undefined;
}

/** Nodes that introduce a lexical scope: declarations inside them belong to that scope, not to its ancestors. */
function isScopeNode(node: ts.Node): boolean {
	return (
		ts.isSourceFile(node) ||
		ts.isBlock(node) ||
		ts.isModuleBlock(node) ||
		ts.isFunctionLike(node) ||
		ts.isClassDeclaration(node) ||
		ts.isClassExpression(node) ||
		ts.isCatchClause(node) ||
		ts.isForStatement(node) ||
		ts.isForOfStatement(node) ||
		ts.isForInStatement(node) ||
		ts.isCaseBlock(node)
	);
}

/** Search one scope's own declarations, pruning nested scopes (they resolve at their own layer) and the use subtree. */
function findInScope(scope: ts.Node, name: string, skip: ts.Node): ts.Node | undefined {
	let found: ts.Node | undefined;
	const search = (node: ts.Node): void => {
		if (found || node === skip) return;
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
		else if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
		else if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
		else if (ts.isImportSpecifier(node) && node.name.text === name) found = node;
		if (found) return;
		if (!ts.isSourceFile(node) && isScopeNode(node)) return;
		ts.forEachChild(node, search);
	};
	ts.forEachChild(scope, search);
	return found;
}

/** Find the declaration of `name` visible from `use`, walking the lexical scope chain from innermost to module level. */
function resolveDeclaration(name: string, use: ts.Node): ts.Node | undefined {
	let current: ts.Node | undefined = use.parent;
	while (current) {
		if (current !== use && isScopeNode(current)) {
			const found = findInScope(current, name, use);
			if (found) return found;
		}
		current = current.parent;
	}
	return undefined;
}

/** Property access / string-literal element access naming a lock helper directly (`lockMod.withStateLock`). */
function helperFromAccess(node: ts.Expression): string | undefined {
	if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && LOCK_HELPER_NAMES.has(node.name.text)) return node.name.text;
	if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression)) {
		return LOCK_HELPER_NAMES.has(node.argumentExpression.text) ? node.argumentExpression.text : undefined;
	}
	return undefined;
}

/** First lock helper name mentioned in an expression's source text (used only for the fail-closed suspicion check). */
function mentionedLockHelper(text: string): string | undefined {
	for (const name of LOCK_HELPER_NAMES) if (new RegExp(`\\b${name}\\b`).test(text)) return name;
	return undefined;
}

/** Either the resolved lock helper name, or a fail-closed suspicion when a helper is mentioned but not statically provable. */
interface CalleeResolution {
	helper?: string;
	suspicious?: string;
}

/** Resolve an expression that yields a (possible alias of a) lock helper, following `const alias = <helper>` chains. */
function resolveExpression(expression: ts.Expression | undefined, sf: ts.SourceFile, chain: ReadonlySet<string>): CalleeResolution {
	if (!expression) return {};
	if (ts.isParenthesizedExpression(expression)) return resolveExpression(expression.expression, sf, chain);
	const accessed = helperFromAccess(expression);
	if (accessed) return { helper: accessed };
	if (ts.isIdentifier(expression)) {
		if (LOCK_HELPER_NAMES.has(expression.text)) return { helper: expression.text };
		if (chain.has(expression.text)) return { suspicious: `alias cycle through \`${expression.text}\`` };
		const declaration = resolveDeclaration(expression.text, expression);
		if (declaration && ts.isVariableDeclaration(declaration)) {
			return resolveExpression(declaration.initializer, sf, new Set(chain).add(expression.text));
		}
		// Imported bindings, parameters and function declarations are not lock helpers we can prove: not a call site.
		return {};
	}
	const mention = mentionedLockHelper(expression.getText(sf));
	if (mention) {
		return { suspicious: `callee \`${expression.getText(sf).replace(/\s+/g, " ").slice(0, 80)}\` mentions \`${mention}\` but is not statically resolvable` };
	}
	return {};
}

/** Resolve a call expression's callee to the lock helper it invokes (directly, via alias, or via property access). */
function resolveCallee(callee: ts.Expression, sf: ts.SourceFile): CalleeResolution {
	return resolveExpression(callee, sf, new Set());
}

/** Prove a callback argument synchronous; every unresolved/rejected shape returns a problem string (fail-closed). */
function callbackProblem(callback: ts.Expression, sf: ts.SourceFile): string | undefined {
	if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) return functionProblem(callback, sf);
	if (!ts.isIdentifier(callback)) return `unrecognized callback form: ${callback.getText(sf).slice(0, 80)}`;

	const declaration = resolveDeclaration(callback.text, callback);
	if (!declaration) return `callback reference \`${callback.text}\` cannot be resolved in the same file`;
	if (ts.isParameter(declaration) || ts.isImportSpecifier(declaration)) {
		return `callback reference \`${callback.text}\` comes from ${ts.isParameter(declaration) ? "a parameter" : "an import"}; its sync-ness cannot be proven`;
	}
	if (ts.isFunctionDeclaration(declaration)) return functionProblem(declaration, sf);
	if (!ts.isVariableDeclaration(declaration)) return `callback reference \`${callback.text}\` has an unsupported declaration`;
	const annotation = declaration.type?.getText(sf);
	if (annotation && /^\s*(Promise|PromiseLike|Thenable)\b/.test(annotation)) return `callback reference \`${callback.text}\` is annotated ${annotation.trim()}`;
	const initializer = declaration.initializer;
	if (!initializer) return `callback reference \`${callback.text}\` has no initializer; its sync-ness cannot be proven`;
	if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) return functionProblem(initializer, sf);
	return `callback reference \`${callback.text}\` is initialized by a non-function expression; its sync-ness cannot be proven`;
}

/** Scan every source file under `srcDir` and report all lock-helper call sites with their callback verdict. */
export function scanLockCallbacks(srcDir: string): LockCallbackSite[] {
	const sites: LockCallbackSite[] = [];
	for (const file of listTsFiles(srcDir)) {
		const relativeFile = relative(srcDir, file).split("\\").join("/");
		if (relativeFile === LOCK_MODULE) continue;
		const source = readFileSync(file, "utf8");
		const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node)) {
				const resolution = resolveCallee(node.expression, sf);
				const helper = resolution.helper;
				const suspicious = resolution.suspicious;
				if (suspicious !== undefined) {
					// Fail-closed: a callee that mentions a lock helper but cannot be resolved statically is red.
					sites.push({
						file: relativeFile,
						line: sf.getLineAndCharacterOfPosition(node.expression.getStart(sf)).line + 1,
						helper: "<unresolved>",
						callback: node.expression.getText(sf).replace(/\s+/g, " ").slice(0, 120),
						problem: suspicious,
					});
				} else if (helper !== undefined) {
					const callbackIndex = LOCK_CALLBACK_ARGS[helper];
					const callback = callbackIndex === undefined ? undefined : node.arguments[callbackIndex];
					if (!callback) {
						// A lock call whose callback argument is missing is itself a hard failure: never let it slip through.
						sites.push({ file: relativeFile, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, helper, callback: "<missing>", problem: "lock call has no callback argument at the expected position" });
					} else {
						sites.push({
							file: relativeFile,
							line: sf.getLineAndCharacterOfPosition(callback.getStart(sf)).line + 1,
							helper,
							callback: callback.getText(sf).replace(/\s+/g, " ").slice(0, 120),
							problem: callbackProblem(callback, sf),
						});
					}
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
	}
	return sites;
}
