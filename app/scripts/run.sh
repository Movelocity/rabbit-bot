#!/usr/bin/env bash
# rabbit-bot 前台启动。pm2 的 ecosystem.config.cjs 调的就是 `run.sh fg`。
# 只干三件事：读凭据 → 预检 → exec node。进程托管交给 pm2，
# 别再手工跑第二份——两个进程会抢同一条 IM 消息（见 docs/NOTES.md）。
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -n "${RABBIT_BOT_ENV_FILE:-}" ]; then
  ENV_FILE="$RABBIT_BOT_ENV_FILE"
elif [ -n "${RABBIT_BOT_PROFILE:-}" ]; then
  ENV_FILE="${RABBIT_BOT_HOME:-$HOME/.rabbit-bot}/$RABBIT_BOT_PROFILE/credentials/env"
else
  ENV_FILE="$HOME/.config/rabbit-bot/env"
fi

# pi 要求 Node >= 22.19；本机装在 ~/.local/node22 时优先用它
[ -x "$HOME/.local/node22/bin/node" ] && export PATH="$HOME/.local/node22/bin:$PATH"

load_env() { if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi; }

preflight() {
  load_env
  local flags feishu_enabled matrix_enabled webchat_enabled log_dir
  local miss=()

  # 预检要用编译后的 loadConfig()，没有就先构建
  if [ ! -f "$APP_DIR/dist/config.js" ]; then
    echo "dist/config.js 不存在，先构建…" >&2
    (cd "$APP_DIR" && npm run build >/dev/null) || { echo "构建失败，不启动。" >&2; exit 2; }
  fi

  # 读取合并后的配置（default ← local ← profile config ← $RABBIT_BOT_CONFIG），拿到适配器开关与日志目录
  if ! flags=$(cd "$APP_DIR" && node -e '
    const { loadConfig } = require("./dist/config.js");
    const c = loadConfig();
    console.log(`${c.adapters.feishu.enabled ? 1 : 0} ${c.adapters.matrix.enabled ? 1 : 0} ${c.webChat?.enabled !== false ? 1 : 0} ${c.logDir}`);
  '); then
    echo "读取配置失败（dist/config.js 或配置有误），不启动。" >&2
    exit 2
  fi
  read -r feishu_enabled matrix_enabled webchat_enabled log_dir <<< "$flags"
  mkdir -p "$log_dir"

  if [ "$feishu_enabled" = "1" ]; then
    for v in FEISHU_APP_ID FEISHU_APP_SECRET; do [ -n "${!v:-}" ] || miss+=("$v"); done
  fi
  if [ "$matrix_enabled" = "1" ]; then
    [ -n "${MATRIX_TOKEN:-}" ] || miss+=("MATRIX_TOKEN")
  fi

  if [ "$feishu_enabled" != "1" ] && [ "$matrix_enabled" != "1" ] && [ "$webchat_enabled" != "1" ]; then
    echo "飞书、Matrix 和网页直聊都关着，至少启用一个出口（adapters.*.enabled 或 webChat.enabled），不启动。" >&2
    exit 2
  fi
  if [ ${#miss[@]} -gt 0 ]; then
    echo "缺少环境变量：${miss[*]}（以及所选 LLM provider 的 API key），不启动。" >&2
    exit 2
  fi

  [ -f "$APP_DIR/dist/main.js" ] || (cd "$APP_DIR" && npm run build >/dev/null)
}

case "${1:-fg}" in
  fg) preflight; cd "$APP_DIR"; exec node dist/main.js ;;
  logs) tail -n 100 -f "$APP_DIR/logs/app.log" ;;
  *) echo "用法：$0 fg|logs（起停用 pm2，见 docs/OPERATIONS.md）" >&2; exit 64 ;;
esac
