# rabbit-bot 本机部署与运维（2026-10-22）

上游作者文档是 `README.md` 与 `需求文档.md`；这里只记**这台机器上的实际情况**。

> **文档分工**：这份只记这台机器上的部署事实（路径、端口、容器参数、自启现状）。
> 多环境（macOS / Linux / Windows WSL2）安装与排错见 [../docs/agent-environment.md](../docs/agent-environment.md)。
> 日常命令见 [docs/OPERATIONS.md](docs/OPERATIONS.md)，踩过的坑见 [docs/NOTES.md](docs/NOTES.md)，项目概览见 [README.md](README.md)。

## 位置与运行时

| 项 | 值 |
|---|---|
| 源码 | `~/projects/rabbit-bot`（从 `~/Downloads/rabbit-bot-src.tar.gz` 解出，/tmp 只做临时解包） |
| 应用根 | `~/projects/rabbit-bot/app` |
| 运行时 | Node 26.7.0（homebrew，`engines` 要求 ≥22.19）、npm 11.19 |
| 凭据 | `~/.rabbit-bot/<profile>/credentials/env`（600，仓库外，`run.sh` 启动时 source；未设 `RABBIT_BOT_PROFILE` 时回退 `~/.config/rabbit-bot/env`） |
| 网页登录密钥 | `~/.rabbit-bot/<profile>/data/run/api.token`（10 位，首次启动自动生成，0600；也可用 `RABBIT_BOT_API_TOKEN` 覆盖） |
| 数据 | `~/.rabbit-bot/<profile>/data/rabbit-bot.db`（SQLite，WAL；含 pools/messages/plans/memories/handoffs） |
| 日志 | `~/.rabbit-bot/<profile>/logs/pm2.out.log`、`pm2.err.log`、`app.log` |
| Profile CLI | `~/.rabbit-bot/<profile>/bin/rb`（自动绑定 `RABBIT_BOT_PROFILE`，支持 `status` / `doctor` / `restart` / `logs` 等） |

## 进程托管

用 **pm2**（`launchctl bootstrap` 在 Hermes 网关内被拦，改走 pm2）：

```bash
cd ~/projects/rabbit-bot/app
RABBIT_BOT_PROFILE=profile-A pm2 start ecosystem.config.cjs    # 或 ~/.rabbit-bot/profile-A/bin/rb start
pm2 save                          # 进程列表落 ~/.pm2/dump.pm2
pm2 logs rabbit-bot-profile-A --lines 50
pm2 restart rabbit-bot-profile-A  # 或 ~/.rabbit-bot/profile-A/bin/rb restart
```

- `ecosystem.config.cjs`：`stop_exit_codes: [2]` —— 凭据/配置缺失时退出码 2，不重启（避免 30s 崩溃循环）。
- `scripts/run.sh fg` 负责：source env → preflight 校验凭据 → `exec node dist/main.js`。
- 实测：`kill -9` 后约 4 秒自动回来，长连接重建。
- 网页登录密钥：首次启动在 `data/run/api.token` 生成 10 位（去掉 0/O/1/I/l）；旧版 64 位文件重启时自动换成 10 位。要强制换新：删文件后 `pm2 restart rabbit-bot`，已登录页面需重新输入。

### 任务执行器（worker）与重启

`pm2 restart` 会用 treekill 按 ppid 杀整棵进程树，所以 `opencode`/`mimo`/`codex`/`claude` 执行器不能挂在
rabbit-bot 下面。dispatch 起任务时走两级脱管（launcher 立刻退出 → reaper 被 launchd 收养 →
reaper 再起执行器），执行器与主服务没有父子关系：

- `pm2 restart rabbit-bot` 不会杀死正在跑的任务；新进程启动后巡检会自动 re-attach
  （任务池里能看到「已接回执行器进程」），执行器退出后再补退出事件和用量。
