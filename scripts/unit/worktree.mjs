import {
	execFileSync,
	spawn,
} from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import {
	createServer,
} from "node:http";
import {
	tmpdir,
} from "node:os";
import {
	dirname,
	join,
} from "node:path";
import {
	pathToFileURL,
} from "node:url";
import {
	DEFAULT_CONFIG,
	StewardRuntime,
	assert,
	buildDir,
	check,
	ensureDirs,
	freshProject,
	freshRepo,
	handoverModule,
	hireApproved,
	hireMembers,
	hostModule,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	skip,
	statusModule,
	stewardPaths,
	waitForChildFile,
	wt,
} from "./lib/context.mjs";

await check("worktree：非 git 仓库 / 单人写都回退主目录，并行写才隔离", () => {
	const plain = freshRepo("wt-plain", false);
	assert(!wt.needsIsolation({ root: plain }).isolation, "非 git 仓库不该隔离");
	assert(/不是 git 仓库/.test(wt.needsIsolation({ root: plain }).reason), "应说明为什么没隔离");
	const dir = freshRepo("wt-solo");
	assert(wt.needsIsolation({ root: dir }).repo === dir, "git 仓库应识别 toplevel");
	assert(!wt.needsIsolation({ root: dir, hasWriter: false }).isolation, "只有一个写任务不隔离");
	assert(wt.needsIsolation({ root: dir, hasWriter: true }).isolation, "并行写应隔离");
	assert(!wt.shouldIsolateTask({ role: "reviewer", onlyWriteTask: true, hasWriter: true }), "reviewer 不建 worktree");
	assert(!wt.shouldIsolateTask({ role: "worker", onlyWriteTask: true, hasWriter: false }), "单人写任务不建 worktree");
	rmSync(plain, { recursive: true, force: true });
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：Git 仓库根路径保留尾随空格、换行和回车", () => {
	if (process.platform === "win32") skip("win32 上目录名不能含尾随空格/换行/回车，建不出该仓库根");
	const parent = freshRepo("wt-root-paths", false);
	for (const name of ["workspace ", "line\nbreak", "carriage\r"]) {
		const dir = join(parent, name);
		mkdirSync(dir);
		wt.git(dir, ["init", "-q", "-b", "main"], false);
		wt.git(dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "base"], false);
		const verdict = wt.needsIsolation({ root: dir, hasWriter: true });
		assert(verdict.isolation && verdict.repo === dir, `并行写应识别真实根路径 ${JSON.stringify(dir)}：${JSON.stringify(verdict)}`);
	}
});

await check("worktree：主目录有未提交改动时拒绝隔离，不 stash 不覆盖", () => {
	const dir = freshRepo("wt-dirty");
	writeFileSync(join(dir, "README.md"), "改了一半\n");
	assert(wt.isDirty(dir), "应看到未提交改动");
	let threw = "";
	try {
		wt.createWorktree({ root: dir, taskId: "t-dirty-1" });
	} catch (error) {
		threw = error.message;
	}
	assert(/未提交的改动/.test(threw), `应拒绝并说明原因：${threw}`);
	// 现场没被动过：改动还在，没被 stash。
	assert(readFileSync(join(dir, "README.md"), "utf8") === "改了一半\n", "不该动主目录的文件");
	assert(!existsSync(wt.worktreePath(dir, "t-dirty-1")), "失败时不该留下半成品目录");
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：并行写建独立 checkout，合并回分支后清理干净", () => {
	const dir = freshRepo("wt-merge");
	const record = wt.createWorktree({ root: dir, taskId: "t-par-1" });
	assert(existsSync(record.path), "worktree 目录应存在");
	assert(record.base === "main" && record.branch === "steward/t-par-1", `分支与基线：${JSON.stringify(record)}`);
	// 成员在隔离目录里改文件（不提交，像真模型那样）。
	writeFileSync(join(record.path, "README.md"), "隔离里改完\n");
	assert(wt.hasChanges(record), "应看到隔离里的改动");
	// 主目录还看不到它（这就是并行不踩踏的证据）。
	assert(readFileSync(join(dir, "README.md"), "utf8") === "hello\n", "合并前主目录不该变");
	const localFiles = [".pi/steward/approval.json", ".pi/steward-locks/task.sqlite", ".steward/board.md"];
	for (const file of localFiles) {
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "local state fixture\n");
	}
	wt.git(record.path, ["add", "--", localFiles[0]], false);
	writeFileSync(join(record.path, ".pi/project-rules.md"), "project configuration\n");
	const inspected = wt.mergeStat(record.path, record.base);
	assert(/README.md/.test(inspected.summary) || /README/.test(inspected.diff), "验收应能看到改了什么");
	assert(!`${inspected.summary}\n${inspected.diff}`.includes("local state fixture") && localFiles.every((file) => !inspected.summary.includes(file)), "预览应排除已暂存和未跟踪的 Steward 状态");
	const merged = wt.mergeWorktree(record);
	assert(merged.ok, `合并应成功：${JSON.stringify(merged)}`);
	assert(readFileSync(join(dir, "README.md"), "utf8") === "隔离里改完\n", "合并后主目录应有成员的改动");
	assert(existsSync(join(dir, ".pi/project-rules.md")), "其它项目 .pi 文件仍应合并");
	const tracked = wt.git(dir, ["ls-files"]).stdout;
	assert(localFiles.every((file) => !tracked.includes(file)), "本地 Steward 状态不能进入主分支");
	const cleaned = wt.removeWorktree(record);
	assert(cleaned.ok, `清理应成功：${JSON.stringify(cleaned)}`);
	assert(!existsSync(record.path), "worktree 目录应删除");
	assert(!wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "临时分支应删除");
	assert(wt.git(dir, ["worktree", "list"]).stdout.split("\n").length === 1, "git worktree list 不该留幽灵");
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：零提交与未知状态必须给中性回执，不能把旧 HEAD 当成新提交", async () => {
	const dir = freshRepo("wt-no-new-commit");
	let runtime;
	try {
		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const mainCount = wt.git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim();

		// 1) 根 squash：隔离分支没有任何改动 → merge --squash 成功但不产生提交，HEAD 不动。
		const squashRecord = wt.createWorktree({ root: dir, taskId: "t-zero-squash" });
		const squashed = wt.mergeWorktree(squashRecord);
		assert(squashed.ok, `空分支 squash 应成功：${JSON.stringify(squashed)}`);
		assert(squashed.newCommit === false, `无暂存差异的 squash 必须报 newCommit:false：${JSON.stringify(squashed)}`);
		assert(squashed.commit === mainHead, `回执 HEAD 应是未变化的主分支 HEAD：${JSON.stringify(squashed)}`);
		assert(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim() === mainHead, "零提交合并不得移动 HEAD");
		assert(wt.git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim() === mainCount, "零提交合并不得新增提交");
		const cleanedOnce = wt.removeWorktree(squashRecord);
		assert(cleanedOnce.ok, `清理应成功：${JSON.stringify(cleanedOnce)}`);

		// 2) 净零树：分支确实多了提交，但树与基线完全一致 → squash 无暂存差异，仍没有产生提交。
		const netZeroRecord = wt.createWorktree({ root: dir, taskId: "t-zero-net" });
		writeFileSync(join(netZeroRecord.path, "tmp.txt"), "temp\n");
		wt.git(netZeroRecord.path, ["add", "tmp.txt"], false);
		wt.git(netZeroRecord.path, ["commit", "-m", "add temp"], false);
		rmSync(join(netZeroRecord.path, "tmp.txt"));
		wt.git(netZeroRecord.path, ["add", "-A"], false);
		wt.git(netZeroRecord.path, ["commit", "-m", "remove temp"], false);
		assert(wt.git(netZeroRecord.path, ["diff", "--quiet", netZeroRecord.baseCommit, "HEAD"]).ok, "前置：净零树与基线完全一致");
		const netZero = wt.mergeWorktree(netZeroRecord);
		assert(netZero.ok, `净零树 squash 应成功：${JSON.stringify(netZero)}`);
		assert(netZero.newCommit === false, `净零树不能猜成有新提交：${JSON.stringify(netZero)}`);
		assert(netZero.commit === mainHead, `净零树回执 HEAD 应未变：${JSON.stringify(netZero)}`);
		assert(netZero.unmergedCommits === 2, `净零树合并后分支仍应留下 2 个未合入提交：${JSON.stringify(netZero)}`);
		assert(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim() === mainHead, "净零树合并不得移动 HEAD");
		const cleanedNetZero = wt.removeWorktree(netZeroRecord);
		assert(cleanedNetZero.ok, `清理应成功：${JSON.stringify(cleanedNetZero)}`);

		// 3) no-ff：分支已是目标祖先 → merge --no-ff 只报 Already up to date，也不产生提交。
		const noFfRecord = wt.createWorktree({ root: dir, taskId: "t-zero-noff" });
		const noFf = wt.mergeWorktree(noFfRecord, { strategy: "no-ff" });
		assert(noFf.ok, `已是祖先时 no-ff 应成功：${JSON.stringify(noFf)}`);
		assert(noFf.newCommit === false, `已是祖先的 no-ff 必须报 newCommit:false：${JSON.stringify(noFf)}`);
		assert(noFf.commit === mainHead, `回执 HEAD 应保持主分支 HEAD：${JSON.stringify(noFf)}`);
		assert(noFf.unmergedCommits === 0, `已是祖先时独有提交数应为 0：${JSON.stringify(noFf)}`);
		assert(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim() === mainHead, "已祖先时 no-ff 不得移动 HEAD");
		const cleanedNoFf = wt.removeWorktree(noFfRecord);
		assert(cleanedNoFf.ok, `清理应成功：${JSON.stringify(cleanedNoFf)}`);

		// 合成 PATH shim：只让指定形态的 `rev-parse` 失败，不干扰真实 merge。
		const makeGitShim = (mode) => {
			// 放在仓外：仓内目录会被当成未提交改动而拒绝合并。
			const shimDir = mkdtempSync(join(tmpdir(), `steward-git-shim-${mode}-`));
			const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
			const guard = mode === "full" ? '[ "$2" = "HEAD" ]' : '[ "$2" = "--short" ] && [ "$3" = "HEAD" ]';
			writeFileSync(join(shimDir, "git"), `#!/bin/sh\nif [ "$1" = "rev-parse" ] && ${guard}; then echo "shim: 读不到 HEAD" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`);
			chmodSync(join(shimDir, "git"), 0o755);
			const previous = process.env.PATH;
			process.env.PATH = `${shimDir}:${previous}`;
			return () => {
				process.env.PATH = previous;
				rmSync(shimDir, { recursive: true, force: true });
			};
		};

		// 4) 正常入口回执：squash 零提交用中性措辞，带当前 HEAD 与实际清理结果，且不宣称历史已合入。
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		wt.createWorktree({ root: dir, taskId: "t-zero-squash-receipt" });
		const receipt = runtime.mergeWorktree("t-zero-squash-receipt");
		assert(receipt.ok, `合并应成功：${receipt.message}`);
		assert(receipt.message.includes("本次没有创建新提交"), `必须说明没有创建新提交：${receipt.message}`);
		assert(receipt.message.includes(mainHead), `必须保留当前 HEAD：${receipt.message}`);
		assert(receipt.message.includes("不能证明该分支历史已合入"), `零提交不得暗示历史已合入：${receipt.message}`);
		assert(receipt.message.includes("worktree 与分支已清理"), `必须如实给出清理结果：${receipt.message}`);
		assert(!receipt.message.includes("已合并回"), `零提交不能写成「已合并回（SHA）」：${receipt.message}`);
		assert(!existsSync(wt.worktreePath(dir, "t-zero-squash-receipt")), "回执说已清理就应真的清掉");

		// 5) 已祖先的 no-ff 走同一套中性回执语义。
		wt.createWorktree({ root: dir, taskId: "t-zero-noff-receipt" });
		const noFfReceipt = runtime.mergeWorktree("t-zero-noff-receipt", { strategy: "no-ff" });
		assert(noFfReceipt.ok, `no-ff 合并应成功：${noFfReceipt.message}`);
		assert(noFfReceipt.message.includes("本次没有创建新提交") && noFfReceipt.message.includes(mainHead), `no-ff 零提交回执：${noFfReceipt.message}`);

		// 6) no-ff 前后 OID 读不到 → 状态未知，但真实合并与清理照常完成。
		const unknownRecord = wt.createWorktree({ root: dir, taskId: "t-unknown-head" });
		writeFileSync(join(unknownRecord.path, "README.md"), "真交付但读不到 HEAD\n");
		wt.git(unknownRecord.path, ["add", "README.md"], false);
		wt.git(unknownRecord.path, ["commit", "-m", "real delivery"], false);
		const restoreFull = makeGitShim("full");
		let unknownReceipt;
		try {
			unknownReceipt = runtime.mergeWorktree("t-unknown-head", { strategy: "no-ff" });
		} finally {
			restoreFull();
		}
		assert(unknownReceipt.ok, `HEAD 读不到也不能阻断合并：${unknownReceipt.message}`);
		assert(unknownReceipt.message.includes("无法确认本次是否创建新提交"), `未知状态必须明确：${unknownReceipt.message}`);
		assert(unknownReceipt.message.includes("worktree 与分支已清理"), `未知状态也要如实给出清理结果：${unknownReceipt.message}`);
		assert(!existsSync(unknownRecord.path), "未知状态不影响清理");
		assert(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim() !== mainHead, "真实合并已照常发生");

		// 7) squash 只读展示 HEAD 失败：真假不再依赖它，合并不被阻断。
		wt.createWorktree({ root: dir, taskId: "t-zero-nohead" });
		const restoreShort = makeGitShim("short");
		let shortReceipt;
		try {
			shortReceipt = runtime.mergeWorktree("t-zero-nohead");
		} finally {
			restoreShort();
		}
		assert(shortReceipt.ok, `展示用 HEAD 读不到也不能阻断合并：${shortReceipt.message}`);
		assert(shortReceipt.message.includes("本次没有创建新提交") && shortReceipt.message.includes("worktree 与分支已清理"), `展示失败仍应正常收尾：${shortReceipt.message}`);
		assert(!existsSync(wt.worktreePath(dir, "t-zero-nohead")), "展示失败也要完成清理");

		// 8) 真有新提交时保持原回执语义，不能被这次修正误伤。
		const realRecord = wt.createWorktree({ root: dir, taskId: "t-real-commit" });
		writeFileSync(join(realRecord.path, "README.md"), "真交付\n");
		const real = runtime.mergeWorktree("t-real-commit");
		assert(real.ok, `真实提交合并应成功：${real.message}`);
		assert(real.message.includes("已合并回 main（"), `真新增提交保留原回执：${real.message}`);
		assert(!real.message.includes("本次没有创建新提交"), `真提交不能再说没创建：${real.message}`);
		assert(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim() !== mainHead, "真提交应移动 HEAD");
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：零提交 squash 的独有历史从正常 merge 入口留存，空分支/已祖先/未知 OID 照常清理", async () => {
	const dir = freshRepo("wt-squash-history");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();

		// 1) 空提交：squash 零暂存差异但仍留独有历史 → 保留现场并解释依据与下一步。
		const empty = wt.createWorktree({ root: dir, taskId: "t-squash-empty" });
		wt.git(empty.path, ["commit", "--allow-empty", "-m", "empty work"], false);
		const emptyReceipt = runtime.mergeWorktree("t-squash-empty");
		assert(emptyReceipt.ok, `合并本身应成功：${emptyReceipt.message}`);
		assert(emptyReceipt.message.includes("本次没有创建新提交") && emptyReceipt.message.includes(mainHead), `零提交回执：${emptyReceipt.message}`);
		assert(emptyReceipt.message.includes("1 个提交不在 main 里"), `必须解释保留依据：${emptyReceipt.message}`);
		assert(emptyReceipt.message.includes('no-ff') && emptyReceipt.message.includes("force: true"), `必须给出 no-ff/force 两条下一步：${emptyReceipt.message}`);
		assert(!emptyReceipt.message.includes("已合并回"), `不得把旧 HEAD 当成新提交：${emptyReceipt.message}`);
		assert(!emptyReceipt.message.includes("worktree 与分支已清理") && existsSync(empty.path), `独有历史必须保留现场：${emptyReceipt.message}`);
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${empty.branch}`]).ok, "保留现场时分支也必须留着");
		assert(!runtime.discardWorktree("t-squash-empty").ok && existsSync(empty.path), "非 force drop 不得删保留的独有历史");

		// 1b) 独有历史 + 被忽略交付物：保留现场的回执必须点名交付物，并说清 force drop 会一并删除。
		const both = wt.createWorktree({ root: dir, taskId: "t-squash-empty-delivery" });
		wt.git(both.path, ["commit", "--allow-empty", "-m", "empty work"], false);
		mkdirSync(join(both.path, "dist"), { recursive: true });
		writeFileSync(join(both.path, "dist/report.txt"), "交付报告\n");
		const bothReceipt = runtime.mergeWorktree("t-squash-empty-delivery");
		assert(bothReceipt.ok, `合并本身应成功：${bothReceipt.message}`);
		assert(bothReceipt.message.includes("1 个提交不在 main 里"), `仍要解释保留依据：${bothReceipt.message}`);
		assert(bothReceipt.message.includes("dist/report.txt"), `保留独有历史的回执必须点名被忽略交付物：${bothReceipt.message}`);
		assert(bothReceipt.message.includes('force: true') && bothReceipt.message.includes("一起删除"), `必须提示 force drop 会删掉未纳入提交的交付物：${bothReceipt.message}`);
		assert(existsSync(both.path) && !existsSync(join(dir, "dist/report.txt")), "独有历史与交付物现场都要保留");

		// 2) 净零树从正常入口：保留现场；改用 no-ff 后历史真进基线并正常清理。
		const net = wt.createWorktree({ root: dir, taskId: "t-squash-net" });
		writeFileSync(join(net.path, "tmp.txt"), "temp\n");
		wt.git(net.path, ["add", "tmp.txt"], false);
		wt.git(net.path, ["commit", "-m", "add temp"], false);
		rmSync(join(net.path, "tmp.txt"));
		wt.git(net.path, ["add", "-A"], false);
		wt.git(net.path, ["commit", "-m", "remove temp"], false);
		assert(wt.git(net.path, ["diff", "--quiet", net.baseCommit, "HEAD"]).ok, "前置：净零树与基线完全一致");
		const netReceipt = runtime.mergeWorktree("t-squash-net");
		assert(netReceipt.ok && netReceipt.message.includes("2 个提交不在 main 里"), `净零树必须点名 2 个独有提交：${netReceipt.message}`);
		assert(existsSync(net.path), "净零树的独有历史不得被静默删掉");
		const netNoFf = runtime.mergeWorktree("t-squash-net", { strategy: "no-ff" });
		assert(netNoFf.ok && netNoFf.message.includes("已合并回 main（"), `no-ff 应真实带入历史：${netNoFf.message}`);
		assert(!existsSync(net.path) && netNoFf.message.includes("worktree 与分支已清理"), "no-ff 合入后正常清理");
		const history = wt.git(dir, ["log", "--format=%s", `${mainHead}..HEAD`]).stdout;
		assert(history.includes("add temp") && history.includes("remove temp"), `no-ff 后净零历史必须在基线里：${history}`);

		// 3) 空分支：没有任何独有提交 → 照常清理，不因新保护一律留存。
		const clean = wt.createWorktree({ root: dir, taskId: "t-squash-empty-branch" });
		const cleanReceipt = runtime.mergeWorktree("t-squash-empty-branch");
		assert(cleanReceipt.ok && cleanReceipt.message.includes("worktree 与分支已清理"), `空分支应正常清理：${cleanReceipt.message}`);
		assert(!existsSync(clean.path), "空分支清理应真的发生");

		// 4) 真实 squash 有新提交 → 按原约定报「已合并回」并清理。
		const real = wt.createWorktree({ root: dir, taskId: "t-squash-real" });
		writeFileSync(join(real.path, "README.md"), "真 squash 交付\n");
		const realReceipt = runtime.mergeWorktree("t-squash-real");
		assert(realReceipt.ok && realReceipt.message.includes("已合并回 main（"), `真实 squash 保持原回执：${realReceipt.message}`);
		assert(!existsSync(real.path), "真实 squash 后正常清理");

		// 5) 已先前 squash 集成过、又留着被忽略交付物：取回后重试不假称历史已合，给出 no-ff/force 收尾。
		const prior = wt.createWorktree({ root: dir, taskId: "t-squash-prior" });
		writeFileSync(join(prior.path, "README.md"), "第一次 squash\n");
		wt.git(prior.path, ["add", "README.md"], false);
		wt.git(prior.path, ["commit", "-m", "prior squash work"], false);
		mkdirSync(join(prior.path, "dist"), { recursive: true });
		writeFileSync(join(prior.path, "dist/report.txt"), "交付报告\n");
		const priorReceipt = runtime.mergeWorktree("t-squash-prior");
		assert(priorReceipt.ok && priorReceipt.message.includes("已合并回 main（"), `真实 squash 仍应成功：${priorReceipt.message}`);
		assert(priorReceipt.message.includes("移走需保留的文件后可重试 merge") && priorReceipt.message.includes('no-ff') && priorReceipt.message.includes("force: true"), `保留交付物回执要精确交代收尾：${priorReceipt.message}`);
		assert(existsSync(prior.path) && !existsSync(join(dir, "dist/report.txt")), "交付物现场应保留");
		rmSync(join(prior.path, "dist"), { recursive: true, force: true });
		const priorRetry = runtime.mergeWorktree("t-squash-prior");
		assert(priorRetry.ok, `重试 merge 应成功：${priorRetry.message}`);
		assert(priorRetry.message.includes("本次没有创建新提交") && priorRetry.message.includes("不能证明该分支历史已合入"), `重试不得假称历史已合：${priorRetry.message}`);
		assert(priorRetry.message.includes('no-ff') && priorRetry.message.includes("force: true"), `重试要给可执行收尾：${priorRetry.message}`);
		assert(existsSync(prior.path), "已先前 squash 的独有历史仍要保留，等显式 no-ff 或 force");
		const priorNoFf = runtime.mergeWorktree("t-squash-prior", { strategy: "no-ff" });
		assert(priorNoFf.ok && !existsSync(prior.path) && priorNoFf.message.includes("worktree 与分支已清理"), `no-ff 收尾应成功：${priorNoFf.message}`);
		const priorHistory = wt.git(dir, ["log", "--format=%s", "HEAD"]).stdout;
		assert(priorHistory.includes("prior squash work"), "no-ff 后该分支历史必须真实进入基线");

		// 6) 主分支预暂存了 `.pi/steward/*`（dirtyProjectFiles 把它们排除在「脏」之外）：
		// squash 提交必须只收项目路径，不能把用户还没打算提交的状态文件一并卷进去。
		const stagedState = wt.createWorktree({ root: dir, taskId: "t-squash-staged-state" });
		writeFileSync(join(stagedState.path, "NOTES.md"), "带预暂存状态文件的 squash\n");
		// 建完 worktree 再暂存：手工 createWorktree 会拒绝主目录脏（状态文件也不例外），
		// 但合并前置的 dirtyProjectFiles 把 `.pi/steward/*` 排除在外——这就是缺陷的入口。
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });
		writeFileSync(join(dir, ".pi/steward/board.md"), "staged-only\n");
		wt.git(dir, ["add", ".pi/steward/board.md"], false);
		const stagedReceipt = runtime.mergeWorktree("t-squash-staged-state");
		assert(stagedReceipt.ok, `合并本身应成功：${stagedReceipt.message}`);
		assert(stagedReceipt.message.includes("已合并回 main（"), `真实 squash 应报新提交：${stagedReceipt.message}`);
		const commitFiles = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout;
		assert(commitFiles.includes("NOTES.md"), `squash 必须收进项目改动：${commitFiles}`);
		assert(!commitFiles.includes(".pi/steward/board.md"), `squash 提交不得混入预暂存的状态文件：${commitFiles}`);
		assert(
			wt.git(dir, ["diff", "--cached", "--name-only"]).stdout.includes(".pi/steward/board.md"),
			"状态文件应仍是用户自己的 staged 改动，不被 squash 提交偷走",
		);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：分支有 Steward 状态的历史时拒绝自动合并", () => {
	const dir = freshRepo("wt-state-history");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-state-history" });
		const file = ".pi/steward/approval.json";
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "committed local state fixture\n");
		wt.git(record.path, ["add", "--", file], false);
		wt.git(record.path, ["commit", "-m", "local state fixture"], false);
		wt.git(record.path, ["rm", "--", file], false);
		wt.git(record.path, ["commit", "-m", "remove local state fixture"], false);
		writeFileSync(join(record.path, "README.md"), "keep for review\n");
		const result = wt.mergeWorktree(record);
		assert(!result.ok && result.reason.includes("Steward 状态"), "即使后来删除状态文件，合并也不能带入含状态的提交历史");
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === record.baseCommit, "拒绝后主分支保持原样");
		assert(readFileSync(join(record.path, "README.md"), "utf8") === "keep for review\n", "保留工作树供处理");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：子目录 cwd 下的嵌套 Steward 状态不进入改动列表与合并提交", () => {
	const dir = freshRepo("wt-nested-state");
	// 基线里就已经被跟踪的嵌套状态文件：最容易漏出的一类（pathspec 只排除了仓库顶层）。
	const trackedNested = ["pkg/a/.pi/steward/team.json", "pkg/a/.steward/board.md"];
	for (const file of trackedNested) {
		mkdirSync(join(dir, file, ".."), { recursive: true });
		writeFileSync(join(dir, file), "baseline tracked state\n");
	}
	wt.git(dir, ["add", "--", ...trackedNested], false);
	wt.git(dir, ["commit", "-q", "-m", "baseline nested state"], false);
	let record;
	const listedSorted = (files) => [...files].sort((a, b) => a.localeCompare(b)).join(",");
	try {
		record = wt.createWorktree({ root: dir, taskId: "t-nested-state" });
		// 已跟踪的嵌套状态：在隔离目录里改内容。
		for (const file of trackedNested) writeFileSync(join(record.path, file), "changed nested state\n");
		// 未跟踪的嵌套状态：子目录 cwd 下新建。
		const untrackedNested = ["pkg/.pi/steward/team.json", "pkg/a/.pi/steward/new.json", "pkg/.pi/steward-locks/task.sqlite"];
		for (const file of untrackedNested) {
			mkdirSync(join(record.path, file, ".."), { recursive: true });
			writeFileSync(join(record.path, file), "local state fixture\n");
		}
		// 同一目录下用户的真实改动不能被误伤。
		const userFiles = ["pkg/a/src/a.txt", "pkg/.pi/project-rules.md"];
		for (const file of userFiles) {
			mkdirSync(join(record.path, file, ".."), { recursive: true });
			writeFileSync(join(record.path, file), "user change\n");
		}
		const nested = [...trackedNested, ...untrackedNested];
		// (a)(b)(c)：三种状态（已跟踪改、未跟踪新增、用户真实改动）一次看全。
		// 本次只排除 Steward 状态目录（.pi/steward、.pi/steward-locks、.steward），
		// `.pi/` 下的其它文件仍算用户内容，必须照常列出。
		const listed = wt.listChangedFiles(record.path);
		assert(listedSorted(listed) === listedSorted(userFiles), `只应列出用户真实改动：${JSON.stringify(listed)}`);
		assert(listed.includes("pkg/.pi/project-rules.md"), `\`.pi/\` 下非状态目录的文件属用户内容，应被列出：${JSON.stringify(listed)}`);
		const inspected = wt.mergeStat(record.path, record.base);
		const preview = `${inspected.summary}\n${inspected.diff}`;
		assert(userFiles.every((file) => preview.includes(file)), `预览应保留用户真实改动：${preview}`);
		assert(!nested.some((file) => preview.includes(file)), `预览不该出现嵌套 Steward 状态：${preview}`);
		assert(!preview.includes("changed nested state") && !preview.includes("local state fixture"), "嵌套状态内容不该进预览");
		const merged = wt.mergeWorktree(record);
		assert(merged.ok, `合并应成功：${JSON.stringify(merged)}`);
		const committed = wt.git(dir, ["diff", "--name-only", record.baseCommit, "HEAD"]).stdout.split("\n").filter(Boolean);
		assert(userFiles.every((file) => committed.includes(file)), `合并提交应含用户改动：${JSON.stringify(committed)}`);
		assert(!nested.some((file) => committed.includes(file)), `合并提交不该带嵌套 Steward 状态：${JSON.stringify(committed)}`);
		// 已跟踪的嵌套状态在主目录回到基线内容：pathspec 只影响后续 add/commit，不重写已有历史。
		for (const file of trackedNested) assert(readFileSync(join(dir, file), "utf8") === "baseline tracked state\n", `主目录 ${file} 应保留基线内容`);
		assert(!wt.git(dir, ["status", "--porcelain", "--", ...nested]).stdout, "主目录不该因嵌套状态产生待提交改动");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：中文与含前后空格的文件名在变更回执里不失真", () => {
	const dir = freshRepo("wt-path-fidelity");
	try {
		const trackedChinese = "中文.ts";
		const trackedSpaced = " 已跟踪.js ";
		for (const file of [trackedChinese, trackedSpaced]) writeFileSync(join(dir, file), "const 值 = 0;\n");
		writeFileSync(join(dir, ".gitignore"), "dist/\n\\ ignored.txt\\ \n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "path fixtures"], false);

		const record = wt.createWorktree({ root: dir, taskId: "t-path-fidelity" });
		const untrackedSpaced = " leading.js ";
		const untrackedChinese = "新增.ts";
		for (const file of [trackedChinese, trackedSpaced]) writeFileSync(join(record.path, file), "改过\n");
		for (const file of [untrackedSpaced, untrackedChinese]) writeFileSync(join(record.path, file), "新增\n");

		const listed = wt.listChangedFiles(record.path);
		const expected = [trackedChinese, trackedSpaced, untrackedSpaced, untrackedChinese];
		for (const file of expected) assert(listed.includes(file), `变更回执应原样保留 ${JSON.stringify(file)}：${JSON.stringify(listed)}`);
		assert(!listed.some((file) => file.includes('"') || /\\[0-7]{3}/.test(file)), `不该出现 Git 八进制转义：${JSON.stringify(listed)}`);

		// 已提交路径（diff baseCommit..HEAD）同样不能失真。
		wt.git(record.path, ["add", "-A"], false);
		wt.git(record.path, ["commit", "-q", "-m", "交付"], false);
		const committed = wt.listChangedFiles(record.path, record.baseCommit);
		for (const file of expected) assert(committed.includes(file), `已提交回执应原样保留 ${JSON.stringify(file)}：${JSON.stringify(committed)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：带前导空格的被忽略交付物必须被认出并保留现场", () => {
	const dir = freshRepo("wt-ignored-space");
	try {
		writeFileSync(join(dir, ".gitignore"), "\\ ignored.txt\\ \n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore leading-space delivery"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-space" });
		const ignoredName = " ignored.txt ";
		// 只放这一份被忽略交付物：`ls-files -z` 的第一条就带前导空格，trim 会把它吃掉。
		writeFileSync(join(record.path, ignoredName), "交付物\n");
		try {
			const artifacts = wt.ignoredArtifacts(record.path);
			assert(artifacts.ok, `检测应成功：${JSON.stringify(artifacts)}`);
			assert(artifacts.files.includes(ignoredName), `应原样认出前导空格交付物：${JSON.stringify(artifacts)}`);
			assert(wt.shouldKeepWorktree(artifacts), "有被忽略交付物时必须保留现场");
			const validity = wt.inspectWorktreeValidity(record);
			assert(validity.valid, `清理判据必须保留现场：${JSON.stringify(validity)}`);
			const merged = wt.mergeWorktree(record);
			assert(merged.ok, `空提交的合并应成功：${JSON.stringify(merged)}`);
			assert(merged.ignoredOk && merged.ignored?.includes(ignoredName), `合并回执应点名交付物：${JSON.stringify(merged)}`);
			assert(existsSync(join(record.path, ignoredName)), "交付物必须仍可读取");
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：被忽略的断链交付物按目录项本身保留现场", () => {
	const dir = freshRepo("wt-ignored-dangling");
	try {
		writeFileSync(join(dir, ".gitignore"), "release-link\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-q", "-m", "ignore dangling delivery"], false);
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-dangling" });
		const linkName = "release-link";
		const linkPath = join(record.path, linkName);
		// 断链：链接本身存在，目标不存在。follow 的 existsSync 会说不存在。
		symlinkSync("missing-target", linkPath);
		try {
			assert(!existsSync(linkPath), "前置：断链目标不存在，existsSync 必须为 false");
			assert(lstatSync(linkPath).isSymbolicLink(), "前置：目录项本身是一条符号链接");
			const artifacts = wt.ignoredArtifacts(record.path);
			assert(artifacts.ok, `检测应成功：${JSON.stringify(artifacts)}`);
			assert(artifacts.files.includes(linkName), `断链也是被忽略交付物，必须点名：${JSON.stringify(artifacts)}`);
			assert(wt.shouldKeepWorktree(artifacts), "断链交付物也必须保留现场");
			const validity = wt.inspectWorktreeValidity(record);
			assert(validity.valid, `断链交付物不能被判成空目录：${JSON.stringify(validity)}`);
			const merged = wt.mergeWorktree(record);
			assert(merged.ok, `空提交的合并应成功：${JSON.stringify(merged)}`);
			assert(merged.ignoredOk && merged.ignored?.includes(linkName), `合并回执应点名断链：${JSON.stringify(merged)}`);
			assert(lstatSync(linkPath).isSymbolicLink(), "清理前断链必须原样保留");
		} finally {
			wt.removeWorktree(record, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：主目录快照对比保留中文与空格路径", () => {
	const dir = freshRepo("wt-snapshot-paths");
	try {
		const before = wt.snapshotWorkingTree(dir);
		const committed = ["中文.ts", " 带空格.js "];
		for (const file of committed) writeFileSync(join(dir, file), "x\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "新增"], false);
		const after = wt.diffWorkingTreeSnapshot(dir, before);
		for (const file of committed) assert(after.includes(file), `快照对比应保留已提交路径 ${JSON.stringify(file)}：${JSON.stringify(after)}`);

		const mid = wt.snapshotWorkingTree(dir);
		const uncommitted = " 未提交.ts ";
		writeFileSync(join(dir, uncommitted), "y\n");
		const delta = wt.diffWorkingTreeSnapshot(dir, mid);
		assert(delta.includes(uncommitted), `快照对比应保留未提交路径：${JSON.stringify(delta)}`);
		assert(!delta.some((file) => file.includes('"')), `快照对比不该出现转义引号：${JSON.stringify(delta)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：分支里含嵌套 Steward 状态提交时也拒绝自动合并", () => {
	const dir = freshRepo("wt-nested-history");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-nested-history" });
		const file = "pkg/a/.pi/steward/team.json";
		mkdirSync(join(record.path, file, ".."), { recursive: true });
		writeFileSync(join(record.path, file), "nested state fixture\n");
		wt.git(record.path, ["add", "--", file], false);
		wt.git(record.path, ["commit", "-m", "nested state fixture"], false);
		writeFileSync(join(record.path, "README.md"), "keep for review\n");
		const result = wt.mergeWorktree(record);
		assert(!result.ok && result.reason.includes("Steward 状态"), `嵌套状态提交也应被历史守卫拦下：${JSON.stringify(result)}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === record.baseCommit, "拒绝后主分支保持原样");
		assert(existsSync(record.path), "保留工作树供处理");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：冲突时保留现场并上报，不静默丢弃", () => {
	const dir = freshRepo("wt-conflict");
	const record = wt.createWorktree({ root: dir, taskId: "t-par-2" });
	writeFileSync(join(record.path, "README.md"), "隔离版本的改法\n");
	// 主目录也改了同一行并提交：合并必然冲突。
	writeFileSync(join(dir, "README.md"), "主目录版本的改法\n");
	wt.git(dir, ["add", "-A"]);
	wt.git(dir, ["commit", "-q", "-m", "boss 的改动"]);
	const merged = wt.mergeWorktree(record);
	assert(!merged.ok, "冲突时应报失败");
	assert((merged.conflicting ?? []).some((f) => /README\.md/.test(f)), `应列出冲突文件：${JSON.stringify(merged)}`);
	// 现场保留：worktree 目录与分支都还在，冲突标记留在主目录里。
	assert(existsSync(record.path), "冲突后 worktree 不该被删");
	assert(wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "冲突后临时分支不该被删");
	assert(/<<<<<<<|=======/.test(readFileSync(join(dir, "README.md"), "utf8")), "主目录应留着冲突现场");
	// 本次冲突与「主目录本来就有未完成合并」必须能区分开。
	assert(merged.reason.includes("本次合并产生冲突"), `本次冲突要带前缀说明：${merged.reason}`);
	assert(/git reset --merge/.test(merged.reason), `根分支默认 squash 冲突应给出 git reset --merge 建议：${merged.reason}`);
	assert(merged.reason.includes("README.md"), `本次冲突要列出冲突文件：${merged.reason}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：主目录残留 MERGE_HEAD 时合并前就拦下，不做任何改动", () => {
	const dir = freshRepo("wt-stale-merge");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-stale" });
		// 交付用新文件：避免与主目录那次冲突（README.md）叠在一起。
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 在主目录制造一次与任务无关的冲突合并，留下 MERGE_HEAD 现场（相当于用户上次没收拾完）。
		wt.git(dir, ["switch", "-c", "side", record.baseCommit], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-", "--discard-changes"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["merge", "side"]);
		assert(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：主目录应停在未完成合并");
		const mainHead = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const mergeHead = wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).stdout;
		const branchTip = wt.git(dir, ["rev-parse", "--verify", record.branch]).stdout;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `主目录有未完成合并时不该尝试合并：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的合并"), `reason 应说明主目录有未完成合并：${merged.reason}`);
		assert(/git merge --abort/.test(merged.reason), `应给出 abort 建议：${merged.reason}`);
		assert(merged.reason.includes("本次没有对主目录做任何改动"), `应说明没有改动主目录：${merged.reason}`);
		assert((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`);
		// 关键证据：根本没跑 git merge —— 否则会冒出 "Merging is not possible" 这类含糊文案。
		assert(!merged.reason.includes("Merging is not possible"), `不该把 git 的含糊报错透给用户：${merged.reason}`);
		assert(!merged.reason.includes("原始信息"), "前置拦截不应带 git merge 的原始输出");
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === mainHead, "主目录 HEAD 不该变");
		assert(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).stdout === mergeHead, "MERGE_HEAD 应保持原值");
		assert(wt.git(dir, ["rev-parse", "--verify", record.branch]).stdout === branchTip, "任务分支打点不该变");
		assert(/<<<<<<<|=======/.test(readFileSync(join(dir, "README.md"), "utf8")), "用户冲突现场不该被动");
		// 收拾现场（只在临时仓库内），证明新行为不是靠残留现场"卡死"。
		wt.git(dir, ["merge", "--abort"], false);
		const after = wt.mergeWorktree(record);
		assert(after.ok, `abort 后应能正常合并：${JSON.stringify(after)}`);
		assert(readFileSync(join(dir, "delivered.txt"), "utf8") === "隔离里的交付\n", "合并后主目录应有隔离改动");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：索引仍有 unmerged 但没有 MERGE_HEAD 时，只报现场不猜 abort 参数", () => {
	const dir = freshRepo("wt-unmerged-only");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-unmerged-only" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		wt.git(dir, ["switch", "-c", "side", record.baseCommit], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-", "--discard-changes"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["merge", "side"]);
		// 用户删掉了 MERGE_HEAD 却没解索引：现场还在，但已看不出是 merge 还是别的操作留下的。
		rmSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim()), { force: true });
		assert(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：MERGE_HEAD 已清");
		assert(wt.git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length > 0, "前置条件：索引仍有 unmerged");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `索引 unmerged 也应拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("索引里还有未合并的条目"), `应说明索引仍有未合并条目：${merged.reason}`);
		assert(!/git merge --abort|git rebase --abort|git cherry-pick --abort/.test(merged.reason), `类型拿不准时不该猜 abort 参数：${merged.reason}`);
		assert(merged.reason.includes("git status"), `应建议用 git status 看清来源：${merged.reason}`);
		assert((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head, "拦下时主目录 HEAD 不该变");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：rebase 现场只建议 rebase --abort，不给 merge --abort", () => {
	const dir = freshRepo("wt-rebase");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-rebase" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 造一次 rebase 冲突（与任务无关，纯属用户上次没收拾完的现场）。
		wt.git(dir, ["switch", "-c", "rs", record.baseCommit], false);
		writeFileSync(join(dir, "README.md"), "rs 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "rs"], false);
		wt.git(dir, ["switch", "-q", record.base], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["rebase", "rs"]);
		assert(wt.git(dir, ["rev-parse", "--verify", "REBASE_HEAD"]).ok, "前置条件：应停在 rebase 现场");
		assert(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：rebase 现场没有 MERGE_HEAD");
		assert(wt.git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length > 0, "前置条件：索引有 unmerged");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `rebase 现场应拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的 rebase"), `应说明是 rebase 现场：${merged.reason}`);
		assert(/git rebase --abort/.test(merged.reason), `应建议 git rebase --abort：${merged.reason}`);
		assert(!/git merge --abort/.test(merged.reason), `rebase 现场不能建议 merge --abort：${merged.reason}`);
		assert((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head, "拦下时主目录 HEAD 不该变");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：cherry-pick 现场只建议 cherry-pick --abort", () => {
	const dir = freshRepo("wt-cherry-pick");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-cherry-pick" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		wt.git(dir, ["switch", "-c", "cp", record.baseCommit], false);
		writeFileSync(join(dir, "README.md"), "cp 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "cp"], false);
		wt.git(dir, ["switch", "-q", record.base], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["cherry-pick", "cp"]);
		assert(wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "前置条件：应停在 cherry-pick 现场");
		assert(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：cherry-pick 现场没有 MERGE_HEAD");
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `cherry-pick 现场应拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的 cherry-pick"), `应说明是 cherry-pick 现场：${merged.reason}`);
		assert(/git cherry-pick --abort/.test(merged.reason), `应建议 git cherry-pick --abort：${merged.reason}`);
		assert(!/git merge --abort|git rebase --abort/.test(merged.reason), `cherry-pick 现场不该给别的 abort：${merged.reason}`);
		assert((merged.conflicting ?? []).includes("README.md"), `应列出冲突文件：${JSON.stringify(merged)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：非冲突的 merge 失败原样透传 git 输出，不套「本次冲突」文案", () => {
	const dir = freshRepo("wt-plain-fail");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-plain-fail" });
		writeFileSync(join(record.path, "README.md"), "隔离里的改法\n");
		// 主目录改同一个文件但不提交：git merge 会因「local changes would be overwritten」拒绝，
		// 这条路径既不产生 MERGE_HEAD 也不产生 unmerged 条目（显式 allowDirtyMain 以测底层 git 失败透传）。
		writeFileSync(join(dir, "README.md"), "主目录未提交的改法\n");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record, { allowDirtyMain: true });
		assert(!merged.ok, `脏工作区应报失败：${JSON.stringify(merged)}`);
		assert(!merged.reason.includes("本次合并产生冲突"), `普通失败不能自造冲突文案：${merged.reason}`);
		assert(merged.reason.includes("Your local changes to the following files would be overwritten"), `应原样保留 git 原始错误：${merged.reason}`);
		assert(!merged.reason.includes("git merge --abort"), `普通失败不该附 abort 建议：${merged.reason}`);
		assert((merged.conflicting ?? []).length === 0, `普通失败不该编出冲突文件：${JSON.stringify(merged)}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head, "普通失败不该动主目录 HEAD");
		assert(!wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "普通失败不该留下 MERGE_HEAD");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：链接 checkout（.git 是文件）时也按 git 解析的路径认出 MERGE_HEAD", () => {
	const dir = freshRepo("wt-gitfile");
	const linked = join(dir, "linked");
	try {
		wt.git(dir, ["worktree", "add", "-q", "-b", "feature", linked], false);
		assert(existsSync(linked), "链接 checkout 应建好");
		assert(!existsSync(join(linked, ".git", "MERGE_HEAD")), "前置条件：链接 checkout 里 .git 是文件，硬拼路径找不到 MERGE_HEAD");
		// 在链接 checkout 里制造冲突合并：MERGE_HEAD 落在主仓库的 worktrees/<name>/ 下。
		writeFileSync(join(linked, "README.md"), "linked 分支\n");
		wt.git(linked, ["commit", "-qam", "feature"], false);
		wt.git(dir, ["switch", "-c", "other", "main"], false);
		writeFileSync(join(dir, "README.md"), "other 分支\n");
		wt.git(dir, ["commit", "-qam", "other"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		wt.git(linked, ["merge", "other"]);
		assert(wt.git(linked, ["rev-parse", "--verify", "MERGE_HEAD"]).ok, "前置条件：链接 checkout 应停在未完成合并");
		// 把冲突文件 add 掉，只留 MERGE_HEAD —— 这样只有 MERGE_HEAD 这条判据能拦住，
		// 而它必须靠 `git rev-parse --git-path` 才找得到。
		writeFileSync(join(linked, "README.md"), "已解决\n");
		wt.git(linked, ["add", "README.md"], false);
		assert(wt.git(linked, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().length === 0, "前置条件：索引已无 unmerged");
		const record = wt.createWorktree({ root: linked, taskId: "t-gitfile", allowDirty: true });
		writeFileSync(join(record.path, "README.md"), "隔离里的交付\n");
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok && merged.reason.includes("未完成的合并"), `链接 checkout 的 MERGE_HEAD 也应拦下：${JSON.stringify(merged)}`);
		const gitPath = wt.git(linked, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim();
		// 链接 checkout 下 git 给的是绝对路径，不能再拼一次 root。
		const resolved = gitPath.startsWith("/") ? gitPath : join(linked, gitPath);
		assert(existsSync(resolved), `MERGE_HEAD 仍在原位（没被我们动过）：${resolved}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：git am 现场给 git am --abort，不给必失败的 rebase --abort", () => {
	const dir = freshRepo("wt-am");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-am" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 造一个打不上的补丁：side 分支改了 README，主目录也改了同一行。
		wt.git(dir, ["switch", "-qc", "side"], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		const patch = wt.git(dir, ["format-patch", "-1", "--stdout"], false).stdout;
		wt.git(dir, ["switch", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		writeFileSync(join(dir, "p.patch"), `${patch}\n`);
		const am = wt.git(dir, ["am", "p.patch"]);
		assert(!am.ok, `前置条件：git am 应打不上：${JSON.stringify(am)}`);
		assert(wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/applying"]).ok, "前置条件：应留下 rebase-apply");
		assert(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/applying"]).stdout.trim())), "前置条件：应留下 applying");
		assert(!wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).ok || !existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).stdout.trim())), "前置条件：am 现场不该有 rebasing");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const index = wt.git(dir, ["ls-files", "-s"]).stdout;
		const mergeHeadBefore = wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `am 现场应拦下：${JSON.stringify(merged)}`);
		assert(/git am/.test(merged.reason), `reason 应说明 am 现场：${merged.reason}`);
		assert(merged.reason.includes("git am --abort"), `应给 git am --abort：${merged.reason}`);
		assert(!merged.reason.includes("git rebase --abort"), `不能给必失败的 rebase --abort：${merged.reason}`);
		assert(!merged.reason.includes("Merging is not possible"), `不该把 git 的含糊报错透给用户：${merged.reason}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head, "am 现场的 HEAD 不该变");
		assert(wt.git(dir, ["ls-files", "-s"]).stdout === index, "am 现场的索引不该变");
		assert(wt.git(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).ok === mergeHeadBefore, "MERGE_HEAD 状态不该变");
		// 照着提示真跑一次：这个提示必须能真收拾现场（并删掉测试构造用的临时补丁文件）。
		wt.git(dir, ["am", "--abort"], false);
		rmSync(join(dir, "p.patch"), { force: true });
		assert(!existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply"]).stdout.trim())), "提示的 git am --abort 应能清掉现场");
		const after = wt.mergeWorktree(record);
		assert(after.ok, `收拾现场后应能正常合并：${JSON.stringify(after)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：git rebase --apply 现场仍判 rebase，不被 am 判据误伤", () => {
	const dir = freshRepo("wt-rebase-apply");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-rebase-apply" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		wt.git(dir, ["switch", "-qc", "side"], false);
		writeFileSync(join(dir, "README.md"), "side 分支的改法\n");
		wt.git(dir, ["commit", "-qam", "side"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["rebase", "--apply", "side"]);
		assert(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "rebase-apply/rebasing"]).stdout.trim())), "前置条件：应留下 rebase-apply/rebasing");
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `rebase --apply 现场应拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的 rebase"), `应判成 rebase：${merged.reason}`);
		assert(merged.reason.includes("git rebase --abort"), `应给 git rebase --abort：${merged.reason}`);
		assert(!merged.reason.includes("git am --abort"), `不该误报成 am：${merged.reason}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：revert 现场给 git revert --abort，不落回含糊的 unmerged", () => {
	const dir = freshRepo("wt-revert");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-revert" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 三个提交后回退中间那个：反向补丁打不上，留 REVERT_HEAD + unmerged。
		writeFileSync(join(dir, "f.txt"), "c1\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "c1"], false);
		writeFileSync(join(dir, "f.txt"), "c2\n");
		wt.git(dir, ["commit", "-qam", "c2"], false);
		writeFileSync(join(dir, "f.txt"), "c3\n");
		wt.git(dir, ["commit", "-qam", "c3"], false);
		wt.git(dir, ["revert", "--no-edit", "HEAD~1"]);
		assert(existsSync(join(dir, wt.git(dir, ["rev-parse", "--git-path", "REVERT_HEAD"]).stdout.trim())), "前置条件：应留下 REVERT_HEAD");
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `revert 现场应拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的 revert"), `应判成 revert：${merged.reason}`);
		assert(merged.reason.includes("git revert --abort"), `应给 git revert --abort：${merged.reason}`);
		assert(!merged.reason.includes("git merge --abort"), `不该建议 merge --abort：${merged.reason}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：批量 cherry-pick --no-commit 清空冲突后仍按 sequencer 拦下", () => {
	const dir = freshRepo("wt-sequencer-pick");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-seq-pick" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 两个都从 main 切出的提交改同一行：批量 --no-commit 在第二笔冲突，且不写 CHERRY_PICK_HEAD。
		for (const [branch, text] of [["pick-a", "pick-a\n"], ["pick-b", "pick-b\n"]]) {
			wt.git(dir, ["switch", "-qc", branch], false);
			writeFileSync(join(dir, "README.md"), text);
			wt.git(dir, ["commit", "-qam", branch], false);
			wt.git(dir, ["switch", "-q", "main"], false);
		}
		wt.git(dir, ["cherry-pick", "--no-commit", "pick-a", "pick-b"]);
		const todoPath = join(dir, wt.git(dir, ["rev-parse", "--git-path", "sequencer/todo"]).stdout.trim());
		assert(wt.git(dir, ["status", "--porcelain"]).stdout.includes("UU README.md"), "前置：应停在 cherry-pick 冲突");
		assert(!wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "前置：--no-commit 冲突时没有 CHERRY_PICK_HEAD");
		assert(existsSync(todoPath), "前置：应留下 sequencer/todo");
		assert(wt.pendingGitState(dir)?.kind === "cherry-pick", "冲突阶段就应按 sequencer 判成 cherry-pick");

		// 恢复冲突文件后工作区干净，但 cherry-pick 仍在进行。
		wt.git(dir, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(dir, ["add", "README.md"], false);
		assert(wt.dirtyProjectFiles(dir).files.length === 0, "前置：冲突恢复后项目文件应干净");
		assert(!wt.git(dir, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).ok, "前置：干净阶段仍没有 CHERRY_PICK_HEAD");
		assert(existsSync(todoPath), "前置：sequencer/todo 仍在");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `只剩 sequencer 的 cherry-pick 现场也必须拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的 cherry-pick"), `应判成 cherry-pick：${merged.reason}`);
		assert(merged.reason.includes("git cherry-pick --abort"), `应给 cherry-pick --abort：${merged.reason}`);
		assert(!merged.reason.includes("git merge --abort"), `不该退化成 merge --abort：${merged.reason}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head && wt.dirtyProjectFiles(dir).files.length === 0, "拦下时主目录不应被改动");
		wt.git(dir, ["cherry-pick", "--abort"], false);
		assert(!existsSync(todoPath), "提示的 git cherry-pick --abort 应能清掉 sequencer");
		const after = wt.mergeWorktree(record);
		assert(after.ok, `收拾现场后应能正常合并：${JSON.stringify(after)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：批量 revert 只剩 sequencer 时仍判 revert 并给 revert --abort", () => {
	const dir = freshRepo("wt-sequencer-revert");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-seq-revert" });
		writeFileSync(join(record.path, "delivered.txt"), "隔离里的交付\n");
		// 顺序提交 c1/c2 后回到 base 批量回退：第二笔冲突，--no-commit 留下 sequencer。
		wt.git(dir, ["switch", "-qc", "rev-c1"], false);
		writeFileSync(join(dir, "README.md"), "rev-c1\n");
		wt.git(dir, ["commit", "-qam", "rev-c1"], false);
		wt.git(dir, ["switch", "-qc", "rev-c2"], false);
		writeFileSync(join(dir, "README.md"), "rev-c2\n");
		wt.git(dir, ["commit", "-qam", "rev-c2"], false);
		wt.git(dir, ["switch", "-q", "main"], false);
		wt.git(dir, ["revert", "--no-commit", "rev-c1", "rev-c2"]);
		assert(wt.git(dir, ["status", "--porcelain"]).stdout.includes("UU README.md"), "前置：应停在 revert 冲突");
		wt.git(dir, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(dir, ["add", "README.md"], false);
		// 模拟 sequencer 独立于单条标记的阶段：清掉 REVERT_HEAD 后只看队列。
		wt.git(dir, ["update-ref", "-d", "REVERT_HEAD"], false);
		const todoPath = join(dir, wt.git(dir, ["rev-parse", "--git-path", "sequencer/todo"]).stdout.trim());
		assert(wt.dirtyProjectFiles(dir).files.length === 0, "前置：冲突恢复后项目文件应干净");
		assert(!wt.git(dir, ["rev-parse", "--verify", "REVERT_HEAD"]).ok, "前置：单条标记已不在");
		assert(existsSync(todoPath), "前置：sequencer/todo 仍在");
		assert(wt.pendingGitState(dir)?.kind === "revert", "只剩 sequencer 也应判成 revert");
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `只剩 sequencer 的 revert 现场也必须拦下：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未完成的 revert"), `应判成 revert：${merged.reason}`);
		assert(merged.reason.includes("git revert --abort"), `应给 git revert --abort：${merged.reason}`);
		wt.git(dir, ["revert", "--abort"], false);
		assert(!existsSync(todoPath), "提示的 git revert --abort 应能清掉 sequencer");
		const after = wt.mergeWorktree(record);
		assert(after.ok, `收拾现场后应能正常合并：${JSON.stringify(after)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：linked worktree 内的 sequencer 也能识别", () => {
	const dir = freshRepo("wt-sequencer-linked");
	let linked;
	try {
		linked = wt.createWorktree({ root: dir, taskId: "t-seq-linked" });
		for (const [branch, text] of [["link-pick-a", "link-a\n"], ["link-pick-b", "link-b\n"]]) {
			wt.git(linked.path, ["switch", "-qc", branch], false);
			writeFileSync(join(linked.path, "README.md"), text);
			wt.git(linked.path, ["commit", "-qam", branch], false);
			wt.git(linked.path, ["switch", "-q", linked.branch], false);
		}
		wt.git(linked.path, ["cherry-pick", "--no-commit", "link-pick-a", "link-pick-b"]);
		wt.git(linked.path, ["checkout", "HEAD", "--", "README.md"], false);
		wt.git(linked.path, ["add", "README.md"], false);
		assert(wt.git(linked.path, ["status", "--porcelain"]).stdout.trim() === "", "前置：linked worktree 工作区应干净");
		assert(wt.pendingGitState(linked.path)?.kind === "cherry-pick", "应通过 worktree 私有 gitdir 找到 sequencer/todo");
		wt.git(linked.path, ["cherry-pick", "--abort"], false);
		assert(wt.pendingGitState(linked.path) === undefined, "abort 后 sequencer 现场应消失");
	} finally {
		if (linked) wt.removeWorktree(linked, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：本次冲突时如实说明隔离目录已提交 steward 提交", () => {
	const dir = freshRepo("wt-iso-commit");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-iso" });
		// 隔离目录留未提交改动：mergeWorktree 会先 add + commit 到隔离分支。
		writeFileSync(join(record.path, "README.md"), "隔离里的改法\n");
		const before = wt.git(record.path, ["rev-parse", "HEAD"]).stdout;
		assert(wt.isDirty(record.path), "前置条件：隔离目录应有未提交改动");
		writeFileSync(join(dir, "README.md"), "主目录的改法\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "main"], false);
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `冲突应报失败：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("已在隔离目录把改动提交为 steward: t-iso（未合并）"), `文案要如实说已提交：${merged.reason}`);
		assert(!merged.reason.includes("没有动隔离目录"), `不能再写「没有动隔离目录」：${merged.reason}`);
		assert(!merged.reason.includes("未产生新提交"), `本次确实产生了新提交：${merged.reason}`);
		const after = wt.git(record.path, ["rev-parse", "HEAD"]).stdout;
		assert(after !== before, "隔离分支应多出一条提交");
		assert(wt.git(record.path, ["rev-list", "--count", `${before}..HEAD`]).stdout === "1", "隔离分支应正好多一条提交");
		const subject = wt.git(record.path, ["log", "-1", "--format=%s"]).stdout;
		assert(subject === "steward: t-iso", `提交说明应是 steward: t-iso：${subject}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：拒绝错分支合并，建树重试保留原 checkout", async () => {
	const dir = freshRepo("wt-wrong-branch");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-branch" });
		writeFileSync(join(record.path, "README.md"), "留在隔离目录\n");
		wt.git(dir, ["switch", "-c", "other"], false);
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok && merged.reason.includes("main"), "必须先回到登记的基线分支");
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head, "其它分支的 HEAD 应保持原样");
		assert(wt.isDirty(record.path), "拒绝时也不能在任务目录自动提交");
		let refused = false;
		try { wt.createWorktree({ root: dir, taskId: "t-branch" }); } catch { refused = true; }
		assert(refused && readFileSync(join(record.path, "README.md"), "utf8") === "留在隔离目录\n", "重试不能删除同名 checkout");

		// add 失败（hook 退出非零 / 磁盘满）时目录、登记、分支可能都已落地：必须回滚，
		// 否则同一 taskId 的重试永远被挡（R-12）。
		const rollbackDir = freshRepo("wt-add-rollback");
		try {
			const failId = "t-add-fail";
			const failPath = wt.worktreePath(rollbackDir, failId);
			const failBranch = wt.worktreeBranch(failId);
			const hook = join(rollbackDir, ".git", "hooks", "post-checkout");
			writeFileSync(hook, "#!/bin/sh\nexit 1\n");
			chmodSync(hook, 0o755);
			let addError;
			try {
				wt.createWorktree({ root: rollbackDir, taskId: failId });
			} catch (caught) {
				addError = caught;
			}
			assert(addError !== undefined, "hook 失败时应向调用方报错");
			assert(!existsSync(failPath), `失败后不得留下 worktree 目录：${failPath}`);
			assert(!wt.git(rollbackDir, ["show-ref", "--verify", "--quiet", `refs/heads/${failBranch}`]).ok, `失败后不得留下挡路分支：${failBranch}`);
			rmSync(hook, { force: true });
			const retried = wt.createWorktree({ root: rollbackDir, taskId: failId });
			assert(existsSync(retried.path), "回滚后同一 taskId 重试应成功");
			wt.removeWorktree(retried, { force: true });

			// 只剩分支的残留：失败回滚一并清掉，不抛 branch already exists。
			const staleId = "t-stale-branch";
			const staleBranch = wt.worktreeBranch(staleId);
			wt.git(rollbackDir, ["branch", staleBranch, "HEAD"], false);
			let firstStale;
			try {
				wt.createWorktree({ root: rollbackDir, taskId: staleId });
			} catch (caught) {
				firstStale = caught;
			}
			assert(firstStale !== undefined, "stale 分支挡路时应报错");
			assert(!wt.git(rollbackDir, ["show-ref", "--verify", "--quiet", `refs/heads/${staleBranch}`]).ok, "stale 且无产出的分支应在失败回滚时删掉");
			const staleRec = wt.createWorktree({ root: rollbackDir, taskId: staleId });
			assert(existsSync(staleRec.path), "清掉 stale 分支后重试应成功");
			wt.removeWorktree(staleRec, { force: true });

			// 建树期间的 git 子进程不能攥着 state 锁：否则另一前台会话结单时
			// acquireProjectLock(timeout:0) 立刻抛 ProjectBusyError，用户看到的是「请稍后重试」（R-22）。
			const lockfreeDir = freshRepo("wt-lockfree");
			const probeOut = `${lockfreeDir}-lockfree-probe`;
			const lockHook = join(lockfreeDir, ".git", "hooks", "post-checkout");
			try {
				// post-checkout 正好落在「建树中途」：让另一个进程趁这个窗口去抢 state 锁，结果写进 probeOut。
				writeFileSync(
					lockHook,
					[
						"#!/bin/sh",
						`node --input-type=module -e "import { writeFileSync } from 'node:fs'; const [mod, lock, out] = process.argv.slice(1); const { acquireProjectLock } = await import(mod); try { const release = acquireProjectLock(lock, 'exclusive'); release(); writeFileSync(out, 'free'); } catch (error) { writeFileSync(out, error.constructor?.name ?? error.name); }" "${pathToFileURL(join(buildDir, "project/lock.js")).href}" "${join(stewardPaths(lockfreeDir).locks, "state.sqlite")}" "${probeOut}"`,
						"exit 0",
						"",
					].join("\n"),
				);
				chmodSync(lockHook, 0o755);
				const lockfreeRec = wt.createWorktree({ root: lockfreeDir, taskId: "t-lockfree" });
				assert(existsSync(lockfreeRec.path), "建树本身应成功");
				const probe = existsSync(probeOut) ? readFileSync(probeOut, "utf8") : "missing";
				assert(probe === "free", `建树期间不得占着 state 锁，另一个进程拿到的是 ${probe}`);
				assert(wt.loadWorktrees(lockfreeDir).length === 1, "登记仍应落盘");
				wt.removeWorktree(lockfreeRec, { force: true });
			} finally {
				rmSync(lockfreeDir, { recursive: true, force: true });
				rmSync(probeOut, { force: true });
			}

			// 同 taskId 并发建树：只能有一个成功，另一个必须被「已有待验收 worktree」挡住（锁外建树也不得削弱互斥）。
			const raceDir = freshRepo("wt-race");
			try {
				const script = `import { createWorktree } from ${JSON.stringify(pathToFileURL(join(buildDir, "workflow/worktree.js")).href)}; try { const r = createWorktree({ root: process.argv[1], taskId: "t-race" }); console.log(JSON.stringify({ ok: true, path: r.path })); } catch (error) { console.log(JSON.stringify({ ok: false, message: error.message })); }`;
				const run = () =>
					new Promise((resolve, reject) => {
						const child = spawn(process.execPath, ["--input-type=module", "-e", script, raceDir], { stdio: ["ignore", "pipe", "pipe"] });
						let out = "";
						child.stdout.on("data", (chunk) => {
							out += chunk;
						});
						child.on("error", reject);
						child.on("close", () => {
							try {
								resolve(JSON.parse(out.trim()));
							} catch {
								reject(new Error(`子进程输出不是 JSON：${out}`));
							}
						});
					});
				const results = await Promise.all([run(), run()]);
				const winners = results.filter((r) => r.ok);
				assert(winners.length === 1, `同 taskId 并发建树只能成功一个：${JSON.stringify(results)}`);
				const loser = results.find((r) => !r.ok);
				assert(loser.message.includes("已有待验收 worktree"), `落败方必须报已有待验收 worktree：${loser.message}`);
				assert(existsSync(winners[0].path), "落败方不得删掉赢家刚建好的 checkout");
				const raceRecord = wt.loadWorktrees(raceDir)[0];
				assert(raceRecord !== undefined, "赢家的登记仍应落盘");
				wt.removeWorktree(raceRecord, { force: true });
			} finally {
				rmSync(raceDir, { recursive: true, force: true });
			}

			// 占位文件的生命周期：持有者活着就挡住并点出 .claim 路径；持有者被 kill 留下的死 pid 不能永久占住 taskId。
			const claimDir = freshRepo("wt-claim");
			try {
				const claimPath = `${wt.worktreePath(claimDir, "t-claim")}.claim`;
				mkdirSync(dirname(claimPath), { recursive: true });
				const blockedBy = (taskId) => {
					try {
						wt.createWorktree({ root: claimDir, taskId });
						return "";
					} catch (error) {
						return error.message;
					}
				};
				// 空内容 = 持有者刚 `open(wx)` 还没写 pid：宽限窗口内一律当活占位，既不能抢也不能删。
				writeFileSync(claimPath, "");
				const emptyBlocked = blockedBy("t-claim");
				assert(emptyBlocked.includes("已有待验收 worktree") && emptyBlocked.includes(".claim"), `空内容的活占位必须挡住：${emptyBlocked || "（没报错）"}`);
				assert(existsSync(claimPath), "输方不得删掉别人的占位文件");
				writeFileSync(claimPath, String(process.pid));
				const blocked = blockedBy("t-claim");
				assert(blocked.includes("已有待验收 worktree") && blocked.includes(".claim"), `活着的持有者必须挡住并在报错里点出占位文件：${blocked || "（没报错）"}`);
				const dying = spawn(process.execPath, ["-e", ""]);
				const deadPid = dying.pid;
				await new Promise((resolve) => dying.on("close", resolve));
				writeFileSync(claimPath, String(deadPid));
				const rebuilt = wt.createWorktree({ root: claimDir, taskId: "t-claim" });
				assert(existsSync(rebuilt.path), "陈旧占位（死 pid）不得永久占住 taskId，应能重新建树");
				// 占位文件是建树期的临时件，扫盘兜底不得把它当孤儿目录收成幽灵记录。
				writeFileSync(claimPath, String(process.pid));
				const listed = wt.loadWorktrees(claimDir);
				assert(!listed.some((record) => record.taskId === "t-claim.claim" || record.path.endsWith(".claim")), `扫盘不得收录 .claim：${listed.map((record) => record.taskId).join(",")}`);
				rmSync(claimPath, { force: true });
				wt.removeWorktree(rebuilt, { force: true });
			} finally {
				rmSync(claimDir, { recursive: true, force: true });
			}
		} finally {
			rmSync(rollbackDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：陈旧占位回收走原子夺权，败者不得回滚赢家 checkout（R-24）", async () => {
	// 双进程同一瞬间撞上同一个死 pid 残骸：回收若先 rmSync 再 wx，两边会互删对方的新占位、双双进 add，
	// 败者撞 ref 锁后发现 stderr 不含路径，还会把赢家刚建好的 checkout 一起回滚掉。
	for (let round = 0; round < 6; round += 1) {
		const raceDir = freshRepo(`wt-seize-${round}`);
		try {
			const taskPath = wt.worktreePath(raceDir, "t-seize");
			mkdirSync(dirname(taskPath), { recursive: true });
			const dying = spawn(process.execPath, ["-e", ""]);
			const deadPid = dying.pid;
			await new Promise((resolve) => dying.on("close", resolve));
			writeFileSync(`${taskPath}.claim`, String(deadPid));
			const script = `import { existsSync, writeFileSync } from "node:fs"; import { createWorktree } from ${JSON.stringify(pathToFileURL(join(buildDir, "workflow/worktree.js")).href)}; const [dir, tag] = process.argv.slice(1); writeFileSync(dir + "/ready-" + tag, ""); const sleeper = new Int32Array(new SharedArrayBuffer(4)); while (!existsSync(dir + "/go")) Atomics.wait(sleeper, 0, 0, 1); try { const r = createWorktree({ root: dir, taskId: "t-seize" }); writeFileSync(dir + "/out-" + tag, JSON.stringify({ ok: true, path: r.path })); } catch (error) { writeFileSync(dir + "/out-" + tag, JSON.stringify({ ok: false, message: error.message })); }`;
			const run = (tag) =>
				new Promise((resolve, reject) => {
					const child = spawn(process.execPath, ["--input-type=module", "-e", script, raceDir, tag], { stdio: ["ignore", "pipe", "pipe"] });
					child.on("error", reject);
					child.on("close", resolve);
				});
			const both = Promise.all([run("a"), run("b")]);
			// 先等两边都站到起跑线，再放闸，让夺权窗口真正重叠。
			while (!existsSync(join(raceDir, "ready-a")) || !existsSync(join(raceDir, "ready-b"))) await new Promise((resolve) => setTimeout(resolve, 2));
			writeFileSync(join(raceDir, "go"), "");
			await both;
			const results = ["a", "b"].map((tag) => JSON.parse(readFileSync(join(raceDir, `out-${tag}`), "utf8")));
			const winners = results.filter((result) => result.ok);
			assert(winners.length === 1, `双进程抢同一残骸只能有一个建树成功：${JSON.stringify(results)}`);
			assert(existsSync(winners[0].path), "败者不得回滚赢家刚建好的 checkout");
			assert(wt.loadWorktrees(raceDir).length === 1, "赢家的登记应恰好一份");
			wt.removeWorktree(wt.loadWorktrees(raceDir)[0], { force: true });
		} finally {
			rmSync(raceDir, { recursive: true, force: true });
		}
	}
});

/**
 * 造「占位落盘早于本进程出生」的陈旧占位时间：既超龄，又保证占位里的活 pid 确实是复用的。
 * 只写 now-11min 不够：整轮单测跑过 11 分钟后，测试进程本身就比占位老，复用现场就造不出来了。
 */
const staleClaimTime = () =>
	Math.min(Date.now() - 11 * 60_000, Date.now() - process.uptime() * 1000 - 120_000) / 1000;

await check("worktree：崩溃残骸撞 PID 复用不永久占住 taskId，prune 只回收 stale 占位（R-25）", () => {
	const dir = freshRepo("wt-pid-reuse");
	try {
		const old = staleClaimTime();
		const taskPath = wt.worktreePath(dir, "t-pid");
		mkdirSync(dirname(taskPath), { recursive: true });
		// 占位里是我自己的活 pid，但其实是崩溃残骸被别的进程复用了 PID：只靠 kill(pid,0) 会永远判活。
		writeFileSync(`${taskPath}.claim`, String(process.pid));
		utimesSync(`${taskPath}.claim`, old, old);
		const rebuilt = wt.createWorktree({ root: dir, taskId: "t-pid" });
		assert(existsSync(rebuilt.path), "超龄占位（PID 复用）应判陈旧，不得永久占住 taskId");
		wt.removeWorktree(rebuilt, { force: true });

		const stale = `${wt.worktreePath(dir, "t-prune")}.claim`;
		const live = `${wt.worktreePath(dir, "t-live")}.claim`;
		writeFileSync(stale, String(process.pid));
		utimesSync(stale, old, old);
		writeFileSync(live, String(process.pid));
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		assert(pruned >= 1 && !existsSync(stale), "git 仓库下 prune 也要回收 stale 占位残骸");
		assert(existsSync(live), "活着持有者的占位一个都不许碰");
		rmSync(live, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 两段测试暂停点（判完→夺权、搬完→还回）的硬上界。子进程等父进程 ack 最多等这么久，
 * 超时即失败——绝不允许无界等待；父进程侧另有自己的 waitForChildFile 预算。
 */
const SEIZE_GATE_BUDGET_MS = 20_000;

/**
 * 造一个「已判陈旧、正停在夺权窗口里」的子进程现场。
 *
 * 父进程一律靠子进程写出的信号文件决定动手时机：固定 sleep 在宿主负载高、node 冷启慢时会错过窗口，
 * 早先的写法错过之后就卡在 `while (!existsSync(seized))` 里无限等，把整轮单测拖到全局超时。
 * `bootDelayMs` 只改测试脚本自己的启动节奏（模拟冷启/负载），不影响被测算代码。
 */
function spawnSeizeChild(dir, { bootDelayMs = 0, claimDelayMs = SEIZE_GATE_BUDGET_MS, restoreDelayMs = SEIZE_GATE_BUDGET_MS, body, outFile }) {
	// 两段暂停点都是握手：子进程先写 signal 报「我已停在窗口里」，父进程摆好现场后写 ack 才继续。
	// 这样父进程即使被暂停或负载卡住，窗口也不会自己关掉；两段各有明确上界（SEIZE_GATE_BUDGET_MS）。
	const signalFile = join(dir, "seize-signal");
	const ackFile = join(dir, "seize-ack");
	const restoreSignalFile = join(dir, "seize-restore-signal");
	const restoreAckFile = join(dir, "seize-restore-ack");
	const script = [
		'import { writeFileSync } from "node:fs";',
		`import { createWorktree } from ${JSON.stringify(pathToFileURL(join(buildDir, "workflow/worktree.js")).href)};`,
		"const [dir, outFile] = process.argv.slice(1);",
		bootDelayMs > 0 ? `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${bootDelayMs});` : "",
		body,
	]
		.filter(Boolean)
		.join("\n");
	const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, outFile], {
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			PI_STEWARD_TEST_CLAIM_DELAY_MS: String(claimDelayMs),
			PI_STEWARD_TEST_CLAIM_RESTORE_DELAY_MS: String(restoreDelayMs),
			PI_STEWARD_TEST_CLAIM_SIGNAL_FILE: signalFile,
			PI_STEWARD_TEST_CLAIM_ACK_FILE: ackFile,
			PI_STEWARD_TEST_CLAIM_RESTORE_SIGNAL_FILE: restoreSignalFile,
			PI_STEWARD_TEST_CLAIM_RESTORE_ACK_FILE: restoreAckFile,
		},
	});
	return { child, signalFile, ackFile, restoreSignalFile, restoreAckFile };
}

/** 父进程确认：窗口里要放的现场已经摆好，子进程可以继续了。 */
const ackSeize = (path) => writeFileSync(path, "1");

// 子进程侧公共尾巴：抢树的结果无论成败都写进 outFile，父进程按它断言而不是靠退出码猜。
const seizeBody = (taskId) =>
	[
		"let result;",
		"try {",
		`\tcreateWorktree({ root: dir, taskId: ${JSON.stringify(taskId)} });`,
		"\tresult = { ok: true };",
		"} catch (error) {",
		"\tresult = { ok: false, message: error.message };",
		"}",
		"writeFileSync(outFile, JSON.stringify(result));",
	].join("\n");

await check("worktree：判陈旧后占位被换手时，夺权者必须原样还回并认输（R-24）", async () => {
	const dir = freshRepo("wt-seize-handover");
	const claim = `${wt.worktreePath(dir, "t-handover")}.claim`;
	try {
		mkdirSync(dirname(claim), { recursive: true });
		const dying = spawn(process.execPath, ["-e", ""]);
		const deadPid = dying.pid;
		await new Promise((resolve) => dying.on("close", resolve));
		writeFileSync(claim, String(deadPid));
		const outFile = join(dir, "out.json");
		const spawned = spawnSeizeChild(dir, {
			body: seizeBody("t-handover"),
			outFile,
		});
		const child = spawned.child;
		const done = new Promise((resolve) => child.on("close", resolve));
		// 等子进程报「已判陈旧、停在夺权窗口里」，再用活 pid 换掉占位：
		// 残骸刚被回收、别人立刻抢到——夺权者不能把这份新占位一起搬走删掉。
		// 换手写完后才 ack，子进程不会在换手落盘之前就动手（固定 sleep 会因父进程被卡而错过窗口）。
		await waitForChildFile(spawned.signalFile, child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "夺权窗口信号" });
		writeFileSync(claim, String(process.pid));
		ackSeize(spawned.ackFile);
		// 第二段窗口：子进程已把「它判过的那份残骸」rename 走，停住等确认。这里什么都不改
		// （占位已经是我们的活 pid），立即 ack 让它去还回——还回只能用 linkSync，撞 EEXIST 认输。
		await waitForChildFile(spawned.restoreSignalFile, child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "夺权还回窗口信号" });
		ackSeize(spawned.restoreAckFile);
		await done;
		const result = JSON.parse(readFileSync(outFile, "utf8"));
		assert(!result.ok, `占位已被别人换手，夺权者必须认输：${JSON.stringify(result)}`);
		assert(/已有待验收/.test(result.message ?? ""), `认输要给出现场路径：${result.message}`);
		assert(existsSync(claim) && readFileSync(claim, "utf8").trim() === String(process.pid), "被换手后的活占位必须原样还回，不能被夺权者搬走删掉");
		assert(!existsSync(wt.worktreePath(dir, "t-handover")), "认输者不该给自己建出 checkout");
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：超龄占位按 /proc 复核 PID 复用，真长期持有者绝不能被夺（R-24/R-25）", () => {
	if (!existsSync("/proc/self/stat")) skip("没有 /proc，无法复核 pid 是不是占位落盘之后才启动的");
	const dir = freshRepo("wt-pid-watchdog");
	try {
		const old = staleClaimTime();
		const oldMs = old * 1000;
		// 复用现场：占位里的活 pid 是测试进程自己，但它比占位晚出生 → 不该算活持有者。
		const reuse = `${wt.worktreePath(dir, "t-reuse")}.claim`;
		mkdirSync(dirname(reuse), { recursive: true });
		writeFileSync(reuse, String(process.pid));
		utimesSync(reuse, old, old);
		// 容器/独立 PID 命名空间或刚开机的机器上 pid 1 可能比超龄阈值（10 分钟）更年轻，
		// 先核对 pid 1 启动时刻是否确实早于占位；早于占位时同时测真长期持有者，否则先断言复用回收再显式 skip。
		let pid1OlderThanClaim = false;
		try {
			const stat = readFileSync("/proc/1/stat", "utf8");
			const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
			const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
			if (Number.isFinite(ticks) && Number.isFinite(uptimeSec)) {
				const pid1StartMs = Date.now() - (uptimeSec - ticks / 100) * 1000;
				pid1OlderThanClaim = pid1StartMs < oldMs - 2_000;
			}
		} catch {
			pid1OlderThanClaim = false;
		}
		const keeper = `${wt.worktreePath(dir, "t-init")}.claim`;
		if (pid1OlderThanClaim) {
			writeFileSync(keeper, "1");
			utimesSync(keeper, old, old);
		}
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		assert(!existsSync(reuse), "占位里的 pid 晚于占位落盘 → PID 复用，应判陈旧回收");
		assert(pruned >= 1, `应回收复用残骸：pruned=${pruned}`);
		if (!pid1OlderThanClaim) skip("当前 PID 命名空间的 pid 1 存活不足 10 分钟，无法构造早于超龄占位的长期持有者");
		assert(existsSync(keeper), "真持有者（启动早于占位）再超龄也是活的，一个都不许夺");
		rmSync(keeper, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：prune 遇 EACCES 占位跳过、目录残骸照常回收，都不中断整轮（R-24）", async () => {
	const dir = freshRepo("wt-prune-unreadable");
	const worktrees = join(dir, ".pi/steward/teams/default/worktrees");
	const denied = join(worktrees, "t-denied.claim");
	try {
		mkdirSync(worktrees, { recursive: true });
		// EACCES：非 root 上 000 模式读不动。
		writeFileSync(denied, "999999");
		chmodSync(denied, 0o000);
		// EISDIR：占位名被占成目录，读出来是目录错误。
		const isDir = join(worktrees, "t-isdir.claim");
		mkdirSync(isDir, { recursive: true });
		const dying = spawn(process.execPath, ["-e", ""]);
		const deadPid = dying.pid;
		await new Promise((resolve) => dying.on("close", resolve));
		const dead = join(worktrees, "t-dead.claim");
		writeFileSync(dead, String(deadPid));
		const old = Date.now() / 1000 - 11 * 60;
		utimesSync(dead, old, old);
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		assert(!existsSync(dead), "读不动的占位不该拖住别的残骸回收");
		assert(existsSync(denied), "读不动的占位跳过即可，不该被删");
		assert(!existsSync(isDir), "占位名被占成目录时按残骸回收，别把 taskId 永久挡死");
		assert(pruned >= 1, `应回收其余残骸：pruned=${pruned}`);
	} finally {
		chmodSync(denied, 0o600);
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：占位写 pid:starttimeTicks 指纹，读端直接比 ticks 判 PID 复用，旧格式纯 pid 仍可判读（R-24/25 收口）", () => {
	if (!existsSync("/proc/self/stat")) skip("没有 /proc，造不出 starttimeTicks 指纹");
	const ticksOf = (pid) => {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
	};
	const dir = freshRepo("wt-fingerprint");
	const claim = `${wt.worktreePath(dir, "t-fp")}.claim`;
	try {
		const mine = ticksOf(process.pid);
		assert(Number.isFinite(mine), "应能读到自己的 starttimeTicks");
		mkdirSync(dirname(claim), { recursive: true });
		// ① 指纹对得上：活占位，多新鲜都不许动。
		writeFileSync(claim, `${process.pid}:${mine}`);
		let refused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-fp" });
		} catch (error) {
			refused = error.message;
		}
		assert(/已有待验收/.test(refused), `指纹匹配的活占位不该被夺：${refused}`);
		// ② 指纹对不上：pid 已被系统复用给别的进程，没超龄也判陈旧。
		writeFileSync(claim, `${process.pid}:${mine + 999}`);
		const rec = wt.createWorktree({ root: dir, taskId: "t-fp" });
		assert(existsSync(rec.path), "指纹不符即 PID 复用，应判陈旧并重抢成功");
		assert(!existsSync(claim), "建树成功后自己写的指纹占位要回收");
		wt.removeWorktree(rec, { force: true });
		// ③ 旧格式纯 pid：没有指纹可比，活得新鲜就还得判读成活占位。
		const legacy = `${wt.worktreePath(dir, "t-legacy")}.claim`;
		mkdirSync(dirname(legacy), { recursive: true });
		writeFileSync(legacy, String(process.pid));
		let legacyRefused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-legacy" });
		} catch (error) {
			legacyRefused = error.message;
		}
		assert(/已有待验收/.test(legacyRefused), `旧格式纯 pid 的活占位不该被夺：${legacyRefused}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：占位被建成目录（EISDIR）按残骸回收，下次仍能建树（R-24/25 收口）", () => {
	const dir = freshRepo("wt-claim-dir");
	try {
		const claim = `${wt.worktreePath(dir, "t-dir")}.claim`;
		mkdirSync(claim, { recursive: true });
		const rec = wt.createWorktree({ root: dir, taskId: "t-dir" });
		assert(existsSync(rec.path), "占位是目录也要能判陈旧清掉再建树");
		wt.removeWorktree(rec, { force: true });
		// prune 侧：目录形态的残骸同样要被回收，别把 taskId 永久挡死。
		const stray = `${wt.worktreePath(dir, "t-dir2")}.claim`;
		mkdirSync(stray, { recursive: true });
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		assert(!existsSync(stray), `目录残骸应被 prune 回收：pruned=${pruned}`);
		assert(pruned >= 1, `应记一次回收：pruned=${pruned}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：夺权还回用 linkSync，第三方已重新占位时放弃而不覆盖（R-24/25 收口）", async () => {
	// 正常启动与慢启动各跑一遍：等待必须由子进程的信号驱动，而不是固定 sleep 的运气。
	for (const [label, bootDelayMs] of [
		["正常启动", 0],
		["慢启动", 1800],
	]) {
		const dir = freshRepo(`wt-restore-eexist-${bootDelayMs}`);
		const claim = `${wt.worktreePath(dir, "t-restore")}.claim`;
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
		let child;
		try {
			mkdirSync(dirname(claim), { recursive: true });
			const dying = spawn(process.execPath, ["-e", ""]);
			const deadPid = dying.pid;
			await new Promise((resolve) => dying.on("close", resolve));
			writeFileSync(claim, String(deadPid));
			const outFile = join(dir, "out.json");
			const spawned = spawnSeizeChild(dir, { bootDelayMs, body: seizeBody("t-restore"), outFile });
			child = spawned.child;
			const done = new Promise((resolve) => child.on("close", resolve));
			// 第一段窗口（握手）：子进程已判陈旧并停住，这里用活 pid 抢到占位后才 ack 放行。
			// 只发信号再睡固定时长的话，本进程被暂停/负载卡住就会错过窗口，用例会误判成别的失败。
			await waitForChildFile(spawned.signalFile, child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `${label}时的夺权窗口信号` });
			rmSync(claim, { force: true });
			writeFileSync(claim, String(process.pid));
			ackSeize(spawned.ackFile);
			// 第二段窗口（握手）：子进程已把占位 rename 走并停住，这里用另一个活 pid 重新占回来后才 ack。
			await waitForChildFile(spawned.restoreSignalFile, child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `${label}时的夺权还回窗口信号` });
			writeFileSync(claim, String(sleeper.pid));
			ackSeize(spawned.restoreAckFile);
			await done;
			const result = JSON.parse(readFileSync(outFile, "utf8"));
			assert(!result.ok, `${label}：还回不成时必须认输：${JSON.stringify(result)}`);
			assert(/已有待验收/.test(result.message ?? ""), `${label}：认输要给现场路径：${result.message}`);
			assert(readFileSync(claim, "utf8").trim() === String(sleeper.pid), `${label}：还回只能用 linkSync，第三方刚建的占位绝不能被 rename 覆盖`);
			assert(!existsSync(wt.worktreePath(dir, "t-restore")), `${label}：认输者不该给自己建出 checkout`);
		} finally {
			if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			sleeper.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

await check("worktree：夺权子进程早退时快速报错并带 stderr，不无限等信号文件", async () => {
	const dir = freshRepo("wt-seize-early-exit");
	try {
		const outFile = join(dir, "out.json");
		// 子进程在读模块前就炸（模拟脚本写错/import 失败）：父进程必须几百毫秒内就拿到诊断，
		// 而不是卡在 `while (!existsSync(...))` 里干等到整轮用例超时。
		const spawned = spawnSeizeChild(dir, {
			bootDelayMs: 0,
			body: 'process.stderr.write("boom from seize child\\n");\nthrow new Error("seize child exploded");',
			outFile,
		});
		const started = Date.now();
		let message = "";
		try {
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: 20_000, label: "夺权窗口信号" });
		} catch (error) {
			message = error.message;
		}
		const elapsed = Date.now() - started;
		// 子进程可能在 waitForChildFile 抛错前就已 close：先看退出现场，别盲目等一个已经过去的 close 事件（会永远等不到）。
		if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
			await new Promise((resolve) => spawned.child.once("close", resolve));
		}
		assert(/子进程先退出/.test(message), `应直接报「子进程先退出」：${message}`);
		assert(/boom from seize child/.test(message), `诊断应带上子进程 stderr：${message}`);
		assert(elapsed < 5_000, `早退必须在几秒内报错，实际等了 ${elapsed}ms：${message}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：隔离目录停在未完成的 merge/rebase 时拒绝自动合并并给出收尾命令", () => {
	const dir = freshRepo("wt-inner-pending");
	try {
		// 成员在隔离目录里 merge 到一半退出：索引里是 UU，MERGE_HEAD 还在。
		const mergeRec = wt.createWorktree({ root: dir, taskId: "t-inner-merge" });
		wt.git(mergeRec.path, ["checkout", "-qb", "side-merge"], false);
		writeFileSync(join(mergeRec.path, "README.md"), "side\n");
		wt.git(mergeRec.path, ["commit", "-qam", "side"], false);
		wt.git(mergeRec.path, ["checkout", mergeRec.branch], false);
		writeFileSync(join(mergeRec.path, "README.md"), "worktree-change\n");
		wt.git(mergeRec.path, ["commit", "-qam", "worktree-change"], false);
		wt.git(mergeRec.path, ["merge", "side-merge"]);

		const mainHead = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(mergeRec);
		assert(!merged.ok, `隔离目录停在合并现场时必须拒绝：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("隔离目录") && merged.reason.includes("git merge --abort"), `应指出隔离目录现场与收尾命令：${merged.reason}`);
		assert(wt.git(mergeRec.path, ["diff", "--name-only", "--diff-filter=U"]).stdout.includes("README.md"), "拒绝时不得替成员把冲突条目暂存掉");
		assert(readFileSync(join(mergeRec.path, "README.md"), "utf8").includes("<<<<<<<"), "冲突标记应原样保留");
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === mainHead && readFileSync(join(dir, "README.md"), "utf8") === "hello\n", "主目录不应被触碰");

		// 成员在隔离目录里 rebase 到一半退出：HEAD detached，REBASE_HEAD 还在。
		const rebaseRec = wt.createWorktree({ root: dir, taskId: "t-inner-rebase" });
		wt.git(rebaseRec.path, ["checkout", "-qb", "side-rebase"], false);
		writeFileSync(join(rebaseRec.path, "README.md"), "side\n");
		wt.git(rebaseRec.path, ["commit", "-qam", "side"], false);
		wt.git(rebaseRec.path, ["checkout", rebaseRec.branch], false);
		writeFileSync(join(rebaseRec.path, "README.md"), "worktree-change\n");
		wt.git(rebaseRec.path, ["commit", "-qam", "worktree-change"], false);
		wt.git(rebaseRec.path, ["rebase", "side-rebase"]);

		const rebased = wt.mergeWorktree(rebaseRec);
		assert(!rebased.ok, `隔离目录停在 rebase 现场时必须拒绝：${JSON.stringify(rebased)}`);
		assert(rebased.reason.includes("隔离目录") && rebased.reason.includes("git rebase --abort"), `应给出 rebase 收尾命令：${rebased.reason}`);
		assert(!rebased.reason.includes("实际分支与记录不符"), "rebase 现场不应退化成「分支不符」");
		assert(readFileSync(join(rebaseRec.path, "README.md"), "utf8").includes("<<<<<<<"), "rebase 冲突现场应原样保留");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：预览所有改动，重启恢复索引并保护清理现场", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = await load("extension/steward.js");
	const dir = freshRepo("wt-restart");
	let runtime;
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-preview" });
		writeFileSync(join(record.path, "first.txt"), "committed marker\n");
		wt.git(record.path, ["add", "first.txt"], false);
		wt.git(record.path, ["commit", "-m", "member commit"], false);
		writeFileSync(join(record.path, "second.txt"), "staged marker\n");
		wt.git(record.path, ["add", "second.txt"], false);
		writeFileSync(join(record.path, "README.md"), "working marker\n");
		writeFileSync(join(record.path, "fourth.txt"), `untracked marker\n${"long".repeat(6000)}\n`);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		assert(runtime.worktreeOf("t-preview")?.base === "main", "重启后应按任务编号找到原基线");
		const preview = runtime.inspectWorktree("t-preview");
		for (const content of ["committed marker", "staged marker", "working marker", "untracked marker", "截断"]) {
			assert(preview.diff?.includes(content), `预览应显示 ${content}`);
		}
		let reset = false;
		await runStewardCommand("clear", {
			runtime,
			ctx: { cwd: dir, ui: { notify: () => {}, confirm: async () => true } },
			resetAll() { reset = true; },
		});
		assert(!reset && !runtime.isClosing && existsSync(join(record.path, "fourth.txt")), "清理应拒绝删除待验收 checkout");
		assert(runtime.mergeWorktree("t-preview").ok, "恢复的 worktree 应能在原基线验收");
		assert(existsSync(join(dir, "fourth.txt")) && !runtime.worktreeOf("t-preview"), "合并应收录未跟踪文件并清理索引");
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：runtime 只在并行写时建隔离，串行与非 git 都可回退主目录", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-runtime");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	// 第一个写任务：不隔离（此刻没有别的写任务）。
	assert(!runtime.isolateFor("t-solo", "w1").isolation, "单人写不该隔离");
	// 模拟另一个写任务在途：此刻再派就隔离。
	runtime.writers.set("t-other", "w2");
	const isolated = runtime.isolateFor("t-par", "w1");
	assert(isolated.isolation && isolated.record, `并行写应建隔离：${JSON.stringify(isolated.reason)}`);
	assert(isolated.record.taskId === "t-par", "隔离记录应挂到任务上");
	assert(runtime.worktreeOf("t-par")?.path === isolated.record.path, "worktreeOf 应能查到");
	assert(/改动/.test(runtime.inspectWorktree("t-par").message), "验收应能给出改动摘要");
	await runtime.releaseWorktree("w1");
	const dropped = runtime.discardWorktree("t-par");
	assert(dropped.ok && runtime.worktreeList().length === 0, `丢弃后应清理干净：${dropped.message}`);
	// 非 git 仓库：回退主目录，不报错。
	const plain = freshRepo("wt-runtime-plain", false);
	const plainRuntime = new StewardRuntime({ cwd: plain, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	plainRuntime.writers.set("t-other", "w1");
	const fallback = plainRuntime.isolateFor("t-plain", "w1");
	assert(!fallback.isolation && /不是 git 仓库/.test(fallback.reason), `非 git 仓库应回退：${fallback.reason}`);
	runtime.stop();
	plainRuntime.stop();
	rmSync(dir, { recursive: true, force: true });
	rmSync(plain, { recursive: true, force: true });
});

await check("worktree：并行写时成员真的被放进隔离目录，跑完放回主目录", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-wire");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const seen = [];
	runtime.pool.runTask = async (name) => {
		seen.push({ name, dir: runtime.pool.memberDir(name) });
		// 成员「在隔离目录里改文件」：只有这样合并才有东西可验。
		const cwd = runtime.pool.memberDir(name);
		if (cwd) writeFileSync(join(cwd, "README.md"), `改自 ${name}\n`);
		return { status: "done", text: "ok" };
	};
	// 另一个人在途：这条写任务必须被隔离（判定按「另一个成员也在写」或「自己还有一单在跑」）。
	runtime.writers.set("t-busy", "w2");
	await runtime.executeTask("t-wire", "w1", "改 README", join(paths.reports, "t-wire.md"));
	assert(seen.length === 1, "应只跑一轮");
	assert(seen[0].dir && seen[0].dir !== dir && seen[0].dir.includes("t-wire"), `并行写应指到 t-wire 的 worktree：${JSON.stringify(seen)}`);
	assert(runtime.pool.memberDir("w1") === undefined, "跑完应放回主目录");
	assert(runtime.writers.size === 0 || !runtime.writers.has("t-wire"), "写任务登记应清掉");
	const record = runtime.worktreeOf("t-wire");
	assert(record, "隔离记录应还在等验收");
	assert(readFileSync(join(dir, "README.md"), "utf8") === "hello\n", "验收前主目录不该变");
	const merged = runtime.mergeWorktree("t-wire");
	assert(merged.ok, `验收合并应成功：${merged.message}`);
	assert(readFileSync(join(dir, "README.md"), "utf8") === "改自 w1\n", "合并后主目录应是成员的改动");
	assert(runtime.worktreeList().length === 0, "合并后不该留下挂在内存里的隔离记录");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：成员目录复位失败仍保留任务结果和隔离锁", async () => {
	const dir = freshRepo("wt-reset-failure");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const receipts = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => receipts.push(text) });
	const releaseMemberDir = runtime.pool.releaseMemberDir.bind(runtime.pool);
	try {
		runtime.writers.set("other-writer", "w2");
		// 复位 RPC 超时/失败：进程可能还活着，只能算未确认。
		runtime.pool.releaseMemberDir = async () => ({ confirmed: false, reason: "reset failed" });
		runtime.pool.runTask = async () => ({ status: "done", text: "已完成修改" });
		const task = await runtime.talk("w1", "核对工作区");
		await runtime.settlePending();
		const report = readFileSync(task.reportPath, "utf8");
		assert(report.includes("- status: done") && report.includes("已完成修改") && report.includes("reset failed"), "报告应保留原结果并记录复位失败");
		assert(receipts.some((text) => text.includes("已完成修改") && text.includes("reset failed")), "原回执应附上复位警告");
		assert(!runtime.discardWorktree(task.taskId).ok, "无法确认成员离开时不能清理隔离目录");
		runtime.pool.releaseMemberDir = releaseMemberDir;
		await runtime.releaseWorktree("w1");
		assert(runtime.discardWorktree(task.taskId).ok, "成员离开后可以清理");
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：releaseMemberDir 只把「进程已退出」当确认，RPC 超时保留登记", async () => {
	const { RackPool } = hostModule;
	const dir = freshRepo("wt-release-member-dir");
	const checkout = join(dir, "..", `wt-release-member-dir-checkout-${process.pid}`);
	const freshDir = join(dir, "..", `wt-release-member-dir-new-${process.pid}`);
	mkdirSync(checkout, { recursive: true });
	mkdirSync(freshDir, { recursive: true });
	const pool = new RackPool({ cwd: dir, rackSize: 1 });
	try {
		const rack = pool.rackFor("w1");
		// 还没 spawn：child 不存在，进程就是已退出。
		pool.memberDirs.set("w1", { cwd: checkout });
		rack.dirs.set("w1", { cwd: checkout });
		const exited = await pool.releaseMemberDir("w1", checkout);
		assert(exited.confirmed === true, `进程已退出应算确认：${JSON.stringify(exited)}`);
		assert(pool.memberDir("w1") === undefined, "确认退场要清掉池里的目录登记");
		assert(rack.dirOf("w1") === dir, "确认退场也要清掉 rack 侧登记，下次 spawn 才能回主目录");

		// 登记已被新绑定改走：旧 checkout 的复位只能确认，不许动新登记。
		pool.memberDirs.set("w1", { cwd: freshDir });
		rack.dirs.set("w1", { cwd: freshDir });
		const stale = await pool.releaseMemberDir("w1", checkout);
		assert(stale.confirmed === true, "旧 checkout 已不在登记里也应算确认");
		assert(pool.memberDir("w1") === freshDir && rack.dirOf("w1") === freshDir, "不能把新绑定一起清掉");

		// 进程还在、只是 release-dir 没回话：不能当死亡。
		Object.defineProperty(rack, "isUp", { value: true, configurable: true });
		rack.releaseDir = async () => {
			throw new Error("release-dir timed out");
		};
		let releaseCalls = 0;
		rack.releaseDir = async () => {
			releaseCalls += 1;
		};
		// 进程还活着、登记已指向新 checkout：旧复位必须直接确认返回，连 RPC 都不发。
		const newBinding = await pool.releaseMemberDir("w1", checkout);
		assert(newBinding.confirmed === true && releaseCalls === 0, `新绑定不得为旧 checkout 发 release-dir：${JSON.stringify(newBinding)} calls=${releaseCalls}`);
		assert(pool.memberDir("w1") === freshDir && rack.dirOf("w1") === freshDir, "新绑定登记与 rack 账都必须原样保留");

		// 超时：进程还在，保留登记等重试。
		rack.releaseDir = async () => {
			throw new Error("release-dir timed out");
		};
		const timedOut = await pool.releaseMemberDir("w1", freshDir);
		assert(timedOut.confirmed === false && timedOut.reason.includes("timed out"), `RPC 超时必须算未确认：${JSON.stringify(timedOut)}`);
		assert(pool.memberDir("w1") === freshDir, "未确认时目录登记必须原样保留");

		// RPC 途中进程刚死：这次失败之后已没人能写，按确认处理并清登记。
		rack.releaseDir = async () => {
			Object.defineProperty(rack, "isUp", { value: false, configurable: true });
			throw new Error("release-dir failed");
		};
		const diedMidRpc = await pool.releaseMemberDir("w1", freshDir);
		assert(diedMidRpc.confirmed === true, `RPC 途中进程死亡应按确认处理：${JSON.stringify(diedMidRpc)}`);
		assert(pool.memberDir("w1") === undefined && rack.dirOf("w1") === dir, "确认退场必须清掉两侧登记");
	} finally {
		await pool.shutdown();
		rmSync(checkout, { recursive: true, force: true });
		rmSync(freshDir, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：真实 RuntimeHost 起跑前拒绝复位未确认的成员", async () => {
	const dir = freshRepo("wt-start-block");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	let runs = 0;
	try {
		runtime.writers.set("other-writer", "w2");
		// 模拟「进程还在、复位没回话」：锁保留，起跑必须被拒。
		runtime.pool.releaseMemberDir = async () => ({ confirmed: false, reason: "release-dir timed out" });
		runtime.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "已完成修改" };
		};
		const first = await runtime.talk("w1", "核对工作区");
		await runtime.settlePending();
		assert(readFileSync(first.reportPath, "utf8").includes("release-dir timed out"), "第一单报告应如实记录复位未确认");
		const second = await runtime.talk("w1", "继续核对");
		await runtime.settlePending();
		const secondReport = readFileSync(second.reportPath, "utf8");
		assert(runs === 1, `复位未确认时第二单必须在起跑前被挡住，实际跑了 ${runs} 轮`);
		assert(secondReport.includes("release-dir timed out"), `第二单报告应写明起跑被拒的原因：${secondReport.slice(0, 200)}`);
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：复位失败与新建绑定交错时只释放自己的锁", async () => {
	const { WorktreeCoordinator } = await load("workflow/worktree-coordinator.js");
	const { acquireProjectLock, ProjectBusyError } = await load("project/lock.js");
	const dir = freshRepo("wt-release-interleave");
	const paths = stewardPaths(dir);
	const team = { members: { w1: { role: "worker", department: "" } } };
	let settleRelease;
	const pool = {
		releaseMemberDir: () => new Promise((resolve) => { settleRelease = resolve; }),
	};
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	const first = coord.isolateFor("t-first", "w1", team, verdict);
	assert(first.isolation, `第一单应隔离：${JSON.stringify(first)}`);
	const releasing = coord.releaseWorktree("w1");
	// 复位 RPC 还没落地，同一成员已被新任务绑到另一份 checkout。
	const second = coord.isolateFor("t-second", "w1", team, verdict);
	assert(second.isolation && second.record.taskId === "t-second", `新绑定应换上新锁：${JSON.stringify(second)}`);
	settleRelease({ confirmed: false, reason: "release-dir timed out" });
	await releasing;
	assert(coord.isBound("w1"), "新绑定必须原样保留");

	const lockBusy = (taskId) => {
		try {
			acquireProjectLock(wt.worktreeLockFile(dir, taskId), "exclusive")();
			return false;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			return true;
		}
	};
	assert(lockBusy("t-second"), "错交错的复位绝不能释放新任务刚拿到的共享锁");
	assert(lockBusy("t-first"), "自己那份旧锁没确认前也先留着");

	coord.releaseAllLocks();
	assert(!lockBusy("t-second") && !lockBusy("t-first"), "停止时两把锁都要兜底释放，不能永久留在磁盘上");
	for (const taskId of ["t-first", "t-second"]) {
		const record = coord.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}

	// 另一条交错：确认退场（进程已死）时，旧失败只释放自己的锁，新绑定原样保留。
	const deadPool = {
		releaseMemberDir: () => new Promise((resolve) => { settleRelease = resolve; }),
	};
	const dead = new WorktreeCoordinator(dir, paths, deadPool);
	assert(dead.isolateFor("t-third", "w1", team, verdict).isolation, "第三单应隔离");
	const releasingDead = dead.releaseWorktree("w1");
	assert(dead.isolateFor("t-fourth", "w1", team, verdict).isolation, "第四单应隔离");
	settleRelease({ confirmed: true });
	await releasingDead;
	assert(dead.isBound("w1"), "确认退场也不能动新绑定");
	assert(lockBusy("t-fourth"), "新绑定的共享锁必须还在");
	assert(!lockBusy("t-third"), "旧 checkout 已确认没人能写，旧锁应当释放");
	dead.releaseAllLocks();
	for (const taskId of ["t-third", "t-fourth"]) {
		const record = dead.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：同一轮的写任务各自隔离，后来者等待已开始的主目录写者", async () => {
	const dir = freshRepo("wt-dispatch-batch");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, ["w1", "w2"].map((name) => ({ name, role: "worker" })));
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const seen = new Map();
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const taskName = (text) => {
		const match = text.match(/新增任务 (\S+?)(?:（|$)/);
		return match ? (runtime.assignedTasks.get(match[1])?.text ?? match[1]) : text;
	};
	try {
		runtime.pool.runTask = async (name, text) => {
			const job = taskName(text);
			seen.set(job, runtime.pool.memberDir(name));
			if (job === "solo") {
				entered.resolve();
				await release.promise;
			}
			return { status: "done", text: "done" };
		};
		const first = await runtime.talk("w1", "first");
		const second = await runtime.talk("w2", "second");
		await runtime.settlePending(3000);
		const a = runtime.worktreeOf(first.taskId)?.path;
		const b = runtime.worktreeOf(second.taskId)?.path;
		assert(a && b && a !== b && seen.get("first") === a && seen.get("second") === b, "一轮内派给两个写者时，第一单也必须从自己的 checkout 开始");
		await runtime.talk("w1", "solo");
		await entered.promise;
		assert(seen.has("solo") && seen.get("solo") === undefined, "没有并行写者时仍在主目录开工");
		const later = await runtime.talk("w2", "later");
		await new Promise((resolve) => setImmediate(resolve));
		assert(!seen.has("later"), "主目录已有写者时，后来者应等待到它收工");
		release.resolve();
		await runtime.settlePending(3000);
		assert(seen.has("later") && existsSync(later.reportPath), "主目录腾出后才开始并交付第二单");
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：同成员连续接活串行换目录，运行中不能合并或丢弃", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-queue");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const observed = [];
	try {
		runtime.writers.set("t-other", "w2");
		runtime.pool.runTask = async (name, text) => {
			observed.push({ text, dir: runtime.pool.memberDir(name) });
			if (observed.length === 1) {
				entered.resolve();
				await release.promise;
			}
			return { status: "done", text: `done ${text}` };
		};
		const one = await runtime.talk("w1", "first");
		await entered.promise;
		const two = await runtime.talk("w1", "second");
		await new Promise((resolve) => setImmediate(resolve));
		assert(observed.length === 1 && !runtime.worktreeOf(two.taskId), "第二单不能抢第一单的 cwd");
		assert(!runtime.mergeWorktree(one.taskId).ok && !runtime.discardWorktree(one.taskId).ok, "运行中要保护隔离目录");
		assert(runtime.tracker.get("w1")?.taskId === one.taskId, "排队任务不能替换当前任务状态");
		release.resolve();
		await runtime.settlePending(3000);
		assert(observed.length === 2 && observed[0].dir !== observed[1].dir, "两单应分别在自己的隔离目录完成");
		assert([one, two].every((task) => existsSync(task.reportPath)), "两条回执均需落盘");
		assert(runtime.pool.memberDir("w1") === undefined && runtime.discardWorktree(one.taskId).ok, "复位后才可以丢弃");
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("继续：会话退出保留任务，原会话手动恢复编号、顺序和 worktree", async () => {
	const dir = freshRepo("resume-worktree");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const open = (sessionId) => new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} });
	const first = open("original");
	const entered = Promise.withResolvers();
	const observed = [];
	let restored;
	let other;
	try {
		first.writers.set("other-writer", "w2");
		first.writeNotes("w1", "保留验收产物");
		first.pool.runTask = async (_name, _text, _timeout, signal) => {
			entered.resolve();
			await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
			return { status: "failed", text: "", error: "interrupted" };
		};
		const original = await first.talk("w1", "核对工作区");
		await entered.promise;
		const checkout = first.worktreeOf(original.taskId)?.path;
		assert(checkout, "原任务应该有隔离目录");
		const second = await first.talk("w1", "随后检查报告");
		await first.stopAndWait();
		await first.settlePending();
		assert(!existsSync(original.reportPath) && !existsSync(second.reportPath), "关机会暂停，不能生成完成或失败回执");
		other = open("other-session");
		assert(other.resumeTasks() === 0, "另一前台会话不能恢复这些任务");
		assert(!other.discardWorktree(original.taskId).ok, "暂停任务的隔离目录仍需保留");
		restored = open("original");
		restored.pool.runTask = async (name, text) => {
			observed.push({ text, dir: restored.pool.memberDir(name) });
			return { status: "done", text: "已检查" };
		};
		restored.start();
		await new Promise((resolve) => setImmediate(resolve));
		assert(observed.length === 0, "打开原会话也不能自动恢复");
		assert(restored.resumeTasks() === 2 && restored.resumeTasks() === 0, "继续只恢复原队列一次");
		await restored.settlePending();
		assert(observed.length === 2 && observed[0].dir === checkout && observed[1].dir === undefined, "已开始的任务应先在原目录续跑，排队任务随后正常执行");
		assert(observed[0].text.includes(original.taskId), "恢复指令须标明原任务编号");
		const restoredState = restored.memberContextOf("w1").state;
		assert(restoredState.includes("核对工作区"), `恢复原任务状态块须保留任务内容：${restoredState}`);
		assert(restoredState.includes("保留验收产物"), `恢复原任务状态块应带上交接笔记：${restoredState}`);
		assert(existsSync(original.reportPath) && existsSync(second.reportPath), "沿用此前的编号交付报告");
	} finally {
		await first.stopAndWait();
		await restored?.stopAndWait();
		await other?.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("reload：只恢复本轮中断的任务，沿用临时会话的编号与工作目录", async () => {
	const dir = freshRepo("reload-worktree");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const open = () => new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const previous = open();
	const entered = Promise.withResolvers();
	const replacement = open();
	try {
		previous.writers.set("other-writer", "w2");
		previous.pool.runTask = async (_name, _text, _timeout, signal) => {
			entered.resolve();
			await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
			return { status: "failed", text: "", error: "interrupted" };
		};
		const task = await previous.talk("w1", "核对现场");
		await entered.promise;
		const checkout = previous.worktreeOf(task.taskId)?.path;
		assert(checkout, "任务应先进入隔离目录");
		const interrupted = previous.snapshotReloadTasks();
		await previous.stopAndWait();
		assert(!existsSync(task.reportPath), "重载中断不能结算原任务");
		const observed = [];
		replacement.pool.runTask = async (name, text) => {
			observed.push({ text, cwd: replacement.pool.memberDir(name) });
			return { status: "done", text: "已继续核对" };
		};
		assert(replacement.resumeTasks() === 0, "临时会话没有跨进程恢复记录");
		assert(replacement.resumeTasks(interrupted) === 1, "重载应接续内存中的原任务");
		await replacement.settlePending();
		assert(observed.length === 1 && observed[0].cwd === checkout, "应在原隔离目录续跑一次");
		assert(observed[0].text.includes(`继续原任务 ${task.taskId}`), "应向成员下发带原编号的继续指令");
		assert(existsSync(task.reportPath), "应沿用原报告路径");
	} finally {
		await previous.stopAndWait();
		await replacement.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("继续：部长暂停时保留交接，手动恢复后送达", async () => {
	const { dir, paths } = freshProject("resume-handover");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", role: "manager", department: "docs" }]);
	saveTeam(paths, team);
	const { updateTasks } = await load("workflow/task-journal.js");
	updateTasks(paths, () => [{
		sessionId: "original", taskId: "wait-for-review", target: "m1", text: "汇总审查", sender: "boss",
		generation: 1, acceptedAt: Date.now(),
	}]);
	handoverModule.push(paths, "docs", { kind: "receipt", from: "审查员", to: "m1", text: "审查已完成" });
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "original", deliverToBoss: () => {} });
	const delivered = [];
	runtime.pool.runTask = async () => ({ status: "done", text: "汇总完毕" });
	runtime.pool.insert = async (name, text) => {
		delivered.push({ name, text });
		return "";
	};
	try {
		runtime.start();
		await new Promise((resolve) => setImmediate(resolve));
		assert(delivered.length === 0 && runtime.handoverBacklog()[0]?.count === 1, "打开 Pi 时交接不能唤醒暂停的部长");
		assert(runtime.resumeTasks() === 1, "应恢复部长原任务");
		await runtime.settlePending();
		await new Promise((resolve) => setImmediate(resolve));
		assert(delivered.length === 1 && delivered[0].name === "m1" && delivered[0].text.includes("审查已完成"), "恢复后应把积压交接交给原部长");
		assert(runtime.handoverBacklog().length === 0, "已送达的交接不再积压");
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("wait：真 rack 拒绝空等，阻塞汇报后收到消息或到期才续跑，原派活只回一次", async () => {
	const { dir } = freshProject("rack-wait");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const requests = [];
	const pendingWait = new Map();
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const content = body.messages.at(-1)?.content;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part.text).join("\n");
		requests.push(text);
		let delta;
		let finish = "stop";
		if (text === "空等") {
			delta = {
				tool_calls: [{ index: 0, id: `wait-${requests.length}`, type: "function", function: { name: "wait", arguments: JSON.stringify({}) } }],
			};
			finish = "tool_calls";
		} else if (text in { 等消息: 1, 等到期: 1, 等关闭: 1 }) {
			pendingWait.set("next", true);
			delta = {
				tool_calls: [{ index: 0, id: `rep-${requests.length}`, type: "function", function: { name: "report", arguments: JSON.stringify({ kind: "blocker", text: "需要补充条件" }) } }],
			};
			finish = "tool_calls";
		} else if (pendingWait.has("next")) {
			pendingWait.delete("next");
			delta = {
				tool_calls: [{ index: 0, id: `wait-${requests.length}`, type: "function", function: { name: "wait", arguments: JSON.stringify({}) } }],
			};
			finish = "tool_calls";
		} else {
			delta = {
				content: text.includes("无需 wait")
					? "空等被拒"
					: text.includes("等待到期")
						? "到期后完成"
						: text.includes("补充条件")
							? "收到后完成"
							: `意外投递：${text}`,
			};
		}
		const frame = (data, finishReason) => `data: ${JSON.stringify({ id: "wait-probe", object: "chat.completion.chunk", model: "wait-probe", choices: [{ index: 0, delta: data, finish_reason: finishReason }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, finish) + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedWaitSeconds = process.env.PI_STEWARD_WAIT_SECONDS;
	process.env.PI_STEWARD_WAIT_SECONDS = "1.5";
	const pool = new hostModule.RackPool({ cwd: dir, rackSize: 1 });
	let waiting = Promise.withResolvers();
	const settlements = [];
	pool.onMemberEvent((_name, event) => {
		if (event.kind === "waiting") waiting.resolve();
		if (event.kind === "settled" && event.id) settlements.push(event.id);
	});
	try {
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "wait-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "wait-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindRole("w1", "worker");
		// 1) 未发任何待回复协作消息直接 wait：真 rack 同步拒绝，不进入 waiting。
		const emptyRes = await pool.runTask("w1", "空等", 2_000);
		assert(emptyRes.status === "done" && emptyRes.text === "空等被拒", `空等应在真 rack 中被拒：${JSON.stringify(emptyRes)}`);
		requests.length = 0;
		settlements.length = 0;

		const park = async (text, timeout) => {
			waiting = Promise.withResolvers();
			const task = pool.runTask("w1", text, timeout);
			await Promise.race([waiting.promise, task.then((result) => { throw new Error(`等待时提前结算：${JSON.stringify(result)}`); })]);
			return { task };
		};
		const { task: messageTask } = await park("等消息", 800);
		await new Promise((resolve) => setTimeout(resolve, 950));
		assert(requests.length === 2 && settlements.length === 0, "等待应结束模型轮，暂停执行计时，并保留在途派活");
		await pool.insert("w1", "补充条件");
		const message = await messageTask;
		assert(message.status === "done" && message.text === "收到后完成", `补充消息应唤醒且归入原回执：${JSON.stringify(message)}`);
		const { task: timeoutTask } = await park("等到期", 2_500);
		const timeout = await timeoutTask;
		assert(timeout.status === "done" && timeout.text === "到期后完成", `到期应唤醒且归入原回执：${JSON.stringify(timeout)}`);
		assert(requests.length === 6 && new Set(settlements).size === 2 && settlements.length === 2, "消息和到期各只结算一次");
		const { task: closedTask } = await park("等关闭", 2_500);
		await pool.shutdownAndWait();
		assert((await closedTask).status === "failed" && requests.length === 8, "rack 退出应取消等待和所有唤醒");
	} finally {
		if (savedWaitSeconds === undefined) delete process.env.PI_STEWARD_WAIT_SECONDS;
		else process.env.PI_STEWARD_WAIT_SECONDS = savedWaitSeconds;
		await pool.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

// 夹具启动预算：这里等的是「真起一个前台 + 真 spawn 一个 rack 进程（Node + --experimental-strip-types）」，
// 不是被测算的业务路径。8 路并行下实测（16 核、PI_UNIT_JOBS=8）ready 307~999ms，
// startRack→rackReady 2.0~9.6s；核少或负载更重时尾巴更长（本机 JOBS=16 上见过 >12s 才红）。
// 判据本身的严格性不变（rack 活着期间仍必须拒绝清理），只是给夹具启动留出真实预算。
//
// 预算只有**一个**绝对截止时间（holder.deadlineAt）：ready 与 rackReady 两段共享它，
// 子进程的放行门也从它算剩余时间。各段各开一份预算，最坏能把一条用例拖成两倍。
// 单条用例的看门狗必须比整段预算更长（RACK_FIXTURE_WATCHDOG_MS），否则预算耗尽时
// 会先被默认 60s 看门狗截成「用例超时」，把「夹具启动慢」伪装成死循环，
// 还丢掉带 pid/stderr 的精确诊断（下面那条负控用例锁的就是这个）。
const RACK_FIXTURE_BUDGET_MS = 45_000;
const RACK_FIXTURE_WATCHDOG_MS = RACK_FIXTURE_BUDGET_MS * 2;

// 按 holder 的同一个绝对截止时间等信号文件：剩余预算由 waitForChildFile 自己结算，
// 耗尽时立刻抛出带现场（子进程 pid/退出码/stderr 尾行/预期文件）的失败。
const waitForHolderFile = (holder, path, label) =>
	waitForChildFile(path, holder.child, { timeoutMs: Math.max(0, holder.deadlineAt - Date.now()), label });

// 起一个前台子进程把 checkout 交给它的 rack：交接由 ready / rackReady / startRack 三个文件推进，
// 句柄与清理都归调用方（两个 check 各造一次现场，互不影响）。
// budgetMs 只供负控用例缩短（验证预算耗尽的诊断）；默认用 RACK_FIXTURE_BUDGET_MS。
async function spawnCheckoutHolder(dir, budgetMs = RACK_FIXTURE_BUDGET_MS) {
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const files = {
		ready: join(paths.root, "worktree-owner-ready"),
		rackReady: join(paths.root, "worktree-rack-ready"),
		startRack: join(paths.root, "worktree-start-rack"),
	};
	// 整段等待的同一个截止时间：子进程放行门与父进程两段等待都从它算剩余预算。
	const deadlineAt = Date.now() + budgetMs;
	const child = spawn(process.execPath, ["--input-type=module", "-e", `
		import { existsSync, renameSync, writeFileSync } from "node:fs";
		const [module, cwd, ready, rackReady, startRack] = process.argv.slice(1);
		function publish(path, text) {
			writeFileSync(path + ".tmp", text);
			renameSync(path + ".tmp", path);
		}
		const { StewardRuntime } = await import(module);
		const runtime = new StewardRuntime({ cwd, deliverToBoss: () => {} });
		runtime.writers.set("other-task", "w2");
		runtime.pool.runTask = async (name) => {
			const [record] = runtime.worktreeList();
			publish(ready, JSON.stringify({ taskId: record.taskId, path: record.path }));
			// 放行门只防「父进程永远不写 startRack」的挂死，截止时间由父进程算好传进来，
			// 与两段等待共享同一个预算——两边不会再各写一份常量而互相错位。
			const deadline = Number(process.env.PI_STEWARD_TEST_HOLDER_DEADLINE_AT);
			while (!existsSync(startRack) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			if (!existsSync(startRack)) throw new Error("timed out waiting to start rack");
			const rack = await runtime.pool.ensureMember(name);
			const hello = await rack.send({ type: "hello" });
			publish(rackReady, String(hello.pid));
			return new Promise(() => {});
		};
		await runtime.talk("w1", "hold checkout");
	`, pathToFileURL(join(buildDir, "workflow/runtime.js")).href, dir, files.ready, files.rackReady, files.startRack], {
		// stderr 走 pipe 而不是 inherit：waitForChildFile 的失败诊断宣称带 stderr 尾行，
		// inherit 时 child.stderr 是 null，诊断只会写「子进程 stderr 为空」——宣称与实际不符。
		// 这里 pipe 下来再由本进程转发到 stderr，既保住原来「inherit 可见」的效果，又让诊断真能取到内容。
		stdio: ["ignore", "ignore", "pipe"],
		// 放行门用父进程算出的那个截止时间：预算换了（含负控缩短）子进程跟着换。
		env: { ...process.env, PI_STEWARD_TEST_HOLDER_DEADLINE_AT: String(deadlineAt) },
	});
	child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
	const exited = new Promise((resolve) => child.once("exit", resolve));
	return { ...files, child, exited, deadlineAt };
}

await check("worktree：其他前台不能清理运行中或尚未退出 rack 的隔离目录", async () => {
	const dir = freshRepo("wt-process");
	const holder = await spawnCheckoutHolder(dir);
	const reviewer = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let frozenRack;
	try {
		const { taskId, path } = JSON.parse(await waitForHolderFile(holder, holder.ready, "checkout 交接就绪信号（worktree-owner-ready）"));
		assert(!reviewer.mergeWorktree(taskId).ok && !reviewer.discardWorktree(taskId).ok && existsSync(path), "目录交给 rack 之前，另一个前台也不可验收或丢弃");
		writeFileSync(holder.startRack, "start");
		const rackPid = Number(await waitForHolderFile(holder, holder.rackReady, "rack 就绪信号（worktree-rack-ready）"));
		assert(Number.isFinite(rackPid) && rackPid > 0, `rack 就绪信号里应是进程号：${rackPid}`);
		if (process.platform === "win32") {
			holder.child.kill();
			await holder.exited;
		} else {
			// 冻住 rack 再杀前台，rack 才会在前台退出后继续持有 checkout；「仍在使用」的断言单列在下面一条 check 里。
			process.kill(rackPid, "SIGSTOP");
			frozenRack = rackPid;
			holder.child.kill("SIGKILL");
			await holder.exited;
			process.kill(rackPid, "SIGCONT");
			frozenRack = undefined;
		}
		const deadline = Date.now() + 5000;
		let discarded = reviewer.discardWorktree(taskId);
		while (!discarded.ok && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			discarded = reviewer.discardWorktree(taskId);
		}
		assert(discarded.ok && !existsSync(path) && !reviewer.worktreeOf(taskId), `rack 离开后可验收或丢弃：${discarded.message}`);
	} finally {
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		if (frozenRack) {
			try { process.kill(frozenRack, "SIGCONT"); } catch { /* rack 已退出 */ }
		}
		reviewer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
	// 看门狗必须长于整段夹具预算：预算耗尽要让本用例自己抛出带 pid/stderr 的精确诊断，
	// 不能被默认 60s 看门狗抢先截成「用例超时」，把夹具启动慢伪装成死循环。
}, { timeoutMs: RACK_FIXTURE_WATCHDOG_MS });

// win32 没有 SIGSTOP：造不出「前台已被杀、rack 还活着持有 checkout」的现场，只能显式跳过而不是冒充 PASS。
await check("worktree：前台退出后，尚未退出的 rack 仍占着 checkout（win32 无 SIGSTOP）", async () => {
	if (process.platform === "win32") skip("win32 没有 SIGSTOP，造不出前台已退出而 rack 仍存活的现场");
	const dir = freshRepo("wt-process-exit");
	const holder = await spawnCheckoutHolder(dir);
	const reviewer = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let frozenRack;
	try {
		const { taskId, path } = JSON.parse(await waitForHolderFile(holder, holder.ready, "checkout 交接就绪信号（worktree-owner-ready）"));
		writeFileSync(holder.startRack, "start");
		const rackPid = Number(await waitForHolderFile(holder, holder.rackReady, "rack 就绪信号（worktree-rack-ready）"));
		assert(Number.isFinite(rackPid) && rackPid > 0, `rack 就绪信号里应是进程号：${rackPid}`);
		process.kill(rackPid, "SIGSTOP");
		frozenRack = rackPid;
		holder.child.kill("SIGKILL");
		await holder.exited;
		assert(!reviewer.mergeWorktree(taskId).ok && !reviewer.discardWorktree(taskId).ok && existsSync(path), "前台退出后，尚未退出的 rack 仍使用 checkout");
	} finally {
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		if (frozenRack) {
			try { process.kill(frozenRack, "SIGCONT"); } catch { /* rack 已退出 */ }
		}
		reviewer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, { timeoutMs: RACK_FIXTURE_WATCHDOG_MS });

await check("worktree：等不到期望信号时报精确超时诊断，且看门狗不会抢先截成「用例超时」（握手门）", async () => {
	assert(
		RACK_FIXTURE_WATCHDOG_MS > RACK_FIXTURE_BUDGET_MS,
		`看门狗必须长于夹具预算，否则诊断会被截断：watchdog=${RACK_FIXTURE_WATCHDOG_MS}ms budget=${RACK_FIXTURE_BUDGET_MS}ms`,
	);
	const dir = freshRepo("wt-signal-blocked");
	// 确定性：ready 等够预算，但**故意不写 startRack**，子进程就永远到不了 ensureMember，
	// rackReady 无论机器多快都写不出来——不是赌「机器慢到超时」。
	const holder = await spawnCheckoutHolder(dir);
	// 诊断文案宣称带 stderr 尾行：stdin 忽略、stderr 必须是 pipe 且被转发，
	// 否则 child.stderr 为 null，诊断永远只写「子进程 stderr 为空」——宣称与实际不符。
	assert(holder.child.stderr !== null, "holder 的 stderr 必须是 pipe，诊断才真能取到内容");
	assert(holder.child.stderr.listenerCount("data") > 0, "holder 的 stderr 要有转发监听，否则内容既不进诊断也不再可见");
	// 清理前先采集存在性，清理后只断言这些常量（断言不跑在已被删掉的目录上）。
	let readyWritten = false;
	let rackReadyWritten = false;
	let error;
	try {
		await waitForHolderFile(holder, holder.ready, "checkout 交接就绪信号（worktree-owner-ready）");
		readyWritten = existsSync(holder.ready);
		// 这段等待是测试自己给的短预算（不依赖整段夹具预算），只为验证诊断形状。
		await waitForChildFile(holder.rackReady, holder.child, {
			timeoutMs: 1_200,
			label: "rack 就绪信号（worktree-rack-ready）",
		});
	} catch (caught) {
		error = caught;
	} finally {
		rackReadyWritten = existsSync(holder.rackReady);
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		rmSync(dir, { recursive: true, force: true });
	}
	const message = error ? String(error.message) : "";
	// 关键性质：失败必须来自「等不到那个被故意堵住的信号」，且带标签/预期文件/子进程现场，
	// 而不是被用例级看门狗截成不知所云的「用例超时」。
	assert(readyWritten, "ready 应已写出（子进程确实跑起来了）");
	assert(error, "故意不写 startRack 时，等 rackReady 必须超时报错");
	assert(/等 rack 就绪信号（worktree-rack-ready） 超时（/.test(message), `诊断该带标签与预算，实际：${message}`);
	assert(/预期文件 /.test(message), `诊断必须带预期文件路径，实际：${message}`);
	assert(/(仍在运行（pid=|已退出（code=)/.test(message), `诊断必须带子进程现场，实际：${message}`);
	assert(!/用例超时（/.test(message), `不能被用例级看门狗抢先截断，实际：${message}`);
	assert(!rackReadyWritten, "startRack 从未写出，rackReady 不可能出现");
}, { timeoutMs: RACK_FIXTURE_WATCHDOG_MS });

await check("worktree：换目录走 cwd 帧（不靠重复 spawn），会话真的被重建", async () => {
	const { RackProcess } = hostModule;
	const dir = freshRepo("wt-cwd");
	const rack = new RackProcess("rack-test", dir);
	// 不起子进程：把 send 换成记录器，只看它发什么帧。
	const frames = [];
	rack.send = (cmd) => {
		frames.push(cmd);
		return Promise.resolve({ ok: true });
	};
	// 还没 spawn 的成员：只记 Map，不发帧（等真正 spawn 时再带上目录）。
	await rack.setDir("w1", join(dir, "wt-a"));
	assert(frames.length === 0, `没 spawn 过就不该发 cwd 帧：${JSON.stringify(frames)}`);
	// 端口：伪造「已 spawn」的内部状态（真实路径由下面的子进程用例覆盖）。
	rack.spawned.add("w1");
	rack.rememberSession("w1", join(dir, "s.json"));
	rack.rememberRole("w1", "worker", "你是工人", { codename: "阿一", up: "阿管" });
	await rack.setDir("w1", join(dir, "wt-b"));
	assert(frames.length === 1, `已 spawn 的成员换目录必须发帧：${JSON.stringify(frames)}`);
	const frame = frames[0];
	assert(frame.type === "cwd", `应当是 cwd 帧（重复 spawn 会被幂等短路）：${frame.type}`);
	assert(frame.cwd === join(dir, "wt-b") && frame.name === "w1", "帧里要带新目录与成员名");
	assert(frame.sessionFile && frame.codename === "阿一" && frame.up === "阿管", "重建会话要带上身份，否则会丢上下文");
	assert(rack.dirOf("w1") === join(dir, "wt-b"), "宿主侧也要记下新目录");
	await rack.setDir("w1", undefined);
	assert(frames[1]?.cwd === dir, "复位时应当发回主目录");
	assert(rack.dirOf("w1") === dir, "复位后宿主侧应回到主目录");
	rack.shutdown();
	rmSync(dir, { recursive: true, force: true });
});

await check("worktree：真 rack 里换目录后，成员在隔离目录写、复位后回主目录（端到端）", async () => {
	const { RackProcess } = hostModule;
	const dir = freshRepo("wt-e2e");
	const wt = join(dir, "wt-e2e-one");
	execFileSync("git", ["worktree", "add", "-q", "-b", "steward/e2e", wt, "main"], { cwd: dir });
	const rack = new RackProcess("rack-e2e", dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	// Drive the real rack and bash tool without credentials or a remote model.
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const content = messages.at(-1)?.content;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part.text).join("\n");
		const target = { "write in worktree": "wt", "write in main": "main" }[text];
		const delta = target ? {
			tool_calls: [{ index: 0, id: `cwd-${target}`, type: "function", function: {
				name: "bash", arguments: JSON.stringify({ command: `printf %s ${target} > who.txt` }),
			} }],
		} : { content: "写入完成" };
		const frame = (data, finish) => `data: ${JSON.stringify({ id: "cwd-probe", object: "chat.completion.chunk", model: "cwd-probe", choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, target ? "tool_calls" : "stop") + "data: [DONE]\n\n");
	});
	const events = [];
	const tracker = new statusModule.StatusTracker(stewardPaths(dir), DEFAULT_CONFIG, () => {}, () => {});
	const homeSettled = Promise.withResolvers();
	let home = false;
	const homeStates = [];
	rack.onEvent((name, event) => {
		events.push(event.kind);
		tracker.observe(name, event);
		if (!home) return;
		homeStates.push([event.kind, tracker.get(name)?.state]);
		if (event.kind === "settled" && !event.id) homeSettled.resolve();
	});
	try {
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "cwd-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "cwd-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await rack.setDir("w1", wt);
		await rack.spawnMember("w1");
		// 先在隔离目录写入，文件不能落到主目录。
		await rack.send({ type: "prompt", name: "w1", text: "write in worktree" }, 10_000);
		const firstRequest = events.indexOf("request_start");
		const firstTool = events.indexOf("tool_start");
		const firstDelta = events.indexOf("text_delta");
		assert(firstRequest >= 0 && firstRequest < firstTool && (firstDelta < 0 || firstRequest < firstDelta),
			`rack 必须在模型输出和工具调用之前发 request_start：${events.join(", ")}`);
		assert(events.indexOf("request_end") > firstRequest && events.indexOf("request_end") < firstTool, "助手消息结束后先关闭模型请求，再执行工具");
		assert(existsSync(join(wt, "who.txt")), "成员应当落在 worktree 里");
		assert(!existsSync(join(dir, "who.txt")), "不该写进主目录");
		// 2. 复位：同一成员换回主目录，会话被重建（不是继续用旧目录）。
		await rack.setDir("w1", undefined);
		home = true;
		await rack.send({ type: "prompt", name: "w1", text: "write in main", streaming: "followUp" }, 10_000);
		const deadline = setTimeout(() => homeSettled.reject(new Error("后台会话超时")), 10_000);
		try {
			await homeSettled.promise;
		} finally {
			clearTimeout(deadline);
		}
		assert(homeStates.some(([kind, state]) => kind === "agent_start" && state === "running"), "后台 followUp 应在首包前显示工作");
		assert(homeStates.some(([kind, state]) => kind === "tool_start" && state === "running") && tracker.get("w1")?.state === "idle", "跟随实际工具和会话结算显示运行或空闲");
		// rack 侧真的把会话挪了目录（不只是宿主记了个 Map）。
		const status = await rack.send({ type: "status", name: "w1" }, 30_000);
		assert(status?.busy === false, "换目录后会话应当还活着、并且空闲");
		assert(existsSync(join(dir, "who.txt")), "复位后应当写回主目录");
		assert(readFileSync(join(wt, "who.txt"), "utf8").trim() === "wt", "worktree 里应当是隔离那一轮写的");
		assert(readFileSync(join(dir, "who.txt"), "utf8").trim() === "main", "主目录里应当是复位那一轮写的");
	} finally {
		try {
			await rack.shutdown();
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

await check("worktree：真实 rack 删除隔离目录后再派活，拒绝回落主目录并在重绑后恢复", async () => {
	const dir = freshRepo("wt-stale-dir");
	const wt = join(dir, "wt-stale-one");
	mkdirSync(wt, { recursive: true });
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const sessionsDir = join(dir, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	const toolResults = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		const last = messages.at(-1);
		const content = last?.content;
		const text = typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
		if (last?.role === "tool") toolResults.push(text);
		let delta;
		let finish = "stop";
		if (last?.role === "user" && text.includes("write in worktree")) {
			delta = { tool_calls: [{ index: 0, id: "stale-wt", type: "function", function: {
				name: "bash", arguments: JSON.stringify({ command: "printf %s wt > sentinel.txt" }),
			} }] };
			finish = "tool_calls";
		} else if (last?.role === "user" && text.includes("write after delete")) {
			// 与首次派活同一个 sentinel 写入刺激：若失效后仍回落主目录起会话，这里就会在根目录落下 sentinel.txt。
			delta = { tool_calls: [{ index: 0, id: "stale-after-delete", type: "function", function: {
				name: "bash", arguments: JSON.stringify({ command: "printf %s wt > sentinel.txt" }),
			} }] };
			finish = "tool_calls";
		} else if (last?.role === "user" && text.includes("write after rebind")) {
			delta = { tool_calls: [{ index: 0, id: "rebind-wt", type: "function", function: {
				name: "bash", arguments: JSON.stringify({ command: "printf %s wt > sentinel.txt" }),
			} }] };
			finish = "tool_calls";
		} else {
			delta = { content: "写入完成" };
		}
		const frame = (data, finishReason) => `data: ${JSON.stringify({ id: "stale-dir-probe", object: "chat.completion.chunk", model: "stale-dir-probe", choices: [{ index: 0, delta: data, finish_reason: finishReason }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, finish) + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const warnings = [];
	const toolErrors = [];
	const pool = new hostModule.RackPool({
		cwd: dir,
		rackSize: 1,
		sessionsDir,
		onWarning: (message) => warnings.push(message),
	});
	pool.onMemberEvent((_name, event) => {
		if (event.kind === "tool_end" && event.isError) toolErrors.push(event.tool);
	});
	try {
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "stale-dir-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stale-dir-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(sessionsDir, "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { model: "stub/stale-dir-probe" });
		await pool.setMemberDir("w1", wt);
		const first = await pool.runTask("w1", "write in worktree", 20_000);
		assert(first.status === "done" && readFileSync(join(wt, "sentinel.txt"), "utf8").trim() === "wt", `前置：首轮必须真在隔离目录写成功：${JSON.stringify(first)}`);
		rmSync(wt, { recursive: true, force: true });
		// 登记目录被删后不得再起会话：不拦就会落回根主目录（root 主分支）直接改代码，验收时才暴露。
		let refusal;
		try {
			refusal = await pool.runTask("w1", "write after delete", 20_000);
		} catch (error) {
			refusal = error;
		}
		// 拒绝意味着第二条提示根本没进 rack：同一 sentinel 的写入刺激不会落到根目录。旧回落若回归，这里先是根目录多出 sentinel.txt。
		assert(!existsSync(join(dir, "sentinel.txt")), `失效目录后不得回落到主目录执行：${toolResults.join("\n---\n")}`);
		assert(refusal instanceof Error, `删除目录后派活必须被拒绝：${JSON.stringify(refusal)}`);
		assert(refusal.message.includes(wt) && refusal.message.includes("拒绝回落"), `拒绝原因必须点名失效目录：${refusal.message}`);
		assert(toolErrors.length === 0, `失联目录不得先跑起会话再报 cwd 失效：${toolResults.join("\n---\n")}`);
		// 拒绝发生在派活前：整轮只应有首轮那一次工具执行，不得再跑任何工具。
		assert(toolResults.length === 1, `失联目录后不得再执行任何工具：${toolResults.join("\n---\n")}`);
		assert(
			warnings.some((message) => message.includes(wt) && message.includes("拒绝回落到项目主目录")),
			`失效目录必须明确告警：${JSON.stringify(warnings)}`,
		);
		// 重建并重新登记同一路径后必须恢复正常派活（不靠回落到主目录）。
		mkdirSync(wt, { recursive: true });
		await pool.setMemberDir("w1", wt);
		const reborn = await pool.runTask("w1", "write after rebind", 20_000);
		assert(reborn.status === "done", `重绑后派活应正常完成：${JSON.stringify(reborn)}`);
		assert(readFileSync(join(wt, "sentinel.txt"), "utf8").trim() === "wt", `重绑后必须写回隔离目录：${existsSync(join(wt, "sentinel.txt"))}`);
		assert(!existsSync(join(dir, "sentinel.txt")), `重绑后写入也只能落在隔离目录：${toolResults.join("\n---\n")}`);
	} finally {
		await pool.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：/steward worktree 子命令能被解析（list/show/merge/drop）", async () => {
	const { parseStewardCommand } = await load("extension/steward.js");
	assert(parseStewardCommand("worktree").sub === "worktree", "worktree 应识为子命令");
	assert(parseStewardCommand("worktree merge t-1").rest.join(" ") === "merge t-1", "应把参数交给子命令");
	// 整句不落在子命令里时仍然当任务。
	assert(parseStewardCommand("修一下 worktree").sub === "", "首词不是子命令就当任务");
});

await check("worktree：boss worktree 工具支持 list/show/merge/drop 与草案门禁且同步事实状态", async () => {
	const { createWorktreeTool } = await load("tools/boss/worktree.js");
	const { recordFact, readFacts } = await load("workflow/facts.js");
	const dir = freshRepo("wt-boss-tool");
	const paths = stewardPaths(dir);
	try {
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.setTask("验收工作树");

		const recMerge = wt.createWorktree({ root: dir, taskId: "t-wt-merge", allowDirty: true });
		const recDrop = wt.createWorktree({ root: dir, taskId: "t-wt-drop", allowDirty: true });
		writeFileSync(join(recMerge.path, "feature.txt"), "ready to merge\n", "utf8");
		writeFileSync(join(recDrop.path, "scratch.txt"), "discard me\n", "utf8");

		recordFact(paths, {
			taskId: "t-wt-merge",
			member: "w1",
			codename: "阿一",
			goal: "实现特性",
			summary: "新增 feature.txt",
			report: "t-wt-merge.md",
			worktreeBranch: recMerge.branch,
			at: 1,
		});
		recordFact(paths, {
			taskId: "t-wt-drop",
			member: "w1",
			codename: "阿一",
			goal: "实验改动",
			summary: "新增 scratch.txt",
			report: "t-wt-drop.md",
			worktreeBranch: recDrop.branch,
			at: 2,
		});

		const tool = createWorktreeTool(() => runtime);
		const ctx = { cwd: dir };

		// 空团队首建期 list / show 可只读查阅，merge / drop 被门禁拦截
		const listDraft = await tool.execute("1", { action: "list" }, undefined, undefined, ctx);
		assert(!listDraft.isError && listDraft.content[0].text.includes("t-wt-merge") && listDraft.content[0].text.includes("t-wt-drop"), "list 应列出待验收 worktree");
		const showDraft = await tool.execute("2", { action: "show", taskId: "t-wt-merge" }, undefined, undefined, ctx);
		assert(!showDraft.isError && showDraft.content[0].text.includes("feature.txt"), "show 应展示差异");
		const blockedMerge = await tool.execute("3", { action: "merge", taskId: "t-wt-merge" }, undefined, undefined, ctx);
		assert(blockedMerge.isError && blockedMerge.details?.blocked === true, "空团队首建期应拦截 merge");
		const blockedDrop = await tool.execute("4", { action: "drop", taskId: "t-wt-drop" }, undefined, undefined, ctx);
		assert(blockedDrop.isError && blockedDrop.details?.blocked === true, "空团队首建期应拦截 drop");

		// 首批成员入册后 boss 可直接验收 merge 与 drop
		const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿一", role: "worker" }]);
		assert(hired.ok, `入册应成功：${hired.message}`);

		const merged = await tool.execute("5", { action: "merge", taskId: "t-wt-merge" }, undefined, undefined, ctx);
		assert(!merged.isError && merged.details?.ok === true, `确认后 merge 应成功：${merged.content[0].text}`);
		assert(readFileSync(join(dir, "feature.txt"), "utf8").trim() === "ready to merge", "merge 后改动应合入主目录基线");
		assert(!existsSync(recMerge.path), "merge 后应清理隔离目录");

		const safeBlockedDrop = await tool.execute("6a", { action: "drop", taskId: "t-wt-drop" }, undefined, undefined, ctx);
		assert(
			safeBlockedDrop.isError && safeBlockedDrop.details?.ok === false && existsSync(recDrop.path),
			`默认 drop 不得误删未提交改动：${safeBlockedDrop.content[0].text}`,
		);

		const dropped = await tool.execute("6", { action: "drop", taskId: "t-wt-drop", force: true }, undefined, undefined, ctx);
		assert(!dropped.isError && dropped.details?.ok === true, `确认并传 force: true 后 drop 应成功：${dropped.content[0].text}`);
		assert(!existsSync(join(dir, "scratch.txt")) && !existsSync(recDrop.path), "drop 后改动与隔离目录均应清除");

		const factsAfter = readFacts(paths);
		const mergeFact = factsAfter.find((f) => f.taskId === "t-wt-merge");
		assert(mergeFact && !mergeFact.worktreeBranch, `merge 后应移除该事实的待合并分支标注：${JSON.stringify(mergeFact)}`);
		assert(!factsAfter.some((f) => f.taskId === "t-wt-drop"), "drop 后应移出废弃的共享事实");

		const listAfter = await tool.execute("7", { action: "list" }, undefined, undefined, ctx);
		assert(listAfter.content[0].text.includes("没有隔离中的 worktree"), "全部处理后 list 应为空");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("模型分层：真 rack 按角色和单人覆盖命中不同模型与思考强度，缺失模型回退默认并告警", async () => {
	const { dir, paths } = freshProject("rack-model-tier");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const seenModels = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		seenModels.push(body.model);
		const frame = (data, finish) =>
			`data: ${JSON.stringify({ id: "tier-probe", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", content: `from:${body.model}` }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const warnings = [];
	let runtime;
	try {
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [
						{ id: "default-model", reasoning: true },
						{ id: "fast-worker", reasoning: true },
						{ id: "deep-reviewer", reasoning: true },
					],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "default-model" }));
		writeFileSync(paths.config, JSON.stringify({
			roleModels: { worker: "stub/fast-worker", reviewer: "stub/deep-reviewer" },
			roleThinking: { worker: "low", reviewer: "high" },
		}));
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿快", role: "worker", department: "" },
			{ name: "r1", codename: "阿审", role: "reviewer", department: "" },
			{ name: "w2", codename: "阿回", role: "worker", department: "", model: "stub/nonexistent-model" },
		]);
		saveTeam(paths, team);

		process.env.PI_CODING_AGENT_DIR = agentDir;
		runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => {},
			onWarning: (msg) => warnings.push(msg),
		});
		runtime.start();

		const rackW1 = await runtime.pool.ensureMember("w1");
		const statusW1 = await rackW1.send({ type: "status", name: "w1" }, 10_000);
		assert(statusW1.model === "stub/fast-worker" && statusW1.thinkingLevel === "low", `worker 应命中角色模型与 low 思考：${JSON.stringify(statusW1)}`);

		const rackR1 = await runtime.pool.ensureMember("r1");
		const statusR1 = await rackR1.send({ type: "status", name: "r1" }, 10_000);
		assert(statusR1.model === "stub/deep-reviewer" && statusR1.thinkingLevel === "high", `reviewer 应命中角色模型与 high 思考：${JSON.stringify(statusR1)}`);

		const rackW2 = await runtime.pool.ensureMember("w2");
		const statusW2 = await rackW2.send({ type: "status", name: "w2" }, 10_000);
		assert(statusW2.model === "stub/default-model", `不存在的模型应回退到 Pi 默认模型：${JSON.stringify(statusW2)}`);
		assert(warnings.some((w) => w.includes("nonexistent-model") && w.includes("回退")), `回退时应发 warning：${JSON.stringify(warnings)}`);

		const out1 = await runtime.pool.runTask("w1", "ping", 15_000);
		const out2 = await runtime.pool.runTask("r1", "ping", 15_000);
		assert(out1.text.includes("from:fast-worker") && out2.text.includes("from:deep-reviewer"), `真实请求应命中各自模型：${JSON.stringify({ out1, out2, seenModels })}`);
	} finally {
		await runtime?.stopAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("模型跟随：未配置模型的成员默认跟随 boss 当前模型并在 boss 切换模型后平滑同步", async () => {
	const { dir, paths } = freshProject("rack-follow-boss");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const seenModels = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		seenModels.push(body.model);
		const frame = (data, finish) =>
			`data: ${JSON.stringify({ id: "follow-probe", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", content: `from:${body.model}` }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	let runtime;
	try {
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [
						{ id: "settings-default", reasoning: true },
						{ id: "boss-model-a", reasoning: true },
						{ id: "boss-model-b", reasoning: true },
						{ id: "pinned-reviewer", reasoning: true },
					],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "settings-default" }));
		writeFileSync(paths.config, JSON.stringify({
			roleModels: { reviewer: "stub/pinned-reviewer" },
		}));
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿跟", role: "worker", department: "" },
			{ name: "r1", codename: "阿定", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		process.env.PI_CODING_AGENT_DIR = agentDir;
		runtime = new StewardRuntime({
			cwd: dir,
			defaultModel: { model: "stub/boss-model-a", thinkingLevel: "high" },
			deliverToBoss: () => {},
		});
		runtime.start();

		// 1. 未配模型的 worker 跟随 boss 当前模型（boss-model-a），而非 settings-default；有角色配置的 reviewer 保持 pinned-reviewer。
		const out1 = await runtime.pool.runTask("w1", "first", 15_000);
		const outR = await runtime.pool.runTask("r1", "review", 15_000);
		assert(out1.text.includes("from:boss-model-a"), `未配模型的成员应跟随 boss 当前模型：${JSON.stringify(out1)}`);
		assert(outR.text.includes("from:pinned-reviewer"), `已配角色模型的成员应保持自身配置：${JSON.stringify(outR)}`);

		// 2. boss 切换模型到 boss-model-b / low，未配模型的 worker 下次派活自动同步重绑。
		runtime.setDefaultModel({ model: "stub/boss-model-b", thinkingLevel: "low" });
		const out2 = await runtime.pool.runTask("w1", "second", 15_000);
		const rackW1 = await runtime.pool.ensureMember("w1");
		const statusW1 = await rackW1.send({ type: "status", name: "w1" }, 10_000);
		assert(out2.text.includes("from:boss-model-b") && statusW1.thinkingLevel === "low", `boss 切模型后成员应平滑同步：${JSON.stringify({ out2, statusW1, seenModels })}`);
	} finally {
		await runtime?.stopAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：惰性退出隔离目录走 release-dir 帧释放会话与锁，不急切冷启主目录会话", async () => {
	const { RackProcess, RackPool } = hostModule;
	const dir = freshRepo("wt-lazy-release");
	try {
		const rack = new RackProcess("rack-lazy", dir);
		const frames = [];
		rack.send = (cmd) => {
			frames.push(cmd);
			return Promise.resolve({ ok: true });
		};
		// 已在隔离目录 spawn 过 → releaseDir 只发 release-dir，不发 cwd 重建主目录会话。
		await rack.setDir("w1", join(dir, "wt-1"));
		await rack.spawnMember("w1");
		assert(frames.length === 1 && frames[0].type === "spawn", `首次应发 spawn：${JSON.stringify(frames)}`);
		await rack.releaseDir("w1");
		assert(frames.length === 2 && frames[1].type === "release-dir" && frames[1].name === "w1", `应发 release-dir 惰性释放：${JSON.stringify(frames)}`);
		assert(rack.dirOf("w1") === dir && rack.spawnedNames.length === 0, "释放后应清掉目录与 spawned 标记，等待下次按目标目录惰性启动");
		// 再次进入新隔离目录并 spawn，全程不需要主目录中转冷启。
		await rack.setDir("w1", join(dir, "wt-2"));
		assert(frames.length === 2, "未 spawn 时 setDir 仅记目录不发 cwd 帧");
		await rack.spawnMember("w1");
		assert(frames.length === 3 && frames[2].type === "spawn" && frames[2].cwd === join(dir, "wt-2"), `下次直接在新隔离目录 spawn：${JSON.stringify(frames)}`);
		// 处于主目录时调用 releaseDir 为空操作，不误释放暖会话。
		rack.dirs.delete("w1");
		await rack.releaseDir("w1");
		assert(frames.length === 3 && rack.spawnedNames.includes("w1"), "已在主目录时 releaseDir 不应释放暖会话");

		// RackPool.setMemberDir(member, undefined) 委派到 rack.releaseDir。
		const pool = new RackPool({ cwd: dir, rackSize: 4 });
		const r = pool.rackFor("w1");
		let released = 0;
		r.releaseDir = async () => { released += 1; };
		await pool.setMemberDir("w1", join(dir, "wt-3"));
		await pool.setMemberDir("w1", undefined);
		assert(released === 1 && pool.memberDir("w1") === undefined, "pool.setMemberDir(undefined) 应通过 releaseDir 惰性释放");
		rack.shutdown();
		pool.shutdown();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：talk 显式传 isolate=true 时跳过主目录写者排队并直接分配隔离 worktree", async () => {
	const dir = freshRepo("wt-explicit-isolate");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker" },
		{ name: "w2", codename: "阿二", role: "worker" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const soloEntered = Promise.withResolvers();
	const releaseSolo = Promise.withResolvers();
	const isolatedEntered = Promise.withResolvers();
	const seen = new Map();
	try {
		runtime.pool.runTask = async (name, text) => {
			seen.set(name, runtime.pool.memberDir(name));
			if (name === "w1") {
				soloEntered.resolve();
				await releaseSolo.promise;
			} else if (name === "w2") {
				isolatedEntered.resolve();
			}
			return { status: "done", text: `done:${name}:${text.slice(-4)}` };
		};
		// 先单独派 w1 在主目录开工。
		await runtime.talk("w1", "主目录单人任务");
		await soloEntered.promise;
		assert(seen.get("w1") === undefined, "首个单人写任务应在主目录执行");

		// 随后跨轮交错派 w2，显式传 isolate: true —— 不必等 w1 收工，立刻在独立 worktree 启动并完成。
		const isoTask = await runtime.talk("w2", "交错并行任务", false, undefined, undefined, { isolate: true });
		await Promise.race([
			isolatedEntered.promise,
			new Promise((_, reject) => setTimeout(() => reject(new Error("isolate=true 不应被主目录写者阻塞")), 2000)),
		]);
		const wtPath = runtime.worktreeOf(isoTask.taskId)?.path;
		assert(wtPath && seen.get("w2") === wtPath, `w2 应直接进入独立 worktree：${JSON.stringify({ wtPath, seen: seen.get("w2") })}`);

		releaseSolo.resolve();
		await runtime.settlePending(3000);
		assert(existsSync(isoTask.reportPath), "交错隔离任务应正常交付报告");
	} finally {
		releaseSolo.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("派活预警：并行写任务声明重叠文件或父子目录时返回非阻断警告，同成员或只读成员不误报", async () => {
	const { createCreateTaskTool } = await load("tools/boss/create-task.js");
	const dir = freshRepo("wt-file-overlap");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker" },
		{ name: "w2", codename: "阿二", role: "worker" },
		{ name: "r1", codename: "阿审", role: "reviewer" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const hold = Promise.withResolvers();
	try {
		runtime.pool.runTask = async () => {
			await hold.promise;
			return { status: "done", text: "ok" };
		};
		// w1 正在改 src/workflow/runtime.ts（带 file:line 行号）。
		const first = await runtime.createTask("w1", "修改运行时", undefined, undefined, { files: ["./src/workflow/runtime.ts:750-820"] });
		assert(!first.warnings?.length, "首个写任务不应有重叠警告");

		// 同一成员 w1 再排一单同文件：串行执行，不应误报。
		const sameMember = await runtime.createTask("w1", "追加注释", undefined, undefined, { files: ["src/workflow/runtime.ts#L10-L20"] });
		assert(!sameMember.warnings?.length, "同一成员串行任务不应误报重叠");

		// 只读 reviewer 读同一文件：不改文件，不应误报。
		const reader = await runtime.createTask("r1", "审查运行时", undefined, undefined, { files: ["src/workflow/runtime.ts:12"] });
		assert(!reader.warnings?.length, "只读成员不应触发写重叠预警");

		// 另一写成员 w2 声明父目录 src/workflow/（与剥离行号后的 src/workflow/runtime.ts 重叠）→ 返回非阻断预警。
		const createTaskTool = createCreateTaskTool(() => runtime);
		const toolRes = await createTaskTool.execute("t-ov", {
			target: "w2",
			goal: "重构工作流目录",
			files: ["src/workflow/"],
			isolate: true,
		}, undefined, undefined, { cwd: dir });
		assert(!toolRes.isError && toolRes.details?.status === "accepted", `重叠预警应为非阻断受理：${JSON.stringify(toolRes)}`);
		assert(
			toolRes.details?.warnings?.length === 2
			&& toolRes.content[0].text.includes("文件边界重叠")
			&& toolRes.content[0].text.includes("src/workflow")
			&& toolRes.content[0].text.includes(first.taskId),
			`工具返回应包含重叠路径与在途成员提示：${toolRes.content[0].text}`,
		);

		// 另一写成员声明无关目录 docs/README.md → 无警告。
		const disjoint = await runtime.createTask("w2", "更新文档", undefined, undefined, { files: ["docs/README.md"] });
		assert(!disjoint.warnings?.length, `无关路径不应预警：${JSON.stringify(disjoint.warnings)}`);
	} finally {
		hold.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("codemode：真 rack 默认全角色激活 codemode 且可运行脚本并守住只读边界，codemode=false 可关闭", async () => {
	const { dir } = freshProject("rack-codemode");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(dir, "hello.txt"), "hi\n", "utf8");
	const toolResults = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const last = body.messages.at(-1);
		const text = typeof last?.content === "string"
			? last.content
			: (last?.content ?? []).map((part) => part.text ?? "").join("\n");
		let delta;
		let finishReason = "stop";
		if (last?.role === "user" && text.includes("run-codemode")) {
			delta = {
				tool_calls: [{
					index: 0,
					id: "cm-1",
					type: "function",
					function: {
						name: "codemode",
						arguments: JSON.stringify({
							code: 'const files = await tools.ls({}); return JSON.stringify({ hasHello: files.includes("hello.txt"), hasWrite: "write" in tools, hasWait: "wait" in tools });',
						}),
					},
				}],
			};
			finishReason = "tool_calls";
		} else {
			toolResults.push(text);
			delta = { content: `DONE:${text}` };
		}
		const frame = (data, finish) => `data: ${JSON.stringify({ id: "cm-probe", object: "chat.completion.chunk", model: "cm-probe", choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, finishReason) + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const poolOn = new hostModule.RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "s-on"), codemode: true });
	const poolOff = new hostModule.RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "s-off"), codemode: false });
	try {
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "cm-probe" }],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "cm-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;

		// 1. 默认开启：planner 拿到 codemode，脚本可调用 tools.ls，但拿不到 write 也拿不到 model-only 的 wait。
		poolOn.bindRole("p1", "planner");
		const rackOn = await poolOn.ensureMember("p1");
		const statusOn = await rackOn.send({ type: "status", name: "p1" }, 15_000);
		assert(statusOn.tools?.includes("codemode"), `planner 应激活 codemode：${JSON.stringify(statusOn.tools)}`);
		assert(!statusOn.tools?.includes("write") && !statusOn.tools?.includes("bash"), `planner 仍保持纯只读：${JSON.stringify(statusOn.tools)}`);
		const outcome = await poolOn.runTask("p1", "run-codemode", 30_000);
		assert(outcome.status === "done", `codemode 脚本任务应完成：${JSON.stringify(outcome)}`);
		const joined = toolResults.join("\n");
		assert(joined.includes('"hasHello":true'), `脚本应通过 tools.ls 看到 hello.txt：${joined}`);
		assert(joined.includes('"hasWrite":false'), `planner 的 codemode 不得暴露 write：${joined}`);
		assert(joined.includes('"hasWait":false'), `model-only 的 wait 不得暴露给 codemode 脚本：${joined}`);

		// 2. codemode: false 关闭：worker 不注册也不激活 codemode。
		poolOff.bindRole("w1", "worker");
		const rackOff = await poolOff.ensureMember("w1");
		const statusOff = await rackOff.send({ type: "status", name: "w1" }, 15_000);
		assert(!statusOff.tools?.includes("codemode"), `codemode=false 时不应激活 codemode：${JSON.stringify(statusOff.tools)}`);
	} finally {
		await poolOn.shutdownAndWait();
		await poolOff.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：识别到被忽略的交付物时保留隔离目录与分支，回执点名可取回路径", async () => {
	const dir = freshRepo("wt-keep-ignored");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-keep" });
		// tracked 改动照旧合并；被忽略的交付物进不了提交，必须留着现场。
		writeFileSync(join(record.path, "README.md"), "隔离里改完\n");
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "交付报告\n");
		mkdirSync(join(record.path, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(record.path, "node_modules/pkg/index.js"), "依赖\n");
		const visible = wt.git(record.path, ["status", "--porcelain"]).stdout.trim();
		assert(visible === "M README.md", `测试前提：ignored 文件不进 status：${JSON.stringify(visible)}`);

		const receipt = runtime.mergeWorktree("t-keep");
		assert(receipt.ok, `合并本身应成功：${receipt.message}`);
		assert(
			!receipt.message.includes("worktree 与分支已清理"),
			`有交付物时不能先清理再提示（boss 驳回点）：${receipt.message}`,
		);
		assert(existsSync(record.path), `隔离目录必须保留，返回时还能操作：${receipt.message}`);
		assert(receipt.message.includes(record.path) && receipt.message.includes(record.branch), `回执要点名路径与分支：${receipt.message}`);
		assert(receipt.message.includes("dist/report.txt"), `回执要点名交付物：${receipt.message}`);
		assert(!receipt.message.includes("node_modules"), `依赖目录不该淹没回执：${receipt.message}`);
		// 交接的那一刻文件真的还在（不是「说过之后才被删」）。
		assert(existsSync(join(record.path, "dist/report.txt")), `合并返回时交付物必须仍可读取：${record.path}`);
		assert(readFileSync(join(record.path, "dist/report.txt"), "utf8") === "交付报告\n", "交付物内容应完好");
		assert(readFileSync(join(dir, "README.md"), "utf8") === "隔离里改完\n", "tracked 改动仍应合并回主目录");
		assert(!existsSync(join(dir, "dist")) && !existsSync(join(dir, "run.log")), "主目录不该凭空出现被忽略文件");

		// 取走前不带 force 的 drop 会保护未纳入提交的交付物；确认废弃须传 force: true。
		const safeBlocked = runtime.discardWorktree("t-keep");
		assert(!safeBlocked.ok && existsSync(record.path), `不带 force 不得误删保留的交付物现场：${safeBlocked.message}`);
		const dropped = runtime.discardWorktree("t-keep", { force: true });
		assert(dropped.ok, `显式强制丢弃应成功：${dropped.message}`);
		assert(!existsSync(record.path), "丢弃后目录应消失");
		assert(!wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "丢弃后分支应删除");
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：只有被忽略的交付物、没有 tracked 改动时同样保留现场并点名两份文件", async () => {
	const dir = freshRepo("wt-keep-ignored-only");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-keep-only" });
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "只交报告\n");
		writeFileSync(join(record.path, "run.log"), "只有日志\n");
		assert(wt.git(record.path, ["status", "--porcelain"]).stdout.trim() === "", "测试前提：没有 tracked 改动时 status 为空");

		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const receipt = runtime.mergeWorktree("t-keep-only");
		assert(receipt.ok, `合并应成功：${receipt.message}`);
		assert(receipt.message.includes("本次没有创建新提交") && receipt.message.includes(mainHead), `零提交的保留现场回执也要说明 HEAD 未变：${receipt.message}`);
		assert(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim() === mainHead, "零提交保留现场也不得移动 HEAD");
		assert(existsSync(record.path), `没有任何 tracked 改动也必须保留交付物现场：${receipt.message}`);
		assert(receipt.message.includes("dist/report.txt") && receipt.message.includes("run.log"), `回执要点名两份交付物：${receipt.message}`);
		assert(receipt.message.includes(record.path) && receipt.message.includes(record.branch), `回执要点名路径与分支：${receipt.message}`);
		assert(!receipt.message.includes("worktree 与分支已清理"), `此时不能清理：${receipt.message}`);
		assert(receipt.message.includes("移走需保留的文件后可重试 merge") && receipt.message.includes('no-ff') && receipt.message.includes("force: true"), `保留现场回执要给出可执行的收尾：${receipt.message}`);
		assert(readFileSync(join(record.path, "dist/report.txt"), "utf8") === "只交报告\n", "交付物必须仍可读取");
		assert(!existsSync(join(dir, "dist/report.txt")) && !existsSync(join(dir, "run.log")), "被忽略文件不该出现在主目录");

		assert(!runtime.discardWorktree("t-keep-only").ok && existsSync(record.path), "不带 force 不得误删被忽略交付物现场");
		const dropped = runtime.discardWorktree("t-keep-only", { force: true });
		assert(dropped.ok && !existsSync(record.path), `显式强制丢弃应成功：${dropped.message}`);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：交付物检测失败不得当成「没有交付物」，也不静默清理", () => {
	// 纯判据：检测失败一律按「可能还有交付物」处理，只有 检测成功且真没有文件 才允许清理。
	assert(wt.shouldKeepWorktree({ ok: false, files: [] }), "检测失败必须保留现场");
	assert(wt.shouldKeepWorktree({ ok: false, files: ["dist/report.txt"] }), "检测失败且有候选也必须保留");
	assert(wt.shouldKeepWorktree({ ok: true, files: ["dist/report.txt"] }), "有交付物必须保留");
	assert(!wt.shouldKeepWorktree({ ok: true, files: [] }), "检测成功且确无交付物才清理");

	const dir = freshRepo("wt-detect-fail");
	let runtime;
	const exclude = join(dir, ".git/info/exclude");
	let saved = "";
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-detect-fail" });
		writeFileSync(join(record.path, "README.md"), "改完\n");
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "别删我\n");

		// 制造真实的检测失败：把 exclude 文件换成目录，`git ls-files --ignored` 直接 fatal。
		saved = readFileSync(exclude, "utf8");
		rmSync(exclude, { force: true });
		mkdirSync(exclude);
		const artifacts = wt.ignoredArtifacts(record.path);
		assert(artifacts.ok === false, `检测失败必须如实上报 ok:false，实际 ${JSON.stringify(artifacts)}`);
		assert(artifacts.files.length === 0 && artifacts.more === 0, `失败时不该伪造清单：${JSON.stringify(artifacts)}`);
		assert(wt.shouldKeepWorktree(artifacts), "检测失败的结论必须是「保留」");

		// 真跑一次合并：检测/状态读不出来时既不能报成功，也不能把现场清掉。
		const receipt = runtime.mergeWorktree("t-detect-fail");
		assert(!receipt.ok, `检测失败时不能报合并成功：${receipt.message}`);
		assert(existsSync(record.path) && existsSync(join(record.path, "dist/report.txt")), `现场必须保留：${receipt.message}`);
	} finally {
		runtime?.stop();
		if (saved) {
			rmSync(exclude, { recursive: true, force: true });
			writeFileSync(exclude, saved);
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：孤儿隔离目录可被识别并批量丢弃，/steward team clear --force 可连同隔离目录与暂停任务一并强制清理", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = await load("extension/steward.js");
	const { worktreeArtifacts } = await load("project/paths.js");
	const dir = freshRepo("wt-clear-force");
	let runtime;
	try {
		const paths = stewardPaths(dir);
		// 1) 正常建一条 worktree + 一条非标准分支名的孤儿 git worktree（无索引）+ 一个未登记残留目录 + 一个损坏索引文件。
		const normal = wt.createWorktree({ root: dir, taskId: "t-normal" });
		const orphanPath = join(paths.root, "worktrees", "t-orphan-dir");
		wt.git(dir, ["worktree", "add", "-b", "steward/cleanup-fail", orphanPath, "HEAD"], false);
		const staleDir = join(paths.root, "worktrees", "t-unregistered");
		mkdirSync(staleDir, { recursive: true });
		writeFileSync(join(staleDir, "junk.txt"), "leftover\n");
		writeFileSync(join(paths.root, "worktree-index", "corrupt.json"), "{broken json");
		// 同时在主仓建一个非 steward/ 的用户分支，确认强制清理绝不误删它。
		wt.git(dir, ["branch", "user-feature"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const listed = runtime.worktreeList();
		assert(listed.some((r) => r.taskId === "t-normal"), "应列出正常 worktree");
		assert(listed.some((r) => r.taskId === "t-orphan-dir" && r.branch === "steward/cleanup-fail"), `应发现非标准分支孤儿 worktree：${JSON.stringify(listed)}`);
		assert(listed.some((r) => r.taskId === "t-unregistered"), `应发现未登记残留目录：${JSON.stringify(listed)}`);

		// 2) 不带 --force 的 /steward team clear 仍拒绝删除，并给出 drop --all 与 team clear --force 提示。
		const notes = [];
		let reset = false;
		await runStewardCommand("team clear", {
			runtime,
			ctx: { cwd: dir, ui: { notify: (msg) => notes.push(msg), confirm: async () => true } },
			resetAll() { reset = true; },
		});
		assert(!reset && existsSync(normal.path) && existsSync(orphanPath), "普通 team clear 不应删除待验收隔离目录");
		assert(notes.at(-1)?.includes("/steward worktree drop --all") && notes.at(-1)?.includes("/steward team clear --force"),
			`普通 team clear 应给出批量丢弃与强制清理指引：${notes.at(-1)}`);

		// 3) /steward worktree drop --all 一次性清理所有隔离目录、steward/* 分支、残留目录与损坏索引。
		notes.length = 0;
		await runStewardCommand("worktree drop --all", {
			runtime,
			ctx: { cwd: dir, ui: { notify: (msg) => notes.push(msg), confirm: async () => true } },
			resetAll() {},
		});
		assert(worktreeArtifacts(dir).length === 0, `drop --all 后不应残留任何隔离产物：${JSON.stringify(worktreeArtifacts(dir))}`);
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", normal.branch]).ok, "正常 steward 分支应删除");
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/cleanup-fail"]).ok, "孤儿 steward/* 分支应删除");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-feature"]).ok, "非 steward/ 用户分支绝不能被删");

		// 4) 再建隔离目录并写一条暂停任务快照：/steward team clear --force 确认后应连同隔离目录与状态目录一并清干净。
		const again = wt.createWorktree({ root: dir, taskId: "t-force-clear" });
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [{ taskId: "t-force-clear", target: "w1", text: "paused", sessionId: "s-old", createdAt: Date.now() }] }));
		notes.length = 0;
		await runStewardCommand("team clear --force", {
			runtime,
			ctx: { cwd: dir, ui: { notify: (msg) => notes.push(msg), confirm: async () => true } },
			resetAll() { reset = true; },
		});
		assert(reset, `team clear --force 应触发 resetAll：${notes.join(" | ")}`);
		assert(!existsSync(again.path) && !existsSync(paths.root), `team clear --force 应清理隔离目录与状态目录：${notes.join(" | ")}`);
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", again.branch]).ok, "team clear --force 应一并删除 steward/* 分支");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-feature"]).ok, "team clear --force 仍不碰用户分支");
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：loadWorktrees 单次调用只探测一次 Git 根与一次 worktree 列表", () => {
	const dir = freshRepo("wt-git-probe");
	const paths = stewardPaths(dir);
	try {
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const baseCommit = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const index = join(paths.root, "worktree-index");
		mkdirSync(index, { recursive: true });
		for (let i = 0; i < 20; i += 1) {
			const taskId = `t-git-probe-${i}`;
			writeFileSync(join(index, `${taskId}.json`), JSON.stringify({ taskId, base: "main", baseCommit, createdAt: 0 }));
		}
		const binDir = join(dir, ".git-probe-bin");
		const logPath = join(dir, ".git-probe.log");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "git"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$GIT_PROBE_LOG\"\nexec \"$GIT_PROBE_REAL\" \"$@\"\n");
		chmodSync(join(binDir, "git"), 0o755);
		writeFileSync(logPath, "");
		const previousPath = process.env.PATH;
		const previousLog = process.env.GIT_PROBE_LOG;
		const previousReal = process.env.GIT_PROBE_REAL;
		process.env.PATH = `${binDir}:${previousPath ?? ""}`;
		process.env.GIT_PROBE_LOG = logPath;
		process.env.GIT_PROBE_REAL = realGit;
		try {
			const records = wt.loadWorktrees(dir);
			const commands = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
			const rootProbes = commands.filter((line) => line === "rev-parse --show-toplevel").length;
			const listProbes = commands.filter((line) => line === "worktree list --porcelain -z").length;
			assert(rootProbes === 1, `20 个索引也应只探测 1 次 Git 根，实际 ${rootProbes}：${commands.join(" | ")}`);
			assert(listProbes === 1, `单次 loadWorktrees 应只枚举 1 次 worktree，实际 ${listProbes}：${commands.join(" | ")}`);
			assert(records.length === 20, `应恢复全部 20 条索引：${records.length}`);
			assert(records.every((record) => record.stateRoot === dir), `索引应归属实际仓库根：${JSON.stringify({ actual: records[0]?.stateRoot, expected: dir })}`);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			if (previousLog === undefined) delete process.env.GIT_PROBE_LOG;
			else process.env.GIT_PROBE_LOG = previousLog;
			if (previousReal === undefined) delete process.env.GIT_PROBE_REAL;
			else process.env.GIT_PROBE_REAL = previousReal;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：prune 安全清理无效/已合并/缺失目录与已合入孤儿分支，保留未提交、未合入与在途目录", async () => {
	const dir = freshRepo("wt-prune");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	// 1) 空 worktree（无任何改动）→ 无效，应被清理
	const wtEmpty = wt.createWorktree({ root: dir, taskId: "t-empty", owner: "w1", department: "core" });
	// 2) 已提交但尚未合入的 worktree → 有效，必须保留
	const wtCommitted = wt.createWorktree({ root: dir, taskId: "t-unmerged", owner: "w1", department: "core" });
	writeFileSync(join(wtCommitted.path, "README.md"), "committed change\n");
	wt.git(wtCommitted.path, ["add", "README.md"], false);
	wt.git(wtCommitted.path, ["commit", "-m", "work commit"], false);
	// 2b) 只有空提交（树未变）的 worktree → 仍有独有提交，必须保留
	const wtEmptyCommit = wt.createWorktree({ root: dir, taskId: "t-empty-commit", owner: "w1", department: "core" });
	wt.git(wtEmptyCommit.path, ["commit", "--allow-empty", "-m", "empty work"], false);
	const wtDirty = wt.createWorktree({ root: dir, taskId: "t-dirty", owner: "w2", department: "core" });
	writeFileSync(join(wtDirty.path, "dirty.txt"), "uncommitted\n");
	// 4) 已合入（no-ff 真实祖先）但目录残留的 worktree → 无效，应被清理
	const wtMerged = wt.createWorktree({ root: dir, taskId: "t-merged", owner: "w2", department: "core" });
	writeFileSync(join(wtMerged.path, "merged.txt"), "merged work\n");
	wt.git(wtMerged.path, ["add", "merged.txt"], false);
	wt.git(wtMerged.path, ["commit", "-m", "merged work"], false);
	const mergedRes = wt.mergeWorktree(wtMerged, { strategy: "no-ff" });
	assert(mergedRes.ok, `前置 merge 应成功：${JSON.stringify(mergedRes)}`);
	// 4b) squash 集成过、但提交不是基线祖先：没有可证实的提交关系，只能保守保留（不得凭树内容相同判无效）
	const wtSquashed = wt.createWorktree({ root: dir, taskId: "t-squash-merged", owner: "w1", department: "core" });
	writeFileSync(join(wtSquashed.path, "squashed.txt"), "squashed work\n");
	wt.git(wtSquashed.path, ["add", "squashed.txt"], false);
	wt.git(wtSquashed.path, ["commit", "-m", "squashed work"], false);
	const squashedRes = wt.mergeWorktree(wtSquashed);
	assert(squashedRes.ok && squashedRes.newCommit === true, `前置 squash merge 应成功：${JSON.stringify(squashedRes)}`);
	// 5) 在途任务 worktree → 即使暂无改动也仍在跑，必须保留
	const wtActive = wt.createWorktree({ root: dir, taskId: "t-inflight", owner: "w1", department: "core" });
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [{
				taskId: "t-inflight",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "跑着的任务",
				state: "active",
				reportPath: join(paths.reports, "t-inflight.md"),
				createdAt: Date.now(),
				generation: 1,
				run: { sessionId: "s-live", sender: "boss", generation: 1, acceptedAt: Date.now() },
			}],
		}),
	);
	// 6) 一条已合入孤儿 steward/* 分支 + 一条未合入孤儿 steward/* 分支 + 一条只有 squash 记录（非祖先）的孤儿分支
	wt.git(dir, ["branch", "steward/orphan-merged", "HEAD"], false);
	wt.git(dir, ["branch", "steward/orphan-unmerged", wtCommitted.branch], false);
	wt.git(dir, ["branch", "steward/orphan-squash", wtSquashed.branch], false);
	// 7) 隔离目录被异常删除、但未合入提交还在分支上：索引必须保留，分支不得被清
	const wtGone = wt.createWorktree({ root: dir, taskId: "t-gone", owner: "w2", department: "core" });
	writeFileSync(join(wtGone.path, "gone.txt"), "unmerged work\n");
	wt.git(wtGone.path, ["add", "gone.txt"], false);
	wt.git(wtGone.path, ["commit", "-m", "gone work"], false);
	rmSync(wtGone.path, { recursive: true, force: true });
	// 8) 隔离目录被异常删除且分支无未合入提交：prune 应能删分支并收回索引
	const wtGoneEmpty = wt.createWorktree({ root: dir, taskId: "t-gone-empty", owner: "w2", department: "core" });
	rmSync(wtGoneEmpty.path, { recursive: true, force: true });
	// 9) 普通用户工作树（仓库根下，不在 Steward 状态路径）被挪走：公开 prune 不得清其登记
	const userCheckout = join(dir, "user-checkout");
	wt.git(dir, ["worktree", "add", "-q", "-b", "user-side", userCheckout, "HEAD"], false);
	rmSync(userCheckout, { recursive: true, force: true });

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		assert(wt.inspectWorktreeValidity(wtEmpty).valid === false, "空 worktree 应判无效");
		assert(wt.inspectWorktreeValidity(wtCommitted).valid === true, "有未合入提交的 worktree 应判有效");
		assert(wt.inspectWorktreeValidity(wtDirty).valid === true, "有未提交改动的 worktree 应判有效");
		assert(wt.inspectWorktreeValidity(wtMerged).valid === false, "已合入无残留改动的 worktree 应判无效");
		// squash 集成后分支提交不是基线祖先：没有可证实的提交关系，只能保守保留；旧记录缺 base 时回退 baseCommit。
		assert(wt.inspectWorktreeValidity(wtSquashed).valid === true && wt.inspectWorktreeValidity(wtSquashed).reason.includes("未合入"), `squash 集成的分支不得凭树内容相同判无效：${JSON.stringify(wt.inspectWorktreeValidity(wtSquashed))}`);
		assert(wt.inspectWorktreeValidity({ ...wtSquashed, base: undefined }).valid === true, "旧记录缺基线名时应回退 baseCommit 判据并保留");
		assert(wt.inspectWorktreeValidity(wtEmptyCommit).valid === true && wt.inspectWorktreeValidity(wtEmptyCommit).reason.includes("1 个未合入"), `空提交也是独有历史：${JSON.stringify(wt.inspectWorktreeValidity(wtEmptyCommit))}`);
		assert(!runtime.discardWorktree("t-squash-merged").ok && existsSync(wtSquashed.path), "非 force drop 不得删 squash 集成的独有历史");

		const pruned = runtime.pruneWorktrees({ pruneOrphanBranches: true });
		assert(pruned.ok, `prune 应成功：${pruned.message}`);
		assert(pruned.prunedIds.includes("t-empty") && pruned.prunedIds.includes("t-merged"), `应清理空与已合入 worktree：${JSON.stringify(pruned)}`);
		assert(!pruned.prunedIds.includes("t-unmerged") && !pruned.prunedIds.includes("t-dirty") && !pruned.prunedIds.includes("t-inflight"), "有效与在途 worktree 不得被清理");
		assert(!pruned.prunedIds.includes("t-squash-merged") && existsSync(wtSquashed.path), "prune 不得凭树内容相同删掉 squash 集成的独有历史");
		assert(!pruned.prunedIds.includes("t-empty-commit") && existsSync(wtEmptyCommit.path), "prune 不得删掉空提交留下的独有历史");
		assert(!existsSync(wtEmpty.path) && !existsSync(wtMerged.path), "已清理 worktree 目录应消失");
		assert(existsSync(wtCommitted.path) && existsSync(wtDirty.path) && existsSync(wtActive.path), "被保留的 worktree 目录必须仍在");
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-merged"]).ok, "已合入孤儿 steward 分支应被清理");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-unmerged"]).ok, "未合入孤儿 steward 分支绝不能被删");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-squash"]).ok, "只有 squash 记录的孤儿分支不是祖先，不得回收");
		assert(!pruned.prunedIds.includes("t-gone") && runtime.worktreeOf("t-gone"), "目录丢失但分支未合入的 worktree 索引不得被清理");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtGone.branch}`]).ok, "其未合入临时分支也必须保留");
		assert(pruned.prunedIds.includes("t-gone-empty") && !runtime.worktreeOf("t-gone-empty"), `目录丢失的空 worktree 应连索引一起清掉：${JSON.stringify(pruned)}`);
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtGoneEmpty.branch}`]).ok, "失效 worktree 的临时分支应随之删除");
		const registered = wt.git(dir, ["worktree", "list", "--porcelain"]).stdout;
		assert(registered.includes(userCheckout), "公开 prune 不得清掉用户挪走的普通工作树登记");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-side"]).ok, "用户工作树分支不得被牵连");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：返工目录登记与 prune 真互斥（同一 runtime、无 sessionId）：先登记保留，先清理/独占明确拒绝且无账本副作用", async () => {
	const dir = freshRepo("wt-prune-rework-race");
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const store = await load("workflow/task-store.js");
	const ledgerRow = (taskId, state, claim) => ({
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "重新登记的返工",
		state,
		...(claim ? { worktreeClaim: { path: claim.path, createdAt: claim.createdAt } } : {}),
		reportPath: join(paths.reports, `${taskId}.md`),
		createdAt: Date.now(),
	});
	let child;
	try {
		mkdirSync(dirname(paths.tasks), { recursive: true });
		const wtRace = wt.createWorktree({ root: dir, taskId: "t-race-rework" });
		const wtGone = wt.createWorktree({ root: dir, taskId: "t-race-gone" });

		// 先登记：prune 入口已读完任务快照，filter 回调里才把返工登记落盘（同一 runtime、无 sessionId：
		// 账本只有 state=active，没有 journal 的 run 快照——只查 readTasks 的实现会漏掉并误删目录）。
		let registerSideEffects = 0;
		const pruned = runtime.pruneWorktrees({
			pruneOrphanBranches: true,
			filter: (record) => {
				if (record.taskId !== "t-race-rework") return true;
				const guarded = runtime.withReusedWorktree("t-race-rework", wtRace, () => {
					registerSideEffects += 1;
					store.writeTaskLedger(paths, new Map([["t-race-rework", ledgerRow("t-race-rework", "active", wtRace)]]));
					return "registered";
				});
				assert(guarded.ok === true, `先登记必须成功：${JSON.stringify(guarded)}`);
				return true;
			},
		});
		assert(registerSideEffects === 1, "登记回调必须恰好执行一次");
		assert(pruned.ok, `prune 不该失败：${pruned.message}`);
		assert(!pruned.prunedIds.includes("t-race-rework"), `快照后登记的返工目录不得被清理：${JSON.stringify(pruned)}`);
		assert(existsSync(wtRace.path), "返工目录必须原样保留，否则后续 isolateFor 会报原 worktree 不存在");
		assert(
			pruned.kept.some((item) => item.taskId === "t-race-rework" && item.reason === "任务仍在执行中"),
			`独占锁内应重读账本并保留：${JSON.stringify(pruned.kept)}`,
		);

		// 先清理：普通 prune 已把空目录清掉并释放独占锁，晚到的返工登记复查发现索引/目录失联 → 明确拒绝，
		// 登记回调不得执行（无账本写入、无返工消息）。
		assert(pruned.prunedIds.includes("t-race-gone"), `无登记的空目录应先被清理：${JSON.stringify(pruned)}`);
		assert(!existsSync(wtGone.path), "先清理阶段目录应已消失");
		const registerAfterClean = runtime.withReusedWorktree("t-race-gone", wtGone, () => {
			registerSideEffects += 100;
			store.writeTaskLedger(paths, new Map([["t-race-gone", ledgerRow("t-race-gone", "active", wtGone)]]));
			return "registered";
		});
		assert(registerAfterClean.ok === false, `目录已清理后登记必须拒绝：${JSON.stringify(registerAfterClean)}`);
		assert(registerAfterClean.reason.includes("已不存在或已被替换"), `拒绝文案须说明目录失联：${registerAfterClean.reason}`);
		assert(registerSideEffects === 1, "拒绝时登记回调不得执行（无账本/通知副作用）");
		assert(!store.readTaskLedger(paths).has("t-race-gone"), "拒绝时不得写账本");

		// 独占（验收/合并）中的目录：共享锁当场被拒（ProjectBusyError），同样零副作用。
		const wtBusy = wt.createWorktree({ root: dir, taskId: "t-race-busy" });
		const busyLock = wt.worktreeLockFile(dir, "t-race-busy");
		const busySignal = join(dir, "busy-signal");
		const busyAck = join(dir, "busy-ack");
		const busyScript = `import { existsSync, writeFileSync } from "node:fs"; import { pathToFileURL } from "node:url"; const lockMod = await import(pathToFileURL(${JSON.stringify(join(buildDir, "project/lock.js"))}).href); const [lock, signal, ack] = process.argv.slice(1); const release = lockMod.acquireProjectLock(lock, "exclusive", 0); writeFileSync(signal, "held"); while (!existsSync(ack)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); release();`;
		child = spawn(process.execPath, ["--input-type=module", "-e", busyScript, busyLock, busySignal, busyAck], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const closed = new Promise((resolve) => child.on("close", resolve));
		await waitForChildFile(busySignal, child, { label: "worktree 独占锁持有者" });
		const prunedBusy = runtime.pruneWorktrees();
		assert(existsSync(wtBusy.path), "持锁中的 worktree 必须保留");
		assert(
			prunedBusy.kept.some((item) => item.taskId === "t-race-busy" && item.reason === "隔离目录正在使用或验收中"),
			`持锁目录应报告占用保留：${JSON.stringify(prunedBusy.kept)}`,
		);
		const registerBusy = runtime.withReusedWorktree("t-race-busy", wtBusy, () => {
			registerSideEffects += 1000;
			return "registered";
		});
		assert(registerBusy.ok === false, `独占中的目录登记必须拒绝：${JSON.stringify(registerBusy)}`);
		assert(registerBusy.reason.includes("正在被合并、丢弃或验收占用"), `拒绝文案须说明占用：${registerBusy.reason}`);
		assert(registerSideEffects === 1, "独占拒绝时不得执行登记回调");
		writeFileSync(busyAck, "release");
		await closed;
		child = undefined;
	} finally {
		if (child?.exitCode === null) child.kill();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：执行凭据（run / worktreeClaim）统一挡住 merge/drop/prune；queued 不误保护、旧 active 僵尸可验收、清空凭据后正常收尾", async () => {
	const dir = freshRepo("wt-execution-claim");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿青", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "返工完成" });
	runtime.start();
	const store = await load("workflow/task-store.js");
	const journal = await load("workflow/task-journal.js");
	let child;
	try {
		mkdirSync(dirname(paths.tasks), { recursive: true });
		const row = (taskId, extra = {}) => ({
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "执行凭据探针",
			state: "active",
			reportPath: join(paths.reports, `${taskId}.md`),
			createdAt: Date.now(),
			...extra,
		});
		const writeRows = (...rows) => store.writeTaskLedger(paths, new Map(rows.map((entry) => [entry.taskId, entry])));
		const readRow = (taskId) => store.readTaskLedger(paths).get(taskId);
		const seedCommit = (record) => {
			// 前面的 merge 会把种子文件合进主分支，后面的工作树从 HEAD 建 → 每次用与任务同名的独立文件。
			writeFileSync(join(record.path, `${record.taskId}.txt`), "work\n");
			const added = wt.git(record.path, ["add", "-A"]);
			const committed = wt.git(record.path, ["commit", "-qm", "work"]);
			assert(added.ok && committed.ok, `种子提交失败：${JSON.stringify({ added, committed, path: record.path })}`);
		};

		// 1) 无 sessionId 返工登记只有 worktreeClaim（无 run）：merge / drop / prune 三入口同一凭据拒绝。
		const wtClaim = wt.createWorktree({ root: dir, taskId: "t-claim-nosession" });
		seedCommit(wtClaim);
		writeRows(row("t-claim-nosession", { worktreeClaim: { path: wtClaim.path, createdAt: wtClaim.createdAt } }));
		const merged = runtime.mergeWorktree("t-claim-nosession");
		assert(!merged.ok && merged.message.includes("还未完成"), `有认领凭据时 merge 必须拒绝：${merged.message}`);
		assert(merged.message.includes(wtClaim.path), `拒绝文案须指明仍在认领的目录：${merged.message}`);
		const dropped = runtime.discardWorktree("t-claim-nosession");
		assert(!dropped.ok && dropped.message.includes("还未完成"), `有认领凭据时 drop 必须拒绝：${dropped.message}`);
		const prunedClaim = runtime.pruneWorktrees();
		assert(
			!prunedClaim.prunedIds.includes("t-claim-nosession") && existsSync(wtClaim.path),
			`认领中的目录 prune 必须保留：${JSON.stringify(prunedClaim)}`,
		);
		assert(
			prunedClaim.kept.some((item) => item.taskId === "t-claim-nosession" && item.reason === "任务仍在执行中"),
			`认领凭据应报任务仍在执行：${JSON.stringify(prunedClaim.kept)}`,
		);

		// 交卷/停止：凭据与 run 同生命周期（clearTaskRun），清掉后目录可正常验收。
		const claimRec = readRow("t-claim-nosession");
		assert(journal.clearTaskRun(claimRec) === true, "清理应同时摘掉目录认领");
		claimRec.state = "pending_review";
		writeRows(claimRec);
		const mergedAfterClear = runtime.mergeWorktree("t-claim-nosession");
		assert(mergedAfterClear.ok, `凭据清除后 merge 应放行：${mergedAfterClear.message}`);
		assert(!existsSync(wtClaim.path), "merge 成功后目录应被收尾");

		// 1c) 崩溃恢复：只有 worktreeClaim、没有 run 的 queued 行，重启时没有可重投的 session 快照；
		// 必须在 resumeTasks 里安全释放孤儿认领，否则目录会被永久挡住。
		const wtOrphanClaim = wt.createWorktree({ root: dir, taskId: "t-claim-orphan" });
		seedCommit(wtOrphanClaim);
		writeRows(
			row("t-claim-orphan", {
				state: "queued",
				worktreeClaim: { path: wtOrphanClaim.path, createdAt: wtOrphanClaim.createdAt },
			}),
		);
		const resumedOrphan = runtime.resumeTasks();
		assert(resumedOrphan === 0, `无 session 的 claim-only 行不应被误重投：${resumedOrphan}`);
		const orphanRec = readRow("t-claim-orphan");
		assert(orphanRec?.worktreeClaim === undefined, `重启后必须释放无主 worktreeClaim：${JSON.stringify(orphanRec?.worktreeClaim)}`);
		const mergedOrphan = runtime.mergeWorktree("t-claim-orphan");
		assert(mergedOrphan.ok, `释放无主认领后 merge 必须放行：${mergedOrphan.message}`);
		assert(!existsSync(wtOrphanClaim.path), "merge 成功后孤儿目录应被收尾");

		// 1b) 真入口：无 sessionId 的 rework_task 必须写出目录认领（而不是只翻 active、无凭据）。
		const wtReal = wt.createWorktree({ root: dir, taskId: "t-claim-real" });
		seedCommit(wtReal);
		writeRows(row("t-claim-real", { state: "pending_review", reportPath: join(paths.reports, "t-claim-real.md") }));
		writeFileSync(join(paths.reports, "t-claim-real.md"), "- status: done\n- member: w1\n");
		const reworked = await runtime.reworkTask("boss", "t-claim-real", "继续改：补写证据");
		assert(reworked.ok, `无 sessionId 的返工应能真登记：${JSON.stringify(reworked)}`);
		const realRec = readRow("t-claim-real");
		assert(realRec?.state === "active" && realRec.run === undefined, `无 sessionId 返工不得留下 run 快照：${JSON.stringify(realRec?.run)}`);
		assert(
			realRec?.worktreeClaim?.path === wtReal.path && realRec.worktreeClaim.createdAt === wtReal.createdAt,
			`无 sessionId 返工必须写出目录认领：${JSON.stringify(realRec?.worktreeClaim)}`,
		);
		const mergedReal = runtime.mergeWorktree("t-claim-real");
		assert(!mergedReal.ok && mergedReal.message.includes("还未完成"), `真入口登记的认领必须挡住 merge：${mergedReal.message}`);
		const prunedReal = runtime.pruneWorktrees();
		assert(
			!prunedReal.prunedIds.includes("t-claim-real") && existsSync(wtReal.path),
			`真入口登记的认领必须挡住 prune：${JSON.stringify(prunedReal)}`,
		);
		const realCleared = readRow("t-claim-real");
		journal.clearTaskRun(realCleared);
		realCleared.state = "pending_review";
		writeRows(realCleared);
		const droppedReal = runtime.discardWorktree("t-claim-real", { force: true });
		assert(droppedReal.ok, `凭据清掉后显式 force 丢弃应放行：${droppedReal.message}`);
		assert(!existsSync(wtReal.path), "drop 成功后目录应消失");

		// 2) 82e304c 的 queued 行（run.reworkWorktree）：不能因旧判据只看 state 而误放过，也不能永久挡清理。
		const wtQueued = wt.createWorktree({ root: dir, taskId: "t-claim-queued" });
		seedCommit(wtQueued);
		writeRows(
			row("t-claim-queued", {
				state: "queued",
				run: { sessionId: "s-queued", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkWorktree: wtQueued },
			}),
		);
		const mergedQueued = runtime.mergeWorktree("t-claim-queued");
		assert(!mergedQueued.ok && mergedQueued.message.includes("还未完成"), `排队返工目录不得被合并：${mergedQueued.message}`);
		const droppedQueued = runtime.discardWorktree("t-claim-queued");
		assert(!droppedQueued.ok && droppedQueued.message.includes("还未完成"), `排队返工目录不得被丢弃：${droppedQueued.message}`);
		const prunedQueued = runtime.pruneWorktrees();
		assert(
			!prunedQueued.prunedIds.includes("t-claim-queued") && existsSync(wtQueued.path),
			`queued 的返工目录 prune 必须保留：${JSON.stringify(prunedQueued)}`,
		);
		const queuedRec = readRow("t-claim-queued");
		journal.clearTaskRun(queuedRec);
		queuedRec.state = "pending_review";
		writeRows(queuedRec);
		const prunedQueuedAfter = runtime.pruneWorktrees();
		assert(
			prunedQueuedAfter.prunedIds.includes("t-claim-queued") ||
				prunedQueuedAfter.kept.find((item) => item.taskId === "t-claim-queued")?.reason.includes("未合入") === true,
			`凭据清掉后 queued 不得再报「任务仍在执行中」（否则就是永久僵尸保护）：${JSON.stringify(prunedQueuedAfter)}`,
		);
		assert(
			!prunedQueuedAfter.kept.some((item) => item.taskId === "t-claim-queued" && item.reason === "任务仍在执行中"),
			`凭据清掉后不得再用凭据理由保留：${JSON.stringify(prunedQueuedAfter.kept)}`,
		);
		const droppedQueuedAfter = runtime.discardWorktree("t-claim-queued", { force: true });
		assert(droppedQueuedAfter.ok && !existsSync(wtQueued.path), `凭据清掉后显式 force 丢弃应放行：${droppedQueuedAfter.message}`);

		// 3) 旧 active 僵尸（报告 failed、无 run / 无认领）：可以直接验收，不再被 state===active 永久挡住。
		const wtZombieMerge = wt.createWorktree({ root: dir, taskId: "t-claim-zombie-merge" });
		seedCommit(wtZombieMerge);
		writeRows(row("t-claim-zombie-merge"));
		writeFileSync(join(paths.reports, "t-claim-zombie-merge.md"), "- status: failed\n- member: w1\n");
		const mergedZombie = runtime.mergeWorktree("t-claim-zombie-merge");
		assert(mergedZombie.ok, `旧 active 无凭据的失败单必须可正常合并验收：${mergedZombie.message}`);
		const wtZombie = wt.createWorktree({ root: dir, taskId: "t-claim-zombie" });
		writeRows(row("t-claim-zombie"));
		writeFileSync(join(paths.reports, "t-claim-zombie.md"), "- status: failed\n- member: w1\n");
		const prunedZombie = runtime.pruneWorktrees();
		assert(
			prunedZombie.prunedIds.includes("t-claim-zombie") && !existsSync(wtZombie.path),
			`旧 active 无凭据的僵尸目录应被清理：${JSON.stringify(prunedZombie)}`,
		);

		// 4) 在途（R5：成员已在同一目录执行，run.started.worktree）：merge / drop 拒绝；交卷后目录可清理。
		const wtRunning = wt.createWorktree({ root: dir, taskId: "t-claim-running" });
		writeRows(
			row("t-claim-running", {
				state: "active",
				run: {
					sessionId: "s-running",
					sender: "boss",
					generation: 1,
					acceptedAt: Date.now(),
					started: { at: Date.now(), worktree: { path: wtRunning.path, createdAt: wtRunning.createdAt } },
				},
			}),
		);
		const mergedRunning = runtime.mergeWorktree("t-claim-running");
		assert(!mergedRunning.ok && mergedRunning.message.includes("还未完成"), `在途目录不得被合并：${mergedRunning.message}`);
		const droppedRunning = runtime.discardWorktree("t-claim-running");
		assert(!droppedRunning.ok && droppedRunning.message.includes("还未完成"), `在途目录不得被丢弃：${droppedRunning.message}`);
		const prunedRunning = runtime.pruneWorktrees();
		assert(
			!prunedRunning.prunedIds.includes("t-claim-running") && existsSync(wtRunning.path),
			`在途目录 prune 必须保留：${JSON.stringify(prunedRunning)}`,
		);
		const runningRec = readRow("t-claim-running");
		journal.clearTaskRun(runningRec);
		runningRec.state = "pending_review";
		writeRows(runningRec);
		const prunedRunningAfter = runtime.pruneWorktrees();
		assert(
			!prunedRunningAfter.kept.some((item) => item.taskId === "t-claim-running" && item.reason === "任务仍在执行中"),
			`失败/交卷后凭据清掉，不得再以凭据理由永久保留：${JSON.stringify(prunedRunningAfter.kept)}`,
		);
		const droppedRunningAfter = existsSync(wtRunning.path)
			? runtime.discardWorktree("t-claim-running", { force: true })
			: { ok: prunedRunningAfter.prunedIds.includes("t-claim-running"), message: "prune 已收尾" };
		assert(droppedRunningAfter.ok && !existsSync(wtRunning.path), `凭据清掉后显式 force 丢弃应放行：${droppedRunningAfter.message}`);

		// 5) 验收占用（prune/合并的独占锁持在别的进程）：merge / drop 的文案必须点明占用，不能伪装成凭据拒绝。
		wt.createWorktree({ root: dir, taskId: "t-claim-busy" });
		const busyLock = wt.worktreeLockFile(dir, "t-claim-busy");
		const busySignal = join(dir, "claim-busy-signal");
		const busyAck = join(dir, "claim-busy-ack");
		const busyScript = `import { existsSync, writeFileSync } from "node:fs"; import { pathToFileURL } from "node:url"; const lockMod = await import(pathToFileURL(${JSON.stringify(join(buildDir, "project/lock.js"))}).href); const [lock, signal, ack] = process.argv.slice(1); const release = lockMod.acquireProjectLock(lock, "exclusive", 0); writeFileSync(signal, "held"); while (!existsSync(ack)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); release();`;
		child = spawn(process.execPath, ["--input-type=module", "-e", busyScript, busyLock, busySignal, busyAck], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const closed = new Promise((resolve) => child.on("close", resolve));
		await waitForChildFile(busySignal, child, { label: "验收占用锁持有者" });
		const mergedBusy = runtime.mergeWorktree("t-claim-busy");
		assert(!mergedBusy.ok && mergedBusy.message.includes("正在使用或验收"), `占用时 merge 文案须点明占用：${mergedBusy.message}`);
		const droppedBusy = runtime.discardWorktree("t-claim-busy");
		assert(!droppedBusy.ok && droppedBusy.message.includes("正在使用或验收"), `占用时 drop 文案须点明占用：${droppedBusy.message}`);
		writeFileSync(busyAck, "release");
		await closed;
		child = undefined;
	} finally {
		if (child?.exitCode === null) child.kill();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：交卷登记已落盘、报告尚未完成发布（run 未清）时，凭据拒绝文案必须可重试而不是「未完成」", async () => {
	const dir = freshRepo("wt-report-window-claim");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿青", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const store = await load("workflow/task-store.js");
	const taskId = "t-window-claim";
	const startedAt = Date.now();
	mkdirSync(dirname(paths.tasks), { recursive: true });
	const wtWindow = wt.createWorktree({ root: dir, taskId });
	// 真实窗口：成员已交卷（账本 `pending_review` + `reportedDone` + `lastReportText`），报告发布收尾（rename + 摘 run）
	// 还没发生（可能在另一个前台里进行），于是 run 仍在盘上、报告文件也还没出现。
	writeFileSync(join(wtWindow.path, `${taskId}.txt`), "work\n");
	wt.git(wtWindow.path, ["add", "-A"], false);
	wt.git(wtWindow.path, ["commit", "-qm", "work"], false);
	store.writeTaskLedger(paths, new Map([[
		taskId,
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "窗口任务",
			state: "active",
			reportPath: join(paths.reports, `${taskId}.md`),
			createdAt: startedAt,
			generation: 1,
			run: { sessionId: "sess-old-front", sender: "boss", generation: 1, acceptedAt: startedAt, started: { at: startedAt } },
		},
	]]));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "窗口任务" });
	runtime.start();
	try {
		const member = runtime.team.members.w1;
		// 1) 交卷登记（真实入口）：runtime-delivery 锁内写 state=pending_review / reportedDone=true / lastReportText，不动 run。
		runtime.delivery.deliverReport(member, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "done",
			taskId,
			text: "结论：窗口交付完成",
		});
		// 2) 这里故意不调 `settleDeliveredReport`：报告尚未 rename 到盘上，正是「已交卷登记、收尾未完成」的瞬间。
		const windowRow = store.readTaskLedger(paths).get(taskId);
		assert(windowRow?.state === "pending_review" && windowRow.reportedDone === true, `前置：账本必须已交卷：${JSON.stringify(windowRow)}`);
		assert(windowRow?.run !== undefined, "前置：交卷登记不摘 run，发布收尾才摘（窗口里 run 必须还在）");
		assert(!existsSync(join(paths.reports, `${taskId}.md`)), "前置：报告还没发布到盘上");

		// 凭据闸：这是可重试的短暂窗口，不能回「任务还未完成…请恢复原会话继续任务」让人以为要重跑。
		const droppedWindow = runtime.discardWorktree(taskId);
		assert(!droppedWindow.ok, `报告未发布时 drop 仍应拒绝：${droppedWindow.message}`);
		assert(
			droppedWindow.message.includes("正在发布") && droppedWindow.message.includes("稍后重试"),
			`已交卷行的残留 run 必须回可重试文案：${droppedWindow.message}`,
		);
		assert(!droppedWindow.message.includes("还未完成"), `可重试窗口不得写成「还未完成」：${droppedWindow.message}`);
		const mergedWindow = runtime.mergeWorktree(taskId);
		assert(!mergedWindow.ok, `报告未发布时 merge 仍应拒绝：${mergedWindow.message}`);
		assert(
			mergedWindow.message.includes("正在发布") && mergedWindow.message.includes("稍后重试"),
			`merge 在发布窗口也必须回可重试文案：${mergedWindow.message}`,
		);
		assert(existsSync(wtWindow.path), "窗口拒绝不得先拆目录（重试时现场还在）");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：隔离目录被异常删除后仍能 drop/prune 收尾，不被 used by worktree 卡死", () => {
	const dir = freshRepo("wt-gone-dir");
	try {
		const gone = wt.createWorktree({ root: dir, taskId: "t-gone-direct" });
		writeFileSync(join(gone.path, "deliverable.txt"), "work\n");
		wt.git(gone.path, ["add", "-A"], false);
		wt.git(gone.path, ["commit", "-qm", "work"], false);
		const live = wt.createWorktree({ root: dir, taskId: "t-live-direct" });
		// 另一条无关 checkout 也被挪走、登记仍在：drop 目标时不得被连带清理
		const bystander = wt.createWorktree({ root: dir, taskId: "t-bystander-direct" });
		rmSync(bystander.path, { recursive: true, force: true });
		rmSync(gone.path, { recursive: true, force: true });
		assert(wt.inspectWorktreeValidity(gone).valid, "有未合入提交的残留分支仍应判有效");
		const dropped = wt.removeWorktree(gone);
		assert(dropped.ok, `目录消失后仍应能删分支收尾：${dropped.reason}`);
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${gone.branch}`]).ok, "残留的 steward 分支应已删除");
		assert(!existsSync(join(dir, ".pi/steward/worktree-index/t-gone-direct.json")), "索引文件应被收回");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${live.branch}`]).ok && existsSync(live.path), "别的活 worktree 不应受牵连");
		const registered = wt.git(dir, ["worktree", "list", "--porcelain"]).stdout;
		assert(!registered.includes(gone.path), "目标失联登记应被精确移除");
		assert(registered.includes(bystander.path), "无关的失联 worktree 登记绝不能连带清掉");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${bystander.branch}`]).ok, "无关失联 worktree 的分支也必须保留");
		wt.git(dir, ["worktree", "remove", "--force", bystander.path], false);
		wt.git(dir, ["branch", "-D", bystander.branch], false);

		const empty = wt.createWorktree({ root: dir, taskId: "t-gone-empty-direct" });
		rmSync(empty.path, { recursive: true, force: true });
		assert(wt.inspectWorktreeValidity(empty).valid === false, "空且目录已丢失的应判无效");
		const cleaned = wt.removeWorktree(empty, { force: true });
		assert(cleaned.ok && !wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${empty.branch}`]).ok, `prune 走 force 路径也要能收尾：${cleaned.reason}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：失效索引清理保留仍有临时分支的恢复线索", () => {
	const dir = freshRepo("wt-orphan-index");
	try {
		const orphan = wt.createWorktree({ root: dir, taskId: "t-orphan-index" });
		writeFileSync(join(orphan.path, "lost.txt"), "unmerged work\n");
		wt.git(orphan.path, ["add", "-A"], false);
		wt.git(orphan.path, ["commit", "-qm", "work"], false);
		rmSync(orphan.path, { recursive: true, force: true });
		wt.pruneStaleWorktreeArtifacts(dir);
		assert(wt.loadWorktrees(dir).some((r) => r.taskId === "t-orphan-index"), "分支还在时不能删索引（否则任务号与基线全丢）");
		assert(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${orphan.branch}`]).ok, "未合入分支必须保留");
		const loaded = wt.loadWorktrees(dir).find((r) => r.taskId === "t-orphan-index");
		assert(wt.removeWorktree(loaded).ok, "保留的索引仍能驱动 drop 收尾");
		assert(!existsSync(join(dir, ".pi/steward/worktree-index/t-orphan-index.json")), "分支删掉后索引应被收回");

		// 相邻路径：分支已不存在，索引只是垃圾，仍应被清理
		const dead = wt.createWorktree({ root: dir, taskId: "t-dead-index" });
		rmSync(dead.path, { recursive: true, force: true });
		wt.git(dir, ["worktree", "prune"], false);
		wt.git(dir, ["branch", "-D", dead.branch], false);
		wt.pruneStaleWorktreeArtifacts(dir);
		assert(!existsSync(join(dir, ".pi/steward/worktree-index/t-dead-index.json")), "无分支无目录的失效索引应被清理");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：finish_task 结单或取消后提示失效/未合入 worktree 的处理与清理动作", async () => {
	const dir = freshRepo("wt-finish-hint");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "老周", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-fin-hint", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	try {
		runtime.start();
		// 1) 无效（空改动）worktree：finish_task(done) 明确提示已无效并要求 drop / prune 清理
		const emptyWt = wt.createWorktree({ root: dir, taskId: "t-fin-empty", owner: "w1", department: "core", assigner: "m1" });
		runtime.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-empty", {
				taskId: "t-fin-empty",
				target: "w1",
				assigner: "m1",
				assignerLabel: "老周",
				assignerDepartment: "core",
				text: "空任务",
				state: "pending_review",
				worktreeBranch: emptyWt.branch,
				reportPath: join(paths.reports, "t-fin-empty.md"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const emptyRes = await runtime.finishTask("m1", "t-fin-empty");
		assert(emptyRes.ok && emptyRes.message.includes("已无效") && emptyRes.message.includes('action: "drop"') && emptyRes.message.includes('action: "prune"'),
			`失效 worktree 结单应提示清理：${JSON.stringify(emptyRes)}`);

		// 2) 仍有未合入改动的 worktree：manager 结单提示上报 boss 合并或废弃清理；boss 结单提示 show/merge/drop
		const validWt = wt.createWorktree({ root: dir, taskId: "t-fin-valid", owner: "w1", department: "core", assigner: "m1" });
		writeFileSync(join(validWt.path, "README.md"), "待合入改动\n");
		runtime.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-valid", {
				taskId: "t-fin-valid",
				target: "w1",
				assigner: "m1",
				assignerLabel: "老周",
				assignerDepartment: "core",
				text: "有效隔离任务",
				state: "pending_review",
				worktreeBranch: validWt.branch,
				reportPath: join(paths.reports, "t-fin-valid.md"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const validMgrRes = await runtime.finishTask("m1", "t-fin-valid");
		assert(validMgrRes.ok && validMgrRes.message.includes("仍有未合入内容") && validMgrRes.message.includes("boss"),
			`有效 worktree 由部长结单应提示上报 boss 合并：${JSON.stringify(validMgrRes)}`);

		// 3) 取消含有效改动的任务（boss 侧）：提示确认废弃后 drop 清理
		const cancelWt = wt.createWorktree({ root: dir, taskId: "t-fin-cancel", owner: "w1", department: "core", assigner: "boss" });
		writeFileSync(join(cancelWt.path, "README.md"), "取消前改动\n");
		runtime.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-cancel", {
				taskId: "t-fin-cancel",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "被取消的任务",
				state: "pending_review",
				worktreeBranch: cancelWt.branch,
				reportPath: join(paths.reports, "t-fin-cancel.md"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const cancelRes = await runtime.finishTask("boss", "t-fin-cancel", { outcome: "cancelled" });
		assert(cancelRes.ok && cancelRes.message.includes("任务已取消") && cancelRes.message.includes('action: "drop"'),
			`取消隔离任务应提示清理：${JSON.stringify(cancelRes)}`);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：manager worktree 工具支持本部门 init/merge/sync/list/show/drop/prune，严禁跨部门、直属、未知归属或越权合入根主分支", async () => {
	const { ROLE_TOOLS, toolsForRole } = await load("rack/rack-protocol.js");
	const { authorize } = await load("team/authz.js");
	const { createMemberWorktreeTool } = await load("tools/member/worktree.js");

	// 1) 工具列表与参数 schema 守卫：只有 manager 有 worktree，支持 init/merge/sync/list/show/drop/prune。
	assert(toolsForRole("manager").includes("worktree"), "manager 应拥有 worktree 工具");
	for (const role of ["worker", "reviewer", "planner"]) {
		assert(!ROLE_TOOLS[role].includes("worktree"), `${role} 不应拥有 worktree 工具`);
	}
	const emitted = [];
	const tool = createMemberWorktreeTool(1, (ev) => {
		emitted.push(ev);
		return true;
	});
	const schemaText = JSON.stringify(tool.parameters);
	for (const action of ["list", "show", "init", "merge", "sync", "drop", "prune"]) {
		assert(schemaText.includes(`"${action}"`), `manager worktree 工具 schema 应包含 ${action}：${schemaText}`);
	}
	const guideText = (tool.promptGuidelines ?? []).join("\n");
	assert(guideText.includes("drop") && guideText.includes("merge") && guideText.includes("sync"), "工具提示词应写明 merge、sync 与禁止误删有效 worktree");
	const badShow = await tool.execute("wt-1", { action: "show" });
	assert(badShow.isError === true, "show 缺 taskId 时应拒绝");
	const badMerge = await tool.execute("wt-1b", { action: "merge" });
	assert(badMerge.isError === true, "merge 缺 taskId 时应拒绝");
	const okPrune = await tool.execute("wt-2", { action: "prune" });
	assert(!okPrune.isError && emitted.at(-1)?.kind === "worktree" && emitted.at(-1)?.action === "prune", "prune 应发出 worktree 事件");

	// 2) 运行时权限：core 部长 m_core 只能 list/show/drop/prune 本部门，docs / 直属 / 未知归属全拒。
	const dir = freshRepo("wt-mgr-authz");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_core", codename: "周正", role: "manager", department: "core" },
		{ name: "w_core", codename: "阿岩", role: "worker", department: "core" },
		{ name: "m_docs", codename: "许墨", role: "manager", department: "docs" },
		{ name: "w_docs", codename: "小满", role: "worker", department: "docs" },
		{ name: "w_direct", codename: "直白", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	assert(authorize(team, { from: "w_core", action: "worktree", department: "core" }).ok === false, "非主管不得操作 worktree");
	assert(authorize(team, { from: "m_core", action: "worktree", department: undefined }).ok === false, "未知归属 worktree 必须被拒绝");
	assert(authorize(team, { from: "m_core", action: "worktree", department: "" }).ok === false, "直属 boss worktree 必须拒绝主管访问");
	assert(authorize(team, { from: "m_core", action: "worktree", department: "docs" }).ok === false, "跨部门 worktree 必须拒绝主管访问");
	assert(authorize(team, { from: "m_core", action: "worktree", department: "core" }).ok === true, "本部门 worktree 应允许主管访问");

	const wtCoreEmpty = wt.createWorktree({ root: dir, taskId: "t-core-empty", owner: "w_core", department: "core" });
	const wtCoreDirty = wt.createWorktree({ root: dir, taskId: "t-core-dirty", owner: "w_core", department: "core" });
	writeFileSync(join(wtCoreDirty.path, "README.md"), "core dirty\n");
	const wtDocs = wt.createWorktree({ root: dir, taskId: "t-docs-1", owner: "w_docs", department: "docs" });
	writeFileSync(join(wtDocs.path, "README.md"), "docs dirty\n");
	const wtDirect = wt.createWorktree({ root: dir, taskId: "t-direct-1", owner: "w_direct", department: "" });
	const wtUnknown = wt.createWorktree({ root: dir, taskId: "t-unknown-1" });

	const replies = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async (name, text) => {
		replies.push({ name, text: String(text) });
		return "";
	};
	try {
		runtime.start();
		const sendWt = async (sender, payload) => {
			replies.length = 0;
			for (const handler of runtime.pool.eventHandlers) {
				handler(sender, { kind: "worktree", generation: 1, requestId: `r-${payload.action}`, ...payload });
			}
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setTimeout(resolve, 20));
			return replies.map((r) => r.text).join("\n");
		};

		const listed = await sendWt("m_core", { action: "list" });
		assert(listed.includes("t-core-empty") && listed.includes("t-core-dirty"), `本部门 list 应看到本部门条目：${listed}`);
		assert(!listed.includes("t-docs-1") && !listed.includes("t-direct-1") && !listed.includes("t-unknown-1"),
			`本部门 list 不得泄漏其他部门/直属/未知条目：${listed}`);

		const deniedDocs = await sendWt("m_core", { action: "drop", taskId: "t-docs-1" });
		assert(deniedDocs.includes("拒绝") && existsSync(wtDocs.path), `跨部门 drop 必须拒绝并保留目录：${deniedDocs}`);

		const deniedDirect = await sendWt("m_core", { action: "show", taskId: "t-direct-1" });
		assert(deniedDirect.includes("拒绝"), `直属 worktree show 必须拒绝：${deniedDirect}`);

		const deniedUnknown = await sendWt("m_core", { action: "drop", taskId: "t-unknown-1" });
		assert(deniedUnknown.includes("拒绝") && existsSync(wtUnknown.path), `未知归属 drop 必须保守拒绝：${deniedUnknown}`);

		const pruned = await sendWt("m_core", { action: "prune" });
		assert(pruned.includes("t-core-empty") && !existsSync(wtCoreEmpty.path), `本部门 prune 应清理本部门无效条目：${pruned}`);
		assert(existsSync(wtCoreDirty.path) && existsSync(wtDirect.path) && existsSync(wtUnknown.path), "本部门有效及其他部门/直属/未知条目必须完好");

		const shown = await sendWt("m_core", { action: "show", taskId: "t-core-dirty" });
		assert(shown.includes("core dirty"), `本部门 show 应返回 diff：${shown}`);

		// 部长无 force 权限：对仍含未提交改动的本部门 worktree 调 drop 必须硬拦并保留现场；对已无效（干净/无未合入提交）的本部门 worktree 可正常 drop。
		const deniedDirtyDrop = await sendWt("m_core", { action: "drop", taskId: "t-core-dirty" });
		assert(
			deniedDirtyDrop.includes("拒绝丢弃") && existsSync(wtCoreDirty.path),
			`部长 drop 未提交改动的 worktree 必须硬拦防误删：${deniedDirtyDrop}`,
		);
		const wtCoreClean = wt.createWorktree({ root: dir, taskId: "t-core-clean", owner: "w_core", department: "core" });
		const droppedClean = await sendWt("m_core", { action: "drop", taskId: "t-core-clean" });
		assert(droppedClean.includes("已丢弃") && !existsSync(wtCoreClean.path), `本部门无效 worktree 应允许部长 drop：${droppedClean}`);
		// Boss 显式 force 才可强制丢弃含未提交改动的 worktree。
		const bossForced = runtime.discardWorktree("t-core-dirty", { force: true });
		assert(bossForced.ok && !existsSync(wtCoreDirty.path), `boss 显式 force drop 应成功：${bossForced.message}`);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：清理 checkout 时回收对应锁文件，prune 清扫历史陈旧 worktree 锁且保留在用锁与常驻锁", async () => {
	const { acquireProjectLock } = await load("project/lock.js");
	const dir = freshRepo("wt-lock-cleanup");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_core", codename: "周正", role: "manager", department: "core" },
		{ name: "w_core", codename: "阿岩", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		// 1) 构造常驻锁、会话锁、历史陈旧孤儿锁与持共享锁中的无目录锁。
		mkdirSync(paths.locks, { recursive: true });
		const stateLock = join(paths.locks, "state.sqlite");
		const historyLock = join(paths.locks, "task-history.sqlite");
		const sessionLock = join(paths.locks, "session-old-sess.sqlite");
		const orphanLock = join(paths.locks, "worktree-old-orphan.sqlite");
		const busyNoDirLock = wt.worktreeLockFile(dir, "t-busy-nodir");
		for (const p of [stateLock, historyLock, sessionLock, orphanLock, busyNoDirLock]) {
			writeFileSync(p, "");
		}
		const releaseBusy = acquireProjectLock(busyNoDirLock, "shared");

		try {
			// 2) 创建两个 worktree，并人为落地对应的 worktree 锁文件：drop 后立刻删除对应锁。
			const wtDrop = wt.createWorktree({ root: dir, taskId: "t-drop-lock", owner: "w_core", department: "core" });
			const dropLock = wt.worktreeLockFile(dir, "t-drop-lock");
			writeFileSync(dropLock, "");

			const wtDirty = wt.createWorktree({ root: dir, taskId: "t-keep-dirty", owner: "w_core", department: "core" });
			writeFileSync(join(wtDirty.path, "README.md"), "keep me\n");
			const dirtyLock = wt.worktreeLockFile(dir, "t-keep-dirty");
			writeFileSync(dirtyLock, "");

			const dropped = rt.discardWorktree("t-drop-lock");
			assert(dropped.ok && !existsSync(wtDrop.path), `discardWorktree 应成功清理目录：${dropped.message}`);
			assert(!existsSync(dropLock), `discardWorktree 完成后应回收锁文件：${dropLock}`);

			// 3) 带 filter 的局部 prune（模拟部长只清本部门）不得越权清扫其他历史陈旧锁。
			const wtDeptEmpty = wt.createWorktree({ root: dir, taskId: "t-dept-empty", owner: "w_core", department: "core" });
			const deptLock = wt.worktreeLockFile(dir, "t-dept-empty");
			writeFileSync(deptLock, "");
			const scopedPrune = rt.pruneWorktrees({ filter: (r) => r.department === "core" });
			assert(scopedPrune.ok && scopedPrune.prunedLocks.includes("worktree-t-dept-empty.sqlite"), `局部 prune 应报告已回收锁：${JSON.stringify(scopedPrune)}`);
			assert(!existsSync(wtDeptEmpty.path) && !existsSync(deptLock), "局部 prune 应顺便回收本部门已删 worktree 的锁");
			assert(existsSync(orphanLock), "局部 prune 不得清扫其他全局陈旧 worktree 锁");

			// 4) 全局 prune 清扫孤儿陈旧锁，但必须保留在用/持锁/常驻锁/会话锁。
			const pruned = rt.pruneWorktrees({ pruneOrphanBranches: true });
			assert(pruned.ok && pruned.prunedLocks.includes("worktree-old-orphan.sqlite"), `全局 prune 应回收历史陈旧锁：${JSON.stringify(pruned)}`);
			assert(!existsSync(orphanLock), "历史陈旧 worktree 锁应被删除");
			assert(existsSync(dirtyLock), "仍有有效 worktree 的锁文件必须保留");
			assert(existsSync(busyNoDirLock), "另一进程仍持共享锁的 worktree 锁必须保留");
			assert(existsSync(stateLock) && existsSync(historyLock) && existsSync(sessionLock), "state/task-history/session 锁绝不能被删除");
		} finally {
			releaseBusy();
		}
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：隔离目录内硬拦 git stash（含链式/选项/子 shell 变形），不误拦普通命令与主仓库", async () => {
	const {
		WORKTREE_STASH_BLOCK_REASON,
		checkWorktreeToolCall,
		containsGitStashCommand,
		isIsolatedWorktreeDir,
	} = await load("rack/worktree-guard.js");

	// 1) 所有应被拦截的 git stash 形态
	const blocked = [
		"git stash",
		"git stash push -m 'wip'",
		"git stash save",
		"git stash pop",
		"git stash apply stash@{0}",
		"git stash drop",
		"git stash clear",
		"git stash list",
		"git -C /tmp/wt --no-pager stash pop",
		"/usr/bin/git -c user.name=a --git-dir=/tmp/repo/.git stash",
		"FOO=1 env git stash",
		"timeout 10 git stash pop",
		"pnpm unit && git stash",
		"echo hi; git stash pop",
		"git diff || git stash",
		"echo ok\ngit stash push -u\npnpm unit",
		"echo $(git stash list)",
		"echo `git stash`",
		'bash -c "git stash pop"',
		"sh -lc 'git -C . stash'",
		'(git stash)',
	];
	for (const cmd of blocked) {
		assert(containsGitStashCommand(cmd) === true, `必须拦截 git stash 命令：${cmd}`);
	}

	// 2) 安全命令与仅在注释/字符串中出现 stash 的命令绝不误拦
	const allowed = [
		"git status",
		"git diff",
		"git archive HEAD | tar -x -C /tmp/baseline",
		"git diff > /tmp/my.patch && git apply /tmp/my.patch",
		'git log --grep="stash"',
		"git diff src/stash.ts",
		"git checkout -- src/stash.ts",
		'echo "do not use git stash in worktrees"',
		'rg "git stash" src/',
		"# git stash is forbidden\ngit status",
		"pnpm check",
	];
	for (const cmd of allowed) {
		assert(containsGitStashCommand(cmd) === false, `不应误拦安全命令：${cmd}`);
	}

	// 3) 真实仓库主目录 vs 真实 git worktree 隔离目录判定 + tool_call 守卫行为
	const dir = freshRepo("wt-stash-guard");
	try {
		assert(isIsolatedWorktreeDir(dir) === false, "主仓库 .git 是目录，不应判为隔离 worktree");
		assert(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "git stash" } }, dir) === undefined,
			"主仓库内运行 git stash 不应被 worktree 守卫拦截",
		);

		const created = wt.createWorktree({ root: dir, taskId: "t-stash-check", owner: "w1", department: "core" });
		try {
			assert(isIsolatedWorktreeDir(created.path) === true, "真实 git worktree 必须被识别为隔离目录");
			const blockedBash = checkWorktreeToolCall({ toolName: "bash", input: { command: "git stash pop" } }, created.path);
			assert(
				blockedBash?.block === true &&
					blockedBash.reason === WORKTREE_STASH_BLOCK_REASON &&
					blockedBash.reason.includes("git archive HEAD") &&
					blockedBash.reason.includes("mktemp -d") &&
					!blockedBash.reason.includes("/tmp/baseline") &&
					!blockedBash.reason.includes("/tmp/my.patch"),
				`隔离 worktree 内 bash 运行 git stash 必须被硬拦并给出不撞名的安全替代方案：${JSON.stringify(blockedBash)}`,
			);
			const blockedPs = checkWorktreeToolCall({ toolName: "powershell", args: { command: "git.exe stash" } }, created.path);
			assert(blockedPs?.block === true, "隔离 worktree 内 powershell 运行 git.exe stash 也应被拦截");
			assert(
				checkWorktreeToolCall({ toolName: "bash", input: { command: "git archive HEAD | tar -x -C /tmp/base" } }, created.path) === undefined,
				"隔离 worktree 内使用安全替代 git archive HEAD 必须放行",
			);
			assert(
				checkWorktreeToolCall({ toolName: "read", input: { path: "src/stash.ts" } }, created.path) === undefined,
				"非 shell 工具不应被拦截",
			);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


await check("worktree：prune 只回收它判过的那份占位，判完被换手的活占位一条都不许删（R-30）", async () => {
	// 用 FIFO 当占位：prune 的判读会卡在 open/read 上，正好把「判完到动手」的窗口钉死，不靠 sleep 猜时序。
	// 流程：子进程 open/read(FIFO) 堵住 → 父进程把占位路径换成一份活占位 → 再喂陈旧内容让判读返回。
	const hasFifo = (() => {
		try {
			execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	})();
	if (!hasFifo) skip("没有 mkfifo，无法构造可暂停的占位");
	const dir = freshRepo("wt-prune-seize");
	const claim = `${wt.worktreePath(dir, "t-prune-seize")}.claim`;
	const outFile = join(dir, "pruned.json");
	mkdirSync(dirname(claim), { recursive: true });
	execFileSync("mkfifo", [claim]);
	const script = `import { writeFileSync } from "node:fs"; import { pathToFileURL } from "node:url"; const wt = await import(pathToFileURL(${JSON.stringify(join(buildDir, "workflow/worktree.js"))}).href); const [dir, out] = process.argv.slice(1); let payload; try { payload = { ok: true, pruned: wt.pruneStaleWorktreeArtifacts(dir) }; } catch (error) { payload = { ok: false, message: error.message }; } writeFileSync(out, JSON.stringify(payload));`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, outFile], { stdio: ["ignore", "pipe", "pipe"] });
	const closed = new Promise((resolve) => child.on("close", resolve));
	let writer;
	try {
		// 给子进程时间卡进 read；此时占位还是一条没人写过的 FIFO。
		await new Promise((resolve) => setTimeout(resolve, 600));
		writer = openSync(claim, "w");
		// 判读还堵着：此刻把路径原子换成本进程的活占位（内容带活 pid），FIFO inode 仍被子进程握着。
		rmSync(claim, { force: true });
		writeFileSync(claim, String(process.pid));
		// 再喂陈旧内容：判读结果仍是「陈旧」，但路径上已经是别人的活占位了。
		writeSync(writer, "999999" + String.fromCharCode(10));
		closeSync(writer);
		writer = undefined;
		await closed;
		const payload = JSON.parse(readFileSync(outFile, "utf8"));
		assert(payload.ok, `prune 不该抛错：${JSON.stringify(payload)}`);
		assert(existsSync(claim), "判完到动手之间换上的活占位不得被 prune 删掉（R-30）");
		assert(lstatSync(claim).isFile() && readFileSync(claim, "utf8").trim() === String(process.pid), "活占位必须原样留在原地");
	} finally {
		if (writer !== undefined) closeSync(writer);
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：prune 夺权后确认搬走的不是判过的那份，必须原样还回并跳过（R-30）", async () => {
	const dir = freshRepo("wt-prune-restore");
	const claim = `${wt.worktreePath(dir, "t-prune-restore")}.claim`;
	const outFile = join(dir, "pruned.json");
	try {
		mkdirSync(dirname(claim), { recursive: true });
		const dying = spawn(process.execPath, ["-e", ""]);
		const deadPid = dying.pid;
		await new Promise((resolve) => dying.on("close", resolve));
		writeFileSync(claim, String(deadPid));
		const script = `import { writeFileSync } from "node:fs"; import { pathToFileURL } from "node:url"; const wt = await import(pathToFileURL(${JSON.stringify(join(buildDir, "workflow/worktree.js"))}).href); const [dir, out] = process.argv.slice(1); let payload; try { payload = { ok: true, pruned: wt.pruneStaleWorktreeArtifacts(dir) }; } catch (error) { payload = { ok: false, message: error.message }; } writeFileSync(out, JSON.stringify(payload));`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, outFile], {
			stdio: ["ignore", "pipe", "pipe"],
			// 把「判完」到「rename 夺权」的窗口撑开，好让下面这次换手稳稳落在窗口里。
			env: { ...process.env, PI_STEWARD_TEST_PRUNE_DELAY_MS: "1200" },
		});
		const closed = new Promise((resolve) => child.on("close", resolve));
		await new Promise((resolve) => setTimeout(resolve, 500));
		writeFileSync(claim, String(process.pid));
		await closed;
		const payload = JSON.parse(readFileSync(outFile, "utf8"));
		assert(payload.ok, `prune 不该抛错：${JSON.stringify(payload)}`);
		assert(existsSync(claim) && readFileSync(claim, "utf8").trim() === String(process.pid), "夺到的不是判过的那份，必须硬链接还回并认输");
		const leftovers = readdirSync(dirname(claim)).filter((entry) => entry.includes(".pruned."));
		assert(leftovers.length === 0, `还回后不该留下夺权残骸：${leftovers.join(",")}`);
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：创建时自动投影安全只读 node_modules（真实目录 + 逐包/.bin 软链，跳过 .pnpm 元数据，不污染 git 状态，删除不伤主仓）", () => {
	// 1) 已在 .gitignore 忽略 node_modules/ 的仓库：自动投影并保护主仓
	const dir = freshRepo("wt-nm-project");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n.pi/\n");
		execFileSync("git", ["add", ".gitignore"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "ignore node_modules"], { cwd: dir, stdio: "ignore" });

		// 构造仿真 pnpm 布局：.pnpm 真实包 + 顶层相对软链 + @scope 相对软链 + .bin 可执行入口 + 元数据文件 + 悬空断链
		const mainNm = join(dir, "node_modules");
		const tsStore = join(mainNm, ".pnpm/typescript@5.9.3/node_modules/typescript");
		const scopeStore = join(mainNm, ".pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg");
		mkdirSync(tsStore, { recursive: true });
		mkdirSync(scopeStore, { recursive: true });
		mkdirSync(join(mainNm, "@scope"), { recursive: true });
		mkdirSync(join(mainNm, ".bin"), { recursive: true });
		writeFileSync(join(tsStore, "index.js"), "export const ts = '5.9.3';\n");
		writeFileSync(join(scopeStore, "index.js"), "export const pkg = '1.0.0';\n");
		writeFileSync(join(mainNm, ".bin/tsc"), "#!/bin/sh\necho tsc-ok\n");
		writeFileSync(join(mainNm, ".modules.yaml"), "layoutVersion: 5\n");
		writeFileSync(join(mainNm, ".pnpm-workspace-state-v1.json"), JSON.stringify({ projects: { [dir]: { name: "demo" } } }));
		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/typescript@5.9.3/node_modules/typescript", join(mainNm, "typescript"), linkType);
		symlinkSync("../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg", join(mainNm, "@scope/pkg"), linkType);
		symlinkSync(".pnpm/missing@0.0.0/node_modules/broken", join(mainNm, "broken-pkg"), linkType);

		const created = wt.createWorktree({ root: dir, taskId: "t-nm-proj", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			assert(!lstatSync(wtNm).isSymbolicLink() && lstatSync(wtNm).isDirectory(), "worktree/node_modules 必须是真实目录，绝不能整目录软链指向主仓");
			assert(!lstatSync(join(wtNm, ".bin")).isSymbolicLink() && lstatSync(join(wtNm, ".bin")).isDirectory(), "worktree/node_modules/.bin 必须是真实目录");
			assert(!lstatSync(join(wtNm, "@scope")).isSymbolicLink() && lstatSync(join(wtNm, "@scope")).isDirectory(), "worktree/node_modules/@scope 必须是真实目录");

			// 顶层包、@scope 包与 .bin 入口可读且解析到主仓真身
			assert(lstatSync(join(wtNm, "typescript")).isSymbolicLink(), "顶层包应按条目软链");
			assert(readFileSync(join(wtNm, "typescript/index.js"), "utf8").includes("5.9.3"), "顶层包软链应解析到主仓真实包");
			assert(lstatSync(join(wtNm, "@scope/pkg")).isSymbolicLink(), "@scope 包应按条目软链");
			assert(readFileSync(join(wtNm, "@scope/pkg/index.js"), "utf8").includes("1.0.0"), "@scope 包软链应解析到主仓真实包");
			assert(lstatSync(join(wtNm, ".bin/tsc")).isSymbolicLink(), ".bin 入口应按条目软链");
			assert(readFileSync(join(wtNm, ".bin/tsc"), "utf8").includes("tsc-ok"), ".bin 入口软链应可读");

			// .pnpm、.modules.yaml、.pnpm-workspace-state-v1.json 与悬空断链不得投影进 worktree
			assert(!existsSync(join(wtNm, ".pnpm")), "不得把 .pnpm 虚拟存储映射到 worktree");
			assert(!existsSync(join(wtNm, ".modules.yaml")), "不得把 .modules.yaml 映射到 worktree");
			assert(!existsSync(join(wtNm, ".pnpm-workspace-state-v1.json")), "不得把 .pnpm-workspace-state-v1.json 映射到 worktree");
			let brokenExists = true;
			try {
				lstatSync(join(wtNm, "broken-pkg"));
			} catch {
				brokenExists = false;
			}
			assert(!brokenExists, "主仓悬空断链不应被复制到 worktree");

			// 不污染 git status 也不阻塞合并清理
			assert(wt.hasChanges(created) === false, "投影后的 node_modules 不得造成 worktree 变脏");
			const ignored = wt.ignoredArtifacts(created.path);
			assert(ignored.ok && ignored.files.length === 0, `投影后的 node_modules 不得被当成未提交交付物：${JSON.stringify(ignored)}`);

			// 删改 worktree 里的包软链，主仓必须丝毫无损
			rmSync(join(wtNm, "typescript"), { force: true });
			rmSync(join(wtNm, "@scope/pkg"), { force: true });
			assert(
				readlinkSync(join(mainNm, "typescript")) === ".pnpm/typescript@5.9.3/node_modules/typescript",
				"删改 worktree 包软链绝不能影响主仓顶层软链",
			);
			assert(
				readlinkSync(join(mainNm, "@scope/pkg")) === "../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg",
				"删改 worktree @scope 软链绝不能影响主仓 @scope 软链",
			);

			// 已有 node_modules 时再次调用投影必须原样跳过，删掉后可重新投影（兼容既有 worktree 复用）
			assert(wt.projectWorktreeNodeModules(dir, created.path) === false, "目标 node_modules 已存在时不得覆写");
			rmSync(wtNm, { recursive: true, force: true });
			assert(wt.projectWorktreeNodeModules(dir, created.path) === true, "缺失 node_modules 的既有 worktree 复用时应可自动补投");
			assert(readFileSync(join(wtNm, "typescript/index.js"), "utf8").includes("5.9.3"), "补投后应立即可读");
		} finally {
			const removed = wt.removeWorktree(created, { force: true });
			assert(removed.ok, `删除带投影 node_modules 的 worktree 应成功：${removed.reason}`);
		}

		// worktree 删除后主仓 node_modules 与真身文件全部完好
		assert(readFileSync(join(mainNm, "typescript/index.js"), "utf8").includes("5.9.3"), "删 worktree 后主仓 typescript 必须完好");
		assert(readFileSync(join(mainNm, "@scope/pkg/index.js"), "utf8").includes("1.0.0"), "删 worktree 后主仓 @scope/pkg 必须完好");
		assert(readFileSync(join(mainNm, ".bin/tsc"), "utf8").includes("tsc-ok"), "删 worktree 后主仓 .bin/tsc 必须完好");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 2) 未在 .gitignore 忽略 node_modules/ 的仓库：不得投影，防止出现未跟踪文件
	const plain = freshRepo("wt-nm-no-ignore");
	try {
		mkdirSync(join(plain, "node_modules/foo"), { recursive: true });
		writeFileSync(join(plain, "node_modules/foo/index.js"), "export const foo = 1;\n");
		const created = wt.createWorktree({ root: plain, taskId: "t-nm-no-ign", allowDirty: true, owner: "w1", department: "core" });
		try {
			assert(!existsSync(join(created.path, "node_modules")), "未忽略 node_modules 的仓库不得自动投影");
			assert(wt.hasChanges(created) === false, "未投影时 worktree 应保持干净");
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
});

await check("worktree：隔离目录内硬拦包管理器写依赖与整目录 node_modules 软链，同时注入 pnpm_config_verify_deps_before_run=false", async () => {
	const {
		WORKTREE_DEP_INSTALL_BLOCK_REASON,
		WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
		checkWorktreeToolCall,
		containsWorktreeDepInstallCommand,
		containsWorktreeNodeModulesSymlinkCommand,
		rewriteWorktreeBashEnv,
	} = await load("rack/worktree-guard.js");

	// 1) 包管理器安装/改写依赖命令应被硬拦
	const blockedInstalls = [
		"pnpm install",
		"pnpm install --frozen-lockfile",
		"pnpm i",
		"pnpm --offline i",
		"pnpm -C . add lodash",
		"pnpm --dir /tmp/wt install",
		"pnpm add -D foo",
		"pnpm remove foo",
		"pnpm rm foo",
		"pnpm up",
		"pnpm link",
		"pnpm prune",
		"pnpm rebuild",
		"pnpm dedupe",
		"pnpm approve-builds",
		"pn i",
		"/usr/local/bin/pnpm install",
		"npm install",
		"npm i",
		"npm ci",
		"npm uninstall foo",
		"yarn",
		"yarn --frozen-lockfile",
		"yarn install",
		"yarn add foo",
		"yarn remove foo",
		"bun install",
		"bun add foo",
		"echo ok && pnpm install",
		'bash -c "pnpm i --offline"',
		"echo $(pnpm install)",
		"FOO=1 timeout 30 pnpm add x",
		"pnpm.exe install",
	];
	for (const cmd of blockedInstalls) {
		assert(containsWorktreeDepInstallCommand(cmd) === true, `必须拦截依赖安装/改写命令：${cmd}`);
	}

	// 2) 安全脚本与只读命令绝不误拦
	const allowedPkgCmds = [
		"pnpm check",
		"pnpm check:verbose",
		"pnpm unit",
		"pnpm unit worktree",
		"pnpm typecheck",
		"pnpm lint",
		"pnpm check:docs",
		"pnpm run check",
		"pnpm exec tsc --noEmit",
		"pnpm --config.verifyDepsBeforeRun=false typecheck",
		"pnpm ls",
		"pnpm why typescript",
		"pnpm --version",
		"npm test",
		"npm run lint",
		"npm --version",
		"yarn test",
		"yarn run check",
		"yarn --version",
		"yarn -h",
		"bun test",
		"bun run check",
		'echo "pnpm install"',
		'rg "pnpm install" src/',
		"# pnpm install\npnpm unit",
	];
	for (const cmd of allowedPkgCmds) {
		assert(containsWorktreeDepInstallCommand(cmd) === false, `不应误拦合法包管理器命令：${cmd}`);
	}

	// 3) 把 node_modules 或 .pnpm 整目录软链进当前工作树或 /tmp 校验目录都必须被硬拦，按单包逐项软链照常放行
	const blockedSymlinks = [
		"ln -s /repo/node_modules node_modules",
		"ln -sfn /repo/node_modules ./node_modules",
		"ln -sf ../../node_modules node_modules/",
		"ln --symbolic /repo/node_modules node_modules",
		"ln -s /repo/node_modules .",
		"ln -s /repo/node_modules",
		"ln -s -t . /repo/node_modules",
		"ln -s --target-directory=. /repo/node_modules",
		"ln -s /repo/node_modules /tmp/../repo/node_modules",
		'ln -sfn "$PWD/node_modules" /tmp/build/node_modules',
		"ln -s /repo/node_modules /tmp/r21/node_modules",
		"ln -s -t /tmp/build /repo/node_modules",
		'ln -s /repo/node_modules "$TMPDIR/build/node_modules"',
		"ln -s /repo/node_modules/.pnpm /tmp/build/node_modules/.pnpm",
		"rm -f node_modules && ln -sfn /repo/node_modules node_modules",
		'bash -c "ln -s /repo/node_modules node_modules"',
	];
	for (const cmd of blockedSymlinks) {
		assert(containsWorktreeNodeModulesSymlinkCommand(cmd) === true, `必须拦截整目录 node_modules/.pnpm 软链：${cmd}`);
	}
	const allowedSymlinks = [
		"ln -s /repo/node_modules/typescript /tmp/build/node_modules/typescript",
		"ln -s /repo/node_modules/.bin/tsc /tmp/build/node_modules/.bin/tsc",
		"ln -s src/a.ts src/b.ts",
		"ln /tmp/a /tmp/b",
		'echo "ln -s /repo/node_modules node_modules"',
		"# ln -s /repo/node_modules node_modules\npnpm check",
	];
	for (const cmd of allowedSymlinks) {
		assert(containsWorktreeNodeModulesSymlinkCommand(cmd) === false, `不应误拦合法软链命令：${cmd}`);
	}

	// 4) 真实主仓 vs 隔离 worktree 的 tool_call 守卫与环境变量注入
	const dir = freshRepo("wt-dep-guard");
	try {
		assert(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install" } }, dir) === undefined,
			"主仓库内运行 pnpm install 不应被 worktree 守卫拦截",
		);
		const mainCheckRecord = { toolName: "bash", input: { command: "pnpm check" } };
		assert(rewriteWorktreeBashEnv(mainCheckRecord, dir) === false, "主仓库普通命令不应被改写环境变量");
		assert(mainCheckRecord.input.command === "pnpm check", "主仓库普通命令内容应保持不变");

		const created = wt.createWorktree({ root: dir, taskId: "t-dep-guard", owner: "w1", department: "core" });
		try {
			const blockedInstall = checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install --frozen-lockfile" } }, created.path);
			assert(
				blockedInstall?.block === true && blockedInstall.reason === WORKTREE_DEP_INSTALL_BLOCK_REASON,
				`隔离 worktree 内 pnpm install 必须被拦截：${JSON.stringify(blockedInstall)}`,
			);
			const blockedLink = checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -sfn ${dir}/node_modules node_modules` } },
				created.path,
			);
			assert(
				blockedLink?.block === true && blockedLink.reason === WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
				`隔离 worktree 内整目录 ln -s node_modules 必须被拦截：${JSON.stringify(blockedLink)}`,
			);

			// 隔离目录内的 pnpm check 放行，并自动注入 pnpm_config_verify_deps_before_run=false（幂等）
			const wtBash = { toolName: "bash", input: { command: "pnpm check" } };
			assert(checkWorktreeToolCall(wtBash, created.path) === undefined, "隔离 worktree 内 pnpm check 应放行");
			assert(rewriteWorktreeBashEnv(wtBash, created.path) === true, "隔离 worktree 内 bash 应注入 pnpm 环境变量");
			assert(
				wtBash.input.command === "export pnpm_config_verify_deps_before_run=false\npnpm check",
				`bash 注入结果不符：${wtBash.input.command}`,
			);
			assert(rewriteWorktreeBashEnv(wtBash, created.path) === false, "重复注入必须幂等跳过");

			const wtPwsh = { toolName: "powershell", args: { command: "pnpm unit" } };
			assert(rewriteWorktreeBashEnv(wtPwsh, created.path) === true, "隔离 worktree 内 powershell 也应注入环境变量");
			assert(
				wtPwsh.args.command === "$env:pnpm_config_verify_deps_before_run = 'false'\npnpm unit",
				`powershell 注入结果不符：${wtPwsh.args.command}`,
			);

			// 从主仓显式 cd 进入 steward worktree 时，同样阻断写依赖/软链并为 pnpm check 注入关闭自动重装变量
			const crossInstall = checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `cd ${created.path} && pnpm install` } },
				dir,
			);
			assert(crossInstall?.block === true, "从主仓 cd 进入 worktree 执行 pnpm install 也应拦截");
			const crossCheck = { toolName: "bash", input: { command: `cd ${created.path} && pnpm check` } };
			assert(checkWorktreeToolCall(crossCheck, dir) === undefined, "从主仓 cd 进入 worktree 跑 pnpm check 应放行");
			assert(rewriteWorktreeBashEnv(crossCheck, dir) === true, "从主仓 cd 进入 worktree 跑 pnpm check 应注入关闭自动重装变量");
			assert(
				crossCheck.input.command.startsWith("export pnpm_config_verify_deps_before_run=false\n"),
				"跨目录进入 worktree 的命令应带上 pnpm 环境变量前缀",
			);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：命名团队分支归属识别（清理删分支、兜底扫盘不记空串）", async () => {
	const { createTeamDir } = await load("project/paths.js");
	const dir = freshRepo("wt-named-team");
	createTeamDir(dir, "alpha");
	const state = join(dir, ".pi/steward/teams/alpha");
	try {
		// 1) 正常清理：命名团队的临时分支必须一并删除，否则同一 taskId 重建会撞 `branch already exists`。
		const first = wt.createWorktree({ root: dir, taskId: "t-named", teamName: "alpha" });
		assert(first.branch === "steward-team/alpha/t-named", `命名团队分支名不符：${first.branch}`);
		const cleaned = wt.removeWorktree(first, { force: true, teamName: "alpha" });
		assert(cleaned.ok, `命名团队 worktree 应能清理：${cleaned.reason}`);
		assert(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${first.branch}`]).ok,
			"清理后命名团队临时分支必须删除（残留会让同 taskId 重撞 branch already exists）");
		const rebuilt = wt.createWorktree({ root: dir, taskId: "t-named", teamName: "alpha" });
		assert(rebuilt.branch === first.branch && existsSync(rebuilt.path), `同 taskId 应能重建：${rebuilt.branch}`);
		wt.removeWorktree(rebuilt, { force: true, teamName: "alpha" });

		// 2) 兜底扫盘：索引丢失且目录脱离 git 登记（被改名）后，仍应识别命名团队分支而不是空串。
		const scanned = wt.createWorktree({ root: dir, taskId: "t-named-scan", teamName: "alpha" });
		const expectedBranch = scanned.branch;
		rmSync(join(state, "worktree-index", "t-named-scan.json"), { force: true });
		const movedPath = join(state, "worktrees", "t-named-orphan");
		renameSync(scanned.path, movedPath);
		const listed = wt.loadWorktrees(dir, "alpha");
		const orphan = listed.find((record) => record.taskId === "t-named-orphan");
		assert(orphan, `兜底扫盘应收录改名后的目录：${JSON.stringify(listed)}`);
		assert(orphan.branch === expectedBranch,
			`兜底扫盘应识别命名团队分支（旧实现只认 steward/ 会记成空串）：${JSON.stringify(orphan)}`);
		// 收尾：改名不动的旧登记已成陈旧条目，prune 掉再删分支（真实 drop 路径已在上一步验证）。
		wt.git(dir, ["worktree", "prune"]);
		rmSync(movedPath, { recursive: true, force: true });
		wt.git(dir, ["branch", "-D", expectedBranch], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：分支归属缺省按默认团队，清理绝不波及其他团队", async () => {
	const { createTeamDir } = await load("project/paths.js");
	const { isWorktreeBranch } = wt;
	// 1) 缺省语义：不传 teamName 只认默认团队前缀，绝不把命名团队的分支都当成自己的临时分支。
	assert(isWorktreeBranch("steward/t-x"), "缺省应识别默认团队临时分支");
	assert(!isWorktreeBranch("steward-team/alpha/t-x"), "缺省（无团队上下文）不得把命名团队分支当成自己的临时分支");
	assert(isWorktreeBranch("steward-team/alpha/t-x", "alpha"), "显式 alpha 应识别 alpha 分支");
	assert(!isWorktreeBranch("steward-team/beta/t-x", "alpha"), "显式 alpha 不得跨团队识别");
	assert(!isWorktreeBranch("steward/t-x", "alpha"), "显式 alpha 不得识别默认团队分支");
	assert(!isWorktreeBranch("user-feature"), "普通用户分支永远不算临时分支");

	const dir = freshRepo("wt-cross-team");
	createTeamDir(dir, "alpha");
	createTeamDir(dir, "beta");
	try {
		const alpha = wt.createWorktree({ root: dir, taskId: "t-shared", teamName: "alpha" });
		const beta = wt.createWorktree({ root: dir, taskId: "t-shared", teamName: "beta" });
		const hasBranch = (branch) => wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;

		// 2) 显式 teamName 的清理只删本团队分支，同名的另一团队 checkout/分支原样保留。
		const cleanedAlpha = wt.removeWorktree(alpha, { force: true, teamName: "alpha" });
		assert(cleanedAlpha.ok, `显式 alpha 清理应成功：${cleanedAlpha.reason}`);
		assert(!hasBranch(alpha.branch), "显式 alpha 清理应删除 alpha 分支");
		assert(existsSync(beta.path) && hasBranch(beta.branch), "显式 alpha 清理绝不能动 beta 的目录与分支");

		// 3) 无 teamName 的清理：目录照删，但缺省团队语义下不得删命名团队分支。
		const cleanedBeta = wt.removeWorktree(beta, { force: true });
		assert(cleanedBeta.ok, `无 teamName 清理应成功：${cleanedBeta.reason}`);
		assert(!existsSync(beta.path), "无 teamName 清理仍应移除 checkout 目录");
		assert(hasBranch(beta.branch),
			"无 teamName（缺省默认团队语义）绝不能删命名团队分支，缺少归属就不猜");
		wt.git(dir, ["branch", "-D", beta.branch], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree 守卫：write/edit 禁写 node_modules，日常合法命令不误杀", async () => {
	const { checkWorktreeToolCall } = await load("rack/worktree-guard.js");
	const wtCwd = "/repo/.pi/steward/worktrees/t-guard-1";
	for (const toolName of ["write", "edit"]) {
		assert(
			checkWorktreeToolCall({ toolName, input: { path: "node_modules/pkg/index.js" } }, wtCwd, { isolated: true })?.block === true,
			`${toolName} 相对路径写 node_modules 应拦截`,
		);
		assert(
			checkWorktreeToolCall({ toolName, input: { path: `${wtCwd}/node_modules/@scope/a/index.js` } }, wtCwd, { isolated: true })?.block === true,
			`${toolName} 绝对路径写 worktree node_modules 应拦截`,
		);
		assert(
			checkWorktreeToolCall({ toolName, input: { path: `${wtCwd}/node_modules/pkg/a.js` } }, "/repo", { isolated: false })?.block === true,
			`从主仓 ${toolName} 跨目录写 worktree node_modules 也应拦截`,
		);
		assert(
			checkWorktreeToolCall({ toolName, input: { path: "/tmp/scratch/node_modules/a.js" } }, wtCwd, { isolated: true }) === undefined,
			`${toolName} 写 /tmp 下的临时 node_modules 应放行`,
		);
		assert(
			checkWorktreeToolCall({ toolName, input: { path: "src/index.ts" } }, wtCwd, { isolated: true }) === undefined,
			`${toolName} 正常业务文件应放行`,
		);
	}
	// 日常合法命令（排除 node_modules 的 find、sed 替换字面量、rg 搜源码、node -e 写 /tmp）不得误杀。
	for (const cmd of [
		'find . -name node_modules -prune -o -name "*.ts" -exec wc -l {} +',
		'sed -i "s/node_modules/vendor/g" src/config.ts',
		'git clean -fd -e node_modules',
		'rg ">>node_modules" src/rack/worktree-guard.ts',
		'node -e "const fs = require(\'fs\'); fs.writeFileSync(\'/tmp/list.txt\', \'node_modules\')"',
	]) {
		assert(
			checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, wtCwd, { isolated: true }) === undefined,
			`合法命令不得误杀：${cmd}`,
		);
	}
});

await check("worktree 守卫：隔离会话硬拦 write/edit 越界写主仓或其他 worktree，放行本目录、/tmp 与共享 patches", async () => {
	const {
		checkWorktreeToolCall,
		WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	} = await load("rack/worktree-guard.js");
	const wtCwd = "/repo/.pi/steward/teams/1205/worktrees/t-guard-self";
	for (const toolName of ["write", "edit"]) {
		// 越界写主仓源码/文档/相对回跳/状态账本/他人 worktree 均须硬拦。
		for (const badPath of [
			"/repo/README.md",
			"/repo/src/rack/host.ts",
			"../../../../../../README.md",
			"../../../../../../src/index.ts",
			"../../../../team.json",
			"/repo/.pi/steward/teams/1205/team.json",
			"/repo/.pi/steward/teams/1205/worktrees/t-other/src/a.ts",
		]) {
			const res = checkWorktreeToolCall({ toolName, input: { path: badPath } }, wtCwd, { isolated: true });
			assert(
				res?.block === true && res.reason === WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
				`${toolName} 越界写 ${badPath} 必须拦截：${JSON.stringify(res)}`,
			);
		}
		// 本 worktree 内文件、/tmp 临时文件、项目 .pi/steward/tmp 以及非 worktrees 的共享 patches 归档放行。
		for (const okPath of [
			"src/rack/host.ts",
			`${wtCwd}/README.md`,
			"/tmp/my-fix.patch",
			"/repo/.pi/steward/tmp/check.log",
			"/repo/.pi/steward/teams/1205/patches/t-guard-self/fix.diff",
		]) {
			const res = checkWorktreeToolCall({ toolName, input: { path: okPath } }, wtCwd, { isolated: true });
			assert(res === undefined, `${toolName} 合法路径 ${okPath} 不应被误拦：${JSON.stringify(res)}`);
		}
		// 非隔离主仓会话照常允许写主仓文件。
		assert(
			checkWorktreeToolCall({ toolName, input: { path: "/repo/README.md" } }, "/repo", { isolated: false }) === undefined,
			`非隔离主仓会话 ${toolName} 写主仓应放行`,
		);
	}
});

await check("依赖断链防护：非隔离会话也拦整目录 node_modules 软链到 /tmp、/tmp pnpm 自动注入防重装、断链自检秒报并拒投影", async () => {
	const {
		checkWorktreeToolCall,
		rewriteWorktreeBashEnv,
		WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	} = await load("rack/worktree-guard.js");
	const { assertHealthyNodeModules, findBrokenNodeModulesSymlinks: findBrokenInUnit } = await import("./lib/build-cache.mjs");

	// 1) 非隔离会话（如主仓审查员）试图把主仓 node_modules 整目录软链进 /tmp 也必须硬拦。
	const nonIsoLink = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "ln -s /repo/node_modules /tmp/steward-check-123/node_modules" } },
		"/repo",
	);
	assert(
		nonIsoLink?.block === true && nonIsoLink.reason === WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
		`非隔离会话整目录软链到 /tmp 也必须硬拦：${JSON.stringify(nonIsoLink)}`,
	);

	// 2) /tmp 校验脚本调用 pnpm 时，非隔离会话也自动注入 pnpm_config_verify_deps_before_run=false。
	const tmpPnpm = { toolName: "bash", input: { command: "cd /tmp/steward-check-123 && pnpm typecheck" } };
	assert(rewriteWorktreeBashEnv(tmpPnpm, "/repo") === true, "/tmp 下调用 pnpm 必须自动注入防隐式重装环境变量");
	assert(
		tmpPnpm.input.command.startsWith("export pnpm_config_verify_deps_before_run=false\n"),
		`注入前缀应正确：${tmpPnpm.input.command}`,
	);

	// 3) 模拟 .pnpm/node_modules/@types/node 指向已删除的 /tmp 目录：断链自检与投影守卫必须立即识别。
	const dir = freshRepo("wt-broken-pnpm");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore node_modules"], false);
		const mainNm = join(dir, "node_modules");
		const hoistedTypes = join(mainNm, ".pnpm", "node_modules", "@types");
		mkdirSync(join(mainNm, "typescript"), { recursive: true });
		writeFileSync(join(mainNm, "typescript", "index.js"), "module.exports = 1;\n");
		mkdirSync(hoistedTypes, { recursive: true });
		symlinkSync("/tmp/steward-check-deleted/tree/node_modules/.pnpm/@types+node@26.6.6/node_modules/@types/node", join(hoistedTypes, "node"), "dir");

		const scanWt = wt.findBrokenNodeModulesSymlinks(mainNm, 5);
		const scanUnit = findBrokenInUnit(mainNm, 5);
		assert(scanWt.total === 1 && scanWt.samples[0]?.target.includes("/tmp/steward-check-deleted"), `worktree 扫描应检出 .pnpm 断链：${JSON.stringify(scanWt)}`);
		assert(scanUnit.total === 1 && scanUnit.samples[0]?.target.includes("/tmp/steward-check-deleted"), `unit 扫描应检出 .pnpm 断链：${JSON.stringify(scanUnit)}`);

		let healthError = "";
		try {
			assertHealthyNodeModules(mainNm);
		} catch (error) {
			healthError = error instanceof Error ? error.message : String(error);
		}
		assert(
			healthError.includes("悬空符号链接") && healthError.includes("pnpm install --frozen-lockfile"),
			`断链自检应给出清晰环境诊断与修复命令：${healthError}`,
		);

		const created = wt.createWorktree({ root: dir, taskId: "t-broken-pnpm" });
		try {
			assert(!existsSync(join(created.path, "node_modules")), "主仓 .pnpm/node_modules 断链时不得静默投影破损依赖树");
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：主目录有未提交项目改动时默认拒绝 mergeWorktree（含无关文件），且不污染 worktree 提交", () => {
	const dir = freshRepo("wt-dirty-main-merge");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-dirty-main" });
		writeFileSync(join(record.path, "feature.txt"), "隔离交付\n");
		// 主目录改的是无关文件（原生 git merge --no-ff 会静默成功并改写 HEAD）：必须先拦下。
		writeFileSync(join(dir, "unrelated.txt"), "主目录未提交改动\n");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
		assert(!merged.ok, `主目录脏态应默认拒绝合并：${JSON.stringify(merged)}`);
		assert(merged.reason.includes("未提交的改动") && merged.reason.includes("unrelated.txt"), `应点名主目录脏文件：${merged.reason}`);
		assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout === head, "拒绝后主目录 HEAD 不应移动");
		assert(wt.git(record.path, ["status", "--porcelain"]).stdout.includes("feature.txt"), "拒绝应在隔离目录自动提交之前发生");
		// 清理主目录后重试应顺利合并。
		rmSync(join(dir, "unrelated.txt"), { force: true });
		const retried = wt.mergeWorktree(record);
		assert(retried.ok, `清理主目录后应可正常合并：${JSON.stringify(retried)}`);
		wt.removeWorktree(record, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：活跃 mainWriter 写主目录期间禁止并发 mergeWorktree，且主目录脏态开隔离 worktree 发出告警", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-mainwriter-merge-guard");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }, { name: "w2", role: "worker" }]);
	saveTeam(paths, team);
	const warnings = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: (msg) => warnings.push(msg),
	});
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	try {
		runtime.pool.runTask = async (name) => {
			if (name === "w1") {
				entered.resolve();
				await release.promise;
				return { status: "done", text: "main done" };
			}
			const dirNow = runtime.pool.memberDir(name);
			if (dirNow) writeFileSync(join(dirNow, "iso.txt"), "isolated work\n");
			return { status: "done", text: "iso done" };
		};
		// 1) w1 单写占住主目录，并在主目录制造一个未提交改动。
		await runtime.talk("w1", "solo main work");
		await entered.promise;
		writeFileSync(join(dir, "wip-main.txt"), "uncommitted main edit\n");

		// 2) w2 走 isolate: true 建隔离 worktree：主目录脏态应触发显式告警，提醒未提交改动未带入。
		const iso = await runtime.createTask("w2", "isolated work", "boss", undefined, { isolate: true });
		await new Promise((resolve) => setTimeout(resolve, 150));
		const deadline = Date.now() + 3000;
		while (runtime.tracker.get("w2")?.state === "running" && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert(
			warnings.some((w) => w.includes("wip-main.txt") && w.includes("不包含这些未提交改动")),
			`主目录脏态切隔离 worktree 应发告警：${JSON.stringify(warnings)}`,
		);

		// 3) w1 仍在主目录写：此时合并 w2 的隔离 worktree 必须被活跃 mainWriter 守卫拦下。
		const blockedMerge = runtime.mergeWorktree(iso.taskId);
		assert(!blockedMerge.ok && blockedMerge.message.includes("w1") && blockedMerge.message.includes("主目录"), `活跃 mainWriter 应拦下合并：${blockedMerge.message}`);

		// 4) 放行 w1 并清理主目录未提交改动后，再合并应成功。
		release.resolve();
		await runtime.settlePending(3000);
		rmSync(join(dir, "wip-main.txt"), { force: true });
		const okMerge = runtime.mergeWorktree(iso.taskId);
		assert(okMerge.ok, `mainWriter 收工且主目录干净后应可合并：${okMerge.message}`);
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：主目录停在 MERGE_HEAD 冲突态时拒绝新单写任务落入主目录，isolate 任务仍可正常隔离执行", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-merge-head-single-writer");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const notices = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (msg) => notices.push(msg),
	});
	try {
		// 制造 MERGE_HEAD 冲突态。
		wt.git(dir, ["checkout", "-q", "-b", "conflict-side"], false);
		writeFileSync(join(dir, "README.md"), "side\n");
		wt.git(dir, ["add", "README.md"], false);
		wt.git(dir, ["commit", "-q", "-m", "side"], false);
		wt.git(dir, ["checkout", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main\n");
		wt.git(dir, ["add", "README.md"], false);
		wt.git(dir, ["commit", "-q", "-m", "main"], false);
		wt.git(dir, ["merge", "conflict-side"]);
		assert(wt.pendingGitState(dir)?.kind === "merge", "前置：主目录应处于 MERGE_HEAD 状态");

		let mainCalls = 0;
		let isoCalls = 0;
		runtime.pool.runTask = async (name) => {
			if (runtime.pool.memberDir(name)) isoCalls++;
			else mainCalls++;
			return { status: "done", text: "ok" };
		};

		// 单写落主目录：必须拒绝，不得执行 runTask。
		await runtime.talk("w1", "do single write");
		await runtime.settlePending(3000);
		assert(mainCalls === 0, "MERGE_HEAD 冲突态下不得放行单写任务落入主目录");
		assert(
			notices.some((n) => n.includes("禁止让单写任务落入主目录")),
			`应向 boss 报告单写被 MERGE_HEAD 拦下：${JSON.stringify(notices)}`,
		);

		// 显式 isolate: true 任务不受主目录冲突影响，仍可在隔离 worktree 中运行。
		const iso = await runtime.createTask("w1", "do isolated write", "boss", undefined, { isolate: true });
		await runtime.settlePending(3000);
		assert(isoCalls === 1, "isolate 任务应仍在独立 worktree 中执行");
		if (runtime.worktreeOf(iso.taskId)) runtime.discardWorktree(iso.taskId, { force: true });
	} finally {
		wt.git(dir, ["merge", "--abort"]);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree：node_modules 投影重定向 workspace 内部包、保留生成点目录、投影子包依赖且逐条跳过 .bin 断链", () => {
	const dir = freshRepo("wt-nm-monorepo");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		mkdirSync(join(dir, "packages/core"), { recursive: true });
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		writeFileSync(join(dir, "packages/core/package.json"), JSON.stringify({ name: "@mono/core", version: "1.0.0" }));
		writeFileSync(join(dir, "packages/core/index.js"), "export const ver = 'main-v1';\n");
		writeFileSync(join(dir, "packages/app/package.json"), JSON.stringify({ name: "@mono/app", version: "1.0.0" }));
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "monorepo layout"], false);

		const mainNm = join(dir, "node_modules");
		const extPkg = join(mainNm, ".pnpm/ext@1.0.0/node_modules/ext");
		mkdirSync(extPkg, { recursive: true });
		writeFileSync(join(extPkg, "index.js"), "export const ext = 1;\n");
		mkdirSync(join(mainNm, "@mono"), { recursive: true });
		mkdirSync(join(mainNm, ".bin"), { recursive: true });
		mkdirSync(join(mainNm, ".prisma/client"), { recursive: true });
		writeFileSync(join(mainNm, ".prisma/client/index.js"), "export const prisma = true;\n");
		writeFileSync(join(mainNm, ".package-lock.json"), "{}\n");
		writeFileSync(join(mainNm, ".bin/good-cli"), "#!/bin/sh\necho ok\n");

		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/ext@1.0.0/node_modules/ext", join(mainNm, "ext"), linkType);
		// workspace:* 内部包软链指向主仓 packages/core
		symlinkSync("../../packages/core", join(mainNm, "@mono/core"), linkType);
		// .bin 存在孤立断链：不能因此全盘放弃 node_modules 投影
		symlinkSync("../missing-cli/bin.js", join(mainNm, ".bin/dead-cli"));

		// 子包 packages/app 也有自己的 node_modules（含外部包与 workspace 内部包）
		const appNm = join(dir, "packages/app/node_modules");
		mkdirSync(join(appNm, "@mono"), { recursive: true });
		symlinkSync("../../../node_modules/.pnpm/ext@1.0.0/node_modules/ext", join(appNm, "ext"), linkType);
		symlinkSync("../../../../packages/core", join(appNm, "@mono/core"), linkType);
		assert(existsSync(join(appNm, "@mono/core/index.js")), "前置：子包 workspace 软链应指向有效源码");

		const created = wt.createWorktree({ root: dir, taskId: "t-mono-nm", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			// 1) .bin 孤立断链只跳过该条目，其余依赖与 .bin/good-cli 正常投影
			assert(existsSync(join(wtNm, "ext/index.js")), "外部依赖应正常投影");
			assert(existsSync(join(wtNm, ".bin/good-cli")), "有效 .bin 条目应正常投影");
			let deadBinExists = true;
			try {
				lstatSync(join(wtNm, ".bin/dead-cli"));
			} catch {
				deadBinExists = false;
			}
			assert(!deadBinExists, "断链 .bin 条目应单独跳过");

			// 2) 生成点目录 .prisma 保留，包管理器元数据 .package-lock.json 排除
			assert(readFileSync(join(wtNm, ".prisma/client/index.js"), "utf8").includes("prisma = true"), "生成点目录 .prisma 应被投影");
			assert(!existsSync(join(wtNm, ".package-lock.json")), "包管理器元数据 .package-lock.json 不应投影");

			// 3) workspace:* 内部包必须重定向到 worktree 自己的 packages/core，而不是主仓旧源码
			writeFileSync(join(created.path, "packages/core/index.js"), "export const ver = 'worktree-v2';\n");
			assert(
				readFileSync(join(wtNm, "@mono/core/index.js"), "utf8").includes("worktree-v2"),
				"根 node_modules/@mono/core 必须指向 worktree 内修改后的源码",
			);
			assert(
				readFileSync(join(created.path, "packages/app/node_modules/@mono/core/index.js"), "utf8").includes("worktree-v2"),
				"子包 packages/app/node_modules/@mono/core 也必须指向 worktree 内修改后的源码",
			);
			assert(
				readFileSync(join(dir, "packages/core/index.js"), "utf8").includes("main-v1"),
				"主仓 packages/core 必须毫发无损",
			);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：子目录启动的 worktree 优先按 .git 指针拦截越界写主仓/兄弟包，且软链根目录 create/load/merge 一致无重复", async () => {
	const { checkWorktreeToolCall, resolveWorktreeMainRoot } = await load("rack/worktree-guard.js");
	const dir = freshRepo("wt-subdir-symlink");
	const symHost = freshRepo("wt-sym-host", false);
	try {
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		mkdirSync(join(dir, "packages/sibling"), { recursive: true });
		writeFileSync(join(dir, "package.json"), '{"name":"mono"}\n');
		writeFileSync(join(dir, "packages/app/index.ts"), "export const app = 1;\n");
		writeFileSync(join(dir, "packages/sibling/index.ts"), "export const sib = 1;\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "mono"], false);

		// 1) 从子目录 packages/app 建 worktree：resolveWorktreeMainRoot 必须通过 .git 指针识别真实根 dir，而非 packages/app！
		const appDir = join(dir, "packages/app");
		const subRec = wt.createWorktree({ root: appDir, taskId: "t-subdir-guard" });
		try {
			const resolvedMain = resolveWorktreeMainRoot(subRec.path);
			assert(resolvedMain === subRec.root, `应通过 .git 指针反推真实仓库根 ${subRec.root}，实际 ${resolvedMain}`);
			assert(
				checkWorktreeToolCall({ toolName: "write", input: { path: join(dir, "package.json") } }, subRec.path)?.block === true,
				"隔离 worktree 必须拦截越界改写主仓根 package.json",
			);
			assert(
				checkWorktreeToolCall({ toolName: "edit", input: { path: join(dir, "packages/sibling/index.ts") } }, subRec.path)?.block === true,
				"隔离 worktree 必须拦截越界改写兄弟包文件",
			);
			assert(
				checkWorktreeToolCall({ toolName: "write", input: { path: join(subRec.path, "packages/app/index.ts") } }, subRec.path) === undefined,
				"隔离 worktree 内正常写入应放行",
			);
		} finally {
			wt.removeWorktree(subRec, { force: true });
		}

		// 2) 通过指向仓库的符号链接路径建 worktree：路径应经 realpathSync 规范化，loadWorktrees 无重复且 mergeWorktree 正常通过。
		const repoLink = join(symHost, "repo-link");
		symlinkSync(dir, repoLink);
		const symRec = wt.createWorktree({ root: repoLink, taskId: "t-sym-root" });
		try {
			const loaded = wt.loadWorktrees(repoLink);
			assert(loaded.length === 1 && loaded[0].taskId === "t-sym-root", `软链根目录 loadWorktrees 不得重复：${JSON.stringify(loaded)}`);
			writeFileSync(join(symRec.path, "README.md"), "from symlinked root\n");
			const merged = wt.mergeWorktree(symRec);
			assert(merged.ok, `软链根目录建出的 worktree 应可正常 merge：${JSON.stringify(merged)}`);
		} finally {
			wt.removeWorktree(symRec, { force: true });
		}
	} finally {
		rmSync(symHost, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：git rebase 冲突（detached HEAD）不得绕过 pendingGitState 守卫，必须拒绝单写落主目录", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-rebase-single-writer");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const notices = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (msg) => notices.push(msg) });
	try {
		wt.git(dir, ["checkout", "-q", "-b", "feat"], false);
		writeFileSync(join(dir, "README.md"), "feat edit\n");
		wt.git(dir, ["commit", "-qam", "feat"], false);
		wt.git(dir, ["checkout", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main edit\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["checkout", "-q", "feat"], false);
		wt.git(dir, ["rebase", "main"]);
		assert(wt.pendingGitState(dir)?.kind === "rebase", "前置：主目录应处于 detached HEAD 的 rebase 冲突态");
		assert(wt.needsIsolation({ root: dir, hasWriter: false }).branch === undefined, "前置：rebase 冲突态下 branch 应为 undefined");

		let mainCalls = 0;
		runtime.pool.runTask = async () => {
			mainCalls++;
			return { status: "done", text: "ok" };
		};
		await runtime.talk("w1", "edit during rebase");
		await runtime.settlePending(3000);
		assert(mainCalls === 0, "git rebase detached HEAD 冲突态下绝不能放行单写落主目录");
		assert(
			notices.some((n) => n.includes("rebase") && n.includes("禁止让单写任务落入主目录")),
			`应明确报告 rebase 现场拦截单写：${JSON.stringify(notices)}`,
		);
	} finally {
		wt.git(dir, ["rebase", "--abort"]);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：残留 REBASE_HEAD（无 rebase 目录、工作区干净）不得误判为 rebase 现场", () => {
	const dir = freshRepo("wt-stale-rebase-head");
	try {
		// 干净仓库里直接伪造残留标记，不依赖某个 Git 版本 `rebase --quit` 的清理细节。
		wt.git(dir, ["update-ref", "REBASE_HEAD", "HEAD"], false);
		assert(wt.git(dir, ["rev-parse", "--verify", "REBASE_HEAD"]).ok, "前置：应残留 REBASE_HEAD");
		assert(!existsSync(join(dir, ".git/rebase-merge")) && !existsSync(join(dir, ".git/rebase-apply")), "前置：不应有 rebase-merge/rebase-apply 目录");
		assert(wt.git(dir, ["status", "--porcelain"]).stdout.trim() === "", "前置：工作区应干净");
		assert(!wt.git(dir, ["rebase", "--abort"]).ok, "前置：Git 应明确报 no rebase in progress");

		assert(wt.pendingGitState(dir) === undefined, "残留 REBASE_HEAD 不应被判成 rebase 现场");
		assert(wt.needsIsolation({ root: dir, hasWriter: false }).branch === "main", "干净主目录应识别分支并允许单写落主目录");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：node_modules 投影隔离可写点缓存、重映射 Windows .pnpm shim、支持自依赖与 3 层嵌套子包及根 .pnpm 断链全停", () => {
	// 1) rewriteCopiedBinShim 正确改写 Windows .cmd/.ps1 与 POSIX sh 中的 .pnpm 相对路径，同时保留普通依赖/workspace 相对路径
	const cmdShim =
		'@SET "NODE_PATH=%dp0%\\..\\.pnpm\\node_modules"\r\n"%dp0%\\..\\.pnpm\\typescript@5.9.3\\node_modules\\typescript\\bin\\tsc" %*\r\n"%~dp0..\\.pnpm\\vitest\\bin.js"\r\n"%dp0%\\..\\@mono\\core\\cli.js"';
	const rewrittenCmd = wt.rewriteCopiedBinShim(cmdShim, "C:\\repo\\node_modules\\.bin");
	assert(
		rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\node_modules") &&
			rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\typescript@5.9.3\\node_modules\\typescript\\bin\\tsc") &&
			rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\vitest\\bin.js"),
		`Windows .cmd shim 的 .pnpm 路径应重映射到主仓：${rewrittenCmd}`,
	);
	assert(
		rewrittenCmd.includes("%dp0%\\..\\@mono\\core\\cli.js"),
		`指向普通包/workspace 包的相对路径应保持不变以指向 worktree：${rewrittenCmd}`,
	);

	const ps1Shim = '& node "$basedir/../../../../node_modules/.pnpm/tsc/bin.js" $args';
	const rewrittenPs1 = wt.rewriteCopiedBinShim(ps1Shim, "C:\\repo\\packages\\app\\node_modules\\.bin");
	assert(
		rewrittenPs1.includes("C:\\repo\\node_modules\\.pnpm/tsc/bin.js") ||
			rewrittenPs1.includes("C:\\repo\\node_modules\\.pnpm\\tsc/bin.js"),
		`子包 .ps1 shim 应解析回主仓根 .pnpm：${rewrittenPs1}`,
	);

	// 2) 可写点缓存（.vite/.cache/.turbo/.next/.nuxt）不得软链回主仓；3 层嵌套子包与根包自依赖（rel === ""）应正确重定向到 worktree
	const dir = freshRepo("wt-nm-iso-deep");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mono-root", version: "1.0.0" }));
		writeFileSync(join(dir, "index.js"), "export const rootVer = 'main-root';\n");
		mkdirSync(join(dir, "packages/scope/pkg"), { recursive: true });
		writeFileSync(join(dir, "packages/scope/pkg/package.json"), JSON.stringify({ name: "@scope/pkg", version: "1.0.0" }));
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "deep mono"], false);

		const mainNm = join(dir, "node_modules");
		const extPkg = join(mainNm, ".pnpm/ext@1.0.0/node_modules/ext");
		mkdirSync(extPkg, { recursive: true });
		writeFileSync(join(extPkg, "index.js"), "export const ext = 1;\n");
		mkdirSync(join(mainNm, ".prisma/client"), { recursive: true });
		writeFileSync(join(mainNm, ".prisma/client/index.js"), "export const p = 1;\n");
		for (const cacheDir of [".vite", ".cache", ".turbo", ".next", ".nuxt"]) {
			mkdirSync(join(mainNm, cacheDir), { recursive: true });
			writeFileSync(join(mainNm, cacheDir, "stamp.txt"), "main-cache\n");
		}
		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/ext@1.0.0/node_modules/ext", join(mainNm, "ext"), linkType);

		// 3 层嵌套子包 packages/scope/pkg：依赖外部包 ext + 自依赖根包 mono-root (rel === "")
		const deepNm = join(dir, "packages/scope/pkg/node_modules");
		mkdirSync(deepNm, { recursive: true });
		symlinkSync("../../../../node_modules/.pnpm/ext@1.0.0/node_modules/ext", join(deepNm, "ext"), linkType);
		symlinkSync("../../../..", join(deepNm, "mono-root"), linkType);
		assert(readFileSync(join(deepNm, "mono-root/index.js"), "utf8").includes("main-root"), "前置：子包自依赖指向主仓根");

		const created = wt.createWorktree({ root: dir, taskId: "t-deep-nm", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			assert(existsSync(join(wtNm, ".prisma/client/index.js")), ".prisma 生成目录应保留投影");
			for (const cacheDir of [".vite", ".cache", ".turbo", ".next", ".nuxt"]) {
				assert(!existsSync(join(wtNm, cacheDir)), `可写构建缓存 ${cacheDir} 绝不能软链回主仓`);
			}
			const wtDeepNm = join(created.path, "packages/scope/pkg/node_modules");
			assert(existsSync(join(wtDeepNm, "ext/index.js")), "3 层嵌套子包 packages/scope/pkg 应被发现并投影");
			writeFileSync(join(created.path, "index.js"), "export const rootVer = 'wt-root';\n");
			assert(
				readFileSync(join(wtDeepNm, "mono-root/index.js"), "utf8").includes("wt-root"),
				"根包自依赖（rel === ''）必须重定向到 worktree 根而非主仓",
			);
			assert(
				readFileSync(join(dir, "index.js"), "utf8").includes("main-root"),
				"主仓根 index.js 必须不受影响",
			);
		} finally {
			wt.removeWorktree(created, { force: true });
		}

		// 3) 根仓 .pnpm/node_modules 存在悬空软链时，连同子包一并拒绝投影
		mkdirSync(join(mainNm, ".pnpm/node_modules"), { recursive: true });
		symlinkSync("../missing-pkg", join(mainNm, ".pnpm/node_modules/broken-dep"), linkType);
		const createdBroken = wt.createWorktree({ root: dir, taskId: "t-broken-pnpm", owner: "w1", department: "core" });
		try {
			assert(!existsSync(join(createdBroken.path, "node_modules")), "根 .pnpm 断链时不得投影根 node_modules");
			assert(
				!existsSync(join(createdBroken.path, "packages/scope/pkg/node_modules")),
				"根 .pnpm 断链时必须连同子包一并中止投影",
			);
		} finally {
			wt.removeWorktree(createdBroken, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("nested-worktree：部门主分支懒建、嵌套子任务 merge 进部门主分支、syncWorktree 拉齐上级基线与冲突保留", async () => {
	const wt = await load("workflow/worktree.js");
	assert(wt.departmentWorktreeId("eng") === "dept-eng", "ASCII 短部门名应生成可读 dept-eng");
	assert(wt.departmentWorktreeId("研发部") !== wt.departmentWorktreeId("质量部"), "不同中文部门名不得发生 slug 碰撞");
	assert(/^dept-u-[a-f0-9]{12}$/.test(wt.departmentWorktreeId("研发部")), `中文部门名应生成纯 ASCII 哈希 ID：${wt.departmentWorktreeId("研发部")}`);

	const dir = freshRepo("wt-nested");
	try {
		// 1) 从根主分支切出部门主分支工作树
		const deptId = wt.departmentWorktreeId("研发部");
		const deptRec = wt.createWorktree({
			root: dir,
			taskId: deptId,
			kind: "department",
			department: "研发部",
			owner: "m1",
			assigner: "boss",
		});
		assert(wt.isDepartmentWorktree(deptRec) && !deptRec.parentPath, "一级部门主分支应记录 kind=department 且直属根仓");

		// 2) 从部门主分支切出下属 worker 任务工作树（记录 parentPath & parentTaskId）
		const childRec = wt.createWorktree({
			root: dir,
			baseDir: deptRec.path,
			parentTaskId: deptId,
			taskId: "t-worker-1",
			department: "研发部",
			owner: "w1",
			assigner: "m1",
		});
		assert(childRec.base === deptRec.branch && childRec.parentPath === deptRec.path && childRec.parentTaskId === deptId, `子任务工作树应以部门主分支为基线：${JSON.stringify(childRec)}`);

		// 落盘索引 reload 后仍保留 kind / parentPath / parentTaskId
		const reloaded = wt.loadWorktrees(dir);
		const loadedDept = reloaded.find((r) => r.taskId === deptId);
		const loadedChild = reloaded.find((r) => r.taskId === "t-worker-1");
		assert(loadedDept?.kind === "department" && loadedChild?.parentPath === deptRec.path && loadedChild?.parentTaskId === deptId, "loadWorktrees 应完整恢复嵌套字段");

		// 3) worker 改文件并由部长 merge 进部门主分支（根主分支此时完全不受影响！）
		writeFileSync(join(childRec.path, "dept-feature.txt"), "from worker\n", "utf8");
		const mergedChild = wt.mergeWorktree(childRec);
		assert(mergedChild.ok, `子任务应成功合并进部门主分支：${mergedChild.reason}`);
		assert(readFileSync(join(deptRec.path, "dept-feature.txt"), "utf8").trim() === "from worker", "改动应落在部门工作树");
		assert(!existsSync(join(dir, "dept-feature.txt")), "未合入根主分支前，主目录不得被改动");
		wt.removeWorktree(childRec);

		// 4) 根主分支同步前进（无冲突文件）→ syncWorktree 拉齐上级基线
		writeFileSync(join(dir, "root-update.txt"), "root v2\n", "utf8");
		execFileSync("git", ["add", "root-update.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "root update"], { cwd: dir });

		const synced = wt.syncWorktree(deptRec);
		assert(synced.ok && synced.alreadyUpToDate === false, `syncWorktree 应拉齐上级提交：${JSON.stringify(synced)}`);
		assert(readFileSync(join(deptRec.path, "root-update.txt"), "utf8").trim() === "root v2", "部门工作树应拿到上级最新提交");
		const syncedAgain = wt.syncWorktree(deptRec);
		assert(syncedAgain.ok && syncedAgain.alreadyUpToDate === true, "再次 sync 应直接报告 alreadyUpToDate");

		// 5) 上级与部门改同一行制造冲突 → syncWorktree 不 abort 且保留冲突现场在部门工作树内
		writeFileSync(join(deptRec.path, "shared.txt"), "dept line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: deptRec.path });
		execFileSync("git", ["commit", "-m", "dept shared"], { cwd: deptRec.path });

		writeFileSync(join(dir, "shared.txt"), "root line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "root shared"], { cwd: dir });

		const conflictSync = wt.syncWorktree(deptRec);
		assert(!conflictSync.ok && conflictSync.conflicting?.includes("shared.txt"), `冲突时应保留现场并列出冲突文件：${JSON.stringify(conflictSync)}`);
		assert(wt.pendingGitState(deptRec.path)?.kind === "merge", "部门工作树应保留 MERGE_HEAD 供部长自解");
		assert(!wt.pendingGitState(dir), "根主目录必须保持干净");

		// 部长在部门工作树内解冲突提交，随后 boss 将部门主分支合入根主分支并清理
		writeFileSync(join(deptRec.path, "shared.txt"), "resolved line\n", "utf8");
		execFileSync("git", ["add", "shared.txt"], { cwd: deptRec.path });
		execFileSync("git", ["commit", "--no-edit"], { cwd: deptRec.path });

		const mergedDept = wt.mergeWorktree(deptRec);
		assert(mergedDept.ok, `解冲突后部门主分支应顺利合入根主分支：${mergedDept.reason}`);
		assert(readFileSync(join(dir, "dept-feature.txt"), "utf8").trim() === "from worker", "部门产物应进入根主分支");
		assert(readFileSync(join(dir, "shared.txt"), "utf8").trim() === "resolved line", "部门解冲突结果应进入根主分支");
		wt.removeWorktree(deptRec);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("nested-worktree 协调与部长工具：init/懒建部门主分支、部长 merge 仅限本部门主分支、拒绝自合上级、sync 与 boss 终合", async () => {
	const { createMemberTools } = await load("tools/member/index.js");
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-coord-nested");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "w2", codename: "顾青", role: "worker", department: "前端组" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2", "w2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const replies = [];
		rt.delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor.name, text });
		};
		try {
			// 1) 部长通过成员工具发起 init 建立研发部主分支
			const emitted = [];
			const [m1WtTool] = createMemberTools(["worktree"], 1, "manager", "研发部", (ev) => {
				emitted.push(ev);
				return true;
			}, () => {});
			const initCall = await m1WtTool.execute("wt-init", { action: "init" });
			assert(!initCall.isError && emitted.length === 1 && emitted[0].action === "init", "init 应提交 worktree init 事件");
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, emitted[0]);
			const l1Wt = rt.departmentWorktreeOf("研发部");
			assert(l1Wt && existsSync(l1Wt.path), `init 后应建立研发部主分支工作树：${replies.at(-1)?.text}`);

			// 2) 二级子部门（前端组）init 会以父部门（研发部）主分支为基线
			await rt.delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-l2-init", generation: 1, action: "init" });
			const l2Wt = rt.departmentWorktreeOf("前端组");
			assert(l2Wt && l2Wt.base === l1Wt.branch && l2Wt.parentPath === l1Wt.path, `二级部门主分支应以一级部门主分支为基线：${JSON.stringify(l2Wt)}`);

			// 3) 前端组派隔离任务给 w2 → 自动以「前端组」主分支为基线
			const isoW2 = rt.worktrees.isolateFor("t-w2-ui", "w2", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m2");
			assert(isoW2.isolation && isoW2.record.base === l2Wt.branch && isoW2.record.parentPath === l2Wt.path, `w2 隔离任务应自动切自前端组主分支：${JSON.stringify(isoW2)}`);
			writeFileSync(join(isoW2.record.path, "ui.txt"), "ui done\n", "utf8");
			rt.worktrees.releaseAllLocks();

			// 4) 前端组部长 m2 merge w2 到前端组主分支成功；m2 尝试自合前端组主分支被硬拒
			await rt.delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-m2-merge", generation: 1, action: "merge", taskId: "t-w2-ui" });
			assert(replies.at(-1)?.text.includes("已合并回") && readFileSync(join(l2Wt.path, "ui.txt"), "utf8").trim() === "ui done", `m2 应将 w2 合入前端组主分支：${replies.at(-1)?.text}`);
			assert(!existsSync(join(l1Wt.path, "ui.txt")) && !existsSync(join(dir, "ui.txt")), "未逐级上报合并前，上级与根仓不受影响");

			await rt.delivery.handleMemberWorktree({ name: "m2", generation: 1 }, { kind: "worktree", requestId: "r-m2-self", generation: 1, action: "merge", taskId: l2Wt.taskId });
			assert(replies.at(-1)?.text.includes("拒绝") && replies.at(-1)?.text.includes("report"), `部长严禁自行合入本部门主分支：${replies.at(-1)?.text}`);

			// 5) 研发部部长 m1 把前端组主分支合入研发部主分支，并拉齐根仓更新
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-m1-merge-l2", generation: 1, action: "merge", taskId: l2Wt.taskId });
			assert(replies.at(-1)?.text.includes("已合并回") && readFileSync(join(l1Wt.path, "ui.txt"), "utf8").trim() === "ui done", `m1 应将前端组合入研发部主分支：${replies.at(-1)?.text}`);
			assert(!rt.departmentWorktreeOf("前端组"), "前端组合并进研发部后应自动清理");

			writeFileSync(join(dir, "root-base.txt"), "upstream\n", "utf8");
			execFileSync("git", ["add", "root-base.txt"], { cwd: dir });
			execFileSync("git", ["commit", "-m", "upstream"], { cwd: dir });
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-m1-sync", generation: 1, action: "sync" });
			assert(replies.at(-1)?.text.includes("已将上级基线") && readFileSync(join(l1Wt.path, "root-base.txt"), "utf8").trim() === "upstream", `m1 sync 应拉齐根主分支更新：${replies.at(-1)?.text}`);

			// 6) boss 终验合并研发部主分支进根主分支并自动清理（先释放驻留部长的目录占用）
			const releaseWarn = await rt.releaseWorktreeHolders(l1Wt.taskId);
			assert(!releaseWarn, `释放研发部主分支占用应成功：${releaseWarn}`);
			const finalMerge = rt.mergeWorktree(l1Wt.taskId);
			assert(finalMerge.ok, `boss 应成功合并研发部主分支：${finalMerge.message}`);
			assert(readFileSync(join(dir, "ui.txt"), "utf8").trim() === "ui done", "最终产物应合入根主分支");
			assert(!rt.departmentWorktreeOf("研发部"), "研发部主分支合入根主分支后应自动清理");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("manager 写权限与目录守卫：拥有 write/edit，未入部门 worktree 时硬拦改写 git 根仓，切入部门 worktree 与非 git 仓放行", async () => {
	const { ROLE_TOOLS } = await load("rack/rack-protocol.js");
	const { checkWorktreeToolCall, MANAGER_ROOT_WRITE_BLOCK_REASON } = await load("rack/worktree-guard.js");
	const { createWorktreeTool } = await load("tools/boss/worktree.js");
	const { ensureDirs } = await load("team/team.js");

	assert(ROLE_TOOLS.manager.includes("write") && ROLE_TOOLS.manager.includes("edit"), "manager 应拥有 write 与 edit 工具");

	const dir = freshRepo("wt-mgr-write-guard");
	const { dir: nonGitDir } = freshProject("steward-nongit-mgr");
	try {
		// 1) 未切入隔离 worktree 时，manager 写 git 根仓文件被硬拦；写 /tmp 或非 git 仓放行
		const blockedRoot = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(dir, "README.md") } },
			dir,
			{ isolated: false, role: "manager" },
		);
		assert(blockedRoot?.block === true && blockedRoot.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, `git 根仓应拦 manager 直接 write：${JSON.stringify(blockedRoot)}`);

		const okOutside = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(nonGitDir, "mgr-scratch.txt") } },
			dir,
			{ isolated: false, role: "manager" },
		);
		assert(!okOutside, "写仓库外临时目录不应被拦");

		const okNonGit = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: join(nonGitDir, "notes.txt") } },
			nonGitDir,
			{ isolated: false, role: "manager" },
		);
		assert(!okNonGit, "非 git 仓库应允许 manager 直接 edit");

		// 2) 建立研发部主分支并切入后，manager 绑定部门工作树、可自由 write 部门工作树内文件但仍禁越界写根仓；boss merge 自动先释放部长占用
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "林舟", role: "manager", department: "研发部" }]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const dirOps = [];
		rt.pool.setMemberDir = async (member, targetDir) => {
			dirOps.push({ op: "set", member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		rt.delivery.replyToManager = async () => {};
		try {
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-init", generation: 1, action: "init" });
			const deptWt = rt.departmentWorktreeOf("研发部");
			assert(deptWt && dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === deptWt.path), `init 后应将 m1 绑定进部门工作树：${JSON.stringify(dirOps)}`);

			const okInDept = checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(deptWt.path, "hotfix.txt") } },
				deptWt.path,
				{ isolated: true, role: "manager" },
			);
			assert(!okInDept, "切入部门工作树后应允许 manager 直接 write 部门内文件");

			const blockedEscape = checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(dir, "README.md") } },
				deptWt.path,
				{ isolated: true, role: "manager" },
			);
			assert(blockedEscape?.block === true, "切入部门工作树后仍必须拦截越界写根主目录");

			writeFileSync(join(deptWt.path, "hotfix.txt"), "mgr fix\n", "utf8");
			const bossWtTool = createWorktreeTool(() => rt);
			const merged = await bossWtTool.execute("boss-merge", { action: "merge", taskId: deptWt.taskId }, undefined, undefined, {});
			assert(!merged.isError, `boss 合并部门主分支前应先释放部长绑定并成功合入：${merged.content[0].text}`);
			assert(dirOps.some((d) => d.op === "release" && d.member === "m1" && d.expectedDir === deptWt.path), "boss 合并前应释放 m1 目录占用");
			assert(readFileSync(join(dir, "hotfix.txt"), "utf8").trim() === "mgr fix", "部门工作树改动应进入根主分支");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(nonGitDir, { recursive: true, force: true });
	}
});

await check("嵌套 worktree 下级依赖：父工作树仍是下级合并目标时拒绝 merge/drop（含 force）与 prune，批量丢弃由深到浅", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-dependents-guard");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const ensured = rt.ensureDepartmentWorktree("研发部");
			assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
			const deptWt = ensured.record;
			const iso = rt.worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
			assert(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应以部门主分支为基线：${JSON.stringify(iso)}`);
			writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
			await rt.worktrees.releaseWorktree("w1");
			assert(
				rt.worktrees.dependentWorktrees(deptWt.taskId).map((entry) => entry.taskId).join(",") === "t-child",
				"dependentWorktrees 应识别以部门主分支为合并目标的下级",
			);

			// 1) 有下级时：merge 与 force drop 都必须拒绝，父子现场原样保留
			const merged = rt.mergeWorktree(deptWt.taskId);
			assert(!merged.ok && merged.message.includes("下级工作树") && merged.message.includes("t-child"), `应因下级依赖拒绝合并：${merged.message}`);
			const dropped = rt.discardWorktree(deptWt.taskId, { force: true });
			assert(!dropped.ok && dropped.message.includes("下级工作树"), `force drop 也不得留下孤儿下级：${dropped.message}`);
			assert(existsSync(deptWt.path) && rt.worktreeOf("t-child"), "父子工作树都应原样保留");

			// 2) prune：空的部门主分支（无提交）也不能因下级依赖被清理
			const pruned = rt.pruneWorktrees({ pruneOrphanBranches: true });
			assert(
				rt.departmentWorktreeOf("研发部") && pruned.kept.some((k) => k.taskId === deptWt.taskId && k.reason.includes("下级")),
				`有下级依赖的部门主分支应被保留：${pruned.message}`,
			);

			// 3) 下级合入部门主分支后依赖解除，部门主分支即可逐级合入根主分支
			const childMerged = rt.mergeWorktree("t-child");
			assert(childMerged.ok && !rt.worktreeOf("t-child"), `下级应合入部门主分支：${childMerged.message}`);
			const deptMerged = rt.mergeWorktree(deptWt.taskId);
			assert(deptMerged.ok && readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", `部门主分支应合入根主分支：${deptMerged.message}`);

			// 4) 批量强制丢弃：由深到浅，父工作树不会被「仍有下级」拦住
			const again = rt.ensureDepartmentWorktree("研发部");
			assert(again.ok, `应能重建部门主分支：${again.message}`);
			const iso2 = rt.worktrees.isolateFor("t-child-2", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
			assert(iso2.isolation && iso2.record.parentTaskId === again.record.taskId, "第二个子任务应挂在新部门主分支下");
			await rt.worktrees.releaseWorktree("w1");
			const all = rt.discardAllWorktrees({ force: true });
			assert(all.ok && all.failed.length === 0, `批量丢弃应全部成功：${all.message}`);
			assert(rt.worktreeList().length === 0, "批量丢弃后不应残留工作树");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree 安全收尾入口：预检先于释放驻留成员、在途任务不被踢出、仅部门主分支释放部长、合并失败自动重绑", async () => {
	const { createWorktreeTool } = await load("tools/boss/worktree.js");
	const { ensureDirs } = await load("team/team.js");
	const { updateTasks } = await load("workflow/task-journal.js");
	const dir = freshRepo("wt-settle-guard");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const dirOps = [];
		rt.pool.setMemberDir = async (member, targetDir) => {
			dirOps.push({ op: "set", member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		const replies = [];
		rt.delivery.replyToManager = async (actor, text) => {
			replies.push({ actor: actor.name, text });
		};
		const bossTool = createWorktreeTool(() => rt);
		const boss = (params) => bossTool.execute("boss-wt", params, undefined, undefined, {});
		try {
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-init", generation: 1, action: "init" });
			const deptWt = rt.departmentWorktreeOf("研发部");
			assert(deptWt && rt.worktrees.isBound("m1"), `init 后 m1 应驻留部门工作树：${replies.at(-1)?.text}`);

			// 1) 在途任务：boss 误调 merge / drop 必须在预检阶段被拒，绝不先把 worker 踢出隔离目录
			const iso = rt.worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
			assert(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应以部门主分支为基线：${JSON.stringify(iso)}`);
			writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
			updateTasks(paths, () => [{ sessionId: "s", taskId: "t-child", target: "w1", text: "写子功能", sender: "m1", generation: 1, acceptedAt: Date.now() }]);
			dirOps.length = 0;
			const inflight = await boss({ action: "merge", taskId: "t-child" });
			assert(inflight.isError && inflight.content[0].text.includes("还未完成"), `在途任务应被拒：${inflight.content[0].text}`);
			const inflightDrop = await boss({ action: "drop", taskId: "t-child" });
			assert(inflightDrop.isError, "drop 在途任务应被拒");
			assert(dirOps.length === 0 && rt.worktrees.isBound("w1"), `被拒前不得释放在途 worker 的目录：${JSON.stringify(dirOps)}`);
			updateTasks(paths, () => []);
			await rt.worktrees.releaseWorktree("w1");

			// 2) 下级依赖导致注定失败：在释放部长之前就拒绝
			dirOps.length = 0;
			const mergeDept = await boss({ action: "merge", taskId: deptWt.taskId });
			assert(mergeDept.isError && mergeDept.content[0].text.includes("下级工作树"), `应因下级依赖拒绝合并：${mergeDept.content[0].text}`);
			assert(!dirOps.some((d) => d.op === "release") && rt.worktrees.isBound("m1"), `预检失败不得释放部长：${JSON.stringify(dirOps)}`);

			// 3) 部长把下级合入部门主分支后依赖解除
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-merge-child", generation: 1, action: "merge", taskId: "t-child" });
			assert(replies.at(-1)?.text.includes("已合并回") && !rt.worktreeOf("t-child"), `部长应把下级合入部门主分支：${replies.at(-1)?.text}`);

			// 4) 合并失败（根主目录有未提交改动）：已释放的部长应自动重绑回部门工作树
			writeFileSync(join(dir, "README.md"), "dirty\n", "utf8");
			dirOps.length = 0;
			const failedMerge = await boss({ action: "merge", taskId: deptWt.taskId });
			assert(failedMerge.isError && failedMerge.content[0].text.includes("未提交"), `根目录脏时合并应失败：${failedMerge.content[0].text}`);
			assert(
				dirOps.some((d) => d.op === "release" && d.member === "m1") &&
					dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === deptWt.path) &&
					rt.worktrees.isBound("m1"),
				`合并失败后应把部长重绑回部门工作树：${JSON.stringify(dirOps)}`,
			);

			// 5) 清理后合入成功：部门主分支清理、部长不再驻留
			writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
			const finalMerge = await boss({ action: "merge", taskId: deptWt.taskId });
			assert(!finalMerge.isError && readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", `清理后应逐级合入根主分支：${finalMerge.content[0].text}`);
			assert(!rt.departmentWorktreeOf("研发部") && !rt.worktrees.isBound("m1"), "合入成功后部门主分支应清理、部长不再驻留");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("嵌套 worktree：解散仍有部门主分支的部门时保留现场并提示下级依赖与收尾方式", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-dissolve-notice");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mc", codename: "子部长", role: "manager", department: "c" },
			{ name: "wc", codename: "子成员", role: "worker", department: "c" },
		]);
		team.departments = [
			{ name: "e", manager: "", members: [] },
			{ name: "c", parent: "e", manager: "mc", members: ["mc", "wc"] },
		];
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			const child = rt.ensureDepartmentWorktree("c");
			assert(child.ok, `子部门主分支应连同父部门一起懒建：${child.message}`);
			const parent = rt.departmentWorktreeOf("e");
			assert(parent && child.record.parentTaskId === parent.taskId, "子部门主分支应挂在父部门主分支下");
			const dissolved = await rt.suspendDepartment("e");
			assert(dissolved.ok, `解散空父部门应成功：${dissolved.message}`);
			assert(
				dissolved.message.includes("部门主分支工作树") && dissolved.message.includes(parent.taskId) && dissolved.message.includes(child.record.taskId),
				`解散提示应说明保留的部门主分支与下级依赖：${dissolved.message}`,
			);
			assert(existsSync(parent.path) && rt.worktreeOf(child.record.taskId), "解散不得自动删除部门主分支现场");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("manager bash 只读沙箱：git 仓内未驻留部门工作树时启用，驻留部门工作树或非 git 仓时解除", async () => {
	const { managerNeedsReadOnlyBash } = await load("rack/worktree-guard.js");
	const dir = freshRepo("wt-mgr-bash-sandbox");
	const { dir: nonGitDir } = freshProject("steward-nongit-mgr-bash");
	try {
		assert(managerNeedsReadOnlyBash(dir) === true, "git 根主目录里的 manager 应启用只读 bash");
		mkdirSync(join(dir, "sub"), { recursive: true });
		assert(managerNeedsReadOnlyBash(join(dir, "sub")) === true, "git 仓子目录同样应启用只读 bash");
		assert(managerNeedsReadOnlyBash(dir, true) === false, "持有部门工作树锁（已驻留）时应解除只读");
		const deptWt = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("研发部"), kind: "department", department: "研发部" });
		assert(managerNeedsReadOnlyBash(deptWt.path) === false, "cwd 位于部门工作树时应解除只读");
		assert(managerNeedsReadOnlyBash(nonGitDir) === false, "非 git 仓库没有部门主分支可切，不应启用只读");
		wt.removeWorktree(deptWt);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(nonGitDir, { recursive: true, force: true });
	}
});

await check("部长常驻部门工作树：派活起跑前自动驻留、连续派活不再被复位回根主目录、重启后自动恢复；非部长不受影响", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-mgr-home");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const stubPool = (rt, dirOps) => {
			rt.pool.setMemberDir = async (member, targetDir) => {
				dirOps.push({ op: "set", member, targetDir });
			};
			rt.pool.releaseMemberDir = async (member, expectedDir) => {
				dirOps.push({ op: "release", member, expectedDir });
				return { confirmed: true };
			};
			rt.pool.runTask = async () => ({ status: "done", text: "已梳理" });
		};

		const dirOps = [];
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		stubPool(rt, dirOps);
		let homePath;
		try {
			assert((await rt.ensureHomeWorktree("m1")).bound === false, "部门尚无主分支时部长没有常驻目录");
			const ensured = rt.ensureDepartmentWorktree("研发部");
			assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
			homePath = ensured.record.path;
			assert((await rt.ensureHomeWorktree("w1")).bound === false && !rt.worktrees.isBound("w1"), "非部长不应被驻留进部门工作树");

			// 1) 未驻留（模拟重启/暂停后）时派活：起跑前自动驻留部门工作树
			await rt.talk("m1", "梳理部门计划");
			await rt.settlePending();
			assert(
				dirOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === homePath) && rt.worktrees.isBound("m1"),
				`派活起跑前应把部长驻留进部门工作树：${JSON.stringify(dirOps)}`,
			);

			// 2) 连续派活：不再复位回根主目录
			dirOps.length = 0;
			await rt.talk("m1", "继续推进");
			await rt.settlePending();
			assert(!dirOps.some((d) => d.op === "release" && d.member === "m1") && rt.worktrees.isBound("m1"), `连续派活不得把部长复位回根主目录：${JSON.stringify(dirOps)}`);
		} finally {
			await rt.stopAndWait();
		}

		// 3) 重启：新前台 start() 时自动恢复部长驻留
		const restartOps = [];
		const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		stubPool(restarted, restartOps);
		try {
			restarted.start();
			for (let i = 0; i < 20 && !restarted.worktrees.isBound("m1"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			assert(
				restarted.worktrees.isBound("m1") && restartOps.some((d) => d.op === "set" && d.member === "m1" && d.targetDir === homePath),
				`重启后应自动恢复部长驻留：${JSON.stringify(restartOps)}`,
			);
			assert(!restarted.worktrees.isBound("w1"), "重启不应驻留非部长");
		} finally {
			await restarted.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门 worker 单路写任务：一律从部门主分支切出隔离 worktree（部长派活时懒建），boss 直属单写仍走主目录", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-dept-solo-writer");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "d1", codename: "小王", role: "worker", department: "" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const runDirs = [];
		rt.pool.setMemberDir = async (member, targetDir) => {
			runDirs.push({ member, targetDir });
		};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.runTask = async (name) => {
			if (name === "w1") {
				const bound = runDirs.filter((d) => d.member === "w1").at(-1)?.targetDir;
				if (bound) writeFileSync(join(bound, "feature.txt"), "w1\n", "utf8");
			}
			return { status: "done", text: "已完成修改" };
		};
		try {
			assert(rt.worktrees.requiresDepartmentIsolation("w1", rt.team, "m1") === true, "部长派给本部门 worker 的写任务应强制部门隔离");
			assert(rt.worktrees.requiresDepartmentIsolation("w1", rt.team, "boss") === false, "部门尚无主分支且非部长派活时不强制");
			assert(rt.worktrees.requiresDepartmentIsolation("d1", rt.team, "boss") === false, "boss 直属 worker 不受影响");

			// 1) 部长给本部门唯一的 worker 派写任务（没有其他写者、未传 isolate）
			const deptTask = await rt.createTask("w1", "实现部门功能", "m1");
			await rt.settlePending();
			const deptWt = rt.departmentWorktreeOf("研发部");
			const taskWt = rt.worktreeOf(deptTask.taskId);
			assert(deptWt && taskWt, `应懒建部门主分支并为任务建隔离 worktree：${JSON.stringify({ deptWt, taskWt })}`);
			assert(taskWt.parentTaskId === deptWt.taskId && taskWt.base === deptWt.branch, `任务 worktree 应以部门主分支为基线：${JSON.stringify(taskWt)}`);
			assert(runDirs.some((d) => d.member === "w1" && d.targetDir === taskWt.path), `worker 应在任务 worktree 里执行：${JSON.stringify(runDirs)}`);
			assert(!existsSync(join(dir, "feature.txt")), "部门 worker 的改动不得落到根主目录");

			// 2) 部门主分支已存在时，即使派活人是 boss，部门 worker 的写任务也以部门主分支为基线
			assert(rt.worktrees.requiresDepartmentIsolation("w1", rt.team, "boss") === true, "部门已有主分支时一律强制部门隔离");

			// 3) boss 直属 worker 单路写任务：仍走主目录快路径
			const directTask = await rt.createTask("d1", "改直属文档", "boss");
			await rt.settlePending();
			assert(!rt.worktreeOf(directTask.taskId), "boss 直属单写不应建隔离 worktree");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门基线隔离的脏目录告警：检查部门工作树而非根主目录", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-dept-dirty-warning");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		const verdict = { isolation: true, repo: dir, reason: "test" };
		try {
			const ensured = rt.ensureDepartmentWorktree("研发部");
			assert(ensured.ok, ensured.message);

			// 1) 根主目录脏、部门工作树干净：任务从部门主分支切出，不应误报根主目录
			writeFileSync(join(dir, "README.md"), "root wip\n", "utf8");
			const clean = rt.worktrees.isolateFor("t-dirty-1", "w1", rt.team, verdict, undefined, "m1");
			assert(clean.isolation && clean.record.parentTaskId === ensured.record.taskId, "应以部门主分支为基线");
			assert(!clean.warning, `部门工作树干净时不应告警：${clean.warning}`);
			await rt.worktrees.releaseWorktree("w1");
			writeFileSync(join(dir, "README.md"), "hello\n", "utf8");

			// 2) 部长在部门工作树里有未提交改动：告警应指向部门工作树
			writeFileSync(join(ensured.record.path, "mgr-wip.txt"), "wip\n", "utf8");
			const dirty = rt.worktrees.isolateFor("t-dirty-2", "w1", rt.team, verdict, undefined, "m1");
			assert(
				dirty.isolation && dirty.warning?.includes("部门主分支工作树") && dirty.warning.includes("mgr-wip.txt") && !dirty.warning.includes("主目录有未提交改动"),
				`应告警部门工作树的未提交改动：${dirty.warning}`,
			);
			await rt.worktrees.releaseWorktree("w1");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("worktree show 审查基线：sync 拉齐上级后 diff 只含本工作树自己的改动", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-review-base");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const deptWt = wt.createWorktree({ root: dir, taskId: wt.departmentWorktreeId("研发部"), kind: "department", department: "研发部" });
			assert(wt.reviewBaseOf(deptWt) === deptWt.baseCommit, "未 sync 时审查基线应等于创建基线");

			writeFileSync(join(deptWt.path, "dept-own.txt"), "dept\n", "utf8");
			wt.git(deptWt.path, ["add", "dept-own.txt"]);
			wt.git(deptWt.path, ["commit", "-q", "-m", "dept own"]);
			writeFileSync(join(dir, "upstream-only.txt"), "upstream\n", "utf8");
			wt.git(dir, ["add", "upstream-only.txt"]);
			wt.git(dir, ["commit", "-q", "-m", "upstream"]);
			const synced = wt.syncWorktree(deptWt);
			assert(synced.ok && !synced.alreadyUpToDate, `前置：sync 应拉齐上级：${JSON.stringify(synced)}`);
			assert(wt.reviewBaseOf(deptWt) !== deptWt.baseCommit, "sync 后审查基线应前移到 merge-base");

			const shown = rt.inspectWorktree(deptWt.taskId);
			const text = `${shown.message}\n${shown.diff ?? ""}`;
			assert(shown.ok && text.includes("dept-own.txt"), `show 应包含本部门改动：${text}`);
			assert(!text.includes("upstream-only.txt"), `show 不应把 sync 进来的上级改动算作本部门改动：${text}`);
			assert(
				wt.listChangedFiles(deptWt.path, wt.reviewBaseOf(deptWt)).join(",") === "dept-own.txt",
				"改动清单同样只应包含本工作树自己的文件",
			);
			wt.removeWorktree(deptWt, { force: true });
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("部门主分支失联恢复：无未合入提交的残留记录自动清理重建，有未合入提交或下级依赖时安全拒绝", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-dept-stale-recover");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			// 1) 空部门主分支目录被删但索引还在 → ensureDepartmentWorktree 应自动清理失联记录并重建，不再卡死
			const first = rt.ensureDepartmentWorktree("研发部");
			assert(first.ok && first.created, `首次建立应成功：${first.message}`);
			rmSync(first.record.path, { recursive: true, force: true });
			assert(!existsSync(first.record.path) && rt.departmentWorktreeOf("研发部"), "前置：目录已删但索引仍在");

			const rebuilt = rt.ensureDepartmentWorktree("研发部");
			assert(rebuilt.ok && rebuilt.created && existsSync(rebuilt.record.path), `失联空记录应自动清理并重建：${rebuilt.message}`);

			// 2) 分支上已有未合入提交而目录被删 → 绝不静默删分支，必须安全拒绝并保留分支
			writeFileSync(join(rebuilt.record.path, "precious.txt"), "keep\n", "utf8");
			wt.git(rebuilt.record.path, ["add", "precious.txt"]);
			wt.git(rebuilt.record.path, ["commit", "-q", "-m", "precious dept work"]);
			rmSync(rebuilt.record.path, { recursive: true, force: true });

			const refusedCommit = rt.ensureDepartmentWorktree("研发部");
			assert(!refusedCommit.ok && refusedCommit.message.includes("拒绝覆盖重建"), `有未合入提交时应拒绝覆盖：${refusedCommit.message}`);
			assert(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${rebuilt.record.branch}`]).ok, "未合入分支不得被删除");

			// 强制 drop 清理后应可再次建立
			const dropped = rt.discardWorktree(rebuilt.record.taskId, { force: true });
			assert(dropped.ok, `强制清理失联记录应成功：${dropped.message}`);
			const third = rt.ensureDepartmentWorktree("研发部");
			assert(third.ok && third.created && existsSync(third.record.path), `强制清理后应可重新建立：${third.message}`);

			// 3) 仍有下级任务工作树依赖且部门目录被删 → 拒绝直接重建
			const child = rt.worktrees.isolateFor("t-dep-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
			assert(child.isolation && child.record.parentTaskId === third.record.taskId, "前置：子任务应挂在部门主分支下");
			await rt.worktrees.releaseWorktree("w1");
			rmSync(third.record.path, { recursive: true, force: true });
			const refusedDep = rt.ensureDepartmentWorktree("研发部");
			assert(!refusedDep.ok && refusedDep.message.includes("下级工作树") && refusedDep.message.includes("t-dep-child"), `有下级依赖时应拒绝重建：${refusedDep.message}`);
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("嵌套合并目标加锁：目标工作树正被独占使用时拒绝合入，与驻留部长的共享锁兼容", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-merge-target-lock");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const ensured = rt.ensureDepartmentWorktree("研发部");
			assert(ensured.ok, ensured.message);
			const deptWt = ensured.record;

			const iso = rt.worktrees.isolateFor("t-lock-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
			assert(iso.isolation && iso.record.parentTaskId === deptWt.taskId, "子任务应以部门主分支为基线");
			writeFileSync(join(iso.record.path, "locked.txt"), "ok\n", "utf8");
			await rt.worktrees.releaseWorktree("w1");

			// 1) 目标工作树被另一处独占持锁 → 合并子任务应立刻被拒且不破坏任何现场
			const deptLock = wt.worktreeLockFile(dir, deptWt.taskId);
			const releaseExclusive = wt.acquireWorktreeLock(deptLock, "exclusive");
			try {
				const busy = rt.mergeWorktree("t-lock-child", { targetDir: deptWt.path });
				assert(!busy.ok && busy.message.includes("合并目标工作树") && busy.message.includes(deptWt.taskId), `目标独占锁应拦住合入：${busy.message}`);
				assert(rt.worktreeOf("t-lock-child") && !existsSync(join(deptWt.path, "locked.txt")), "被拒后子任务与部门目录应完好");
			} finally {
				releaseExclusive();
			}

			// 2) 部长以 shared 锁驻留部门工作树时 → 子任务合入加 shared 锁兼容且成功
			assert(!(await rt.bindMemberWorktree("m1", deptWt)), "m1 应以 shared 锁驻留部门工作树");
			const ok = rt.mergeWorktree("t-lock-child", { targetDir: deptWt.path });
			assert(ok.ok && readFileSync(join(deptWt.path, "locked.txt"), "utf8").trim() === "ok", `与驻留部长 shared 锁应兼容：${ok.message}`);
			assert(!rt.worktreeOf("t-lock-child"), "合入后子任务工作树应已清理");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("departmentWorktreeId 边界：含大写防大小写碰撞，git 非法分支形态（.lock / .. / 尾点）走哈希且全部通过 git check-ref-format", () => {
	const dir = freshRepo("wt-dept-id-edge");
	try {
		assert(wt.departmentWorktreeId("eng") === "dept-eng", "纯小写安全 ASCII 名保持可读");
		const upper = wt.departmentWorktreeId("Eng");
		assert(/^dept-u-[a-f0-9]{12}$/.test(upper) && upper.toLowerCase() !== wt.departmentWorktreeId("eng").toLowerCase(), `大小写不同部门名不得在大小写不敏感文件系统碰撞：${upper}`);
		for (const bad of ["ops.lock", "a..b", "eng.", "u-1234567890ab"]) {
			const id = wt.departmentWorktreeId(bad);
			assert(/^dept-u-[a-f0-9]{12}$/.test(id), `${bad} 应走哈希防非法分支或前缀碰撞，实际：${id}`);
			const branch = wt.worktreeBranch(id);
			assert(wt.git(dir, ["check-ref-format", "--branch", branch]).ok, `生成的分支名必须合法：${branch}`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("嵌套合并驻留保护：部长本人 RPC 自合并放行，他人驻留与 CLI focus 不获豁免，drop 判据不变", async () => {
	const dir = freshRepo("wt-target-resident");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const dirOps = [];
		rt.pool.setMemberDir = async (member, targetDir) => dirOps.push({ op: "set", member, targetDir });
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		try {
			const dept = rt.ensureDepartmentWorktree("研发部", { owner: "m1" });
			assert(dept.ok, dept.message);
			const deptWt = dept.record;
			await rt.bindMemberWorktree("m1", deptWt);
			rt.tracker.begin("m1", "t-mgr-active");
			const makeChild = async (taskId, file) => {
				const iso = rt.worktrees.isolateFor(taskId, "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
				assert(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应以部门主分支为基线：${JSON.stringify(iso)}`);
				writeFileSync(join(iso.record.path, file), `${file}\n`, "utf8");
				await rt.worktrees.releaseWorktree("w1");
			};

			// 1) 部长在途且驻留目标部门树，但发起人就是它本人（已验证 RPC）→ 自合并必须放行
			await makeChild("t-nested-child", "child.txt");
			dirOps.length = 0;
			const selfMerge = await rt.settleWorktree("t-nested-child", "merge", { targetDir: deptWt.path, requester: "m1" });
			assert(selfMerge.ok && readFileSync(join(deptWt.path, "child.txt"), "utf8").trim() === "child.txt", `部长在途自合并应成功：${selfMerge.message}`);
			assert(!rt.worktreeOf("t-nested-child"), "自合并后子任务工作树应已清理");

			// 1b) 真实入口：部长在途时经 member_rpc 合入下属分支，delivery 带已验证代次与本人口令
			await makeChild("t-nested-child3", "child3.txt");
			const replies = [];
			rt.delivery.replyToManager = async (_actor, text) => replies.push(text);
			await rt.delivery.handleMemberWorktree(
				{ name: "m1", generation: 1 },
				{ kind: "worktree", requestId: "r-self-merge", generation: 1, action: "merge", taskId: "t-nested-child3" },
			);
			assert(
				replies.at(-1)?.includes("已合并回") && readFileSync(join(deptWt.path, "child3.txt"), "utf8").trim() === "child3.txt",
				`部长在途经 delivery 自合并应成功：${replies.at(-1)}`,
			);

			// 2) CLI 前台入口：界面 focus 不得充当发起人身份（旧码把 focus 当 requester 会放过自合并）
			await makeChild("t-nested-child2", "child2.txt");
			const { handleWorktreeCommand } = await load("extension/commands.js");
			const cliNotices = [];
			const cliDeps = (focus) => ({
				ctx: {
					cwd: dir,
					ui: {
						notify: (msg, level) => cliNotices.push({ msg, level }),
						confirm: async () => true,
					},
				},
				runtime: {
					focus,
					worktreeList: () => rt.worktreeList(),
					settleWorktree: (taskId, action, options) => rt.settleWorktree(taskId, action, options ?? {}),
					inspectWorktree: (taskId) => rt.inspectWorktree(taskId),
				},
			});
			dirOps.length = 0;
			for (const focus of ["m1", "w1"]) {
				cliNotices.length = 0;
				await handleWorktreeCommand(["merge", "t-nested-child2"], cliDeps(focus));
				assert(
					cliNotices.at(-1)?.level === "warning" && cliNotices.at(-1)?.msg.includes("拒绝合并"),
					`CLI focus=${focus} 不得绕过驻留保护：${JSON.stringify(cliNotices.at(-1))}`,
				);
			}
			assert(!existsSync(join(deptWt.path, "child2.txt")), "CLI 被拒后目标部门树不得被改写");
			assert(dirOps.length === 0, `CLI 被拒后不得释放任何驻留成员：${JSON.stringify(dirOps)}`);

			// 3) 另有他人在途驻留同一目标部门树 → 发起人与驻留者不同，仍必须拒绝且不就地改写
			await rt.bindMemberWorktree("w1", deptWt);
			rt.tracker.begin("w1", "t-w1-active");
			dirOps.length = 0;
			const blockedMerge = await rt.settleWorktree("t-nested-child2", "merge", { targetDir: deptWt.path, requester: "m1" });
			assert(
				!blockedMerge.ok &&
					blockedMerge.message.includes("合并目标") &&
					blockedMerge.message.includes(deptWt.taskId) &&
					blockedMerge.message.includes("w1") &&
					blockedMerge.message.includes("仍在执行或等待中"),
				`他人驻留时合入应拒绝并点名驻留者：${blockedMerge.message}`,
			);
			assert(!existsSync(join(deptWt.path, "child2.txt")), "被拒的嵌套合并不得就地改写他人驻留目录");
			assert(dirOps.length === 0, `被拒合并不得释放任何驻留成员：${JSON.stringify(dirOps)}`);

			// 4) 源记录侧维持原判据：drop 目标部门树（驻留成员在途）仍拒绝，不因 requester 放宽
			const blockedDrop = await rt.settleWorktree(deptWt.taskId, "drop", { force: true, requester: "m1" });
			assert(
				!blockedDrop.ok && blockedDrop.message.includes("驻留成员") && blockedDrop.message.includes("仍在执行或等待中"),
				`drop 的驻留判据不得被 requester 放宽：${blockedDrop.message}`,
			);
			cliNotices.length = 0;
			await handleWorktreeCommand(["drop", deptWt.taskId, "--force"], cliDeps("m1"));
			assert(
				cliNotices.at(-1)?.level === "warning" && cliNotices.at(-1)?.msg.includes("驻留成员"),
				`CLI 自身 drop 仍受原驻留约束：${JSON.stringify(cliNotices.at(-1))}`,
			);
			assert(rt.worktreeOf("t-nested-child2") && rt.worktreeOf(deptWt.taskId), "被拒后两棵树都应保留");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("嵌套合入刷新 repo-map：未合并子 worktree 不进骨架，合入部门主分支后按实际目录刷新，合入根再刷新", async () => {
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-skeleton-nested");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		try {
			const dept = rt.ensureDepartmentWorktree("研发部");
			assert(dept.ok, dept.message);
			const iso = rt.worktrees.isolateFor("t-skel-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
			assert(iso.isolation && iso.record.parentPath === dept.record.path, "子任务应带 parentPath");
			writeFileSync(join(iso.record.path, "mod.ts"), "export function nestedOnly() { return 1; }\n", "utf8");
			await rt.worktrees.releaseWorktree("w1");

			// 1) 未显式传 targetDir 合并带 parentPath 的子任务 → 实际合入部门工作树：
			// 未合并 worktree 不扫描，但合入后必须按实际部门目录刷新地图。
			const mapFile = join(paths.root, "map.md");
			assert(!existsSync(mapFile), "未合并 worktree 不应提前写入根骨架");
			const nestedMerge = rt.mergeWorktree("t-skel-child");
			assert(nestedMerge.ok, nestedMerge.message);
			assert(
				existsSync(mapFile) && readFileSync(mapFile, "utf8").includes("nestedOnly"),
				"嵌套合入部门主分支后应按部门工作树刷新 map.md",
			);

			// 2) 合入根主分支 → 根目录变更，应刷新 map.md
			const rootMerge = rt.mergeWorktree(dept.record.taskId);
			assert(rootMerge.ok, rootMerge.message);
			assert(existsSync(mapFile) && readFileSync(mapFile, "utf8").includes("nestedOnly"), "合入根主分支后应刷新 map.md");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P0 回归：驻留部长在途/等待时 settleWorktree 必须拒放且禁自 drop；含 .claim 部门名走哈希且 prune 不误删活目录", async () => {
	const wt = await load("workflow/worktree.js");
	const { ensureDirs } = await load("team/team.js");

	// 1) 含 .claim 的小写 ASCII 部门名必须走哈希 ID，避免被 pruneStaleWorktreeArtifacts 当占位残骸误删
	const claimDeptId = wt.departmentWorktreeId("jwt.claim");
	assert(/^dept-u-[a-f0-9]{12}$/.test(claimDeptId), `含 .claim 的部门名必须走哈希 ID：${claimDeptId}`);

	const dir = freshRepo("wt-p0-active-claim");
	try {
		// 即使手工构造了名称含 .claim 子串（但不以 .claim 结尾）的活目录，pruneStaleWorktreeArtifacts 也不得误删
		const liveSubDir = join(stewardPaths(dir).root, "worktrees", "dept-jwt.claim-live");
		mkdirSync(liveSubDir, { recursive: true });
		writeFileSync(join(liveSubDir, "keep.txt"), "important\n", "utf8");
		wt.pruneStaleWorktreeArtifacts(dir);
		assert(existsSync(join(liveSubDir, "keep.txt")), "含 .claim 子串但非占位残骸后缀的目录绝不能被 pruneStaleWorktreeArtifacts 误删");
		rmSync(liveSubDir, { recursive: true, force: true });

		// 2) 部长在途（running/waiting）驻留部门主分支时，settleWorktree(merge/drop) 必须预检拒绝且不调 releaseMemberDir；部长自 drop 也必须拒绝
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "林舟", role: "manager", department: "eng" }]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		let releaseCalls = 0;
		const replies = [];
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {
			releaseCalls += 1;
			return { confirmed: true };
		};
		rt.delivery.replyToManager = async (_actor, text) => {
			replies.push(text);
		};
		try {
			const dept = rt.ensureDepartmentWorktree("eng");
			assert(dept.ok, dept.message);
			await rt.bindMemberWorktree("m1", dept.record);

			// running 状态：merge/drop 均应拒绝且 0 次调用 releaseMemberDir
			rt.tracker.begin("m1", "t-mgr-active");
			const blockedMerge = await rt.settleWorktree(dept.record.taskId, "merge");
			assert(!blockedMerge.ok && blockedMerge.message.includes("仍在执行或等待中") && releaseCalls === 0, `running 部长驻留时 merge 应拒绝且不踢人：${blockedMerge.message}`);
			const blockedDrop = await rt.settleWorktree(dept.record.taskId, "drop", { force: true });
			assert(!blockedDrop.ok && blockedDrop.message.includes("仍在执行或等待中") && releaseCalls === 0, `running 部长驻留时 drop --force 应拒绝且不踢人：${blockedDrop.message}`);

			// waiting 状态：同样应拒绝且不踢人
			rt.tracker.observe("m1", { kind: "waiting" });
			const blockedWait = await rt.settleWorktree(dept.record.taskId, "merge");
			assert(!blockedWait.ok && blockedWait.message.includes("仍在执行或等待中") && releaseCalls === 0, `waiting 部长驻留时 merge 应拒绝且不踢人：${blockedWait.message}`);

			// 部长自己发 drop 本部门主分支：拒绝
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-self-drop", generation: 1, action: "drop", taskId: dept.record.taskId });
			assert(replies.at(-1)?.includes("拒绝") && releaseCalls === 0, `部长不得自行 drop 本部门主分支：${replies.at(-1)}`);

			// 部长空闲（idle）后：settleWorktree 才正常释放并清理
			rt.tracker.finish("m1");
			const okDrop = await rt.settleWorktree(dept.record.taskId, "drop");
			assert(okDrop.ok && releaseCalls === 1, `部长空闲后应正常释放并 drop：${okDrop.message} calls=${releaseCalls}`);
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1/P2 回归：换任释放旧部长/绑定新部长、升任返工不泄漏部门锁、settle 失败不误回绑已离任部长", async () => {
	const { ensureDirs, saveTeamNow } = await load("team/team.js");
	const dir = freshRepo("wt-p1-binding-lifecycle");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const dirOps = [];
		rt.pool.rebindRole = async () => {};
		rt.pool.say = async () => true;
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async (member, targetDir) => {
			dirOps.push({ op: "set", member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member, expectedDir) => {
			dirOps.push({ op: "release", member, expectedDir });
			return { confirmed: true };
		};
		try {
			const dept = rt.ensureDepartmentWorktree("eng");
			assert(dept.ok, dept.message);
			await rt.bindMemberWorktree("m1", dept.record);
			assert(rt.worktrees.boundDirOf("m1") === dept.record.path, "初始应绑定 m1");

			// 1) 换任（dept lead）：旧部长 m1 必须释放部门工作树锁与目录，新部长 w1 必须绑定进部门工作树
			const leadRes = await rt.appointManager("eng", "w1");
			assert(leadRes.ok, leadRes.message);
			assert(!rt.worktrees.isBound("m1"), "降职后的原部长 m1 必须已释放部门工作树绑定");
			assert(rt.worktrees.boundDirOf("w1") === dept.record.path, "新任部长 w1 应自动绑定进部门工作树");

			// 2) 升任部长后返工旧任务：prepareTaskWorkspace 跳过 home 绑定并先释放部门共享锁再切入原隔离目录
			await rt.worktrees.releaseWorktree("w1");
			const iso = rt.worktrees.isolateFor("t-rework-leak", "w1", { ...rt.team, members: { ...rt.team.members, w1: { ...rt.team.members.w1, role: "worker" } } }, { isolation: true, repo: dir, reason: "test" }, undefined, "boss");
			assert(iso.isolation, "isolateFor 应建出隔离目录");
			await rt.worktrees.releaseWorktree("w1");
			const cleanIso = rt.discardWorktree("t-rework-leak", { force: true });
			assert(cleanIso.ok, cleanIso.message);
			await rt.bindMemberWorktree("w1", dept.record);

			// 3) settleWorktree 释放期间部长被换任/离职，随后 merge 失败（未提交脏主目录）→ 不应将已离任者回绑回部门工作树
			writeFileSync(join(dir, "dirty-main.txt"), "dirty\n", "utf8");
			writeFileSync(join(dept.record.path, "dept-change.txt"), "change\n", "utf8");
			let simulatedFire = false;
			rt.pool.releaseMemberDir = async (member) => {
				if (!simulatedFire && member === "w1") {
					simulatedFire = true;
					// 模拟释放窗口中 w1 已卸任离册（用 saveTeamNow 权威覆写，绕开 saveTeam 并集合并）
					const disk = loadTeam(paths);
					delete disk.members.w1;
					disk.departments[0].manager = "";
					disk.departments[0].members = ["m1"];
					saveTeamNow(paths, disk);
				}
				return { confirmed: true };
			};
			const failedMerge = await rt.settleWorktree(dept.record.taskId, "merge");
			assert(!failedMerge.ok, "主目录脏态应导致 merge 失败");
			assert(!rt.worktrees.isBound("w1"), "已离任的 w1 在 settle 失败后绝不能被回绑留下幽灵锁");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1/P2 回归：settleAllWorktrees 释放常驻部长、失联部门目录 init 自解锁且 isolateFor 不回退根仓、并发 git 锁互斥与 detached HEAD 防护", async () => {
	const wt = await load("workflow/worktree.js");
	const { ensureDirs } = await load("team/team.js");
	const dir = freshRepo("wt-p1-p2-resilience");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const replies = [];
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.delivery.replyToManager = async (_actor, text) => {
			replies.push(text);
		};
		try {
			// 1) 建立 eng 主分支并驻留 m1，随后手工删掉目录（模拟外力删除）
			const dept = rt.ensureDepartmentWorktree("eng");
			assert(dept.ok, dept.message);
			await rt.bindMemberWorktree("m1", dept.record);
			rmSync(dept.record.path, { recursive: true, force: true });

			// 1a) isolateFor 遇失联部门目录（boss 直派）不得静默回退根主分支，必须显式抛错
			let threwMissing = false;
			try {
				rt.worktrees.isolateFor("t-no-fallback", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "boss");
			} catch (err) {
				threwMissing = String(err.message).includes("失联");
			}
			assert(threwMissing, "部门工作树目录失联时 isolateFor 绝不能静默回退根主分支");

			// 1b) 驻留部长 m1 自己调 worktree init：先释放指向失联路径的自身绑定，再自动重建成功（不自锁 ProjectBusyError）
			await rt.delivery.handleMemberWorktree({ name: "m1", generation: 1 }, { kind: "worktree", requestId: "r-reinit", generation: 1, action: "init" });
			const rebuilt = rt.departmentWorktreeOf("eng");
			assert(rebuilt && existsSync(rebuilt.path), `失联目录 init 应释放旧绑定并重建成功：${replies.at(-1)}`);

			// 2) 并发 git 写入锁互斥：当 worktree-git-<slug>.sqlite 被独占持有时，syncWorktree 应报忙并拒绝并发 git merge
			const gitLock = wt.worktreeGitLockFile(dir, rebuilt.taskId, paths.teamName);
			const releaseExternalGit = wt.acquireWorktreeLock(gitLock, "exclusive");
			try {
				const busySync = rt.syncWorktree(rebuilt.taskId);
				assert(!busySync.ok && busySync.message.includes("稍后再试"), `并发 git 写锁应拦截同时 sync：${busySync.message}`);
			} finally {
				releaseExternalGit();
			}

			// 3) settleAllWorktrees({ force: true }) 应先释放空闲常驻部长并清掉部门主分支（不报 ProjectBusyError）
			const settledAll = await rt.settleAllWorktrees({ force: true });
			assert(settledAll.ok && !rt.departmentWorktreeOf("eng"), `settleAllWorktrees 应释放驻留部长并清空工作树：${settledAll.message}`);

			// 4) detached HEAD 时 requiresDepartmentIsolation 应返回 false（不再跳过 mainWriter 等待）
			execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: dir });
			assert(!rt.worktrees.requiresDepartmentIsolation("w1", rt.team, "m1"), "detached HEAD 且无部门工作树时 requiresDepartmentIsolation 必须返回 false");
		} finally {
			await rt.stopAndWait();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("P1 回归：项目根自身是 git worktree 时不误判隔离；符号链接仓内写深层不存在子目录不绕过守卫", async () => {
	const { isIsolatedWorktreeDir, managerNeedsReadOnlyBash, checkWorktreeToolCall, MANAGER_ROOT_WRITE_BLOCK_REASON } = await load("rack/worktree-guard.js");
	const baseRepo = freshRepo("wt-p1-proj-is-wt");
	const { dir: linkParent } = freshProject("wt-p1-symlink-parent");
	const externalWorktree = join(linkParent, "user-worktree");
	const symlinkRepo = join(linkParent, "repo-link");
	try {
		// 1) 用户在普通 git worktree 中启动 pi（项目根 .git 是文件指针）：无 worktreeLock 且 cwd === projectRoot 时不得误判已隔离
		execFileSync("git", ["worktree", "add", "-b", "user-feat", externalWorktree, "HEAD"], { cwd: baseRepo });
		assert(!isIsolatedWorktreeDir(externalWorktree, false, externalWorktree), "项目根自身为 git worktree 且未持锁时，不得误判为 steward 隔离目录");
		assert(managerNeedsReadOnlyBash(externalWorktree, false, externalWorktree), "项目根为 git worktree 时未入部门工作树的 manager 仍须套只读 bash 沙箱");
		const blockedInWtProj = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(externalWorktree, "src.ts") } },
			externalWorktree,
			{ isolated: isIsolatedWorktreeDir(externalWorktree, false, externalWorktree), role: "manager" },
		);
		assert(blockedInWtProj?.block === true && blockedInWtProj.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, "项目根为 git worktree 时未入部门工作树的 manager 仍须拦根写");

		// 2) 通过符号链接访问仓库并写入 3 层尚不存在的新子目录：canonicalExistingPath 必须逐级上溯祖先解析 realpath，防止前缀失配绕过
		symlinkSync(baseRepo, symlinkRepo);
		const deepNewFile = join(symlinkRepo, "newA", "newB", "newC", "evil.ts");
		const blockedDeep = checkWorktreeToolCall(
			{ toolName: "write", input: { path: deepNewFile } },
			baseRepo,
			{ isolated: false, role: "manager" },
		);
		assert(blockedDeep?.block === true && blockedDeep.reason === MANAGER_ROOT_WRITE_BLOCK_REASON, `符号链接根仓写深层新目录必须被拦：${JSON.stringify(blockedDeep)}`);
	} finally {
		try {
			execFileSync("git", ["worktree", "remove", "--force", externalWorktree], { cwd: baseRepo });
		} catch {
			// ignore
		}
		rmSync(baseRepo, { recursive: true, force: true });
		rmSync(linkParent, { recursive: true, force: true });
	}
});

await check("分层合并策略：内部部门主分支走三路 no-ff 保基线，根主分支默认 squash 线性单提交（支持自定义 message、--no-ff 与 SQUASH_MSG 冲突识别）", async () => {
	const wt = await load("workflow/worktree.js");
	const { createWorktreeTool } = await load("tools/boss/worktree.js");
	const { parseWorktreeMergeArgs } = await load("extension/commands.js");
	const { ensureDirs } = await load("team/team.js");

	// 1) /steward worktree merge CLI 参数解析
	const parsedCli = parseWorktreeMergeArgs(["t-100", "--no-ff", "-m", '"fix(lock): 修复锁重入"']);
	assert(
		parsedCli.taskId === "t-100" && parsedCli.strategy === "no-ff" && parsedCli.message === "fix(lock): 修复锁重入",
		`CLI 合并参数解析不符：${JSON.stringify(parsedCli)}`,
	);

	const dir = freshRepo("wt-two-tier-merge");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "w2", codename: "阿青", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1", "w2"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		try {
			const deptEnsured = rt.ensureDepartmentWorktree("研发部", { owner: "m1" });
			assert(deptEnsured.ok, `应能创建研发部主分支：${deptEnsured.message}`);
			const deptWt = deptEnsured.record;

			// 2) 两名下属从部门主分支并行切出：w1 提交 2 次合入部门主分支（必须固定走三路 --no-ff，保留双亲祖先），w2 随后合入不丢失公共祖先
			const w1Wt = wt.createWorktree({ root: dir, taskId: "t-sub-1", owner: "w1", department: "研发部", baseDir: deptWt.path, parentTaskId: deptWt.taskId });
			const w2Wt = wt.createWorktree({ root: dir, taskId: "t-sub-2", owner: "w2", department: "研发部", baseDir: deptWt.path, parentTaskId: deptWt.taskId });
			writeFileSync(join(w1Wt.path, "mod-a.ts"), "export const a = 1;\n", "utf8");
			wt.git(w1Wt.path, ["add", "mod-a.ts"], false);
			wt.git(w1Wt.path, ["commit", "-qm", "wip 1"], false);
			writeFileSync(join(w1Wt.path, "mod-a.ts"), "export const a = 2;\n", "utf8"); // 保留未提交改动，交由合并自动快照无需手敲 commit

			const mSub1 = await rt.settleWorktree("t-sub-1", "merge", { targetDir: deptWt.path });
			assert(mSub1.ok, `下属分支合入部门主分支应成功：${mSub1.message}`);
			const deptParents = wt.git(deptWt.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(deptParents.length === 3, `合入部门主分支必须走 --no-ff 三路合并（HEAD 应有 2 个父提交）：${deptParents.join(",")}`);

			writeFileSync(join(w2Wt.path, "mod-b.ts"), "export const b = 10;\n", "utf8");
			const mSub2 = await rt.settleWorktree("t-sub-2", "merge", { targetDir: deptWt.path });
			assert(mSub2.ok, `兄弟分支合入同一部门主分支应无基线断裂：${mSub2.message}`);

			// 3) Boss 将部门主分支合入用户根主分支：默认走 squash，把部门内多次 merge/wip 压缩为 1 条干净的单亲线性提交，支持自定义 message
			const rootBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const bossWtTool = createWorktreeTool(() => rt);
			const bossMerged = await bossWtTool.execute(
				"b-merge-dept",
				{ action: "merge", taskId: deptWt.taskId, message: "feat(core): 交付模块 A 与模块 B" },
				undefined,
				undefined,
				{ cwd: dir },
			);
			assert(!bossMerged.isError, `Boss squash 合入根主分支应成功：${JSON.stringify(bossMerged)}`);
			const rootParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(
				rootParents.length === 2 && rootParents[1] === rootBefore,
				`根主分支默认 squash 必须仅产出 1 条单亲线性提交（父提交直指合并前 HEAD）：${rootParents.join(",")}`,
			);
			const rootSubject = wt.git(dir, ["log", "-1", "--format=%s"]).stdout.trim();
			assert(rootSubject === "feat(core): 交付模块 A 与模块 B", `应使用语义化提交信息：${rootSubject}`);
			assert(
				readFileSync(join(dir, "mod-a.ts"), "utf8").includes("a = 2") &&
					readFileSync(join(dir, "mod-b.ts"), "utf8").includes("b = 10"),
				"两份子任务产物均应完整落地根主分支",
			);

			// 4) 根主分支显式指定 strategy: "no-ff" 时保留三路合并提交；冲突时分别准确识别 SQUASH_MSG (git reset --merge) 与 MERGE_HEAD (git merge --abort)
			const noFfWt = wt.createWorktree({ root: dir, taskId: "t-explicit-noff" });
			writeFileSync(join(noFfWt.path, "noff.txt"), "keep branch topology\n", "utf8");
			const noFfRes = await bossWtTool.execute(
				"b-merge-noff",
				{ action: "merge", taskId: "t-explicit-noff", strategy: "no-ff" },
				undefined,
				undefined,
				{ cwd: dir },
			);
			assert(!noFfRes.isError, `显式 strategy=no-ff 应成功：${JSON.stringify(noFfRes)}`);
			const noFfParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(noFfParents.length === 3, `显式 strategy=no-ff 应产出双亲合并提交：${noFfParents.join(",")}`);

			// 5) Squash 冲突现场识别与按提示 git reset --merge 恢复后可继续操作
			const conflictWt = wt.createWorktree({ root: dir, taskId: "t-squash-conflict" });
			writeFileSync(join(conflictWt.path, "README.md"), "branch side\n", "utf8");
			writeFileSync(join(dir, "README.md"), "root side\n", "utf8");
			wt.git(dir, ["commit", "-qam", "root edit"], false);
			const conflictRes = wt.mergeWorktree(conflictWt);
			assert(
				!conflictRes.ok &&
					conflictRes.reason.includes("SQUASH_MSG") &&
					conflictRes.reason.includes("git reset --merge") &&
					!conflictRes.reason.includes("git merge --abort"),
				`squash 冲突应识别 SQUASH_MSG 并提示 git reset --merge（不得误导 git merge --abort）：${conflictRes.reason}`,
			);
			assert(wt.pendingGitState(dir)?.kind === "squash", `pendingGitState 应识别 squash 冲突现场：${JSON.stringify(wt.pendingGitState(dir))}`);
			wt.git(dir, ["reset", "--merge"], false);
			assert(wt.pendingGitState(dir) === undefined, "执行提示的 git reset --merge 后主目录应恢复干净");
			wt.removeWorktree(conflictWt, { force: true });
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("分层合并策略：嵌套部门目标显式 squash 必须在任何 Git 变更前被拒绝并保住工作树现场", async () => {
	const dir = freshRepo("wt-nested-squash-refusal");
	try {
		const paths = stewardPaths(dir);
		const { ensureDirs } = await load("team/team.js");
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		try {
			const deptEnsured = rt.ensureDepartmentWorktree("研发部", { owner: "m1" });
			assert(deptEnsured.ok, `应能创建研发部主分支：${deptEnsured.message}`);
			const deptWt = deptEnsured.record;
			const subWt = wt.createWorktree({
				root: dir,
				taskId: "t-sub-squash",
				owner: "w1",
				department: "研发部",
				baseDir: deptWt.path,
				parentTaskId: deptWt.taskId,
			});
			writeFileSync(join(subWt.path, "mod-x.ts"), "export const x = 1;\n", "utf8");
			const subHeadBefore = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadBefore = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();

			const res = await rt.settleWorktree("t-sub-squash", "merge", { targetDir: deptWt.path, strategy: "squash" });
			assert(!res.ok, `嵌套部门目标不支持 squash，应拒绝而不是静默降级：${res.message}`);
			assert(
				res.message.includes("no-ff") && res.message.includes("未改动"),
				`拒绝信息应说明固定走 no-ff 且现场未改动：${res.message}`,
			);
			const subHeadAfter = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadAfter = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			assert(subHeadAfter === subHeadBefore, `拒绝前不得快照提交隔离目录：${subHeadBefore} -> ${subHeadAfter}`);
			assert(deptHeadAfter === deptHeadBefore, `拒绝时不得改动部门主分支 HEAD：${deptHeadBefore} -> ${deptHeadAfter}`);
			assert(
				wt.git(subWt.path, ["status", "--porcelain"]).stdout.includes("mod-x.ts"),
				"拒绝后隔离目录的未提交改动必须原样保留",
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("分层合并策略：两级部门闲置驻留时显式 squash 在预检即拒绝，release/重绑均 0，且显式 no-ff 与根默认 squash 语义保持", async () => {
	const { ensureDirs } = await load("team/team.js");
	const { createWorktreeTool } = await load("tools/boss/worktree.js");
	const dir = freshRepo("wt-nested-precheck-idle");
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "e" },
			{ name: "m2", codename: "周舟", role: "manager", department: "c" },
		]);
		team.departments = [
			{ name: "e", manager: "m1", members: ["m1"] },
			{ name: "c", parent: "e", manager: "m2", members: ["m2"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const released = [];
		const bound = [];
		rt.pool.setContext = async () => {};
		rt.pool.say = async () => true;
		rt.pool.rebindRole = async () => {};
		rt.pool.setMemberDir = async (member, targetDir) => {
			bound.push({ member, targetDir });
		};
		rt.pool.releaseMemberDir = async (member) => {
			released.push(member);
			return { confirmed: true };
		};
		try {
			const child = rt.ensureDepartmentWorktree("c");
			assert(child.ok, `子部门主分支应连同父部门懒建：${child.message}`);
			const parent = rt.departmentWorktreeOf("e");
			assert(parent && child.record.parentTaskId === parent.taskId, "子部门主分支应挂在父部门主分支下");
			await rt.bindMemberWorktree("m1", parent);
			await rt.bindMemberWorktree("m2", child.record);
			assert(
				rt.tracker.get("m1")?.state !== "running" && rt.tracker.get("m2")?.state !== "running",
				"前置：两级部长应处于闲置驻留（无在途任务）",
			);
			released.length = 0;
			bound.length = 0;

			writeFileSync(join(child.record.path, "child.txt"), "child\n", "utf8");
			const childHeadBefore = wt.git(child.record.path, ["rev-parse", "HEAD"]).stdout.trim();
			const bossTool = createWorktreeTool(() => rt);
			const rejected = await bossTool.execute(
				"b-nested-squash-idle",
				{ action: "merge", taskId: child.record.taskId, strategy: "squash" },
				undefined,
				undefined,
				{ cwd: dir },
			);
			assert(
				rejected.isError && rejected.content[0].text.includes("no-ff") && rejected.content[0].text.includes("未改动"),
				`嵌套 squash 应在只读预检拒绝：${rejected.content[0].text}`,
			);
			assert(
				released.length === 0 && bound.length === 0,
				`拒绝时 release-dir 与重绑都必须为 0：${JSON.stringify({ released, bound })}`,
			);
			assert(
				existsSync(child.record.path) && rt.worktrees.boundDirOf("m2") === child.record.path,
				"拒绝后子部门目录与闲置驻留必须原样保留",
			);
			assert(wt.git(child.record.path, ["rev-parse", "HEAD"]).stdout.trim() === childHeadBefore, "拒绝前不得产生快照提交");

			// 显式 no-ff 仍照常合入父部门主分支（嵌套固定三路合并）
			const merged = await bossTool.execute(
				"b-nested-noff-idle",
				{ action: "merge", taskId: child.record.taskId, strategy: "no-ff" },
				undefined,
				undefined,
				{ cwd: dir },
			);
			assert(!merged.isError, `显式 no-ff 合入上级部门应成功：${merged.content[0].text}`);
			const parentParents = wt.git(parent.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(
				parentParents.length === 3 && readFileSync(join(parent.path, "child.txt"), "utf8").trim() === "child",
				`嵌套显式 no-ff 应产出双亲提交并落地产物：${parentParents.join(",")}`,
			);

			// 根主分支默认仍为 squash 线性单提交
			const rootBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const rootMerged = await bossTool.execute("b-root-default-squash", { action: "merge", taskId: parent.taskId }, undefined, undefined, { cwd: dir });
			assert(!rootMerged.isError, `根默认 squash 应成功：${rootMerged.content[0].text}`);
			const rootParents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(
				rootParents.length === 2 && rootParents[1] === rootBefore,
				`根默认 squash 必须保留单亲线性提交：${rootParents.join(",")}`,
			);
			assert(readFileSync(join(dir, "child.txt"), "utf8").trim() === "child", "子部门产物应随父部门合入根主分支");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("分层合并策略：runtime 入口按 canonical 目标判定——root 别名补默认提交名/map 刷新、主目录写者互斥、显式 target 生效、无效策略零写入", async () => {
	const dir = freshRepo("wt-runtime-merge-target");
	let rt;
	try {
		const paths = stewardPaths(dir);
		const { ensureDirs } = await load("team/team.js");
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);
		// map.md 骨架需要仓库里有可收集的源文件。
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n", "utf8");
		wt.git(dir, ["add", "-A"]);
		wt.git(dir, ["commit", "-q", "-m", "seed"]);

		rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		const patchParentPath = (taskId, parentPath) => {
			const indexFile = join(paths.root, "worktree-index", `${taskId}.json`);
			const raw = JSON.parse(readFileSync(indexFile, "utf8"));
			writeFileSync(indexFile, JSON.stringify({ ...raw, parentPath }, null, 2), "utf8");
		};
		try {
			// 1) 旧记录 parentPath 写成根别名：canonical 后仍属根目标 → 默认 squash、默认提交名、map.md 刷新都要走到。
			const aliasWt = wt.createWorktree({ root: dir, taskId: "t-alias-root" });
			patchParentPath("t-alias-root", `${dir}//`);
			// 任务标题让 runtime 的默认提交名可被区分（底层兜底只会写 `steward: <taskId>`）。
			const history = await load("workflow/task-history.js");
			const at = Date.now();
			history.appendTaskHistory(paths, {
				version: 1,
				taskId: "t-alias-root",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "阿岩",
				department: "研发部",
				title: "feat: 别名根合并",
				text: "feat: 别名根合并",
				outcome: "done",
				createdAt: at,
				finishedAt: at,
				durationMs: 0,
				closedBy: "boss",
				closedByLabel: "boss",
			});
			writeFileSync(join(aliasWt.path, "alias-change.ts"), "export const alias = 1;\n", "utf8");
			const rootHeadBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const mergedRoot = rt.mergeWorktree("t-alias-root");
			assert(mergedRoot.ok, `根别名应能正常合并：${mergedRoot.message}`);
			const parents = wt.git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(parents.length === 2, `根别名默认策略必须是 squash 单亲提交：${parents.join(" ")}`);
			assert(
				wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim() === "feat: 别名根合并 (t-alias-root)",
				`根别名合并必须走 runtime 默认提交名（任务标题），不得因 parentPath 非空而跳过：${wt.git(dir, ["log", "-1", "--pretty=%s"]).stdout.trim()}`,
			);
			assert(existsSync(join(paths.root, "map.md")), "根目标合并成功后必须刷新 map.md");
			assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim() !== rootHeadBefore, "根主分支应前进");

			// 2) 同一 canonical 判定用于主目录写者互斥：根别名不得被当成嵌套而放过并发合并。
			const mutexWt = wt.createWorktree({ root: dir, taskId: "t-alias-mutex" });
			patchParentPath("t-alias-mutex", `${dir}//`);
			writeFileSync(join(mutexWt.path, "mutex-change.ts"), "export const mutex = 1;\n", "utf8");
			const mutexHeadBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			rt.mainWriterMember = "w1";
			const refused = rt.mergeWorktree("t-alias-mutex");
			assert(!refused.ok && refused.message.includes("禁止并发合并"), `根别名应受主目录写者互斥约束：${refused.message}`);
			assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim() === mutexHeadBefore, "被拒时根主分支不得前进");
			assert(existsSync(mutexWt.path), "被拒时隔离目录必须保留");
			rt.mainWriterMember = undefined;

			// 3) 真嵌套 + 无效策略：runtime 入口在任何 git/目录变更前拒绝，零写入。
			const deptEnsured = rt.ensureDepartmentWorktree("研发部", { owner: "m1" });
			assert(deptEnsured.ok, `应能创建部门主分支：${deptEnsured.message}`);
			const deptWt = deptEnsured.record;
			const subWt = wt.createWorktree({
				root: dir,
				taskId: "t-sub-explicit",
				owner: "w1",
				department: "研发部",
				baseDir: deptWt.path,
				parentTaskId: deptWt.taskId,
			});
			writeFileSync(join(subWt.path, "sub-change.ts"), "export const sub = 1;\n", "utf8");
			const subHeadBefore = wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const deptHeadBefore = wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim();
			const invalidStrategy = rt.mergeWorktree("t-sub-explicit", { strategy: "squash" });
			assert(!invalidStrategy.ok && invalidStrategy.message.includes("no-ff"), `嵌套 squash 应在入口即拒绝：${invalidStrategy.message}`);
			assert(wt.git(subWt.path, ["rev-parse", "HEAD"]).stdout.trim() === subHeadBefore, "无效策略不得快照提交隔离目录");
			assert(wt.git(deptWt.path, ["rev-parse", "HEAD"]).stdout.trim() === deptHeadBefore, "无效策略不得改动部门主分支");

			// 4) 显式 target 生效：合并进传入的部门目录（三路 no-ff），根主分支不动。
			const rootBeforeExplicit = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const explicitMerge = rt.mergeWorktree("t-sub-explicit", { targetDir: deptWt.path });
			assert(explicitMerge.ok, `显式 target 应合入部门主分支：${explicitMerge.message}`);
			const deptParents = wt.git(deptWt.path, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(/\s+/);
			assert(deptParents.length === 3, `真嵌套必须三路 no-ff 保基线：${deptParents.join(" ")}`);
			assert(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim() === rootBeforeExplicit, "显式 target 合并不得改动根主分支");

			// 5) 无记录直接明说没有隔离 checkout，不再走旧分类兜底。
			const missing = rt.mergeWorktree("t-no-such-worktree");
			assert(!missing.ok && missing.message.includes("没有隔离 checkout"), `无记录应明确报错：${missing.message}`);
		} finally {
			rt.stop();
		}
	} finally {
		rt?.stop?.();
		rmSync(dir, { recursive: true, force: true });
	}
});

/** 记一份「团队 + 部门」最小现场，供本轮新增的幂等/驻留/恢复用例复用。 */
async function deptFixture(dir, tag) {
	const { ensureDirs } = await load("team/team.js");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
	]);
	team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	return { paths, team, rt, tag };
}

const deptIndexFile = (paths, wt, taskId = wt.departmentWorktreeId("研发部")) => join(paths.root, "worktree-index", `${taskId}.json`);

await check("dept-lazy-create：索引丢失（等同并发落败现场）时已就绪的部门主分支必须按 created:false 幂等返回", async () => {
	const dir = freshRepo("wt-dept-idempotent");
	const fixture = await deptFixture(dir, "dept-idempotent");
	const { paths, rt } = fixture;
	try {
		const first = rt.ensureDepartmentWorktree("研发部");
		assert(first.ok && first.created === true, `首次懒建应成功：${first.message}`);
		const indexFile = deptIndexFile(paths, wt);
		assert(existsSync(indexFile), `部门主分支索引应落盘：${indexFile}`);
		// 索引丢失 = 并发落败方最常看到的现场（赢家还没把登记写盘 / 索引被清理）；部门树是幂等资源，不能报失败。
		rmSync(indexFile, { force: true });
		const again = rt.ensureDepartmentWorktree("研发部");
		assert(again.ok === true, `索引丢失后再次懒建必须幂等成功，不得报「已有待验收 worktree」：${again.message}`);
		assert(again.created === false, `已存在的部门主分支不得重复创建：${JSON.stringify(again)}`);
		assert(again.record?.path === first.record.path && existsSync(again.record.path), `必须复用原部门工作树：${again.record?.path}`);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("dept-lazy-create：并发懒建落败方按就绪返回（两个前台同时 ensure 都 ok）", async () => {
	const dir = freshRepo("wt-dept-concurrent");
	const fixture = await deptFixture(dir, "dept-concurrent");
	const { rt } = fixture;
	try {
		const script = `import { StewardRuntime } from ${JSON.stringify(pathToFileURL(join(buildDir, "workflow/runtime.js")).href)}; const [dir, tag] = process.argv.slice(1); const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }); rt.pool.setMemberDir = async () => {}; rt.pool.releaseMemberDir = async () => ({ confirmed: true }); try { const r = rt.ensureDepartmentWorktree("研发部"); process.stdout.write(JSON.stringify({ ok: r.ok, created: r.created, path: r.record?.path, message: r.message })); } catch (error) { process.stdout.write(JSON.stringify({ ok: false, message: error.message })); }`;
		const run = () =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, "x"], { stdio: ["ignore", "pipe", "pipe"] });
				let out = "";
				child.stdout.on("data", (chunk) => {
					out += chunk;
				});
				child.on("error", reject);
				child.on("close", () => {
					try {
						resolve(JSON.parse(out.trim()));
					} catch {
						reject(new Error(`子进程输出不是 JSON：${out}`));
					}
				});
			});
		const results = await Promise.all([run(), run()]);
		assert(results.every((result) => result.ok === true), `两个前台同时懒建部门主分支都应成功（幂等）：${JSON.stringify(results)}`);
		assert(results.filter((result) => result.created === true).length <= 1, `最多一个进程报告新建：${JSON.stringify(results)}`);
		assert(results.every((result) => result.path === results[0].path), `两个进程必须指向同一部门工作树：${JSON.stringify(results)}`);
		const listed = rt.worktreeList().filter((record) => record.taskId === wt.departmentWorktreeId("研发部"));
		assert(listed.length === 1, `部门主分支只应有一条记录：${listed.map((record) => record.taskId).join(",")}`);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("adopt：索引丢失后仍须恢复部门身份（kind=department），不得退化成普通任务树", async () => {
	const dir = freshRepo("wt-adopt-kind");
	const fixture = await deptFixture(dir, "adopt-kind");
	const { paths, rt } = fixture;
	try {
		const ensured = rt.ensureDepartmentWorktree("研发部");
		assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
		const deptId = ensured.record.taskId;
		rmSync(deptIndexFile(paths, wt, deptId), { force: true });
		const loaded = wt.loadWorktrees(dir).find((record) => record.taskId === deptId);
		assert(loaded !== undefined, "索引丢失后仍应靠 git/扫盘找回部门工作树");
		assert(wt.isDepartmentWorktree(loaded), `索引丢失后不得丢掉部门身份：${JSON.stringify(loaded)}`);
		assert(rt.departmentWorktreeOf("研发部")?.path === ensured.record.path, "部门树查找必须仍能命中（否则派活会重复建树）");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("dependents-guard：索引丢失的下级（基线未知）存在时，部门主分支不得被丢弃", async () => {
	const dir = freshRepo("wt-dept-unknown-child");
	const fixture = await deptFixture(dir, "unknown-child");
	const { paths, rt } = fixture;
	try {
		const ensured = rt.ensureDepartmentWorktree("研发部");
		assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
		const deptWt = ensured.record;
		const iso = rt.worktrees.isolateFor("t-child", "w1", rt.team, { isolation: true, repo: dir, reason: "test" }, undefined, "m1");
		assert(iso.isolation && iso.record.parentTaskId === deptWt.taskId, `子任务应挂在部门主分支下：${JSON.stringify(iso)}`);
		writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
		execFileSync("git", ["add", "child.txt"], { cwd: iso.record.path });
		execFileSync("git", ["commit", "-q", "-m", "child work"], { cwd: iso.record.path });
		await rt.worktrees.releaseWorktree("w1");
		// 索引丢失：下级记录剩下的信息无法证明「它碰巧不是该部门的下级」。
		rmSync(join(paths.root, "worktree-index", "t-child.json"), { force: true });
		assert(rt.worktrees.dependentWorktrees(deptWt.taskId).length === 0, "索引丢失后依赖关系本就不可见（这是缺陷的成因）");
		const dropped = rt.discardWorktree(deptWt.taskId);
		assert(dropped.ok === false, `基线未知的下级仍在时，部门主分支绝不能被丢弃：${dropped.message}`);
		assert(dropped.message.includes("基线") && dropped.message.includes("t-child"), `拒绝文案必须点名基线未知的下级：${dropped.message}`);
		assert(existsSync(deptWt.path) && rt.worktreeOf("t-child"), "父子现场都应原样保留");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("drop-refusal：基线未知时文案不得谎称「仍有未合入有效内容」", async () => {
	const dir = freshRepo("wt-drop-unknown-baseline");
	const fixture = await deptFixture(dir, "drop-unknown-baseline");
	const { paths, rt } = fixture;
	try {
		const ensured = rt.ensureDepartmentWorktree("研发部");
		assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
		const deptWt = ensured.record;
		writeFileSync(join(deptWt.path, "mgr.txt"), "mgr\n", "utf8");
		execFileSync("git", ["add", "mgr.txt"], { cwd: deptWt.path });
		execFileSync("git", ["commit", "-q", "-m", "mgr work"], { cwd: deptWt.path });
		rmSync(deptIndexFile(paths, wt, deptWt.taskId), { force: true });
		const dropped = rt.discardWorktree(deptWt.taskId);
		assert(dropped.ok === false, `缺基线记录时必须拒绝丢弃：${dropped.message}`);
		assert(dropped.message.includes("缺少基线记录"), `拒绝文案必须点明缺基线：${dropped.message}`);
		assert(!dropped.message.includes("仍有未合入有效内容"), `不得把「无法判定」说成「有未合入内容」：${dropped.message}`);
		assert(existsSync(deptWt.path), "被拒时现场必须保留");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("dept-settle：零提交 squash 保留现场时不得静默释放驻留部长", async () => {
	const dir = freshRepo("wt-dept-zero-commit");
	const fixture = await deptFixture(dir, "dept-zero-commit");
	const { rt } = fixture;
	try {
		const ensured = rt.ensureDepartmentWorktree("研发部", rt.team, { owner: "m1" });
		assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
		const deptWt = ensured.record;
		const bound = await rt.worktrees.bindMemberWorktree("m1", deptWt);
		assert(bound === undefined && rt.worktrees.isBound("m1"), `部长应驻留在部门主分支：${bound}`);
		// 部门分支与根各留一条内容等价的空提交：squash 无差异 → 不产出新提交 → 现场（目录与分支）必须保留。
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "root empty"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "dept empty"], { cwd: deptWt.path });
		const merged = await rt.worktrees.settleWorktree(deptWt.taskId, "merge", () => rt.mergeWorktree(deptWt.taskId), {
			isMemberActive: () => false,
		});
		assert(merged.ok, `零提交 squash 应保留现场并返回成功：${merged.message}`);
		assert(existsSync(deptWt.path), `零提交 squash 必须保留工作树目录：${merged.message}`);
		assert(rt.worktrees.isBound("m1"), `现场仍在时部长必须重新驻留，不得被静默挪回主目录：${merged.message}`);
		assert(merged.message.includes("重新绑定"), `回执必须交代驻留成员的归属：${merged.message}`);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
await check("dept-settle：批量丢弃跳过仍有成员驻留的目录并给出可读文案", async () => {
	const dir = freshRepo("wt-dept-batch-resident");
	const fixture = await deptFixture(dir, "dept-batch-resident");
	const { rt } = fixture;
	try {
		const ensured = rt.ensureDepartmentWorktree("研发部", rt.team, { owner: "m1" });
		assert(ensured.ok, `应能懒建部门主分支：${ensured.message}`);
		const deptWt = ensured.record;
		const bound = await rt.worktrees.bindMemberWorktree("m1", deptWt);
		assert(bound === undefined && rt.worktrees.isBound("m1"), `部长应驻留在部门主分支：${bound}`);
		const all = rt.discardAllWorktrees();
		assert(all.ok === false && all.failed.length === 1, `驻留中的目录不得被批量清理：${all.message}`);
		assert(all.failed[0].includes("驻留") && all.failed[0].includes("m1"), `跳过文案必须点明驻留成员而不是忙碌错误：${all.failed[0]}`);
		assert(existsSync(deptWt.path) && rt.worktrees.isBound("m1"), "驻留现场与绑定都必须原样保留");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
