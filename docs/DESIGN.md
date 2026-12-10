# pi-steward 设计定稿（v0.5）

本文件是这一轮讨论的结论汇总，按它实现。改动一律 commit 到本地，**不 push**。

## 一句话定位

前台 pi 会话就是 boss。boss 必须组建并管理团队，默认把实质性开发、调研与审查委派给团队成员，聚焦全局把关、验收合并与交付（极简零碎改动与全局验证 boss 可以亲自执行）。用户通常与 boss 交流，也可以直接与成员交流。成员会话在子进程里运行，团队状态、日志和报告存放在 `.pi/steward/`。

## 角色（按工具集区分，不靠 prompt 自律）

| 角色 | 工具集 | 职责 |
| --- | --- | --- |
| boss | 前台会话，全套工具（含 `plan` / `hire` / `fire` / `dept` / `create_task` / `update_task` / `rework_task` / `get_task` / `finish_task` / `talk` / `worktree` / `board` / `note` / `pause` / `resume` / `wait` / `codemode`） | 全局把关：自建根任务、只读调研、组建团队、默认委派直属梯队（极简改动与全局验证亲自执行）、验收结单、线性合入并交付 |
| manager（部长） | read/write/edit/grep/find/ls/bash/codemode + board/hire/fire/dept/create_task/update_task/rework_task/get_task/finish_task/plan/worktree/talk/note/report/wait | 部门小 boss：维护本部门看板、按需建部门主分支与工作树、拆派本部门及子部门、合入本部门分支（`merge`/`sync`）并向上级汇报（未入部门 worktree 时硬拦直写 git 根仓） |
| worker | read/write/edit/grep/find/bash/ls/codemode + get_task/plan/talk/report/wait | 干活；部门内只可 `talk` 本部门同事与部长（禁止 `talk` boss），做完走 `report(kind="done")` |
| reviewer | read/grep/find/ls/bash/codemode + get_task/plan/talk/report/wait | 只读 + 跑测试，**不能改文件**；可选审查，必说明理由，可越级 `report` 给 boss |
| planner | read/grep/find/ls/codemode + get_task/plan/talk/report/wait | 只读出计划；**可越级上报**给 boss（绕过 manager） |

规则：
- **全员 `codemode` 与 `model-only` 边界**：默认通过 `config.codemode = true` 为前台 boss（模式内自动激活、退出恢复）及 rack 内全部员工会话注册 `createCodemodeExtension({ models: false })` 并开放 `codemode` 工具，让调研与多文件读取可在单轮 QuickJS 沙箱脚本内完成而不把中间大输出塞进模型历史；前后台全部写状态、控制流与管理工具（`wait`、`plan`、`hire`、`fire`、`dept`、`worktree`、`board`、`note`、`create_task`、`update_task`、`rework_task`、`finish_task`、`talk`、`report`、`pause`、`resume`）对称标为 `exposure: "model-only"`，仅纯只读 `get_task` 对 `codemode` 脚本开放。可在全局或项目 `config.json` 设 `"codemode": false` 关闭。
- **成员工具同步请求-响应 RPC（`member_rpc`）与首段人设对齐**：`rack` 成员侧的管理、看板、任务与工作树写工具统一经 JSONL `member_rpc` 请求-响应通道等待宿主同步校验落盘，在当轮 `tool_result` 直接返回真实成功/拒绝信息（零异步 `[from steward]` 回执打断；仅超阈值雇佣弹窗在 `pending` 态立即返回并在用户审批后异步唤醒；等待超 30 秒时 rack 只删除本地等待项、宿主可能仍在执行或已落盘，此时 tool result 以 `status: "unknown"` + 详情与正文都带原请求编号回执并在正文提示先核对状态、勿直接重试，明确拒绝与发送前失败仍是 `status: "error"`）。同时 `context_with_system` 在 Token 0 将宿主默认编码助手 `sections.preamble` 对齐为各角色（`boss` / `manager` / `worker` / `reviewer` / `planner`）专属人设，消除顶层身份冲突并保持跨轮字节级缓存稳定。
- **成员 RPC 重投去重（`handleMemberRpc`）**：宿主入口对同一成员的 RPC 做两层在途保护——同 `requestId` 的已完成回执直接回放（覆盖通道重投/重复帧），换号但同形的请求（成员 + 除 `requestId` 外键序归一的完整载荷）合并到仍在执行的第一次，迟到回帧仍正常写回。**只在第一次仍执行时合并**：第一次完成后同形再来的调用视为真正的新请求照常执行；已完成回执缓存上限 200 条、内存不落盘；代次/失效校验先于去重，缓存不绕过权限。
- **回执逐级回**：谁派的活，回执先回给谁（`replyRoute()` 按 `PendingTask.assigner` 算）——
  boss 派的回到 `[reply from X]` 对话；manager 派的回到该主管会话（`pool.insert`，followUp：主管空闲时当场醒来汇总），由它汇总后上报。
  主管离任后，原主管派出的任务回执归原部门交接。没有部门可交接时，回执回到 boss。
