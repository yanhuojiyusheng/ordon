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
it("Department-name prototype keys 1: assertDepartmentName throws a safe error for each of the 13 prototype keys, never an internal TypeError", async () => {
	for (const key of PROTO_KEYS) {
		let thrown: unknown;
		try {
			assertDepartmentName(key);
		} catch (error) {
			thrown = error;
		}
		expect(thrown, `"${key}" should be rejected at the entry point, but it was passed through (this would blow up later in the handover book's items.push)`).toBeTruthy();
		const thrownMessage = thrown instanceof Error ? thrown.message : String(thrown);
		expect(thrownMessage.includes("prototype"), `the error for "${key}" must clearly say it is a prototype key, got: ${thrownMessage}`).toBeTruthy();
		expect(!thrownMessage.includes("Cannot read properties"), `"${key}" leaked an internal TypeError that users cannot understand: ${thrownMessage}`).toBeTruthy();
		console.log(`  ① ${key} → ${thrownMessage}`);
	}
	// Positive: legitimate department names (including the direct-report marker and Chinese department names) must not be blocked by mistake.
	for (const ok of ["docs", "@boss", "boss", "fix"]) {
		expect(assertDepartmentName(ok), `legal department name "${ok}" was judged illegal`).toBe(ok);
	}
	console.log("  1. legal names docs/@boss/boss/fix all accepted");
});

// ---------------------------------------------------------------- (2) write/read paths do not blow up
it("Department-name prototype keys 2: push/read/backlog/vacate over the 13 prototype keys never throw internal errors and land on own properties", async () => {
	for (const key of PROTO_KEYS) {
		const tag = key.replace(/[^A-Za-z0-9_]/g, "_");
		const project = freshProject(`deptkey-${tag}`);
		try {
			const text = `a report for the "${key}" department`;
			const pushed = push(project.paths, key, { kind: "report", from: "w1", to: "m1", text });
			expect(pushed?.text, `push to "${key}" should succeed and return the entry, got ${JSON.stringify(pushed)}`).toBe(text);

			// The read path never throws.
			const read = readHandover(project.paths, key);
			expect(read.length, `readHandover for "${key}" should read 1 entry, got ${read.length}`).toBe(1);
			const rows = backlog(project.paths);
			expect(rows.length, `backlog should list 1 department, got ${JSON.stringify(rows)}`).toBe(1);
			expect(rows[0]?.department === key && rows[0]?.count === 1, `backlog count or department name is wrong: ${JSON.stringify(rows[0])}`).toBeTruthy();

			// vacate must write the manager into vacated (a plain object is pierced for the prototype key manager).
			vacate(project.paths, key, "m1");
			const after = backlog(project.paths);
			expect(after[0]?.vacated.includes("m1"), `after vacate, "${key}" should record that m1 left: ${JSON.stringify(after[0])}`).toBeTruthy();
			expect(departmentOfVacated(loadHandover(project.paths), "m1"), "departmentOfVacated should find this department").toBe(key);

			// The manager name itself may also be a prototype key (historical data or abnormal input): `vacate`'s entry checks the character set first, so what it throws must be safe copy.
			// Never force it with `vacated["__proto__"] = at`: on a plain object that changes the prototype (a silent fake success, lost on restart).
			let vacateErr: unknown;
			try {
				vacate(project.paths, key, "__proto__");
			} catch (error) {
				vacateErr = error;
			}
			expect(vacateErr, `the manager name "__proto__" should be rejected at the entry point (otherwise it would be written into vacated as a dictionary key)`).toBeTruthy();
			const vacateMessage = vacateErr instanceof Error ? vacateErr.message : String(vacateErr);
			expect(vacateMessage.includes("invalid handover key") || vacateMessage.includes("prototype"), `the rejection message for the manager name must be safe and explicit, got: ${vacateMessage}`).toBeTruthy();
			expect(!vacateMessage.includes("Cannot read properties"), `leaked an internal TypeError: ${vacateMessage}`).toBeTruthy();

			// The persisted shape must use own keys — otherwise "written successfully" only changed the prototype and is lost on restart.
			const raw = JSON.parse(readFileSync(handoverFile(project.paths), "utf8"));
			expect(Object.hasOwn(raw.departments, key), `"${key}" should be an own key in handover.json, actual keys ${Object.keys(raw.departments)}`).toBeTruthy();
			expect(Object.hasOwn(raw.departments[key].vacated, "m1"), `m1 should be an own key in the vacated map of "${key}"`).toBeTruthy();
			console.log(`  2. ${key} -> items=1 vacated=[m1] own-key=true`);
		} finally {
			rmSync(project.dir, { recursive: true, force: true });
		}
	}
});

