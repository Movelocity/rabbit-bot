# rabbit-bot

一个跑在飞书、Matrix 等 IM 上的聊天 Agent。**池子就是上下文**——它没有会话记忆，每一轮都从池子里读最近的对话和记忆文件，然后决定说不说、说什么。

设计原则：调度、去重、游标、预算这些**全是确定性代码**；模型只负责一件事——说话。

## 部署

前置：Node ≥ 22.19、npm；用 Docker 沙盒时再准备 Docker（`exec.shell.mode=docker`）。密钥和凭据只放仓库外的 env 文件，不要写进 `config/*.json`。

> Agent 闭环部署：读 `skills/rabbit-bot/deploy/SKILL.md`，里面有分层流程、每步期望输出、一句话复制指令和确定性排障决策树。下面的命令是它的精简版。

### 1. 装依赖并构建

首次部署或 `package-lock.json` 变化后：

```bash
npm install --no-audit --no-fund
npm run build
```

原生模块没装上时按 [DEPLOY.local.md](DEPLOY.local.md) 的「依赖安装的坑」补 `better-sqlite3`。

### 2. 写环境变量

放仓库外，权限 600，`scripts/run.sh` 启动时 source（按 `RABBIT_BOT_PROFILE` 默认读取 `~/.rabbit-bot/<profile>/credentials/env`，未设时回退 `~/.config/rabbit-bot/env`）：

```bash
mkdir -p ~/.rabbit-bot/profile-A/credentials
cat > ~/.rabbit-bot/profile-A/credentials/env <<'EOF'
DEEPSEEK_API_KEY=...
FEISHU_APP_ID=...
FEISHU_APP_SECRET=...
# 启用 Matrix 时再填：MATRIX_TOKEN=...
RABBIT_BOT_INJECT_TOKEN=...
EOF
chmod 600 ~/.rabbit-bot/profile-A/credentials/env
```

### 3. 确认执行器的默认模型

rabbit-bot 派发任务时，只有 `task.model` 非空才给本地编码 CLI 传 `-m`；为空就完全交给 CLI 自己选。
OpenCode 没配全局 `model` 时会回退到「当前 catalog 最新可用模型」，本机实测落到免费模型
`opencode/tidepool-alpha-free`，工具调用容易跑飞（任务 #76 就是）。**上线前先确认这里不是空的。**

```bash
(cd ~ && opencode debug config 2>/dev/null) | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s);const m=a.map(x=>x.info?.model).filter(Boolean)[0];console.log(m?m.providerID+"/"+m.model:"NONE")})'
```

- 输出 `deepseek/deepseek-flash` 这类正式模型 → 通过。
- 输出 `NONE` 或带 `free` 的模型 → 在 `~/.config/opencode/opencode.json` 加一行：
  ```json
  "model": "deepseek/deepseek-flash"
  ```
  也可以在建任务时显式填 `model`。改全局配置不用重启 rabbit-bot，新开的执行器会话会读到。

> 已有 session 会沿用创建时的模型；恢复旧任务不会自动换模型，需要新开会话或显式传 `--model`。

### 4. 启动并体检

```bash
pm2 start ecosystem.config.cjs   # 唯一入口；别同时手工 run.sh，会抢消息
pm2 save                         # 记录进程列表，开机自启靠它
npm run doctor                   # 进程 / 锁 / 注入口 / 沙盒 / 执行器模型 / 唤醒分布
```

### 5. 升级或改完代码

```bash
npm install --no-audit --no-fund   # 依赖有变时
npm run build                      # 后端改动必须
npm run web:build                  # 前端改动必须
pm2 restart rabbit-bot-profile-A   # 或 ~/.rabbit-bot/profile-A/bin/rb restart
```

只改 `config/prompt/*.md` 或 `persona.md` 不用 `build`，`pm2 restart` 即可。

