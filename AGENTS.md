# pi-steward

pi-steward 是一个面向多角色、层级化 AI 团队协作的 pi 扩展。用户在前台会话与 boss 交流，也可通过 `/steward` 手动管理团队或直连成员会话。

## 核心产品约束

- **`Task` 契约与 `Plan` 自驱解耦**：日常闲聊由 boss 直接回复；实质性需求由 boss 先做只读调研（空团队首建期 shell 套只读沙箱或走严格白名单），调 `create_task({ target: "boss", goal, ... })` 自建根任务（需求演进调 `update_task` 修订）；预计 ≥ 3 步时全员共用 `plan` 维护 2～8 步三态清单（单步禁调、零弹窗、零 Token 回执、不重锚状态块保缓存）。
- **必须组建团队与按阈值审批**：仅在花名册为空的首批组队（0→N），以及团队满 10 人后单批增员达现有规模 30%（向上取整）时弹出无时限雇佣审批；其余扩编与复用现有团队直接免审入册。
- **把控全局与默认委派**：boss 聚焦架构判断、拆活划界、验收把关与合并交付；实质性开发、深度调研和独立审查**默认委派**给团队成员，boss 仅亲自动手极简零碎改动或全局只读调研与验证。
- **同构逐级权责与分层看板**：boss 与部长共享同构的负责人控制模型（boss 额外保留对接用户/审批、全局 `pause`/`resume` 与根主分支最终 `merge`；部门有在任部长时，Boss 模型工具默认拦截越级直派/直聊该部门下属并折叠 `[TEAM]` 二级普通员工明细，`dept` 支持 `dissolve` 解散空壳部门；成员侧管理/看板/工作树工具经 `member_rpc` 同步返回结果）。每级维护本级 `board`（`board.md` / `boards/<dept>.md`，上级可只读查看直属下级看板），成员仅见「上一级标题大纲（`lazyScope`）+ 本级正文（`scope`）」。正式派活用 `create_task`、修订契约用 `update_task`、个人步骤用 `plan`、验收结单用 `finish_task`（结清全部下属单后再结 boss 根单）、打回返工用 `rework_task`（持久化至对方 `[TASKS]`）、纯沟通纠偏用 `talk`（不动工单状态）、进展与交卷用 `report`（`kind` 必填，单活跃工单 `done` 自动绑单）。回执先回派活人再逐级汇总；审查与规划可随时越级，`worker` 与子部门部长仅 `severity: "critical"` 且附理由时可越级并抄送直属上级。
- **嵌套部门主分支与两层合并策略**：部门按需懒建本部门主分支与 `worktree`（`worktree init` 或首次隔离写自动切自上级分支），部长切入部门工作树后才可执行文件改写与本部门 `worktree merge` / `sync`（git 仓内未切入时硬拦直写根主目录）；下属并行写任务以所属部门主分支为基线建隔离 `worktree`（改完验通无需手敲 `git commit`），经部长验收以三路 `--no-ff` 合入部门主分支保住兄弟分支基线，最终由 boss 默认以 `squash` 压成单条干净线性提交合回根主分支并清理（支持显式 `--no-ff`）。非 git 仓或单人写回退主目录。
- **提示词合一、首段人设对齐与尾部单块保缓存**：全角色在 `context_with_system` Token 0 对齐专属 `<preamble>` 首段人设；`boss` / `manager` / `worker` / `reviewer` / `planner` 各自唯一内置模板，`.pi/steward/agents/<boss|role|name>.md` 仅作可选补充追加；全员共享尾部锚定、跨轮原地冻结的 `[STEWARD ACTIVE]` 动态状态块（`[NOW]` 仅在异常或阶段跃迁事件时按需注入）。

## 全局开发规范与门禁

- **语言与静态规范**：TypeScript 使用 `NodeNext` + `erasableSyntaxOnly`；`biome.json` 强制禁止显式 `any`。
- **提示词一律英文**：`src/prompts/*.md` 是模型侧提示词 SSOT，只写英文；人类可见中文走 `src/i18n` 与 `renderResult` 卡片，`check:docs` 有防回退门禁。
- **源码直跑红线（Strip-Types）**：`src/rack/rack.ts` 及其直接值导入链会被 Node `--experimental-strip-types` 直跑加载，值导入必须保留 `.ts` 后缀，禁止引入重依赖或非 `.ts` 相对值导入。
- **锁与脱敏红线**：`withStateLock` 等 SQLite 同步锁**严禁传入 `async` 回调或跨 `await` 持锁**；所有状态文件、日志与时间线落盘必须经 M13 脱敏（严禁写入未脱敏命令或工具参数）。
- **提交前校验**：改动代码、提示词、工具描述或命令后，必须同步更新相关单测与文档并运行 `pnpm check`（涵盖 `tsc --noEmit`、`tsc -p tsconfig.test.json --noEmit`、`biome lint src test scripts`、`pnpm unit`（即 `vitest run`）、`pnpm check:docs`、`pnpm check:strip-types`）。
- **测试单轨（Vitest）**：新旧用例**一律写在 `test/**/*.test.ts`**（真正的 `it`/`expect`，静态 `import` `src/` 源码，共享夹具放 `test/helpers/`）；旧 `scripts/unit.mjs` runner 与 `scripts/unit/` 目录已在 Phase 4 退役，禁止复活或在其路径下新增用例（`check:docs` 断言二者不存在）。

## 仓库索引

- [src/](src/AGENTS.md)：扩展源码（`src/index.ts` 为 Pi 加载入口）。
- [scripts/](scripts/AGENTS.md)：并行单测引擎、文档契约校验、Token 分析脚本、真子进程探针与 tmux 端到端测试。
- `README.md` 与 `docs/`：安装使用说明、架构设计（`DESIGN.md`）、原语与保缓存模型（`TASK-MODEL.md`）、视图设计（`VIEW.md`）与审结门禁表（`REVIEW-RESOLUTION.md`）。
- `.pi/steward/`：用户项目运行时目录（项目共享 `config.json` 与 `active-team` 在根下，各团队状态统一隔离在 `teams/<name>/`，默认团队在 `teams/default/`；跨进程锁统一位于 `.pi/steward-locks/teams/<name>/`）。

## AGENTS.md 编写约定

`AGENTS.md` 面向 AI 开发者，只写**目录导航、开发规范与容易踩坑的硬约束**；不抄源码实现细节或易变常量，不重复上层内容，不写历史演进过程。
