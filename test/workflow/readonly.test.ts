import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { isReadOnlyCommand } from "../../src/workflow/readonly.js";

const tempDirs: string[] = [];

function tempProject(tsconfig: unknown): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-readonly-tsc-"));
	tempDirs.push(dir);
	writeFileSync(join(dir, "tsconfig.json"), typeof tsconfig === "string" ? tsconfig : JSON.stringify(tsconfig));
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("rejects tsc --noEmit when the target tsconfig enables incremental or composite", () => {
	const incremental = tempProject({ compilerOptions: { incremental: true } });
	expect(isReadOnlyCommand("tsc --noEmit -p .", incremental)).toBe(false);
	expect(isReadOnlyCommand("tsc --noEmit --project=.", incremental)).toBe(false);
	expect(isReadOnlyCommand("tsc --noEmit --incremental false -p .", incremental)).toBe(true);
	expect(isReadOnlyCommand("tsc --noEmit --incremental=false -p .", incremental)).toBe(true);

	const composite = tempProject({ compilerOptions: { composite: true } });
	expect(isReadOnlyCommand("tsc --noEmit -p .", composite)).toBe(false);
	expect(isReadOnlyCommand("tsc --noEmit --incremental false -p .", composite)).toBe(false);

	const plain = tempProject({ compilerOptions: { noEmit: true } });
	expect(isReadOnlyCommand("tsc --noEmit -p .", plain)).toBe(true);
	expect(isReadOnlyCommand("tsc --noEmit --incremental false -p .", plain)).toBe(true);
});

it("follows tsconfig extends chains and rejects unreadable or malformed project configs", () => {
	const dir = tempProject({ compilerOptions: {} });
	writeFileSync(join(dir, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { incremental: true } }));
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: {} }));
	expect(isReadOnlyCommand("tsc --noEmit -p .", dir)).toBe(false);

	writeFileSync(
		join(dir, "tsconfig.json"),
		JSON.stringify({ extends: "./tsconfig.base", compilerOptions: { incremental: false } }),
	);
	expect(isReadOnlyCommand("tsc --noEmit -p .", dir)).toBe(true);

	expect(isReadOnlyCommand("tsc --noEmit -p missing.json", dir)).toBe(false);
	const malformed = tempProject("{ invalid json");
	expect(isReadOnlyCommand("tsc --noEmit -p .", malformed)).toBe(false);
});

it("keeps repository tsc --noEmit commands allowed", () => {
	expect(isReadOnlyCommand("tsc --noEmit")).toBe(true);
	expect(isReadOnlyCommand("tsc -p tsconfig.test.json --noEmit")).toBe(true);
});

