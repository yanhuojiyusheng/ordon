# src/team

负责常驻团队的组成和管理。这里放成员名册、角色、部门、汇报关系、雇佣审批规则，以及 boss 与主管的部门操作权限。

## 文件与约定

- [team.ts](team.ts) 管理花名册、批量增删、分层看板（根看板 `readBoard`/`writeBoard` 与部门看板 `readDepartmentBoard`/`writeDepartmentBoard`/`removeDepartmentBoard`），以及 boss 与成员的跨重载用量水位线和累计活跃时长。`saveTeam` 原子合并写入，已知成员的状态以最新花名册版本为准。
- [hire.ts](hire.ts) 计算雇佣额度与审批结果（`evaluateHire()` 的三要素：`allowed` / `needsApproval` / `smallQuota`）。[approval.ts](approval.ts) 管首批组队和扩编的申请。`HireRequest` 落盘到 `.pi/steward/approval.json`，待批跨重启且无时限。首批标记以当前花名册复核，批准时保留当时的标记与理由。[authz.ts](authz.ts) 以稳定成员名和现任职务判断管理权限，批准雇佣前复核主管的身份代次和所属部门。
- [department.ts](department.ts) 管多级树形部门（支持 `parent` 与可配置 `maxDepartmentDepth`，默认 2 级部门 / 含 boss 共 3 级管理层）：`createDepartment()`（建部/子部门必须带在岗部长并校验层级上限）、`appointManager()`（补任）、`moveMemberToDirect()`、`directReportsOf()`、`ancestorManagersOf()`、`siblingManagersOf()`、`departmentTreeOrder()`、`checkDepartments()`、`alignDepartments()`（成员表为唯一真相，重算部门索引、无环父引用并在部门恰好有一个 manager 时推回 `dept.manager`）及 `migrateDirect()`。**空字符串 = 直属 boss**，不存在兜底部门。
- [team.ts](team.ts) 里的 `addRecall()` / `restoreMember()` / `expireRecalls()` 管暂离和 30 分钟召回窗口。召回沿用原成员会话，同名重聘分配新代次，解散由 `dissolveDepartment()` 留档。
- [types.ts](types.ts) 定义角色、花名册和成员状态等共享类型（含 `RecallEntry`），以及默认配置。
