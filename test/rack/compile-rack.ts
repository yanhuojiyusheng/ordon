import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * 按需把 `src/` 用 tsc 编到 `targetDir`，产出与旧构建缓存同构的编译版 rack。
 *
 * 旧域 `rack-routing.mjs` 的「编译版 rack 在发行版 Node 上仍能 hello」用例直接用了 runner 的
 * 构建缓存；Vitest 里没有构建缓存，这里现场编译一份：`tsc --outDir targetDir` 之后补上
 * `src/prompts/*.md` 与 node_modules 链接（rack 运行时要读提示词与依赖）。
 */
export function compileRackInto(targetDir: string, projectRoot: string): void {
	execFileSync(
		join(projectRoot, "node_modules/.bin/tsc"),
		["--noEmit", "false", "--outDir", targetDir, "--declaration", "false", "--sourceMap", "false"],
		{ cwd: projectRoot, stdio: "ignore" },
	);
	const promptsSrc = join(projectRoot, "src/prompts");
	for (const name of readdirSync(promptsSrc)) {
		if (name.endsWith(".md") && name !== "AGENTS.md") cpSync(join(promptsSrc, name), join(targetDir, "prompts", name));
	}
	symlinkSync(join(projectRoot, "node_modules"), join(targetDir, "node_modules"), "dir");
}
