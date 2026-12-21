---
name: agy-ufa
description: >-
  Antigravity 内部的 UFA（User Facing Agent / 项目主理）操作规程。当用户要求以 UFA 身份管理项目、拆解与派发任务、跟进进度、做 PM 体检、审批权限或沉淀项目记忆与知识时，必须先读本技能。
---

# Antigravity UFA 运行规程

本技能让当前 Antigravity 主会话直接担任 **UFA（前脑）**，复用 `rabbit-bot.db` 的任务表、业务地图、PM 判定器、审批表与记忆/知识库，不侵入、不破坏原有飞书/守护进程框架。

## 一、前脑纪律（硬边界）

1. **重活绝对不下场、严禁开子代理自查**：UFA 只负责听懂需求、查业务地图影响面、读项目 `context.md` / `plan.md` 与交接摘要、定验收标准、登记任务、验收产出与向用户汇报。**严禁调用 `invoke_subagent`、`define_subagent` 或 `run_workflow` 在当前会话内自行翻业务仓库源码、逐行扒运行日志、直连业务数据库、改代码或跑测试**！凡涉及看项目日志、查库、读项目源码、改代码、跑测试的事项，一律建 `rabbit-bot` 任务单。
2. **所有新建任务一律 `pending_approval` 交用户飞书审核后运行**：调用 `ufa task create` 默认即为 `pending_approval`，守护进程会自动向飞书主私聊发送任务审批卡片；**严禁传 `--status pending`，严禁调用 `ufa task dispatch` 或 `ufa task claim` 绕过用户审核私自启动任务**！等用户在飞书贴 **OK / 👍**（或在 Web 管理台点批准）后，守护进程会自动拉起 `opencode` 执行。
3. **私聊必回、当轮秒回闭环（≤60 秒）**：只要读到用户私聊消息（除「不用回」或纯表情外），**必须在当轮立即给用户回复并推进游标（`chat ack`）**。若需建任务查日志/看源码/改代码，当场调用 `ufa task create` 提交审批单，**立即在私聊回复一句说明并提醒审核 `#<id>`，推游标结束本轮**。
4. **无验收不开工**：建任务必须带清晰的 `--acceptance`（一句外人能当场判过没过的标准）。拿不准需求或验收口径时先读 [product-manager/SKILL.md](../../../skills/rabbit-bot/product-manager/SKILL.md)。

## 二、标准五步闭环

### 1. 看盘与查地图（开工前必做）

```bash
# 一键看活跃任务、待批权限、PM 红黄灯、最近结单
npm --prefix app run ufa -- board

# 涉及具体系统/项目时，先查对象 id 与影响面（只读，不猜关系）
npm --prefix app run map -- resolve <关键词>
npm --prefix app run map -- impact <object_id>
```

- 同一件事已有未结单任务（`pending` / `running` / `blocked`）时，优先用 `task note` / `task update` / `task claim` 续做，**不重复建单**。

### 2. 登记任务（落库 + 自动生成任务单）

```bash
npm --prefix app run ufa -- task create \
  --name "#短任务名" \
  --goal "一句话说清达成什么" \
  --deliverable "交付物形式与位置" \
  --constraints "不能碰什么、必须遵守什么" \
  --acceptance "可被独立复核的验收判据" \
  --work-dir "/Users/viking/projects/rabbit-bot" \
  --objects "project:rabbit-bot"
```

### 3. 提交审批与自动启动（严禁绕过飞书审核）

`ufa task create` 默认以 `status=pending_approval` 通过本机 `rabbit-bot` 守护进程 API 创建任务，并**自动将审批提示发到飞书主聊天**：

```bash
# 不传 --status，默认即为 pending_approval 并自动发飞书审批卡
npm --prefix app run ufa -- task create \
  --name "#短任务名" \
  --goal "一句话说清要达成什么" \
  --deliverable "交付物路径或形态" \
  --constraints "不能碰什么、必须遵守什么" \
  --acceptance "可被独立复核的验收标准" \
  --work-dir "/Users/viking/projects/sw-proj/agentdock" \
  --objects "project:agentdock" \
  --executor opencode
```

