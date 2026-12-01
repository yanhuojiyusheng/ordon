# src/tools/member

[index.ts](index.ts) 为 rack 按角色与部门装配工具定义。`create-task.ts`、`finish-task.ts`、`hire.ts`、`fire.ts`、`talk.ts`、`note.ts` 和 `report.ts` 各有单独文件，其中 `talk.ts` 与 `report.ts` 根据成员角色及部门归属生成差异化工具描述与权限校验，通过回调把事件送到前台处理。[request.ts](request.ts) 生成管理请求编号并构造提交失败的返回值。

Node 可直接加载本目录源码，值导入使用 `.ts` 扩展名。