- rack 根据 `config.memberCompaction` 控制员工侧上下文压缩（不影响前台 boss）：`memberCompaction.bili` 默认 `true`（识别并放行宿主已安装的 `billion-context` 扩展及其上下文工具，未安装时自然不引入；设为 `false` 时在 `extensionsOverride` 彻底过滤 `billion-context` 并关闭其工具放行）；同时通过代理 `SettingsManager.getCompactionSettings` / `getCompactionReserveTokens`，按当前模型 `contextWindow` 将 Pi 原生自动压缩上限收紧到 `memberCompaction.triggerRatio`（默认 `0.7` 即 70% 窗口触发，`0` 关闭）与可选 `memberCompaction.maxTokens` 中更紧的值（且不松于用户 Pi 原生 `reserveTokens`，并以 `keepRecentTokens + 4000` 托底防压缩死循环）。协议显式指定的工具清单优先。
- **角色与成员级模型/思考强度分层（含多级部长继承）**：支持用户级 `~/.pi/steward/config.json` 与项目级 `.pi/steward/config.json` 合并（项目优先，`roleModels` / `roleThinking` / `managerModels` / `managerThinking` 均按键合并并支持 `""` / `null` 清除全局覆盖），`hire` 与 `team.json` 支持单人 `model` / `thinkingLevel` 覆盖（支持 `provider/id`、裸 `id` 与尾部 `:thinking` 后缀）。部长按部门嵌套深度（`1..maxDepartmentDepth`）逐级查找 `managerModels[depth]` / `managerThinking[depth]`，未配置时沿部门父链继承直属上级（含上级单人覆盖 → 上级层级配置 → 兼容旧 `roleModels.manager` → 前台 boss）；非部长角色未单独配置时跟随前台 boss 当前模型与思考强度，并在 `model_select` / `thinking_level_select` 切换后于下次派活前平滑重绑；rack 经 `ModelRuntime` 校验模型与凭证，未命中或无凭证时回退 Pi 默认模型并发出 warning 日志事件，不阻断任务执行。
- **只读是约定，不是沙箱（已接受风险）**：`reviewer` 的白名单里有 `bash`，Linux + `bwrap` 可用环境默认通过 `config.readonlySandbox = true` 对只读成员的 `bash` 套 `--ro-bind / / --tmpfs /tmp` 内核只读挂载；但这层挂载**不是「`/tmp` 常驻可写」**：`--tmpfs /tmp` 只有**单条命令生命周期**（`sandboxCommand()` 一条命令一组参数），写进 tmpfs 的内容命令结束即丢弃，**不跨下一次 bash 调用保留**；而 cwd 本身落在 `/tmp`（或 `TMPDIR`）下时 `covered()` 会跳过 `--tmpfs /tmp`（否则会把 cwd 一起遮住），此时整个 `/tmp` 随 `--ro-bind / /` 一起只读——所以「在 `/tmp` 建夹具、下一条命令再读」在沙箱里必然 ENOENT，夹具要在同一条命令里建好用完。另外在非 Linux、未安装 `bwrap`、禁用 user namespace 或显式设 `"readonlySandbox": false` 时退回角色约定，不构成跨平台强制隔离。审查需要跑测试，所以这个口子故意留着；跑不可信代码时用一次性 clone / 容器，重要分支先提交再用 `git diff` 兜底。
- 协作原语与成员动态状态块见 [`docs/TASK-MODEL.md`](TASK-MODEL.md)：`create_task` 正式派活（含 Boss 自建根单与在任部长直属指挥门禁 `checkBossDirectCommandGate`）、`update_task` 修订未结单任务契约、`rework_task` 显式打回返工（2400 字上限并持久化 `[最新返工要求]` 至 `[TASKS]`）、`plan` 全员 2～8 步三态自驱清单（传 `[]` 清空）、`finish_task` 统一验收结单、`talk` 纯沟通纠偏与澄清（不动工单状态）、`report` 向上汇报与交卷（必填 `kind: "progress" | "blocker" | "done"`，单工单 `done` 自动绑定 `taskId`）。越级上报（`report({ to: "boss", text, kind })`）默认给 reviewer / planner（`canEscalate`）；部门内普通 worker 与子部门部长仅在 `severity: "critical"` 且附非空 `reason` 时允许越级上报并抄送直属上级。`kind: "progress"` 以 `[progress from <codename>] (… · 仍在执行中)` 非打断投递（上级空闲/等待时立即唤醒，不打断正在进行的回合），`kind: "blocker"` 走高优打断。所有成员与 boss 统一共用 `LiveContext` 单块双层 `scope` / `lazyScope` 尾部重锚机制承载最新 `[BOARD]` / `[TEAM]` / `[TASKS]`：强一致字段（如成员自身任务/笔记、Boss 首建/告警/审批/外部 CLI 变更）立刻重锚，弱一致字段（如 Boss 自身工具变更、成员 `[TEAM]`/`[BOARD]` 广播）走压缩便车 + 33 轮漂移上限兜底（`plan` 更新绝不触发重锚，仅在既有重锚发生时顺带渲染于 `Current` 下方）。
- 审查是**选审**：boss 派活时决定要不要 reviewer，不要就在报告里写一句"没审，因为…"。

## 层级

三层：`boss → 部长 → worker/reviewer/planner`。**部门必须有部长**，部长由 boss 建部时指定（`/steward dept new <部门> <部长>`），
可以用 `talk` 和 `note` 联系其他现任部长，用 `report` 与 boss 沟通；其他部门的普通成员由各自部长管理。部门及成员归属跨任务保存（`team.json` 的 `departments`），
**不在任何部门 = 直属 boss**（`department: ""`）：它们直报 boss，也没有管理权。

- **多级建部、工单过户、跨角色记忆蒸馏与空壳解散**：建部必须带一名**已在岗**的成员当部长（`createDepartment()` 会拒「没有成员」）。boss 可建一级或子部门并调配全员，未达 `maxDepartmentDepth` 的现任部长也可在本部门下划建直属子部门、任免子部长；建部或调入有部长部门时，发起人（及同批卸任原部长）派给调入成员的未结单工单自动过户给目标部长收口（新部长本人名下工单保持原上级验收，用户直派工单不劫持，同步迁移用量桶部门归属与已缓冲回执）；凡跨角色切换（`prevRole !== nextRole`，含升任部长与卸任回落），系统自动走与 `cloneFrom` 同源的认知蒸馏（`src/workflow/clone-seed.ts`），在原会话文件上只追加 `parentId: null` 的新根分支以清空全部旧角色对话、思考、注入块与非只读/管理类工具历史、仅保留去重只读调研与近期结论（超过可配阈值 `config.cloneInlineTokenLimit`，默认 `50000` tokens 时走 Pi `generateSummary` 压缩），且历史分支的全部 `usage`/`cost` 条目原样保留、不破坏计费单调水位线；无在岗成员、无子部门、无待交接积压且无未合入工作树的空壳部门可通过 `dept({ action: "dissolve" })` 安全解散（自动清理空部门主分支 worktree 与部门看板）。
- 部门授权基于稳定成员名、代次和当前部长。部长只可在本部门管理与招聘普通成员，批准其招聘申请前重新核对申请人的身份和职务。
- 部长离任时保留部门及空缺记录。boss 可用 `/steward dept lead <部门> <成员>` 补任，或用 `suspend` 解散。主动汇报按发送时的在岗花名册计算上级。
- 空缺期间的汇报与原部长派出的任务回执按部门落盘。补任、复任或项目恢复时，从 `handover.json` 按到达顺序逐条投递。`readHandover()` 保留原记录，rack 确认消息已写入当前部长的会话后才 `acknowledgeHandover()`，投递失败可重试。交接 ID 让同一会话识别重复投递。[handover.ts](../src/workflow/handover.ts)
- **老数据迁移**：`general` 曾是兜底部门，既表示「默认分组」又表示「没有部门」。加载时
  `migrateDirect()` 把它迁成直属 boss，之后层级不再含糊。

## 并行写与隔离

同一目录里的多个写任务会互相踩对方的半成品 diff，所以**并行**写任务各占一份临时 git worktree（`src/workflow/worktree.ts`）：