适配器在 `config/default.json` / `config/local.json` 的 `adapters.feishu.enabled`、`adapters.matrix.enabled`、`webChat.enabled` 里开关（默认飞书和网页直聊开、Matrix 关），至少启用一个出口。
飞书启用但缺 `FEISHU_*`、或 Matrix 启用但缺 `MATRIX_TOKEN`，都会 `exit 2` 不启动（`run.sh` 预检）；已经有实例在跑会 `exit 3`。
不接 IM、只用网页直聊时，把 `adapters.feishu.enabled` 设为 `false`，保留 `webChat.enabled: true` 即可；这条路径不建 IM 长连接，适合本机试用。

## 定制它（人设 / 提示词 / 话题库）

默认人设是 `app/config/persona.md`：小池，一个直接、说人话的 UFA，带完整的说话规则和工作汇报配方。
想从最小模板自己写，再用 `app/config/persona.example.md`。

三样东西都可以换，放运行时目录（默认 `~/.rabbit-bot/<profile>/runtime/`，未设 profile 时为 `~/.config/rabbit-bot/runtime/`，环境变量 `RABBIT_BOT_RUNTIME` 可改）：

```bash
mkdir -p ~/.rabbit-bot/profile-A/runtime
cp app/config/persona.md ~/.rabbit-bot/profile-A/runtime/persona.md   # 然后改成你要的
```

| 路径 | 是什么 | 改完要不要重启 |
|---|---|---|
| `runtime/persona.md` | 人设正文，进 system prompt 的 `{{persona}}` | 要 |
| `runtime/prompt/` | 主提示词 + 三种场景剧本（`scene-*.md`）+ 说话对照（`voice-examples.md`） | 剧本不用，`system.md` 要 |
| `runtime/topics/` | 可选的话题库扩展（`topics.enabled=true` 才启用），只放闲聊谈资；业务知识用 `knowledge` 工具 | 不用 |
| `runtime/shared/` | worker 交上来的汇报（`task-<id>.md`），`read_file` 直接读 | 不用 |
| `runtime/files/` | 收到的非图片附件 | 不用 |
| `runtime/media/inbox/` | 收到的图片（压缩后的 jpeg） | 不用 |

规则只有一条：**运行时目录有就用它，没有才用仓库里的默认份。** 没有配置开关。仓库里的
`config/persona.md`、`config/persona.example.md` 和 `prompts/` 是默认份和模板，clone 下来能直接跑。

运行时目录同时就是沙盒根：容器里 `/work` 就是它，所以 `prompt/`、`topics/`、`skills/`、
`shared/`、`files/`、`media/inbox/` 在容器和宿主看到的是同一份。`shared/` 是 worker 交汇报的固定落点
（`/work/shared/task-<id>.md`）。挂载源变了进程启动时会重建容器。

## 项目级技能组

仓库根目录的 `skills/rabbit-bot/` 是项目级技能组：根 `SKILL.md` 做路由，子技能按需加载。
子技能按读者分 `ufa-` / `wa-` 前缀：`ufa-business-map` 讲 UFA 怎么只读查询，`wa-business-map` 讲 WA 怎么维护 `runtime/business`。

`npm install` 会通过 `postinstall` 把整个组同步到 `~/.agents/skill-library/rabbit-bot`，并在 `~/.agents/skills/rabbit-bot/SKILL.md` 只放一个索引。扫描器会递归找 `SKILL.md`，所以子技能不能和索引放在同一棵目录下。

```bash
bash ../scripts/install-skills.sh          # symlink 技能组（默认）
bash ../scripts/install-skills.sh --copy   # 复制到 skill-library
RABBIT_BOT_SKIP_SKILLS=1 npm install       # 安装时跳过
```

`AGENTS_SKILLS_DIR` / `AGENTS_SKILL_LIBRARY` 可覆盖两个目标根目录。

## 怎么和它说话

