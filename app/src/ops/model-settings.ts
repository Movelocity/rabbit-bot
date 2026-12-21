/**
 * 管理台可切换的模型清单、UFA 适配引擎与当前选择。
 *
 * 配置里的 llm.provider/model 是默认值；管理台改过之后落到运行时目录，
 * 重启仍然生效。同时记住两侧（Antigravity / Pi）最近使用过的模型，
 * 在管理台直接切换 UFA 适配引擎时自动回填对应侧的主用模型。
 */
import fs from "node:fs";
import path from "node:path";
import type { Config, ModelChoice } from "../config.ts";
import { runtimePath } from "../core/runtime.ts";
import {
  ANTIGRAVITY_PROVIDER,
  DEFAULT_AGY_MODEL,
  adapterOfProvider,
  isAntigravityProvider,
  normalizeAgyModelId,
  type UfaAdapter,
} from "./agy.ts";
import { CODEX_PROVIDER, DEFAULT_CODEX_MODEL, isCodexProvider } from "./codex.ts";

const FILE = "model-settings.json";
export const MAX_MODEL_CHOICES = 50;

export interface ModelSettings {
  provider: string;
  model: string;
  adapter: UfaAdapter;
  choices: ModelChoice[];
  lastPi?: { provider: string; model: string };
  lastAgy?: string;
  lastCodex?: string;
}

function isCliProvider(provider: unknown): boolean {
  return isAntigravityProvider(provider) || isCodexProvider(provider);
}

