import { useEffect, useState } from "react";
import { useApi } from "../../lib/api-context.tsx";
import { cx } from "../../lib/cx.ts";
import { formatTs, friendlyError, money, num } from "../../lib/format.ts";
import type { UsageCall, UsageModelRow, UsagePoint, UsageStats, UsageSummary } from "../../lib/types.ts";
import { Empty, StatusText } from "../../components/ui.tsx";

type Bucket = "hour" | "day";
type Range = "24h" | "7d" | "30d" | "90d";

const RANGE_MS: Record<Range, number> = {
  "24h": 24 * 3600e3,
  "7d": 7 * 86400e3,
  "30d": 30 * 86400e3,
  "90d": 90 * 86400e3,
};

const RANGES: Record<Bucket, { value: Range; label: string }[]> = {
  hour: [
    { value: "24h", label: "24 小时" },
    { value: "7d", label: "7 天" },
    { value: "30d", label: "30 天" },
  ],
  day: [
    { value: "7d", label: "7 天" },
    { value: "30d", label: "30 天" },
    { value: "90d", label: "90 天" },
  ],
};

function fmtTok(v: number): string {
  const n = Number(v) || 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function StackedUsageChart({ series }: { series: UsagePoint[] }) {
  if (!series.length) {
    return (
      <div className="rounded-[13px] border border-border bg-surface p-4">
        <Empty>这个时间段还没有用量记录。</Empty>
      </div>
    );
  }

  const maxTokens = series.reduce((m, p) => Math.max(m, Number(p.tokens) || 0), 0);
  const labelEvery = Math.max(1, Math.ceil(series.length / 8));

  return (
    <div className="rounded-[13px] border border-border bg-surface p-4 shadow-[var(--rb-shadow)]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-text">Token 构成</span>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-faint">
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block size-2 rounded-[2px] bg-accent/30" />
            缓存命中
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block size-2 rounded-[2px] bg-accent" />
            新增输入
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block size-2 rounded-[2px] bg-muted" />
            输出
          </span>
        </div>
      </div>

      <div className="flex h-[156px] items-end gap-1.5 border-b border-border px-1 pt-2">
        {series.map((p, i) => {
          const total = Number(p.tokens) || 0;
          const cache = Number(p.cacheHit) || 0;
          const miss = Number(p.cacheMiss) || 0;
          const out = Number(p.outTokens) || 0;
          const sumParts = cache + miss + out;
          const heightPct = maxTokens > 0 ? Math.max(total > 0 ? 4 : 0, (total / maxTokens) * 100) : 0;

          return (
            <div
              key={p.key}
              className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1.5"
              title={`${p.key} · ${num(total)} tokens (${num(cache)} 缓存 / ${num(miss)} 新增 / ${num(out)} 输出) · ${num(p.calls)} 次 · ${money(p.costUsd)}`}
            >
              <div
                className="flex w-full max-w-[32px] flex-col-reverse overflow-hidden rounded-t-[4px] bg-surface2 transition-transform group-hover:scale-x-105"
                style={{ height: `${heightPct}%` }}
              >
                {sumParts > 0 ? (
                  <>
                    <div className="bg-accent/30" style={{ flex: cache }} />
                    <div className="bg-accent" style={{ flex: miss }} />
                    <div className="bg-muted" style={{ flex: out }} />
                  </>
                ) : null}
              </div>
              <span className="h-4 text-[10.5px] tabular-nums text-faint">
                {i % labelEvery === 0 ? p.label : ""}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CallsTable({ calls }: { calls: UsageCall[] }) {
  if (!calls.length) return null;
  const sourceLabel = (source: string) =>
    source === "llm" ? "模型调用" : source === "wake" ? "历史唤醒" : source || "—";
  return (
    <div className="rounded-[13px] border border-border bg-surface p-4 shadow-[var(--rb-shadow)]">
      <div className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-faint">
        最近调用明细
      </div>
      <div className="rb-thin-scroll overflow-x-auto">
        <table className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr className="border-b border-border text-left text-[11px] font-semibold text-faint">
              <th className="px-2.5 py-2">时间</th>
              <th className="px-2.5 py-2">来源</th>
              <th className="px-2.5 py-2">模型</th>
              <th className="px-2.5 py-2 text-right">调用</th>
              <th className="px-2.5 py-2 text-right">缓存</th>
              <th className="px-2.5 py-2 text-right">新增</th>
              <th className="px-2.5 py-2 text-right">输出</th>
              <th className="px-2.5 py-2 text-right">成本</th>
            </tr>
          </thead>
          <tbody>
            {calls.slice(0, 60).map((c, i) => (
              <tr
                key={i}
                className="border-b border-border/70 transition-colors last:border-b-0 hover:bg-surface2/60"
              >
                <td className="whitespace-nowrap px-2.5 py-2 tabular-nums text-muted">
                  {c.ts_local || formatTs(c.ts)}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 text-muted">{sourceLabel(c.source)}</td>
                <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11.5px] text-text">
                  {c.model || "—"}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted">
                  {num(c.calls)}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted">
                  {fmtTok(c.cacheHit)}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted">
                  {fmtTok(c.cacheMiss)}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted">
                  {fmtTok(c.outTokens)}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 text-right font-medium tabular-nums text-text">
                  {money(c.costUsd)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function UsageView({
  reloadSignal,
  onOpenLogs,
}: {
  reloadSignal: number;
  onOpenLogs?: () => void;
}) {
  const request = useApi();
  const [bucket, setBucket] = useState<Bucket>("hour");
  const [range, setRange] = useState<Range>("24h");
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [series, setSeries] = useState<UsagePoint[]>([]);
  const [byModel, setByModel] = useState<UsageModelRow[]>([]);
  const [calls, setCalls] = useState<UsageCall[]>([]);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: "" });

  useEffect(() => {
    let cancelled = false;
    setStatus({ text: "加载中…" });
    const to = Date.now();
    const from = to - RANGE_MS[range];
    (async () => {
      try {
        const [stats, detail] = await Promise.all([
          request<UsageStats>(`/v1/usage?bucket=${bucket}&from=${from}&to=${to}`),
          request<{ calls: UsageCall[] }>(`/v1/usage/calls?from=${from}&to=${to}&limit=200`),
        ]);
        if (cancelled) return;
        setSummary(stats.summary);
        setSeries(stats.series || []);
        setByModel(stats.by_model || []);
        setCalls(detail.calls || []);
        setStatus({ text: "" });
      } catch (e) {
        if (cancelled) return;
        setStatus({ text: `加载失败：${friendlyError(e)}`, error: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bucket, range, reloadSignal, request]);

  const totalModelTokens = byModel.reduce((s, r) => s + (Number(r.totalTokens) || 0), 0);

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-[9px] border border-border bg-surface2 p-0.5">
            {(
              [
                ["hour", "按小时"],
                ["day", "按天"],
              ] as const
            ).map(([b, lbl]) => (
              <button
                key={b}
                type="button"
                onClick={() => {
                  setBucket(b);
                  if (!RANGES[b].some((r) => r.value === range)) {
                    setRange(RANGES[b][0].value);
                  }
                }}
                className={cx(
                  "rounded-[7px] px-2.5 py-1 text-[12px] transition",
                  bucket === b
                    ? "bg-surface font-semibold text-text shadow-xs"
                    : "text-faint hover:text-muted",
                )}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {RANGES[bucket].map((r) => (
              <button
                key={r.value}
                type="button"
                aria-pressed={range === r.value}
                onClick={() => setRange(r.value)}
                className={cx(
                  "rounded-[8px] border px-2.5 py-1 text-[12px] transition",
                  range === r.value
                    ? "border-text bg-text font-medium text-bg"
                    : "border-border bg-surface text-faint hover:border-line-strong hover:text-muted",
                )}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        {onOpenLogs ? (
          <button
            type="button"
            onClick={onOpenLogs}
            className="rounded-[8px] border border-line-strong bg-surface px-3 py-1 text-[12px] font-medium text-muted transition hover:bg-surface2 hover:text-text"
          >
            模型日志 →
          </button>
        ) : null}
      </div>

      {status.text ? <StatusText text={status.text} error={status.error} /> : null}

      {summary ? (
        <div className="grid grid-cols-4 gap-2.5 max-[820px]:grid-cols-2">
          <div className="rounded-[12px] border border-border bg-surface px-3.5 py-3 shadow-[var(--rb-shadow)]">
            <span className="block text-[11.5px] text-faint">总 Token</span>
            <b className="mt-1 block text-[22px] font-semibold tabular-nums text-text">
              {fmtTok(summary.tokens)}
            </b>
            <em className="text-[11px] not-italic text-faint">
              输入 {fmtTok(summary.cacheHit + summary.cacheMiss)} · 输出 {fmtTok(summary.outTokens)}
            </em>
          </div>
          <div className="rounded-[12px] border border-border bg-surface px-3.5 py-3 shadow-[var(--rb-shadow)]">
            <span className="block text-[11.5px] text-faint">估算费用</span>
            <b className="mt-1 block text-[22px] font-semibold tabular-nums text-text">
              {money(summary.costUsd)}
            </b>
            <em className="text-[11px] not-italic text-faint">当前区间累计</em>
          </div>
          <div className="rounded-[12px] border border-border bg-surface px-3.5 py-3 shadow-[var(--rb-shadow)]">
            <span className="block text-[11.5px] text-faint">调用次数</span>
            <b className="mt-1 block text-[22px] font-semibold tabular-nums text-text">
              {num(summary.calls)} 次
            </b>
            <em className="text-[11px] not-italic text-faint">LLM 实际唤醒</em>
          </div>
          <div className="rounded-[12px] border border-border bg-surface px-3.5 py-3 shadow-[var(--rb-shadow)]">
            <span className="block text-[11.5px] text-faint">缓存命中率</span>
            <b className="mt-1 block text-[22px] font-semibold tabular-nums text-text">
              {(Number(summary.hitRate || 0) * 100).toFixed(1)}%
            </b>
            <em className="text-[11px] not-italic text-faint">命中 {fmtTok(summary.cacheHit)}</em>
          </div>
        </div>
      ) : null}

      <div className="grid items-start gap-3.5 min-[1000px]:grid-cols-[minmax(0,1.25fr)_minmax(280px,0.75fr)]">
        <div className="min-w-0 space-y-3.5">
          <StackedUsageChart series={series} />
          <CallsTable calls={calls} />
        </div>

        <div className="rounded-[13px] border border-border bg-surface p-4 shadow-[var(--rb-shadow)]">
          <div className="mb-3 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-faint">
            按模型
          </div>
          {!byModel.length ? (
            <Empty>暂无模型分摊数据。</Empty>
          ) : (
            <div className="space-y-2.5">
              {byModel.map((row) => {
                const ratio =
                  totalModelTokens > 0
                    ? Math.round(((Number(row.totalTokens) || 0) / totalModelTokens) * 100)
                    : 0;
                const rowHit =
                  row.cacheHit + row.cacheMiss > 0
                    ? Math.round((row.cacheHit / (row.cacheHit + row.cacheMiss)) * 100)
                    : 0;
                return (
                  <div
                    key={row.model}
                    className="rounded-[10px] border border-border bg-surface2/60 p-3"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <code className="truncate font-mono text-[12px] font-semibold text-text">
                        {row.model || "—"}
                      </code>
                      <b className="flex-none text-[13px] tabular-nums text-text">
                        {money(row.costUsd)}
                      </b>
                    </div>
                    <div className="mt-1 text-[11.5px] tabular-nums text-faint">
                      {fmtTok(row.totalTokens)} · {num(row.calls)} 次 · 缓存 {rowHit}%
                    </div>
                    <div className="mt-2 h-[5px] overflow-hidden rounded-full bg-surface3">
                      <div
                        className="h-full rounded-full bg-accent"
                        style={{ width: `${Math.max(3, ratio)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