| 方式 | 命令 |
|---|---|
| 飞书私聊 / 群里 @ | 直接发 |
| Matrix 私聊 / 群里 @ | 直接发（私聊按房间成员数 ≤2 判定） |
| 本地注入（绕过 IM） | `npm run inject -- "在吗"` |
| 网页直聊 | 打开管理台 `http://127.0.0.1:3738/`，登录后到「会话」里的「网页直聊」 |
| 浏览器管理台 | 同一个入口 `http://127.0.0.1:3738/`（端口见 `config.api.port`） |

## Web 管理台与登录

正式服务启动后，打开 `http://127.0.0.1:3738/` 就是唯一入口：管理台和网页直聊共用一次
账号密码登录，默认账号 `rabbit-bot`。

- **首次使用**：没有配置密码时，页面引导设置一次密码（至少 6 位），哈希存 SQLite，
  不落明文。设置完成后即可登录。密码忘了：清掉库里 `kv` 表的 `webchat.password.v1`
  或改用配置密码。
- **预置密码**：在 `config/local.json` 写 `webChat.password`，或用环境变量
  `RABBIT_BOT_WEB_PASSWORD`（环境变量优先）。配置了密码就不再走首次引导。
- **两条鉴权通道**：浏览器登录会话可以访问整个管理台（`/v1/*`）；脚本、任务 worker
  继续用 `RABBIT_BOT_API_TOKEN`（默认在 `app/data/run/api.token`）。两条通道互不影响。
- 旧的 `/chat` 入口已合并，访问会 302 到 `/?tab=chat`。

**聊天收发走已启用的 IM（飞书 / Matrix）或网页直聊；任务审批在任务发起的 IM 聊天或固定审批房完成。Web 管理台负责查看和管理人格、提示词、记忆、任务与只读面板。**

## 网页直聊

不想接飞书 / Matrix 时，可以直接用网页对话：关掉 `adapters.feishu.enabled` / `adapters.matrix.enabled`，保留 `webChat.enabled: true`，在管理台「会话」页左侧的「网页直聊」
分组里发消息，机器人回复会写回同一个池；网页池的发送固定免审，不进入 IM 审批流程。
独立页面 `/chat` 已取消。

- **配置项**（`config/default.json` 已给默认值）：

  ```json
  {
    "webChat": {
      "enabled": true,
      "username": "rabbit-bot",
      "pool": "web-chat",
      "title": "网页直聊",
      "sessionDays": 30
    }
  }
  ```

  最终会话池是 `web:<pool>`（默认 `web:web-chat`），在管理台会话页的「网页直聊」分组
  里固定展示；登录会话默认 30 天，存在 SQLite，重启不掉线。
- **权限边界**：公网部署时请先预置密码再开放端口，避免别人抢先完成首次引导。
  浏览器登录会话等同于管理员，不要把它当成只读账号。
- **链路**：网页消息按私聊入池 → 调度器去抖唤醒 agent → 回复经 web 适配器写回同一个池
  → 前端轮询展示。网页池出站消息不走发送审核。不需要外部 IM 长连接。

能做的事：

