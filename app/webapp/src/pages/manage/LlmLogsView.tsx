import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../../lib/api-context.tsx";
import { formatTs, friendlyError, money, num } from "../../lib/format.ts";
import { cx } from "../../lib/cx.ts";
import type { LlmLogMessage, LlmSessionDetail, LlmSessionSummary } from "../../lib/types.ts";
import { Badge, Button, Empty, StatusText } from "../../components/ui.tsx";

const SESSION_PAGE = 30;
const MESSAGE_PAGE = 40;

const ROLE_LABEL: Record<string, string> = {
  system: "system",
  user: "user",
  assistant: "assistant",
  toolResult: "tool",
};

function roleVariant(role: string): "default" | "info" | "done" | "warn" {
  if (role === "user") return "info";
  if (role === "assistant") return "done";
  if (role === "toolResult") return "warn";
  return "default";
}

function usageLine(m: LlmLogMessage): string {
  const u = m.usage;
  const bits: string[] = [];
  if (u?.totalTokens) bits.push(`${num(u.totalTokens)} tok`);
  if (u?.input) bits.push(`in ${num(u.input)}`);
  if (u?.output) bits.push(`out ${num(u.output)}`);
  if (u?.cacheRead) bits.push(`cache ${num(u.cacheRead)}`);
  if (u?.costUsd) bits.push(money(u.costUsd));
  if (m.duration_ms !== undefined) bits.push(`${num(m.duration_ms)}ms`);
  if (m.stop_reason) bits.push(m.stop_reason);
  return bits.join(" · ");
}

function LongText({ text, initial = 1_800 }: { text: string; initial?: number }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  if (text.length <= initial) {
    return <div className="whitespace-pre-wrap wrap-anywhere text-[13px] leading-[1.7]">{text}</div>;
  }
  return (
    <div className="text-[13px] leading-[1.7]">
      <div className="whitespace-pre-wrap wrap-anywhere">
        {open ? text : `${text.slice(0, initial)}…`}
      </div>
      <button
        type="button"
        className="mt-1 text-xs text-accent hover:underline"
        onClick={() => setOpen((x) => !x)}
      >
        {open ? "收起" : `展开全部（${num(text.length)} 字）`}
      </button>
    </div>
  );
}

function ToolCallBlock({ call }: { call: NonNullable<LlmLogMessage["tool_calls"]>[number] }) {
  return (
    <div className="rounded-[9px] border border-border bg-surface2/70 px-3 py-2">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="font-mono font-semibold text-accent">{call.name}</span>
        {call.id ? <span className="truncate font-mono text-[10px] text-faint">{call.id}</span> : null}
      </div>
      <pre className="mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[11.5px] leading-normal text-muted">
        {call.args}
        {call.args_truncated ? "\n…（已截断）" : ""}
      </pre>
    </div>
  );
}

function MessageCard({ m }: { m: LlmLogMessage }) {
  const isSystem = m.role === "system";
  const meta = usageLine(m);
  const body = (
    <>
      {m.text ? <LongText text={m.text} /> : null}
      {!!m.tool_calls?.length && (
        <div className="mt-2 space-y-1.5">
          {m.tool_calls.map((c, i) => (
            <ToolCallBlock key={`${c.id ?? c.name}-${i}`} call={c} />
          ))}
        </div>
      )}
      {m.truncated ? <div className="mt-1 text-[11px] text-faint">（原文已截断）</div> : null}
    </>
  );
  return (
    <article className="rounded-[11px] border border-border bg-surface2/40 px-3.5 py-2.5">
      <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-faint">
        <Badge variant={roleVariant(m.role)}>{ROLE_LABEL[m.role] ?? m.role}</Badge>
        {m.tool_name ? <span className="font-mono text-muted">{m.tool_name}</span> : null}
        {m.is_error ? <Badge variant="closed">error</Badge> : null}
        <span className="ml-auto tabular-nums">{formatTs(m.ts)}</span>
      </div>
      {meta ? (
        <div className="mb-1.5 text-[11px] text-faint [font-variant-numeric:tabular-nums]">
          {meta}
        </div>
      ) : null}
      {isSystem ? (
        <details>
          <summary className="cursor-pointer text-xs text-muted">
            system ({num(m.text.length)} 字)
          </summary>
          <div className="mt-1.5">{body}</div>
        </details>
      ) : (
        body
      )}
    </article>
  );
}

