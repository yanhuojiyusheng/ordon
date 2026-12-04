import {
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	assert,
	check,
	hireMembers,
	loadTeam,
	root,
	runtimeModule,
	saveTeam,
	stewardPaths,
	stripComments,
} from "./lib/context.mjs";

// ---------------------------------------------------------------- H5：回执不是用户输入
await check("H5：/steward 聚焦时，扩展投递的回执不会被当成用户输入", async () => {
	const indexSource = readFileSync(join(root, "src/extension/steward.ts"), "utf8");
	// 断言的是「按来源放行」这一行本身：删掉它，回执就会重新走进 sayFocused。
	assert(
		/pi\.on\("input"[\s\S]{0,900}?event\.source !== "interactive"/.test(stripComments(indexSource)),
		"src/extension/steward.ts 的 input 钩子没有按 event.source 过滤（H5 会复发）",
	);
	// 而且必须在「看焦点」之前就放行，否则聚焦成员时回执照样被派活。
	const filterAt = indexSource.indexOf('event.source !== "interactive"');
	const focusAt = indexSource.indexOf("const focus = runtime?.focus");
	assert(filterAt > 0 && focusAt > filterAt, "来源过滤要写在读取焦点之前");
});

await check("H5：没有可接活的成员时，用户的话退回 boss（不扔进死口袋）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-h5-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const delivered = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: (text) => delivered.push(text),
		onChange: () => {},
	});
	// 没聚焦任何人：用户这句话要转给 boss，而不是静默排队。
	assert(runtime.canTakeUserInput() === false, "没有聚焦对象时不该接活");
	await runtime.forwardToBoss("帮我看一下 README");
	assert(delivered.includes("[from user]\n帮我看一下 README"), `boss 没收到带来源的这条消息：${JSON.stringify(delivered)}`);
	// 聚焦一个活着的成员之后才允许接活。
	runtime.focusOn("w1");
	assert(runtime.canTakeUserInput() === true, "聚焦活成员后应当可以接活");
	const prompts = [];
	runtime.pool.runTask = async (_name, text) => {
		prompts.push(text);
		return { status: "done", text: "已完成" };
	};
	runtime.writeNotes("w1", "保留现有标题");
	await runtime.sayFocused("帮我看一下 README");
	await runtime.talk("w1", "核对文档链接");
	await runtime.settlePending();
	assert(!runtime.stewardState()?.state.includes("tasks="), "直聊和给成员派活都不能凭空给 boss 建根任务");
	assert(prompts[0]?.startsWith("[from user]\n新增任务 "), `直聊的首行写用户并指向状态块：${prompts[0]}`);
	assert(prompts[1]?.startsWith("[from boss]\n新增任务 "), `boss 派活的首行写 boss：${prompts[1]}`);
	const w1State = runtime.memberContextOf("w1").state;
	assert(w1State.includes("[NOTES]") && w1State.includes("保留现有标题"), `交接笔记应写入成员状态块 [NOTES]：${w1State}`);
	assert(w1State.includes("帮我看一下 README") && w1State.includes("核对文档链接"), `两条任务均应出现在成员状态块 [TASKS]：${w1State}`);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});
