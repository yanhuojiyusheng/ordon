import { expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnProbe, type Probe } from "../helpers/child-probe.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs } from "../../src/team/team.ts";
import { DeliveryController } from "../../src/workflow/runtime-delivery.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.ts";

const waitForLocked = async (probe: Probe): Promise<void> => {
	const deadline = Date.now() + 10_000;
	while (!probe.stdout().includes("locked")) {
		if (Date.now() > deadline) throw new Error(`probe never acquired the state lock:\n${probe.stderr()}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
};

it("receipt routes and deferred follow-ups keep entries from a concurrent locked writer", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-receipt-routes-lock-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const warnings: string[] = [];
	const controller = new DeliveryController({
		paths,
		onWarning: (message: string) => warnings.push(message),
	} as unknown as RuntimeHost);
	const internals = controller as unknown as {
		recordReceiptRoutes(pairs: readonly { taskId: string; version: number }[]): void;
		parkDeferred(entries: readonly { owner: string; item: { text: string } }[], what: string): void;
	};
	const probe = spawnProbe(fileURLToPath(new URL("./_receipt-probes/locked-writer.probe.ts", import.meta.url)), { args: [dir] });
	try {
		await waitForLocked(probe);
		// The child holds the state lock and will overwrite both files from its pre-parent snapshot after 300ms. Without
		// locking these calls return immediately and their entries are overwritten; with the lock they wait and merge.
		internals.recordReceiptRoutes([{ taskId: "parent-route", version: 1 }]);
		internals.parkDeferred([{ owner: "m2", item: { text: "parent deferred" } }], "test");
		const result = await probe.done;
		expect(result.code, result.stderr).toBe(0);
		expect(warnings, "neither locked update should report a lock or write failure").toEqual([]);

		const routesFile = join(paths.root, "receipt-routes.json");
		const deferredFile = join(paths.root, "deferred-followups.json");
		expect(existsSync(routesFile) && existsSync(deferredFile)).toBe(true);
		const routes = JSON.parse(readFileSync(routesFile, "utf8")) as { routes: { taskId: string; version: number }[] };
		const keys = routes.routes.map((route) => `${route.taskId}@${route.version}`);
		expect(keys).toContain("child-route@1");
		expect(keys, "the parent route must not be overwritten by the concurrent writer").toContain("parent-route@1");
		const deferred = JSON.parse(readFileSync(deferredFile, "utf8")) as { entries: { owner: string; item: { text: string } }[] };
		const texts = deferred.entries.map((entry) => entry.item.text);
		expect(texts).toContain("child deferred");
		expect(texts, "the parent deferred message must not be overwritten by the concurrent writer").toContain("parent deferred");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
