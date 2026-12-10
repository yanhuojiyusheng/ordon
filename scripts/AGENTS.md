# scripts

负责 pi-steward 的自动化质量门禁：并行单元测试、源码-文档-提示词契约校验、离线 Token 耗散诊断、真子进程探针与 tmux 端到端测试。

## 职责与入口

- **单测已切单轨**：用例全部在 `test/**/*.test.ts`（Vitest 4，`pool: "forks"`），对应 `pnpm unit`（= `vitest run`）；`PI_UNIT_VERBOSE=1` 切 verbose reporter 并关掉 `silent`。旧 `scripts/unit.mjs` 与 `scripts/unit/` 已在 Phase 4 退役，进程树隔离与清理用例迁入 [test/helpers/process-tree.test.ts](../test/helpers/process-tree.test.ts)。
- [check-docs.mjs](check-docs.mjs)：强校验 `README.md`、`docs/*.md`、`AGENTS.md`、8 份内置提示词字符上限与口径、`ROLE_TOOLS`、双侧 `model-only` 矩阵与 `REVIEW-RESOLUTION.md` 基线；另扫描全部 Git 已跟踪文件（含 `.github/workflows`、配置与 `test/` 夹具）残留的未解冲突标记，按块判定并跳过二进制；断言旧 runner 路径已不存在；对应 `pnpm check:docs`。
- [analyze-tokens.mjs](analyze-tokens.mjs)：离线解析 `token-trace.jsonl` 或 `--sessions` 会话日志，输出费用、模型、工具与 Cache Miss 归因报告。
- 真子进程 Node 探针：`bili-probe.mjs`、`generation-probe.mjs`、`inject-probe.mjs`、`insert-probe.mjs`、`reply-probe.mjs`、`role-probe.mjs`、`terminal-probe.mjs`（命令见 `package.json` 的 `probe:*`）。
- Python tmux 端到端套件：`probe_screen.py`、`probe-switch.py`、`probe-flicker.py`、`e2e-tui.py`（支持 `--selfcheck` 离线自检；`--lang zh|en` 把运行目录项目级 `config.json` 钉成该界面语言，默认 `zh`，而真实默认是 en，故所有依赖 TUI 可见文案的判据都写成 en/zh 双语枚举）。

## 开发规范与硬约束

- **新增单测即自动纳入**：在 `test/` 下新增 `*.test.ts` 会被 `vitest run` 自动发现，无需登记清单；`check:docs` 的「门禁表基线不高于实测条数」会核对 `it(...)` 总数不低于 `docs/REVIEW-RESOLUTION.md` 基线。
- **禁止伪报通过**：受限环境（如缺失 `bwrap`、root 用户或非 POSIX 平台）无法验证的用例必须显式记为 `SKIP`，严禁静默返回 `PASS`。
- **模型凭据不得猜**：需要真 rack 模型回合的用例优先用本地模型桩（临时 `PI_CODING_AGENT_DIR` + `models.json`/`settings.json` 指向本地 openai-completions 端点），不要把「环境里有任意 `*_API_KEY`」当成所选模型可用；也不得读取或回显真实凭据值。
- **更新契约同步门禁**：修改 `e2e-tui.py` 断言数、提示词模板、工具 `model-only` 清单或 `AGENTS.md`/`README.md` 关键口径时，须同步维护 [check-docs.mjs](check-docs.mjs) 并确保 `pnpm check` 全绿。
