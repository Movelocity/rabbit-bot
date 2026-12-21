#!/usr/bin/env bash
# rabbit-bot 体检：一屏看清进程、实例锁、注入口、沙盒容器、最近唤醒、体积。
#   npm run doctor   （或 bash scripts/doctor.sh）
set -uo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "进程"
if command -v pm2 >/dev/null 2>&1; then
  pm2 list 2>/dev/null | grep -E "name|rabbit-bot" || echo "  pm2 里没有 rabbit-bot"
else
  echo "  没有 pm2（用 scripts/run.sh 起？）"
fi
NODE_N=$(pgrep -f "dist/main.js" | wc -l | tr -d ' ')
printf '  跑着 dist/main.js 的进程：%s' "$NODE_N"
[ "$NODE_N" -gt 1 ] && printf '  ← 多了！同一时间只能有一个（会抢同一条飞书消息）'
echo

read -r DATA_DIR LOG_DIR RUNTIME_DIR CONTAINER INJECT_PORT SHELL_MODE API_STATE API_PORT <<< "$(npx tsx -e '
  import { loadConfig } from "./src/config.ts";
  const c = loadConfig({});
  console.log([
    c.dataDir,
    c.logDir,
    c.runtimeDir,
    c.exec?.shell?.container ?? "rabbit-bot-sbx",
    c.inject?.port ?? 3737,
    c.exec?.shell?.enabled ? c.exec.shell.mode : "off",
    c.api?.enabled === false ? "off" : "on",
    c.api?.port ?? 3738,
  ].join(" "));
' 2>/dev/null || echo "$APP_DIR/data $APP_DIR/logs $HOME/.config/rabbit-bot/runtime rabbit-bot-sbx 3737 读取失败 unknown 3738")"
INJECT_PORT="${RABBIT_BOT_INJECT_PORT:-$INJECT_PORT}"

say "单实例锁"
if [ -f "$DATA_DIR/run/main.pid" ]; then
  # 锁文件是 JSON（pid/boot/startedAt/cmd），不能直接 cat 出来喂 kill
  P=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid)}catch{process.exit(1)}' "$DATA_DIR/run/main.pid" 2>/dev/null || true)
  if [ -n "${P:-}" ] && kill -0 "$P" 2>/dev/null; then echo "  main.pid=$P 活着 ✓"; else echo "  main.pid=${P:-解析失败} 已死（残留，删掉即可）"; fi
else
  echo "  $DATA_DIR/run/main.pid 不存在（进程没起来，或者刚起）"
fi

say "本地注入口"
# 用监听表探，不发请求——空 POST 会在服务端记一条「token 不对」的 WARN
if lsof -nP -iTCP:"$INJECT_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "  127.0.0.1:${INJECT_PORT} 在听 ✓（发消息用 npm run inject -- \"...\"）"
else
  echo "  没在听（进程没起？）"
fi

say "沙盒 shell"
echo "  mode: ${SHELL_MODE}"
if [ "$SHELL_MODE" = "host" ]; then
  printf '  \033[33m⚠ host 模式：命令直接跑在宿主机上，没有隔离，仅本地开发用\033[0m\n'
fi

say "任务执行器默认模型"
EXECUTOR="opencode"
if [ -f "$DATA_DIR/run/executor.json" ]; then
  EXECUTOR=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).executor||"opencode")}catch{console.log("opencode")}' "$DATA_DIR/run/executor.json" 2>/dev/null || echo opencode)
fi
printf '  默认 worker：%s\n' "$EXECUTOR"
if [ "$EXECUTOR" = "opencode" ]; then
  if command -v opencode >/dev/null 2>&1; then
    MODEL=$( (cd "$HOME" && opencode debug config 2>/dev/null) | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s);const m=a.map(x=>x&&x.info&&x.info.model).filter(Boolean)[0];console.log(m?m.providerID+"/"+m.model:"")}catch{console.log("")}})' 2>/dev/null)
    if [ -z "$MODEL" ]; then
      printf '  \033[33m⚠ 没有配置默认模型：OpenCode 会回退到最新可用模型（可能是免费模型）\033[0m\n'
      printf '    在 ~/.config/opencode/opencode.json 设 "model": "deepseek/deepseek-flash"，或建任务时显式指定 model\n'
    else
      case "$MODEL" in
        *free*) printf '  \033[33m⚠ 默认模型是免费模型：%s，任务可能跑飞；建议换 deepseek/deepseek-flash\033[0m\n' "$MODEL" ;;
        *) printf '  默认模型：%s ✓\n' "$MODEL" ;;
      esac
    fi
  else
    printf '  \033[33m⚠ 找不到 opencode，任务无法执行\033[0m\n'
  fi
fi

say "沙盒容器"
if [ "$SHELL_MODE" = "host" ]; then
  echo "  host 模式，不建容器"
elif [ "$SHELL_MODE" = "off" ] || [ "$SHELL_MODE" = "读取失败" ]; then
  echo "  shell 没开，跳过"
else
  docker inspect -f '  {{.State.Status}} | 镜像 {{.Config.Image}} | 网络 {{.HostConfig.NetworkMode}} | 内存 {{.HostConfig.Memory}}' "$CONTAINER" 2>/dev/null ||
    echo "  容器不存在（下次 sb run 会按 config.exec.shell 自建）"
fi

say "REST API"
echo "  配置：${API_STATE}（端口 ${API_PORT}）"
if [ "$API_STATE" = "on" ]; then
  if lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "  ${API_PORT} 在听 ✓（沙盒用 host.docker.internal:${API_PORT}）"
  else
    echo "  没在听（进程没起？）"
  fi
  if [ -f "$DATA_DIR/run/api.token" ]; then echo "  token 文件在（$DATA_DIR/run/api.token，不打印内容）"; else echo "  token 文件还没生成（首次启动时会建）"; fi
fi

say "最近 24h 唤醒"
node --input-type=module -e '
import Database from "better-sqlite3";
const db = new Database(process.argv[1], { readonly: true });
const since = Date.now() - 24 * 3600 * 1000;
const rows = db.prepare("select ts, json from wake_log where ts > ? order by id desc").all(since);
const h = {};
for (const r of rows) { const j = JSON.parse(r.json); const k = `${j.type ?? "?"}/${j.outcome ?? "?"}`; h[k] = (h[k] ?? 0) + 1; }
const detail = Object.entries(h).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join("  ");
console.log(`  ${rows.length} 次  ${detail}`);
' "$DATA_DIR/rabbit-bot.db" 2>/dev/null || echo "  读不到（db 不存在？）"

say "体积"
du -sh "$DATA_DIR" "$LOG_DIR" 2>/dev/null | sed 's/^/  /'
if [ -n "$RUNTIME_DIR" ]; then
  printf '  runtime: %s（shared %s 个文件, files %s 个文件）\n' \
    "$RUNTIME_DIR" \
    "$(find "$RUNTIME_DIR/shared" -type f 2>/dev/null | wc -l | tr -d ' ')" \
    "$(find "$RUNTIME_DIR/files" -type f 2>/dev/null | wc -l | tr -d ' ')"
fi
printf '  data/media: %s 个文件\n' \
  "$(find "$DATA_DIR/media" -type f 2>/dev/null | wc -l | tr -d ' ')"

say "日志末尾"
tail -3 "$LOG_DIR/app.log" 2>/dev/null | sed 's/^/  /' || echo "  （没有 $LOG_DIR/app.log）"
