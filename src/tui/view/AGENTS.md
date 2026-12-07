# src/tui/view

负责 `/steward view` 的只读全屏可视化指挥室：后台持续采集流式输出、消息拓扑与时间线持久化，前屏按四档分辨率完成卡片布局、正交避障走线、飞信动画与任务/等待树渲染。

## 职责与入口

- [types.ts](types.ts) & [canvas.ts](canvas.ts) & [palette.ts](palette.ts)：视图类型与 `VizEvent`；定宽二维 `Canvas`（宽字符续格、覆盖清除、ANSI 差量合并）；按主题明暗分派部门色相与状态符。
- [feed.ts](feed.ts) & [messages.ts](messages.ts) & [task-tree.ts](task-tree.ts)：`ViewFeed` 在视图关闭期间持续收集 boss 吐字、环形消息缓冲、抵达气泡与活跃度，并持久化至 `.pi/steward/logs/timeline.jsonl`；`messages.ts` 管摘要与过滤；`task-tree.ts` 构造 `k` 面板的在途任务树、等待阻塞树（标注死锁环）与历史交付树。
- [snapshot.ts](snapshot.ts) & [layout.ts](layout.ts) & [route.ts](route.ts)：组装不可变快照；按四档终端宽度布局卡片与走廊；计算不穿卡片的正交总线走线与端口坐标。
- [animator.ts](animator.ts) & [paths.ts](paths.ts)：`MessageAnimator` 管并发上限、300ms 合并与四阶段飞行时间轴（纯时钟可单测）；`paths.ts` 先画路径线与边框接口、后叠画飞信头与抵达箭头。
- [render.ts](render.ts) & [view.ts](view.ts) & [index.ts](index.ts)：绘制主视图、详情页、四页签任务面板（`k` 打开、`p` 直达计划页签，`1` 任务树 / `2` 等待树 / `3` 计划 / `4` 历史树）与帮助浮层（`h`）；`StewardViewController` 挂接键鼠交互并响应弹窗挂起/恢复。

## 开发规范与硬约束

- **脱敏与画布隔离**：`timeline.jsonl` 与 `ViewFeed` 严禁写入未脱敏命令或工具参数；所有绘制必须通过 `Canvas` 裁剪输出，禁止直写裸 ANSI 破坏 alt-screen。
- **身份与时序口径**：主视图与列表仅展示成员中文代号并隐藏 `taskId`（详情页与任务面板保留完整 ID 与 `taskId`）；飞信未进入抵达阶段前必须抑制目标卡片弹气泡，保证路径与气泡时序一致。
- **异常兜底**：快照构建或渲染异常必须由 `../fault.ts` 兜底，不得崩溃宿主终端。
- **打开失败回执边界**：`StewardViewController.open()` 只返回布尔，不自行 `notify`；显式 `/steward view`（`notifyReport`，无 UI 落 stderr）、`plan`（warning + 文本回退）、reload 恢复（旧 warning）三处各提示一次，禁重复。