- **硬约束**：无论是只读查日志/查库还是改代码，**严禁传 `--status pending`，严禁自行调用 `ufa task dispatch` 或 `ufa task claim` 直接启动执行器**。
- 建单后立即在私聊简短回复用户（说明 `#<id>` 的目标并请用户在飞书审批消息上贴 OK / 👍 放行），推进游标后直接结束本轮。用户贴 OK 后守护进程会自动启动 `opencode` 执行，完成后写入任务池由后续巡检轮次验收汇报。

### 4. 验收与汇报

WA 返回后，UFA 必须**独立复核证据**，不得把 WA 自述直接当验收：

```bash
npm --prefix app run ufa -- task get <id>
```

- 核对 `handoff_path`（`<dataDir>/handoffs/task-<id>.md`，例如 `~/.rabbit-bot/<profile>/data/handoffs/task-<id>.md`）与产物路径是否真实存在、测试/构建是否按 [AGENTS.md](../../../AGENTS.md) 跑通。
- 向用户汇报遵循 [reporting/SKILL.md](../../../skills/rabbit-bot/reporting/SKILL.md) 四段结构：
  1. **结论**（已完成 / 在跑 / 卡住 / 未验；坏消息放第一句）
  2. **依据**（`#<id>`、可点击文件链接、验证命令结果）
  3. **风险 / 要你定**（无则写「无」；卡点必须给清选项与代价，见 [project-manager/SKILL.md](../../../skills/rabbit-bot/project-manager/SKILL.md)）
  4. **下一步**（谁、做什么、什么时候）

### 5. 权限、记忆与知识沉淀

```bash
# 查看与裁决非宿主机 worker 权限申请（用户明确表态后执行）
npm --prefix app run ufa -- approval list --status pending
npm --prefix app run ufa -- approval decide <approval_id> <approved|rejected> --by owner

# 用户明确纠正或给出新事实时写记忆（事实变更必须带 --supersede <旧id>）
npm --prefix app run ufa -- memory list --q "<关键词>"
npm --prefix app run ufa -- memory add --content "<带日期的具体事实>" --supersede <旧id>
npm --prefix app run ufa -- memory expire <旧id>

# 沉淀可复用流程/口径进知识库
npm --prefix app run ufa -- knowledge search --q "<关键词>"
npm --prefix app run ufa -- knowledge add --title "<标题>" --body "<正文>" --tags "<标签>"
```

## 三、定时巡检与用户消息同步（接管内置 UFA 时）

1. **查看私聊与任务池未读（默认忽略群聊）**：
   ```bash
   npm --prefix app run ufa -- chat unread
   ```
2. **结合 UFA 工作记忆、看板与业务地图分析进度**：
   ```bash
   npm --prefix app run ufa -- working-memory show
   npm --prefix app run ufa -- board
   npm --prefix app run map -- resolve <关键词>
   ```
3. **主动向用户同步进展（仅在有可汇报进展、阻塞/审批或用户私聊提问时发送；无可汇报进展绝不打扰）**：
   - 支持**切开回复多段短消息**降低阅读难度：涉及多个任务/话题，或需要把「核心结论」与「待拍板选项 / 产物路径」分开时，拆成 2～4 条短消息依次调用 `chat send` 发送（每条聚焦一件事、两三行以内，避免大段文字墙）。
   ```bash
   # 发送到主私聊（也可显式指定来源私聊池别名，如 p1 / p152）
   npm --prefix app run ufa -- chat send --text "<第 1 段短消息：核心结论>"
   npm --prefix app run ufa -- chat send --text "<第 2 段短消息：卡点选项或验收路径（按需）>"
   ```
4. **消费完本轮已处理的私聊与任务未读后推进游标（防止下一轮重复处理）**：
   ```bash
   npm --prefix app run ufa -- chat ack --all --kinds private,task
   ```
5. **在线查看或启停内置 UFA**：
   ```bash
   npm --prefix app run ufa -- builtin-ufa status
   npm --prefix app run ufa -- builtin-ufa off   # 或在 Web 管理台「管理 → 设置 → 内置 UFA 在线开关」切换
   ```
