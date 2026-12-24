/**
 * Source direct-run gate (`pnpm check:strip-types`).
 *
 * Keeps an explicit static warm-up list of every module in `src/rack/rack.ts`'s relative `.ts`
 * value-import closure (verified for bidirectional set equality by `scripts/check-docs.mjs` and
 * `test/rack/strip-types-import-graph.test.ts`) and loads each module under `--experimental-strip-types`.
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STRIP_TYPES_MODULES = [
	"src/extension/retention.ts",
	"src/i18n/index.ts",
	"src/project/atomic-file.ts",
	"src/project/crash-log.ts",
	"src/project/git-env.ts",
	"src/project/lock.ts",
	"src/project/paths.ts",
	"src/project/state-paths.ts",
	"src/project/tmp-owner.ts",
	"src/rack/bounded-close.ts",
	"src/rack/guard/cross-worktree-guard.ts",
	"src/rack/guard/exec-policy.ts",
	"src/rack/guard/git-mutate-guard.ts",
	"src/rack/guard/index.ts",
	"src/rack/guard/path-policy.ts",
	"src/rack/guard/reasons.ts",
	"src/rack/guard/script-parse.ts",
	"src/rack/guard/shell-scan.ts",
	"src/rack/guard/tool-guard.ts",
	"src/rack/member-cwd.ts",
	"src/rack/member-tasks.ts",
	"src/rack/model-cost.ts",
	"src/rack/model-spec.ts",
	"src/rack/rack-protocol.ts",
	"src/rack/trace-extract.ts",
	"src/rack/worktree-guard.ts",
	"src/team/department.ts",
	"src/team/dept-tree.ts",
	"src/team/pool.ts",
	"src/team/team.ts",
	"src/team/types.ts",
	"src/tools/card-lang.ts",
	"src/tools/hire-schema.ts",
	"src/tools/member/bg-task.ts",
	"src/tools/member/board.ts",
	"src/tools/member/create-wf.ts",
	"src/tools/member/deliver.ts",
	"src/tools/member/dept.ts",
	"src/tools/member/finish-wf.ts",
	"src/tools/member/fire.ts",
	"src/tools/member/get-wf.ts",
	"src/tools/member/hire.ts",
	"src/tools/member/index.ts",
	"src/tools/member/note.ts",
	"src/tools/member/plan.ts",
	"src/tools/member/pool.ts",
	"src/tools/member/report.ts",
	"src/tools/member/request.ts",
	"src/tools/member/talk.ts",
	"src/tools/member/update-wf.ts",
	"src/tools/member/worktree.ts",
	"src/tools/org-tool-schemas.ts",
	"src/tools/pool-schema.ts",
	"src/tools/wait.ts",
	"src/tools/wf-schema.ts",
	"src/workflow/board-edit.ts",
	"src/workflow/brief.ts",
	"src/workflow/clone-seed.ts",
	"src/workflow/deliverable.ts",
	"src/workflow/dept-unit-inspect.ts",
	"src/workflow/git-push-guard.ts",
	"src/workflow/graph-model.ts",
	"src/workflow/graph-render.ts",
	"src/workflow/integration-drift.ts",
	"src/workflow/member-profile.ts",
	"src/workflow/readonly.ts",
	"src/workflow/report.ts",
	"src/workflow/safe-read-file.ts",
	"src/workflow/settlement-summary.ts",
	"src/workflow/shell-lex.ts",
	"src/workflow/task-deps.ts",
	"src/workflow/task-plan.ts",
	"src/workflow/verification.ts",
	"src/workflow/wait-barrier.ts",
	"src/workflow/wf-changes.ts",
	"src/workflow/wf-query-core.ts",
	"src/workflow/wf-read-model.ts",
	"src/workflow/wf-snapshot.ts",
	"src/workflow/worktree-fingerprint.ts",
	"src/workflow/worktree-git-state.ts",
	"src/workflow/worktree-integration-preview.ts",
	"src/rack/rack.ts",
];

const selfPath = fileURLToPath(import.meta.url);
const root = resolve(dirname(selfPath), "..");
const entry = process.argv[1];

// `import.meta.main` is Node's own verdict (symlink-aware); older runtimes fall back to canonical real paths, and
// the `existsSync` guard keeps a virtual/missing `argv[1]` from throwing ENOENT on import.
if (import.meta.main ?? (Boolean(entry) && existsSync(entry) && realpathSync(entry) === selfPath)) {
	for (const mod of STRIP_TYPES_MODULES) {
		await import(pathToFileURL(resolve(root, mod)).href);
	}
	process.exit(0);
}
