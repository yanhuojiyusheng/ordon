import { expect, it } from "vitest";
import * as departmentModule from "../../src/team/department.js";
import * as handoverModule from "../../src/workflow/handover.js";
import { freshProject } from "../helpers/fixture.js";

import { readFileSync, rmSync, writeFileSync } from "node:fs";
const { assertDepartmentName } = departmentModule;
const { handoverFile, loadHandover, push, readHandover, backlog, vacate, departmentOfVacated } = handoverModule;

/**
 * Why these 13 names: they are all keys already present on `Object.prototype`, and department names from the handover book and sessions get
 * used as dictionary keys. On a plain `{}` the assignment `box["__proto__"] = x` changes the prototype (silently failing).
 * `box["constructor"]` yields an inherited function, so `found.items.push(...)` throws outright
 * `TypeError: Cannot read properties of undefined (reading 'push')`。
 *
 * Two lines are guarded here: the entry point (`assertDepartmentName`) keeps such names out of new departments, and the storage layer
 * (`handover.ts`'s dictionary) switches to a null prototype plus `Object.hasOwn`, so department names of this kind already on disk stay readable and writable.
 */
const PROTO_KEYS = [
	"__proto__",
	"prototype",
	"constructor",
	"toString",
	"toLocaleString",
	"valueOf",
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
];

// ---------------------------------------------------------------- (1) entry point blocks
it("部门名原型键①：assertDepartmentName 对 13 个原型键逐个抛安全错误，不冒内部 TypeError", async () => {
	for (const key of PROTO_KEYS) {
		let thrown: unknown;
		try {
			assertDepartmentName(key);
		} catch (error) {
			thrown = error;
		}
		expect(thrown, `「${key}」应当被入口挡住，实际被原样放行（这会一路炸到交接簿的 items.push）`).toBeTruthy();
		const thrownMessage = thrown instanceof Error ? thrown.message : String(thrown);
		expect(thrownMessage.includes("prototype"), `「${key}」的错误文案要明确说是原型上的键，实际：${thrownMessage}`).toBeTruthy();
		expect(!thrownMessage.includes("Cannot read properties"), `「${key}」冒出了内部 TypeError，用户看不懂：${thrownMessage}`).toBeTruthy();
		console.log(`  ① ${key} → ${thrownMessage}`);
	}
	// Positive: legitimate department names (including the direct-report marker and Chinese department names) must not be blocked by mistake.
	for (const ok of ["docs", "@boss", "boss", "修复部"]) {
		expect(assertDepartmentName(ok), `合法部门名「${ok}」被判非法`).toBe(ok);
	}
	console.log("  ① 合法名 docs/@boss/boss/修复部 全部放行");
});

// ---------------------------------------------------------------- (2) write/read paths do not blow up
it("部门名原型键②：13 个原型键的 push/read/backlog/vacate 全程不抛内部错误且落进自有属性", async () => {
	for (const key of PROTO_KEYS) {
		const tag = key.replace(/[^A-Za-z0-9_]/g, "_");
		const project = freshProject(`deptkey-${tag}`);
		try {
			const text = `给「${key}」部门的一条汇报`;
			const pushed = push(project.paths, key, { kind: "report", from: "w1", to: "m1", text });
			expect(pushed?.text, `push 到「${key}」应成功并返回条目，实际 ${JSON.stringify(pushed)}`).toBe(text);

			// The read path never throws.
			const read = readHandover(project.paths, key);
			expect(read.length, `readHandover「${key}」应读到 1 条，实际 ${read.length}`).toBe(1);
			const rows = backlog(project.paths);
			expect(rows.length, `backlog 应列出 1 个部门，实际 ${JSON.stringify(rows)}`).toBe(1);
			expect(rows[0]?.department === key && rows[0]?.count === 1, `backlog 条数/部门名不对：${JSON.stringify(rows[0])}`).toBeTruthy();

			// vacate must write the manager into vacated (a plain object is pierced for the prototype key manager).
			vacate(project.paths, key, "m1");
			const after = backlog(project.paths);
			expect(after[0]?.vacated.includes("m1"), `vacate 后「${key}」应记着 m1 离任：${JSON.stringify(after[0])}`).toBeTruthy();
			expect(departmentOfVacated(loadHandover(project.paths), "m1"), "departmentOfVacated 应能找到这个部门").toBe(key);

			// The manager name itself may also be a prototype key (historical data or abnormal input): `vacate`'s entry checks the character set first, so what it throws must be safe copy.
			// Never force it with `vacated["__proto__"] = at`: on a plain object that changes the prototype (a silent fake success, lost on restart).
			let vacateErr: unknown;
			try {
				vacate(project.paths, key, "__proto__");
			} catch (error) {
				vacateErr = error;
			}
			expect(vacateErr, `部长名「__proto__」应被入口挡住（否则它会被当字典键写进 vacated）`).toBeTruthy();
			const vacateMessage = vacateErr instanceof Error ? vacateErr.message : String(vacateErr);
			expect(vacateMessage.includes("invalid handover key") || vacateMessage.includes("原型"), `挡部长名的文案必须安全明确，实际：${vacateMessage}`).toBeTruthy();
			expect(!vacateMessage.includes("Cannot read properties"), `冒出了内部 TypeError：${vacateMessage}`).toBeTruthy();

			// The persisted shape must use own keys — otherwise "written successfully" only changed the prototype and is lost on restart.
			const raw = JSON.parse(readFileSync(handoverFile(project.paths), "utf8"));
			expect(Object.hasOwn(raw.departments, key), `handover.json 里「${key}」应是自有键，实际键集 ${Object.keys(raw.departments)}`).toBeTruthy();
			expect(Object.hasOwn(raw.departments[key].vacated, "m1"), `「${key}」的 vacated 里 m1 应是自有键`).toBeTruthy();
			console.log(`  ② ${key} → items=1 vacated=[m1] 自有键=true`);
		} finally {
			rmSync(project.dir, { recursive: true, force: true });
		}
	}
});