- 会话：看池列表（alias / 标题 / 私聊群聊 / 最后消息时间 / 总数），看消息时间线并区分机器人自己发的；每 3 秒轮询，支持向上翻页。「网页直聊」单独成组，可直接在页面输入框发消息。
- 任务：按 status / executor / 关键词过滤，分页浏览；点“预览详情”在弹窗里看完整字段、最近事件和 worker 快照；`pending_approval` 的任务可在弹窗里改描述后通过并执行 / 驳回。开启 `taskApproval` 后，任务提示会发到任务发起的聊天（或固定的 IM 审批房），主人贴 OK 就直接启动，Web 只是可选的备用入口。
- 权限：按 status 过滤查看权限申请；**这是运行时权限申请，审批请在已启用的 IM（飞书 / Matrix）里完成，此页只展示**。
- Worker：只读查看 worker_id / name / kind / status / last_seen_at。
- 计划：只读查看待办列表。
- 日程：管理 tab 里新建 cron / N 分钟后一次的日程，查看下次触发时间和状态，可取消；到点事件写进共用的 schedule 池。
- 记忆：按当前池和用户查看，可直接改正文或删除（新增/过期仍走 IM）。
- 人格：可直接编辑人设和系统提示词，保存到运行时目录；下一轮换新会话生效。
- 调度：私聊唤醒间隔、群聊 tick 周期、任务群 tick 周期三个值（按秒展示）；保存后立即生效，并写入 `<dataDir>/run/scheduler.json`，重启后仍保留。被 @ 的消息仍走快速去抖。任务事件按任务群周期 batch 进下一次 tick，不对每条进度单独唤醒。
- 执行器：探测 `opencode` / `mimo` / `codex` / `claude`；可选新建任务的默认 worker，保存到 `<dataDir>/run/executor.json`，重启后仍保留。显式指定 executor 的任务不受影响。`claude` 需要宿主全局安装 Claude Code CLI（PATH 上的 `claude`，或用 `CLAUDE_BIN` 指定路径）。
- 技能：只读列表（名字、描述、SKILL.md / data 路径）。
- 业务知识：只读预览 `runtime/business` 的业务地图：左侧分类/列表，右侧详情；支持搜索和只读关系图（点节点看详情）。
- 顶栏显示 API 健康状态和当前连接地址；移动端可用。

前端在 `app/webapp/`：React + TypeScript + TailwindCSS（Vite）。`app/web/` 是构建产物，
后端按 `/ui/*` 直接托管，所以运行时不需要前端构建链；构建产物也不引用任何 CDN、外部字体或图片。

```bash
# 首次改前端：装依赖
npm --prefix webapp install

# 开发：终端 1 跑只读 API + 静态页，终端 2 跑 Vite（固定 6173，代理 /v1 和 /health 到 3738）
npm run web
npm run web:dev

# 构建：把 webapp 产物写回 app/web（带 hash 的 assets）
npm run web:build
```

改了 `webapp/src` 之后要跑一次 `npm run web:build`，否则正式服务还是旧页面。

### demo 模式（只看现有库）

```bash
npm run web                 # 默认 127.0.0.1:3738，读 data/rabbit-bot.db
npm run web -- --port 3748  # 正式服务占着 3738 时换端口
npm run web -- --host 0.0.0.0
```

demo 模式不连任何真实 IM、不需要 LLM 凭据，提供只读会话/任务面板和人格、提示词、记忆管理。
它没有入池能力，也不会生成回复；聊天收发走已启用的 IM（飞书 / Matrix），任务审批默认在任务发起时的 IM 聊天/审批房完成，Web「任务」页是可选的备用入口。

## 任务执行模型

每个任务一个一次性进程，不常驻 worker：建任务时给 `work_dir`，系统把任务文档写到运行时目录
`<runtimeDir>/.ufa/tasks/task-<id>.md` 并启动 `opencode` / `mimo` / `codex` / `claude`（默认 worker 可在管理台设置里选），
恢复时复用同一个 session id。
执行器用 `worker_id = <executor>-<task_id>` 回传进度与结果：
`POST /v1/tasks/:id/touch|progress|complete|fail`。
审批、任务事件和 Web 看板都基于这套回传，不再有 worker 注册 / 领任务。

执行器不在 rabbit-bot 的进程树里：启动时经过两级 launcher/reaper 脱管（reaper 被
launchd 收养），`pm2 restart` 的 treekill 杀不到它，所以主服务重启不会带走正在跑的任务。
pid、命令行和退出码落在 `data/tasks/<id>/runner.state.json`（含 `ps` 启动时间，防 pid 复用），
主服务启动后由巡检自动 re-attach 还活着的执行器；要停只能走任务 stop/cancel。

### claude 执行器

