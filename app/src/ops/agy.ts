/**
 * Antigravity CLI (agy) 探测、路径解析与可用模型清单。
 *
 * 注意：pm2 等守护进程的 PATH 往往不包含 ~/.local/bin，因此除了环境变量 AGY_BIN
 * 和当前 PATH 外，显式兜底常见用户级安装目录，避免后台服务找不到已安装的 agy。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { expandHome, resolveExecutable, spawnPlan } from "../core/platform.ts";
import { isCodexProvider } from "./codex.ts";

export const ANTIGRAVITY_PROVIDER = "antigravity";
export const DEFAULT_AGY_MODEL = "gemini-4-carbon-medium";
export const DEFAULT_AGY_WORKER_MODEL = "gemini-4-hydrogen-high";

export type UfaAdapter = "antigravity" | "codex" | "pi";

export interface AgyCliStatus {
  available: boolean;
  bin: string;
  version: string;
  error: string;
}

export interface AgyModelItem {
  provider: typeof ANTIGRAVITY_PROVIDER;
  model: string;
  name: string;
}

/** `agy models` 网络不可达或超时时的内置兜底目录（与 Antigravity CLI 2026.12 官方清单对齐）。 */
export const FALLBACK_AGY_MODELS: readonly { model: string; name: string }[] = [
  { model: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { model: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { model: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { model: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { model: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { model: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { model: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { model: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
  { model: "gemini-helium-high", name: "Gemini Helium (High)" },
  { model: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
  { model: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { model: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { model: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { model: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { model: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { model: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { model: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { model: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { model: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { model: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
  { model: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
];

export function isAntigravityProvider(provider: unknown): boolean {
  return String(provider ?? "").trim().toLowerCase() === ANTIGRAVITY_PROVIDER;
}

export function adapterOfProvider(provider: unknown): UfaAdapter {
  if (isAntigravityProvider(provider)) return "antigravity";
  if (isCodexProvider(provider)) return "codex";
  return "pi";
}

/**
 * 把简写模型名（如 `gemini-4-carbon` / `Gemini 4 Carbon`）规整为 agy CLI 接受的真实模型 ID。
 * 已经是完整 ID（如 `gemini-4-carbon-medium`）时原样保留。
 */
export function normalizeAgyModelId(raw: string, thinkingLevel?: string): string {
  const clean = String(raw ?? "").trim();
  if (!clean) return DEFAULT_AGY_MODEL;
  const slug = clean.toLowerCase().replace(/\s+/g, "-");
  const tier = thinkingLevel === "high" ? "high" : thinkingLevel === "low" ? "low" : "medium";
  if (slug === "gemini-4-carbon") return `gemini-4-carbon-${tier}`;
  if (slug === "gemini-4-neon") return `gemini-4-neon-${tier}`;
  if (slug === "gemini-helium") return `gemini-helium-${tier}`;
  if (slug === "gemini-4-hydrogen") return `gemini-4-hydrogen-${tier}`;
  return clean;
}

export function agyModelLabel(modelId: string): string {
  const hit = FALLBACK_AGY_MODELS.find((m) => m.model === modelId);
  return hit ? hit.name : modelId;
}

function candidateBins(explicit?: string): string[] {
  const envBin = String(explicit || process.env.AGY_BIN || "").trim();
  if (envBin) return [expandHome(envBin)];
  const home = os.homedir();
  const exe = process.platform === "win32" ? "agy.exe" : "agy";
  const fromPath = resolveExecutable("agy");
  const list = [
    ...(fromPath && path.isAbsolute(fromPath) ? [fromPath] : []),
    path.join(home, ".local", "bin", exe),
    path.join(home, ".antigravity", "bin", exe),
    path.join(home, ".gemini", "bin", exe),
    ...(process.platform === "win32"
      ? []
      : ["/opt/homebrew/bin/agy", "/usr/local/bin/agy", "/usr/bin/agy"]),
  ];
  return [...new Set(list)];
}

/** 解析本机可执行的 agy 路径；找不到时返回空串。 */
export function resolveAgyBin(explicit?: string): string {
  for (const p of candidateBins(explicit)) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }
  const fallback = String(explicit || process.env.AGY_BIN || "").trim();
  if (fallback) {
    const resolved = resolveExecutable(expandHome(fallback));
    if (path.isAbsolute(resolved) && fs.existsSync(resolved)) return resolved;
  }
  return "";
}

// 剥掉终端 spinner 的 ANSI 控制序列与回车覆盖片段
function stripTerminalNoise(raw: string): string {
  return raw
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map((line) => {
      const parts = line.split("\r");
      return parts[parts.length - 1] ?? "";
    })
    .join("\n");
}

function execText(bin: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  const plan = spawnPlan(bin, args);
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (res: { code: number | null; stdout: string; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(plan.file, plan.args, {
        shell: plan.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ code: null, stdout: "", stderr: "", error: (e as Error).message });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ code: null, stdout, stderr, error: "探测超时" });
    }, timeoutMs);
    child.stdout?.on("data", (c) => { stdout += c; });
    child.stderr?.on("data", (c) => { stderr += c; });
    child.on("error", (e) => finish({ code: null, stdout, stderr, error: e.message }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}

let probeCache: { at: number; binKey: string; value: AgyCliStatus } | null = null;
let modelsCache: { at: number; binKey: string; value: AgyModelItem[] } | null = null;
const PROBE_TTL_MS = 5 * 60_000;
const MODELS_TTL_MS = 10 * 60_000;

export function resetAgyProbeCache(): void {
  probeCache = null;
  modelsCache = null;
}

export async function probeAgy(explicitBin?: string, now = Date.now()): Promise<AgyCliStatus> {
  const binKey = String(explicitBin || process.env.AGY_BIN || "");
  if (probeCache && probeCache.binKey === binKey && now - probeCache.at < PROBE_TTL_MS) {
    return probeCache.value;
  }
  const bin = resolveAgyBin(explicitBin);
  if (!bin) {
    const value: AgyCliStatus = { available: false, bin: "agy", version: "", error: "未安装 agy CLI" };
    probeCache = { at: now, binKey, value };
    return value;
  }
  const res = await execText(bin, ["--version"], 8_000);
  if (res.error || res.code !== 0) {
    const msg = stripTerminalNoise(res.stderr || res.stdout || res.error || `退出码 ${res.code}`).trim().split("\n")[0] || "探测失败";
    const value: AgyCliStatus = { available: false, bin, version: "", error: msg };
    probeCache = { at: now, binKey, value };
    return value;
  }
  const version = stripTerminalNoise(res.stdout || res.stderr).trim().split("\n")[0] || "unknown";
  const value: AgyCliStatus = { available: true, bin, version, error: "" };
  probeCache = { at: now, binKey, value };
  return value;
}

export function parseAgyModelsOutput(raw: string): AgyModelItem[] {
  const cleaned = stripTerminalNoise(raw);
  const out: AgyModelItem[] = [];
  const seen = new Set<string>();
  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching\b/i.test(trimmed)) continue;
    const m = /^([a-z0-9][a-z0-9._-]*)\s{2,}(.+)$/i.exec(trimmed);
    if (!m) continue;
    const model = m[1].trim();
    const name = m[2].trim();
    if (seen.has(model)) continue;
    seen.add(model);
    out.push({ provider: ANTIGRAVITY_PROVIDER, model, name });
  }
  return out;
}

export async function listAgyModels(explicitBin?: string, now = Date.now()): Promise<AgyModelItem[]> {
  const binKey = String(explicitBin || process.env.AGY_BIN || "");
  if (modelsCache && modelsCache.binKey === binKey && now - modelsCache.at < MODELS_TTL_MS) {
    return modelsCache.value;
  }
  const bin = resolveAgyBin(explicitBin);
  if (!bin) return [];
  const res = await execText(bin, ["models"], 8_000);
  const parsed = res.code === 0 ? parseAgyModelsOutput(res.stdout) : [];
  const value: AgyModelItem[] = parsed.length
    ? parsed
    : FALLBACK_AGY_MODELS.map((m) => ({ provider: ANTIGRAVITY_PROVIDER, model: m.model, name: m.name }));
  modelsCache = { at: now, binKey, value };
  return value;
}
