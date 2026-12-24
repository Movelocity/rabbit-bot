# 管理台站点地图（webapp IA）

> 新增或调整前端页面前，**先改这份文档**，确认位置后再写代码。
> 实现：`app/webapp/src/lib/router.ts`（URL ↔ Route 的唯一入口）。

## 导航规则

1. **顶部 tab = 一类对象**。新功能优先放进已有 tab，不新增顶部 tab。
2. **二级导航只有两种形态**：
   - 条目 ≥ 3 或是动态列表 → 左侧栏 `SideNav`（可分组，组标题用 `SideNavGroup`）。
   - 恰好 2 个并列视图 → 页面顶部 `Segmented`。
   - 不用步骤条、编号、箭头表示并列视图。
3. **最多两层导航**：顶部 tab → 二级视图。再往下只允许**筛选**（状态、搜索、分页）和**详情**（选中条目），不再嵌套第三层视图切换。详情内部的分段（如任务的 详情/事件/产出、模型日志的 对话/工具/JSON）属于详情内容，不算导航层。
4. **同一个动作只放一个主入口**。其他地方出现时要么能就地完成（如概览直接批准），要么深链到具体条目，不能只跳到某个 tab 让用户再找。
5. **说明文字克制**：页面标题下不堆砌功能解说，只保留必要状态与真实数据。
6. **URL 只由 router 写**。页面不得直接调用 `history.pushState/replaceState` 或监听 `popstate`。用户主动跳转用 push；挂载时规范化 URL 用 replace；筛选条件不进 URL。

## 视觉约定

桌面主导航使用 24px 高的透明底按钮，只给当前项加浮起底色。页面内的分段控件保留灰色底槽。主导航和设置侧栏的线性图标始终配文字，窄屏主导航只显示文字。概览的任务流以图标和文字共同标识状态，右侧按审批、最近活动、用量分组。深浅主题共用语义色，强调色主要用于操作与运行状态。

## 页面结构（V4-B 五栏编排）

| 顶部 tab | `tab=` | 二级（`view=`） | 形态 | 详情 / 参数 |
|---|---|---|---|---|
| 概览 | `overview` | — | — | 今日任务与待决流（可就地展开审批）、日程胶囊、右侧待决/此刻/用量卡 |
| 会话 | `chat` | — | — | 多 IM 聊天池与网页直聊 |
| 工作台 | `work` | `tasks` 全部任务 · `outputs` 产出文件 · `issues` 问题记录（`shared/issues/`） · `project` 单个项目（侧栏项目区平铺，按更新时间排序） | SideNav | `task=<id>` 任务详情；`slug=` 项目；`path=` 产出/记录文件 |
| 观测 | `obs` | `usage` 用量看板（默认） · `logs` 模型日志 | Segmented | — |
| 设置 | `settings` | 大脑与记忆：`models` 引擎与模型路由（默认） · `memories` 长期记忆 · `graph` 业务图谱 · `skills` 技能 · `work-memory` 工作记忆 · `companion` Astra 陪伴（仅启用 companion 的 profile 可见，「时光」按日期展示节日、生活事件、纪念日、共同回忆与约定，支持年度浏览、分类筛选、记录、编辑、静默与删除；只读查看情绪、牵挂、兴趣与观点版本、讨论提议、反思统计、Shadow 决策与时机复评记录）；接入与安全：`bots` 机器人管理 · `schedules` 调度与日程 · `settings` 调度开关 · `approvals` 审批兜底 · `reads` 读取白名单 · `executors` 本地编程工具 · `persona` 提示词 · `users` 用户别名 · `task-stats` 任务统计 | SideNav（分组） | `bot=<platform>` 机器人详情（飞书详情支持扫码创建并接入或手动配置，已有凭据时确认替换；Matrix 详情支持验证账号、保存凭据、连接、断开与恢复默认配置）；`id=<approvalId>` 选中审批 |

> 引擎与模型切换统一放在「设置 → 引擎与模型路由」。当前引擎用绿色行底、勾选和「当前」标识。首次加载、刷新或切换期间锁定全部切换入口，加载失败可重试。每个引擎一行，点击模型名打开按供应商分组的搜索弹层，选择后直接切换。保留近期记录和手动指定入口；概览右侧提供「切换模型」深链。顶栏不常驻快切入口。
> 顶栏主导航居中；右上角常驻当前 Profile 切换器（可跳转到其他已启动 profile 的管理台端口，或弹窗新建 profile，不新增页面或路由层级）。

## URL 示例

```
/?tab=overview
/?tab=chat
/?tab=work&view=tasks&task=12
/?tab=work&view=project&slug=foo&task=12
/?tab=work&view=outputs&path=tasks/12/report.md
/?tab=work&view=issues&path=2026-12-10-example.md
/?tab=obs&view=usage
/?tab=obs&view=logs
/?tab=settings&view=models
/?tab=settings&view=companion
/?tab=settings&view=approvals&id=7
/?tab=settings&view=reads
/?tab=settings&view=bots&bot=feishu
/?tab=settings&view=bots&bot=matrix
```

旧链接（`tab=approvals|memories|manage|tasks|outputs|projects|plans|business|users…`、`scope=…`、`from=…`）由 `parseRoute` 兼容，挂载时 replace 成新格式。
