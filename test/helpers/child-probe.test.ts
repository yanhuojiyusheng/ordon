import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { spawnProbe } from "./child-probe.ts";

describe("cross-process probe", () => {
	it("probe: native strip-types + ts-loader can run a src module importing `../*.js` directly", async () => {
		const probe = spawnProbe(fileURLToPath(new URL("./probe-task-store.ts", import.meta.url)));
		const result = await probe.done;
		expect(result.code, `probe exited non-zero:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
		expect(result.stdout).toContain("probe-ok:");
	});
});