- 判定（`needsIsolation()`）：同一事件循环内的派活先排队，再按不同的写者决定目录。Git 主目录已有写者开工时，后续默认写任务等待它结束；若调用 `create_task` 显式传入 `isolate: true`，则跳过主目录等待并直接为该写任务分配独立 worktree（适用于跨轮/跨部门交错派活）。派活声明的 `files` 与其他成员在途写任务存在文件或父子目录重叠时，`findFileOverlaps()` 会在派活结果中返回非阻断的重叠预警。单个写者、非 Git 仓库和 detached HEAD 使用主目录；例外是部门内 `worker`：所属部门已有部门主分支工作树（或派活人是本部门部长、由 `isolateFor` 懒建）时一律强制隔离（`requiresDepartmentIsolation()`），从部门主分支切出任务 worktree，也不必等主目录写者。
- 建（`createWorktree()`）：从当前分支切出隔离分支（缺省团队 `steward/<taskId>`，命名团队 `steward-team/<队名>/<taskId>`，见 `worktreeBranchPrefix()`）到 `worktreePath(root, taskId, teamName)` 算出的目录（`src/project/paths.ts` 的 `stewardRoot()` 统一将所有团队定位在 `.pi/steward/teams/<队名>/worktrees/<taskId>`，未取名的默认团队在 `.pi/steward/teams/default/worktrees/<taskId>`），并在仓库已忽略 `node_modules/` 且主仓存在依赖时通过 `projectWorktreeNodeModules()` 建出**真实目录 + 逐包/逐 `.bin` 共享符号链接**（指向主仓 `node_modules` 内的同一份文件，只靠 `worktree-guard` 拦写入、不做文件系统级只读挂载；跳过 `.pnpm`、`.modules.yaml`、`.pnpm-workspace-state-v1.json` 等包管理器内部状态文件，`.bin/` 与 `@scope/` 也建成真实目录、再逐条目软链，避免写入穿透主仓），避免成员手工整目录软链导致主仓依赖被改写。直接建树时主目录有已跟踪文件的未提交改动就拒绝。并行派活使用 `allowDirty`，每份 checkout 从同一个已提交的 HEAD 建立，主目录已有改动留在原处。
- 同一成员的任务串行执行。`RackProcess.setDir()` 等 rack 确认切换目录，重建时沿用成员会话；隔离任务收尾时 `RackPool.setMemberDir(member, undefined)` 改走 `RackProcess.releaseDir()`（`release-dir` 帧）只释放隔离会话与 checkout 锁而不急切在主目录冷启，下次派活再按实际目标目录惰性启动，同 rack 内按配置文件时间戳共享 `ModelRuntime`。成员仍有在途回合、等待态或待注入 steer 时 rack 拒绝释放，并以 `reply.error` 把原因原样回给宿主（`releaseMemberDir()` 返回 `confirmed: false`），会话与目录登记一并保留待重试。等待任务结算且成员离开隔离目录后，才能合并或丢弃。派活/重绑前宿主还会校验登记目录仍可用（`RackPool.dirUsable()`）：目录已被合并、丢弃、手工清理，或登记了 checkout 锁却不是完好的 git worktree 时，`ensureBoundMember()` 释放旧隔离会话、`onWarning` 显式告警并**拒绝为该成员启动会话**——不回落到项目主目录，避免下一次 bash 直接改写根主分支；目录登记保留，前台重新 `setMemberDir()` 到新建 worktree 后即自动恢复。「完好的 git worktree」只做文件系统校验、不拉 git 子进程（`gitWorktreeIntact()`）：`resolveGitDir()` 只返回**实际 Git 元数据目录**：`.git` 是目录（或软链到目录）时就是 `join(cwd, ".git")` 本身，是 gitfile（或软链到 gitfile）时取其 `gitdir:` 目标；一次 `statSync` 跟链并 catch，坏链/链环（`ELOOP`）/FIFO 一律失效。之后按「私有 + 公共」两处判活：gitdir 必带 `HEAD`；带 `commondir` 的链接工作树只要求公共目录有 `objects/` 与 `refs/`（不额外要求公共目录带 `HEAD`），没有 `commondir` 的 gitdir 按 Git 语义当独立仓库，须自带 `HEAD`+`objects/`+`refs/`。结构判据对齐 Git `is_git_directory()`，不解析引用本身：合法未出生分支（`refs/` 在、引用尚未出生）与无文件污染的空 `git init` 照常放行，只有 `HEAD`+`objects/` 的半截 gitdir 被拒（实测 Git 报 `not a git repository`）——`git worktree prune` 或父仓 `.git/worktrees/<name>` 被删后目录和指针文件都还在，只看存在性会把改动写进永远合不进去的现场。读这两处元数据都走「判型与读取同一个非阻塞 fd」（`readRegularFile()`，与 `team.ts` 看板读取同法）：FIFO 占位不会把前台阻塞在读上，并发删除/不可读一律按失效走既有的释放+告警+拒绝。
- `show` 预览已提交、暂存、未暂存和未跟踪改动，截断时提示查看原工作树。`mergeWorktree()` 要求目标目录当前分支等于登记的基线，自动快照工作树内未提交改动（员工在隔离 `worktree` 内无需手敲 `git commit`），并采用**两层合并策略**：合入内部部门主分支（`isNestedTarget`）及 `syncWorktree()` 固定走三路 `git merge --no-ff` 以保留兄弟分支公共祖先；合入用户根主分支默认走 `git merge --squash` 产出一笔干净的单亲线性提交（支持自定义语义提交标题或显式切换 `strategy: "no-ff"`；判暂存与提交都限定在项目路径，主目录预暂存的 `.pi/steward/*` 状态文件不会被卷进这笔提交）。对嵌套部门目标显式传 `strategy: "squash"` 会在任何 Git/目录变更前直接拒绝并保留现场，不静默降级为 `no-ff`。目标与策略统一由 `resolveMergeTarget()` 按 canonical 路径判定（消重复分隔符/软链接，旧记录 `parentPath` 指向根别名仍按根目标）；CLI、boss 工具与运行时入口（含默认提交名与根/嵌套合并后的 `map.md` 刷新、主目录写者互斥）都调用同一判定，因此非法嵌套 `squash` 不会先释放驻留目录再报错，旧记录 `parentPath` 指向根别名也不会漏掉默认命名与骨架刷新；任务没有隔离记录时直接报「没有隔离 checkout」。合并成功后由 `removeWorktree()` 清理。
- 合并结果以 `newCommit` 区分「本次是否真的新增提交」：`squash` 由本地状态直接判定（无暂存差异 `false`、commit 成功 `true`），展示用 HEAD 读不到也不阻断合并、更不参与真假；`no-ff` 仅在合并前后都读到可靠完整 OID 时比较，任一不可读即 `undefined`（状态未知）。回执对 `false` 统一写中性「本次没有创建新提交（目标 HEAD …）」，且不宣称树内容相同即历史已合入；未知写「无法确认本次是否创建新提交」；`true` 才报「已合并回 …（SHA）」。清理结果始终如实给出。默认 squash 无暂存差异（`newCommit === false`）且 `unmergedCommits > 0` 时不清理：空提交、净零改动与此前手工 `squash` 的独有历史都不是基线祖先，回执说明依据并给出「`strategy: "no-ff"` 保历史 / 确认废弃后 `force: true` drop」两条收尾；若此时仍有被忽略交付物，保留回执必须像正常路径一样点名清单，并提示 `force: true` drop 会连同未纳入提交的交付物一起删除。空分支（0 个独有提交）与已是祖先的分支照常清理，真实 `squash` 有新提交与 `no-ff` 未知态按原语义清理。
- 任务编号、路径、基线分支及提交保存在 `worktree-index/`，启动后按 Git 工作树恢复。旧记录缺少可信基线时仍可查看。`clear` 会保留尚待验收的工作树。
- 恢复与幂等：部门主分支懒建是幂等操作——调用前已无就绪记录，建树失败后重新读到的就绪部门树必来自并发赢家，按 `created: false` 返回（不再把部门树报成「已有待验收 worktree」，派活与 `worktree init` 不因一次抢占位失败而整体失败）。索引丢失时 `loadWorktrees()` 的 adopt 兜底按 `dept-` 前缀恢复 `kind: "department"`（普通任务恒为 `t-<时间戳>-<哈希>`，`department` 与 `parentTaskId` 不可反推，一律不猜）；缺基线记录的下级无法证明自己不是下级，因此部门主分支的 `drop`/`merge` 对同状态目录里任何 `base === ""` 的记录保守拒绝，丢弃文案区分「无法确认是否还有未合入内容」与「确有未合入内容」。`settleWorktree` 在成功但现场仍保留（零提交 `squash`、被忽略交付物、`no-ff` 保历史）时重新绑定刚释放的驻留部长并在回执点名；批量丢弃跳过仍有成员驻留的目录并点出成员，其余照旧由深到浅处理。
- checkout 锁分两层：前台派活持共享锁，rack 拿到目录后再持一份，`merge`/`drop` 要独占。前台退出不影响 rack 持有的锁，另一个实例也不能动正在使用的目录。`prune` 先按快照筛选候选，但在拿到每个 worktree 的独占锁后必须按**执行凭据**重判在途：账本行上仍挂着未结算的 `run`（在途/排队/返工登记）或无 sessionId 返工登记写下的 `worktreeClaim` 目录认领；两者由 `clearTaskRun` 在交卷/失败/停止/结单/恢复清理时同时清除。`worktreeClaim` 落盘时带认领者 `ownerPid` 与实例 `ownerInstanceId`（均为可选字段，旧账本无此字段照常读取、按旧语义处理不受影响）；非暂停停机时主动释放本实例无 `run` 的认领，恢复清理按**认领者进程与同进程实例是否仍活跃**判定：跨进程 `process.kill(pid, 0)` 命中且非 Linux 僵尸态（`EPERM` 等无权限错误算活）保留，仅 `ESRCH` 或僵尸态判死才清；同进程带 `ownerInstanceId` 时已停机或本实例已离队残留直接清、另一仍活跃实例保留，不带 `ownerInstanceId` 的旧记录/手工固件保守保留；探测本身出错保守按活。因此另一前台/进程仍在跑的认领不会被并发的 `resumeTasks` 误清，崩溃、正常退出或同进程切换会话/停机留下的认领则可安全清理并可重新认领。`merge`/`drop` 的只读预检与独占锁内终判、`prune` 的锁内复判共用这一判据（显式 `force` 仍绕过 drop 的凭据与有效内容检查），因此旧 `active` 行只要已无凭据（如旧版本失败单）就不得再挡住验收与清理，而 `queued` 行（`82e304c`）与无 sessionId 返工认领仍受保护。已交卷行（`state === "pending_review"` 或 `reportedDone === true`）上的残留 `run` 是报告发布收尾窗口（报告 rename 与摘 run 在 `settleDeliveredReport` 里，跨前台发布时 `run.sessionId`/`started.at` 对不上就不摘）：报告未落盘时凭据闸仍拒绝，但文案说明「正在发布、请稍后重试」，不得写成「任务还未完成、请恢复原会话继续任务」。
- 已交卷待验收（`pending_review` 且 `reportedDone`，`isDeliveredAwaitingReview`）的行**不再算执行凭据**：交付登记与收尾是两步，任一步被跳过（如返工轮还没起跑成员就先 `report(done)`，起跑侧的 `ownershipOfRow(..., START_STATES)` 只认 `active`/`queued` 因而拒绝起跑）都会在行上留下一份未回收的 `run`，它若被当在途就会把 merge/drop 卡成永久的「任务 X 还未完成」，重启还会被 `resumeTasks` 当成未结算中断整轮重跑。该判定只认账本 `state`/`reportedDone` 两字段加上「报告文件在盘上」（不看报告新旧：`isTaskReportSettled` 只回答「收尾报告是否本轮落盘」，报告未刷新的返工轮残留恰好恒为假；但报告文件压根不存在说明收尾被写失败/abort 中断，仍必须留在在途里让重启补写一轮）；排队中（`started` 尚未写入）的返工轮被交卷短路时同样要发布报告并 `clearTaskRun`，既有残留行则由下一次账本写入按 `clearTaskRun` 自动清掉。返工/恢复复用既有目录时也在该目录共享锁内复查索引与目录存在后才登记账本（含认领），二者互斥：另一进程在「快照」与「独占锁」之间重新登记的凭据不会被旧快照清掉，反过来目录已被清理/合并独占时登记明确拒绝且不写账本、不发通知（否则后续 `isolateFor` 会报原 worktree 不存在）。隔离 worktree 内同时挂载 `worktree-guard`（`src/rack/worktree-guard.ts`），在 `tool_call` 硬拦 `git stash`（防多 worktree 共享 `.git/refs/stash` 栈并发串改他人目录）、包管理器安装/改写依赖命令与整目录 `ln -s ... node_modules`，并自动注入 `pnpm_config_verify_deps_before_run=false` 防止 pnpm 12+ 在 `pnpm check`/`pnpm unit` 前隐式重装破坏主仓软链。
- 冲突：**不自动回滚**，worktree、分支与目标目录里的冲突标记都保留（三路合并识别 `MERGE_HEAD` 提示 `git merge --abort`，根分支 `squash` 合并识别 `.git/SQUASH_MSG` 提示 `git reset --merge`），`conflicting` 列出冲突文件给回执。
- 入口：boss 的 `worktree` 工具 / `/steward worktree list|show|merge|drop|prune`；部长持有本部门 `worktree`（`init`/`list`/`show`/`merge`/`sync`/`drop`/`prune`）：按需建立本部门主分支并切入部门工作树，验收合入下属/子部门分支到本部门主分支，上级前进冲突时调 `sync` 在部门工作树内自解，严禁越权自合上级或根主分支。`prune`/不带 `force` 的 `drop` 的安全判据按 `base..HEAD` 的提交计数：`ahead > 0` 一律保留（空提交、净零改动或手工 `squash` 的独有历史不会被内容比较“证明”成已合入），`ahead === 0` 才继续检查被忽略交付物；缺基线、缺目录等不确定情形仍保守保留。显式 `merge` 成功后的清理不受影响；因被忽略交付物保留现场时，移走需保留文件后可重试 merge，重试成功且无待取回文件时才清理（不保证基线或分支状态变化后成功，也不把文件相同当作历史已合并）。
- 统一任务账本：`.pi/steward/tasks.json`（version=2）通过 `TaskStore` 作为唯一任务真相源统一管理未结单任务与在途运行快照 `run`，并自动兼容迁移旧 `assigned-tasks.json`。`update_task` 更新超长正文时先在同锁内原子替换 `taskFile`，再提交账本；账本写失败就在释放锁前恢复旧正文，长转短则等账本成功后才删旧文件，避免「新正文配旧账本」或悬挂引用；进程关闭期直接拒绝该外部入口，不进入 `TaskStore.mutate(closing)` 的不落账回调。迁移权威边界以**已迁移事实**为准而不是旧包是否存在：v2 头 `legacyMigrated` 记录所有已迁移的旧单编号，旧包只补这份名单之外的行——迁入过、之后被结单/停活从 v2 删掉的行不会因旧包残留而复活。**标记只增不减，且只认两种来源**：本次读旧包的凭据（map 就是那次读读出来的），或该行确实已在主表里；自备 map 的写盘不得给没合并过的行盖「已迁移」章（否则下次读把它隐去、再写一次就把旧包删掉=丢活）。旧版本写的 v2 头没有名单时，升级首读靠**结单历史**（`task-history.jsonl`，含旧位置文件）认出已终结的旧行，不复活；历史证据的边界是只在旧包里存在「主表没有、也从未迁入」的孤儿行时才读历史，且只认**终结态** `done`/`cancelled`/`stopped`（与 `task-history.ts:isValidOutcome` 同口径，缺 `outcome`/其他值一律不算证据，不能把有效旧单隐去，坏行跳过）；`taskId` 全仓唯一且不回收故只认 id 不看角色/`target`，历史按 500 行压缩、被裁掉的极旧结单记录无法凭历史识别——那类行退回「从未迁入」可见（只补回不隐去，也不删旧包）。反过来的边界同样硬：**没有迁移证据的孤儿行**（旧包有、主表没有、历史认不出，且主账本本身已存在）补回可见，但只记进 v2 头 `legacyUnverified`，**不写** `legacyMigrated`、**不删**旧包（字节原样保留），绝不因为「本次读把它补进了主表」就当成迁入证据（否则首写盖章、再写就把旧包删掉，永久失去修复依据）；它拿到终结证据（结单/停活历史）后自然转为已迁移、旧包才可清理。主账本压根不是 v2（文件不存在或还是 v1 旧快照）时旧包是唯一真相源，合并即迁移、照常记账并可清理。旧格式 `tasks.json`（version=1 运行快照）的 `state` 口径与 v2 不同：缺省归一 `active`、显式写了合法值照旧保留、写了非法值按迁移兼容**逐行跳过**并给出一条点名诊断（其余行照常加载，按 v2 落盘时不再包含这些行）；v2 主账本仍是唯一真相源，单条 `state` 非法即整份报坏，旧包仍按记录级容错。前台 `readTaskLedgerState` 与 rack `readDiskTaskLedger` 对同一份 v1 快照必须给出相同可见性与诊断（`test/workflow/task-store-format-and-recovery.test.ts` / `task-store-legacy-package.test.ts` / `task-store-v1-snapshot-settle.test.ts` 的 F/G 系列锁住）。只有**解析成功且每条记录都已迁移**的旧包才会在写盘后清理，并额外核对旧包**字节级** SHA-256 指纹与读取时一致（字符串指纹会被「解出同一字符串的另一份字节」骗过，读后被改过一律保留）；0 字节、坏 JSON、version 不是 1、记录缺 `taskId`/`target` 时同样保留旧文件字节并给出一条可读告警（同一个坏文件只报一次），主账本照常加载不受阻断，v2 总是先落盘再考虑清理。
- 团队目录统一布局（`.pi/steward/teams/<name>/`）与共享临时区（`.pi/steward/tmp/`）：所有团队（含未取名的默认团队 `default`）的状态、花名册、会话、任务账本、工作树与日志均统一隔离在 `.pi/steward/teams/<name>/`（跨进程锁统一隔离在 `.pi/steward-locks/teams/<name>/`）；项目根 `.pi/steward/` 仅承载项目级共享文件（`config.json`、`active-team`、`tmp/`、`teams/`）。`.pi/steward/tmp/` 供 Boss 与成员存放临时日志与验证产物（隔离工作树内亦放行写入），后台定期按 24 小时 TTL 与 200 MiB 体积上限自动清扫（保留最近 1 小时活跃条目、不跟符号链接），用户也可随时运行 `/steward clear` 纯粹清空 `tmp/`；清空团队状态归口至 `/steward team clear [名称] [--force]`，绝不误删项目级配置与其他团队数据。新旧目录并存（`.pi/steward/teams/<name>` 与 `.steward/teams/<name>`）时以新位置优先，旧位置 `teams/<name>` 兜底，不再平铺在 `.pi/steward/` 根下。
- 回执投递：回给主管的回执走 `pool.insert`（followUp），空闲主管会立刻醒来汇总；`pool.say` 只写不醒，用它会让人误以为回执丢了。

