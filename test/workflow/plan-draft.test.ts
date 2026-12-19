import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { formatPlanReceipt, normalizeStoredPlan, planCounts, renderPlanMarkdownSection, renderPlanTreeLines, validatePlanInput } from "../../src/workflow/task-plan.js";
import type { PlanStep, TaskPlanSnapshot } from "../../src/workflow/task-plan.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";

const must = <T,>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
/** Assert the validation passed and narrow the type by its discriminant (equivalent to the usability after the old assert(result.ok, …)). */
const okPlan = <T extends { ok: boolean },>(result: T, message: string): Extract<T, { ok: true }> => {
	expect(result.ok, message).toBeTruthy();
	if (!result.ok) throw new Error(message);
	return result as Extract<T, { ok: true }>;
};
/** Get step `index` (titles and assertion strings stay the same; only the possibly-empty index type is filled in). */
const stepAt = (steps: PlanStep[], index: number): PlanStep => must(steps[index], `missing step ${index}`);

// ---- The generic tri-state Plan model (task-plan.ts) ----
it("Plan model: an all-pending draft automatically moves the first step to in_progress, and [] clears it", () => {
	const initial = validatePlanInput({
		note: "  map the call chain first  ",
		steps: [
			{ title: "  locate the root cause  ", status: "pending" },
			{ title: "implement the fix", status: "pending" },
			{ title: "add unit tests", status: "pending" },
		],
	});
	const validInitial = okPlan(initial, `a valid initial draft must pass: ${JSON.stringify(initial)}`);
	expect(validInitial.note, "note must be trimmed").toBe("map the call chain first");
	expect(stepAt(validInitial.steps, 0).status === "in_progress" && stepAt(validInitial.steps, 0).title === "locate the root cause", "with all steps pending the first step is promoted to in_progress").toBeTruthy();
	expect(stepAt(validInitial.steps, 1).status === "pending" && stepAt(validInitial.steps, 2).status === "pending", "the remaining steps stay pending").toBeTruthy();

	const progressed = validatePlanInput({
		steps: [
			{ title: "locate the root cause", status: "done" },
			{ title: "implement the fix", status: "pending" },
		],
	});
	expect(progressed.ok && stepAt(progressed.steps, 1).status === "in_progress", "with the first step done and no in_progress step, the first pending step advances to in_progress").toBeTruthy();

	const allDone = validatePlanInput({
		steps: [
			{ title: "locate the root cause", status: "done" },
			{ title: "implement the fix", status: "done" },
		],
	});
	expect(allDone.ok && allDone.steps.every((s) => s.status === "done"), "states are no longer rewritten when everything is done").toBeTruthy();

	const cleared = validatePlanInput({ steps: [] });
	expect(cleared.ok && cleared.steps.length === 0, "passing an empty array clears the step list").toBeTruthy();
});

it("Plan model: synchronous invariant validation — single-step misuse rejected, at most 8 steps, at most 1 in_progress, no newlines and no over-length", () => {
	const singleStep = validatePlanInput({
		steps: [{ title: "change one config line", status: "in_progress" }],
	});
	expect(!singleStep.ok && /trivial|single-step/.test(singleStep.message), `a trivial single-step task must be rejected: ${JSON.stringify(singleStep)}`).toBeTruthy();

	const tooMany = validatePlanInput({
		steps: Array.from({ length: 9 }, (_, i) => ({ title: `step ${i + 1}`, status: "pending" })),
	});
	expect(!tooMany.ok && /at most 8 steps/.test(tooMany.message), `more than 8 steps must be rejected: ${JSON.stringify(tooMany)}`).toBeTruthy();

	const twoActive = validatePlanInput({
		steps: [
			{ title: "step one", status: "in_progress" },
			{ title: "step two", status: "in_progress" },
		],
	});
	expect(!twoActive.ok && /in_progress/.test(twoActive.message), `multiple in_progress steps must be rejected: ${JSON.stringify(twoActive)}`).toBeTruthy();

	const badNoteNewline = validatePlanInput({
		note: "first line\nsecond line",
		steps: [
			{ title: "step one", status: "pending" },
			{ title: "step two", status: "pending" },
		],
	});
	expect(!badNoteNewline.ok, "a note with a newline must be rejected").toBeTruthy();

	const badNoteLong = validatePlanInput({
		note: "c".repeat(101),
		steps: [
			{ title: "step one", status: "pending" },
			{ title: "step two", status: "pending" },
		],
	});
	expect(!badNoteLong.ok, "a note longer than 100 characters must be rejected").toBeTruthy();

	const badTitleNewline = validatePlanInput({
		steps: [
			{ title: "step\nnewline", status: "pending" },
			{ title: "step two", status: "pending" },
		],
	});
	expect(!badTitleNewline.ok, "a step title with a newline must be rejected").toBeTruthy();

	const badTitleLong = validatePlanInput({
		steps: [
			{ title: "c".repeat(81), status: "pending" },
			{ title: "step two", status: "pending" },
		],
	});
	expect(!badTitleLong.ok, "a step title longer than 80 characters must be rejected").toBeTruthy();

	const badStatus = validatePlanInput({
		steps: [
			{ title: "step one", status: "skipped" },
			{ title: "step two", status: "pending" },
		],
	});
	expect(!badStatus.ok, "a status outside the three states must be rejected").toBeTruthy();
});