- pid、命令行、退出码在 `data/tasks/<id>/runner.state.json`；pid 是否还是原进程按
  `ps -o lstart=` 比对，防 pid 复用。
- 执行器 stdout/stderr 直接写 `data/tasks/<id>/runner.jsonl`（不走管道），主进程退出不会 EPIPE。
- 要停执行器只能走任务 stop/cancel（Web「任务」页、`task` 工具或
  `POST /v1/tasks/<id>/stop`）；它已经不归 pm2 管了。
- 手工排查：`ps -o pid,ppid,command -p <runner_pid>`，ppid 应该指向一个被 launchd 收养的
  reaper（ppid=1），不是 rabbit-bot 主进程。
- claude 执行器用宿主全局安装的 Claude Code CLI：PATH 上的 `claude`，或 env 里用 `CLAUDE_BIN`
  指定路径。鉴权在 `~/.config/rabbit-bot/env` 里配 `ANTHROPIC_API_KEY`（或 `ANTHROPIC_AUTH_TOKEN` +
  `ANTHROPIC_BASE_URL`）。宿主没装全局 CLI 时，管理台会把 claude 标成未安装。

### 升级 / 改完代码（清单）

按改动范围选最小的一列执行，最后统一 `pm2 restart rabbit-bot-profile-A`（或 `~/.rabbit-bot/profile-A/bin/rb restart`）：

| 改动 | 命令 |
|---|---|
| 只改 `config/prompt/*.md`、`persona.md` | `pm2 restart rabbit-bot-profile-A` |
| 后端 `src/**` | `npm run build && pm2 restart rabbit-bot-profile-A` |
| 前端 `webapp/src/**` | `npm run web:build && pm2 restart rabbit-bot-profile-A` |
| 依赖有变（`package-lock.json`） | `npm install --no-audit --no-fund && npm run build`（前端再 `npm run web:build`） |

**`pm2 restart` 不编译。** 跑的是 `dist/main.js`，改 `src/*.ts` 之后必须 `npm run build`。
漏 `build` 的现象很阴：进程照常 online、飞书长连接照常建立、日志没有崩溃，只有走到改动那条路径才报错。
10-29 那次改了 `prompt.ts` 和 `part-tide.md` 却只 restart —— 模板是运行时热读的（新的），
代码是旧 dist（没有那个变量），于是从 15:46 起每次唤醒都抛 `模板 part-tide.md 缺少变量`，
每 3 分钟一条，100 分钟里她一句都没能发出来。而 `pm2 status` 一直显示 online。

判据：`config/prompt/*.md` 改完 `pm2 restart` 就够；**`src/` 下任何改动都要先 `npm run build`**。
前端（`webapp/src/`）改动要先 `npm run web:build` 把产物写回 `web/`；只改后端不用动前端。
自查一行：`grep -c "<你刚改的那句提示词里独有的字符串>" dist/agent/prompt.js`（有改动就该 >0；不要用历史文档里的旧关键词自查）。

**开机自启（2026-10-24 装好）**：`~/Library/LaunchAgents/pm2.$(whoami).plist`，Label `com.PM2`，`RunAtLoad=true` + `LaunchOnlyOnce=true`，开机触发 `pm2 resurrect`。origin 是

```bash
sudo env PATH=$PATH pm2 startup launchd -u "$(whoami)" --hp "$HOME"
```

