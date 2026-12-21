import { expect, it } from "vitest";
import { describeTool } from "../../src/workflow/status.ts";

it("describeTool joins batch tool arguments with the language separator", () => {
	const finishArgs = { taskIds: ["t-1", "t-2"], outcome: "done", summary: "ok" };
	expect(describeTool("finish_task", finishArgs, "en")).toBe("finish_task t-1, t-2 done ok");
	expect(describeTool("finish_task", finishArgs, "zh")).toBe("finish_task t-1、t-2 done ok");

	const hireArgs = {
		members: [
			{ name: "w1", codename: "A-Yan" },
			{ name: "w2", codename: "Xiao-Man" },
		],
	};
	expect(describeTool("hire", hireArgs, "en")).toBe("hire A-Yan(w1), Xiao-Man(w2)");
	expect(describeTool("hire", hireArgs, "zh")).toBe("hire A-Yan(w1)、Xiao-Man(w2)");

	const fireArgs = { names: ["A-Yan", "Xiao-Man"] };
	expect(describeTool("fire", fireArgs, "en")).toBe("fire A-Yan, Xiao-Man");
	expect(describeTool("fire", fireArgs, "zh")).toBe("fire A-Yan、Xiao-Man");
});

it("describeTool keeps the legacy Chinese separator when no language is passed", () => {
	expect(describeTool("hire", { members: [{ name: "w1", codename: "Alex" }, { name: "w2", codename: "Lee" }] })).toBe(
		"hire Alex(w1)、Lee(w2)",
	);
	expect(describeTool("bash", { command: "git status --short" })).toBe("bash git status --short");
});
