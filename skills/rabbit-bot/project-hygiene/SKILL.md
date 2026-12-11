---
name: project-hygiene
description: 主 Agent 工作记忆（memory.md）与项目文档、历史任务的冷热分层整理。收到日程池「项目数据整理建议」系统消息、或发现 memory.md / projects/<slug>/{plan,context}.md 膨胀与任务跨度过大时使用。UFA 负责查重并建待审批任务（选高质量 worker），WA 负责实际清洗与拆分。
---

# 项目数据与工作记忆定期整理（Project Hygiene）

目标：遵循「准确性 > 稳定 > 速度」，治理单向膨胀的**主 Agent 工作记忆（`memory.md`）**与 **`shared/projects/<slug>/` 文档 / 历史任务**——让工作记忆回归 4,000 字全局热区（避免系统提示后半段被截断丢失），项目文档回到「热层精简 + 温层提炼 + 冷层留底」。

---

## 一、UFA 职责（接到日程系统建议后，走审批单不亲自大改）

当你被 `schedule` 池的系统消息唤醒（提示 `memory.md` 或某项目文档体量/任务跨度达标，推荐用 `project-hygiene` 整理）：

1. **先查重，避免重复提单**
   - 调 `task` `action=list` 检查 `pending_approval`、`pending`、`running`、`claimed`、`queued` 状态；
   - 如果 `memory.md` 或目标项目已经有一条待审/在跑整理任务，不要重复建单，跳过该项（若全部已有在跑任务，则本轮 `chat` `action=skip` 并说明已有任务 `#id`）。
2. **读取现状与确认范围**
   - 按系统消息给出的达标清单（`memory.md` 以及最多 1–3 个高优先项目）逐项处理，不一次铺开太多。
   - 若包含 `memory.md` 超限：为其单独建一条清理任务（`name: "#整理-工作记忆memory"`、`files: ["memory.md"]`），避免和单个业务项目文档改写混为一谈。
3. **用高质量 worker 建待审批任务（关键）**
   - 调 `task` `action=create`，让系统发出 `【任务待审批】` 审批单给主人把关：
     - `name`: `#整理-工作记忆memory` 或 `#整理-<slug>项目数据`
     - `work_dir`: 填系统消息或系统提示给出的宿主运行时目录 `{{runtime_host}}`（里面直接包含 `memory.md`、`shared/projects/<slug>/`、`shared/handoffs/`、`shared/outputs/`）
     - **`executor` / `model`**: **必须选用高质量 worker**——优先采用系统消息里推荐的高质量执行器与模型（如 `claude`、`codex` 或 `agy` 高配模型），不要用默认轻量级执行器来做工作记忆分流与跨任务提炼。
     - `objects`: 整理具体项目且系统消息标注存在 `project:<slug>` 时传入 `["project:<slug>"]`；清理 `memory.md` 或地图无对应项目时留空，改在 `files` 里写清 `memory.md` 或 `shared/projects/<slug>/plan.md` 等路径。
     - `goal` / `acceptance` / `constraints`: 写清要按 `skills/project-hygiene/SKILL.md` 执行，不虚构事实、不删进行中/待审任务、产物与对比报告落盘到 `shared/handoffs/` 与 `shared/outputs/`。
4. **静默结束避免重复刷屏**
   - `task` `action=create` 成功后，系统会自动往主聊天推 `【任务待审批】` 审批单，**不要再重复发长文汇报**；若 `taskApproval` 已开启，本轮直接 `chat` `action=skip`（理由写明已建待审批任务 `#id` 推审批单）。

---

## 二、WA 职责（审批通过后，高质量 worker 照此执行）

开工前先核对 `task-<id>.md` 和目标项目现有文档，再按以下三步执行：

### 1. 读清本项目现状与已结束任务范围
- 读取目标项目目录：`shared/projects/<slug>/context.md`、`plan.md`，以及已有 `history.md`（如有，查看末尾/顶部的 `<!-- project-hygiene: max_task_id=... -->` 水位）。
- 如需补齐该项目水位之后已结束任务（`done` / `failed` / `cancelled`）的结论，通过 API 拉取任务摘要（只读，不删库表）：
  ```bash
  curl -s -H "Authorization: Bearer $RB_API_TOKEN" "$RB_API_BASE/v1/tasks"
  ```
  并结合对应任务号去读 `shared/handoffs/task-<id>.md` 与近期关键产出（重点看 `done` 的关键决定、踩坑与架构变动；纯失败重试/重复废弃单只需一句话带过）。

### 2A. 主 Agent 工作记忆（`memory.md`）清理与分流（当任务目标含 `memory.md` 时）

主程序 `systemPrompt` 对 `memory.md` 有 **4,000 字硬截取上限**，超过部分每轮都会被系统截掉且平白污染 WA 开工读取：