- 状态文件一律原子替换（`src/project/atomic-file.ts` 的 `replaceFileAtomic`）：同目录临时文件经 `O_CREAT|O_EXCL` 独占创建（同名已被占用时改用私有随机名，不接管别人的路径）→ 写入 → `rename`；`rename` 失败或写入回调里补读/追加/钩子抛错时只删本次创建的那份临时文件并原样抛错，旧目标内容不动。是否清理只看「本次是否独占创建/明确拥有」，不靠写前 `existsSync` 判断。目标已存在时临时文件沿用目标 mode；目标不存在时以本次 `O_EXCL` 创建 inode 的实际 mode 为权威（父目录 POSIX 默认 ACL 可能得到 0640，不能仅用 umask 重算）。仅当写阶段实际缺 owner 写位时才临时补 `0o200`，写毕恢复权威 mode 再 rename；正常 owner 可写的入口不额外 chmod，group/other 权限不放大，也避免无谓的 ACL mask 变动。`/steward init` 的模板独占创建沿用同一归属判定：先只读 stat 目标，已存在就直接回报不建目录/tmp（0400 模板与只读目录均免写）；写入复用 O_EXCL 已打开的 fd，因此 umask 0222 或默认 ACL 去掉 owner 写位的 0444/0440 临时文件也能写完，发布沿用内核实际 mode；部分写入失败只清理本次创建的 tmp，不接管同目录同名旧普通 tmp；存在检查后并发发布的目标仍由 `link` 的 EEXIST 判定为已存在，独占 tmp 不继承并发胜者权限。

