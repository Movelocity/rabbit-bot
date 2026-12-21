import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../../lib/api-context.tsx";
import { cx } from "../../lib/cx.ts";
import { friendlyError } from "../../lib/format.ts";
import {
  clearRecentModels,
  readRecentModels,
  recordRecentModel,
  type RecentModelEntry,
} from "../../lib/recent-models.ts";
import type {
  AgyCliStatus,
  ModelSettings,
  ModelSettingsResponse,
  UfaAdapter,
} from "../../lib/types.ts";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHead,
  CardTitle,
  Empty,
  Field,
  Input,
  StatusText,
} from "../../components/ui.tsx";

interface ProviderModelItem {
  provider: string;
  model: string;
  name?: string;
}

interface ProviderGroup {
  provider: string;
  adapter: UfaAdapter;
  models: ProviderModelItem[];
  hasActive: boolean;
}

const keyOf = (item: Pick<ProviderModelItem, "provider" | "model">) =>
  `${item.provider}\0${item.model}`;

const adapterOf = (provider?: string): UfaAdapter => {
  const p = String(provider ?? "").trim().toLowerCase();
  if (p === "antigravity") return "antigravity";
  if (p === "codex") return "codex";
  return "pi";
};

const adapterShortLabel = (adapter: UfaAdapter) =>
  adapter === "antigravity" ? "agy" : adapter === "codex" ? "codex" : "pi";

const adapterFullLabel = (adapter: UfaAdapter) =>
  adapter === "antigravity"
    ? "Antigravity CLI (agy)"
    : adapter === "codex"
      ? "Codex CLI (codex exec)"
      : "Pi 内置引擎";

function formatShortTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ModelsView({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const [data, setData] = useState<ModelSettingsResponse | null>(null);
  const [recent, setRecent] = useState<RecentModelEntry[]>(() => readRecentModels());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [scopeFilter, setScopeFilter] = useState<UfaAdapter>("antigravity");
  const hasSyncedScope = useRef(false);
  const [query, setQuery] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [customProvider, setCustomProvider] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [switching, setSwitching] = useState("");
  const [switchingAdapter, setSwitchingAdapter] = useState<UfaAdapter | "">("");
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: "" });

  const load = useCallback(async () => {
    setStatus({ text: "加载中…" });
    try {
      const next = await request<ModelSettingsResponse>("/v1/llm/models");
      setData(next);
      setRecent(readRecentModels());
      if (!hasSyncedScope.current) {
        hasSyncedScope.current = true;
        setScopeFilter(next.adapter ?? adapterOf(next.provider));
      }
      setExpanded((prev) =>
        Object.keys(prev).length > 0 || !next.provider
          ? prev
          : { [next.provider]: true },
      );
      setStatus({ text: "" });
    } catch (e) {
      setStatus({ text: `加载失败：${friendlyError(e)}`, error: true });
    }
  }, [request]);

  useEffect(() => {
    void load();
    const onChanged = () => {
      setRecent(readRecentModels());
      void load();
    };
    window.addEventListener("rabbit-bot:scheduler-changed", onChanged);
    return () => window.removeEventListener("rabbit-bot:scheduler-changed", onChanged);
  }, [load]);

  useEffect(() => {
    if (reloadSignal === 0) return;
    void load();
  }, [reloadSignal, load]);

  const merged = (
    saved: ModelSettings & { agy?: AgyCliStatus; codex?: AgyCliStatus },
    previous: ModelSettingsResponse,
  ): ModelSettingsResponse => ({
    ...previous,
    provider: saved.provider,
    model: saved.model,
    adapter: saved.adapter ?? adapterOf(saved.provider),
    choices: saved.choices,
    lastPi: saved.lastPi ?? previous.lastPi,
    lastAgy: saved.lastAgy ?? previous.lastAgy,
    lastCodex: saved.lastCodex ?? previous.lastCodex,
    agy: saved.agy ?? previous.agy,
    codex: saved.codex ?? previous.codex,
  });

  const switchTo = async (target: { provider: string; model: string; name?: string }) => {
    const p = target.provider.trim();
    const m = target.model.trim();
    if (!p || !m) {
      setStatus({ text: "provider 和 model 都要填", error: true });
      return;
    }
    const key = keyOf({ provider: p, model: m });
    setSwitching(key);
    setStatus({ text: `正在切换到 ${p}/${m}…` });
    try {
      const saved = await request<ModelSettings>("/v1/llm/switch", {
        method: "POST",
        body: { provider: p, model: m },
      });
      setData((prev) => (prev ? merged(saved, prev) : prev));
      setRecent(recordRecentModel({ provider: saved.provider, model: saved.model, name: target.name }));
      setScopeFilter(saved.adapter ?? adapterOf(saved.provider));
      setExpanded((prev) => ({ ...prev, [saved.provider]: true }));
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
      setStatus({
        text: `已切换到 ${saved.provider}/${saved.model}（${adapterFullLabel(adapterOf(saved.provider))}）；下一轮唤醒生效。`,
      });
    } catch (e) {
      setStatus({ text: `切换失败：${friendlyError(e)}`, error: true });
    } finally {
      setSwitching("");
    }
  };

  const switchAdapter = async (target: UfaAdapter) => {
    if (!data) return;
    const currentAdapter = data.adapter ?? adapterOf(data.provider);
    if (currentAdapter === target) return;
    setSwitchingAdapter(target);
    setStatus({
      text: `正在切换 UFA 适配引擎为 ${adapterFullLabel(target)}…`,
    });
    try {
      const saved = await request<ModelSettings & { agy?: AgyCliStatus; codex?: AgyCliStatus }>("/v1/llm/adapter", {
        method: "POST",
        body: { adapter: target },
      });
      setData((prev) => (prev ? merged(saved, prev) : prev));
      setRecent(recordRecentModel({ provider: saved.provider, model: saved.model }));
      setScopeFilter(target);
      setExpanded((prev) => ({ ...prev, [saved.provider]: true }));
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
      setStatus({
        text: `UFA 已切换为 ${adapterFullLabel(target)}（当前主模型：${saved.provider}/${saved.model}）。`,
      });
    } catch (e) {
      setStatus({ text: `切换适配引擎失败：${friendlyError(e)}`, error: true });
    } finally {
      setSwitchingAdapter("");
    }
  };

  const providerGroups = useMemo<ProviderGroup[]>(() => {
    if (!data) return [];
    const byKey = new Map<string, ProviderModelItem>();
    const addItem = (provider: string, model: string, name?: string) => {
      const p = provider.trim();
      const m = model.trim();
      if (!p || !m) return;
      const key = keyOf({ provider: p, model: m });
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, { provider: p, model: m, ...(name && name !== m ? { name } : {}) });
      } else if (!prev.name && name && name !== m) {
        prev.name = name;
      }
    };

    for (const item of data.available) {
      addItem(item.provider, item.model, item.name);
    }
    for (const item of data.choices) {
      addItem(item.provider, item.model, item.label);
    }
    if (data.provider && data.model) {
      addItem(data.provider, data.model);
    }

    const q = query.trim().toLowerCase();
    const groupsMap = new Map<string, ProviderModelItem[]>();
    for (const item of byKey.values()) {
      if (q) {
        const hay = `${item.provider} ${item.model} ${item.name ?? ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const list = groupsMap.get(item.provider) ?? [];
      list.push(item);
      groupsMap.set(item.provider, list);
    }

    const groups: ProviderGroup[] = [];
    for (const [provider, models] of groupsMap.entries()) {
      models.sort((a, b) => {
        const aActive = data.provider === a.provider && data.model === a.model ? 0 : 1;
        const bActive = data.provider === b.provider && data.model === b.model ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return a.model.localeCompare(b.model);
      });
      groups.push({
        provider,
        adapter: adapterOf(provider),
        models,
        hasActive: data.provider === provider,
      });
    }

    groups.sort((a, b) => {
      if (a.hasActive !== b.hasActive) return a.hasActive ? -1 : 1;
      if (a.adapter !== b.adapter) return a.adapter === "antigravity" ? -1 : 1;
      return a.provider.localeCompare(b.provider);
    });

    return groups;
  }, [data, query]);

  // Seed display list for recent switches: stored history + fallback to lastAgy/lastPi/current when empty
  const recentDisplay = useMemo<RecentModelEntry[]>(() => {
    if (recent.length > 0) return recent;
    if (!data) return [];
    const fallback: RecentModelEntry[] = [];
    const pushUnique = (provider?: string, model?: string) => {
      if (!provider || !model) return;
      if (fallback.some((x) => x.provider === provider && x.model === model)) return;
      fallback.push({ provider, model, switchedAt: 0 });
    };
    pushUnique(data.provider, data.model);
    if (data.lastAgy) pushUnique("antigravity", data.lastAgy);
    if (data.lastCodex) pushUnique("codex", data.lastCodex);
    if (data.lastPi) pushUnique(data.lastPi.provider, data.lastPi.model);
    return fallback;
  }, [data, recent]);

  const agyGroups = useMemo(
    () => providerGroups.filter((g) => g.adapter === "antigravity"),
    [providerGroups],
  );
  const codexGroups = useMemo(
    () => providerGroups.filter((g) => g.adapter === "codex"),
    [providerGroups],
  );
  const piGroups = useMemo(
    () => providerGroups.filter((g) => g.adapter === "pi"),
    [providerGroups],
  );

  const visibleGroups =
    scopeFilter === "antigravity" ? agyGroups : scopeFilter === "codex" ? codexGroups : piGroups;
  const visibleModelCount = useMemo(
    () => visibleGroups.reduce((sum, g) => sum + g.models.length, 0),
    [visibleGroups],
  );

  const allExpanded =
    visibleGroups.length > 0 && visibleGroups.every((g) => expanded[g.provider]);

  const toggleAll = () => {
    if (allExpanded) {
      setExpanded((prev) => {
        const next = { ...prev };
        for (const g of visibleGroups) delete next[g.provider];
        return next;
      });
      return;
    }
    setExpanded((prev) => {
      const next = { ...prev };
      for (const g of visibleGroups) next[g.provider] = true;
      return next;
    });
  };

  const currentAdapter: UfaAdapter = data ? (data.adapter ?? adapterOf(data.provider)) : "antigravity";
  const agy = data?.agy;
  const codex = data?.codex;
  const busy = !!switching || !!switchingAdapter;

  return (
    <>
      <StatusText text={status.text} error={status.error} />

      <Card>
        <CardHead>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>UFA 适配引擎</CardTitle>
            <Badge variant={currentAdapter === "pi" ? "info" : "done"}>
              {adapterFullLabel(currentAdapter)}
            </Badge>
            {agy ? (
              <Badge variant={agy.available ? "default" : "warn"}>
                {agy.available ? `agy ${agy.version}` : `agy 不可用：${agy.error || "未安装"}`}
              </Badge>
            ) : null}
            {codex ? (
              <Badge variant={codex.available ? "default" : "warn"}>
                {codex.available ? codex.version : `codex 不可用：${codex.error || "未安装"}`}
              </Badge>
            ) : null}
          </div>
          <Badge variant="info">{data ? `${data.provider} / ${data.model}` : "—"}</Badge>
        </CardHead>
        <CardBody>
          <div className="grid gap-2 sm:grid-cols-3">
            <button
              type="button"
              disabled={!data || busy}
              onClick={() => void switchAdapter("antigravity")}
              className={cx(
                "flex flex-col items-start gap-1 rounded-[11px] border px-3 py-2.5 text-left transition disabled:opacity-60",
                currentAdapter === "antigravity"
                  ? "border-accent bg-accent-soft/60"
                  : "border-border bg-surface2 hover:border-accent/50",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-text">Antigravity CLI</span>
                <Badge variant={currentAdapter === "antigravity" ? "done" : "default"}>
                  {switchingAdapter === "antigravity"
                    ? "切换中…"
                    : currentAdapter === "antigravity"
                      ? "当前"
                      : "切换"}
                </Badge>
              </div>
              <span className="font-mono text-[11.5px] text-muted">
                {agy?.available ? `agy ${agy.version}` : "agy -p"}
                {data?.lastAgy ? ` · ${data.lastAgy}` : ""}
              </span>
            </button>

            <button
              type="button"
              disabled={!data || busy}
              onClick={() => void switchAdapter("codex")}
              className={cx(
                "flex flex-col items-start gap-1 rounded-[11px] border px-3 py-2.5 text-left transition disabled:opacity-60",
                currentAdapter === "codex"
                  ? "border-accent bg-accent-soft/60"
                  : "border-border bg-surface2 hover:border-accent/50",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-text">Codex CLI</span>
                <Badge variant={currentAdapter === "codex" ? "done" : "default"}>
                  {switchingAdapter === "codex"
                    ? "切换中…"
                    : currentAdapter === "codex"
                      ? "当前"
                      : "切换"}
                </Badge>
              </div>
              <span className="font-mono text-[11.5px] text-muted">
                {codex?.available ? codex.version : "codex exec"}
                {data?.lastCodex ? ` · ${data.lastCodex}` : ""}
              </span>
            </button>

            <button
              type="button"
              disabled={!data || busy}
              onClick={() => void switchAdapter("pi")}
              className={cx(
                "flex flex-col items-start gap-1 rounded-[11px] border px-3 py-2.5 text-left transition disabled:opacity-60",
                currentAdapter === "pi"
                  ? "border-accent bg-accent-soft/60"
                  : "border-border bg-surface2 hover:border-accent/50",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-text">Pi 内置引擎</span>
                <Badge variant={currentAdapter === "pi" ? "done" : "default"}>
                  {switchingAdapter === "pi"
                    ? "切换中…"
                    : currentAdapter === "pi"
                      ? "当前"
                      : "切换"}
                </Badge>
              </div>
              <span className="font-mono text-[11.5px] text-muted">
                pi-coding-agent{data?.lastPi ? ` · ${data.lastPi.provider}/${data.lastPi.model}` : ""}
              </span>
            </button>
          </div>
          {data?.available_error ? (
            <p className="mt-2 text-xs text-amber">
              可用模型探测失败：{data.available_error}
            </p>
          ) : null}
        </CardBody>
      </Card>

      {recentDisplay.length > 0 ? (
        <Card className="mt-2.5">
          <CardHead>
            <div className="flex items-center gap-2">
              <CardTitle>近期切换记录</CardTitle>
              <Badge>{recentDisplay.length}</Badge>
            </div>
            {recent.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  clearRecentModels();
                  setRecent([]);
                }}
              >
                清空
              </Button>
            ) : null}
          </CardHead>
          <CardBody>
            <div className="flex flex-wrap gap-1.5">
              {recentDisplay.map((entry) => {
                const active = data?.provider === entry.provider && data?.model === entry.model;
                const key = keyOf(entry);
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={active || busy}
                    onClick={() => void switchTo(entry)}
                    className={cx(
                      "inline-flex items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-left transition disabled:opacity-80",
                      active
                        ? "border-accent bg-accent-soft/60 text-text"
                        : "border-border bg-surface2 text-text hover:border-accent/50",
                    )}
                  >
                    <Badge variant={adapterOf(entry.provider) === "pi" ? "default" : "info"}>
                      {adapterShortLabel(adapterOf(entry.provider))}
                    </Badge>
                    <span className="font-mono text-[12px]">
                      <span className="text-muted">{entry.provider} / </span>
                      <span className="font-medium">{entry.model}</span>
                    </span>
                    {entry.switchedAt > 0 ? (
                      <span className="font-mono text-[10.5px] text-faint">
                        {formatShortTime(entry.switchedAt)}
                      </span>
                    ) : null}
                    <Badge variant={active ? "done" : "default"}>
                      {active ? "当前" : switching === key ? "切换中…" : "切换"}
                    </Badge>
                  </button>
                );
              })}
            </div>
          </CardBody>
        </Card>
      ) : null}

      <Card className="mt-2.5">
        <CardHead className="flex-wrap items-center gap-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>已配置供应商</CardTitle>
            <Badge variant={scopeFilter === "pi" ? "default" : "info"}>
              {adapterShortLabel(scopeFilter)}
            </Badge>
            <Badge>
              {visibleGroups.length} 家 · {visibleModelCount} 个模型
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex h-8 shrink-0 items-center rounded-[8px] border border-border bg-surface2 p-0.5 text-[11.5px]">
              {(
                [
                  { id: "antigravity", label: "agy", count: agyGroups.length },
                  { id: "codex", label: "codex", count: codexGroups.length },
                  { id: "pi", label: "pi", count: piGroups.length },
                ] as const
              ).map((item) => {
                const active = scopeFilter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setScopeFilter(item.id)}
                    className={cx(
                      "inline-flex h-full items-center whitespace-nowrap rounded-[6px] px-2.5 transition",
                      active
                        ? "bg-surface font-semibold text-text shadow-xs"
                        : "text-muted hover:text-text",
                    )}
                  >
                    {item.label}
                    <span className="ml-1 font-mono text-[10.5px] opacity-70">{item.count}</span>
                  </button>
                );
              })}
            </div>
            <div className="w-[180px] shrink-0">
              <Input
                compact
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索供应商或模型…"
                className="h-8 py-0 text-[12px]"
              />
            </div>
            {visibleGroups.length > 1 ? (
              <Button variant="ghost" size="sm" className="h-8 shrink-0 whitespace-nowrap" onClick={toggleAll}>
                {allExpanded ? "全部收起" : "全部展开"}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              className="h-8 shrink-0 whitespace-nowrap"
              onClick={() => setShowCustom((v) => !v)}
            >
              {showCustom ? "收起手动指定" : "手动指定"}
            </Button>
          </div>
        </CardHead>
        <CardBody>
          {showCustom ? (
            <div className="mb-3 rounded-[10px] border border-border bg-surface2 p-2.5">
              <div className="grid grid-cols-[minmax(120px,1fr)_minmax(160px,1.5fr)_auto] items-end gap-2 max-[720px]:grid-cols-1">
                <Field label="provider">
                  <Input
                    value={customProvider}
                    placeholder="antigravity / deepseek / openrouter…"
                    onChange={(e) => setCustomProvider(e.target.value)}
                  />
                </Field>
                <Field label="model">
                  <Input
                    value={customModel}
                    placeholder="gemini-4-carbon-medium / deepseek-chat…"
                    onChange={(e) => setCustomModel(e.target.value)}
                  />
                </Field>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!customProvider.trim() || !customModel.trim() || busy}
                  onClick={() => void switchTo({ provider: customProvider, model: customModel })}
                >
                  直接切换
                </Button>
              </div>
            </div>
          ) : null}

          {!visibleGroups.length ? (
            <Empty>
              {query.trim()
                ? `当前 ${scopeFilter === "antigravity" ? "Antigravity (agy)" : "Pi"} 下没有匹配的供应商或模型。`
                : scopeFilter === "antigravity"
                  ? "未探测到 Antigravity (agy) 模型。"
                  : "未探测到 Pi 引擎供应商模型。"}
            </Empty>
          ) : (
            <div className="grid gap-2">
              {visibleGroups.map((group) => {
                const isOpen = Boolean(query.trim()) || Boolean(expanded[group.provider]);
                return (
                  <div
                    key={group.provider}
                    className={cx(
                      "overflow-hidden rounded-[11px] border bg-surface2/55 transition-colors",
                      group.hasActive ? "border-accent/45" : "border-border",
                    )}
                  >
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() =>
                        setExpanded((prev) => ({ ...prev, [group.provider]: !isOpen }))
                      }
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-surface2"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <svg
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.7"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className={cx(
                            "size-3.5 flex-none text-muted transition-transform",
                            isOpen ? "rotate-90" : "",
                          )}
                          aria-hidden="true"
                        >
                          <path d="M6 3.5 10.5 8 6 12.5" />
                        </svg>
                        <span className="font-mono text-[13px] font-semibold text-text">
                          {group.provider}
                        </span>
                        <span className="text-[11.5px] text-faint">
                          {group.models.length} 个模型
                        </span>
                      </div>
                      {group.hasActive && data ? (
                        <Badge variant="done" className="max-w-[240px] truncate">
                          使用中 · {data.model}
                        </Badge>
                      ) : null}
                    </button>

                    {isOpen ? (
                      <div className="flex flex-wrap gap-1.5 border-t border-border bg-surface/65 p-2.5">
                        {group.models.map((item) => {
                          const active =
                            data?.provider === item.provider &&
                            data?.model === item.model;
                          const key = keyOf(item);
                          const isSwitching = switching === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              title={
                                item.name ? `${item.model} · ${item.name}` : item.model
                              }
                              disabled={active || busy}
                              onClick={() => void switchTo(item)}
                              className={cx(
                                "inline-flex max-w-full items-center gap-1.5 rounded-[8px] border px-2.5 py-1 text-left transition disabled:cursor-default",
                                active
                                  ? "border-accent bg-accent-soft/75 font-medium text-text shadow-xs"
                                  : "border-border/80 bg-surface2/75 text-muted hover:border-accent/55 hover:bg-surface2 hover:text-text disabled:opacity-60",
                              )}
                            >
                              {active ? (
                                <span className="size-1.5 flex-none rounded-full bg-green" />
                              ) : null}
                              <span className="truncate font-mono text-[12px]">
                                {item.model}
                              </span>
                              {isSwitching ? (
                                <span className="text-[10.5px] text-accent-ink">
                                  切换中…
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
      </Card>
    </>
  );
}
