---
name: rabbit-bot
description: >-
  rabbit-bot 项目技能组工作区索引。处理业务地图、需求澄清、项目拆解与排期、四段式工作汇报、业务关系建模、仓库部署与排障时先读本索引，再按职责读取 skills/rabbit-bot/ 下对应子技能。
---

# rabbit-bot 项目技能组（工作区索引）

完整子技能位于仓库 `skills/rabbit-bot/` 下（本文件仅作单层索引，避免扫描器把子技能拆碎）：

| 子技能 | 适用角色 | 触发场景 | 路径 |
| :--- | :--- | :--- | :--- |
| `ufa-business-map` | UFA | 只读查业务地图、解释关系、算影响面、判断该不该派活 | [SKILL.md](../../../skills/rabbit-bot/ufa-business-map/SKILL.md) |
| `wa-business-map` | WA | 新增/修改业务地图、lint 校验与汇报 | [SKILL.md](../../../skills/rabbit-bot/wa-business-map/SKILL.md) |
| `business-relation-modeling` | UFA / WA | 设计、清洗、评审业务关系图 | [SKILL.md](../../../skills/rabbit-bot/business-relation-modeling/SKILL.md) |
| `product-manager` | UFA / WA | 需求说不清、判断活能不能接、把验收和停损定下来 | [SKILL.md](../../../skills/rabbit-bot/product-manager/SKILL.md) |
| `project-manager` | UFA / WA | 切分一天可验的任务块、排优先级、管触发式风险、算斜率 | [SKILL.md](../../../skills/rabbit-bot/project-manager/SKILL.md) |
| `reporting` | UFA / WA | 写工作汇报、验收产出、四段结构与可复核硬规则 | [SKILL.md](../../../skills/rabbit-bot/reporting/SKILL.md) |
| `requirement-methods` | UFA / WA | Example Mapping / Impact Mapping / Shape Up / PR-FAQ 模板 | [目录](../../../skills/rabbit-bot/requirement-methods/) |
| `deploy` | UFA / WA | 部署、升级、pm2 / Docker 排障、接飞书或网页直聊 | [SKILL.md](../../../skills/rabbit-bot/deploy/SKILL.md) |

> 在 Antigravity 内以 UFA 身份管理项目与派发 WA 时，配合读取同级技能 [agy-ufa/SKILL.md](../agy-ufa/SKILL.md)。
