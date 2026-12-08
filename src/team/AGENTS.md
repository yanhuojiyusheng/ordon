# src/team

负责常驻团队的领域数据与组织规则：花名册并发合并、多级树形部门与空缺代管、雇佣审批额度、全链路操作鉴权与 30 分钟暂离召回。

## 职责与入口

- [team.ts](team.ts)：管理花名册读写（`loadTeam` / `saveTeam` / `saveTeamNow` / `mergeTeam`）、身份解析（`locate` / `assertCodename`）、分层看板（根看板 `readBoard`/`writeBoard` 与部门看板 `readDepartmentBoard`/`writeDepartmentBoard`/`removeDepartmentBoard`）、用量水位线与累计活跃时长，以及暂离召回（`addRecall` / `restoreMember` / `expireRecalls` / `dissolveDepartment`）。
- [department.ts](department.ts)：多级树形常驻部门管理（`DIRECT = ""` 表示直属 boss，受 `maxDepartmentDepth` 限制）：`createDepartment`、`appointManager`、`moveMemberToDirect`、`directReportsOf`、`ancestorManagersOf`、`siblingManagersOf`、`actingSuperiorOfDepartment`、`departmentTreeOrder`、`checkDepartments`、`alignDepartments`（以成员表为唯一真相重算部门索引、消环并在恰好有 1 位在岗 `manager` 时推回 `dept.manager`）及 `migrateDirect`。
- [hire.ts](hire.ts) & [approval.ts](approval.ts)：`evaluateHire()` 用 `BigInt` 精确计算雇佣额度与审批门槛（`allowed` / `needsApproval` / `smallQuota`）；`approval.ts` 管理 `.pi/steward/approval.json` 持久化（跨重启无时限）、`reconcileApproval()` 对账与 `applyHire()` 入册。
- [authz.ts](authz.ts)：`authorize()` 按稳定成员名、现任职务与部门树位置统一裁决全部协作与管理权限；`checkBossDirectCommandGate()` 守卫 Boss 模型侧工具不绕过在任部长越级直派或直聊。
- [types.ts](types.ts)：定义 `Role`、`Member`、`Department`、`RecallEntry`、`Team`、`StewardConfig` 与 `DEFAULT_CONFIG`。

## 开发规范与硬约束

- **成员表唯一真源**：`team.members` 是归属与职务的唯一真相，修改组织关系后必须经 `alignDepartments()` 同步修正 `dept.manager` 与无环父引用；**空字符串 `""` = 直属 boss**，严禁引入 `general` 等兜底部门。
- **`saveTeam` vs `saveTeamNow`**：`saveTeam` 执行磁盘优先并集兼容合并；凡**删除/离职/解散/改名**等需要抹除既有条目的变更，必须在单次 `withStateLock` 内重读最新磁盘后调 `saveTeamNow` 落盘，防止旧成员在并发合并时复活。
- **代次隔离与零原型防污染**：同名重聘必须递增 `generation` 隔离会话文件（召回沿用原代次与会话）；部门/成员字典使用零原型对象防 `__proto__` 污染；中文代号禁止占用保留角色词。
- **空看板独占创建**：`ensureDirs` 初始化 `board.md` 用最小的系统独占创建 `writeFileSync(file, "", { flag: "wx" })` 并只吞 `EEXIST`，严禁 `existsSync` 之后裸写空串——另一前台可能在检查后写入，裸写会把它已写的内容清空；`existsSync` 只作「已有看板免写」快路径（可读不可写目录下也不得冒出虚假告警），不作为正确性凭据；创建前必须用一次 `lstat` 给出「缺失 / 有效 / 异常」三态判型（`existsSync` 会把目录判成已存在、把悬挂软链判成不存在，且两次检查之间抢进来的坏占位会被漏掉），`wx` 撞 `EEXIST` 后按同一判据复判；路径被目录/悬挂链接/特殊文件占用时只报带路径与原因的降级告警，严禁删除或覆写。读看板（`readBoard` / `readDepartmentBoard`）必须按实际打开的描述符判普通文件（POSIX 用非阻塞 open），严禁直接 `readFileSync(path)`——FIFO 占位会把整个回合同步阻塞住。
- **鉴权与审批复核**：任何工具或事件分支不得绕过 `authorize()`；审批落盘与批准入册前必须在 `withStateLock` 内复核当前花名册、额度、重名及申请人代次与部门归属。