1. **备份原文**：先复制当前 `memory.md` 到 `$RB_TASK_DIR/memory.md.bak`（或 `shared/outputs/task-<id>/memory.md.before.bak`）留底防误删。
2. **逐条分流**：
   - **单项目任务流水**（如某项目 `#441~#546` 每次 commit / 端口 / 迁移明细）：核对对应 `shared/projects/<slug>/context.md`、`plan.md` 或 `history.md`——**尚未记录且仍有效**的决策/坑迁入该项目温层 `context.md`（或历史折叠入 `history.md`），其余已落地明细从 `memory.md` 移除；
   - **跨项目可复用方法/排障流程**：提炼并检查不重复后写入 `knowledge`（`POST $RB_API_BASE/v1/knowledge`）；
   - **已过时/已被取代条目**（旧分支名、已替换口径、已关闭临时待办）：直接淘汰；
   - **真正跨会话、跨项目的现行硬约定与进行中状态**：保留在 `memory.md`，每条压成一句清晰要点（带日期或来源依据）。
3. **体积校验**：清洗后确保 `memory.md` **总字数 ≤ 3,200 字**（严格低于 4,000 字上限，给后续正常追加留足余量，且保证不被系统提示截断）。

### 2B. 三层文档冷热分层与四条遗忘规则（当任务目标为具体项目时）

1. **`plan.md`（热层，目标 ≤ 4 KB）**：只留当前能指导下一步动作的内容：
   - **当前基线快照**（原地覆写最新状态：分支/端口/构建状态/关键开关，不留十几次历史重启流水）；
   - **进行中 / 待派 / 暂停等待**（核对当前活跃任务，不漏项、不把已闭环项留在进行中）；
   - **后续待拍板 / 排期**（合并重复条目）；
   - **最近已完成（仅保留近 3–5 条一句话索引）**，注明「更早流水见 `history.md`」；
   - **现行风险与约束**（删掉已被后续任务解决的历史风险）。
2. **`history.md`（冷层，默认不进开工必读）**：
   - 将从 `plan.md` 滚出的旧已完成项（以及本轮核对过的旧任务记录）按**特性 / 阶段**归并成紧凑索引表或分组列表，每条尽量保留 `#taskId` 与 `shared/handoffs/task-<id>.md` 指向，确保可追溯。
   - **必须更新水位注释**（放在文件末尾或标题下方独立一行，供框架后续扫描识别「这些任务已整理过」）：
     ```html
     <!-- project-hygiene: max_task_id=549 at=2026-12-10 -->
     ```
     其中 `max_task_id` 填本次覆盖到的该项目最大**已结束**任务 ID（若项目无关联任务可填 `0`），`at` 填当天日期。
3. **`context.md`（温层，目标 ≤ 8 KB）**：
   - **提炼进来的**：从近期任务交接中抽出的、跨任务依然成立的环境口径、目录约定、接口契约、真实踩坑；
   - **遗忘过滤掉的**：
     - **过程噪声即忘**：某次 `BUILD_ID`、临时 PID、清测试数据脚本细节；
     - **被取代即忘**：已被新架构/新端口/新方案覆写的旧写法，只留现行版本；
     - **已固化即忘**：已进入仓库代码校验、单测、`AGENTS.md` 或独立 Skill 的规范，在 `context.md` 删减或只留一句话指针；
     - **长尾产出淘汰**：只保留长期翻看的手册型/架构决策型产出入口，一次性冒烟/排障报告从常驻索引摘除（仍留档在 `shared/outputs/`）。

### 3. 跨项目知识沉淀（如发现高复用经验）
- 若从多单任务中提炼出可跨项目复用的排障经验或规范，且此前没有记录，可通过 `POST $RB_API_BASE/v1/knowledge` 沉淀一篇（或先检索去重，避免写重复垃圾）。不确定是否通用时，只留在项目 `context.md` 内。

### 4. 核对与交付
- 检查最终文件体积与结构：
  - `plan.md` 字节数应显著收敛（建议 ≤ 4 KB）且无遗漏进行中/待审批任务；
  - `history.md` 包含归并索引与准确的 `<!-- project-hygiene: max_task_id=... -->` 水位行；
  - `context.md` 无前后矛盾、无密钥/token。
- 在 `shared/handoffs/task-<id>.md` 和 `shared/outputs/task-<id>/hygiene-report.md` 写明：
  1. 整理前后各文件字节数与行数对比；
  2. 归并的任务 ID 范围与写入的水位；
  3. 从旧任务新提炼的要点，以及按遗忘规则剔除了哪些过期项（附理由）。
- 最后调用任务 `complete`，`artifact` 填 `shared/outputs/task-<id>/hygiene-report.md` 的绝对路径。