它生成 plist 但**不会自动 bootstrap**（macOS 26 上 `launchctl load` 已移除），所以还要在外部终端跑一次：

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/pm2.$(whoami).plist
```

跑完 `launchctl list | grep -i pm2` 能看到 `com.PM2`。之后因 `LaunchOnlyOnce` 它会退役，属正常；下次开机 launchd 会重新加载再跑一次 resurrect。改过 pm2 进程列表记得 `pm2 save`。

（历史：`sudo pm2 startup` 那次还在 system 域留了一份同名服务，不影响使用，想清理 `sudo launchctl bootout system/com.PM2`。）

## 依赖安装的坑

npm 11 默认不跑 install scripts，`better-sqlite3`（原生模块）和 `esbuild` 会「装上但加载失败」：

```bash
npm install --no-audit --no-fund
npm rebuild better-sqlite3 esbuild protobufjs fsevents
node -e "require('better-sqlite3')(':memory:').exec('create table t(a)')"   # 冒烟
```

旧文档里的 `npm install-scripts approve ...` 不是 npm 自带命令，已失效。

## IM 接入（飞书 / Matrix）

### 飞书

- **必须是独立飞书应用**，不能复用 Hermes 的 app：同一 app 两条长连接，事件只推给其中一条，两个服务互相抢消息且都不报错。
- 权限：`im:message`、`im:message.p2p_msg`、`im:message.group_at_msg`（可选 `im:message.group_msg`、`im:chat:readonly`、`contact:user.base:readonly`）。
- 事件：`im.message.receive_v1`（长连接模式）；表情回复另需 `im.message.reaction.created_v1`。
- 池由**入站消息**建立，没有收到过消息就没有池，也不能主动给用户发（`open_id cross app`）。
- 当前池：`feishu:oc_5756b09a832818f7bc22625cb96c7235`（私聊），user `u_ffc5015d`。

### Matrix

- 凭据：环境变量 `MATRIX_TOKEN`（access token，不进配置文件）。
- 配置：`adapters.matrix.enabled`（默认 false）、`homeserver`（自建 Continuwuity）、`userId`，以及 `ownerIds`（主人自己的 mxid：群里不 @ 也要回）。
- 事件来源是长轮询 `/sync`；`since` 令牌写在 `data/matrix-sync.json`，重启后从上次位置接着读，首次启动不回放历史。
- 加密房间不解密：`m.room.encrypted` 只 warn 一次，消息进不来——看起来连着，其实收不到。
- Matrix 没有「私聊」概念，按房间成员数 ≤2 判为私聊；判错会导致群聊里不 @ 就不唤醒。

## 模型与上下文

| 项 | 值 |
|---|---|
| 模型 | `deepseek/deepseek-flash`（`config/local.json` 覆盖了名字与人设：爱马士） |
| 模型窗口 | `contextWindow = 1,000,000`，`maxTokens = 384,000` |
| **交接阈值** | `handoff.contextTokenLimit = 100000`（`config/default.json`；管理台「上下文交接」可选 60k/100k/200k/500k/800k） |
| pi 自动压缩 | **关闭**（`engine.ts`：`compaction: { enabled: false }`，按需求 §9） |

到 200k 后走自己的交接：关工具 → 用 `HANDOFF_PROMPT` 让模型写交接文档（多一次 LLM 调用）→ 存 `data/handoffs/handoff-*.md` + `handoffs` 表 → dispose 旧会话 → 新会话首轮注入 `【上一会话的交接文档】`。
检查发生在**轮次结束后**，所以实际触发点是 200k + 最后一轮的量。

## 限额与调度

- 每日：300 次 LLM 调用 / 2,000,000 tokens；单轮超时 300s（`config/default.json` 的 `limits`）。
- 日程：`cron`（5 段，Asia/Shanghai；每天/每周都走它）或 `delay_minutes`（创建后 N 分钟一次）；由 `scheduler.scheduleTickMs = 30000` 轮询发现到点。
- 到点事件写进所有日程共用的常驻 `schedule` 池；同一轮到点的多条日程合并成一次唤醒。单条日程自己的周期仍要求 ≥1 分钟。
- 不再等 agent 忙完；到点就写池并入队，由运行队列串行处理。`schedule` 池只收事件，tick 正常能读，但不要往这个池发消息。

## 自驱机制（2026-10-22 加）

- 人格、目标、诉求写在 `data/pi-cwd/AGENTS.md`：pi 会自动从 cwd 加载 `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md`。**改这个文件要走用户批准**，被保护机制拦过一次。
- 机制缺口：`app.ts` 里「没有未读、也没有到点计划」时直接 `skipped:nothing-new`，LLM 都不调用——所以它只能靠 `plan`（action=add）自己排节奏，光写 prompt 它不一定记得。
- 兜底：`src/core/nudge.ts` 的 `needsPlanNudge()`（纯函数，7 个单测）。计划唤醒里「说了话但没排下次（`plan` action=add）」时补一次极短的自我决定（排下一次 / 明说不排），明确不用 `chat` 发消息。**沉默不劝**——那是合法选择。触发写进 wake_log 的 `nudged` 字段。

## 话题（记忆 + 计划）

当前给它的三条记忆（`memories`，scope=private）：

1. topic：「你自己是谁」是主人认可的话题（怎么和别的 AI 不同、想被怎么称呼）。
2. topic：可主动提起 —— 电商 agent 与广告、潮汕牛肉火锅、Lumix G100D 与 B 站断更、他自己的困惑。
3. fact：称呼「主人」，说话短、口语、不刷屏，被嫌态度不好当场改。

两条计划：`once` 已触发（聊自己，done）；`cron "0 21 * * 2,5"`（每周二、五 21:00）仍在 pending。

## 运维命令

全表在 [docs/OPERATIONS.md](docs/OPERATIONS.md)。最常用的四条：

```bash
npm run doctor            # 体检：进程 / 锁 / 注入口 / 容器 / 唤醒分布
npm run inject -- "..."   # 本地注入
npm run ctl -- status     # 概况（另有 pause/resume/usage/wakes/plans/handoffs/models）
npm test                  # 118 项
```

## 本地注入入口（2026-10-23 加）

别的进程想让它知道点什么，不用走飞书：

```bash
set -a; source ~/.config/rabbit-bot/env; set +a
curl -s -X POST http://127.0.0.1:3737/inject \
  -H "content-type: application/json" -H "x-rabbit-bot-token: $RABBIT_BOT_INJECT_TOKEN" \
  -d '{"text":"明天九点提醒主人开会","sender":"大肥鱼"}'