为什么不是「写任务就隔离」：多一份 checkout 有代价（成员看不到主目录的新提交、多一份要清理的目录），单人/串行时它只降低效率。

## 会话等待与退出

- boss 和成员单独调用 `wait({ tasks?, mode? })`（取消模型自选秒数，内置 1 小时兜底唤醒；无在途任务或待回复事项时直接拒绝），工具结果以 `terminate: true` 结束当前模型轮。默认一律 `mode: "any"`（即使传了 `tasks` 也不隐式切汇聚；任一完工回执、阶段进展 `report(kind: "progress")` 或用户消息立刻唤醒，1 小时兜底到期自动附带 `formatActiveProgress` 在途实时进度快照）；仅 boss 与 manager 显式传入 `mode: "all"` 时在前台 `WaitBarrierManager` 登记汇聚屏障，缓冲常规完工回执直到全部目标完工或到期后合并投递，紧急失败/卡死/阻塞 `report` 与用户介入仍立刻打破屏障并合并刷出，成员暂离时未投递缓冲转入部门交接簿。已经排队的消息会先送达，空闲后才安排一次到期唤醒。
- rack 将等待中的成员标为 `waiting`，保留派活编号和目录，暂停任务执行计时。非 `waiting` 期间，`taskTimeoutMs`（默认 15 分钟，`0` 为关闭）按**无活动续期**工作：收到 `text_delta`/`tool_start`/`tool_end`/`request_start`/`request_end`/`agent_start` 等事件自动刷新计时，避免正常干活的长任务被 900s 误杀；另支持可选的 `maxTaskDurationMs`（默认 `0` 不限）限制单任务总活跃时长。真正超时时 `RackPool.runTask()` 先在 `abort` 前抓拍卡住的工具与密钥脱敏命令摘要（`TimeoutDiagnostic`），再主动 `abort` 后台成员会话并返回 `failed`，防止前后台状态撕裂；超时现场同步写入失败回执、任务报告，并在下一次给同代次成员派单或返工时自动附带一次（`[上一轮超时现场]`），避免成员不知卡点而原样重跑死锁命令。回执、交接或用户追问进入原会话。只有任务真正结算后才生成报告。
- 已接受的派活按队列顺序写入 `tasks.json`，关联发起它的 Pi 会话。Pi 退出时关闭 rack，未完成记录和目录保留，等待计时取消。原会话收到用户的「继续」后，按原任务编号、成员会话和目录恢复。挂起的工作树仍受验收保护，可在明确停活后处理。
- 宿主向 rack 发请求（`RackProcess.dispatch()`）时，`stdin.write` 的同步抛错与异步写回调报错都立即撤销该 `id` 的 pending 登记、清掉超时计时器并以原错误拒绝调用方；正常答复先到时迟到的写失败回调只让位，同一 `id` 只结算一次，并发请求各清各的。