// ---------------------------------------------------------------- (3) legitimate old data stays readable
it("Department-name prototype keys 3: legacy on-disk data with __proto__/constructor departments must stay readable, appendable and never deleted", async () => {
	const project = freshProject("deptkey-legacy");
	try {
		// Hand-written JSON text: a `__proto__` inside an object literal sets the prototype and cannot express an own key, so only raw text works.
		const legacy = [
			"{",
			'  "version": 1,',
			'  "departments": {',
			'    "__proto__": {',
			'      "vacated": { "m1": 1234 },',
			'      "items": [{ "id": "legacy-1", "kind": "report", "from": "w1", "to": "m1", "text": "first legacy record", "at": 11 }]',
			"    },",
			'    "constructor": {',
			'      "vacated": {},',
			'      "items": [{ "id": "legacy-2", "kind": "receipt", "from": "w2", "to": "m1", "text": "second legacy record", "at": 22 }]',
			"    }",
			"  }",
			"}",
			"",
		].join("\n");
		writeFileSync(handoverFile(project.paths), legacy, "utf8");

		// Reading: must not throw, must not treat this as corruption, and must not treat these old entries as missing.
		const book = loadHandover(project.paths);
		expect(readHandover(project.paths, "__proto__").length, "readHandover should list the single legacy message of the __proto__ department").toBe(1);
		expect(readHandover(project.paths, "constructor").length, "readHandover should list the single legacy message of the constructor department").toBe(1);
		const rows = backlog(project.paths);
		const protoRow = rows.find((row) => row.department === "__proto__");
		const ctorRow = rows.find((row) => row.department === "constructor");
		expect(protoRow && protoRow.count === 1 && protoRow.vacated.includes("m1"), `backlog count or vacated record for __proto__ is wrong: ${JSON.stringify(protoRow)}`).toBeTruthy();
		expect(ctorRow && ctorRow.count === 1, `backlog count for constructor is wrong: ${JSON.stringify(ctorRow)}`).toBeTruthy();
		// It must also be structurally right: the holder must have a null prototype and these two departments must be own keys.
		expect(Object.getPrototypeOf(book.departments), "the handover book's departments must have a null prototype, otherwise prototype keys leak through the prototype chain").toBe(null);
		expect(Object.hasOwn(book.departments, "__proto__"), "the legacy __proto__ department should be read as an own key").toBeTruthy();
		expect(Object.hasOwn(book.departments, "constructor"), "the legacy constructor department should be read as an own key").toBeTruthy();

		// Writing: add one more entry to the old department without losing either of the two old ones.
		const added = push(project.paths, "__proto__", { kind: "report", from: "w3", to: "m1", text: "a newly added record" });
		expect(added, "push to the legacy __proto__ department should succeed").toBeTruthy();
		expect(readHandover(project.paths, "__proto__").length, "after push the __proto__ department should have 2 records").toBe(2);

		const after = JSON.parse(readFileSync(handoverFile(project.paths), "utf8"));
		expect(Object.hasOwn(after.departments, "__proto__") && Object.hasOwn(after.departments, "constructor"), "both legacy departments must still exist after writing back").toBeTruthy();
		expect(after.departments["__proto__"].items.length, `after write-back __proto__ should have 2 records, got ${after.departments["__proto__"].items.length}`).toBe(2);
		expect(after.departments.constructor.items.length, "write-back must not silently delete the legacy constructor message").toBe(1);
		expect(after.departments["__proto__"].items.some((item: { id?: string }) => item.id === "legacy-1"), "write-back must not delete the legacy message legacy-1 from __proto__").toBeTruthy();
		console.log(`  3. legacy __proto__ items=${after.departments["__proto__"].items.length} constructor items=${after.departments.constructor.items.length} preserved=true`);
	} finally {
		rmSync(project.dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- (4) positive control
it("Department-name prototype keys 4: the four normal department names @boss/boss/normal/docs do not regress (push persisted + backlog read back)", async () => {
	for (const department of ["@boss", "boss", "normal", "docs"]) {
		const project = freshProject(`deptkey-ok-${department.replace(/[^A-Za-z0-9_]/g, "_")}`);
		try {
			const text = `receipt for ${department}`;
			const pushed = push(project.paths, department, { kind: "receipt", from: "w1", to: "m1", taskId: "t-1", text });
			expect(pushed?.text, `push to "${department}" should succeed`).toBe(text);
			const rows = backlog(project.paths);
			expect(rows.length === 1 && rows[0]?.department === department && rows[0]?.count === 1, `backlog count for "${department}" is wrong: ${JSON.stringify(rows)}`).toBeTruthy();
			expect(readHandover(project.paths, department).length, `readHandover for "${department}" should read 1 record`).toBe(1);
			expect(assertDepartmentName(department), `"${department}" is a legal department name and should not be rejected at the entry point`).toBe(department);
			console.log(`  4. ${department} -> push/backlog/readHandover OK`);
		} finally {
			rmSync(project.dir, { recursive: true, force: true });
		}
	}
});