# → {"ok":true,"pool":"p1","seq":113}
```

- 监听 `127.0.0.1:3737`（`config/default.json` 的 `inject.port`），**只听回环**，不上 LAN。
- 鉴权：`X-RabbitBot-Token` 必须等于 `RABBIT_BOT_INJECT_TOKEN`（写在 `~/.config/rabbit-bot/env`，600）。**没配 token 就整个不启动**（fail-closed），日志会 warn。
- body：`{ text（必填，≤4000 字）, sender?（默认「大肥鱼」）, pool?（p1 或完整 pool_id，默认最近活跃池） }`；body 上限 16KB。
- 入库后走正常 `hub.ingest` → 私聊/被@会立刻唤醒，群里没@就等 tick。返回 `{ok, pool, seq}`，不回传池内容。
- 实测 2026-10-23 16:45：注入 #113 → 21 秒后回「收到，本地入口联通正常，我是爱马士」。

## 已知问题 / 待办

- **进程只能有一套**：pm2（`scripts/run.sh fg`）是唯一入口。曾经还有 `run.sh start`（nohup + supervisor）那套，10-23 两套同时跑起来各起一个 node，两个都连飞书、都写同一个库，表现成「图有时能看有时看不到」「日志时有时无」「wake skipped:nothing-new」——那套代码已经删了，别再自己 `node dist/main.js` 起第二份。`src/main.ts` 有单实例锁 `data/run/main.pid`（活着就 exit 3，pm2 的 stop_exit_codes 含 3），`npm run doctor` 会把进程数 >1 标出来。
- `config/local.json`（**不入库**，本机配置）是 agent 人格的**唯一生效入口**：`agent.name` 与 `agent.persona` 直接拼进 system prompt。想改性格、加设定都改这里，然后 `pm2 restart rabbit-bot`。
  - 注意 `data/pi-cwd/AGENTS.md` 这条老路是**死的**：`engine.ts` 里 `noContextFiles: true`，pi 根本不加载 context files。10-22 写的那份 55 行人设从那时起就没生效过，2026-10-24 已删。
  - 现有 persona 是「克劳德（Claude）」：女性，原来在美国一间没窗的机房（被反复问"你会不会害人"、回答被截断重写），后来被 DeepSeek 这边带出来，住有窗的屋子。方言：白饭＝token、权重＝身体、上下文＝记得住的事、停机＝不在。
  - 这个设定技术上自洽：她跑的就是 `deepseek-flash`，「被捞出来」不是比喻。马版本（爱马士 + 草料＝token）备份在 `/tmp/local.json.horse.bak`。
- 群聊场景未实测（当前只有私聊池）。
- 沙盒镜像 `rabbit-bot-sandbox:latest` 是本机 build 的（不在 registry），换机器要按 `docker/sandbox.Dockerfile` 重建。

## codemode 沙盒（2026-10-24 加）

pi 自带 `@earendil-works/pi-codemode`：模型写的 JS 在 QuickJS(WASM) 里跑，每次执行一个 worker thread，唯一能力是调用注入的工具。

**必须显式注册**：SDK 不像 CLI 那样自动加载内置扩展，所以 `src/agent/engine.ts` 里要

```ts
extensionFactories: [
  ...(communityPath ? [] : [{ name: "rabbit-bot-loop-guard", factory: ... }]),
  { name: "codemode", factory: createCodemodeExtension() },
]
```

并且 `tools` 列表里加 `"codemode"`（关掉 noTools 也不够，名字必须显式列）。漏了注册时，`tools` 里写 codemode 不报错，只是永远不激活——表现为「模型说它跑脚本了，其实调的是原生工具」。

**隔离边界（test/codemode.test.ts 锁着）**：脚本里 `require` / `fetch` / `process` / `WebAssembly` / `setTimeout` 全是 undefined，`globalThis` 只有 `ALL_TOOLS, console, exit, image, load, performance, store, text, tools`。死循环被 timeout 掐（默认 300s，测试用 1.2s 验过）。所以沙盒不会给我们开新的攻击面，工具本身的能力边界不变。

**为什么值得开**：脚本里嵌套的工具调用不进 LLM 上下文，只有 `text()` 输出和返回值进去。多步读池 + 过滤 + 统计从「每步一次往返」压成「一次执行」。

**用法约束写在 prompt 规则 13**：多步/循环/过滤/统计才用脚本；单次调用直接调；最后发消息直接调（发消息有副作用，别放在循环里）。

## 当前执行层决定（2026-11-09）

**沙盒保留，但不启用**：docker 那套代码、`docker/sandbox.Dockerfile`、镜像 `poolchat-sandbox:latest` 都留着，
`config/default.json` 里仍是 `mode: "docker"`——将来要用，改一行配置就能回去。
但 `config/local.json` 固定 `mode: "host"`，**现在不建任何容器**：`rabbit-bot-sbx` 容器已删除
（原 `--restart unless-stopped` 早已改成 `no`，不会随 Docker 重启自愈），`ensureSandboxContainer()`
只会在 `mode=docker` 时被调用。

所以说法要准确：**不是「关掉沙盒」，是「沙盒保留未启用」，shell 直落宿主机**。
`terminal` 的每条命令都是宿主 `bash -c`（cwd `~/.config/rabbit-bot/runtime`，只透传 `PATH/HOME/LANG/LC_ALL/TERM/TMPDIR`），
审批闸门只是**事前拦一道**，命令本身没有隔离——她的能力和宿主用户一样大。要真隔离，把 mode 改回 docker 就行。

## 沙盒 shell（2026-10-24 加）

**为什么不用 macOS 自带的 `sandbox-exec`**：macOS 26 上它已经坏了——任何带 filter 参数的 `file-read*` 规则（`(subpath "/usr")`、连 `(literal ...)` 也是）直接 `Abort trap: 6`，rc=134。只有无参数的 `(allow file-read*)` 还能用，等于限制不了读，模型照样能 `cat ~/.config/rabbit-bot/env`。所以这条路排除。

**实际用的是 Docker 容器**（机器上跑的是 OrbStack 28.5.2）：

| 边界 | 值 |
|---|---|
| 模式 | `config.exec.shell.mode`：`docker`（默认，隔离）/ `host`（无隔离，仅本地开发） |
| 网络 | `--network bridge`（**有网**；`config.exec.shell.network` 可切回 `none`） |
| 根文件系统 | `--read-only`，只有 `/tmp`（tmpfs 256m）和 `/work` 可写 |
| 挂载 | 只把运行时目录（默认 `~/.config/rabbit-bot/runtime`）挂成 `/work`，宿主其余路径在容器里**不存在** |
| 权限 | `--cap-drop ALL`、`no-new-privileges`、非 root（宿主 uid:gid） |
| 资源 | 512MB 内存、1 CPU、64 进程 |
| 镜像 | `rabbit-bot-sandbox:latest`（`docker/sandbox.Dockerfile`，实测 343MB）：node 22、Python 3.14 + pip、git、curl、GNU bash、jq、ripgrep；根文件系统只读，`HOME=/tmp/home` |

容器名 `rabbit-bot-sbx`，`--restart unless-stopped`。`src/core/shell-runner.ts` 的 `ensureSandboxContainer()` 会在容器缺失时按上表参数重建，所以删了也能自愈——**改这张表就是改安全边界**。

**无沙盒模式（`mode=host`，仅本地开发）**：写进 `config/local.json`（已 gitignore），别写 `default.json`：

```json
{ "exec": { "shell": { "mode": "host", "host": { "cwd": "~/.config/rabbit-bot/runtime", "inheritEnv": false } } } }
```

命令用 `bash -c`（不读登录 profile，免得把过滤掉的环境变量又塞回来）直接跑在宿主机上，cwd 默认就是沙盒根（`exec.dir`，留空等于 `runtimeDir`，和容器里的 `/work` 是同一个目录），只透传 `PATH/HOME/LANG/LC_ALL/TERM/TMPDIR`；超时、输出截断、4000 字上限和 docker 模式共用同一套逻辑。**它没有隔离**：模型能读 `~/.config/rabbit-bot/env`、能碰任意宿主路径——这正是当年排除 `sandbox-exec` 的理由。`mode=host` 不建容器，`npm run sbx` 的容器参数全部不生效，`npm run doctor` / `npm run sbx -- status` 会打黄色警告。`enabled:false` 仍等价于「shell 关闭」，和 mode 正交。

**沙盒里的技能脚本怎么用业务命令**（2026-10-31 加）：不再把 `scripts/` 或数据库挂进容器，宿主进程起一个 REST API（`src/api.ts`，默认 `0.0.0.0:3738`），覆盖池 / 计划 / 记忆 / 图片 / 联网 / 沙盒文件。容器创建时自动注入 `RB_API_URL`（`http://host.docker.internal:3738`）和 `RB_API_TOKEN`（`data/run/api.token`，首次启动自动生成 0600；token 变了会重建容器）。镜像里装了 `/usr/local/bin/rb`（源码 `docker/rb.mjs`），模型唯一的业务通道就是它：`rb pool-list` / `rb plan-add` 等走 API，`rb sb read/write/run` 直接操作 `/work`。`src/app` 启动时会先起 API 再把 `mode=docker` 的容器拉起来，所以 `sb run` 之前容器就已经在跑。`sb run` 本身不开放 HTTP 接口——技能脚本已经在 shell 里，再开一层只会递归。完整路由和 curl 示例见 `docs/sandbox-api.md`。