## 团队初始化与 `Task + Plan` 解耦

进入 steward 模式后，`context_with_system` 将状态块按尾部锚定方式注入（慢变 scope 未变时跨轮原地冻结，`[TEAM]` 只放稳定编制，不放实时忙闲与工具态），避免频繁重锚击穿整段历史的 prompt cache。状态块是 `display:false` 的 `custom` 消息，随请求重放、不落盘。

```
[STEWARD ACTIVE team=0 planned=no]
[GOAL]
…
[NOW]
团队还是空的：先只读调研并调 create_task({ target: "boss", goal: "..." }) 立项，再调 hire 提交首批雇佣申请，等用户批准入册后再改文件或向成员派活。
```

立项阶段无计划确认弹窗：用户日常闲聊问答由 boss 直接回复；实质性需求由 boss 调 `create_task({ target: "boss", goal, ... })` 自建根任务（需求演进可调 `update_task` 修订），预计 ≥ 3 步时调 `plan` 维护 2～8 步三态清单（`[]` 清空）。**空团队完成首批雇佣审批之前，`write`/`edit` 一律被拦**（`runtime.blockedFromEditing()`，`tool_call` 钩子经 `draftToolGate()` 返回 `block`）；`bash` 走 `runtime.shellGate()`：沙箱可用时**每一条**命令都换成**只读沙箱**跑（`bwrap --ro-bind / /`，整个文件系统只读、`/tmp` 换一份只活这条命令的 tmpfs，写完即丢、不跨调用保留；cwd 在 `/tmp` 下时连这份 tmpfs 都不挂，`/tmp` 也一并只读），调研照常出结果但写不动文件。为什么不再靠黑名单：`find`/`fd`/`rg`/`sort`/`less`/`git grep` 每个都带能写文件或执行命令的开关（`fd -x`、`rg --pre`、`find -fls`、`sort -oFILE`、`less -o`、`git grep -O`），而且审计已实测打穿 —— 沙箱不可用时**退回严格白名单**（`isReadOnlyCommand()`，只放行明显只读命令，其余一律拦）。`powershell` 在 Windows 上没有 bwrap，只走白名单那一档。

**必须组建团队**。花名册为空时，首次雇佣由用户无时限审批，成员入册后再实施。已有团队跨任务复用，招完少于 10 人直接入册，复用团队全程零弹窗。**默认委派为主，极简改动与全局验证 boss 可以亲自执行**：实质性开发、深度调研和独立审查优先委派给团队成员，仅极简零碎改动或全局把关步骤由 boss 亲自承担。

实现见 `src/workflow/inject.ts` 的 `buildStewardState()` / `escapePromptPayload()`，注入点在 `src/extension/steward.ts` 的 `context_with_system` 处理器。
状态块形状：

```
[STEWARD ACTIVE team=2 tasks=1]
[TEAM]
Departments (assign first): 老周(manager)/docs
docs reports (coordinated by 老周): worker×1
[TASKS active=1]
Current: t-abc1 [active] from=user
  修复 README 里的错字
[BOARD]
…
```

`[NOW]` 采用事件驱动策略：仅在花名册为空、待批/拒批、缺根任务、团队暂停或成员卡死告警时按需注入；已组队且已建根任务的平稳运行期不再每轮重复注入 `[NOW]` 说教。

## 命名

- `name`：稳定 ASCII id（文件目录名、会话文件名），如 `w1` / `docs`。
- `codename`：用户与 boss 真正叫出口的名字（阿岩 / 小满 / 老陈）。必须像人名，岗位名（worker/docs/fixer/dev）直接打回。
- 面板与对话里一律用 codename；文件系统一律用 name。

## 批量招人/开除

- `hire({ members: [{name, codename, role?, department?}, …] })` —— `department` 留空 = 直属 boss；
  进一个还不存在的部门时要么只招一个人（先落位，部长等补任），要么同批带 `role: "manager"` 的部长
  （`checkDepartments()` 把关）
- `fire({ names: [...] })`
- `/steward dept`、`/steward dept new <部门> <部长>`、`/steward dept lead <部门> <成员>`、`/steward dept suspend <部门> [说明]`
- 审批按本批结束后的总人数判断。已有团队扩至少于 10 人时整批免审批，达到 10 人后单批达到现有规模 30%（向上取整，如 10 人时一次招 3 人及以上）才需审批。
- **初始团队（空团队第一批）一定审批**：团队组建是用户拍板的事。早期版本把空团队当"开张免审"，
  结果模型一个框都没弹就上线三个成员（用户实测反馈）。判定见 `src/team/hire.ts` 的 `current === 0` 分支。
- **审批先落盘再弹窗**：`hire()` 把申请写到 `.pi/steward/approval.json` 后打开审批框。
  `ctx.ui.select` 区分同意、明确拒绝和 Esc 暂缓。待批没有时限，重开会话自动恢复，`/steward status` 也可重开。
  待批时保留原申请。用户同意后复核花名册、批次和申请人，确定性复核失败保存拒绝原因。批准时先保存带批次标记的花名册，再持久化 `approved`，最后刷新界面。
  两次写入之间中断时，重启可用批次标记恢复审批终态。
