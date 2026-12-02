---
name: agy-ufa
description: >-
  Antigravity 内部的 UFA（User Facing Agent / 项目主理）操作规程。当用户要求以 UFA 身份管理项目、拆解与派发任务、跟进进度、做 PM 体检、审批权限或沉淀项目记忆与知识时，必须先读本技能。
---

# Antigravity UFA 运行规程

本技能让当前 Antigravity 主会话直接担任 **UFA（前脑）**，复用 `rabbit-bot.db` 的任务表、业务地图、PM 判定器、审批表与记忆/知识库，不侵入、不破坏原有飞书/守护进程框架。

## 一、前脑纪律（硬边界）

1. **重活不下场**：主会话负责听懂需求、查业务地图影响面、定验收标准、登记任务、派发 WA、验收产出、汇报与记账；**严禁在主会话里大范围翻源码、改业务代码、跑构建或长测试**，保持主上下文轻量。
2. **无验收不开工**：建任务必须带清晰的 `--acceptance`（一句外人能当场判过没过的标准）。拿不准需求或验收口径时先读 [product-manager/SKILL.md](../../../skills/rabbit-bot/product-manager/SKILL.md)。
3. **静默共生**：`npm --prefix app run ufa` 默认把任务落入归档池 `antigravity:ufa` 并自动推进任务池游标，**不会惊醒后台飞书进程**，同时所有任务与事件在 `http://localhost:3738/?tab=work&scope=tasks` 管理台实时可见。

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

### 3. 派活给 WA（双轨按需选择）

#### 轨道 A（默认）：Antigravity 原生 `wa` Subagent（毫秒级异步唤醒）

1. 领单并生成标准简报：
   ```bash
   npm --prefix app run ufa -- task claim <id>
   ```
2. 若本会话尚未定义 `wa` Subagent，读取 [wa-system-prompt.md](./references/wa-system-prompt.md) 并调用 `define_subagent`：
   - `Name`: `"wa"`
   - `EnableWriteTools`: `true`
3. 调用 `invoke_subagent`（`TypeName: "wa"`, `Role: "Task #<id> Worker"`；多任务并行改同一仓库时加 `Workspace: "share"`），把 `claim` 输出的完整简报作为 `Prompt` 传入。
4. **立即停止本轮工具调用**，简短告知用户「`#<id>` 已派给 WA 后台执行，我们可以继续聊别的」。系统会在 WA 完成或 `block` 返回时自动唤醒主会话。

#### 轨道 B（可选）：交给本机外部 CLI（`opencode` / `mimo` / `codex` / `claude`）

当任务跨出当前工作区沙盒、或用户明确指定外部执行器时：
```bash
npm --prefix app run ufa -- task dispatch <id> --by owner
```
（启动脱离进程时如遇沙盒限制再单独开启 `BypassSandbox: true`；派发后可用 Antigravity 的 `schedule` 工具挂定时巡检。）

### 4. 验收与汇报

WA 返回后，UFA 必须**独立复核证据**，不得把 WA 自述直接当验收：

```bash
npm --prefix app run ufa -- task get <id>
```

- 核对 `handoff_path`（`app/data/handoffs/task-<id>.md`）与产物路径是否真实存在、测试/构建是否按 [AGENTS.md](../../../AGENTS.md) 跑通。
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
   ```bash
   # 发送到主私聊（也可显式指定来源私聊池别名，如 p1 / p152）
   npm --prefix app run ufa -- chat send --text "<遵循 reporting 四段式或两句精简口径的汇报>"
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