`claude` 执行器参考 `multica` 的方式，直接以 `-p --output-format stream-json` 驱动 Claude Code，
从 `system` 事件抓 `session_id`，从 `result` 事件抓 usage / `total_cost_usd`。CLI 用宿主全局安装的
`claude`（PATH 上能找到），装在别处时用 `CLAUDE_BIN` 指定路径。

鉴权沿用 Claude Code 自己的方式，在 `~/.rabbit-bot/<profile>/credentials/env`（或 pm2 环境）里配：

```bash
ANTHROPIC_API_KEY=...            # 或 ANTHROPIC_AUTH_TOKEN + ANTHROPIC_BASE_URL（代理 / 网关）
# CLAUDE_BIN=/path/to/claude     # 可选：全局 claude 不在 PATH 时指定
```

宿主没装 `claude` 时，管理台探测会显示未安装；先装好全局 CLI（或在 env 里配 `CLAUDE_BIN`）再重启。

## 目录

```
src/core/        调度器、消息池、计划、循环守卫、读图、沙盒文件区、容器沙盒
src/agent/       pi 会话封装（engine）、工具定义（tools）、提示词（prompt）
src/adapters/    飞书 / Matrix / mock（sim 与测试用）
src/ctl.ts       运维命令（pause / resume / status / usage / wakes / plans …）
scripts/         run.sh（pm2 的前台入口：读 env → 预检 → exec node）、doctor.sh（体检）、inject.sh（注入）、sbx.sh（沙盒容器）
docker/          沙盒镜像 Dockerfile
test/            离线测试，node --test（条数以 npm test 输出为准）
data/            运行时数据（db / media / 会话），.gitignore
prompts/         默认提示词模板（真身在运行时目录）
```

## 工具清单（模型能调的 11 个）

| 工具 | 干什么 |
|---|---|
| `chat` | `send` 发消息（唯一对外出口）/ `skip` 这轮不回 / `view` 读图进上下文 / `list` 有哪些池 / `search` 翻原话 |
| `memory` | `recent` / `search` / `add` / `expire`（不再成立，关掉）/ `update`（就地订正）/ `help` |
| `plan` | 计划看板（md）：`create` / `list` / `show` / `goal-add` / `goal-check` / `progress` / `status` / `archive` / `help` |
| `schedule` | 定时日程：`create`（cron 重复 / `delay_minutes` 后一次，content 是到点带给自己的原话）/ `list` / `cancel` / `help` |
| `approval` | 查看和裁决 worker 的权限申请：`list` / `get` / `decide`（approved / rejected）/ `help` |
| `task` | 任务面板：`create`（建任务，pending_approval 等审批）/ `list` / `get` / `updates` / `resume` / `note` / `cancel` / `status` / `help` |
| `worker` | `list` 看已注册的 worker（id / 名字 / kind / 状态 / 最近心跳）/ `help` |
| `read_file` / `write_file` | 读写 `/work` 里的文件（整份覆盖；追加走 `terminal` 的 `>>`） |
| `terminal` | 在 Docker 沙盒里跑命令：列目录、`rg` 搜内容、算数（碰不到宿主文件系统） |
| `rb` | 只给运维和查询：`pool-*` / `plan-list` / `mem-search` / `img-*` / `web-*` / `skills`；业务写入会被挡住并指向对应工具 |

业务数据（池/计划/日程/记忆/图片/联网/技能）走宿主 REST API，文件和 shell 落在 `/work`。
见 [docs/sandbox-api.md](docs/sandbox-api.md)。

命令在 Docker 沙盒里跑（`/usr/local/bin/rb`）。

## 文档

- [docs/OPERATIONS.md](docs/OPERATIONS.md) —— 运维命令全表、故障排查
- [docs/NOTES.md](docs/NOTES.md) —— 踩过的坑和当时的判断
- [../docs/agent-environment.md](../docs/agent-environment.md) —— 多环境部署（macOS / Linux / Windows WSL2）
- [DEPLOY.local.md](DEPLOY.local.md) —— 这台机器上的部署事实（端口、路径、容器参数、自启）
