# src/tui/view

负责 `/steward view` 的终端内全屏可视化指挥室（只读）：boss 置顶实时输出、部门分栏与独立配色、成员状态与实时吐字、消息正交箭头飞信动画、时间线与成员详情页。

## 文件与约定

- [types.ts](types.ts) 定义视图配置、消息与快照类型，以及 runtime 侧可选回调的 `VizEvent`。
- [canvas.ts](canvas.ts) 实现定宽二维字符画布，处理中文/emoji 宽字符续格、控制字符剥离和 ANSI 样式合并。
- [palette.ts](palette.ts) 按主题明暗在 OKLCH 色环为各部门分配互不冲突的颜色，并提供状态图标、消息样式与专用系统配色。
- [messages.ts](messages.ts) 负责消息摘要、过滤和时长/费用格式化。
- [task-tree.ts](task-tree.ts) 构造 `k` 面板的在途任务树、递归等待阻塞树与历史交付树（历史树一并纳入仍在途的父/同树任务并高亮标记）。
- [feed.ts](feed.ts) 的 `ViewFeed` 在视图关闭期间也持续收集 boss 流式输出、500 条消息环形缓冲、抵达气泡与 60 秒活跃度，并将脱敏消息流水持久化到 `.pi/steward/logs/timeline.jsonl` 供跨重启回放。
- [snapshot.ts](snapshot.ts) 把运行时数据与 `ViewFeed` 组装为不可变视图快照。
- [layout.ts](layout.ts) 按四档终端尺寸计算 boss 卡、部门分页、成员网格、走廊坐标与节点锚点。
- [route.ts](route.ts) 计算不穿卡片的正交走线：端点落在卡片边框端口（成员卡右侧、boss 下边框正中），优先走栏间走廊，屏外目标停在部门标题行边缘。
- [paths.ts](paths.ts) 绘制消息飞行动画（淡点线预告、粗线彗星尾、朝向行进方向的飞信头、插进边框的抵达箭头、余晖）；先画线后画头，边框端口画 `┴/┬` 接口。
- [animator.ts](animator.ts) 的 `MessageAnimator` 负责并发上限、300ms 合并与四阶段飞行时间轴（起飞 220ms / 飞行 40 格每秒 550–1500ms / 抵达 500ms / 余晖 650ms，纯时钟可单测）。
- [render.ts](render.ts) 将快照、布局和活跃箭头绘制到 `Canvas`：主视图与列表仅展示成员中文代号并隐藏任务编号（卡片标题附 `[k/N]` 计划进度，子部门列头显示父子层级），详情页保留英文 ID、`taskId` 与三态步骤树；含完整外框、总线标签位（飞行中消息）、按优先级让位的底栏、详情页、四页签任务与等待树面板（`k` 键打开，`p` 键或 `/steward plan` 直达「计划」页签，在「1 任务树 / 2 等待树 / 3 计划 / 4 历史树」间切换）、帮助浮层（`h` 键）和紧凑/列表降级；飞行途中目标卡片不弹气泡，抵达后才弹。
- [view.ts](view.ts) 的 `StewardViewController` 挂载 `ctx.ui.custom` 全屏 overlay（支持键盘与鼠标滚轮/单击选卡/双击详情），并在弹窗期间自动 `suspend()` / `resume()`。
