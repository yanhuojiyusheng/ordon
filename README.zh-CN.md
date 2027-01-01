# ordon — 为多智能体协作建立秩序

[![CI](https://github.com/yanhuojiyusheng/ordon/actions/workflows/ci.yml/badge.svg)](https://github.com/yanhuojiyusheng/ordon/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/ordon-core)](https://www.npmjs.com/package/ordon-core)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.19.0-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> [English](README.md) | 简体中文

给 [pi](https://pi.dev) 用的多智能体协同插件：前台会话就是 boss，手下是一支跑在子进程里的团队。

> **让模型负责判断、规划、创造和验收，让程序负责记录、同步、调度和重复性操作。**

Status: **v0.9.2** — 层级化团队（boss → 部长 → worker/reviewer/explorer）、成员带代号、批量招人开除、共享黑板、每轮状态注入、**单行状态条**界面（不画整屏框、不接管页脚）、`/ordon <任意文字>` 发起任务、`/ordon cost` 看花费，以及 **`Task` 契约与 `Plan` 自驱解耦**：全员共用零弹窗三态 `plan` 工具，在 `maxTeamSize` 硬上限内招人直接免审入册。状态目录在 `.pi/ordon/`。

## Install

```bash
pi install npm:ordon-core  # 从 npm 安装（内置已编译的 dist/index.js）
pi -e ./ordon/src/index.ts # 或直接从本地源码运行（编译版先执行 pnpm build）
```

> **按模式显式启用**：安装 `ordon` 后，在未进入 Ordon 模式（`/ordon <任务>`、`/ordon start` 或 `/ordon attach`）前，对普通 `pi` 会话**完全零影响**——不注入任何 Boss 工具、不注入 Boss 系统提示词、不拦截工具调用（0 额外工具定义 Token）。

需要 Node.js >= 22.19.0。扩展内的 rack 源码按 Node 自带的 TypeScript 擦除直接运行，所以 Node 必须是编译期启用该能力的构建（官方发行版均满足）。Debian/Ubuntu 等发行版仓库的 `node` 常在编译期关掉 Amaro（`process.config.variables.node_use_amaro === false`），此时可运行 `pnpm build`（按 `tsconfig.build.json` 编译并同步 `src/prompts/*.md` 到 `dist/`）基于 `dist/rack/rack.js` 运行，或换用官方 Node.js ≥ 22.19.0 / 24.x 构建。父进程带 `--no-experimental-strip-types` 不影响（子进程显式启用）。

## 5 分钟上手体验

第一次使用 `ordon`？按下面五步即可完整体验一次多智能体并行协作与自动验收：

1. **检查本地环境是否就绪（零 API 费用、零写盘）**

   ```bash
   /ordon doctor --env
   ```

   ```text
   Ordon 运行环境检查

     ✓ Node.js v24.x.y
     ✓ TypeScript 运行时（原生 strip-types）
     ✓ Git 仓库（main）
     ✓ Worktree 隔离支持
     ✓ 团队配置（团队：default，内置默认）
     ✓ 运行时版本（v0.8.12）
     ✓ Worker 模型已就绪（默认继承当前 Pi 会话模型）
     ✓ Explorer 模型已就绪（默认继承当前 Pi 会话模型）
     ✓ 只读执行沙箱可用（bwrap）

   Ready to start · 环境就绪，可以开始使用
   ```

2. **用自然语言下达一个真实任务**

   ```bash
   /ordon 重构认证令牌缓存，补齐并发测试并通过独立盲验
   ```

3. **Boss 自动调研、组建团队，并发起并行开发与自动校验/返工**

   - Boss 先只读调研仓库，随后在 `maxTeamSize` 上限内自动招募初始团队（无需弹窗审批）。
   - 并行写任务各自运行在隔离 Git Worktree（`wt/<wfId>`）并受 `writeScope` 保护，流水线自动衔接 `{ run }` 检查与独立 `explorer` 盲验；未通过时携带复现证据自动回流返工，无需手工来回搬运。

4. **打开 `/ordon view` 实时查看团队与工作流进展**

   随时输入 `/ordon view` 打开全屏团队全景视图（`Tab`/方向键查看任意成员详情，按 `k` 展开任务/计划/工作流面板，按 `t` 切换时间线，按 `Esc` 退出）：

   ![ordon 实时团队全景视图（/ordon view）](docs/images/ordon-view.zh-CN.svg)

5. **验收交付结果，并用 `/ordon cost` 查看花费与效能**

   验收通过后，Boss 会将已验证的成果以干净的线性提交合入主分支。随时运行 `/ordon cost`（加 `--plain` 输出纯文本）查看总费用、提示词缓存命中率、并行时间线及各成员 Token 占比：

   ![ordon 成本与效能总览（/ordon cost）](docs/images/ordon-cost.zh-CN.svg)

## 用法

```bash
/ordon 修复 README 里的错字   # 首词未命中子命令时，整串作为新任务
/ordon start                  # 只进模式，不给任务
/ordon switch 1               # 按名单编号切换直连对象（也认代号或内部 name）
/ordon help [子命令]          # 查看全部专属命令总览或指定子命令用法（也支持 /ordon -h）
```

<!-- AUTO-GENERATED:COMMANDS:START -->
> 以下子命令清单由 `src/extension/command-help.ts` 自动同步（`pnpm docs:sync`）。

| 子命令 | 分组 | 说明 |
| --- | --- | --- |
| `/ordon start` | 模式与会话 | 进入 ordon 模式，可选同时给 boss 下达任务 |
| `/ordon attach` | 模式与会话 | 挂上 ordon 面板并保留当前任务标题 |
| `/ordon exit` | 模式与会话 | 退出 ordon 面板（后台任务继续运行） |
| `/ordon init` | 模式与会话 | 在当前团队生成可自定义的 boss 人设模板 |
| `/ordon switch` | 模式与会话 | 切换当前直接对话对象（boss 或指定成员） |
| `/ordon settings` | 模式与会话 | 在会话窗口交互式修改 ordon 配置并立即热生效（别名 setting） |
| `/ordon help` | 模式与会话 | 查看全部 /ordon 命令总览或指定子命令帮助 |
| `/ordon status` | 团队与部门 | 查看当前团队花名册、状态与待处理雇佣审批 |
| `/ordon hire` | 团队与部门 | 手动批量雇佣成员入册 |
| `/ordon fire` | 团队与部门 | 暂离/解雇指定成员（30 分钟内可召回） |
| `/ordon dept` | 团队与部门 | 管理多级树形部门（列表、建部/子部门、调人、补任部长、整部门暂离） |
| `/ordon recall` | 团队与部门 | 查看待召回名单，或召回暂离成员/整部门 |
| `/ordon pause` | 任务与控制 | 暂停全部工作中的成员并保存断点（空闲成员不动） |
| `/ordon resume` | 任务与控制 | 恢复已暂停的成员与在途任务 |
| `/ordon stop` | 任务与控制 | 强制停止指定成员或全员当前任务 |
| `/ordon compact` | 任务与控制 | 手动压缩指定成员或全员的会话上下文 |
| `/ordon delivery` | 任务与控制 | 查看或切换下级回执送达 boss 的策略 |
| `/ordon view` | 观测与隔离 | 打开终端全屏团队全景视图 |
| `/ordon plan` | 观测与隔离 | 查看 boss 与各成员的三态执行计划 |
| `/ordon profile` | 观测与隔离 | 查看或重置成员客观履历（熟悉模块、完成与返工记录） |
| `/ordon cost` | 观测与隔离 | 打开成本与效能分析窗口或输出纯文本报表 |
| `/ordon worktree` | 观测与隔离 | 查看、验收合并或清理并行写任务的隔离 worktree |
| `/ordon logs` | 观测与隔离 | 查看或清空用户级全局崩溃日志 |
| `/ordon bg` | 观测与隔离 | 查看运行中及近期的后台任务与实时命令输出 |
| `/ordon doctor` | 观测与隔离 | 检查本地环境就绪状态与跨账本状态一致性（支持预览与安全幂等修复） |
| `/ordon team` | 多团队与清理 | 管理多个独立团队（列表、创建、切换、清空与删除，对 boss 透明） |
| `/ordon clear` | 多团队与清理 | 清空项目临时目录 .pi/ordon/tmp/（仍使用 legacy 项目状态目录的项目也清理 .ordon/tmp/；纯粹临时文件清理，不动任何团队数据） |
<!-- AUTO-GENERATED:COMMANDS:END -->

常用 CLI 说明：
- `/ordon attach` 重新挂上面板且保留当前任务标题（不清空任务；空 `/ordon` 才清空）。
- `/ordon delivery auto|steer|queue`：参数写错只提示当前值与用法，不会把半截词写进配置。
- `/ordon plan` 打开视图 `[3] 计划` 页签（加 `--plain` 或非交互终端输出本地化纯文本）；`/ordon bg` 打开半屏分栏后台任务输出查看器（`/ordon bg --plain` 输出纯文本）；`/ordon doctor`（别名 `/ordon reconcile`）默认只读检查本地运行环境就绪状态（传 `--env` 仅查环境）并预览跨账本一致性修复计划，传入 `--fix` / `--apply` 幂等执行安全状态修复（绝不自动修改环境或用户配置）；`/ordon dept suspend <部门>` 整部门暂离（CLI 无 `dissolve` 子命令，无成员部门直接永久解散且不可召回）；`/ordon wipe` / `/ordon reset` 为 `/ordon team clear` 兼容别名。

**必须进入 Ordon 模式才能使用 Ordon**：安装插件后，普通 `pi` 对话完全不受影响（不会向模型暴露 Boss 工具、不注入 Boss 提示词、不做工具拦截）。运行 `/ordon <任务>`、`/ordon start` 或 `/ordon attach` 进入模式后，才会向前台激活 Boss 工具、注入 Boss 系统提示词并挂上状态条；进入模式后所有输入都直接给 boss。用 `/ordon exit`（或在空闲空输入时按 `Esc`）退出模式会立即卸载 Ordon 工具并恢复普通 `pi` 会话，但已在跑的后台团队任务仍会继续完成并照常写回报告。

无界面运行时，启动、恢复和停机告警也会写入全局崩溃日志的 `[runtime-warning]` 条目，可按项目目录和团队名定位。用 `PI_ORDON_CRASH_LOG` 指定路径，设为 `none` 可关闭写入。

## `Task` 契约与 `Plan` 自驱解耦

将跨主体交付契约（`Task`）与个人自驱步骤清单（`Plan`）解耦，撤销立项计划弹窗，所有招聘在 `maxTeamSize` 上限内直接免审入册：

```
/ordon 修复 README 里的错字
  ↓ 闲聊问答直接回复；实质性需求由 boss 先只读调研，调 create_wf({ target: "boss", goal: "..." }) 自建根工作流
  ↓ 1~2 步免调 plan；预计 ≥ 3 步调 plan({ note?, wfId?, steps }) 维护 2～8 步三态清单（传 [] 清空，零弹窗、保前缀缓存）
  ↓ 空团队首建期：业务目录的 write / edit（`.pi/ordon/tmp/**` 临时草稿除外）与对成员 create_wf / talk 被硬拦；bash 套只读沙箱跑
  ↓ hire 直接招募初始团队（maxTeamSize 内免审批直接入册）→ 成员入册
  ↓ 已有团队跨任务复用全程无弹窗（仅受 maxTeamSize 最大人数硬上限约束）
  ↓ 经 create_wf 派发工作流 → 成员 deliver 提交版本化成果 → boss 验收并用 finish_wf 结清子工作流 → 最后用 finish_wf 结掉自身根工作流
```

- **只读审查转修复与发现追踪（工作流图边）**：在 `create_wf({ nodes, edges })` 图内把只读审查/审计节点直接连到一个或多个隔离修复节点（如 `"audit -> fix"` 或发现切片 `"audit#F1 -> fix (fail, max=2)"`），也可把已返回的审查工作流作为外部源接入（`"<wfId> -> join"`）；上游交付摘要/全文（或 `#<findingRef>` 切片）会自动管道传入下游节点，消费后的只读 `pending_review` 源任务默认自动结单。`get_wf({ wfId })` 可查看完整拓扑、轮次历史、步骤产出与带实时指纹校验的 `[Verification]` 详情。
- **需求演进可就地修订**：用户中途调整或补充需求时，boss 与部长可调用 `update_wf({ wfId, nodeId?, title?, goal?, files?, writeScope?, context? })` 就地更新未返回工作流的根契约或运行中节点目标（修改 `writeScope` 会实时同步至运行中的成员会话；仍在等待依赖或排队在池等待队列中的任务尚无归属成员会话，修订只改写账本契约，待任务被激活或认领时自动生效）；已返回工作流拒绝原地修订，会引导改用 `create_wf({ wfId, ... })` 启动第 `N+1` 轮返工。
- **空团队硬拦而不是软提示**：花名册为空且尚未完成首批入册时，对成员的 `create_wf` / `talk` 直接拦截，`<projectRoot>/.pi/ordon/tmp/**`（经符号链接校验）之外的 `write` / `edit` 以及**会写文件的** `bash` / `powershell` 命令被 `tool_call` 钩子 `block`（`runtime.blockedFromEditing()`）。
- **bash 交给内核，不靠字符串黑名单**：调研全靠 `bash`（`git log`、`git diff`、`rg`、`ls`、`pnpm typecheck`），一刀切会把调研也堵死。`runtime.shellGate()` 只有一种判法：
  沙箱可用 → **每一条** shell 命令都换成只读沙箱（Linux 的 `bwrap --ro-bind / /`）跑：整个文件系统挂只读、`/tmp` 换一份**只活这一条命令**的 tmpfs，命令照常出结果但写不动任何业务文件（写进 `/tmp` 的内容命令结束即丢弃，不跨下一次调用保留；cwd 落在 `/tmp` 的子目录下时仍会挂这份 tmpfs 并把项目子目录只读叠挂其上，仅当 cwd 恰好是 `/tmp` 根目录本身时才跳过该 tmpfs 使 `/tmp` 一并只读）。
  白名单（`src/workflow/readonly.ts` 的 `isReadOnlyCommand()`）**不做快速通道**：它只认命令名和常见参数，认不出 `git grep -O'cmd'`、`less -o FILE`、`rg --pre`、`fd -x`、`find -fls`、`sort -oFILE` 这些藏在参数里的写/执行能力（审计就是拿这些打穿的），为毫秒级开销留一条旁路不值得。
  沙箱不可用（非 Linux / 没装 bwrap / 容器禁 user namespace）→ **退回严格白名单**：只由白名单认作只读的命令放行，其余一律拦。降级是一份**枚举出来的只读子集**上的白名单——命令名加上已知的写入/执行开关（`sort -oFILE` / `sort -T DIR` / `sort --compress-program`、`git grep -O`、`tsc --noEmit false --outDir DIR`、`tsc --incremental` / `--tsBuildInfoFile` / `--generateTrace` / `--build`、`pnpm test --reporter=junit --outputFile=FILE` / `--coverage` / `--config 可执行配置` 等一律拦，仅内置 `--reporter=verbose` 与 `--configLoader native` 放行），对每个放行的命令并不构成安全保证；认不出的命令一律拒绝。它是字符串筛查、不是沙箱：看不见 `tsconfig.json` / 包脚本 / 配置文件内部做了什么，因此一个被放行的命令配上看似无害的参数，仍可能经由项目配置写文件。降级只是**收窄命令面**，**不等于隔离**——它限定 `bash` 能跑什么，但不具备 `bwrap` 对文件系统的强制约束。
- **必须组建团队**。花名册为空时用 `hire` 在 `maxTeamSize` 上限内直接招募初始成员（免审批），成员入册后再实施；已有团队跨任务复用，仅受 `maxTeamSize`（默认 30）最大人数硬上限约束。
- **默认委派为主，boss 可以亲自执行极简改动与全局验证**。boss 核心聚焦架构判断、拆活划界、验收把关与合并交付，实质性开发、深度调研和独立审查默认委派给团队成员；仅极简零碎改动（如 1~2 行修正）或全局把关步骤可由 boss 在已立项根任务下亲自执行（立项后不会计入 `runtime.shouldWarnSelfEdit()` 的无单自改统计）。
- **全员通用 `plan` 与查看入口**：boss 与全体成员（`manager` / `worker` / `reviewer` / `explorer`）共用三态 `plan` 工具（`pending` / `in_progress` / `done`）。在交互终端可用 `/ordon plan`（或在 `/ordon view` 内按 `p` 直达 `[3] 计划` 页签，或按 `k` 后在任务面板按 `3`）查看全队步骤树，加 `--plain` 按界面语言输出纯文本（只本地化生成的结构标签，用户正文中的目标、备注与步骤标题原样保留），模型侧 `get_wf({ section: "plan" })` 契约仍保持英文；结单时最终 `Plan` 快照随成果记录归档在 `members/<dir>/deliverables/` 下。
- Boss 的根任务 `Plan` 快照随 `ordon-plan` 会话记录保存，重启或 `/tree` 切换对话分支时按当前分支恢复。

## 直接跟成员说话

用 `/ordon switch <编号|代号|name>` 选中成员后，输入框里的每一句都直接送给那个人（若成员正在 `wait` 则作为补充信息送入当前任务，否则建单执行），boss 不再经手。输入框边框由 accent 变绿、状态条变成 `ordon · 对话对象 阿岩`、输入框上方提示 `▸ 正在和 阿岩 说话 · /ordon switch boss 回到 boss`，一眼能看出这句话给谁。编号按当前分组名单排列，人员或部门调整后以最新名单为准。代号重名时报错，请用内部 `name`。纯数字名字用 `/ordon switch name:1` 这样的写法。焦点绑定在具体的成员身份上：被开除、随部门暂离、自动离职或同名重聘（新一代）会清空焦点，输入回到 boss。

派活与对话都会带上发送者前缀：boss 用 `[from boss]`（或 `[talk from boss]`），主管用自己的代号如 `[from 阿管]`，用户的输入用 `[from user]`。正式立项、单节点派活、并行批量与同 `wfId` 返工轮统一用 `create_wf`；在途契约修订用 `update_wf`；验收结算/合入/取消用 `finish_wf`；只读查询用 `get_wf`；纯沟通纠偏用 `talk`（不动工单状态）；正式版本化交卷用 `deliver`；在途进展与阻塞上报用 `report`（`kind` 必填）。

## 等待与恢复

boss 和所有成员在有在途工作流/成员任务、运行中的 `bg_task`、待审批招聘或待回复消息时可单独调用 `wait()`（`wait({ targets?, events?, idleTimeoutMs?, mode? })`，默认 `mode: "any"` 流水线模式，无需传时间参数，内置可配置兜底唤醒，默认 **1 小时**；仅当确实无任何匹配待等事项时才直接拒绝，避免空转）。任一成员交付、工作流返回/阻塞、阻塞/失败、阶段进展 `report({ kind: "progress" })`、`bg_task` 完成/失败、人工审批结果或用户消息到达时，原会话立即续跑；兜底到期仍无消息时，唤醒并附带所有在途工作流/成员任务及运行中 `bg_task` 的实时进度快照。传 `mode: "all"`（可通过 `targets: ["wf-1", "bg-1"]` 按前缀自动混排工作流与后台任务，或省略以汇聚本级全部在途工作流与运行中后台任务）可开启**汇聚等待屏障**：常规完成回执先在运行时缓冲，待目标全部结束后合并为一条批量回执唤醒；失败、卡死、阻塞 `report`、失败的 `bg_task` 或用户输入仍会立刻打破屏障唤醒。传 `events: [...]`（如 `["delivery", "blocker", "bg_complete"]`，支持 `delivery` / `progress` / `blocker` / `stalled` / `bg_complete`（同时匹配成功与失败）/ `bg_failed` / `talk` / `approval`）可按事件过滤唤醒：未匹配的常规更新先缓冲不提前打断，待匹配事件、紧急告警、用户输入或超时到达时一并刷出。成员等待期间保留原任务和工作目录。切到该成员后直接输入补充信息，会送进这条任务，实际交付后才写报告。

退出 Pi 会暂停团队、取消所有等待。重新打开原 Pi 会话，对 boss 说「继续」，未完成的派活按原任务编号恢复，成员沿用原会话和工作目录。需要再等时，重新调用 `wait`。仅退出 Ordon 面板时，团队继续运行。Pi 的无会话模式只保留本次运行的任务。

## 状态块只留一份

boss 与所有成员均维护各自的 `[ORDON ACTIVE …]` 动态状态块，采用**尾部锚定 + 跨轮原地冻结**（仅在编制/计划/黑板/目标/告警等慢变 scope 变化、压缩或切分支时删老块并在新尾部重锚），既不会每个请求都在历史中段留下一墙重复块，也最大程度保住 GPT/OpenAI 等隐式前缀缓存。

- **boss**：统一采用 `[TEAM]` → `[BOARD]` → `[GOAL]`/`[TASKS]` → `[PLAN]` → `[NOW]` 排布：稳定编制 `[TEAM]`（一级直属与在任部长完整列出，在任部长麾下的二级普通员工折叠为 `worker×N · reviewer×M` 角色统计以收敛越级冲动，不含实时忙闲、工具名与在途工单）、`[BOARD]`（根看板 800 字内）、`[GOAL]`（未建根单时）或 `[TASKS]`（自身根任务精简游标）、`[PLAN]`（未完结步骤，零重锚），以及**事件驱动**的 `[NOW]`（仅在空团队、待批/拒批、缺根任务、团队暂停或成员卡死告警时按需出现，常态平稳期自动隐去）；实时忙闲、全量在途/待验收工单与成员 `k/N` 步骤进度按需由 `get_wf()` 拉取。
- **成员**：采用同构的 `[CWD]` → `[TEAM]` → `[BOARD]` → `[NOTES]`/`[FACTS]` → `[TASKS]` → `[PLAN]` 排布：按角色裁剪的稳定 `[TEAM]` 名单（不含 boss 与同事实时态）、分层 `[BOARD]`（叶子成员只看直属上级看板 800 字内并走强 `scope`；在任部长同时看到上级看板 800 字内走强 `scope` + 本部门 `.pi/ordon/teams/<name>/boards/<dept>.md` 400 字内走 `lazyScope`，自改本部门看板零缓存穿透）、`[NOTES]` / `[FACTS]`、`[TASKS]`（无任务时显示 `No tasks for now; you may stay idle.`）及 `[PLAN]`。
- **死守前缀缓存（`plan` 零重锚）**：日常调用 `plan` 更新步骤、后台成员瞬态切换工具（`tool_end` / `request_end`）、成员忙闲状态翻转及 boss 开停轮**均不触发重锚**；仅在压缩、恢复、重拉或任务新建/修订/结单本就重锚时，才顺带在 `[TASKS]` 下方附出未完结的 `[PLAN]` 段。成员吐字时聚焦日志随之刷新（100ms 节流）。

## 协作原语与回执怎么回来

任务派发、修订、返工、结单、纯沟通与向上汇报拆为正交原语（详见 [`docs/DESIGN.md`](docs/DESIGN.md)）；同时成员侧所有管理、看板与工作树工具均通过 `rack ↔ host` 同步请求-响应 RPC（`member_rpc`）在当轮 `tool_result` 直接拿到真实执行结果，无需额外异步消息唤醒：

- **`create_wf`（统一派发与返工轮）**：boss 默认只向直属人员（无部门直属成员 + 一级在任 `manager`）派活——部门有在任部长时工具层默认硬拦越级直派（仅部长空缺自动放行，或紧急止损显式传 `overrideManager: true`）；部长可派本部门直属成员、直属子部门部长或同父级兄弟部长（直属与普通成员无此工具）。新工作流写入对方状态块 `[TASKS]`，并在对话流发送极简触发消息 `[from <发送者>]\nNew task <taskId> (details in the latest [TASKS] state block below)`。两种互斥扁平形态：单节点快捷 `{ target, goal, ... }`（`target: "boss"` 立根目标）或图编排 `{ nodes, edges?, output? }`（非连通节点/子图各自裂变为独立并行工作流，相连 Agent 节点 + 0-Token `run` 检查节点共享同一 `wt/<wfId>` 工作树）。整个部门也是工作流的一等复合节点：单跳 1-node 委派走部门常驻 `dept-*` 分支；放入多节点图时则自动运行在共享 `wt/<wfId>` 中，部长可在内部继续并行派发子工作流并集成回该工作树，直接衔接下游门禁或独立评估池（若需多个写部门并行开发，将其声明为非连通节点以各自隔离分支，再汇合验证）：

  ```ts
  create_wf({
    nodes: {
      produce: {
        target: "department-a",
        goal: "Produce and integrate the requested result.",
      },
      evaluate: {
        target: "evaluation-pool",
        goal: "Independently evaluate the result.",
        independent: true,
      },
    },
    edges: [
      "produce -> evaluate",
      "evaluate -> produce (fail, max=2)",
    ],
  });
  ```

  对 `awaiting_settlement` 或 `blocked` 工作流传 `wfId` 可在原工作树启动第 `N+1` 轮返工（新 goal/context 承载返工要求），传 `fromWfId` 则可将活态或已归档工作流的拓扑克隆为全新独立工作流。当多路并行节点共享相同的执行者、标记或创建期统一要求（如多路盲验、分章翻译、并行调研）时，可在顶层定义命名 `presets` 并由目标节点显式传 `use: "<presetName>"`——编译期展开，同时支持新建图、同 `wfId` 返工补丁与 `fromWfId` 模板克隆，绝不污染 `{ run }`、`{ join }` 或未引用节点（标量按 `节点 > preset > 克隆基线` 覆写，`instructions` 以 `[SHARED REQUIREMENTS]` 拼入节点有效 `context` 且兼容 `independent: true` 洁净室——传 `context: ""` 仅清空模板继承的旧背景而保留 preset 的 `instructions`/`context`；`preset` 的 `files`/`refs` 始终前置去重于节点自身列表，克隆时省略节点列表即保留模板基线，传入非空列表则替换模板基线再叠入 `preset`，传 `[]` 清空 preset 与基线全部列表，且 `presets` 严禁声明 `writeScope`）。非写角色（部长 / 审查）支持多条工作流并行激活，消除跨部门 AB-BA 死锁。
- **`update_wf`（在途契约修订、拓扑热改与执行者热切换交接）**：boss 与部长可就地修订未返回工作流的根契约或运行中节点目标（`update_wf({ wfId, nodeId?, title?, goal?, files?, writeScope?, context?, overrideManager? })`）、在途热改拓扑（`nodes`/`edges`/`output`）、追加循环额度（`extendCycles`），或直接更换节点执行者（`target`、`effective?: "handoff" | "next_attempt" | "now"`、`handoffNote?`）而无需重建工作流——原 `wt/<wfId>` 改动与不可变尝试履历（`bindingVersion`、`attempts[]`）完整保留。默认 `"handoff"` 通知原执行者交接并原地拦截其 `deliver()` 完成无缝移交；`"now"` 立刻快照现存改动并切换；`"next_attempt"` 不打断当前回合、下次激活/回环生效；若将已有 `wt/<wfId>` 的写节点移交给某个部门（Manager），该部长及其派发的子工作流会自动继承 `wt/<wfId>` 切出并 `--no-ff` 合回，不污染常驻 `dept-*` 分支（且默认开启 `config.deptAutoCheckpoint` 在切出前自动快照部门/父流水线工作树的未提交改动，单次可用 `create_wf({ includeDeptChanges: false })` 关闭，绝不触碰用户根主仓）。修改 `writeScope` 会实时同步至运行中的成员会话。仍在等待依赖或排队在池等待队列中的任务尚无归属成员会话：修订只改写账本契约（不会向 `pool:<名称>` 伪目标做实时同步、唤醒或可视化消息），待任务被激活或认领时自动生效。已返回工作流拒绝原地修订，会引导改用 `create_wf({ wfId, ... })` 启动第 `N+1` 轮返工。
- **`finish_wf`（验收结算、合入、取消与根收口）**：已返回工作流由归属人或 boss 调用 `finish_wf({ wfId, outcome?, summary?, merge?, strategy?, message? })`（或用 `items` 批量）结算：归档工作流、从成员 `[TASKS]` 移除已结单任务并重锚最新状态块；`merge: true` 原子合入 `wt/<wfId>`（根主分支默认 `squash`、部门主分支默认 `no-ff`），批量按单条冲突安全回滚隔离；`outcome: "cancelled"` 停止运行步骤并丢弃工作树。传 `preview: true` 可只读试运行。批量预览按当前状态逐项独立判断（不模拟前序合入）。实际批量执行按列表顺序处理各工作流并始终把 Boss 根放在最后，所以请让前置项排在依赖它的条目前面。squash 合入若不产生项目文件差异、但分支仍有独有提交或工作树有未提交改动，会保留工作树并让工作流保持 `awaiting_settlement`。预览会将其标为阻塞，并提示改用 `strategy: "no-ff"` 或传 `outcome: "cancelled"`。若工作树记录已清除，恢复结算时只补做归档。已归档工作流遗留的步骤行也会被幂等清理，`finish_wf({ preview: true })` 可识别这些待清理项，旧式非 Boss 直接任务不支持预览。先结清全部子工作流再结 boss 根工作流（纯只读工作流自动归档，免调 `finish_wf`）。
- **`talk`（纯沟通纠偏与阻断澄清，不动工单状态）**：全员可用但标为 `model-only`（`talk({ target, text, wfId?, overrideManager? })`，正文限 400 字内），仅限在途纠偏、验收前单点事实核实或阻断澄清——**绝不改动工单状态、不重激活 `pending_review` 也不重挂 `worktree`**（若目标持有 `pending_review` 工单，回执会自动提示改用 `create_wf({ wfId, ... })` 启动返工轮；查进度用 `get_wf`，共享背景用 `board`/`note`，禁贴代码/日志与「收到/好的」等礼貌回执）。空团队首建期、团队暂停或越权调用统一拦截并返回 `blocked`；boss 侧同样受直属指挥门禁保护；部门普通成员只可 talk 本部门同事与本部门部长，严禁 talk boss。
- **`deliver`（正式版本化成果交付，`v1` / `v2+`）**：全员非 boss 角色统一使用（`manager` / `worker` / `reviewer` / `explorer`）。`summary` 必填，返工轮后的 `v2+` 必填 `reworkResponse`，只读评估/审查节点可传 `verdict: "pass" | "fail"` 驱动工作流自动分支路由，其余结构化字段（`rootCause`/`problem` / `approach` / `changes` / `verification` / `risks` / `remainingIssues`）按需选填或留空。渲染正文硬上限 **8000 字**，原子落盘为不可变文件 `members/<dir>/deliverables/<taskId>.v<N>.md`（名下仅 1 条活跃工单时自动绑定 `taskId`；在隔离 `worktree` 内改完验通后无需手动 `git commit`，保留干净改动直接调 `deliver` 即可）。≤1000 字时回执**全文内联**展示给派活人；1001~8000 字时回执发送紧凑摘要并附 `.v<N>.md` 路径供按需 `read`。`explorer` 提交 `deliver` 后自动结单；未调 `deliver` 直接结束回合时自动兜底转发并提醒上级结算工作流或启动返工轮。
- **`report`（在途进展与阻塞上报，`kind` 必填）**：仅限 `kind: "progress" | "blocker"`（拒绝 `"done"` 并引导改调 `deliver`），带 `taskId` 时精准路由给派活人。

成员干完活会以 `[deliver v1 from 小满] (task …)`（或未调 `deliver` 直接收尾时的兜底 `[reply from 小满] (task …, report …)`）回到**派它干活的那个人**：boss 派的就是 boss 对话，
manager 派的就回到这个 manager 的会话（头行写「汇总后上报 boss」，以 followUp 投进去 —— 主管空闲时会当场醒来汇总，不会只躺着不醒），再由主管汇总后上报。越级直报 boss 留给
`reviewer`（`report({ to: "boss" })`），部门内普通 `worker` 仅在极端严重情况且同时提供 `severity: "critical"` 与 `reason` 时允许越级上报并抄送部长；派活人中途被开除时回执退回 boss，不悬空。上级对下级发送的消息一律走 `steer`（立刻插进下级当前回合）；下级对上级默认走 `auto`：**正常完工/进展/对话走 `followUp`（上级正在跑回合时多条 `followUp` 自动保留原格式合并，待本轮结束后一次送达；若累积达到 5 条及以上则直接合并并以 `steer` 立即注入当前回合），失败、卡死告警与阻塞 `report` / `deliver` 交卷走 `steer`（立刻插进当前回合）**。超过 1000 字的成果会自动附带紧凑摘要与 `members/<dir>/deliverables/<taskId>.v<N>.md` 路径。想强制全部立即插入或全部排队时可切换：

```bash
/ordon delivery steer   # 全部立即插进当前回合
/ordon delivery queue   # 全部等 boss 这一轮结束再给
/ordon delivery         # 不带参数：只打印当前值
```

## 并行写：每个任务一份 checkout

两个写任务同时跑在同一个目录里，会互相踩对方的半成品 diff。所以**并行**写任务会各占一份临时 git worktree：

```
/ordon 把 README 和 docs 一起改   →  boss 同一轮派出两个 worker
worker A：.pi/ordon/teams/<name>/members/<workerA>/worktrees/<任务 A>/（从当前分支切出）
worker B：.pi/ordon/teams/<name>/members/<workerB>/worktrees/<任务 B>/（从当前分支切出）
  ↓ 两人各自完成后，回执带 [worktree] 路径，boss 可直接调 worktree 工具或手动命令验收
worktree({ action: "list" | "show" | "merge" | "drop" | "prune", id?, ids?, detail?, files?, include?, offset?, limit?, strategy?, message?, keepWorktree?, commit?, force? })  # boss 分层审查 diff（按 SOURCE/TESTS/CONFIG/DOCS/OTHER 分组摘要、文件/类别过滤、行分页）、常驻部门主分支 dept-* 本地合并（根主分支默认 squash 线性单提交，嵌套部门主分支默认 no-ff 且拒绝 squash）、丢弃非工作流/孤立目录或清理失效 worktree（不主动 push；wf-* 管线统一走 finish_wf）
/ordon worktree show <taskId>     # 查看已提交、暂存、未暂存与未跟踪改动
/ordon worktree merge <taskId> [--squash|--no-ff] [-m "<标题>" | --message="<标题>"]  # 合回登记的基线分支（根主分支默认 squash 线性单提交，嵌套部门主分支默认三路 --no-ff 保基线且拒绝 --squash）；-m 与 --message= 都接受带引号的多词说明，两个策略旗标互斥，成功后清理隔离现场
/ordon worktree drop <taskId>     # 改动不要了：删 worktree 与分支
/ordon worktree prune [--all-teams] [--include-squashed] [--dry-run] # 安全清理失效（空/已合并/目录缺失）worktree 与已合入孤儿分支（含已注销团队）；“已合并”按 base..HEAD 提交计数判定，不碰脏/未合入目录（空提交、净零改动、手工 squash 的独有历史默认保留，加 --include-squashed 可清理净改动与 HEAD 中某个 squash 提交完全一致的孤儿分支，--dry-run 仅预览）
```

- **已完成事实与上下文统一由动态状态块承载**：同任务内任一成员完工后，系统自动从 git 提取本轮真实改动文件（排除 `.pi/ordon*`）连同紧凑结论沉淀到 `.pi/ordon/teams/<name>/facts.json`（含待合并 worktree 分支标记；合入后自动清除标注并按实际合入根刷新状态根地图 `<paths.root>/map.md` 代码骨架（嵌套部门合入同样刷新，boss 直接写盘后重刷），新开任务自动清空）。共享黑板 `board.md`、有界裁剪的交接笔记 `members/<dir>/notes.md`（默认上限 4000 字，头插最新条目并裁切最早条目）与 `facts.json` 统一进入成员的 `[ORDON ACTIVE]` 状态块（`[BOARD]` / `[NOTES]` / `[FACTS]`），按慢变 scope 尾部锚定并跨轮原地冻结，不在派活正文里重复粘贴。跨任务复用成员会话过长时可用 `/ordon compact <成员|all> [说明]` 手动压缩。

- **主目录已有写任务时排队，支持显式 `isolate: true` 并行，并可通过 `writeScope` 精确管控写范围**：单个写任务已经在主目录开工，后来未传 `isolate` 的写任务等它收工再按当时的并行情况选择工作目录；跨轮或跨部门交错派活时，可在 `create_wf` 中显式传 `isolate: true` 直接为该写任务分配独立 git worktree，无需等待主目录写者。派活时可声明 `writeScope`（统一使用字符串简写：精确路径、带尾部斜杠的目录前缀如 `src/dir/`、Glob 模式如 `test/team/approval*.test.ts`、显式文件/目录前缀 `"file:.gitignore"` / `"dir:.github"`，以及符号级修改意图 `"src/workflow/runtime-tasks.ts#resetMemberProfiles"` / `"path#sym1,sym2"`；与 `readOnly: true` 互斥，而 `files` 仅作只读参考指针不触发写冲突预警）：系统会全仓扫描所有在途写任务及未合入的 `pending_review` 隔离 worktree（跨部门隐藏非直属下级人名），存在路径/符号重叠时返回非阻断的 `[Potential write overlap]` 提醒（命中符号重叠时直接标出冲突符号），若两个任务在同一文件声明了互不相交的 `symbols` 则降级为轻量提示 `[Same-file parallel (disjoint symbols)]`；运行期仍机械硬拦成员对 `writeScope` 之外路径的 `write`/`edit` 改写，并在 `deliver` 时对隔离工作树真实 diff 做闭环兜底（确需扩界时由成员报 `blocker`，上级通过 `update_wf` 实时放宽）。部门内 `worker` 的写任务不走主目录：所属部门已有部门主分支（或由本部门部长派活时懒建）就一律从部门主分支切出隔离 worktree，由部长验收后合入部门主分支。
- **惰性退出隔离会话**：隔离任务完成后，成员通过 `release-dir` 立即释放 worktree 会话与 checkout 锁（方便立刻验收/合并），不再在主目录急切重建空转会话；下次派活再按目标目录惰性启动，同 rack 内共享 `ModelRuntime` 减少冷启开销。

- **只在并行时才隔离**：只有一个写任务、或者非 git 仓库 / detached HEAD，一律在主目录跑 ——
  多一份 checkout 会让成员看不见 boss 刚提交的东西，没必要。
- **不静默覆盖**：手工建 worktree 时主目录有未提交改动就直接拒绝（不会替你 stash 或覆盖）；并行派活时允许主目录已有改动，每个 worktree 从 HEAD 切出，那些改动不会被带走。
- **跨进程一致**：花名册、审批和交接的读写包在 `.pi/ordon-locks/` 的状态锁里（`node:sqlite` 文件锁，进程退出由系统释放）。两个前台同时运行也不会互相覆盖审批终态或漏掉名字。清除状态时锁文件保留。
- 同一成员的任务按顺序执行。等成员退出隔离目录后才能验收合并或丢弃。任务编号和基线随项目保存，重启后仍可查看。
- **squash 验收后的收尾**：根主分支默认 squash，隔离分支的提交不是主分支祖先；自动清理（prune 与不带 force 的 drop）不会因为树内容相同就删掉这段独有历史。默认 squash 没有产生新提交（空提交、净零改动或此前已手工 squash）而分支仍有未合入提交时，merge 本身报成功但会保留工作树与分支，并提示改用 `strategy: "no-ff"` 保历史、确认废弃再 `drop` 并传 `force: true`；空分支与已是祖先的分支照常清理。交付物保留现场后移走文件可重试 merge，重试是否清理取决于那次合并结果（基线或分支状态变化后不保证成功）——文件相同不等于历史已合并。只读预览 `finish_wf({ preview: true })` 会把这类无差异 squash 标为 BLOCKED 而不是 READY。
- 预览和自动验收会跳过 `.pi/ordon/`、`.pi/ordon-locks/` 和旧 `.ordon/`。分支历史里已经提交过这些状态时，合并会暂停并保留工作树。
- checkout 目录另有一把锁：前台派活时持共享锁，rack 拿到目录后自己再持一份，验收或丢弃要独占。前台被杀但 rack 还在跑时，另一个前台清不掉这个目录。
- **冲突保留现场**：`merge` 冲突时不自动回滚，worktree、临时分支与目标目录里的冲突标记都留着（三路合并识别 `MERGE_HEAD` 并提示 `git merge --abort`，根主分支 `squash` 合并识别 `.git/SQUASH_MSG` 并提示 `git reset --merge`），`merge` 返回里列出冲突文件，由你（或 boss）决定怎么解。
- **两层合并策略（内部三路 `--no-ff` 保基线 + 根主分支默认 `squash` 线性单提交）**：`reviewer` 只读不建隔离目录；`manager` 按需建立本部门主分支与 `worktree`（`worktree init` 或首次派隔离写自动切自上级分支），下属并行任务合入**部门主分支**（及 `worktree sync`）固定走三路 `git merge --no-ff`，确保同部门并行兄弟分支的公共祖先不断裂；最终由 boss 合入**用户根主分支**时默认采用 `strategy: "squash"`，将部门内多次合并与中间快照压缩为 **1 条带语义任务标题的单亲线性提交**（亦可传 `message` 自定义提交信息，或显式传 `strategy: "no-ff"` / `--no-ff` 保留分支拓扑）。对嵌套部门目标显式传 `squash` 会在任何 Git/目录变更前拒绝并保留现场，不静默降级；目标与策略统一由 `resolveMergeTarget` 按 canonical 路径判定（旧记录 `parentPath` 指向根别名仍按根目标），CLI、boss 工具预检与实际 merge 同源，且预检先于弹确认与释放驻留目录。

## 界面

```
─ ordon · 对话对象 boss · 2 人 · 1 运行 ────────────────── esc 退出 ─
 1. ● 阿岩 · worker · running                               正在核对第二段
 2. ○ 小满 · worker · idle
   … 原生聊天区（表格、代码块、工具调用都还是 pi 原生渲染）…
   ↑15k ↓1.6k R21k CH45.0% $0.048 1.9%/500k (auto)            (magpie)
```

- **不画整屏框、也不接管 footer**：status 行贴在编辑器上方（`setWidget(…, {placement:"aboveEditor"})`），
  pi 自己的页脚（路径/分支/token/上下文/模型）始终露着 —— 早先那一版用整屏 overlay + `setFooter`
  把屏幕包成粗框，页脚就看不见了。聊天区一行不改（逐条消息加竖线会破坏 markdown）。
- 面板贴在输入框上方，**最下面恒为一行状态条**：对话对象、团队人数和运行数，宽度充足时也显示任务名；有成员卡住或失联时右侧显示 `⚠ N 异常`；右端提示随状态联动（boss 忙时显示 `esc 中断`，空闲时显示 `esc 退出`）。
- boss 有执行计划时，状态条上方挂出计划框（最多 9 行）：`╭─ boss 计划 · k/N · 备注` 标题，下面每步一行 `│ ✓ 已完成 / ● 进行中 / ○ 待办`；没有计划时面板只剩状态条一行。成员名单不再常驻面板，完整名单（含编号与内部 `name`）用 `/ordon status`，团队全景用 `/ordon view`。
- 切到某个成员（`/ordon switch <name>`）时状态条的对话对象跟着变，上方挂出聚焦块：聚焦头（`╭─ ● 阿岩 · worker/研发部 · running`）、他的三态步骤（如有）和实时日志：固定 8 行、内容往上滚，
  保留原始换行、缩进、标点和最近的工具详情，正在写的那一行用 `▸` 标出来。
- 窄窗口（60 列以下）只留状态条，任务名先让位，对话对象和计数始终保留。
- 在输入框按 `Esc`：boss 正在运行时先中断当前轮，输入框有字时先清空输入，真空闲时退出模式（后台任务继续运行）。

## 角色（工具集是硬限制，不靠 prompt 自律）

<!-- AUTO-GENERATED:ROLES:START -->
> 以下角色工具矩阵由 `registerBossTools` 与 `src/rack/rack-protocol.ts` 的 `ROLE_TOOLS` 自动同步（`pnpm docs:sync`）。

| 角色 | 工具集 | 职责 |
| --- | --- | --- |
| **boss** | `wait`, `pause`, `resume`, `hire`, `fire`, `dept`, `pool`, `note`, `board`, `create_wf`, `update_wf`, `get_wf`, `finish_wf`, `plan`, `talk`, `worktree`, `bg_task`, `codemode` | 全局把关：只读调研、自建根工作流、组建团队、默认委派直属梯队（仅极简改动与全局验证亲自执行）、验收结算与线性合入 |
| **manager** | `read`, `write`, `edit`, `grep`, `find`, `ls`, `bash`, `codemode`, `board`, `hire`, `fire`, `dept`, `pool`, `create_wf`, `update_wf`, `finish_wf`, `get_wf`, `plan`, `worktree`, `bg_task`, `talk`, `note`, `deliver`, `report`, `wait` | 部门小 boss：维护本部门看板、按需建部门主分支（未入部门 worktree 前硬拦直写 git 根仓）、用 `bg_task` 跑部门检查，向直属与子部长派活验收并向上汇报 |
| **worker** | `read`, `write`, `edit`, `grep`, `find`, `bash`, `ls`, `codemode`, `get_wf`, `plan`, `worktree`, `bg_task`, `talk`, `deliver`, `report`, `wait` | 执行开发；部门内仅可 `talk` 同事与部长（禁 `talk` boss），可在自身 `members/<dir>/worktrees/` 下建/删临时 scratch 工作树，并用 `deliver` 提交版本化成果 |
| **reviewer** | `read`, `grep`, `find`, `ls`, `bash`, `codemode`, `get_wf`, `plan`, `bg_task`, `talk`, `deliver`, `report`, `wait` | 只读 + 跑测试（**无写权限**）；用 `deliver` 提交审查结论，可随时 `report({ to: "boss" })` 越级上报 |
| **explorer** | `read`, `grep`, `find`, `ls`, `bash`, `codemode`, `get_wf`, `plan`, `bg_task`, `talk`, `deliver`, `report`, `wait` | 无偏见只读盲验员与专项探针（禁 `write`/`edit`、禁 `bili`）；串行单任务纯净上下文，支持 `independent: true` 洁净室验收，交卷自动结单并蒸馏纯结构地图（≤5000 字） |
<!-- AUTO-GENERATED:ROLES:END -->

### 四个正交维度（`Role × Context × Lifecycle × Access`）

`ordon` 保持精简的 4 个核心角色，将员工的职责、上下文策略、生命周期与执行权限拆分为四个相互正交的维度（同时遵守角色硬约束，如 `reviewer` 与 `explorer` 保持只读、`manager` 遵守部门工作树规则）：

| 维度 | 可选值 | 决定什么 |
| --- | --- | --- |
| **Role（角色）** | `worker` / `reviewer` / `explorer` / `manager` | 员工职责、工具边界与汇报链 |
| **Context（上下文）** | `continue` / `fresh` / `distilled` | 员工带着什么上下文开始任务或返工（`worker`/`reviewer`/`manager` 默认 `continue`，`explorer` 默认 `distilled`；干净房间 `independent` 验收任务始终重置并拒绝 `contextMode: "continue"`，返工同样如此） |
| **Lifecycle（生命周期）** | `permanent` / `temporary` | 员工或专项部门在任务完成后常驻保留还是自动释放 |
| **Access（执行权限）** | `readOnly` / `scoped write`（`isolate` + `writeScope`） | 任务可以读取或修改哪些文件与工作树 |

通过正交组合即可覆盖熟悉模块的长期开发者（`worker + continue + permanent`）、干净上下文开发或返工重置（`worker + fresh + permanent`）、保留项目地图的开发者（`worker + distilled + permanent`）、临时突击开发（`worker + fresh + temporary`）、独立补丁复审（`reviewer + fresh + permanent`）以及全新视角/陌生项目探索（`explorer + distilled/fresh + permanent/temporary`），无需无限膨胀角色数量。

- **干净房间独立验收（`create_wf({ target: <explorer>, independent: true })`）**：仅限 explorer（含 explorer 池）的只读全新视角验收。由 boss 发起时遍历实时账本与完整任务历史（`task-history.jsonl`）继承全局根需求；由部门部长发起时锚定到该部长自身承接的部门任务契约（`parent`），不会越过部门任务去拿 boss 的全局根需求，从而避免因兄弟部门尚未合并而误判失败。已记录的上下文、验收标准与约束会清晰透传，未记录项不输出多余占位。禁用 `isolate`/`writeScope` 与 `contextMode: "continue"`，始终强制 `pipe: "none"` 并重置 explorer 会话上下文，且不继承任何既往审查结论、修复建议、`[BOARD]` 或 `[FACTS]`。

- **全员 `codemode` 与 `model-only` 边界**：默认给 boss（进入 ordon 模式时自动激活）与全部员工角色开启 Pi 内置的 `codemode` 沙箱脚本工具（员工侧关闭 `models` API 以遵守角色模型分层并节省 token）；前后台全部写状态、控制流与管理类工具（`wait` / `plan` / `hire` / `fire` / `dept` / `pool` / `create_wf` / `update_wf` / `finish_wf` / `worktree` / `bg_task` / `board` / `note` / `talk` / `deliver` / `report` / `pause` / `resume`）统一标为 `exposure: "model-only"`，仅纯只读查询工具 `get_wf` 对 `codemode` 脚本开放。可在全局 `~/.pi/ordon/config.json` 或项目 `.pi/ordon/config.json` 中设 `"codemode": false` 关闭。
- **只读角色 `bwrap` 内核沙箱（Linux 默认开启）**：Linux 下 `reviewer` / `explorer` 的 `bash`，以及 git 仓库内尚未驻留本部门主分支工作树的 `manager` 的 `bash`（驻留后自动解除），默认由 `bwrap --ro-bind / / --tmpfs /tmp` 包裹运行（可通过配置项 `"readonlySandbox": false` 关闭）；其中 `/tmp` 是可写的 **tmpfs 只活在单条命令内**（写完即丢、不跨调用保留；cwd 本身在 `/tmp` 下时不挂 tmpfs，`/tmp` 随全系统只读）。非 Linux、未安装 `bwrap` 或禁用了 user namespace 的环境自动降级为只读角色约定。
- `manager` 与 `boss` 能力同构（持有 `write`/`edit`/`bash`/`board`/`worktree`），但受目录与层级双守卫：git 仓库内未切入本部门 `worktree` 时硬拦 `write`/`edit` 根主目录，且 `worktree merge` 严格限定合入本部门主分支（严禁自合上级或根主分支）。

### 只读是约定，不是沙箱（已接受的风险）

员工会话从 Pi 的扩展配置加载 Bili（`billion-context`）后，可使用 `compress`、`decompress`、`search_context` 等已注册的上下文工具。未加载 Bili 时沿用角色工具表。通过 rack 协议显式指定的工具清单优先。

`reviewer` 的工具白名单里**有 `bash`**，虽在 Linux + `bwrap` 可用环境下默认开启了 `readonlySandbox` 内核只读挂载兜底，但在非 Linux、未装 `bwrap` / 禁用 user namespace 或设 `"readonlySandbox": false` 时，`bash` 仍能跑 `printf >> file`、`git checkout`、`rm`——在这些降级场景下「只读」仍是**角色约定**（工具表 + prompt），**不是文件系统层面的强制**。任何能让它跑起命令的提示词注入，都可能让它改到文件。

我们**故意**保留 `bash`：审查需要跑测试、看 git 历史、读构建产物，去掉它审查就只剩看代码。接受这个风险的后果与建议：

- 后果一：守规矩的 reviewer 不会改文件；不守规矩的（被注入、被自己的好胜心驱使）能改。
- 后果二：多个成员同时跑在**同一个工作目录**里，误改会直接影响别人和你的仓库。
- 建议：跑不可信的活（外部仓库、陌生 prompt）时放进容器/一次性 clone；重要分支先提交再派活，出事能用 `git diff` 看清并回滚。
- 想收紧时改 `src/rack/rack-protocol.ts` 的 `ROLE_TOOLS`（`reviewer` 去掉 `bash`）——代价是审查只能读、不能跑测试。
- `reviewer` 可以用 `report({ to: "boss" })` 越级上报，不经部长。
- 对话与面板里称呼成员一律用 codename；`name` 只出现在文件系统路径里（每位新招成员第 1 代独占 `members/<department>-<role>-<codename>-<name>/`（boss 直属成员省略空部门，`<codename>` 与 `<name>` 相同时去重），第 2 代起追加 `-g<generation>`——撞名时退避为 `--g<generation>`——内含 `session.jsonl`、`status.json`、`notes.md`、`worktrees/<taskId>/` 与 `deliverables/<taskId>.v<N>.md`；已记录的旧成员目录保持不变）。
- 审查是**选审**：boss 或部长在派活时按需决定是否引入独立审查或探索验收。
- 部门是**常驻编制**，不是一次任务的分组：成员归属跨任务保留，部门成员由部长管理，部长空缺时部门进入「待补任」状态（离任期间的回执与汇报按部门落盘，补任或召回后按序交接）。

## 落盘脱敏：status 里只有工具名（M13）

`members/<dir>/status.json` 是明文文件，所以落盘前会剥掉两类东西：

- `currentTool`（人话版，含参数，例如 `bash export TOKEN=… && curl …`）→ 只留 `currentToolName`（`bash`）；
- `lastText` / `recent` / `preview`（模型原文）及 `planCurrent`（当前步骤标题与备注）→ 全部丢掉，仅保留纯计数 `planDone` / `planTotal`。

内存里那份不剥，面板与 `/ordon` 状态里照样看得到人话；只有**磁盘**和**每轮注入块**里没有参数。
理由：`bash export TOKEN=…` 等于把密钥写进仓库；注入块每轮都进模型上下文，参数里的用户内容会一路跟着走。

## 命名

每个成员两个名字：

- `name`：稳定 ASCII id（`w1` / `docs`），用于目录与会话文件名。
- `codename`：真正叫出口的人名（阿岩 / 小满 / 老陈）。岗位名（`docs` / `worker` / `fixer` / `dev` 及带 `bot`/数字后缀的变体）**会被打回**。

面板与对话里一律用 codename，文件系统一律用 name。

## 批量招人 / 开除

```jsonc
hire({ members: [
  { name: "w1", codename: "阿岩", role: "worker",   department: "研发部" },
  { name: "w2", codename: "小满", role: "reviewer", department: "研发部" }
]})
fire({ names: ["w1", "w2"] })
```

- 按招完的总人数计算：所有未超 `maxTeamSize` 硬上限（默认 30）的批次（含首次建队、扩编、常驻或临时）均直接免审入册。
- `department` **留空 = 直属 boss**（不进任何部门）。进一个还不存在的部门时，这一批里要么
  只有一个人（它先落位，部长等 boss 补任），要么带一名 `role: "manager"` 的部长。
- 任何一个名字重复、代号是岗位名、或超硬上限（默认 30）都会**整批拒绝**，不做半批。

### 部门

部门跨任务常驻，支持**多级树形嵌套**（默认 `maxDepartmentDepth = 2`，即 `boss → 一级部门 → 二级子部门 → 员工` 共 3 级管理层，可在 `config.json` 或 CLI 配置，超过 6 的值保持有效并原样显示，设置面板仅同步枚举前 6 层部长，更深层覆盖可通过 `config.json` 或 CLI 设置），且**建部必须带部长**（部长必须是已在岗成员）。boss 与未达层级上限的部长均可通过 `dept` 工具调整组织架构，用户也可用 `/ordon dept` 命令直接管理：

```
/ordon dept                                    # 按完整多级树形列部门 + 直属 boss 成员
/ordon dept new 研发部 林舟                        # 建一级部门「研发部」，林舟任部长（同时升为 manager）
/ordon dept new 平台组 陈屿 --parent 研发部         # 在「研发部」下建二级子部门「平台组」，陈屿任子部长
/ordon dept move 平台组 阿岩 何明                # 将已有成员调入目标部门（传 direct 调回直属 boss）
/ordon dept lead 研发部 阿贰                       # 部长离任后补任或换任
```

- **部门名用职能名**（如 `研发部` / `质量部` / `前端部`），禁止技术名词或代码目录（如 `core` / `cache` / `runtime`）；帮助与本文示例都按此写。
- **含空格的成员代号必须加引号**（适用于 `/ordon dept new|move|lead`，如 `/ordon dept move 平台组 "Ada Lovelace"`），或直接写内部成员 ID；未加引号且可能被读成单个成员或多个成员的写法会被拒绝并给出提示，不会自行猜测。
- **按部门建制、分治阈值与跨角色记忆蒸馏**：`hire` 支持 `departments` 参数按常驻职能部门一次完成建部、任命部长与配齐组员（也支持嵌套子部门与向已有部门补员，并兼容 `members` 直属招人）；直属人数达 `directSpanRemindThreshold`（默认 8 人，可在 `/ordon settings` 中调整或设为 `0` 关闭；直属常驻 `pool` 按成员数 80% 向上取整计入、最少 1）时 `hire` 会给出建部/划分子部门提醒（纯软提醒，不硬拦）。调用 `dept` 建部、调人或换帅后，系统自动 `rebind` 受影响成员的角色与工具、刷新 `[ORDON ACTIVE]` 编制块，并静默写入组织变更通知（不额外唤醒模型、不打断在途任务）。凡发生真实角色切换（如普通成员升任部长、原部长卸任回落为普通成员），系统自动按克隆同款逻辑对原会话执行记忆蒸馏：以只追加新根分支（`parentId: null`）清空全部旧角色对话、思考、系统注入块与执行类工具历史，仅保留去重后的只读调研与近期结论（超过可配阈值 `cloneInlineTokenLimit`，默认 `50000` tokens 时由 Pi 自动压缩），同时 100% 保留旧分支历史计费与用量账本。
- **两级向下可见与树形隔离**：boss 与各级部长在 `[TEAM]` 中均采用统一的向下两级可见模型（第一级为直属成员与直属下级部长，优先派活；第二级为下级部长的直属下属；更深层级对上级透明，boss 仍保留显式 `taskId` 查询与全局兜底权限）。普通成员只见完整直线上级汇报链（如 `二级部长 → 一级部长 → boss`）与同部门同事；部长之间仅同父级兄弟部长可见可协作（跨分支硬隔离）；`/ordon view`、`/ordon dept` 与 `/ordon status` 等人类视图始终展示完整多级树。
- **不在任何部门 = 直属 boss**，部长管不到它们，它们也没有管理权。现任部长只可为本部门招聘执行者、审查者和探索者，其 `worktree` 查看/清理范围覆盖本部门与直属子部门（主分支 `merge` 仍归 boss）。
- 部长离任后部门保留为「部长空缺」。主动汇报和原部长所派任务的回执按部门保存在 `.pi/ordon/teams/<name>/handover.json`（二级子部长向上汇报时若父部长空缺，同样落入父部门交接簿），补任后按到达顺序交给新部长。每条消息写入成员会话后才从交接簿清除，投递失败会保留。
- 员工内置英文提示词（`src/prompts/*.md`）首段自动锚定其所属部门（或直属 boss）的身份与权限边界。
- 老花名册里的兜底部门 `general` 会在加载时迁成「直属 boss」（`migrateDirect()`）。

### 暂离、解散与召回

`fire` **不是销毁**，是暂离：人停手、任务停、现场写进归档，30 分钟内可以召回。

```
/ordon fire 阿岩              # 暂离一个人；返回归档文件路径
/ordon fire "Ada Lovelace"   # 含空格的代号请加引号（或直接写内部成员 ID）
/ordon dept suspend 研发部    # 整个部门暂离；返回 dept-<hash>-<时间>.md
/ordon recall                 # 看还有谁在召回窗口里（剩几分钟）
/ordon recall 阿岩            # 召回一个人（恢复原 role/部门/代号/会话文件）
/ordon recall --dept 研发部   # 整个部门召回
```

- 归档写在 `.pi/ordon/teams/<name>/archive/`：每个成员一份，列出**停下时手上的活**（running / 排队 / 已出报告 + 报告摘要）、
  会话文件与召回截止时间。解散部门时多一份整部门清单。
- 运行中与排队中的任务在暂离那一刻就停（`stopMemberWork()`），不再有新回执。
- **含空格的代号请加引号**（如 `/ordon fire "Ada Lovelace"`、`/ordon compact "Ada Lovelace" 保留接口说明`）；未加引号且同时可能被拆成多个成员或“目标 + 压缩说明”的写法会被拒绝，并提示加引号或改用内部 ID，破坏性命令不会静默误选成员。
- **30 分钟按实际时间算**，截止点随项目保存（`team.json` 的 `recalls`）；逾期自动离职，归档与历史报告仍可查。
- 召回**只校验在岗人数硬上限**（默认 30），不再走审批；恢复的是同一个人：原代号、原角色、原部门、
  同一份会话文件（接着上次的记忆）。单独召回时原部门已解散的话，人回「直属 boss」。
- 整部门召回时部长一并回来；部长在那 30 分钟里已被彻底注销的，`/ordon dept lead <部门> <成员>` 补任。

## 模型工具

<!-- AUTO-GENERATED:TOOLS:START -->
> 以下工具签名、角色范围、暴露方式与参数枚举由 `registerBossTools` / `createMemberTools` 的实时 TypeBox Schema 自动同步（`pnpm docs:sync`）。

| 工具签名 | 适用角色 | 暴露方式 | 关键枚举 | 作用 |
| --- | --- | --- | --- | --- |
| `wait({ targets?, events?, idleTimeoutMs?, mode? })` | 全员 | `model-only` | `events`: `delivery` \| `progress` \| `blocker` \| `stalled` \| `bg_complete` \| `bg_failed` \| `talk` \| `approval`; `mode`: `any` \| `all` | Suspend turn until tasks, bg_tasks, approvals, or matching events wake you. |
| `pause({ reason? })` | boss | `model-only` | — | [model-only] Pause all currently working members, preserving current tasks, ledgers, and worktree state; idle members stay idle. A later call to resume restores the previously working members. |
| `resume()` | boss | `model-only` | — | [model-only] Resume work paused by pause: wake only the members that were working before the pause; idle members stay idle. |
| `hire({ departments?, pools?, members? })` | boss, manager | `model-only` | — | Batch-hire direct members, departments, or homogeneous pools (standing or temporary: true; supports cloneFrom). |
| `fire({ names })` | boss, manager | `model-only` | — | [model-only] Suspend (fire) one or more members and archive their state (recallable via /ordon recall for 30 min). |
| `dept({ action, name?, department?, manager?, members?, workflows?, preview?, temporary?, parent? })` | boss, manager | `model-only` | `action`: `create` \| `move` \| `lead` \| `dissolve` \| `transfer` | Organize seated members into departments or transfer live workflows/members to a manager (create/move/lead/dissolve/transfer). |
| `pool({ action, name?, role?, members?, temporary?, releaseMembers? })` | boss, manager | `model-only` | `action`: `create` \| `add` \| `remove` \| `dissolve` \| `list`; `role`: `worker` \| `reviewer` \| `explorer` | Manage seated homogeneous pools (create/add/remove/dissolve/list; use hire({ pools }) to hire). |
| `note({ target, text, wfId?, mode? })` | boss, manager | `model-only` | `mode`: `prepend` \| `replace` | Leave a silent persistent per-member constraint/reminder in [NOTES] without waking them (optional wfId auto-clears on finish_wf). |
| `board({ content?, prepend?, oldText?, newText?, wfId?, department? })` | boss, manager | `model-only` | — | Read/write the root board or a workflow-scoped board via wfId (<= 2000 chars), or read a direct department board. |
| `create_wf({ nodes?, edges?, wfId?, title?, goal?, context?, parentWfId?, preview?, target?, files?, writeScope?, readOnly?, refs?, snapshotId?, independent?, outputSchema?, gate? })` | boss, manager | `model-only` | — | Launch/rework workflows: default { nodes, edges } graph (gate: [...] shorthand, work->check { run }, work->eval, fail-back loops, parallel/join, composite depts) or 1-node { target, goal } shortcut (target='boss' for root); adapt mid-flight via update_wf. |
| `update_wf({ wfId, nodeId?, target?, effective?, handoffNote?, title?, goal?, files?, writeScope?, context?, refs?, extendCycles?, nodes?, edges?, addEdges?, removeEdges?, output?, preview?, overrideManager? })` | boss, manager | `model-only` | `effective`: `handoff` \| `next_attempt` \| `now` | Amend running node(s)/Boss root, rebind a node target (handoff/next_attempt/now), evolve running or awaiting_settlement topology, or extend loop cycles. |
| `get_wf({ wfId?, section?, detail?, deliverables?, format? })` | 全员 | `model + codemode` | `section`: `decisions` \| `profiles`; `detail`: `compact` \| `standard` \| `full`; `format`: `text` \| `json` | Inspect workflows, triage dashboard (decisions), or member profiles. |
| `finish_wf({ wfId?, items?, outcome?, summary?, merge?, exportBranch?, dropIgnored?, strategy?, message?, preview? })` | boss, manager | `model-only` | `outcome`: `done` \| `cancelled`; `strategy`: `squash` \| `no-ff` \| `linear` | Settle/merge/exportBranch (or preview) workflows & dept deliveries, cancel workflows, or close Boss root. |
| `plan({ note?, wfId?, steps?, advance?, taskId? })` | 全员 | `model-only` | — | Track 2–8 step checklist: advance at each phase transition in parallel with your next tool. |
| `talk({ target, text, wfId?, overrideManager? })` | 全员 | `model-only` | — | Send a live message needing a reply (<= 400 chars; wakes idle recipients; no state changes). |
| `worktree({ action, id?, ids?, snapshotId?, detail?, files?, include?, offset?, limit?, integration?, strategy?, units?, message?, keepWorktree?, commit?, onConflict?, abort?, overrideManager?, force?, includeSquashed?, allTeams?, dryRun?, tag?, from? })` | boss, manager, worker | `model-only` | `action`: `list` \| `show` \| `snapshot` \| `merge` \| `sync` \| `drop` \| `prune` \| `init` \| `commit` \| `create`; `detail`: `summary` \| `full`; `include`: `source` \| `tests` \| `config` \| `docs` \| `other`; `strategy`: `squash` \| `no-ff` \| `linear`; `onConflict`: `abort` \| `keep` | Inspect diffs / integration preview (list/show), materialize combined verification snapshot (snapshot), sync idle wf-*/dept-* against base (sync), prune stale branches, merge standing dept-* branches or verified dept snap-* snapshots, or drop non-workflow worktrees (use finish_wf to settle wf-*). |
| `bg_task({ action?, command?, id?, label?, wfId?, snapshotId?, timeoutSeconds?, tailLines? })` | 全员 | `model-only` | `action`: `start` \| `list` \| `status` \| `cancel` | Run heavy/long build/test commands in background via host queue (start/list/status/cancel). |
| `deliver({ taskId?, summary, verdict?, rootCause?, reworkResponse?, changes?, verification?, risks?, approach?, items?, data? })` | 全部成员 | `model-only` | `verdict`: `pass` \| `fail` | Call alone to submit versioned deliverable (<= 8000 chars); ends turn on sole task. |
| `report({ text, taskId?, kind, to?, severity?, reason? })` | 全部成员 | `model-only` | `kind`: `progress` \| `blocker`; `to`: `up` \| `boss`; `severity`: `normal` \| `critical` | Report mid-task progress or blockers to the assigner or boss. |
<!-- AUTO-GENERATED:TOOLS:END -->

关键行为补充（完整架构不变量见 [`docs/DESIGN.md`](docs/DESIGN.md)）：
- **`hire` 模型分层**：严禁透传 `model`/`thinkingLevel` 参数——成员模型与思考强度统一在 `config.json` / `/ordon settings` 中按角色或部长层级配置（`roleModels`/`roleThinking`、`managerModels`/`managerThinking`）。
- **`create_wf` 干跑与返工**：传 `preview: true` 执行零副作用编译预览（`Worktree` / `Access` / `Settlement`、拓扑层级与 `[Potential write overlap]`）；对 `awaiting_settlement` 或 `blocked` 工作流传既有 `wfId` 启动第 `N+1` 轮返工。
- **`get_wf` 视图与 Codemode 数据面**：默认输出 Tier-2 `[ORG]` 概览树与 `[TEAM STATUS]`，严格区分 **Allocation**（`assigned`/`available`）与 **Execution**（`idle`/`starting`/`running`/`stuck`/`dead`）；`section: "ready" | "decisions"` 返回完整 `AWAITING SETTLEMENT` 结算档案；`section: "changes"` 返回增量变化；`section: "capabilities"` 与 Pi 实时注册表及运行时守卫求交；`format: "json"`（支持 `wfIds` 与 `include: ["deliverables", "diff", "integration"]`）在 `codemode` 中直接返回已解析对象，`format: "definition"`（归属人专用）导出可回放的静态 `create_wf` 定义。
- **`worktree` 与 `bg_task`**：`worktree({ action: "show", integration: true })` 基于 `git merge-tree --write-tree` 零副作用预览合入冲突（含部门 `strategy: "linear"` 与 `units: [...]`）；`action: "snapshot"` 落盘一次性组合验证快照供 `bg_task({ snapshotId })` 使用；`action: "sync"` 同步工作树基线；活跃 `wf-*` 管线统一走 `finish_wf` 结算。
- **`deliver` 与 `report`**：`deliver` 原子写入不可变 `members/<dir>/deliverables/<taskId>.v<N>.md`（上限 8000 字；≤1000 字内联，>1000 字摘要+路径；`v2+` 必填 `reworkResponse`）；`report` 仅限 `kind: "progress" | "blocker"`。

## 状态注入（仿 pi-goal-x）

`context_with_system` 将 `display:false` 的单块 `[ORDON ACTIVE]` 状态消息按尾部锚定方式注入给 boss 与成员读取（状态消息不落盘，历史里永远只保留 1 份）。`LiveContext` 采用全员统一的双层 `scope` / `lazyScope` 搭便车重锚策略：强一致状态变动（如 Boss 空团队首建/告警/审批/外部 `/ordon` 命令、成员自身任务/笔记/角色部门/工作目录变更）立刻重锚；弱一致变动（如 Boss 自身工具引发的编制/黑板/根单/收尾变更、成员的 `[TEAM]`/`[BOARD]` 广播）仅标记漂移，在显式压缩、下次强一致重锚或首次漂移后满 33 次请求时才重锚刷新（`plan` 与 `facts` 永不触发重锚，默认不按固定时间猜 TTL 过期），最大化保住前缀缓存。详设计见 [`docs/DESIGN.md`](docs/DESIGN.md)。

```
[ORDON ACTIVE team=2 tasks=1]
[TEAM]
直属（优先派活）: 老周(manager)/研发部
研发部下级（由老周统筹）: worker×1
[TASKS active=1]
Current: t-20261204-01 [active] from=user · 修复 README 里的错字
[BOARD]
# 目标 …
```

有任务且花名册为空、待批/拒批、尚未建立根任务、团队暂停或出现卡死告警时，尾部会按需追加 `[NOW]` 段提示下一步动作；进入已组队且已建根任务的常态执行期后，`[NOW]` 自动隐去以避免每轮重复说教。同时 `context_with_system` 会在 Token 0 将宿主默认编码助手 `<preamble>` 替换为当前角色专属首段人设（不改写用户显式 `customPrompt`，跨轮 100% 字节一致保缓存）。自由文本经 `sanitizeSectionPayload` 防段落逃逸。

## 架构

- **前台即 boss**：不为 boss 另开 session。`before_agent_start` 在模式内把 `agents/boss.md` 追加进系统提示，退出即恢复。
- **rack 子进程**：每 `rackSize`（默认 6）个成员共享一个 `pi` 子进程，每个成员是进程内一个 `AgentSession`（实测每 session 约 +13MB PSS，而独立进程约 193MB）。进程存活时多个成员并发干活。
- **模型与思考强度分层（含多级部长继承）**：支持用户级 `~/.pi/ordon/config.json` 与项目级 `.pi/ordon/config.json` 配置合并（项目优先，`roleModels` / `roleThinking` / `managerModels` / `managerThinking` 均按键合并，项目里写成 `""` 或 `null` 可清除全局覆盖）。`hire` 不暴露 `model` / `thinkingLevel` 参数：成员模型配置统一走配置项 `roleModels` / `roleThinking`（按角色：`worker` / `reviewer` / `explorer` / `manager`）与 `managerModels` / `managerThinking`（按部门嵌套深度：`"1"` = 一级部长、`"2"` = 二级部长…，可在 `/ordon settings` 或 `config.json` 中设置）；旧成员记录上已持久化的单人 `model` / `thinkingLevel` 仍优先沿用。未配置的子部门部长默认逐级继承直属上级模型与思考强度（兼容旧 `roleModels.manager` 作为 L1 兜底）。生效优先级：`旧成员记录上的单人值 > 部长对应层级配置（或角色配置）> 上级部长/上级层级配置 > boss 当前模型与思考强度 > Pi 默认`。未单独配置模型的成员默认跟随 boss 当前模型（boss 切模型后下次派活自动同步）；模型名无法解析或缺少 provider 凭证时自动回退 Pi 默认模型并弹出 warning，不阻塞派活。
- **员工上下文压缩策略与会话内热配置（`/ordon settings`）**：可在 `config.json` 中或直接在会话窗口运行 `/ordon settings`（别名 `/ordon setting`，默认英文界面并内置 `language` 项切换 `en`/`zh`；支持搜索、`←`/`→` 方向键调整数值、Enter 纯数字输入、多级部长模型/思考子菜单与即时热生效；非交互模式或加 `--plain` 输出纯文本，也支持 `/ordon settings set <key> <value> [--global|--project|--team]`）调整全部可配置项（含 `maxTeamSize` 团队最大人数硬上限，默认 30；`directSpanRemindThreshold` 划分部门直属提醒人数，默认 8，0 关闭，直属常驻池按 80% 计入）。其中 `memberCompaction` 独立控制员工侧上下文压缩（不影响前台 boss）：`memberCompaction.bili` 默认 `true`（用户已安装 `billion-context` 时自动引入，未安装则不引入；设为 `false` 可禁止员工加载 `billion-context` 及其工具，仅保留给 boss）；`memberCompaction.triggerRatio` 默认 `0.7`（Pi 原生自动压缩默认在上下文达到模型窗口 70% 时触发，设为 `0` 关闭比例上限、沿用 Pi 默认配置），可选 `memberCompaction.maxTokens` 叠加绝对 token 硬顶（取更紧上限）。修改 `codemode`、`bossDelivery`、超时、人数上限与视图动效后立刻热生效；修改员工压缩/沙箱/角色或部长模型后不打断在途回合，受影响成员下次派活自动按新配置平滑重建。
- **崩溃自愈**：rack 被 kill 后成员 `dead → idle`，进程自动重拉、按 session 文件重放（含角色与专属 prompt），未跑完的活重试同一 taskId（不重复跑）。
- **回合级 Token 追踪与成本窗口**：默认开启全链路脱敏埋点，记录 boss 前台、`rack` 成员、工具/旁路用量与 Bili 压缩税到 `.pi/ordon/teams/<name>/logs/token-trace.jsonl`（可用 `PI_ORDON_TOKEN_TRACE=0/false/off/none` 关闭或传自定义路径，`PI_ORDON_TOKEN_TRACE_MAX_BYTES` 控制轮转体积，默认 10 MiB）。`/ordon cost` 在交互终端打开 6 页签全屏成本分析窗口（总览含 Token 优先排行与并行度迷你图、效能含泳道与瓶颈、成员、目标树含实际耗时对比成员工作量、可滚动诊断（缓存/压缩/工具/沟通及客观编排流转与摩擦指标：Boss 唤醒与主动查询、重复查询与状态唤醒、0 唤醒自动节点转换、任务排队与空闲产能重叠、等待上级停滞以及按工作流聚合的 Token 与耗时，不给组织形态打分）、流水；列表仅展示成员中文代号，详情弹窗保留英文 ID 与任务编号）；`--plain` 或非交互环境自动回退包含同款编排指标的纯文本报表，`/ordon cost goals --plain` 单独输出目标树归因纯文本。
- **最大人数上限与临时编制**：无论首次建队还是后续扩编、常驻还是临时，只要招完总人数不超过 `maxTeamSize`（默认 30）均直接免审入册；超出 `maxTeamSize` 整批拒绝。临时增援（`temporary: true` 临时成员或临时专项部门）不计入常驻 `directSpanRemindThreshold` 部门化提醒。单个临时成员（包括独立临时池内的临时成员）在名下任务完成后各自自动释放，独立临时池在成员清空后自动解散（需要多轮复用的池请创建常驻非临时池）；临时部门严禁招入/调入非临时成员与非临时子部门，其内部成员与临时池随部门保持热态并在部长任务完成后整组自动解散（若仍有未合入工作树或未结单子任务则安全暂缓并在收口后自动触发），完整保留交付物、归档与任务历史。历史上已落盘在 `.pi/ordon/teams/<name>/approval.json` 的遗留待批申请仍可无时限恢复处理。
- **成员任务串行**。同一成员上一个写任务结算、退出隔离目录后，才开始下一单（非写角色支持多任务并行激活防跨部门死锁）。各任务单独保存报告。回执和主管汇总仍可通过 `followUp` 送入成员会话。
- **空团队首建期保护**：花名册为空时只做只读调研（命令进只读沙箱）、维护根任务与 `plan`、调用 `hire` 建队；修改文件与向成员派活都被拦着。成员入册后默认委派团队开工，极简改动与全局验证也支持 boss 亲自执行。
- **卡住告警与活跃续期超时**：有工具在跑或模型请求还开着时不判 `stuck`；请求结束后的无事件静默超过阈值（`stallTimeoutMs`，默认 120 秒）才标为 `stuck` 并唤醒派活人。任务执行超时（`taskTimeoutMs`，默认 900 秒，设为 `0` 可关闭）采用**活跃续期**：只要成员持续有吐字、工具起止或新回合事件就会自动刷新计时，长任务不会在工作途中被误杀；真正无活动超时或达到可选的总活跃时长上限（`maxTaskDurationMs`，默认 `0` 不限）时，会先主动 `abort` 后台成员会话再结算失败报告。
- **状态语义**：`dead`（×）只表示「这个人的进程/会话现在真没了」（rack 崩溃的一瞬、投递就抛的那一次），重连成功即回 `idle`；**一轮任务失败（超时/报错/无正文）只等于这一轮失败**，成员回 `idle`，原因写在 note 里——他不会因为一次超时就变成「死人」，也不会因此拒绝接活。重启后磁盘上的 `running`/`stuck`/`waiting`/`dead` 显示为 `interrupted`。未完成的派活等用户在原会话说「继续」。 Pi 的 `/reload` 会中断旧员工进程，扩展重载后在同一会话和原工作目录自动续跑本次中断的任务。

## 布局

```
.pi/ordon/
  config.json                     # 可选：项目级共享配置（全局 → 项目 → 团队 三层继承）
  active-team                     # 当前激活团队指针（默认 default）
  roster-version/<name>.json      # 各团队单调递增花名册版本戳：跨 `team clear` 保留，防止清空前的旧会话把过期花名册写回
  tmp/                            # 项目共享临时目录（临时日志/验证产物；后台按 24h TTL 与 200 MiB 上限自动清扫并保护活锁条目，也可用 /ordon clear 手动清空）
  sandbox-cache/<team-name>/<member>/  # 按团队/成员隔离的 Linux bwrap 工具链构建缓存（Cargo/Gradle/Go/uv/mypy/pip/npm；临时成员离职与团队清空/删除时自动回收，也可用 /ordon clear --cache / --all 手动清理）
  teams/<name>/                   # 所有团队统一存放于此（未取名的默认团队即 teams/default/）
    agents/                       # boss.md、角色覆盖 <role>.md 与成员专属人设 <name>.md（可改）
    board.md                      # 根共享看板：boss 写，直属成员与一级部长看（超 800 字截断）
    boards/<dept>.md              # 部门级共享看板：对应部长写，本部门成员与直属子部门部长看（800 字；本部门部长自看 400 字走 lazyScope）
    facts.json                    # 同任务内已完成事实与改动文件共享缓存
    map.md                        # 自动生成的仓库目录与关键符号骨架（<paths.root>/map.md）
    team.json                     # 花名册、部门索引和累计用量，revision 与 tombstones 记录状态转换
    approval.json                 # 待批雇佣申请及其终态
    members/<dir>/                # 成员专属目录（第 1 代为 <department>-<role>-<codename>-<name>，空部门省略；重招第 2 代起追加 -g<N>，撞名退避为 --g<N>）
      session.jsonl               # 成员会话 transcript（不入 git）
      status.json                 # 成员脱敏状态（仅保留工具名）
      notes.md                    # 交接笔记（编号头插最新条目，4000 字上限）
      worktrees/<task-id>/        # 该成员并行写任务的隔离 git worktree 目录
      deliverables/<task-id>.v<N>.md  # 不可变版本化成果（v1、返工 v2+；上限 8000 字）
    departments/<dept-id>/
      worktree/                   # 部门主分支 git worktree（按需懒创建）
    worktree-index/               # 待验收工作树的任务编号、归属部门、基线分支和提交
    tasks.json                    # 统一任务真相源（version=2：未结单任务、状态、交付正文与在途运行快照）
    tasks/<task-id>.md            # 超长任务完整正文落盘（供 get_wf 按需读取）
    workflows.json                # 活跃 `nodes + edges` 工作流控制流图及检查点/环路状态
    archive/                      # 暂离成员与解散部门的现场归档
    logs/
      metrics.jsonl               # 每任务结算指标（耗时/用量增量/缓存命中/费用/worktree/重试；按阈值折叠）
      metrics-rollup.json         # 已折叠历史指标汇总（按任务累计用量与费用）
      task-history.jsonl          # 已结单/停止任务历史账本
      workflow-history.jsonl      # 已完结/取消工作流图历史归档
      timeline.jsonl              # /ordon view 协作消息流水线记录
      token-trace.jsonl           # 回合级 Token 消耗追踪（每轮 API 往返一条）
    handover.json                 # 部长空缺期间攒下的汇报与回执，补任后按序交付
    config.json                   # 可选：当前团队专属配置覆盖（覆盖 rackSize/maxTeamSize/maxDepartmentDepth/cloneInlineTokenLimit/memberCompaction/阈值/超时/bossDelivery/roleModels/roleThinking/codemode/readonlySandbox/view）

.pi/ordon-locks/teams/<name>/   # 跨进程状态锁与 checkout 锁（进程退出自动释放，clear 保留）
```

一个项目目录一套 `.pi/ordon/`；两个 boss 之间不共享状态。支持多团队并行维护：所有团队统一隔离在 `.pi/ordon/teams/<name>/`（未取名的默认团队在 `.pi/ordon/teams/default/`，各自独立保存 `team.json`、会话、任务账本、worktree 及 `logs/` 下的 `metrics.jsonl`、`token-trace.jsonl`、`timeline.jsonl`、`task-history.jsonl`；锁目录统一隔离在 `.pi/ordon-locks/teams/<name>/`）。配置支持三层继承（全局 `~/.pi/ordon/config.json` → 项目 `.pi/ordon/config.json` → 团队专属 `teams/<name>/config.json`）：通过 `/ordon team create` 新建的团队会写入自包含的 `configSnapshot` 快照（基于默认配置解析，不受后续全局/项目配置改动影响），无该标记的手写或旧团队配置仍按原三层继承增量合并。只有用户可通过 `/ordon team` 或环境变量 `PI_ORDON_TEAM=<name>` 切换团队（多终端可各自绑定不同团队，切走时自动 `pause` 原团队运行中任务、切回可 `resume`），对 boss 完全透明；`/ordon clear` 默认清理 `.pi/ordon/tmp/` 临时文件（`--tmp` 等效；仍在使用旧 `.ordon` 状态的项目中，手动 `--tmp`（含默认）与 `--all` 还会清理 `.ordon/tmp/`；`--cache` 与 `--all` 始终只清理 `.pi/ordon/sandbox-cache/`，不碰团队数据），清空指定或当前团队状态请使用 `/ordon team clear [名称] [--force]`（绝不误删项目级配置或其他团队数据与日志）。

## 默认配置

<!-- AUTO-GENERATED:CONFIG:START -->
> 由 `src/team/types.ts` 的 `DEFAULT_CONFIG` 与 `package.json` 自动同步（版本 `v0.9.2` · Node `>=22.19.0`，运行 `pnpm docs:sync` 刷新）。

| 配置项 | 默认值 |
| --- | --- |
| `language` | `"en"` |
| `rackSize` | `6` |
| `maxTeamSize` | `30` |
| `maxDepartmentDepth` | `2` |
| `directSpanRemindThreshold` | `8` |
| `hireApprovalMinSize` | `10` |
| `growthApprovalThreshold` | `0.3` |
| `absoluteApprovalThreshold` | `9` |
| `stallTimeoutMs` | `120000` |
| `taskTimeoutMs` | `900000` |
| `maxTaskDurationMs` | `0` |
| `lowConcurrencyAlertMs` | `1800000` |
| `memberLongTaskAlertMs` | `3600000` |
| `waitTimeoutMs` | `3600000` |
| `notifyCoalesceMs` | `3000` |
| `bossDelivery` | `"auto"` |
| `codemode` | `true` |
| `readonlySandbox` | `true` |
| `deptAutoCheckpoint` | `true` |
| `cloneInlineTokenLimit` | `50000` |
| `memberCompaction` | `{"bili":true,"triggerRatio":0.7}` |
<!-- AUTO-GENERATED:CONFIG:END -->

## 开发

```bash
pnpm install --frozen-lockfile
pnpm check             # 类型检查、lint、单测、文档断言、strip-types 直跑校验（默认精简输出，失败时完整展开）
pnpm check:verbose     # 同 pnpm check，展开全部通过明细（跨平台封装，自动设置 PI_UNIT_VERBOSE=1）
pnpm typecheck         # tsc --noEmit && tsc -p tsconfig.test.json --noEmit
pnpm lint              # Biome 检查 src/、test/ 和 scripts/ 中的 TypeScript 和 JavaScript
pnpm unit              # 整套 Vitest 单测（= vitest run --configLoader native；可传测试文件或 -t <关键字> 筛选，明细看 PI_UNIT_VERBOSE=1；别名 pnpm test，监听模式 pnpm test:watch）
pnpm check:docs        # 文档断言（透传 `-- --verbose` 或 `-- -v` 展开全部通过明细）
pnpm docs:sync         # 从源码实时导出自动刷新 README.md 与 README.zh-CN.md 中的工具/角色/子命令/配置参考区块
pnpm check:strip-types # 校验 rack.ts 及其直接 .ts 值导入链可在 node --experimental-strip-types 下直跑
pnpm analyze:tokens    # 分析 .pi/ordon/teams/<name>/logs/token-trace.jsonl（支持 `-- --cwd / --team / --file / --sessions / --top / --json`）
pnpm probe:roles       # 真起 rack 子进程，校验四个角色的工具集声明与 reviewer 越级 report 上报（需模型凭证）
pnpm probe:bili        # 真起 rack 子进程，用隔离夹具检查 Bili 工具放行与非 Bili 进程环境隔离（无需模型凭证）
pnpm probe:insert      # 真起 rack 子进程，验证成员跑活时再插一条 followUp 不被拒、两条都跑完（需模型凭证）
pnpm probe:generation  # 真起 rack 子进程，验证解雇同名重招时旧会话真被 dispose（需模型凭证）
pnpm probe:reply       # 真起 rack 子进程，验证回执只追加 custom_message、3 秒内不额外触发一轮模型（需模型凭证）
pnpm probe:terminal    # 真起 rack 子进程，验证成员这轮抛出时报告落 failed 并带错误文本（需模型凭证）
pnpm e2e               # tmux 里真跑一遍闭环（需 tmux 与模型凭证）
pnpm dev               # pi -e ./src/index.ts
```

单测全部在 [`test/`](test/) 下按功能域写成 `*.test.ts`（Vitest 4），`pnpm unit`（别名 `pnpm test`）运行 `vitest run --configLoader native`：默认整套跑，也可只跑指定文件（`pnpm unit test/workflow/task-model-tree.isolated.test.ts`）或用 `-t <关键字>` 按标题筛选（监听模式用 `pnpm test:watch`）。Vitest 用 `pool: "forks"` 的 fork 进程隔离——SQLite 文件锁、`process.chdir`、spawn 与信号竞态在独立进程池里最稳。其 fork 数量自适应：独立运行时按 CPU/内存预算伸缩，位于项目隔离目录 `.pi/ordon` 下 worktree 中的检出只使用该预算的四分之一（至少 1 个 worker，且不超过独立运行上限），避免并行运行 `pnpm check` 压垮预算有限的主机；`PI_UNIT_WORKERS` 可覆盖两种路径的默认值。异步失败不会被吞掉：未 `await` 的拒绝会让该文件连同整套 `pnpm unit` 一起红，不存在「跑完了但其实没断言」的静默通过。`pnpm unit` 与 `pnpm check:docs` 默认精简输出（通过时仅打印汇总，跳过项照常显示，失败时完整展开），排查明细时设 `PI_UNIT_VERBOSE=1`（跨平台快捷命令 `pnpm check:verbose`，同一开关也会把 Vitest 切到 verbose reporter 并关掉 `silent`）。需要模型响应的单测一律使用本地夹具（临时 `PI_CODING_AGENT_DIR` + 本地 openai-completions 端点），不依赖真实凭据与环境里的任意 `*_API_KEY`。

[CI](.github/workflows/ci.yml) 在 PR 和 `master` 更新时跨 Linux（Node 22 & 24）与 macOS（Node 24）运行 `pnpm check`、`pnpm build && pnpm version:check`、编译产物 `dist/rack` 的 `--no-experimental-strip-types` 冒烟测试、离线契约与子进程探针（`role-probe --selfcheck`、`pnpm probe:bili`）、`npm pack` 打包内容校验以及离线 TUI E2E 自检/预检，全程无需模型凭证。[CodeQL](.github/workflows/codeql.yml) 在 `master`、PR 及每周定时运行静态安全扫描。[Publish to npm](.github/workflows/publish.yml) 在推送 `v*` 版本标签时完成全套校验、携带 provenance 发布至 npm 并依据 `CHANGELOG.md` 创建 GitHub Release（手动触发默认 `dry_run: true`）。[Release TUI E2E](.github/workflows/nightly.yml) 仅在推送版本标签（`v*`，例如 `git push --follow-tags`）时触发，也可在默认分支手动触发。它安装 Python 3 和 tmux，并使用仓库 Secret `OPENAI_API_KEY` 调用 OpenAI `gpt-5.4`。缺少 Secret 时会记录跳过原因。

`pnpm e2e` 用 tmux 在临时项目里启动 Pi，然后断言 29 项行为，涵盖 boss 建立根任务、首次雇佣免审批直接入册、普通及 56 列终端的状态条与页脚，以及成员修正演示 README 并提交报告。可通过 `--keep DIR`（如 `pnpm e2e -- --keep DIR` 或 `python3 scripts/e2e-tui.py --keep DIR`）把演示项目建在 DIR 的新子目录内，也支持 `--lang zh|en` 固定界面语言。任一断言失败时退出码为 1。

`python3 scripts/e2e-tui.py --selfcheck` 可离线验证判据和审批按键，使用模拟的 tmux 输出及审批状态（`--preflight` 可离线校验 29 项断言注册表）。