it("Plan model: zero-token constant receipt, compact tree rendering, report archive section and on-disk restore", () => {
	const snap: TaskPlanSnapshot = {
		note: "key findings summary for this phase",
		steps: [
			{ title: "finished step", status: "done" },
			{ title: "current focus step", status: "in_progress" },
			{ title: "upcoming step", status: "pending" },
		],
		updatedAt: 123456,
		revision: 1,
	};
	const counts = planCounts(snap);
	expect(counts.done === 1 && counts.total === 3 && counts.current === "current focus step", `counts must be accurate: ${JSON.stringify(counts)}`).toBeTruthy();

	const receipt = formatPlanReceipt(snap, "t-101");
	expect(receipt, `matching the Codex zero-token constant receipt, no ID or step name is echoed: ${receipt}`).toBe("Plan updated");
	expect(formatPlanReceipt(undefined, "t-101"), "the clear receipt must be the constant Plan cleared").toBe("Plan cleared");
	expect(formatPlanReceipt({ steps: [] }), "an empty-array receipt must be the constant Plan cleared").toBe("Plan cleared");

	const tree = renderPlanTreeLines(snap).join("\n");
	expect(tree.includes("1/3 steps · key findings summary for this phase") &&
			tree.includes("└ ✓ finished step") &&
			tree.includes("  ● current focus step") &&
			tree.includes("  ○ upcoming step"), `tree rendering must follow the three-state layout: \n${tree}`).toBeTruthy();

	const md = must(renderPlanMarkdownSection(snap), "the report archive section must render");
	expect(md.includes("Progress: 1/3") && md.includes("- [x] finished step") && md.includes("- [-] current focus step") && md.includes("- [ ] upcoming step"), `the report archive Markdown must be complete: \n${md}`).toBeTruthy();

	expect(normalizeStoredPlan({ steps: [] }), "an empty on-disk step list normalizes to undefined").toBe(undefined);
	const restored = normalizeStoredPlan(snap);
	expect(restored?.steps.length === 3 && restored.note === "key findings summary for this phase", "a valid on-disk snapshot must be restored in full").toBeTruthy();
	const legacySingle = normalizeStoredPlan({ steps: [{ title: "legacy single step", status: "in_progress" }] });
	expect(legacySingle?.steps.length, "a legacy single-step snapshot still reads safely").toBe(1);
});

it("Plan model: Codex-style minimal hardening — completed/alias normalization, number stripping and duplicate rejection, idempotent no-change with no revision bump", async () => {
	const codexStyle = validatePlanInput({
		explanation: "  auth depends on splitting the interface first  ",
		plan: [
			{ step: "1. map the auth call chain", status: "completed" },
			{ step: "- [ ] 2) split the interface contract", status: "pending" },
			{ step: "3) v1.2 and 3.14 boundary regression", status: "pending" },
		],
	});
	const codexOk = okPlan(codexStyle, `Codex-style arguments must normalize seamlessly: ${JSON.stringify(codexStyle)}`);
	expect(codexOk.note, "explanation must normalize to note").toBe("auth depends on splitting the interface first");
	const codexFirst = stepAt(codexOk.steps, 0);
	const codexSecond = stepAt(codexOk.steps, 1);
	const codexThird = stepAt(codexOk.steps, 2);
	expect(codexFirst.status === "done" && codexFirst.title === "map the auth call chain", `completed must become done with the number stripped: ${JSON.stringify(codexFirst)}`).toBeTruthy();
	expect(codexSecond.status === "in_progress" && codexSecond.title === "split the interface contract", `checkbox and number prefixes are stripped together and the first pending step advances: ${JSON.stringify(codexSecond)}`).toBeTruthy();
	expect(codexThird.title, `version numbers and decimals must not be mangled: ${codexThird.title}`).toBe("v1.2 and 3.14 boundary regression");

	const duplicate = validatePlanInput({
		steps: [
			{ title: "1. locate the root cause", status: "done" },
			{ title: "- [ ] locate the root cause", status: "in_progress" },
		],
	});
	expect(!duplicate.ok && /duplicate/.test(duplicate.message), `duplicate steps with the same name after prefix stripping must be rejected: ${JSON.stringify(duplicate)}`).toBeTruthy();

	const { dir } = freshProject("plan-idempotent");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	await runtime.createTask("boss", "verify idempotent update");
	const first = runtime.updatePlan("boss", {
		note: "initial draft",
		steps: [
			{ title: "locate the problem", status: "in_progress" },
			{ title: "regression tests", status: "pending" },
		],
	});
	expect(first.ok && first.plan?.revision === 1 && first.message === "Plan updated", "the first update sets revision=1").toBeTruthy();
	const repeat = runtime.updatePlan("boss", {
		note: "initial draft",
		steps: [
			{ title: "1. locate the problem", status: "in_progress" },
			{ title: "regression tests", status: "pending" },
		],
	});
	expect(repeat.ok && repeat.plan?.revision === 1, `unchanged content must not rewrite disk or bump revision: ${JSON.stringify(repeat)}`).toBeTruthy();
});

