# scripts

负责 pi-steward 的自动化质量门禁：并行单元测试、源码-文档-提示词契约校验、离线 Token 耗散诊断、真子进程探针与 tmux 端到端测试。

## 职责与入口

- [unit.mjs](unit.mjs) & `unit/`：按源码哈希缓存隔离编译 `src/`，通过常驻 IPC worker 池并行运行 34 个业务域单测（含 `L1`/`L3`/`L4` 静态与动态门禁，并做 `registered === executed` 对账）；对应 `pnpm unit`。发生异常或收到信号时，先收集在途 worker 的快照再停止进程，保留已结算用例的计数，并区分已结束、已开始未结束与未开始的测试域；信号可能落在源码编译阶段，此时同样走中断汇总，先组杀在跑的编译子进程并清掉本次独占的临时编译目录，再按未启动任何域的口径输出汇总并保留 130/143 退出码；组杀前必须确认编译子进程就是进程组长，确认不了的降级为单进程信号并在汇总里给 `WARN`；组杀后按 25ms 退避、总时长 ≤300ms 有界轮询等进程组真正散掉再判定，真残留仍要报警（不得无限轮询或按墙钟猜）；`PI_UNIT_COMPILE_GATE` 包装进程在被弃置时自愈退出（父进程消失立即退出，握手超时默认 2500ms、可由 `PI_UNIT_GATE_TIMEOUT_MS` 调整后以非 0 码收场，空产物不得当成编译成功）；临时目录归属按显式独占标记判断（不看路径），共享缓存与外部 `STEWARD_UNIT_BUILD` 只杀进程、不删目录；单条用例超时与中断收口都按父子关系图由深到浅收整棵后代树（`unit/lib/process-tree.mjs`，层级预算 64、环安全，避免 `sh -c "… &"` 的孙进程被 init 收养后无人可杀；中断时先收 worker 派生的子进程再 SIGKILL worker，串行路径（单域/`--serial`/`-j 1`）没有 worker，异常退出收口同样按同一父子图收掉 runner 自己名下的整棵后代，收不净才报 `WARN`），`--skip-build` 只复用源码指纹命中的构建缓存、外部 `STEWARD_UNIT_BUILD` 只复用不重编，复用不到时必须给带操作指引的单行错误而非裸 ENOENT 栈。
- [check-docs.mjs](check-docs.mjs)：强校验 `README.md`、`docs/*.md`、`AGENTS.md`、8 份内置提示词字符上限与口径、`ROLE_TOOLS`、双侧 `model-only` 矩阵与 `REVIEW-RESOLUTION.md` 基线；另扫描全部 Git 已跟踪文件（含 `.github/workflows`、配置与 `scripts/unit` 夹具）残留的未解冲突标记，按块判定并跳过二进制；对应 `pnpm check:docs`。
- [analyze-tokens.mjs](analyze-tokens.mjs)：离线解析 `token-trace.jsonl` 或 `--sessions` 会话日志，输出费用、模型、工具与 Cache Miss 归因报告。
- 真子进程 Node 探针：`bili-probe.mjs`、`generation-probe.mjs`、`inject-probe.mjs`、`insert-probe.mjs`、`reply-probe.mjs`、`role-probe.mjs`、`terminal-probe.mjs`（命令见 `package.json` 的 `probe:*`）。
- Python tmux 端到端套件：`probe_screen.py`、`probe-switch.py`、`probe-flicker.py`、`e2e-tui.py`（支持 `--selfcheck` 离线自检）。

## 开发规范与硬约束

- **新增单测必登记**：在 `scripts/unit/` 新增测试域文件时，必须同步登记到 [unit.mjs](unit.mjs) 的 `SUITE_WEIGHTS`；所有 `check(...)` 必须真实 `await`，否则末尾全覆盖校验或 `registered === executed` 对账会直接失败。
- **禁止伪报通过**：受限环境（如缺失 `bwrap`、root 用户或非 POSIX 平台）无法验证的用例必须显式记为 `SKIP`，严禁静默返回 `PASS`。
- **模型凭据不得猜**：需要真 rack 模型回合的用例优先用本地模型桩（临时 `PI_CODING_AGENT_DIR` + `models.json`/`settings.json` 指向本地 openai-completions 端点），不要把「环境里有任意 `*_API_KEY`」当成所选模型可用；也不得读取或回显真实凭据值。
- **更新契约同步门禁**：修改 `e2e-tui.py` 断言数、提示词模板、工具 `model-only` 清单或 `AGENTS.md`/`README.md` 关键口径时，须同步维护 [check-docs.mjs](check-docs.mjs) 并确保 `pnpm check` 全绿。
