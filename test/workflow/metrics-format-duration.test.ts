import { expect, it } from "vitest";
import { formatDuration } from "../../src/workflow/metrics.ts";

it("formatDuration keeps the one-decimal sub-minute form", () => {
	expect(formatDuration(0)).toBe("0.0s");
	expect(formatDuration(1_200)).toBe("1.2s");
	expect(formatDuration(12_345)).toBe("12.3s");
	expect(formatDuration(59_949)).toBe("59.9s");
});

it("formatDuration carries rounded seconds into minutes instead of printing 60s", () => {
	// Regression: `119_600ms` used to render as the invalid `1m60s` (floor minutes + rounded 60 seconds).
	expect(formatDuration(119_600)).toBe("2m0s");
	expect(formatDuration(119_500)).toBe("2m0s");
	expect(formatDuration(119_499)).toBe("1m59s");
	expect(formatDuration(60_000)).toBe("1m0s");
	expect(formatDuration(3_599_500)).toBe("60m0s");
	expect(formatDuration(3_599_499)).toBe("59m59s");
	// The sub-minute branch hands over at the same rounding boundary (never `60.0s`).
	expect(formatDuration(59_950)).toBe("1m0s");
	expect(formatDuration(59_999)).toBe("1m0s");
});

it("formatDuration degrades invalid input to 0.0s", () => {
	expect(formatDuration(-1)).toBe("0.0s");
	expect(formatDuration(Number.NaN)).toBe("0.0s");
	expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0.0s");
});