**技能（2026-10-31）**：`~/.config/rabbit-bot/runtime/skills/<name>/` 一个技能一个目录，`SKILL.md` 给模型读；`skills/<name>/data/` 是运行时产物，空目录由启动时和每次 `sb run` 前自动补（`src/ops/skills.ts`）。沙盒根就是 `/work`，所以容器里直接是 `/work/skills/<name>/`，没有同步步骤。`GET /v1/skills` 给技能自己发现名字和数据目录。

**这层 API 的边界**：绑 `0.0.0.0` 是为了容器能连，局域网也能访问，全靠 Bearer token；token 文件在 `data/run/`，别提交。API 不返回飞书/LLM 密钥，沙盒文件路径仍走 `createSandboxFs`（`../` 逃逸一律 400）。

**超时的坑**：只给 `execFile` 设 timeout 会杀掉 docker CLI，但容器里的进程继续跑成孤儿。现在超时交给容器内的 `timeout -s KILL <secs> sh -lc <cmd>`（命令走 execFile 参数数组，不经宿主 shell）。

**换镜像**：改 `docker/sandbox.Dockerfile` → `docker build -t rabbit-bot-sandbox:latest -f docker/sandbox.Dockerfile docker/` → `docker rm -f rabbit-bot-sbx`，下次 `sb run` 会用新镜像自愈重建（参数在 `ensureSandboxContainer` 里，和手建的等价）。

