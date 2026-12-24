import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
  CardHead,
  CardTitle,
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

function ModelPicker({ engine, model, groups, current, disabled, onSelect }: {
  engine: string;
  model: string;
  groups: ProviderGroup[];
  current?: ModelSettingsResponse | null;
  disabled: boolean;
  onSelect: (item: ProviderModelItem) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (disabled && menu.current?.matches(":popover-open")) menu.current.hidePopover();
  }, [disabled]);

  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const filtered = groups.map(group => ({
    ...group,
    models: group.models.filter(item =>
      [item.provider, item.model, item.name].join(" ").toLowerCase().includes(search)),
  })).filter(group => group.models.length);

  useEffect(() => {
    const panel = menu.current!;
    const anchor = trigger.current!;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      const up = below < 300 && above > below;
      const width = Math.min(400, window.innerWidth - 20);
      Object.assign(panel.style, {
        width: width + "px",
        left: Math.max(10, rect.right - width) + "px",
        top: up ? "auto" : rect.bottom + 4 + "px",
        bottom: up ? window.innerHeight - rect.top + 4 + "px" : "auto",
        maxHeight: Math.min(420, up ? above : below) + "px",
      });
    };
    const onToggle = () => {
      if (panel.matches(":popover-open")) {
        position();
        panel.querySelector("input")?.focus();
        window.addEventListener("resize", position);
      } else {
        setQuery("");
        window.removeEventListener("resize", position);
      }
    };
    const scroller = anchor.closest(".rb-thin-scroll");
    const dismiss = () => panel.hidePopover();
    scroller?.addEventListener("scroll", dismiss);
    panel.addEventListener("beforetoggle", position);
    panel.addEventListener("toggle", onToggle);
    return () => {
      scroller?.removeEventListener("scroll", dismiss);
      panel.removeEventListener("beforetoggle", position);
      panel.removeEventListener("toggle", onToggle);
      window.removeEventListener("resize", position);
    };
  }, []);

  return (
    <>
      <button ref={trigger} type="button" popoverTarget={id} disabled={disabled}
        aria-label={`${engine} 选择模型，${model}`} title={model}
        className="flex h-[25px] w-[260px] min-w-0 max-w-full items-center justify-between gap-1.5 rounded-md bg-surface2 pr-1.5 pl-2 text-[12.5px] hover:bg-surface3 max-sm:h-8">
        <span className="truncate">{model}</span>
        <svg aria-hidden="true" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" className="size-3 shrink-0 text-muted">
          <path d="m3 5 3-3 3 3M3 7l3 3 3-3" />
        </svg>
      </button>
      <div ref={menu} id={id} popover="auto" role="dialog" aria-label={`${engine} 模型`}
        className="fixed inset-auto m-0 flex-col overflow-hidden rounded-xl border border-border bg-surface text-text shadow-xl open:flex"
        onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("input, button:enabled"));
          const i = controls.indexOf(event.target as HTMLElement);
          controls[(i + (event.key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length]?.focus();
        }}>
        <input value={query} onChange={event => setQuery(event.target.value)}
          aria-label="搜索供应商或模型" placeholder="搜索供应商或模型…"
          className="h-[39px] w-full shrink-0 border-b border-border px-3 text-[13px] outline-none focus:border-accent" />
        <div className="rb-thin-scroll min-h-0 overflow-y-auto p-1">
          {!filtered.length && <p className="p-4 text-center text-xs text-faint">{search ? "没有匹配的模型" : "暂无可用模型"}</p>}
          {filtered.map(group => (
            <div key={group.provider} role="group" aria-label={group.provider}>
              <div className="flex h-6 items-center gap-2 px-2 text-[11px] font-medium text-faint">
                <span className="truncate">{group.provider}</span>{group.models.length}
              </div>
              {group.models.map(item => {
                const active = current?.provider === item.provider && current.model === item.model;
                return (
                  <button key={keyOf(item)} type="button" disabled={disabled || active} aria-current={active}
                    title={[item.model, item.name].filter(Boolean).join(" · ")}
                    className="flex h-[34px] w-full items-center gap-2 rounded-md px-2 text-left text-[12.5px] hover:bg-surface2 focus-visible:bg-surface2 focus-visible:outline-none aria-current:font-semibold"
                    onClick={() => { menu.current?.hidePopover(); onSelect(item); }}>
                    <span className="truncate">{item.model}</span>
                    {item.name && <span className="min-w-0 flex-1 truncate text-[10.5px] text-faint">{item.name}</span>}
                    {active && <span className="ml-auto text-ok">✓</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

export function ModelsView({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const [data, setData] = useState<ModelSettingsResponse | null>(null);
  const [recent, setRecent] = useState<RecentModelEntry[]>(() => readRecentModels());
  const [showCustom, setShowCustom] = useState(false);
  const [customProvider, setCustomProvider] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [switching, setSwitching] = useState("");
  const [switchingAdapter, setSwitchingAdapter] = useState<UfaAdapter | "">("");
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: "" });

  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const loadId = useRef(0);
  const busy = phase !== "ready" || !data || !!switching || !!switchingAdapter;

  const load = useCallback(async () => {
    // 连续刷新时，只有最后一次请求可以更新当前引擎或解除锁定。
    const id = ++loadId.current;
    setPhase("loading");
    setStatus({ text: "" });
    try {
      const next = await request<ModelSettingsResponse>("/v1/llm/models");
      if (id !== loadId.current) return;
      setData(next);
      setRecent(readRecentModels());
      setPhase("ready");
    } catch (e) {
      if (id !== loadId.current) return;
      setPhase("failed");
      setStatus({ text: `加载失败：${friendlyError(e)}`, error: true });
    }
  }, [request]);

  useEffect(() => {
    void load();
    window.addEventListener("rabbit-bot:scheduler-changed", load);
    return () => {
      loadId.current++;
      window.removeEventListener("rabbit-bot:scheduler-changed", load);
    };
  }, [load, reloadSignal]);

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
    if (busy) return;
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
    if (busy || !data) return;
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

    const groupsMap = new Map<string, ProviderModelItem[]>();
    for (const item of byKey.values()) {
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
      if (a.adapter !== b.adapter) return a.adapter.localeCompare(b.adapter);
      return a.provider.localeCompare(b.provider);
    });

    return groups;
  }, [data]);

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

  const currentAdapter: UfaAdapter = data ? (data.adapter ?? adapterOf(data.provider)) : "antigravity";
  const agy = data?.agy;
  const codex = data?.codex;
  const engines = [
    { id: "antigravity", label: "Antigravity CLI", version: agy?.available ? `agy ${agy.version}` : agy?.error || "agy -p", last: data?.lastAgy },
    { id: "codex", label: "Codex CLI", version: codex?.available ? codex.version : codex?.error || "codex exec", last: data?.lastCodex },
    { id: "pi", label: "Pi 内置引擎", version: "pi-coding-agent", last: data?.lastPi && `${data.lastPi.provider} / ${data.lastPi.model}` },
  ] as const;


  return (
    <>
      <StatusText text={status.text} error={status.error} />

      <Card className="overflow-hidden p-0!" aria-busy={busy}>
        <CardHead className="items-center border-b border-border px-4 py-2.5">
          <CardTitle className="flex flex-wrap items-center gap-2 text-[13px]">
            引擎与模型
            {phase === "loading" && (
              <span role="status" className="inline-flex items-center gap-1.5 text-xs font-normal text-muted">
                <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
                {data ? "刷新中…" : "加载中…"}
              </span>
            )}
            {phase === "failed" && <Button size="xs" onClick={() => void load()}>重新加载</Button>}
          </CardTitle>
          <Button variant="ghost" size="xs" disabled={busy} aria-expanded={showCustom} onClick={() => setShowCustom(v => !v)}>
            {showCustom ? "收起手动指定" : "手动指定"}
          </Button>
        </CardHead>
        <div className={cx("divide-y divide-border", busy && "opacity-65")}>
          {!data && phase === "loading" && engines.map(({ id }) => (
            <div key={id} aria-hidden="true" className="flex h-14 animate-pulse items-center justify-between gap-4 px-4 max-sm:h-24">
              <div className="grid gap-2">
                <div className="h-3 w-28 rounded bg-surface3" />
                <div className="h-2 w-16 rounded bg-surface2" />
              </div>
              <div className="h-[25px] w-[36%] rounded-md bg-surface2" />
            </div>
          ))}
          {data && engines.map(({ id, label, version, last }) => {
            const active = data && currentAdapter === id;
            const groups = providerGroups.filter(g => g.adapter === id);
            const model = active ? (id === "pi" ? data.provider + " / " : "") + data.model : last;
            return (
              <div key={id} aria-current={active} className={cx(
                "grid grid-cols-[minmax(145px,1fr)_minmax(0,260px)_56px] items-center gap-x-3 gap-y-2 px-4 py-2 max-sm:grid-cols-[1fr_auto]",
                active && "bg-ok-soft shadow-[inset_3px_0_var(--rb-ok)]",
              )}>
                <div className="min-w-0">
                  <div className={cx("flex items-center gap-2 text-[13px]", active ? "font-semibold text-ok" : "font-medium")}>
                    <span className={cx("size-1.5 rounded-full", active ? "bg-ok" : "bg-line-strong")} />
                    {label}
                  </div>
                  <div className="mt-0.5 truncate pl-3.5 text-[11.5px] text-faint" title={version}>{version}</div>
                </div>
                <div className="flex min-w-0 justify-end max-sm:col-span-2 max-sm:row-start-2 max-sm:justify-start">
                  <ModelPicker engine={label} model={model || "选择模型"} groups={groups}
                    current={data} disabled={busy} onSelect={switchTo} />
                </div>
                <div className="flex justify-end">
                  {active ? (
                    <span className="inline-flex items-center gap-1 rounded-md bg-ok px-2 py-1 text-xs font-semibold text-surface">
                      <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="2.2">
                        <path d="m2 8 4 4 8-8" />
                      </svg>
                      当前
                    </span>
                  ) : (
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => void switchAdapter(id)}>
                      {switchingAdapter === id ? "切换中…" : "切换"}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {data?.available_error && <p className="px-4 pb-3 text-xs text-amber wrap-anywhere">可用模型探测失败：{data.available_error}</p>}
        {showCustom ? (
          <div className="mx-3 mb-3 rounded-[10px] border border-border bg-surface2 p-2.5">
            <div className="grid grid-cols-[minmax(120px,1fr)_minmax(160px,1.5fr)_auto] items-end gap-2 max-[940px]:grid-cols-1">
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
      </Card>

      {recentDisplay.length > 0 ? (
        <Card className="mt-2.5">
          <CardHead>
            <div className="flex items-center gap-2">
              <CardTitle className="text-[13px]">近期切换记录</CardTitle>
              <Badge>{recentDisplay.length}</Badge>
            </div>
            {recent.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => {
                  clearRecentModels();
                  setRecent([]);
                }}
              >
                清空
              </Button>
            ) : null}
          </CardHead>
          <div className={cx("mt-2 divide-y divide-border", busy && "opacity-60")}>
            {recentDisplay.map((entry) => {
              const active = data?.provider === entry.provider && data?.model === entry.model;
              const key = keyOf(entry);
              return (
                <button
                  key={key}
                  type="button"
                  disabled={active || busy}
                  onClick={() => void switchTo(entry)}
                  title={entry.provider + " / " + entry.model}
                  className="flex min-h-10 w-full items-center gap-2 px-1 text-left enabled:hover:bg-surface2"
                >
                  <Badge variant={adapterOf(entry.provider) === "pi" ? "default" : "info"}>
                    {adapterShortLabel(adapterOf(entry.provider))}
                  </Badge>
                  <span className="min-w-0 flex-1 truncate text-[12.5px]">
                    <span className="text-muted">{entry.provider} / </span>
                    <span className="font-medium">{entry.model}</span>
                  </span>
                  {entry.switchedAt > 0 ? (
                    <span className="shrink-0 text-[11.5px] tabular-nums text-faint max-sm:hidden">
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
        </Card>
      ) : null}
    </>
  );
}