- 首批未入册时门禁分两半：`hireBlock()` 放行 `hire`（它正是"去申请组队"的动作），
  `blockedByDraft()` / `blockedFromEditing()` 继续拦 `create_task`、写文件、`finish`。
- 硬上限仍然按人算，超了整批拒绝并说明。

## 暂离、解散与召回

`fire` 从「销毁」改成「暂离」，因为实测里用户最常想的是「先让这个人停手，等我确认完再说」，
而销毁意味着重新招人时记忆全丢、代号还得重挑。

- 暂离时先用 `collectArchive()` 采集运行与排队任务、报告摘要。`stopMemberWork()` 先取消在途登记，再请 rack 停活并确认目录恢复，最后提交名册变化。已取消任务的迟到结果不会再写报告或回执。
- **归档**：`src/workflow/suspend.ts` 写到 `.pi/steward/archive/<name>-<ISO>.md`，写出人、部门、代号、
  `Recall deadline`、`Session file`、`Work in hand at suspension`、`Reports produced`；整部门解散多写一份 `dept-<name>-<ISO>.md`。
- **召回窗口**：`Team.recalls: RecallEntry[]` 存整份 `Member` 快照 + `firedAt` / `deadline`。
  存快照而不是只存名字，是因为召回要恢复的是**同一个人**（原代号、原角色、原部门、同一份会话文件）；
  只留名字等于重招一个新人。截止点按实际时间算，随项目保存，重启后 `start()` 里 `expireRecalls()` 再判一次。
- **召回**（`recall()`）：只校验 `maxTeamSize` 硬上限，不走审批 —— 召回人数不会超过上限，再让用户点一次没有意义。
  单独召回时部门若已解散，人回「直属 boss」；整部门召回时**先按原部门名把部门壳子立起来**，再按「部长先、
  工人后」放人（`restoreMember()` 只有 manager 会重建部门，工人先恢复时他的部门「还不存在」就会被判成直属 boss，
  归属于是取决于名字排序 —— 审计用 worker `a1` + manager `z1` 复现过）。缺部长时提示 `/steward dept lead`。
- 召回即复任时，`recall()` 按序投递部门积压。已有现任部长时，原部长召回为普通成员。
- `mergeTeam()` 以最新花名册版本裁决已知身份的状态，旧快照可补充独立新增的成员。`tombstones`、`recalls`、`revived`、`archived` 和 `dissolvedDep` 保留转换信息，`retired` 代次计数单调。部门成员索引按保存后的名册重算。

## 界面

**没有整屏框，也不接管页脚**。用户是借着 pi 的原生页脚确认「我在哪个模式、花了多少 token、上下文还剩多少」的；
早先那一版用三条 overlay（上沿 + 左右竖线）加 `ctx.ui.setFooter()` 把屏幕包成粗框，页脚就被盖掉了 ——
边框本身不携带任何信息，代价却是丢掉全局状态，所以整块拆掉。

- **状态条**：`ctx.ui.setWidget("steward-panel", …, { placement: "aboveEditor" })`，面板**最后一行**恒为
  `── steward · 对话对象 <boss|代号> · N 人 · M 运行 · 任务名 ───── ⚠ K 异常 · esc 退出|中断 ─`
  （`src/tui/frame.ts` 的 `segLine()` 按显示列分段上色并裁切，中文按 2 列算宽度；放不下时依次让出任务名、异常数、右端提示，
  对话对象与计数始终保留；boss 在忙时右端提示自动变为 `esc 中断`；卡住与失联成员合计为 `⚠ K 异常`）。
- **boss 视图**：面板不再常驻成员名单。boss 有执行计划时，在状态条上方挂计划框（最多 9 行：`╭─ boss 计划 · k/N · 备注` 标题 + 每步一行
  `│ ✓/●/○ 步骤`），状态条左端随之变为 `├─` 接口；没有计划时只剩状态条一行。完整名单（含编号与内部英文 `name`）用
  `/steward status` 查看，实时团队全景用 `/steward view`。
- **成员视图**（`/steward switch <name>`）：状态条上方挂聚焦块，头部 `╭─ ● 代号 · role/部门 · 状态 · k/N`，接着该成员的三态步骤（如有）与
  `FOCUS_WINDOW_ROWS = 8` 行实时日志（包含最近的工具详情，正在写的那行用 `▸ ` 标，首行带 `↑ N 行`），左侧统一 `│` 竖线。
  **固定行数**：行数一变 alt-screen 就要整屏重排，屏幕会闪。
- **窄窗口**（60 列以下）聚焦日志折叠、状态条隐去任务名，只留对话对象与计数。
- **编辑器**：用主题边框色区分 boss 和成员，聚焦成员时输入框上方显示 `▸ 正在和 <代号> 说话 · /steward switch boss 回到 boss`；空闲且输入为空时按 `Esc` 卸载面板并还原编辑器，后台任务继续运行。

### 会话/目录交接：先释放引用，再拆界面，最后停机

`detachRuntime()` 只做两步：先把 `runtime` / `runtimeSessionId` / `ui` / 视图与成本控制器快照后置空，
再逐段 `try/catch` 拆界面（`viewController.close()`、`costController.close()`、`ui.exit()`）。
释放引用必须先于界面拆除——宿主 UI API 抛错时若引用还在，后续交接的 `ensureRuntime()` 会命中旧实例（错绑身份且跳过一次停机）。
界面清理失败只写一条独立诊断（`旧运行实例界面清理失败，已释放旧实例引用。`，附旧会话/旧目录与首个真实错误），异常不外抛，调用点流程照常继续。
旧实例停机由调用点随后自己做（`session_start` / 切团队 / `session_shutdown` → `stopAndWait()`），调用点分别记录其停机失败；
两类报告分开、互不吞并，且界面那条只陈述已观察到的清理失败与当时动作，**不预告停机结果**。
`StewardUI.exit()` 同理：先断 `previousEditor` / `editor` / `tui` 引用，再逐个尝试宿主 API，最后抛出首个真实错误，避免宿主抛错后残留半拆编辑器。

## 命令

- `/steward <任意文字>` 在首词未命中子命令时进入模式并发起新任务。
- 子命令：`start` / `init` / `attach` / `exit` / `status` / `view` / `dept` / `recall` / `hire` / `fire` / `pause` / `resume` / `stop` / `compact` / `cost` / `delivery` / `switch` / `plan` / `worktree` / `logs` / `team` / `help` / `clear`（兼容旧名 `wipe`、`reset`）。
- `/steward compact <成员|all> [说明]`：通过 rack `compact` 命令调用成员 `AgentSession.compact()` 压缩空闲成员会话历史，并清空该成员的快照去重指纹（拒绝压缩仍在 `running`/`waiting`/`stuck` 的成员）。
- `/steward cost`（及 `/steward cost detail` / `/steward cost --plain` / `/steward cost goals --plain`）：默认在交互终端打开全屏 6 页签成本分析窗口（`src/tui/cost/`：总览、成员、工具与沟通、缓存与压缩、明细流水、目标树，列表页签仅展示中文名字，成员/回合详情弹窗保留英文 ID 与任务编号），非交互终端或传入 `--plain` 时回退纯文本报表（`hasUI === false` 的 print/JSON 模式正文显式写 stderr、stdout 只留宿主事件流；传 `goals` 时输出按大目标任务树归因的纯文本），报表展示 boss 会话（从 `sessionManager.getEntries()` 聚合）与各成员累计 token、费用、缓存命中率（`cacheRead / (input + cacheRead + cacheWrite)`）及团队汇总；每条任务结算时向 `.pi/steward/logs/metrics.jsonl` 追加耗时、用量增量、费用、worktree 与重试次数，`detail` 进一步按角色汇总并按活跃区间并集计算并行度（`usage` 从 rack 的 `getSessionStats()` 透传上来；注意 pi 的 `cost` 是**一个美元数**，不是分项对象——早期实现按对象写入，导致 team.json 里全是 0）。
  全屏窗口读取用量失败时会显示错误原因并自动重试。间隔从 0.5 秒起逐次翻倍，最长为 2 秒。数据恢复后窗口自动刷新。重试与实时订阅刷新共用定时器，关闭窗口或切换到其他弹窗时会取消定时器。
