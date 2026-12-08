import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { spawnProbe } from "./child-probe.ts";

describe("跨进程探针", () => {
	it("探针：原生 strip-types + ts-loader 能直跑含 `../*.js` 导入的 src 模块", async () => {
		const probe = spawnProbe(fileURLToPath(new URL("./probe-task-store.ts", import.meta.url)));
		const result = await probe.done;
		expect(result.code, `探针非零退出：\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
		expect(result.stdout).toContain("probe-ok:");
	});
});