it("Plan model: prefix normalization is idempotent — stacked prefixes collapse, negative numbers survive, and stored snapshots never drop on reload", () => {
	const stacked = okPlan(
		validatePlanInput({
			steps: [
				{ title: "1. - x", status: "done" },
				{ title: "y", status: "pending" },
			],
		}),
		"stacked prefixes must still validate",
	);
	expect(stepAt(stacked.steps, 0).title, "stacked number and bullet prefixes are stripped together").toBe("x");

	const duplicate = validatePlanInput({
		steps: [
			{ title: "1. - x", status: "done" },
			{ title: "x", status: "pending" },
		],
	});
	expect(
		!duplicate.ok && /duplicate/.test(duplicate.message),
		`stacked prefixes collapse to a duplicate at write time instead of surviving until reload: ${JSON.stringify(duplicate)}`,
	).toBeTruthy();

	const negative = okPlan(
		validatePlanInput({
			steps: [
				{ title: "-5°C threshold", status: "in_progress" },
				{ title: "- 5°C ceiling", status: "pending" },
			],
		}),
		"negative numbers must validate",
	);
	expect(stepAt(negative.steps, 0).title, "a negative sign without whitespace is not a list bullet").toBe("-5°C threshold");
	expect(stepAt(negative.steps, 1).title, "a real bullet with whitespace is still stripped").toBe("5°C ceiling");

	const snapshot: TaskPlanSnapshot = { steps: stacked.steps, updatedAt: 1, revision: 2 };
	const reloaded = must(normalizeStoredPlan(snapshot), "an accepted snapshot survives reload");
	expect(reloaded.steps, "reload normalization is idempotent").toEqual(snapshot.steps);
	const again = must(normalizeStoredPlan(reloaded), "a reloaded snapshot survives a second reload");
	expect(again.steps, "a second reload yields identical titles").toEqual(reloaded.steps);

	const legacyCollision = must(
		normalizeStoredPlan({
			steps: [
				{ title: "1. - x", status: "done" },
				{ title: "x", status: "pending" },
			],
			updatedAt: 1,
			revision: 3,
		}),
		"a legacy stored snapshot whose titles collapse to duplicates must not be silently dropped",
	);
	expect(legacyCollision.steps.map((step) => step.title)).toEqual(["x", "x"]);
});

it("empty-team bootstrap gate: self-created root task/plan/hire pass, while dispatching to members/talk is hard-blocked before the first batch is hired", async () => {
	const { dir } = freshProject("empty-team-gate");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	expect(/still empty|first batch/.test(runtime.blockedByDraft() ?? ""), "before a root task exists the gate must also block file edits and dispatching, so create_task cannot be bypassed").toBeTruthy();
	runtime.setTask("fix a typo in the README");
	expect(/still empty|first batch/.test(runtime.blockedByDraft() ?? ""), "after a root task exists the gate must still block member dispatch and talk").toBeTruthy();
	expect(runtime.hireBlock(), "hire must pass while the first batch is unsubmitted").toBe(undefined);

	// With an empty team boss can create a root task and call plan normally
	const rootTask = await runtime.createTask("boss", "fix a typo in the README");
	const planned = runtime.updatePlan("boss", {
		note: "research first, then hire",
		steps: [
			{ title: "read the README", status: "done" },
			{ title: "hire Alex to implement", status: "in_progress" },
		],
	});
	expect(planned.ok && planned.taskId === rootTask.taskId, `in an empty team the Boss-created root task and plan must pass: ${JSON.stringify(planned)}`).toBeTruthy();

	// First-batch hire joins directly within maxTeamSize and unblocks the gate immediately
	const asked = await runtime.hire([{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	expect(asked.ok && asked.status === "admitted" && !runtime.pendingApproval(), "the first batch within maxTeamSize joins directly with no pending approval").toBeTruthy();
	expect(runtime.blockedByDraft(), "after the first batch is registered the gate passes").toBe(undefined);
	runtime.setTask("next new task");
	expect(runtime.blockedByDraft(), "an existing team never hits the gate on new tasks").toBe(undefined);
});
