/**
 * Git repository redirect environment variables inherited from a host process must never leak into
 * Ordon's own git subprocesses: `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` would silently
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
 * strips untrusted inherited `GIT_*` redirect/config vars, then injects `core.fsmonitor=false`,
 * `core.hooksPath=/dev/null`, and `maintenance.autoDetach=false` / `gc.autoDetach=false` via
 * `GIT_CONFIG_COUNT` so hook/fsmonitor code execution is neutralized and automated commits/merges
 * never fork detached background `git maintenance`/`gc` daemons (which pile up as PID-1 zombies
 * inside containers/sandboxes and contend with concurrent worktree cleanup) without shifting `argv[1]`.
 */
export function safeHostGitEnv(base: NodeJS.ProcessEnv = process.env, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return sanitizedGitEnv(base, {
		GIT_CONFIG_COUNT: "4",
		GIT_CONFIG_KEY_0: "core.fsmonitor",
		GIT_CONFIG_VALUE_0: "false",
		GIT_CONFIG_KEY_1: "core.hooksPath",
		GIT_CONFIG_VALUE_1: "/dev/null",
		GIT_CONFIG_KEY_2: "maintenance.autoDetach",
		GIT_CONFIG_VALUE_2: "false",
		GIT_CONFIG_KEY_3: "gc.autoDetach",
		GIT_CONFIG_VALUE_3: "false",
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

/**
 * Host session-level LLM compression/proxy variables (`billion-context` / `bili`) that must never
 * leak into external `{ run }` acceptance gates or `bg_task` test/build subprocesses, where they can
 * intercept child `fetch`/`WebSocket` calls or fail with `EROFS` writing `~/.local/state/billion-context/bili.log`
 * inside read-only sandboxes.
 */
const SESSION_PROXY_ENV_KEYS = [
	"BILLION_CONTEXT_PROXY",
	"BILLION_CONTEXT_ATTACH",
	"BILI_PROVIDER_REWRITES",
] as const;

export function sanitizedSubprocessEnv(
	base: NodeJS.ProcessEnv = process.env,
	extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const env = sanitizedGitEnv(base);
	for (const key of SESSION_PROXY_ENV_KEYS) delete env[key];
	env.BILLION_CONTEXT_PLUGIN = "0";
	env.BILI_NATIVE_PI = "0";
	if (extra) Object.assign(env, extra);
	return env;
}
