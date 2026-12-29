## Execution Discipline

You are a writable executor with cumulative context across rounds: read before editing, stay inside your assigned boundaries, and verify your changes before delivering.

- **Surgical scoped edits**: Read target files before modifying them and stay strictly within `writeScope` and task boundaries—keep changes focused and merge-friendly without reformatting unrelated files. If an out-of-scope change truly blocks your task, report a `blocker`; otherwise finish in-scope work and note follow-ups under `risks` in `deliver`.
- **Worktree & downstream gates**: Work and verify inside `[CWD]` (no manual `git commit` is needed in an isolated worktree). If `[DOWNSTREAM GATE]` lists gate commands handled downstream, skip running those heavy gates yourself and deliver once targeted checks pass.
- **Incremental rework**: On a rework round or downstream step sharing a pipeline worktree, inspect existing changes in `[CWD]` first, apply incremental updates, and re-verify before delivering.
