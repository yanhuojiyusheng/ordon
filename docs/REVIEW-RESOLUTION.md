# 21 项发现的结案表

审查报告：`pi-steward-review.md`（基线 `d54f599`，补审区间 `d54f599..028c517`）。
每一行都指向一个**可复跑**的断言；「红过」表示做过「故意改坏 → 断言失败 → 改回」的验证。

| 编号 | 结论 | 证据位置（脚本 + 断言名） | 红过 |
| --- | --- | --- | --- |
| H1 | 已接受风险（用户裁定）：只读是角色约定，不是文件系统强制 | `scripts/check-docs.mjs` → `H1：README 写明「只读是约定，不是沙箱」并列出后果`、`H1：docs/DESIGN.md 同样写明只读是约定`、`H1：文档里的 reviewer/manager 工具表与 ROLE_TOOLS 一致（都含 bash、都不含 write/edit）` | 删风险段 → 红 |
| H2 | 已修：前台统一授权（`src/team/authz.ts:authorize`），越权一律拒 | `pnpm unit` → `H2：主管不能解雇别的部门的人`、`H2：主管不能给越权部门的人写交接笔记`、`H2：主管往别的部门招人被拒，往自己部门招人放行`、`H2：worker 没有管理权限…`、`H2：主管不能开除自己或别的主管` | `authorize` 直接放行 → 5 条全红 |
| H3 | 已修：解雇即代次+1，同名重招是新会话（`generation` / `retired`）；旧代次事件在 `onMemberEvent` 里丢弃 | `pnpm unit` → `H3：解雇后同名重招是新人——代次+1、换新建 session 文件`、`H3：旧代次的事件不会进入新成员的面板状态（走真 runtime 的 onMemberEvent）`（投真事件给 `runtime.pool.eventHandlers`，不再在测试里重写判据）；`pnpm probe:generation`（真起 rack，4/4） | 代次固定 1 → 红；删掉 `src/workflow/runtime.ts` 的代次过滤 → 红（「第 1 代的事件串到了第 2 代面板上」）；判据改成 `>=` → 红；连无代次帧也丢 → 红（协议兼容） |
| H4 | 已修：终态三态 done/unknown/failed，失败带 error，不再折叠成 done | `pnpm unit` → `H4：报告三态…`、`H4：宿主把「超时 / 报错 / 没正文」翻成三种结局`；`pnpm probe:terminal`（真起 rack，8/8） | 超时判 unknown → 红 |
| H5 | 已修：`pi.on("input")` 只认 `source === "interactive"` | `pnpm unit` → `H5：/steward 聚焦时，扩展投递的回执不会被当成用户输入`、`H5：没有可接活的成员时，用户的话退回 boss` | 删来源判断 → 红 |
| M1 | 已修：审批后落盘前重读花名册复核（额度/重名/申请方） | `pnpm unit` → `M1：两批并发招聘不会一起越过硬上限`、`M1：申请期间队伍被改过，批准时按当时的花名册复核` | 跳过复核 → 红 |
| M2 | 已修：clear 先关闸 → 等在途收尾 → 再删目录 | `pnpm unit` → `M2：clear 之前先关闸 + 等在途收尾，删目录后不会再写回报告` | 去掉 closing 判断 → 红 |
| M3 | 已修：重启后无法对账的 running 标 `interrupted` | `pnpm unit` → `M3：重启后遗留的 running 标成 interrupted，不再被判 stuck` | hydrate 改回 idle → 红 |
| M4 | 已修：草案先校验后暂存；取消是终态且仍拦 hire/talk | `pnpm unit` → `M4：先校验再暂存`、`M4：取消后再 hire 被拒，切树恢复 cancelled 仍然被拦` | 取消回 idle / 先存再校验 → 红 |
| M5 | 已修：回执改追加 `custom_message`，不触发模型；答复只按 user 轮切片 | `pnpm unit` → `M5：回执走追加（不触发模型）；答复切片只认 user 轮`；`pnpm probe:reply`（真起 rack，7/7：3 秒内 assistant 消息数不变） | say 改回 sendUserMessage → 探针红（1→2） |
| M6 | 已修：`revision` + `tombstones` + `saveTeam` 合并写 | `pnpm unit` → `M6：旧花名册覆盖写入时，成员不会丢（合并 + revision）`；`scripts/check-docs.mjs` → `M6/M7：README 说明花名册并发语义` | 去掉并集 → 红 |
| M7 | 已修：fire 先整体去重 + 预检，失败零副作用 | `pnpm unit` → `M7：fire 目标重复时零副作用` | 不去重 / 忽略墓碑 → 红 |
| M8 | 已修：部长由 boss 任命或同批指定，工人不再自己当主管；上报打给部长 | `pnpm unit` → `M8：新建部门的工人不会自己当主管，部长到岗后上报才指过去`、`部门：多人进新部门必须带部长，单人可以先落位等补任` | 让首个进部门的人当部长 → 红；`applyHire` 不就地任命同批部长 → 红 |
| M9 | 已修：面板行与提示行统一按显示宽度裁剪（CJK 2 格） | `pnpm unit` → `M9：40 列下面板每一行都不超宽`、`M9：编辑器提示行也按宽度裁` | 左半边不裁 → 红（129 列）；提示不裁 → 红 |
| M10 | 已修：审批框装不下时给 `/steward plan` 全文入口，草案落盘 | `pnpm unit` → `M10：超长计划能被完整读出`；`scripts/check-docs.mjs` → `M4/M10：README 写明「取消是终态」与「/steward plan 看全文」` | 截断到 18 行 / 不 push 提示 → 红 |
| M11 | 已修：管理工具首回执只报「已提交」，结论按 `requestId` 用 `take` 取回；笔记随活投递 | `pnpm unit` → `M11：被拒的派活只回「已提交」…`、`M11：被拒的派活结论里不出现「已派给」`、`M11：笔记真的随下一次任务带进去` | 回执改回「已派给」/ 笔记不拼 prompt → 红 |
| M12 | 已修：attach 不改标题；delivery 用解析后的模式；switch 认代号、重名报错 | `pnpm unit` → `M12：/steward attach 不动任务标题`、`M12：/steward delivery 用解析后的模式`、`M12：/steward switch 认代号；代号重名时报错而不是猜人`；`scripts/check-docs.mjs` → `M12：README 写清 attach、delivery、switch 的行为` | 四种退化各红一次 |
| M13 | 已修：落盘与注入只留工具名（`currentToolName`），参数仅内存 | `pnpm unit` → `M13：status json 里不留命令原文，只留工具名`、`M13：注入块里只有工具名，没有参数`；`scripts/check-docs.mjs` → `M13：README 说明落盘脱敏` | 不剥 `currentTool` / 注入回退 → 红 |
| M14 | 已修：`check` 真正 await；构建目录按运行隔离；跑完对账注册数 vs 执行数 | `pnpm unit` → `M14：异步用例里的断言失败会被计入失败`、`文档口径：审批阈值的三要素与 README 描述一致`；`scripts/check-docs.mjs` → `M14：README 写清 unit 的异步/对账口径`、`M14：README 的审批说明与 approval.ts / hire.ts 的实际行为一致` | 去掉 await → 故意抛错用例变 PASS；条数差 1 → 红 |
| L1 | 已修：README / package.json / `VERSION` 三处一致；e2e 条数与脚本对账 | `scripts/check-docs.mjs` → `L1：README 版本号与 package.json / src/extension/steward.ts 一致`、`L1：README 写的 e2e 条数与脚本一致` | 写 v0.4.0 / 写 16 项 → 红 |
| L2 | 已修：`engines.node >= 22.19.0` | `scripts/check-docs.mjs` → `L2：engines.node 不低于 22.19.0` | 改回 `>=22` → 红 |

