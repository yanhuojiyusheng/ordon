/**
 * Source direct-run gate (`pnpm check:strip-types`).
 *
 * Keeps an explicit static warm-up list of every module in `src/rack/rack.ts`'s relative `.ts`
 * value-import closure (verified for bidirectional set equality by `scripts/check-docs.mjs` and
 * `test/rack/strip-types-import-graph.test.ts`) and loads each module under `--experimental-strip-types`.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STRIP_TYPES_MODULES = [
	"src/extension/retention.ts",
	"src/i18n/index.ts",
	"src/project/atomic-file.ts",
	"src/project/crash-log.ts",
	"src/project/lock.ts",
	"src/rack/bounded-close.ts",
	"src/rack/member-cwd.ts",
	"src/rack/member-tasks.ts",
	"src/rack/model-cost.ts",
	"src/rack/model-spec.ts",
	"src/rack/rack-protocol.ts",
	"src/rack/trace-extract.ts",
	"src/rack/worktree-guard.ts",
	"src/team/types.ts",
	"src/tools/card-lang.ts",
	"src/tools/create-task-schema.ts",
	"src/tools/member/bg-task.ts",
	"src/tools/member/board.ts",
	"src/tools/member/create-task.ts",
	"src/tools/member/deliver.ts",
	"src/tools/member/dept.ts",
	"src/tools/member/finish-task.ts",
	"src/tools/member/fire.ts",
	"src/tools/member/get-task.ts",
	"src/tools/member/hire.ts",
	"src/tools/member/index.ts",
	"src/tools/member/note.ts",
	"src/tools/member/plan.ts",
	"src/tools/member/pool.ts",
	"src/tools/member/report.ts",
	"src/tools/member/request.ts",
	"src/tools/member/rework-task.ts",
	"src/tools/member/talk.ts",
	"src/tools/member/update-task.ts",
	"src/tools/member/workflow.ts",
	"src/tools/member/worktree.ts",
	"src/tools/pool-schema.ts",
	"src/tools/wait.ts",
	"src/tools/workflow-schema.ts",
	"src/workflow/acceptance.ts",
	"src/workflow/board-edit.ts",
	"src/workflow/brief.ts",
	"src/workflow/clone-seed.ts",
	"src/workflow/deliverable.ts",
	"src/workflow/git-push-guard.ts",
	"src/workflow/graph-model.ts",
	"src/workflow/graph-render.ts",
	"src/workflow/member-profile.ts",
	"src/workflow/readonly.ts",
	"src/workflow/report.ts",
	"src/workflow/shell-lex.ts",
	"src/workflow/task-deps.ts",
	"src/workflow/task-plan.ts",
	"src/workflow/verification.ts",
	"src/workflow/wait-barrier.ts",
	"src/rack/rack.ts",
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	for (const mod of STRIP_TYPES_MODULES) {
		await import(pathToFileURL(resolve(root, mod)).href);
	}
	process.exit(0);
}
