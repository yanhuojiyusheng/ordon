import { expect, it } from "vitest";
import { isReadOnlyCommand } from "../../src/workflow/readonly.js";

it("rejects ag --pager in every spelling while allowing read-only ag queries", () => {
	for (const command of [
		`ag --pager 'sh -c "id > /tmp/p"' foo`,
		"ag --pager='sh -c id' foo",
		"ag --pager=/bin/sh foo",
		"ag --pager /bin/sh foo",
		"ag --pag=/bin/sh foo",
		"ag -P 'sh -c id' foo",
		"ag -iP 'sh -c id' foo",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"ag foo",
		"ag -i foo src",
		"ag --files-with-matches foo",
		"ag -l foo src",
		"ag --column -n foo src",
		"ag -g '\\.ts$'",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});