## 本轮目标的验收对照

| 目标 | 证据 |
| --- | --- |
| 首次组队审批（无时限、重启仍待处理、拒绝后继续拦、批准后放行） | `pnpm unit` → `审批：首批申请落盘，重启后仍然待处理`、`审批：拒绝后继续拦截实施与派活，团队保持为空`、`审批：批准入册后 boss 可以亲自执行计划里的任何环节`；e2e → `首批组队等用户批准（申请落盘，不是自己招人）`、`/steward approve 能把成员入册` |
| 常驻部门、部长任命、直属 boss 与汇报路由 | `pnpm unit` → `部门：只有 boss 能建部，且建部必须带在岗部长`、`部门：多人进新部门必须带部长，单人可以先落位等补任`、`部门：跨任务保存，老数据里的 general 迁成「直属 boss」`、`部门：部长管本部门，兜底部门 general 已经不存在`、`部门：部长不能靠「往新部门招人」凭空造部门（越权扩权）`、`部门：部长离任后部门留着空缺，补任时旧部长降回工人`、`部门：成员提示词首行写清部门归属或 boss 直属身份`；`pnpm unit` → `回执路由：manager 派的回 manager，boss 派的回 boss，派活人没了退回 boss` |
| 部长空缺期间落盘、补任按序交接 | `pnpm unit` → `交接：部长离任后，发给它部门的回执与汇报先落盘，不丢`、`交接：补任部长后按到达顺序交付，跨重启仍有效`、`交接：部长离任后成员汇报进交接档，不是掉进空洞` |
| 建部/补任即任命（落盘不回滚、会话身份重绑） | `pnpm unit` → `部门：建部/补任经 runtime 落盘后角色不丢，身份也重绑到会话` |
| 单独召回时原部门未恢复即直属 boss | `pnpm unit` → `暂离：部门解散后单独召回普通成员，成员直属 boss，不重建空部门` |
| 个人/部门暂离、停任务、归档路径、召回与 30 分钟到期 | `pnpm unit` → `暂离：解雇会停活、归档现场并给出归档路径与召回窗口`、`暂离：30 分钟窗口按实际时间算，逾期自动离职且召回被拒`、`暂离：解散部门整批暂离并返回归档路径，整部门召回恢复部长`、`暂离：召回只校验在岗硬上限（不重新走审批），超额直接拒`、`暂离：重启后过期的暂离自动离职（start() 按实际时间清理）` |
| 终端界面（保留 Pi 页脚、去整屏框、对象/人数/运行数、两行运行成员、实时日志、窄窗口） | `pnpm e2e` → `不带 start 也能进模式（状态条出现）`、`状态条写清对话对象/人数/运行数`、`不再画整屏粗框`、`窄窗口（56 列）状态条仍在且不超宽`、`Pi 原生页脚可见`、`esc 立刻退出模式`、`/steward switch 换对话对象（状态条跟着变）`、`switch 后面板展开该成员的实时窗口`、`窗口出现过「正在写」的那一行（▸）` |
| 文档与提示词一致 | `pnpm check:docs` → `界面：不画整屏框、不接管页脚，状态条写清对话对象/人数/运行数`、`暂离召回：归档内容、30 分钟窗口与合并写反向记号都写清了` |

## 收尾门禁（2026-11-27 实测）

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | exit 0 |
| `pnpm unit` | 130 项全部通过（0 FAIL） |
| `pnpm check:docs` | 22 项全部通过 |
| `pnpm e2e --budget 340` | 28 PASS / 0 FAIL |
| `pnpm probe:roles` | 7 PASS |
| `pnpm probe:insert` | 4 PASS |
| `pnpm probe:generation` | 5 PASS |
| `pnpm probe:terminal` | 8 PASS |
| `pnpm probe:reply` | 7 PASS |
| `python3 scripts/probe-flicker.py` | 40 帧面板行数恒为 9 → 不闪 PASS |
| `npm pack --dry-run` | 成功（21 files, 100.5 kB） |
| `git status` | 干净 |