function normText(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normProviderAndModel(providerRaw: string, modelRaw: string, thinkingLevel?: string): { provider: string; model: string } {
  const provider = normText(providerRaw);
  const rawModel = normText(modelRaw);
  if (!provider || !rawModel) return { provider, model: rawModel };
  if (isAntigravityProvider(provider)) {
    return {
      provider: ANTIGRAVITY_PROVIDER,
      model: normalizeAgyModelId(rawModel, thinkingLevel),
    };
  }
  if (isCodexProvider(provider)) {
    return {
      provider: CODEX_PROVIDER,
      model: rawModel,
    };
  }
  return { provider, model: rawModel };
}

export function normalizeChoice(raw: unknown): ModelChoice | null {
  if (!raw || typeof raw !== "object") return null;
  const x = raw as Record<string, unknown>;
  const { provider, model } = normProviderAndModel(normText(x.provider), normText(x.model));
  if (!provider || !model) return null;
  const label = normText(x.label);
  return { provider, model, ...(label ? { label } : {}) };
}

function dedupe(list: ModelChoice[]): ModelChoice[] {
  const out: ModelChoice[] = [];
  const seen = new Set<string>();
  for (const choice of list) {
    const key = `${choice.provider}\u0000${choice.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(choice);
  }
  return out;
}

function ensureActive(choices: ModelChoice[], provider: string, model: string): ModelChoice[] {
  const list = dedupe(choices);
  if (!list.some((c) => c.provider === provider && c.model === model)) {
    list.unshift({ provider, model });
  }
  return list.slice(0, MAX_MODEL_CHOICES);
}

function parseLastPi(raw: unknown): { provider: string; model: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const x = raw as Record<string, unknown>;
  const p = normText(x.provider);
  const m = normText(x.model);
  if (!p || !m || isCliProvider(p)) return undefined;
  return { provider: p, model: m };
}

function readFile(cfg: Config): Partial<ModelSettings> {
  try {
    const raw = JSON.parse(fs.readFileSync(runtimePath(cfg, FILE), "utf8")) as Record<string, unknown>;
    const { provider, model } = normProviderAndModel(
      normText(raw.provider),
      normText(raw.model),
      cfg.llm?.thinkingLevel,
    );
    const lastAgyRaw = normText(raw.lastAgy);
    const lastCodexRaw = normText(raw.lastCodex);
    return {
      provider,
      model,
      choices: Array.isArray(raw.choices)
        ? raw.choices.map(normalizeChoice).filter((x): x is ModelChoice => !!x)
        : undefined,
      lastPi: parseLastPi(raw.lastPi),
      lastAgy: lastAgyRaw ? normalizeAgyModelId(lastAgyRaw, cfg.llm?.thinkingLevel) : undefined,
      lastCodex: lastCodexRaw || undefined,
    };
  } catch {
    return {};
  }
}

function apply(
  cfg: Config,
  settings: {
    provider: string;
    model: string;
    choices: ModelChoice[];
    lastPi?: { provider: string; model: string };
    lastAgy?: string;
    lastCodex?: string;
  },
): ModelSettings {
  const { provider, model } = normProviderAndModel(settings.provider, settings.model, cfg.llm?.thinkingLevel);
  const choices = ensureActive(settings.choices, provider, model);
  const adapter = adapterOfProvider(provider);
  const fallbackPiChoice = choices.find((c) => !isCliProvider(c.provider));
  const fallbackAgyChoice = choices.find((c) => isAntigravityProvider(c.provider));
  const fallbackCodexChoice = choices.find((c) => isCodexProvider(c.provider));
  const lastPi = !isCliProvider(provider) && provider && model
    ? { provider, model }
    : settings.lastPi ?? (fallbackPiChoice ? { provider: fallbackPiChoice.provider, model: fallbackPiChoice.model } : undefined);
  const lastAgy = isAntigravityProvider(provider) && model
    ? model
    : settings.lastAgy ?? fallbackAgyChoice?.model ?? DEFAULT_AGY_MODEL;
  const lastCodex = isCodexProvider(provider) && model
    ? model
    : settings.lastCodex ?? fallbackCodexChoice?.model ?? DEFAULT_CODEX_MODEL;

  const next: ModelSettings = {
    provider,
    model,
    adapter,
    choices,
    ...(lastPi ? { lastPi } : {}),
    ...(lastAgy ? { lastAgy } : {}),
    ...(lastCodex ? { lastCodex } : {}),
  };
  cfg.llm.provider = next.provider;
  cfg.llm.model = next.model;
  cfg.llm.models = next.choices;
  return next;
}

/** 当前生效的模型与清单（不读写磁盘，但结合已落盘的最近两侧偏好）。 */
export function effectiveModelSettings(cfg: Config): ModelSettings {
  const saved = readFile(cfg);
  const provider = normText(cfg.llm.provider);
  const model = normText(cfg.llm.model);
  const choices = (cfg.llm.models ?? []).map(normalizeChoice).filter((x): x is ModelChoice => !!x);
  return apply(cfg, {
    provider,
    model,
    choices,
    lastPi: saved.lastPi,
    lastAgy: saved.lastAgy,
    lastCodex: saved.lastCodex,
  });
}

/** 启动时把运行时选择合并进 cfg；文件不存在就沿用配置里的默认值。 */
export function loadModelSettings(cfg: Config): ModelSettings {
  const saved = readFile(cfg);
  const provider = saved.provider || normText(cfg.llm.provider);
  const model = saved.model || normText(cfg.llm.model);
  const choices = saved.choices
    ?? (cfg.llm.models ?? []).map(normalizeChoice).filter((x): x is ModelChoice => !!x);
  return apply(cfg, {
    provider,
    model,
    choices,
    lastPi: saved.lastPi,
    lastAgy: saved.lastAgy,
    lastCodex: saved.lastCodex,
  });
}

/** 保存当前模型与清单；同时更新 cfg，后续 API 读取立即生效。 */
export function saveModelSettings(cfg: Config, input: {
  provider?: string;
  model?: string;
  choices?: ModelChoice[];
}): ModelSettings {
  const current = effectiveModelSettings(cfg);
  const rawProvider = normText(input.provider) || current.provider;
  const rawModel = normText(input.model) || current.model;
  const { provider, model } = normProviderAndModel(rawProvider, rawModel, cfg.llm?.thinkingLevel);
  if (!provider || !model) throw new Error("缺少 provider / model");
  const rawChoices = input.choices ?? current.choices;
  const choices = rawChoices.map(normalizeChoice).filter((x): x is ModelChoice => !!x);
  const next = apply(cfg, {
    provider,
    model,
    choices,
    lastPi: current.lastPi,
    lastAgy: current.lastAgy,
    lastCodex: current.lastCodex,
  });
  const file = runtimePath(cfg, FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

/** 按目标 UFA 适配引擎挑选默认切换目标（记住两侧上次模型，缺失时回退备用列表或可用列表）。 */
export function pickTargetForAdapter(
  settings: ModelSettings,
  target: UfaAdapter,
  available: { provider: string; model: string }[] = [],
): { provider: string; model: string } | null {
  if (target === "antigravity") {
    if (isAntigravityProvider(settings.provider) && settings.model) {
      return { provider: ANTIGRAVITY_PROVIDER, model: settings.model };
    }
    const agyChoice = settings.choices.find((c) => isAntigravityProvider(c.provider));
    return {
      provider: ANTIGRAVITY_PROVIDER,
      model: settings.lastAgy || agyChoice?.model || DEFAULT_AGY_MODEL,
    };
  }
  if (target === "codex") {
    if (isCodexProvider(settings.provider) && settings.model) {
      return { provider: CODEX_PROVIDER, model: settings.model };
    }
    const codexChoice = settings.choices.find((c) => isCodexProvider(c.provider));
    return {
      provider: CODEX_PROVIDER,
      model: settings.lastCodex || codexChoice?.model || DEFAULT_CODEX_MODEL,
    };
  }
  if (!isCliProvider(settings.provider) && settings.provider && settings.model) {
    return { provider: settings.provider, model: settings.model };
  }
  if (settings.lastPi) return settings.lastPi;
  const piChoice = settings.choices.find((c) => !isCliProvider(c.provider));
  if (piChoice) return { provider: piChoice.provider, model: piChoice.model };
  const availPi = available.find((a) => !isCliProvider(a.provider));
  if (availPi) return { provider: availPi.provider, model: availPi.model };
  return null;
}
