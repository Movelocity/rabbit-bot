/**
 * 运行中纠偏（Steer-in）、/stop 打断与发送等待的可持久化配置。
 * Web 管理台改完写 <dataDir>/run/steer.json，重启时在创建 App 之前覆盖回 cfg。
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";

export type RunningMessagePolicy = "steer" | "queue";

export interface SteerSettings {
  onRunningMessage: RunningMessagePolicy;
  stopCommand: boolean;
  confirmWaitMs: number;
  pacingEnabled: boolean;
}

const MAX_CONFIRM_WAIT_MS = 30_000;

function settingsPath(cfg: Config): string {
  return path.join(cfg.dataDir, "run", "steer.json");
}

export function effectiveSteerSettings(cfg: Config): SteerSettings {
  return {
    onRunningMessage: cfg.scheduler.onRunningMessage === "queue" ? "queue" : "steer",
    stopCommand: cfg.scheduler.stopCommand !== false,
    confirmWaitMs: cfg.send.confirmWaitMs ?? 1000,
    pacingEnabled: cfg.send.pacing?.enabled !== false,
  };
}

export function validateSteerSettings(raw: unknown): SteerSettings {
  const o = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const policy = o.onRunningMessage;
  if (policy !== "steer" && policy !== "queue") {
    throw new Error("onRunningMessage 只能是 steer 或 queue");
  }
  if (typeof o.stopCommand !== "boolean") {
    throw new Error("stopCommand 必须是布尔值");
  }
  if (
    typeof o.confirmWaitMs !== "number"
    || !Number.isInteger(o.confirmWaitMs)
    || o.confirmWaitMs < 0
    || o.confirmWaitMs > MAX_CONFIRM_WAIT_MS
  ) {
    throw new Error(`confirmWaitMs 必须是 0~${MAX_CONFIRM_WAIT_MS} 之间的整数（毫秒）`);
  }
  if (typeof o.pacingEnabled !== "boolean") {
    throw new Error("pacingEnabled 必须是布尔值");
  }
  return {
    onRunningMessage: policy,
    stopCommand: o.stopCommand,
    confirmWaitMs: o.confirmWaitMs,
    pacingEnabled: o.pacingEnabled,
  };
}

export function applySteerSettings(cfg: Config, s: SteerSettings): void {
  cfg.scheduler.onRunningMessage = s.onRunningMessage;
  cfg.scheduler.stopCommand = s.stopCommand;
  cfg.send.confirmWaitMs = s.confirmWaitMs;
  cfg.send.pacing = { enabled: s.pacingEnabled };
}

export function loadSteerSettings(
  cfg: Config,
  log?: { warn: (msg: string) => void },
): SteerSettings | null {
  const file = settingsPath(cfg);
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    log?.warn(`纠偏与发送设置读取失败（${file}）：${(e as Error).message}`);
    return null;
  }
  try {
    const cur = effectiveSteerSettings(cfg);
    const src = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const settings = validateSteerSettings({
      onRunningMessage: src.onRunningMessage ?? cur.onRunningMessage,
      stopCommand: src.stopCommand ?? cur.stopCommand,
      confirmWaitMs: src.confirmWaitMs ?? cur.confirmWaitMs,
      pacingEnabled: src.pacingEnabled ?? cur.pacingEnabled,
    });
    applySteerSettings(cfg, settings);
    return settings;
  } catch (e) {
    log?.warn(`纠偏与发送设置无效（${file}）：${(e as Error).message}`);
    return null;
  }
}

export function saveSteerSettings(cfg: Config, s: SteerSettings): void {
  const file = settingsPath(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ ...s, updated_at: new Date().toISOString() }, null, 2) + "\n",
    "utf8",
  );
}
