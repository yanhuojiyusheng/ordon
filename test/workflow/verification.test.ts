import { expect, it } from "vitest";
import { isRecognizedVerificationCommand, isTrustworthyVerificationCommand } from "../../src/workflow/verification.js";

it("rejects no-op -v and pytest --co aliases while keeping verbose verification runs", () => {
	for (const command of [
		"tsc -v",
		"tsc -v --noEmit",
		"npx tsc -v",
		"pnpm exec tsc -v",
		"vitest -v",
		"pnpm exec vitest -v",
		"tsx -v",
		"pnpm exec tsx -v",
		"node -v",
		"pnpm -v",
		"npm -v",
		"pytest --co",
		"pytest --co -q",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must not trust no-op command: ${command}`).toBe(false);
	}

	for (const command of [
		"tsc --noEmit",
		"vitest run test/x",
		"vitest run -v",
		"pnpm exec vitest run -v",
		"pytest -v",
		"pytest -q",
		"pnpm test -v",
		"tsx script.ts -v",
		"node script.mjs -v",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
});

it("does not recognize no-op aliases as verification commands", () => {
	for (const command of ["tsc -v", "npx tsc -v", "vitest -v", "pytest --co", "pytest --co -q"]) {
		expect(isRecognizedVerificationCommand(command), `must not recognize no-op command: ${command}`).toBe(false);
	}

	for (const command of ["tsc --noEmit", "vitest run test/x", "pytest -q"]) {
		expect(isRecognizedVerificationCommand(command), `must recognize real verification: ${command}`).toBe(true);
	}
});