export function LlmLogsView({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const [sessions, setSessions] = useState<LlmSessionSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<LlmSessionDetail | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [olderLoading, setOlderLoading] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: "" });
  const [q, setQ] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [subTab, setSubTab] = useState<"stream" | "tools" | "raw">("stream");
  const [copied, setCopied] = useState(false);
  const detailReq = useRef(0);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const rows = await request<LlmSessionSummary[]>(`/v1/llm-logs?limit=${SESSION_PAGE}`);
      setSessions(rows);
      setStatus({ text: "" });
      setSelected((prev) => (prev && rows.some((x) => x.id === prev) ? prev : rows[0]?.id ?? null));
    } catch (e) {
      setStatus({ text: `读取模型日志失败：${friendlyError(e)}`, error: true });
    } finally {
      setSessionsLoading(false);
    }
  }, [request]);

  const loadDetail = useCallback(
    async (id: string, before?: number, append = false) => {
      const req = ++detailReq.current;
      if (append) setOlderLoading(true);
      else setDetailLoading(true);
      try {
        const params = new URLSearchParams({ limit: String(MESSAGE_PAGE) });
        if (before !== undefined) params.set("before", String(before));
        const data = await request<LlmSessionDetail>(
          `/v1/llm-logs/${encodeURIComponent(id)}?${params}`,
        );
        if (req !== detailReq.current) return;
        setDetail((prev) => {
          if (!append || !prev || prev.id !== data.id) return data;
          return {
            ...data,
            messages: [...data.messages, ...prev.messages],
            next_before: data.messages.length ? data.next_before : prev.next_before,
          };
        });
        setStatus({ text: "" });
      } catch (e) {
        if (req === detailReq.current) {
          setStatus({ text: `读取会话失败：${friendlyError(e)}`, error: true });
        }
      } finally {
        if (req === detailReq.current) {
          setDetailLoading(false);
          setOlderLoading(false);
        }
      }
    },
    [request],
  );

  useEffect(() => {
    void loadSessions();
  }, [loadSessions, reloadSignal]);

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    void loadDetail(selected);
  }, [selected, loadDetail, reloadSignal]);

  const modelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) if (s.model) set.add(s.model);
    return [...set];
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return sessions.filter((s) => {
      if (modelFilter && s.model !== modelFilter) return false;
      if (!needle) return true;
      return (
        s.preview.toLowerCase().includes(needle) ||
        s.model.toLowerCase().includes(needle) ||
        s.pools.some((p) => p.toLowerCase().includes(needle)) ||
        s.id.toLowerCase().includes(needle)
      );
    });
  }, [sessions, modelFilter, q]);

  const current = sessions.find((x) => x.id === selected) ?? null;

  const traceStats = useMemo(() => {
    if (!detail) return null;
    let cacheRead = 0;
    let input = 0;
    let output = 0;
    let costUsd = 0;
    let totalMs = 0;
    const tools: { ts: number | null; call: NonNullable<LlmLogMessage["tool_calls"]>[number] }[] = [];
    for (const m of detail.messages) {
      if (m.usage) {
        cacheRead += m.usage.cacheRead ?? 0;
        input += m.usage.input ?? 0;
        output += m.usage.output ?? 0;
        costUsd += m.usage.costUsd ?? 0;
      }
      if (m.duration_ms) totalMs += m.duration_ms;
      if (m.tool_calls?.length) {
        for (const call of m.tool_calls) tools.push({ ts: m.ts, call });
      }
    }
    const total = cacheRead + input + output;
    return { cacheRead, input, output, costUsd, totalMs, total, tools };
  }, [detail]);

  return (
    <div className="min-w-0">
      {status.text ? <StatusText text={status.text} error={status.error} /> : null}

      <div className="grid gap-3.5 min-[980px]:grid-cols-[320px_minmax(0,1fr)]">
        {/* Left Session List */}
        <aside className="flex max-h-[75vh] flex-col overflow-hidden rounded-[15px] border border-border bg-surface shadow-[var(--rb-shadow)]">
          <div className="flex flex-wrap gap-1.5 border-b border-border p-2.5">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索池、模型或关键词…"
              className="min-w-0 flex-1 rounded-[8px] border border-border bg-surface2 px-2.5 py-1.5 text-[12px] text-text outline-none focus:border-accent"
            />
            {modelOptions.length > 1 ? (
              <select
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                aria-label="按模型筛选"
                className="rounded-[8px] border border-border bg-surface2 px-2 py-1.5 text-[12px] text-text outline-none focus:border-accent"
              >
                <option value="">全部模型</option>
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          <div className="rb-thin-scroll flex-1 space-y-1 overflow-y-auto p-2">
            {!filteredSessions.length && !sessionsLoading ? (
              <Empty>没有匹配的模型会话日志。</Empty>
            ) : (
              filteredSessions.map((s) => {
                const active = s.id === selected;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSelected(s.id)}
                    className={cx(
                      "block w-full rounded-[10px] border px-3 py-2 text-left transition",
                      active
                        ? "border-accent/35 bg-surface2 shadow-[inset_2px_0_0_var(--rb-accent)]"
                        : "border-transparent hover:bg-surface2/70",
                    )}
                    aria-current={active ? "true" : undefined}
                  >
                    <div className="flex items-baseline justify-between gap-2 text-[11px] text-faint">
                      <span className="tabular-nums">{formatTs(s.updated_at)}</span>
                      <span>{num(s.messages)} 条</span>
                    </div>
                    <div className="mt-0.5 truncate text-[12.5px] font-medium text-text">
                      {s.preview || "（无用户消息）"}
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1 text-[10.5px] text-muted">
                      {s.model ? (
                        <span className="rounded border border-border bg-surface px-1.5 py-px font-mono">
                          {s.model}
                        </span>
                      ) : null}
                      {s.pools.map((p) => (
                        <span
                          key={p}
                          className="rounded border border-border bg-surface px-1.5 py-px font-mono text-faint"
                        >
                          {p}
                        </span>
                      ))}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Trace Inspector */}
        <section className="flex min-w-0 max-h-[75vh] flex-col overflow-hidden rounded-[15px] border border-border bg-surface shadow-[var(--rb-shadow)]">
          {!selected || !detail ? (
            <div className="p-6">
              <Empty>{detailLoading ? "读取中…" : "从左侧选择一个会话。"}</Empty>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13.5px] font-semibold text-text">
                      {current?.model || detail.model || "未知模型"}
                    </span>
                    <span className="rounded border border-border bg-surface2 px-1.5 py-0.5 font-mono text-[11px] text-faint">
                      {detail.id}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11.5px] text-faint">
                    <span>{num(detail.total)} 条消息</span>
                    <span>开始 {formatTs(detail.started_at)}</span>
                    {detail.pools.length ? <span>池 {detail.pools.join(" / ")}</span> : null}
                  </div>
                </div>
              </div>

              <div className="rb-thin-scroll flex-1 overflow-y-auto p-4">
                {traceStats && traceStats.total > 0 ? (
                  <div className="mb-3 rounded-[11px] border border-border bg-surface2/50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted">
                      <span>
                        已加载 Token <b className="text-text">{num(traceStats.total)}</b>
                      </span>
                      <span className="tabular-nums">
                        {traceStats.costUsd > 0 ? `${money(traceStats.costUsd)} · ` : ""}
                        {traceStats.totalMs > 0 ? `${num(traceStats.totalMs)}ms` : ""}
                      </span>
                    </div>
                    <div className="my-2 flex h-[6px] overflow-hidden rounded-full bg-surface3">
                      <span
                        className="bg-accent/35"
                        style={{ width: `${(traceStats.cacheRead / traceStats.total) * 100}%` }}
                      />
                      <span
                        className="bg-accent"
                        style={{ width: `${(traceStats.input / traceStats.total) * 100}%` }}
                      />
                      <span
                        className="bg-muted"
                        style={{ width: `${(traceStats.output / traceStats.total) * 100}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-faint tabular-nums">
                      <span>
                        缓存命中 <b className="text-text">{num(traceStats.cacheRead)}</b>
                      </span>
                      <span>
                        新增输入 <b className="text-text">{num(traceStats.input)}</b>
                      </span>
                      <span>
                        模型输出 <b className="text-text">{num(traceStats.output)}</b>
                      </span>
                    </div>
                  </div>
                ) : null}

                <div className="mb-3 flex items-center gap-1 border-b border-border pb-2">
                  {(
                    [
                      ["stream", `对话流 (${detail.messages.length})`],
                      ["tools", `工具调用 (${traceStats?.tools.length ?? 0})`],
                      ["raw", "原始 JSON"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setSubTab(id)}
                      className={cx(
                        "rounded-[7px] px-2.5 py-1 text-[12px] transition",
                        subTab === id
                          ? "bg-surface2 font-semibold text-text ring-1 ring-line-strong"
                          : "text-faint hover:bg-surface2/60 hover:text-muted",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {subTab === "stream" ? (
                  <div className="space-y-2">
                    {detail.next_before !== null ? (
                      <div className="text-center">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={olderLoading}
                          onClick={() =>
                            void loadDetail(detail.id, detail.next_before ?? undefined, true)
                          }
                        >
                          {olderLoading ? "加载中…" : "加载更早"}
                        </Button>
                      </div>
                    ) : null}
                    {!detail.messages.length ? (
                      <Empty>这个会话还没有消息。</Empty>
                    ) : (
                      detail.messages.map((m) => <MessageCard key={m.index} m={m} />)
                    )}
                  </div>
                ) : subTab === "tools" ? (
                  <div className="space-y-2">
                    {!traceStats?.tools.length ? (
                      <Empty>当前已加载消息中没有工具调用。</Empty>
                    ) : (
                      traceStats.tools.map((item, idx) => (
                        <div key={`${item.call.id ?? item.call.name}-${idx}`}>
                          <div className="mb-1 text-[11px] text-faint">
                            #{idx + 1} · {formatTs(item.ts)}
                          </div>
                          <ToolCallBlock call={item.call} />
                        </div>
                      ))
                    )}
                  </div>
                ) : (
                  <div>
                    <div className="mb-2 flex justify-end">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          void navigator.clipboard?.writeText(JSON.stringify(detail, null, 2));
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1800);
                        }}
                      >
                        {copied ? "已复制" : "复制 JSON"}
                      </Button>
                    </div>
                    <pre className="rb-thin-scroll max-h-[48vh] overflow-auto rounded-[10px] border border-border bg-surface2 p-3 font-mono text-[11.5px] leading-relaxed text-muted">
                      {JSON.stringify(detail, null, 2)}
                    </pre>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