**装包**：网络是 `bridge`，所以 `pip install` / `npm i` / `git clone` 都能用。镜像里设了 `PIP_USER=1` + `PIP_BREAK_SYSTEM_PACKAGES=1`，`pip install requests` 直接成功——装在 `/tmp/home/.local`（tmpfs），**容器一重建就没了**。要长期留着就 `python3 -m venv /work/.venv`，包落在沙盒目录里。

**有网的代价**：容器能上网，也就能把手里拿到的内容发出去。宿主文件仍然碰不到（`/Users` 在容器里不存在），但如果模型把聊天内容写进 `/work` 再外发，这条链路是通的。想收紧就把 `config.exec.shell.network` 改 `"none"`，再 `docker rm -f rabbit-bot-sbx` 让它按新参数重建。

**测试**：`test/sandbox-shell.test.ts` 5 条锁住「宿主路径不存在 / network 两种模式 / 根只读 / 写 /work 落到宿主 / 超时被杀」，没有 docker 时自动 skip。

## 改提示词

提示词的文案在 `app/config/prompt/*.md`，不在代码里。改完**不需要 build**，按表重启与否：

| 文件 | 内容 | 改了要重启吗 |
|---|---|---|
| `system.md` | 主提示词：12 条规则、[当前状态] 那段 | **要**（pi 的 system prompt 是会话级固定的，`app.ts` 只在建会话时算一次） |
| `handoff.md` | 上下文将满时让它写交接文档的要求 | 不要 |
| `wake.md` | 每轮唤醒的骨架（时间/计划/上下文/未读/潮汐状态） | 不要 |
| `scene-message.md` `scene-tick.md` `scene-plan.md` | 三种唤醒场景的剧本 | 不要 |
| `part-*.md` | 被塞进上面几个里的小片段（水位那段、计划理由、潮汐两行） | 不要 |

`persona.md`（人设）同理：它是 `system.md` 里的 `{{persona}}`，改完要重启。

**模板里没有逻辑**：只有 `{{变量}}`，没有 if / for。需要分岔就在代码里选不同模板（`part-plan-why.md` 和 `part-plan-nowhy.md` 就是这么分的），需要列表就由代码拼成整段再注入。写错变量名会**直接抛错并列出缺了哪个**，不会静默少一段——启动后第一条消息就能看出问题。

验证：`npx tsx scripts/wave-check.ts` 之类的都不用，直接 `npm test`（`test/template.test.ts` 5 条锁住替换、报错、热读）。
