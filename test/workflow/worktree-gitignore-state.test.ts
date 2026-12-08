import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo } from "./_worktree-fixture.ts";

/**
 * 仓库 `.gitignore` 忽略 `.pi/`（本仓就是）时，隔离 worktree 里跑测试/写 tmp 产物会留下
 * `.pi/steward/**`。合并时必须照旧把状态目录排除在提交外，**且不能因为「显式点名了被忽略的路径」**
 * 让 `git add -A` 报 `The following paths are ignored by one of your .gitignore files: .pi` 而整次合并失败。
 */
it("worktree：.gitignore 忽略 .pi/ 且隔离目录内有 .pi/steward 状态文件时，mergeWorktree 仍能提交并排除状态", async () => {
	const dir = freshRepo("wt-gitignore-pi");
	let runtime: StewardRuntime | undefined;
	try {
		writeFileSync(join(dir, ".gitignore"), ".pi/\nnode_modules/\n");
		// 顶层状态文件即使被 .gitignore 忽略，也可能是历史上 force-add 过的 tracked 文件。
		mkdirSync(join(dir, ".pi", "steward"), { recursive: true });
		writeFileSync(join(dir, ".pi", "steward", "team.json"), '{"revision":1}\n');
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["add", "-f", ".pi/steward/team.json"], false);
		wt.git(dir, ["commit", "-m", "ignore .pi", "--no-verify"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-state" });

		// 真实交付物 + 状态目录变更（tracked 修改 / 未跟踪文件 / 嵌套同名目录 / 软链）混在一起。
		writeFileSync(join(record.path, "README.md"), "隔离里改完\n");
		writeFileSync(join(record.path, ".pi", "steward", "team.json"), '{"revision":2}\n');
		mkdirSync(join(record.path, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "steward", "tmp", "run.log"), "测试产物\n");
		mkdirSync(join(record.path, "pkg", ".pi", "steward"), { recursive: true });
		writeFileSync(join(record.path, "pkg", ".pi", "steward", "marker.json"), "{}\n");
		mkdirSync(join(record.path, ".pi", "other"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "other", "keep.ts"), "export const keep = 1;\n");

		const receipt = runtime.mergeWorktree("t-ignored-state");
		expect(receipt.ok, `合并应成功（不得因 .pi/ 被忽略而失败）：${receipt.message}`).toBeTruthy();

		// 交付物合回主目录，状态文件既不进提交也不落到主目录。
		expect(readFileSync(join(dir, "README.md"), "utf8"), "tracked 交付物应合回主目录").toBe("隔离里改完\n");
		expect(readFileSync(join(dir, ".pi", "steward", "team.json"), "utf8"), "状态文件不得被合并改写").toBe(
			'{"revision":1}\n',
		);
		expect(!existsSync(join(dir, "pkg", ".pi", "steward", "marker.json")), "嵌套状态目录不得合回主目录").toBeTruthy();
		expect(!existsSync(join(dir, ".pi", "steward", "tmp", "run.log")), "tmp 产物不得合回主目录").toBeTruthy();

		// 提交内容只含真实交付物；`.pi/` 被 .gitignore 忽略，所以 `.pi/other` 这次也进不了提交。
		const files = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout.trim().split("\n").filter(Boolean);
		expect(files).toEqual(["README.md"]);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：状态目录被 .gitignore 忽略且隔离目录只有状态改动时，合并不报 ignored 错误也不产生提交", async () => {
	const dir = freshRepo("wt-gitignore-pi-only-state");
	let runtime: StewardRuntime | undefined;
	try {
		writeFileSync(join(dir, ".gitignore"), ".pi/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore .pi", "--no-verify"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-state-only" });
		mkdirSync(join(record.path, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "steward", "tmp", "scratch.md"), "草稿\n");

		const headBefore = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const receipt = runtime.mergeWorktree("t-ignored-state-only");
		expect(receipt.ok, `合并应成功：${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("The following paths are ignored"), "回执不得包含 git 的 ignored 报错").toBeFalsy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "零交付改动不得移动 HEAD").toBe(headBefore);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：.pi/ 未被忽略时，状态目录排除后 `.pi/other` 等非状态内容仍可提交", async () => {
	const dir = freshRepo("wt-state-exclude-pi-other");
	let runtime: StewardRuntime | undefined;
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore deps", "--no-verify"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-state-exclude" });
		writeFileSync(join(record.path, "README.md"), "隔离里改完\n");
		mkdirSync(join(record.path, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "steward", "tmp", "run.log"), "测试产物\n");
		mkdirSync(join(record.path, ".pi", "other"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "other", "keep.ts"), "export const keep = 1;\n");

		const receipt = runtime.mergeWorktree("t-state-exclude");
		expect(receipt.ok, `合并应成功：${receipt.message}`).toBeTruthy();
		const files = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout.trim().split("\n").filter(Boolean);
		expect(files.sort(), "状态目录被排除，非状态内容仍可提交").toEqual([".pi/other/keep.ts", "README.md"]);
		expect(!existsSync(join(dir, ".pi", "steward", "tmp", "run.log")), "tmp 产物不得合回主目录").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
