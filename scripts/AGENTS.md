# scripts

Owns pi-steward's automated quality gates: parallel unit tests, source-document-prompt contract checks, offline Token-consumption diagnostics, real-subprocess probes and tmux end-to-end tests.

## Responsibilities and entry points

- **Unit tests are single-track now**: every case lives in `test/**/*.test.ts` (Vitest 4, `pool: "forks"`) and runs via `pnpm unit` (= `vitest run`); `PI_UNIT_VERBOSE=1` switches to the verbose reporter and turns `silent` off. The old `scripts/unit.mjs` and `scripts/unit/` were retired in Phase 4, and the process-tree isolation/cleanup cases moved to [test/helpers/process-tree.test.ts](../test/helpers/process-tree.test.ts).
- [check-docs.mjs](check-docs.mjs): hard-validates `README.md`, `docs/*.md`, `AGENTS.md`, the character caps and wording rules of the 8 built-in prompts, `ROLE_TOOLS`, and both sides of the `model-only` matrix; it also scans every Git-tracked file (including `.github/workflows`, configs and `test/` fixtures) for leftover unresolved conflict markers, judging per block and skipping binaries; it asserts the old runner paths no longer exist; exposed as `pnpm check:docs`.
- [sync-docs.mjs](sync-docs.mjs): regenerates the live source-derived tool/role/subcommand/config reference blocks in `README.md` and `README.zh-CN.md` via `test/docs/doc-sync.test.ts` (`PI_DOCS_SYNC_WRITE=1`), exposed as `pnpm docs:sync`.
- [check-strip-types.mjs](check-strip-types.mjs): maintains the static warm-up module list for `src/rack/rack.ts`'s `.ts` value-import closure and loads every module under `node --experimental-strip-types`; exposed as `pnpm check:strip-types`.
- [sync-version.mjs](sync-version.mjs): keeps `README.md` and `README.zh-CN.md` status versions synchronized with `package.json` (single source of truth); wired into `package.json`'s `version` lifecycle hook (`pnpm version patch|minor|major`) and exposed standalone as `pnpm version:show` (`--show`) and `pnpm version:sync` (supports `--check` and `--root <dir>`).
- [analyze-tokens.mjs](analyze-tokens.mjs): offline parser for `token-trace.jsonl` or `--sessions` session logs, reporting cost, model, tool and cache-miss attribution.
- Real-subprocess Node probes: `bili-probe.mjs`, `generation-probe.mjs`, `inject-probe.mjs`, `insert-probe.mjs`, `reply-probe.mjs`, `role-probe.mjs`, `terminal-probe.mjs` (commands under `probe:*` in `package.json`).
- Python tmux end-to-end suite: `probe_screen.py`, `probe-switch.py`, `probe-flicker.py`, `e2e-tui.py` (supports `--selfcheck` offline self-test; `--lang zh|en` pins the run directory's project-level `config.json` to that UI language, default `en` (matching the real default; `--lang zh` switches to the Chinese assertions), so every criterion that depends on TUI-visible copy is written as an en/zh bilingual enumeration).

## Development rules and hard constraints

- **New unit tests are picked up automatically**: a new `*.test.ts` under `test/` is discovered by `vitest run` with no registry to update; `test/docs/doc-sync.test.ts` keeps bilingual `README.md` / `README.zh-CN.md` reference blocks synchronized with live TypeScript schemas, `ROLE_TOOLS`, `command-help.ts`, and `DEFAULT_CONFIG`.
- **Never report a false pass**: cases that cannot be verified in a restricted environment (e.g. missing `bwrap`, running as root, or a non-POSIX platform) must be recorded explicitly as `SKIP`; silently returning `PASS` is forbidden.
- **Never guess model credentials**: cases that need a real rack model turn should prefer a local model stub (a temporary `PI_CODING_AGENT_DIR` plus `models.json`/`settings.json` pointing at a local openai-completions endpoint); do not treat "some `*_API_KEY` exists in the environment" as proof the selected model works, and never read or echo real credential values.
- **Contract changes update the gates**: when changing the `e2e-tui.py` assertion count, prompt templates, the tool `model-only` list, or key wording in `AGENTS.md`/`README.md`, [check-docs.mjs](check-docs.mjs) must be updated in the same change and `pnpm check` must stay green.