it("rejects yq split and in-place write options while allowing read-only yq forms", () => {
	for (const command of [
		"yq -s .x f.yaml",
		"yq --split-exp .x f.yaml",
		"yq --split .x f.yaml",
		"yq --split-exp=. f.yaml",
		"yq -rs .x f.yaml",
		"yq -s.x f.yaml",
		"yq -i .x f.yaml",
		"yq --inplace .x f.yaml",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"yq '.x' f.yaml",
		"yq -r '.x' f.yaml",
		"yq e '.x' f.yaml",
		"yq -r -e '.x' f.yaml",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("rejects GNU long-option prefix spellings that write output files", () => {
	for (const command of [
		"tree --o=/x",
		"tree --ou=/x",
		"tree --outp=/x",
		"tree --outpu=/x",
		"tree --output=/x",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	expect(isReadOnlyCommand("tree")).toBe(true);
	expect(isReadOnlyCommand("tree -L 2")).toBe(true);
});

it("rejects date positional clock-setting arguments while allowing read-only date forms", () => {
	for (const command of [
		"date 010100002000",
		"date -u 010100002000",
		"date +%s 010100002000",
		"date -d 2024-01-01 010100002000",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"date",
		"date -u",
		"date +%Y-%m-%d",
		"date -d \"2024-01-01\" +%s",
		"date -u +%s",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("rejects less/more long-option prefixes that log output", () => {
	for (const command of [
		"less --log-f=/tmp/x f",
		"less --log-fi=/tmp/x f",
		"less --log-fil=/tmp/x f",
		"less --LOG-F=/tmp/x f",
		"more --log-f=/tmp/x f",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	expect(isReadOnlyCommand("less README.md")).toBe(true);
	expect(isReadOnlyCommand("more README.md")).toBe(true);
});

it("rejects less/more +! shell escapes while allowing safe startup commands", () => {
	for (const command of [
		"less '+!touch /tmp/steward-pwn_less' src/a.ts",
		"more '+!touch /tmp/steward-pwn' src/a.ts",
		`script -qec "less '+!touch /tmp/steward-pwn_less' src/a.ts" /dev/null`,
		"less +!touch /tmp/steward-pwn src/a.ts",
		"less '+|touch /tmp/steward-pwn' src/a.ts",
		"less '+s /tmp/steward-pwn' src/a.ts",
		"more '+/needle' src/a.ts",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of ["less README.md", "less +100 README.md", "less +G README.md", "more README.md"]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("rejects printf -v variable assignments while allowing plain printf", () => {
	for (const command of [
		"printf -v 'a[$(touch /tmp/steward-pwn)]' x",
		"printf -v 'a[$(git push origin main)]' x",
		"printf -va'[$(git push)]' x",
		'printf -v "a[`git push`]" x',
		"printf -v GIT_CONFIG_COUNT 1",
		"printf -vout '%s' hi",
		"printf -x -v 'a[$(echo hi)]' x",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
	for (const command of [
		"printf '%s\\n' hello",
		"printf '%s\\n' 'a[$(echo hi)]'",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(true);
	}
});

it("blocks bash array-subscript arithmetic builtins that can execute single-quoted substitutions", () => {
	for (const command of [
		"[[ -f src/a.ts ]]",
		"read -r line",
		"export FOO=bar",
		"export LD_PRELOAD=/evil.so",
		"local x=1",
		"unset FOO",
		"let i=i+1",
	]) {
		expect(isReadOnlyCommand(command), `mutating/shell builtins must stay outside READ_ONLY_COMMANDS: ${command}`).toBe(false);
	}
	for (const command of [
		"let 'a[$(id>/tmp/steward-pwn)]'",
		"[[ -v 'a[$(id>/tmp/steward-pwn)]' ]]",
		"read 'a[$(id>/tmp/steward-pwn)]' </dev/null",
		"unset -v 'a[$(id>/tmp/steward-pwn)]'",
		"declare 'a[$(id>/tmp/steward-pwn)]'",
		"typeset 'a[$(id>/tmp/steward-pwn)]'",
		"local 'a[$(id>/tmp/steward-pwn)]'",
		"readonly 'a[$(id>/tmp/steward-pwn)]'",
		"export 'a[$(id>/tmp/steward-pwn)]'",
		"let 'a[$(git${IFS}push${IFS}origin${IFS}HEAD:main)]'",
		"let 'a[$(git${IFS}stash)]'",
		"let 'a[$(pnpm${IFS}install)]'",
	]) {
		expect(isReadOnlyCommand(command), command).toBe(false);
	}
});

it("allows safe read-only multi-language test/lint toolchains in degraded non-bwrap mode while rejecting write/exec bypasses", () => {
	const allowed = [
		// Rust / Cargo
		"cargo test",
		"cargo test --workspace -- --nocapture",
		"cargo check --all-targets",
		"cargo clippy --all-targets -- -D warnings",
		"cargo clippy -- -W clippy::pedantic -A clippy::needless_return",
		"cargo -q check --offline",
		// Go
		"go test ./...",
		"go test -v -race -run TestAuth ./pkg/...",
		"go test -mod=readonly ./...",
		"go vet ./...",
		// Python
		"pytest",
		"pytest -q tests/test_auth.py::test_login -k 'login and not slow'",
		"ruff check src tests",
		"ruff format --check src",
		"ruff format --diff src",
		"mypy src --strict --no-incremental",
		// JS / TS
		"vitest run test/unit.test.ts",
		"vitest run -t 'parses token' --reporter=verbose --configLoader native",
		"biome lint src test scripts",
		"biome check src",
		"biome ci src",
	];
	for (const command of allowed) {
		expect(isReadOnlyCommand(command), `expected read-only command to pass: ${command}`).toBe(true);
	}

	const blocked = [
		// Cargo write/exec/config bypasses (including post-`--` rustc/clippy-driver/libtest escapes)
		"cargo build",
		"cargo run",
		"cargo fmt",
		"cargo fix --allow-dirty",
		"cargo clippy --fix --allow-dirty",
		"cargo test --config 'build.rustc-wrapper=\"sh\"'",
		"cargo check --target-dir /tmp/out",
		"cargo test -Z unstable-options",
		"cargo test --manifest-path /tmp/evil/Cargo.toml",
		"cargo clippy -- -o /tmp/pwn",
		"cargo clippy -- --out-dir /tmp/pwn",
		"cargo clippy -- --emit=asm=/tmp/pwn",
		"cargo clippy -- @.pi/steward/tmp/args.txt",
		"cargo test -- --logfile /tmp/out.log",
		"cargo test -- -Z unstable-options",
		// Go write/exec/profile/fuzz bypasses
		"go run main.go",
		"go build ./...",
		"go test -exec 'sh -c id' ./...",
		"go test -toolexec=/tmp/evil ./...",
		"go vet -vettool=/tmp/evil ./...",
		"go test -coverprofile=cov.out ./...",
		"go test -test.coverprofile=cov.out ./...",
		"go test -test.outputdir=/tmp/out ./...",
		"go test -gocoverdir=/tmp/cov ./...",
		"go test -fuzz=FuzzParser ./...",
		"go test ./... -- -test.coverprofile=cov.out",
		"go test ./.pi/steward/tmp/pwn",
		"go test -c -o /tmp/test.bin ./...",
		"go test -mod=mod ./...",
		// Pytest write/config/plugin/tmp-target bypasses
		"pytest -c /tmp/evil.ini",
		"pytest --config-file=/tmp/evil.ini",
		"pytest -o addopts='--cov=src'",
		"pytest -p evil_plugin",
		"pytest --cov=src",
		"pytest --junitxml=out.xml",
		"pytest --basetemp=/tmp/x",
		"pytest --snapshot-update",
		"pytest .pi/steward/tmp/pwn_test.py",
		"pytest .pi/steward/tmp/pwn_test.py::test_exploit",
		"pytest -- .pi/steward/tmp/pwn_test.py",
		"pytest /tmp/pwn_test.py",
		// Ruff write/config bypasses
		"ruff format src",
		"ruff check --fix src",
		"ruff check --unsafe-fixes src",
		"ruff check -c /tmp/ruff.toml src",
		"ruff check -o out.txt src",
		"ruff check --watch src",
		// Mypy exec/report/config/response-file/tmp-target bypasses
		"mypy -c 'import os; os.system(\"id\")'",
		"mypy --config-file /tmp/mypy.ini src",
		"mypy --html-report /tmp/rep src",
		"mypy --cache-dir /tmp/cache src",
		"mypy --install-types src",
		"mypy @.pi/steward/tmp/flags.txt",
		"mypy -- @.pi/steward/tmp/flags.txt",
		"mypy .pi/steward/tmp/pwn.py",
		// Vitest watch/write/config/execArgv/diff/tmp-target bypasses (direct & pnpm pass-through)
		"vitest",
		"vitest run -u",
		"vitest run --update",
		"vitest run --coverage",
		"vitest run --config /tmp/vitest.config.ts",
		"vitest run --outputFile out.json",
		"vitest run --watch",
		"vitest run --execArgv=--eval=process.exit(1)",
		"vitest run --exec-argv=--eval=process.exit(1)",
		"vitest run --diff=.pi/steward/tmp/x.mjs",
		"vitest run --diff .pi/steward/tmp/x.mjs",
		"vitest run .pi/steward/tmp/x.test.ts",
		"vitest run -- .pi/steward/tmp/x.test.ts",
		"vitest run -r.pi/steward/tmp",
		"vitest run -r .pi/steward/tmp",
		"pnpm unit -- --execArgv=--eval=process.exit(1)",
		"pnpm unit -- --exec-argv=--eval=process.exit(1)",
		"pnpm unit -- --diff=.pi/steward/tmp/x.mjs",
		"pnpm unit -- -r.pi/steward/tmp",
		"pnpm unit -- .pi/steward/tmp/x.test.ts",
		"pnpm unit .pi/steward/tmp/x.test.ts",
		// Biome write/suppress/config/reporter-file bypasses
		"biome format src",
		"biome lint --write src",
		"biome check --write --unsafe src",
		"biome lint --suppress src",
		"biome lint --config-path /tmp/biome.json src",
		"biome lint --reporter-file=src/index.ts src",
		"biome check --reporter-file src/index.ts src",
		"biome check --apply src",
	];
	for (const command of blocked) {
		expect(isReadOnlyCommand(command), `expected unsafe command to be blocked: ${command}`).toBe(false);
	}
});
