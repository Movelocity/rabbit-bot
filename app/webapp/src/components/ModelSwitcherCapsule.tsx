import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "../lib/api-context.tsx";
import { cx } from "../lib/cx.ts";
import { friendlyError } from "../lib/format.ts";
import type { ModelChoice, ModelSettings, ModelSettingsResponse, UfaAdapter } from "../lib/types.ts";
import { recordRecentModel } from "../lib/recent-models.ts";

const adapterOf = (provider?: string): UfaAdapter =>
  String(provider ?? "").trim().toLowerCase() === "antigravity" ? "antigravity" : "pi";

export function ModelSwitcherCapsule({
  onOpenFull,
}: {
  onOpenFull: () => void;
}) {
  const request = useApi();
  const [data, setData] = useState<ModelSettingsResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const next = await request<ModelSettingsResponse>("/v1/llm/models");
      setData(next);
    } catch {
      /* silent in top bar */
    }
  }, [request]);

  useEffect(() => {
    void load();
    const onChanged = () => void load();
    window.addEventListener("rabbit-bot:scheduler-changed", onChanged);
    return () => window.removeEventListener("rabbit-bot:scheduler-changed", onChanged);
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const currentAdapter: UfaAdapter = data ? (data.adapter ?? adapterOf(data.provider)) : "antigravity";

  const switchAdapter = async (target: UfaAdapter) => {
    if (!data || busy || currentAdapter === target) return;
    setBusy(true);
    setNote("");
    try {
      const saved = await request<ModelSettings>("/v1/llm/adapter", {
        method: "POST",
        body: { adapter: target },
      });
      setData((prev) =>
        prev
          ? {
              ...prev,
              provider: saved.provider,
              model: saved.model,
              adapter: saved.adapter ?? adapterOf(saved.provider),
              choices: saved.choices,
            }
          : prev,
      );
      recordRecentModel({ provider: saved.provider, model: saved.model });
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
      setNote(`已切至 ${target === "antigravity" ? "Antigravity CLI" : "Pi 引擎"}`);
    } catch (e) {
      setNote(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const switchModel = async (choice: ModelChoice) => {
    if (!data || busy) return;
    if (data.provider === choice.provider && data.model === choice.model) return;
    setBusy(true);
    setNote("");
    try {
      const saved = await request<ModelSettings>("/v1/llm/switch", {
        method: "POST",
        body: { provider: choice.provider, model: choice.model },
      });
      setData((prev) =>
        prev
          ? {
              ...prev,
              provider: saved.provider,
              model: saved.model,
              adapter: saved.adapter ?? adapterOf(saved.provider),
              choices: saved.choices,
            }
          : prev,
      );
      recordRecentModel({
        provider: saved.provider,
        model: saved.model,
        name: choice.label,
      });
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
      setNote(`主模型已切至 ${saved.model}`);
    } catch (e) {
      setNote(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const engTag = currentAdapter === "antigravity" ? "agy" : "pi";
  const modelLabel = data?.model || "—";

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        title="快速切换 UFA 适配引擎与对话模型"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void load();
        }}
        className={cx(
          "inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface py-1 pl-1.5 pr-2.5 text-[12px] text-muted shadow-xs transition",
          "hover:border-accent/40 hover:bg-surface2 hover:text-text",
          open && "border-accent/45 bg-surface2 text-text",
        )}
      >
        <span className="rounded-full border border-accent/30 bg-accent-soft px-1.5 py-px font-mono text-[10.5px] font-semibold text-accent">
          {engTag}
        </span>
        <span className="max-w-[148px] truncate font-mono text-[11.5px] font-medium text-text max-sm:max-w-[84px]">
          {modelLabel}
        </span>
        <svg
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
          className={cx("size-3 stroke-muted transition-transform", open && "rotate-180 stroke-text")}
        >
          <path d="M2.5 4.5 6 8l3.5-3.5" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="快速切换模型与引擎"
          className="absolute right-0 top-[calc(100%+8px)] z-50 w-[332px] rounded-[15px] border border-line-strong bg-surface p-3.5 shadow-[0_22px_48px_-16px_rgba(0,0,0,0.45)] max-sm:right-[-40px] max-sm:w-[300px]"
        >
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold tracking-[0.04em] text-faint">
            <span>UFA 适配引擎</span>
            <span>下一轮唤醒生效</span>
          </div>
          <div className="mb-3 grid grid-cols-2 gap-1.5">
            {(
              [
                ["antigravity", "Antigravity CLI", "本机 agy 会话与技能"],
                ["pi", "Pi 内置引擎", "进程内轻量直连"],
              ] as const
            ).map(([id, title, sub]) => {
              const active = currentAdapter === id;
              return (
                <button
                  key={id}
                  type="button"
                  disabled={busy}
                  onClick={() => void switchAdapter(id)}
                  className={cx(
                    "rounded-[9px] border px-2.5 py-2 text-left transition disabled:opacity-60",
                    active
                      ? "border-accent/40 bg-accent-soft"
                      : "border-border bg-surface2 hover:border-line-strong",
                  )}
                >
                  <div className="text-[12px] font-semibold text-text">{title}</div>
                  <div className="mt-0.5 text-[10.5px] text-faint">{sub}</div>
                </button>
              );
            })}
          </div>

          <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold tracking-[0.04em] text-faint">
            <span>候选模型</span>
            <span>{data?.choices.length ?? 0} 个</span>
          </div>
          <div className="mb-2.5 flex max-h-[210px] flex-col gap-1 overflow-y-auto">
            {(data?.choices ?? []).map((c) => {
              const active = data?.provider === c.provider && data?.model === c.model;
              return (
                <button
                  key={`${c.provider}:${c.model}`}
                  type="button"
                  disabled={busy}
                  onClick={() => void switchModel(c)}
                  className={cx(
                    "flex items-center justify-between gap-2 rounded-[9px] border px-2.5 py-1.5 text-left transition disabled:opacity-60",
                    active
                      ? "border-line-strong bg-surface2"
                      : "border-transparent hover:bg-surface2",
                  )}
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[12px] font-medium text-text">
                      {c.provider} / {c.model}
                    </div>
                    {c.label ? <div className="truncate text-[10.5px] text-faint">{c.label}</div> : null}
                  </div>
                  <span
                    className={cx(
                      "flex-none rounded-md px-1.5 py-0.5 text-[10.5px] font-medium",
                      active ? "bg-accent-soft text-accent" : "text-faint",
                    )}
                  >
                    {active ? "当前" : "切换"}
                  </span>
                </button>
              );
            })}
          </div>

          {note ? <div className="mb-2 text-[11.5px] text-accent">{note}</div> : null}

          <div className="flex items-center justify-between border-t border-border pt-2.5">
            <span className="text-[11px] text-faint">
              {data?.agy?.available ? `agy ${data.agy.version}` : "模型配置"}
            </span>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenFull();
              }}
              className="rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-muted transition hover:bg-surface2 hover:text-text"
            >
              完整路由与管理 →
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
