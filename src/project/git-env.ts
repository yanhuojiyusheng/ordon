/**
 * Git repository redirect environment variables inherited from a host process must never leak into
 * Steward's own git subprocesses: `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` would silently
 * retarget add/commit/worktree operations at another repository.
 */
export const GIT_REDIRECT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_NAMESPACE",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_COUNT",
] as const;

/**
 * Sanitized Git environment for host-side `git` operations targeting member worktrees:
 * strips untrusted inherited `GIT_*` redirect/config vars, then injects `core.fsmonitor=false`
 * and `core.hooksPath=/dev/null` via `GIT_CONFIG_COUNT` so hook/fsmonitor code execution is
 * neutralized without shifting `argv[1]` (which keeps subcommand-matching wrappers/probes intact).
 */
export function safeHostGitEnv(base: NodeJS.ProcessEnv = process.env, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return sanitizedGitEnv(base, {
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "core.fsmonitor",
		GIT_CONFIG_VALUE_0: "false",
		GIT_CONFIG_KEY_1: "core.hooksPath",
		GIT_CONFIG_VALUE_1: "/dev/null",
		...extra,
	});
}

export function sanitizedGitEnv(base: NodeJS.ProcessEnv = process.env, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	for (const key of GIT_REDIRECT_ENV_KEYS) delete env[key];
	for (const key of Object.keys(env)) {
		if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
	}
	if (extra) Object.assign(env, extra);
	return env;
}
