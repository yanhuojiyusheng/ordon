import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

/**
 * Compile `src/` into `targetDir` with tsc on demand, producing a compiled rack isomorphic to the old build cache.
 *
 * The old domain's `rack-routing.mjs` case "the compiled rack still says hello on a distribution Node" used the runner's
 * build cache directly; Vitest has no build cache, so one is compiled here on the spot: `tsc` (rack entry only), then
 * `src/prompts/*.md` and a node_modules link are added (the rack reads prompts and dependencies at run time).
 *
 * Under a full 12-fork run the machine is saturated, so compiling the whole `src/` tree (~11s alone, far more under load)
 * made this case exceed its 60s budget. Two changes keep the real compile-and-run verification intact while shrinking that:
 * - only the rack entry graph is emitted (a generated tsconfig includes `src/rack/rack.ts`; tsc follows its imports), not
 *   every unrelated module of `src/`;
 * - the emitted artifact is cached across processes/runs under a content fingerprint (every TypeScript file under src/, the tsconfig and
 *   version), guarded by a cross-process lock, so concurrent forks and later runs copy a finished build instead of re-running tsc.
 */
export function compileRackInto(targetDir: string, projectRoot: string): void {
	const cacheDir = attachBuildCache(projectRoot);
	if (cacheDir !== undefined) {
		cpSync(cacheDir, targetDir, { recursive: true });
	} else {
		// The lock was held longer than we can afford to wait: build a private copy rather than blocking the case further.
		emitRackBuild(targetDir, projectRoot);
	}
	const promptsSrc = join(projectRoot, "src/prompts");
	for (const name of readdirSync(promptsSrc)) {
		if (name.endsWith(".md") && name !== "AGENTS.md") cpSync(join(promptsSrc, name), join(targetDir, "prompts", name));
	}
	const link = join(targetDir, "node_modules");
	if (existsSync(link)) rmSync(link, { recursive: true, force: true });
	symlinkSync(join(projectRoot, "node_modules"), link, "dir");
}

/** Build lock wait budget: a cached build is copied at once, so waiting is only worth it while another process's tsc runs. */
const LOCK_WAIT_MS = 30_000;
/** A lock older than this was left behind by a crashed process and may be broken. */
const STALE_LOCK_MS = 120_000;
const CACHE_VERSION = "v1";

/**
 * Return the path of a finished cached rack build for this exact source state, building it if needed.
 * `undefined` means the cache could not be waited for; the caller compiles privately instead.
 */
function attachBuildCache(projectRoot: string): string | undefined {
	const fingerprint = sourceFingerprint(projectRoot);
	const cacheRoot = join(tmpdir(), `pi-steward-rack-build-${CACHE_VERSION}`);
	const cachePath = join(cacheRoot, fingerprint);
	if (existsSync(join(cachePath, "rack", "rack.js"))) return cachePath;

	mkdirSync(cacheRoot, { recursive: true });
	const lockPath = `${cachePath}.lock`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	while (true) {
		if (existsSync(join(cachePath, "rack", "rack.js"))) return cachePath;
		try {
			mkdirSync(lockPath);
			break;
		} catch {
			// Another process owns the build: either wait for its artifact or break a stale lock.
			if (isStale(lockPath)) {
				rmSync(lockPath, { recursive: true, force: true });
				continue;
			}
			if (Date.now() >= deadline) return undefined;
			sleepSync(200);
		}
	}
	try {
		if (!existsSync(join(cachePath, "rack", "rack.js"))) {
			const staging = mkdtempSync(join(tmpdir(), "pi-steward-rack-emit-"));
			try {
				emitRackBuild(staging, projectRoot);
				try {
					renameSync(staging, cachePath);
				} catch {
					// A parallel build won the race between our check and rename; its artifact is equivalent.
					rmSync(staging, { recursive: true, force: true });
				}
			} catch (err) {
				rmSync(staging, { recursive: true, force: true });
				throw err;
			}
		}
	} finally {
		rmSync(lockPath, { recursive: true, force: true });
	}
	// Another process may have broken our stale-looking lock and won the build; either way a finished cache is usable.
	return existsSync(join(cachePath, "rack", "rack.js")) ? cachePath : undefined;
}

/** Content fingerprint covering everything tsc output depends on: source files, compiler config and the pinned TypeScript version. */
function sourceFingerprint(projectRoot: string): string {
	const hash = createHash("sha256");
	for (const file of ["tsconfig.json", "package.json"]) hash.update(readFileSync(join(projectRoot, file), "utf8")).update("\0");
	const files = listTypeScriptFiles(join(projectRoot, "src")).sort();
	for (const file of files) {
		hash.update(relative(projectRoot, file).split(sep).join("/")).update("\0");
		hash.update(readFileSync(file)).update("\0");
	}
	return hash.digest("hex");
}

function listTypeScriptFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) listTypeScriptFiles(path, out);
		else if (entry.name.endsWith(".ts")) out.push(path);
	}
	return out;
}

/**
 * Emit the rack entry graph into `outDir`. A generated tsconfig replaces the project-wide `include` with the single rack
 * entry; tsc still emits every transitively imported module, so `rack.js` runs exactly as the real build does.
 */
function emitRackBuild(outDir: string, projectRoot: string): void {
	const configPath = join(outDir, "tsconfig.rack-emit.json");
	writeFileSync(
		configPath,
		`${JSON.stringify(
			{
				extends: join(projectRoot, "tsconfig.json").split(sep).join("/"),
				compilerOptions: { noEmit: false, outDir: outDir.split(sep).join("/"), declaration: false, sourceMap: false },
				include: [join(projectRoot, "src/rack/rack.ts").split(sep).join("/")],
			},
			null,
			"\t",
		)}\n`,
	);
	execFileSync(join(projectRoot, "node_modules/.bin/tsc"), ["-p", configPath], { cwd: projectRoot, stdio: "ignore" });
	rmSync(configPath, { force: true });
}

function isStale(lockPath: string): boolean {
	try {
		return Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS;
	} catch {
		return false;
	}
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