- **回合级 Token 消耗追踪**：`src/rack/trace-extract.ts` 与 `src/workflow/token-trace.ts` 默认按 M13 脱敏口径（仅数值、字符长度、工具名、协作对象与归因标签，不落盘原始文本/命令/参数内容）捕获 boss 前台、`rack` 成员回合、工具独立用量、会话压缩、分支摘要及旁路 `UsageEntry` 到 `.pi/steward/logs/token-trace.jsonl`（可用 `PI_STEWARD_TOKEN_TRACE` 开关或自定义路径，`PI_STEWARD_TOKEN_TRACE_MAX_BYTES` 控制 `.1` 轮转，默认 10 MiB）；支持 `billion-context` 工具压缩与透明折叠/fold 后重写归因，以及 `pnpm analyze:tokens`（`scripts/analyze-tokens.mjs`）离线直读 Pi `sessions/*.jsonl` 分析。

命令路由实现：`src/extension/steward.ts` 的 `SUBCOMMANDS` 白名单，首词命中才当子命令。

## 共享黑板与长驻成员上下文

- `.pi/steward/board.md` 与 `.pi/steward/boards/<dept>.md`：分层共享看板——boss 维护根看板，各部门部长通过 `board` 维护本部门看板（上级可只读查看直属下级部门看板）；`buildMemberState()` 为直属成员注入根看板正文，为部门成员/部长注入「上一级看板标题大纲（经 `summarizeBoardOutline` 抽取，纳入 `lazyScope` 搭便车刷新，改上级正文不动标题零重锚）+ 本级部门看板正文（纳入 `scope` 立即生效，本级空看板不回退上级正文）」。连同个人笔记与共享事实统一承载于 `[STEWARD ACTIVE]` 动态状态块（`[CWD]` / `[TEAM]` / `[BOARD]` / `[NOTES]` / `[FACTS]` / `[TASKS]`），经 `LiveContext` 单块尾部锚定保住前缀缓存。
- 空看板初始化走最小的系统独占创建（`writeFileSync(file, "", { flag: "wx" })`，只吞 `EEXIST`）：两个前台同时首次启动时，后到者看到「还不存在」也不能用裸写把先到者已写入的黑板清空；`existsSync` 只是「已有看板免写」的快路径，不作为正确性凭据，因此正常重复启动既不建临时文件也不产生告警。
- 初始化前先 `lstat` 体检黑板路径：`existsSync` 跟随软链——路径被目录占用时判「已存在」而静默跳过（后续读写 EISDIR）、悬挂软链又判「不存在」让 `wx` 撞 `EEXIST` 后被当作正常重复启动吞掉。因此判型只取一次 `lstat` 的三态结果（缺失 / 有效 / 异常），不再叠 `existsSync`（两次检查之间抢进来的坏占位会被漏掉）；`wx` 撞 `EEXIST` 后按同一判据复判，普通文件竞争者让路且零告警，异常占位补报。除普通文件（含指向普通文件的旧软链）外一律只报不修：启动期降级告警带真实路径与原因（目录占用 / 悬挂链接 / 特殊文件），不删除也不覆写用户放在该路径上的东西。
- 读看板（根看板与部门看板）不直接 `readFileSync(path)`：FIFO 上没有写端会同步阻塞到有写端出现，目录则报 EISDIR 被吞成空串。改为自己打开——POSIX 用带 `O_NONBLOCK` 的只读 open 拿 fd（FIFO 也立即返回），再 `fstat` 实际打开的描述符判普通文件：判型与读取看同一个 inode，不给「检查后被换掉」留窗口；有效旧软链照常读得出，FIFO/目录/设备等异常占位返回空串。
- `.pi/steward/notes/<name>.md`：交接笔记通过 `appendBoundedNote()` 写入，超过字符上限（默认 8000 字）时保留最新条目并裁切最早历史，防止多轮积累撑爆成员上下文；读取是可选的——文件缺失、不可读（权限/损坏/被目录占位）时状态块只省略 `[NOTES]` 段，绝不阻断派活或状态块生成，修好文件后下一次刷新自动恢复。
- 状态块内的自由文本经 `sanitizeSectionPayload()` 对行首段落标记统一缩进两格：判据复用 `runtime-types.ts` 的 `INVISIBLE_CHARS` 零宽集合与 Unicode 空白，零宽前缀不再绕过 `[SECTION]` / XML 闭合标签防伪，普通正文、既有缩进与字符原样保留。
- 仓库地图 `<paths.root>/map.md` 与 `facts.json`：代码骨架优先按 `git ls-files` 与广度优先（浅层源码优先于文档）生成并提取 TS/JS/Python/Rust 类与 `impl` 方法行号，在 `mergeWorktree()` 成功后按实际合入根（根仓或部门工作树）自动刷新，boss 直接写盘后也会重刷；地图写在状态根（默认团队即 `.pi/steward/`，命名团队在 `teams/<name>/`）；成员完工写共享事实时同步采集 git 实测改动文件 `touchedFiles`（排除 Steward 状态目录）；`summarizeReceipt()` 兼容中英文及 Markdown 粗体要点行。

## boss 权力边界

boss 的权力边界分两层：

- **计划前**：草案期 / 取消后拦 `write` / `edit`（`runtime.blockedFromEditing()`），`hire` / `create_task` 同样被拦；`bash` 走 `shellGate()`——沙箱可用时全部套只读沙箱（`bwrap`）跑，沙箱不可用则只放行白名单（降级）。
- **计划确认后**：默认通过 `create_task` 将实质性任务委派给团队，boss 仅亲自执行极简零碎改动与全局把关验证。`shouldWarnSelfEdit()` 只在允许修改且没有已确认计划时累加报告计数。
- 报告里带计数；提示词写明：用户是唯一权威，任何自认为不可逆的动作先问用户。

## 不在本轮范围

给每条聊天消息加左右竖线（会破坏 markdown，且 chatContainer 是私有字段）、`/steward log`、`/steward tell`、reviewer 自动必审。
