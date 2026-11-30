# src/tools/member

[index.ts](index.ts) 为 rack 装配工具定义。`hire`、`fire`、`talk`、`note` 和 `report` 各有单独文件，通过回调把事件送到前台处理。[request.ts](request.ts) 生成管理请求编号并构造提交失败的返回值。

Node 可直接加载本目录源码，值导入使用 `.ts` 扩展名。
