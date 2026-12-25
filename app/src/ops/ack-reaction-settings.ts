/**
 * 消息受理（intake 进入本轮唤醒）表情回复的可持久化配置。
 * Web 管理台改完写 <dataDir>/run/ack-reaction.json，重启时在创建 App 之前覆盖回 cfg.scheduler.ackReaction。
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";

export interface AckReactionSettings {
  enabled: boolean;
  feishuEmoji: string;
  matrixEmoji: string;
}

const DEFAULT_FEISHU_EMOJI = "OnIt";
const DEFAULT_MATRIX_EMOJI = "👀";
const MAX_EMOJI_LEN = 64;

function settingsPath(cfg: Config): string {
  return path.join(cfg.dataDir, "run", "ack-reaction.json");
}

export function effectiveAckReactionSettings(cfg: Config): AckReactionSettings {
  const cur = cfg.scheduler.ackReaction;
  return {
    enabled: cur?.enabled === true,
    feishuEmoji: (cur?.feishuEmoji ?? "").trim() || DEFAULT_FEISHU_EMOJI,
    matrixEmoji: (cur?.matrixEmoji ?? "").trim() || DEFAULT_MATRIX_EMOJI,
  };
}

export function validateAckReactionSettings(raw: unknown): AckReactionSettings {
  const o = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof o.enabled !== "boolean") {
    throw new Error("enabled 必须是布尔值");
  }
  const feishuEmoji = typeof o.feishuEmoji === "string" ? o.feishuEmoji.trim() : DEFAULT_FEISHU_EMOJI;
  if (!feishuEmoji || feishuEmoji.length > MAX_EMOJI_LEN) {
    throw new Error(`feishuEmoji 不能为空且不超过 ${MAX_EMOJI_LEN} 个字符`);
  }
  const matrixEmoji = typeof o.matrixEmoji === "string" ? o.matrixEmoji.trim() : DEFAULT_MATRIX_EMOJI;
  if (!matrixEmoji || matrixEmoji.length > MAX_EMOJI_LEN) {
    throw new Error(`matrixEmoji 不能为空且不超过 ${MAX_EMOJI_LEN} 个字符`);
  }
  return { enabled: o.enabled, feishuEmoji, matrixEmoji };
}

export function applyAckReactionSettings(cfg: Config, s: AckReactionSettings): void {
  cfg.scheduler.ackReaction = {
    enabled: s.enabled,
    feishuEmoji: s.feishuEmoji,
    matrixEmoji: s.matrixEmoji,
  };
}

export function loadAckReactionSettings(
  cfg: Config,
  log?: { warn: (msg: string) => void },
): AckReactionSettings | null {
  const file = settingsPath(cfg);
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    log?.warn(`受理表情设置读取失败（${file}）：${(e as Error).message}`);
    return null;
  }
  try {
    const cur = effectiveAckReactionSettings(cfg);
    const src = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const settings = validateAckReactionSettings({
      enabled: src.enabled ?? cur.enabled,
      feishuEmoji: src.feishuEmoji ?? cur.feishuEmoji,
      matrixEmoji: src.matrixEmoji ?? cur.matrixEmoji,
    });
    applyAckReactionSettings(cfg, settings);
    return settings;
  } catch (e) {
    log?.warn(`受理表情设置无效（${file}）：${(e as Error).message}`);
    return null;
  }
}

export function saveAckReactionSettings(cfg: Config, s: AckReactionSettings): void {
  const file = settingsPath(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ ...s, updated_at: new Date().toISOString() }, null, 2) + "\n",
    "utf8",
  );
}
