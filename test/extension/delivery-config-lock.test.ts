/**
 * Regression for t-20261211071114: `/steward delivery` used to do a bare `readFileSync` -> `writeJsonAtomic` on
 * `paths.config`, so a config patch (which `patchConfigFile` protects with `configLockPath`) landing between the read and
 * the write was silently overwritten. The delivery write now runs its whole read-validate-merge-write inside that same
 * shared lock under `.pi/steward-locks/`; these cases prove it waits for a foreign holder, merges the patch that landed
 * while it waited, and keeps the "corrupt JSON is an explicit error, never overwritten" contract.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { handleDeliveryCommand } from "../../src/extension/commands.ts";
import { configLockPath } from "../../src/project/config.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs } from "../../src/team/team.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { makeCmdDeps } from "./helpers/make-command-deps.ts";

const readJson = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

// The English copy is used here on purpose: this file asserts message text, and keeping it English-only also keeps the
// docs gate (`check:docs` i18n allowlist) clean without touching the allowlist.
const setup = () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-delivery-lock-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const fixtures = makeCmdDeps(dir);
	(fixtures.deps.runtime.config as { language: string }).language = "en";
	return { dir, configPath: paths.config, lockPath: configLockPath(paths.config), ...fixtures };
};

it("delivery takes the shared config lock under .pi/steward-locks/: it waits for the holder and merges the patch written while waiting", async () => {
	const { dir, configPath, lockPath, deps, calls } = setup();
	expect(lockPath, "the shared lock lives under .pi/steward-locks/").toBe(
		join(dir, ".pi", "steward-locks", "teams", "default", "config.json.lock"),
	);
	writeFileSync(configPath, JSON.stringify({ language: "en", roleModels: { worker: "provider/model" } }), "utf8");
	const probe = spawnProbe(fileURLToPath(new URL("../helpers/probe-config-lock.ts", import.meta.url)), {
		args: [lockPath, configPath, "700", JSON.stringify({ stewardLockProbe: true })],
	});
	// Wait until the child really holds the lock and wrote its patch before invoking the command.
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`lock probe not ready\nstderr:${probe.stderr()}`)), 10_000);
		const onData = () => {
			if (probe.stdout().includes("LOCKED")) {
				clearTimeout(timer);
				probe.child.stdout?.off("data", onData);
				resolve();
			}
		};
		probe.child.stdout?.on("data", onData);
		void probe.done.then((res) => {
			if (!probe.stdout().includes("LOCKED")) {
				clearTimeout(timer);
				reject(new Error(`lock probe exited early (${res.code})\nstderr:${res.stderr}`));
			}
		});
	});
	const started = Date.now();
	handleDeliveryCommand("queue", deps);
	const elapsed = Date.now() - started;
	const result = await probe.done;
	expect(result.code, `probe must exit cleanly\nstderr:${result.stderr}`).toBe(0);

	expect(elapsed, `the command must wait for the foreign lock holder, actual: ${elapsed}ms`).toBeGreaterThanOrEqual(450);
	const saved = readJson(configPath);
	expect(saved.bossDelivery, "the delivery mode must be persisted").toBe("queue");
	expect(saved.stewardLockProbe, "a patch that landed while waiting must survive (read happens inside the lock)").toBe(true);
	expect(saved.roleModels, "unrelated user fields stay untouched").toStrictEqual({ worker: "provider/model" });
	expect(deps.runtime.config.bossDelivery, "the live config follows the successful write").toBe("queue");
	expect(calls.notify.some((text) => text.includes("Delivery set to queue")), `success must be reported, actual: ${calls.notify.join(" | ")}`).toBe(true);
	expect(calls.notify.some((text) => text.includes("Failed to write") || text.includes("Cannot read")), "no error may be reported").toBe(false);
	// The lock file is shared with `patchConfigFile` via `configLockPath`.
	expect(existsSync(lockPath), "the command must lock the shared config lock under `.pi/steward-locks/`").toBe(true);
});

it("delivery reports an explicit error and writes nothing when the lock cannot be taken", () => {
	const { configPath, lockPath, deps, calls } = setup();
	writeFileSync(configPath, JSON.stringify({ bossDelivery: "steer" }), "utf8");
	const before = readFileSync(configPath, "utf8");
	// Occupy the shared lock path with a directory so acquiring the lock fails before any config write.
	mkdirSync(lockPath, { recursive: true });
	handleDeliveryCommand("auto", deps);
	expect(calls.notify.length, `a lock failure must be reported, actual: ${calls.notify.join(" | ")}`).toBe(1);
	expect(calls.notify[0], "the failure is reported as a write failure").toContain("Failed to write the delivery mode");
	expect(readFileSync(configPath, "utf8"), "a blocked lock must never fall back to an unlocked write").toBe(before);
	expect(deps.runtime.config.bossDelivery, "the live config keeps the previous mode").toBe("steer");
});

it("corrupt JSON stays an explicit error and is never overwritten (delivery contract kept)", () => {
	const { configPath, deps, calls } = setup();
	const corrupt = '{"language":"en",';
	writeFileSync(configPath, corrupt, "utf8");
	handleDeliveryCommand("steer", deps);
	expect(calls.notify.length, `corrupt config must be reported, actual: ${calls.notify.join(" | ")}`).toBe(1);
	expect(calls.notify[0], "the error names the unreadable path").toContain(configPath);
	expect(calls.notify[0], "the error explains that reading failed").toContain("Cannot read");
	expect(readFileSync(configPath, "utf8"), "the corrupt document must stay byte-identical").toBe(corrupt);
	expect(deps.runtime.config.bossDelivery, "nothing is hot-patched on a failed read").toBe("steer");
});

it("a missing config file is created with the chosen mode (ENOENT stays a normal first write)", () => {
	const { configPath, deps, calls } = setup();
	handleDeliveryCommand("auto", deps);
	expect(readJson(configPath).bossDelivery, "the first write creates the document").toBe("auto");
	expect(deps.runtime.config.bossDelivery).toBe("auto");
	expect(calls.notify.some((text) => text.includes("Failed to write") || text.includes("Cannot read")), "no error is reported for a first write").toBe(false);
});
