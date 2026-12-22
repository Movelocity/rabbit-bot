/**
 * Codex CLI (codex exec --json) 探测、路径解析与可用模型清单。
 *
 * 注意：pm2 等守护进程的 PATH 往往不包含 ~/.local/bin，因此除了环境变量 CODEX_BIN
 * 和当前 PATH 外，显式兜底常见用户级安装目录。
 * 模型清单直接从本机 $CODEX_HOME/models_cache.json（默认 ~/.codex/models_cache.json）读取，
 * 避免无谓联网探测。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { expandHome, resolveExecutable, spawnPlan } from "../core/platform.ts";

export const CODEX_PROVIDER = "codex";
export const DEFAULT_CODEX_MODEL = "gpt-6.3-astra";
export const DEFAULT_CODEX_CONTEXT_WINDOW = 272_000;

export interface CodexCliStatus {
  available: boolean;
  bin: string;
  version: string;
  error: string;
}

export interface CodexModelItem {
  provider: typeof CODEX_PROVIDER;
  model: string;
  name: string;
  contextWindow?: number;
}

/** models_cache.json 不可读时的内置兜底清单。 */
export const FALLBACK_CODEX_MODELS: readonly { model: string; name: string; contextWindow: number }[] = [
  { model: "gpt-6.3-astra", name: "GPT-6.3-Astra", contextWindow: 272_000 },
  { model: "gpt-6.2-astra", name: "GPT-6.2-Astra", contextWindow: 272_000 },
  { model: "gpt-6.2-sol", name: "GPT-6.2-Sol", contextWindow: 500_000 },
  { model: "gpt-6.1-terra", name: "GPT-6.1 Terra", contextWindow: 500_000 },
  { model: "gpt-6.1-sol", name: "GPT-6.1-Sol", contextWindow: 500_000 },
  { model: "gpt-6-astra", name: "GPT-6-Astra", contextWindow: 272_000 },
  { model: "gpt-6-sol", name: "GPT-6-Sol", contextWindow: 272_000 },
  { model: "gpt-6-luna", name: "GPT-6-Luna", contextWindow: 272_000 },
];

export function isCodexProvider(provider: unknown): boolean {
  return String(provider ?? "").trim().toLowerCase() === CODEX_PROVIDER;
}

export function codexHome(): string {
  const raw = String(process.env.CODEX_HOME ?? "").trim();
  return raw ? path.resolve(expandHome(raw)) : path.join(os.homedir(), ".codex");
}

function candidateBins(explicit?: string): string[] {
  const envBin = String(explicit || process.env.CODEX_BIN || "").trim();
  if (envBin) return [expandHome(envBin)];
  const home = os.homedir();
  const exe = process.platform === "win32" ? "codex.exe" : "codex";
  const fromPath = resolveExecutable("codex");
  const list = [
    ...(fromPath && path.isAbsolute(fromPath) ? [fromPath] : []),
    path.join(home, ".local", "bin", exe),
    ...(process.platform === "win32"
      ? []
      : ["/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/usr/bin/codex"]),
  ];
  return [...new Set(list)];
}

/** 解析本机可执行的 codex 路径；找不到时返回空串。 */
export function resolveCodexBin(explicit?: string): string {
  for (const p of candidateBins(explicit)) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }
  const fallback = String(explicit || process.env.CODEX_BIN || "").trim();
  if (fallback) {
    const resolved = resolveExecutable(expandHome(fallback));
    if (path.isAbsolute(resolved) && fs.existsSync(resolved)) return resolved;
  }
  return "";
}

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

let probeCache: { at: number; binKey: string; value: CodexCliStatus } | null = null;
const PROBE_TTL_MS = 5 * 60_000;

export function resetCodexProbeCache(): void {
  probeCache = null;
}

export async function probeCodex(explicitBin?: string, now = Date.now()): Promise<CodexCliStatus> {
  const binKey = String(explicitBin || process.env.CODEX_BIN || "");
  if (probeCache && probeCache.binKey === binKey && now - probeCache.at < PROBE_TTL_MS) {
    return probeCache.value;
  }
  const bin = resolveCodexBin(explicitBin);
  if (!bin) {
    const value: CodexCliStatus = { available: false, bin: "codex", version: "", error: "未安装 codex CLI" };
    probeCache = { at: now, binKey, value };
    return value;
  }
  const res = await execText(bin, ["--version"], 8_000);
  if (res.error || res.code !== 0) {
    const msg = stripTerminalNoise(res.stderr || res.stdout || res.error || `退出码 ${res.code}`).trim().split("\n")[0] || "探测失败";
    const value: CodexCliStatus = { available: false, bin, version: "", error: msg };
    probeCache = { at: now, binKey, value };
    return value;
  }
  const version = stripTerminalNoise(res.stdout || res.stderr).trim().split("\n")[0] || "unknown";
  const value: CodexCliStatus = { available: true, bin, version, error: "" };
  probeCache = { at: now, binKey, value };
  return value;
}

/** 从 $CODEX_HOME/models_cache.json 解析可用模型列表（过滤 visibility=hide）。 */
export function readCodexModelsCache(cachePath = path.join(codexHome(), "models_cache.json")): CodexModelItem[] {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).models)
        ? (raw as Record<string, unknown>).models as unknown[]
        : []);
    const out: CodexModelItem[] = [];
    const seen = new Set<string>();
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const m = entry as Record<string, unknown>;
      const slug = typeof m.slug === "string" ? m.slug.trim() : "";
      if (!slug || seen.has(slug)) continue;
      if (String(m.visibility ?? "").toLowerCase() === "hide") continue;
      seen.add(slug);
      const name = typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : slug;
      const ctx = Number(m.context_window);
      out.push({
        provider: CODEX_PROVIDER,
        model: slug,
        name,
        ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindow: ctx } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function listCodexModels(explicitBin?: string): CodexModelItem[] {
  const bin = resolveCodexBin(explicitBin);
  if (!bin) return [];
  const cached = readCodexModelsCache();
  if (cached.length) return cached;
  return FALLBACK_CODEX_MODELS.map((m) => ({
    provider: CODEX_PROVIDER,
    model: m.model,
    name: m.name,
    contextWindow: m.contextWindow,
  }));
}

export function codexModelLabel(modelId: string): string {
  const cached = readCodexModelsCache().find((m) => m.model === modelId);
  if (cached) return cached.name;
  const fb = FALLBACK_CODEX_MODELS.find((m) => m.model === modelId);
  return fb ? fb.name : modelId;
}

export function codexModelContextWindow(modelId: string): number {
  const cached = readCodexModelsCache().find((m) => m.model === modelId);
  if (cached?.contextWindow) return cached.contextWindow;
  const fb = FALLBACK_CODEX_MODELS.find((m) => m.model === modelId);
  return fb?.contextWindow ?? DEFAULT_CODEX_CONTEXT_WINDOW;
}
