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
 * Mandatory host-side `git` flags that neutralize repository/worktree hook and fsmonitor code
 * execution (`core.fsmonitor`, `core.hooksPath`) whenever Steward inspects or commits a member worktree.
 */
export const SAFE_HOST_GIT_CONFIG_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"] as const;

export function sanitizedGitEnv(base: NodeJS.ProcessEnv = process.env, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	for (const key of GIT_REDIRECT_ENV_KEYS) delete env[key];
	for (const key of Object.keys(env)) {
		if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
	}
	if (extra) Object.assign(env, extra);
	return env;
}