// ---------------------------------------------------------------- (3) legitimate old data stays readable
it("部门名原型键③：盘上历史数据已有 __proto__/constructor 部门，必须原样可读、可续写、不删", async () => {
	const project = freshProject("deptkey-legacy");
	try {
		// Hand-written JSON text: a `__proto__` inside an object literal sets the prototype and cannot express an own key, so only raw text works.
		const legacy = [
			"{",
			'  "version": 1,',
			'  "departments": {',
			'    "__proto__": {',
			'      "vacated": { "m1": 1234 },',
			'      "items": [{ "id": "legacy-1", "kind": "report", "from": "w1", "to": "m1", "text": "旧数据里的第一条", "at": 11 }]',
			"    },",
			'    "constructor": {',
			'      "vacated": {},',
			'      "items": [{ "id": "legacy-2", "kind": "receipt", "from": "w2", "to": "m1", "text": "旧数据的第二条", "at": 22 }]',
			"    }",
			"  }",
			"}",
			"",
		].join("\n");
		writeFileSync(handoverFile(project.paths), legacy, "utf8");

		// Reading: must not throw, must not treat this as corruption, and must not treat these old entries as missing.
		const book = loadHandover(project.paths);
		expect(readHandover(project.paths, "__proto__").length, "readHandover 应列出 __proto__ 部门的 1 条旧消息").toBe(1);
		expect(readHandover(project.paths, "constructor").length, "readHandover 应列出 constructor 部门的 1 条旧消息").toBe(1);
		const rows = backlog(project.paths);
		const protoRow = rows.find((row) => row.department === "__proto__");
		const ctorRow = rows.find((row) => row.department === "constructor");
		expect(protoRow && protoRow.count === 1 && protoRow.vacated.includes("m1"), `backlog 里 __proto__ 的条数/离任记录不对：${JSON.stringify(protoRow)}`).toBeTruthy();
		expect(ctorRow && ctorRow.count === 1, `backlog 里 constructor 的条数不对：${JSON.stringify(ctorRow)}`).toBeTruthy();
		// It must also be structurally right: the holder must have a null prototype and these two departments must be own keys.
		expect(Object.getPrototypeOf(book.departments), "交接簿的 departments 必须是 null 原型，否则原型键会被原型链击穿").toBe(null);
		expect(Object.hasOwn(book.departments, "__proto__"), "历史数据里的 __proto__ 部门应当被原样读成自有键").toBeTruthy();
		expect(Object.hasOwn(book.departments, "constructor"), "历史数据里的 constructor 部门应当被原样读成自有键").toBeTruthy();

		// Writing: add one more entry to the old department without losing either of the two old ones.
		const added = push(project.paths, "__proto__", { kind: "report", from: "w3", to: "m1", text: "新加的一条" });
		expect(added, "往历史数据里的 __proto__ 部门 push 应当成功").toBeTruthy();
		expect(readHandover(project.paths, "__proto__").length, "push 后 __proto__ 部门应有 2 条").toBe(2);

		const after = JSON.parse(readFileSync(handoverFile(project.paths), "utf8"));
		expect(Object.hasOwn(after.departments, "__proto__") && Object.hasOwn(after.departments, "constructor"), "写回后两个历史部门都要在").toBeTruthy();
		expect(after.departments["__proto__"].items.length, `写回后 __proto__ 应有 2 条，实际 ${after.departments["__proto__"].items.length}`).toBe(2);
		expect(after.departments.constructor.items.length, "写回后 constructor 的旧消息不能被顺手删掉").toBe(1);
		expect(after.departments["__proto__"].items.some((item: { id?: string }) => item.id === "legacy-1"), "写回后 __proto__ 里的旧消息 legacy-1 不能被删").toBeTruthy();
		console.log(`  ③ 旧数据 __proto__ items=${after.departments["__proto__"].items.length} constructor items=${after.departments.constructor.items.length} 原样保留=true`);
	} finally {
		rmSync(project.dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- (4) positive control
it("部门名原型键④：@boss/boss/normal/docs 四个正常部门名不回归（push 落盘 + backlog 读回）", async () => {
	for (const department of ["@boss", "boss", "normal", "docs"]) {
		const project = freshProject(`deptkey-ok-${department.replace(/[^A-Za-z0-9_]/g, "_")}`);
		try {
			const text = `${department} 的回执`;
			const pushed = push(project.paths, department, { kind: "receipt", from: "w1", to: "m1", taskId: "t-1", text });
			expect(pushed?.text, `push 到「${department}」应成功`).toBe(text);
			const rows = backlog(project.paths);
			expect(rows.length === 1 && rows[0]?.department === department && rows[0]?.count === 1, `backlog「${department}」条数不对：${JSON.stringify(rows)}`).toBeTruthy();
			expect(readHandover(project.paths, department).length, `readHandover「${department}」应读到 1 条`).toBe(1);
			expect(assertDepartmentName(department), `「${department}」是合法部门名，不该被入口挡住`).toBe(department);
			console.log(`  ④ ${department} → push/backlog/readHandover 正常`);
		} finally {
			rmSync(project.dir, { recursive: true, force: true });
		}
	}
});
