# src/team

负责常驻团队的组成和管理。这里放成员名册、角色、部门、汇报关系、雇佣审批规则，以及 boss 与主管的部门操作权限。

## 文件与约定

- [team.ts](team.ts) 管理花名册、批量增删和共享黑板。`saveTeam` 原子写入，已知成员的状态以最新花名册版本为准。
- [hire.ts](hire.ts) 计算雇佣额度与审批结果（`evaluateHire()` 的三要素：`allowed` / `needsApproval` / `smallQuota`）。[approval.ts](approval.ts) 管首次组队的待处理申请：`HireRequest` 落盘到 `.pi/steward/approval.json`，状态 `pending` / `approved` / `rejected`，待批跨重启且无时限。[authz.ts](authz.ts) 以稳定成员名和现任职务判断管理权限，批准雇佣前复核主管的身份代次和所属部门。
- [department.ts](department.ts) 管部门：`createDepartment()`（建部必须带在岗部长）、`appointManager()`（补任）、`checkDepartments()`（建部规则）、`alignDepartments()`（成员表为唯一真相，重算部门的成员索引；部门里恰好有一个 manager 时连 `dept.manager` 也一并推回来）、`migrateDirect()`（把老的兜底部门 `general` 迁成直属 boss）。**空字符串 = 直属 boss**，不存在兜底部门。
- [team.ts](team.ts) 里的 `addRecall()` / `restoreMember()` / `expireRecalls()` 管暂离和 30 分钟召回窗口。召回沿用原成员会话，同名重聘分配新代次，解散由 `dissolveDepartment()` 留档。
- [types.ts](types.ts) 定义角色、花名册和成员状态等共享类型（含 `RecallEntry`），以及默认配置。
