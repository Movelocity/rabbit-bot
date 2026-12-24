import { useCallback, useEffect, useMemo, useState } from "react";
import { useApi } from "../lib/api-context.tsx";
import { usePolling } from "../lib/use-polling.ts";
import { useRoute } from "../lib/use-route.tsx";
import { cx } from "../lib/cx.ts";
import { formatTs, friendlyError, num, platformLabel } from "../lib/format.ts";
import type {
  AdapterStatusResponse,
  Approval,
  LimitStatus,
  Schedule,
  SchedulerStatus,
  TaskView,
  UsageStats,
  WakeLogView,
} from "../lib/types.ts";
import { StatusText } from "../components/ui.tsx";

const TASK_STATE: Record<TaskView["status"], { label: string; tone: string; path: string }> = {
  pending_approval: { label: "待审批", tone: "bg-amber-soft text-amber", path: "M4 2h10v14H4z M6.5 9l2 2 3-4" },
  pending: { label: "排队中", tone: "bg-surface2 text-muted", path: "M3 3h12M3 9h9M3 15h6" },
  running: { label: "执行中", tone: "bg-accent-soft text-accent", path: "M5 3l9 6-9 6z" },
  blocked: { label: "已阻塞", tone: "bg-amber-soft text-amber", path: "M6 4v10M12 4v10" },
  done: { label: "已完成", tone: "bg-ok-soft text-ok", path: "M3 9l4 4 8-8" },
  failed: { label: "失败", tone: "bg-rose-soft text-rose", path: "M4 4l10 10M14 4 4 14" },
  cancelled: { label: "已取消", tone: "bg-surface2 text-muted", path: "M3 9h12" },
};

interface OverviewData {
  tasks: TaskView[];
  approvals: Approval[];
  limits: LimitStatus;
  usage: UsageStats;
  adapters: AdapterStatusResponse;
  scheduler: SchedulerStatus;
  wakes: WakeLogView[];
  schedules: Schedule[];
}

function shortTime(ms: number | null | undefined, local?: string | null): string {
  if (local && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(local)) return local.slice(11, 16);
  if (!ms) return "—";
  const d = new Date(Number(ms));
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtTokens(value: number): string {
  const n = Number(value) || 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtCny(value: number): string {
  return `¥${(Number(value) || 0).toFixed(2)}`;
}

function remainText(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) return "已过期";
  const minutes = Math.ceil(ms / 60_000);
  return minutes <= 1 ? "<1m" : `${minutes}m`;
}

export function OverviewPage({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const { navigate } = useRoute();
  const [data, setData] = useState<OverviewData | null>(null);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: "" });
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<number | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setStatus({ text: "加载中…" });
      const now = Date.now();
      const from = now - 6 * 86400e3;
      try {
        const [tasks, approvals, limits, usage, adapters, scheduler, wakes, schedules] =
          await Promise.all([
            request<TaskView[]>("/v1/tasks"),
            request<Approval[]>("/v1/approvals"),
            request<LimitStatus>("/v1/limits"),
            request<UsageStats>(`/v1/usage?bucket=day&from=${from}&to=${now}`),
            request<AdapterStatusResponse>("/v1/adapters/status"),
            request<SchedulerStatus>("/v1/scheduler/status"),
            request<WakeLogView[]>("/v1/wakes?limit=20"),
            request<Schedule[]>("/v1/schedules").catch(() => [] as Schedule[]),
          ]);
        setData({ tasks, approvals, limits, usage, adapters, scheduler, wakes, schedules });
        setStatus({ text: "" });
      } catch (e) {
        if (!silent) setStatus({ text: `加载失败：${friendlyError(e)}`, error: true });
      }
    },
    [request],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (reloadSignal === 0) return;
    void load(false);
  }, [reloadSignal, load]);

  usePolling(() => load(true), 10_000);

  const decideApproval = async (id: number, decision: "approved" | "rejected") => {
    setDecidingId(id);
    try {
      await request(`/v1/approvals/${id}/decide`, {
        method: "POST",
        body: { decision, by: "web" },
      });
      await load(true);
    } catch (e) {
      setStatus({ text: `裁决失败：${friendlyError(e)}`, error: true });
    } finally {
      setDecidingId(null);
    }
  };

  const now = Date.now();
  const tasks = data?.tasks ?? [];
  const inFlightCount = tasks.filter(
    (t) => t.status === "running" || t.status === "pending" || t.status === "blocked",
  ).length;

  const pendingApprovals = useMemo(
    () =>
      (data?.approvals ?? [])
        .filter((a) => a.status === "pending")
        .sort((a, b) => a.expires_at - b.expires_at),
    [data],
  );

  const recentTasks = useMemo(
    () =>
      [...tasks]
        .sort((a, b) => {
          const rank = (s: string) =>
            s === "running" ? 0 : s === "pending_approval" ? 1 : s === "blocked" ? 2 : s === "pending" ? 3 : 4;
          return rank(a.status) - rank(b.status) || b.updated_at - a.updated_at;
        })
        .slice(0, 8),
    [tasks],
  );

  const nowItems = useMemo(() => {
    const out: { text: string; meta: string; time?: string; active?: boolean }[] = [];
    for (const adapter of data?.adapters.adapters ?? []) {
      const name = platformLabel(adapter.platform);
      if (adapter.state === "reconnecting" || adapter.state === "stopped") {
        out.push({
          text: `${name} ${adapter.state === "reconnecting" ? "正在重连" : "已停止"}`,
          meta: adapter.last_error || "连接异常",
        });
      }
      if (adapter.last_gap && adapter.last_gap.missed > 0) {
        out.push({
          text: `${name} 断线漏收 ${adapter.last_gap.missed} 条消息`,
          meta: adapter.last_gap.checked_at ? formatTs(adapter.last_gap.checked_at) : "待核对",
        });
      }
    }
    for (const w of (data?.wakes ?? []).slice(0, 4)) {
      if (out.length >= 3) break;
      const poolName = w.pools[0] || "会话";
      const summary = w.read[0]?.text
        ? w.read[0].text.replace(/\s+/g, " ").slice(0, 32)
        : `唤醒 · ${w.outcome}`;
      out.push({
        text: summary,
        meta: poolName,
        time: shortTime(Date.parse(w.ts)),
        active: out.length === 0,
      });
    }
    if (!out.length) {
      out.push({ text: "暂无最近唤醒活动", meta: "调度器待命中" });
    }
    return out.slice(0, 3);
  }, [data]);

  const activeSchedules = useMemo(
    () => (data?.schedules ?? []).filter((s) => s.status === "active").slice(0, 4),
    [data],
  );

  if (!data) {
    return (
      <div className="mx-auto max-w-[1180px] p-6">
        <StatusText text={status.text || "加载中…"} error={status.error} />
      </div>
    );
  }

  const tokenUsed = data.limits.today.tokens;
  const tokenLimit = data.limits.dailyTokens > 0 ? data.limits.dailyTokens : 0;
  const tokenPct = tokenLimit > 0 ? Math.min(100, (tokenUsed / tokenLimit) * 100) : 0;
  const hitRatePct = Math.round((Number(data.usage.summary.hitRate) || 0) * 1000) / 10;

  const feishuAdapter = data.adapters.adapters.find((a) => a.platform === "feishu");
  const matrixAdapter = data.adapters.adapters.find((a) => a.platform === "matrix");

  return (
    <div className="h-full overflow-y-auto max-[1000px]:overflow-y-auto">
      <div className="mx-auto grid h-full max-w-[1180px] grid-cols-[minmax(0,1fr)_316px] items-stretch gap-4 p-5 max-[1000px]:h-auto max-[1000px]:grid-cols-1 max-[1000px]:p-3">
        {/* Left Main Stream Card */}
        <section className="flex min-h-0 flex-col overflow-hidden rounded-[16px] border border-border bg-surface px-5 pt-5 max-sm:px-3 max-sm:pt-3 shadow-[var(--rb-inset),var(--rb-shadow)] max-[1000px]:overflow-visible">
          {status.error ? <StatusText text={status.text} error /> : null}

          <div className="mb-1 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-4">
            <h1 className="rb-display m-0 text-[22px] font-semibold leading-[1.15]">今日</h1>
            <div className="flex items-center gap-2">
              <span className="flex items-baseline gap-1.5 rounded-[9px] border border-border bg-surface2 px-2.5 py-1 text-[12.5px] text-faint">
                <b className="text-[13.5px] font-semibold tabular-nums text-text">{num(inFlightCount)}</b>
                在途
              </span>
              <span
                className={cx(
                  "flex items-baseline gap-1.5 rounded-[9px] border px-2.5 py-1 text-[12.5px]",
                  pendingApprovals.length
                    ? "border-amber/30 bg-amber-soft text-amber"
                    : "border-border bg-surface2 text-faint",
                )}
              >
                <b className="text-[13.5px] font-semibold tabular-nums">{num(pendingApprovals.length)}</b>
                待决
              </span>
            </div>
          </div>

          <div className="rb-thin-scroll -mx-2.5 flex-1 overflow-y-auto px-2.5">
            {pendingApprovals.length === 0 && recentTasks.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-faint">
                暂无待决或近期任务。
              </div>
            ) : (
              <ul className="mt-2 list-none space-y-0.5 p-0">
                {pendingApprovals.map((appr) => {
                  const k = `appr-${appr.id}`;
                  const isOpen = expandedKey === k;
                  return (
                    <li
                      key={k}
                      className={cx(
                        "rounded-[12px] transition-colors hover:bg-surface2",
                        isOpen && "bg-surface2",
                      )}
                    >
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setExpandedKey(isOpen ? null : k)}
                        className="grid w-full grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-3 rounded-[12px] px-2 py-2.5 text-left max-sm:gap-2 max-sm:px-1"
                      >
                        <span className="relative grid size-[34px] place-items-center rounded-[11px] border border-amber/30 bg-amber-soft text-amber">
                          <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="size-4">
                            <path d="M9 2.5l6 2.2v4.6c0 3.4-2.6 5.4-6 6.2-3.4-.8-6-2.8-6-6.2V4.7z" />
                            <path d="M6.6 9l1.8 1.8 3.2-3.4" />
                          </svg>
                          <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full border-2 border-surface bg-amber" />
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-[14.5px] font-medium text-text">
                            {appr.action || `审批 #${appr.id}`}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-faint">
                            <span className="rounded-[6px] bg-amber-soft px-1.5 py-px text-[11px] font-semibold text-amber">
                              待决
                            </span>
                            <span>{appr.task_id ? `task #${appr.task_id}` : "本机闸门"}</span>
                            <span>·</span>
                            <span>{remainText(appr.expires_at, now)}后过期</span>
                          </span>
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="text-[12px] tabular-nums text-faint">
                            {shortTime(appr.created_at, appr.created_at_local)}
                          </span>
                          <svg
                            viewBox="0 0 14 14"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className={cx(
                              "size-3.5 text-faint transition-transform",
                              isOpen && "rotate-90 text-text",
                            )}
                          >
                            <path d="M5 3l4 4-4 4" />
                          </svg>
                        </span>
                      </button>

                      {isOpen ? (
                        <div className="mx-3 mb-3 ml-[58px] rounded-[12px] border border-line-strong bg-surface p-3.5 shadow-xs max-sm:ml-3">
                          <dl className="grid gap-2 text-[13px]">
                            {appr.why ? (
                              <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-3">
                                <dt className="text-[11.5px] text-faint">原因</dt>
                                <dd className="text-muted wrap-anywhere">{appr.why}</dd>
                              </div>
                            ) : null}
                            {appr.detail ? (
                              <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-3">
                                <dt className="text-[11.5px] text-faint">载荷</dt>
                                <dd className="font-mono text-[12px] text-text wrap-anywhere">
                                  {appr.detail}
                                </dd>
                              </div>
                            ) : null}
                          </dl>
                          <div className="mt-3 flex items-center justify-end gap-2 border-t border-border pt-3">
                            <button
                              type="button"
                              onClick={() =>
                                navigate({ tab: "settings", view: "approvals", id: appr.id })
                              }
                              className="mr-auto text-[12px] text-faint hover:text-text"
                            >
                              完整详情 →
                            </button>
                            <button
                              type="button"
                              disabled={decidingId === appr.id}
                              onClick={() => void decideApproval(appr.id, "rejected")}
                              className="rounded-[9px] px-3.5 py-2 text-[13px] font-medium text-muted transition hover:bg-rose-soft hover:text-rose disabled:opacity-50"
                            >
                              驳回
                            </button>
                            <button
                              type="button"
                              disabled={decidingId === appr.id}
                              onClick={() => void decideApproval(appr.id, "approved")}
                              className="rounded-[9px] bg-text px-4 py-2 text-[13px] font-medium text-bg transition hover:opacity-85 disabled:opacity-50"
                            >
                              {decidingId === appr.id ? "处理中…" : "批准"}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}

                {recentTasks.map((task) => {
                  const k = `task-${task.id}`;
                  const isOpen = expandedKey === k;
                  const state = TASK_STATE[task.status] ?? { label: task.status, tone: "bg-surface2 text-muted", path: "M3 9h12" };
                  const isDone = task.status === "done";
                  return (
                    <li
                      key={k}
                      className={cx(
                        "rounded-[12px] transition-colors hover:bg-surface2",
                        isOpen && "bg-surface2",
                      )}
                    >
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setExpandedKey(isOpen ? null : k)}
                        className="grid w-full grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-3 rounded-[12px] px-2 py-2.5 text-left max-sm:gap-2 max-sm:px-1"
                      >
                        <span className={cx("grid size-[34px] place-items-center rounded-[11px]", state.tone)}>
                          <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="size-4">
                            <path d={state.path} />
                          </svg>
                        </span>
                        <span className="min-w-0">
                          <span
                            className={cx(
                              "block truncate text-[14.5px]",
                              isDone ? "font-normal text-muted" : "font-medium text-text",
                            )}
                          >
                            {task.name || task.goal}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-faint">
                            <span className={cx("rounded-md px-1.5 py-px text-[11px] font-medium", state.tone)}>
                              {state.label}
                            </span>
                            <span className="font-mono text-[11px]">#{task.id}</span>
                            <span>·</span>
                            <span>{task.executor || "opencode"}</span>
                            {task.stage ? <span>· {task.stage}</span> : null}
                          </span>
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="text-[12px] tabular-nums text-faint">
                            {shortTime(task.updated_at, task.updated_at_local)}
                          </span>
                          <svg
                            viewBox="0 0 14 14"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className={cx(
                              "size-3.5 text-faint transition-transform",
                              isOpen && "rotate-90 text-text",
                            )}
                          >
                            <path d="M5 3l4 4-4 4" />
                          </svg>
                        </span>
                      </button>

                      {isOpen ? (
                        <div className="mx-3 mb-3 ml-[58px] rounded-[12px] border border-line-strong bg-surface p-3.5 shadow-xs max-sm:ml-3">
                          <dl className="grid gap-2 text-[13px]">
                            <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-3">
                              <dt className="text-[11.5px] text-faint">目标</dt>
                              <dd className="text-muted wrap-anywhere">{task.goal}</dd>
                            </div>
                            {task.deliverable ? (
                              <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-3">
                                <dt className="text-[11.5px] text-faint">交付</dt>
                                <dd className="text-muted wrap-anywhere">{task.deliverable}</dd>
                              </div>
                            ) : null}
                            {task.result ? (
                              <div className="grid grid-cols-[56px_minmax(0,1fr)] gap-3">
                                <dt className="text-[11.5px] text-faint">结果</dt>
                                <dd className="text-muted wrap-anywhere">{task.result}</dd>
                              </div>
                            ) : null}
                          </dl>
                          <div className="mt-3 flex justify-end border-t border-border pt-3">
                            <button
                              type="button"
                              onClick={() =>
                                navigate({ tab: "work", view: "tasks", task: task.id })
                              }
                              className="rounded-[9px] border border-line-strong bg-surface px-3 py-1.5 text-[12.5px] font-medium text-text transition hover:bg-surface2"
                            >
                              在工作台打开 →
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Bottom Schedule Bar */}
          <div className="mt-1 flex flex-none flex-wrap items-center gap-3 border-t border-border py-3.5">
            <span className="text-[13px] font-semibold text-text">
              日程
            </span>
            <div className="flex flex-wrap gap-2">
              {activeSchedules.length ? (
                activeSchedules.map((s, idx) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => navigate({ tab: "settings", view: "schedules" })}
                    className={cx(
                      "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] transition hover:-translate-y-px",
                      idx === 0
                        ? "border-accent/30 bg-accent-soft text-accent"
                        : "border-border bg-surface2 text-muted hover:border-line-strong",
                    )}
                  >
                    <span
                      className={cx(
                        "size-1.5 rounded-full",
                        idx === 0 ? "bg-accent" : "bg-faint",
                      )}
                    />
                    <span className="font-medium">{s.title || s.content.slice(0, 14)}</span>
                    {s.next_at_local ? (
                      <span className="text-[11px] tabular-nums opacity-75">
                        {s.next_at_local.slice(11, 16)}
                      </span>
                    ) : null}
                  </button>
                ))
              ) : (
                <button
                  type="button"
                  onClick={() => navigate({ tab: "settings", view: "schedules" })}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface2 px-2.5 py-1 text-[12px] text-muted"
                >
                  <span className="size-1.5 rounded-full bg-ok" />
                  管理定时日程 →
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Right Sidebar */}
        <aside className="rb-thin-scroll flex min-h-0 flex-col gap-3.5 overflow-y-auto max-[1000px]:overflow-visible">
          {/* 1. Pending Approvals Card */}
          <div className="rounded-[16px] border border-border bg-surface p-4 shadow-[var(--rb-inset),var(--rb-shadow)]">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-[13px] font-semibold">
                <span className={cx("size-2 rounded-full", pendingApprovals.length ? "bg-amber" : "bg-ok")} />
                待决审批
                <span className="tabular-nums text-muted">{num(pendingApprovals.length)}</span>
              </h2>
              <button
                type="button"
                onClick={() =>
                  navigate({
                    tab: "settings",
                    view: pendingApprovals.length ? "approvals" : "reads",
                  })
                }
                className={cx(
                  "rounded-lg px-2 py-1 text-xs font-medium transition",
                  pendingApprovals.length
                    ? "bg-text text-bg hover:opacity-85"
                    : "border border-border bg-surface2 text-muted hover:text-text",
                )}
              >
                {pendingApprovals.length ? "审批台 →" : "白名单与记录 →"}
              </button>
            </div>
          </div>

          {/* 2. Now / Recent Wakes Card */}
          <div className="rounded-[16px] border border-border bg-surface p-4 shadow-[var(--rb-inset),var(--rb-shadow)]">
            <div className="mb-2.5 text-[13px] font-semibold text-text">
              此刻
            </div>
            <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
              {nowItems.map((item, idx) => (
                <li key={idx} className="flex items-start gap-2.5">
                  <span
                    className={cx(
                      "mt-1.5 size-1.5 flex-none rounded-full",
                      item.active
                        ? "bg-accent shadow-[0_0_0_3px_var(--rb-accent-soft)]"
                        : "bg-faint shadow-[0_0_0_3px_var(--rb-surface-2)]",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <p title={item.text} className="m-0 truncate text-[13px] leading-snug text-muted">{item.text}</p>
                    <div className="mt-1 flex items-center gap-2 text-[12px] text-faint">
                      <span className={item.time ? "truncate" : "wrap-anywhere"} title={item.meta}>{item.meta}</span>
                      {item.time && <span className="ml-auto shrink-0 tabular-nums">{item.time}</span>}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          {/* 3. Usage & System Card */}
          <div className="rounded-[16px] border border-border bg-surface p-4 shadow-[var(--rb-inset),var(--rb-shadow)]">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-[13px] font-semibold text-text">
                用量
              </span>
              <button
                type="button"
                onClick={() => navigate({ tab: "obs", view: "usage" })}
                className="text-[12px] font-medium text-accent hover:underline"
              >
                账单与日志 →
              </button>
            </div>

            <div className="mb-3 flex flex-col gap-2.5 border-b border-border pb-3">
              <div>
                <div className="flex justify-between text-[12px] text-faint">
                  <span>今日 token ({fmtCny(data.limits.today.cost_cny)})</span>
                  <b className="font-semibold tabular-nums text-text">
                    {fmtTokens(tokenUsed)}
                    {tokenLimit > 0 ? ` / ${fmtTokens(tokenLimit)}` : ""}
                  </b>
                </div>
                <div className="mt-1.5 h-[5px] overflow-hidden rounded-full bg-surface2">
                  <div
                    className="h-full rounded-full bg-accent transition-all"
                    style={{ width: `${tokenLimit > 0 ? tokenPct : Math.min(100, tokenUsed > 0 ? 45 : 0)}%` }}
                  />
                </div>
              </div>

              <div>
                <div className="flex justify-between text-[12px] text-faint">
                  <span>Prompt 缓存命中</span>
                  <b className="font-semibold tabular-nums text-text">{hitRatePct}%</b>
                </div>
                <div className="mt-1.5 h-[5px] overflow-hidden rounded-full bg-surface2">
                  <div
                    className="h-full rounded-full bg-faint transition-all"
                    style={{ width: `${Math.min(100, hitRatePct)}%` }}
                  />
                </div>
              </div>
            </div>

            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-[13px]">
              <li className="flex items-center justify-between">
                <span className="text-faint">调度器</span>
                <span className="flex items-center gap-1.5 text-muted">
                  <i
                    className={cx(
                      "size-1.5 rounded-full",
                      data.scheduler.paused ? "bg-amber" : "bg-ok",
                    )}
                  />
                  {data.scheduler.paused ? "已暂停" : "运行中"}
                </span>
              </li>
              <li className="flex items-center justify-between">
                <span className="text-faint">飞书机器人</span>
                <span className="flex items-center gap-1.5 text-muted">
                  <i
                    className={cx(
                      "size-1.5 rounded-full",
                      feishuAdapter?.state === "connected"
                        ? "bg-ok"
                        : feishuAdapter
                          ? "bg-amber"
                          : "bg-faint",
                    )}
                  />
                  {feishuAdapter?.state === "connected"
                    ? "已连接"
                    : feishuAdapter
                      ? feishuAdapter.state
                      : "未启用"}
                </span>
              </li>
              <li className="flex items-center justify-between">
                <span className="text-faint">Matrix</span>
                <span className="flex items-center gap-1.5 text-muted">
                  <i
                    className={cx(
                      "size-1.5 rounded-full",
                      matrixAdapter?.state === "connected" ? "bg-ok" : "bg-faint",
                    )}
                  />
                  {matrixAdapter ? ({ connected: "已连接", connecting: "连接中", reconnecting: "重连中", stopped: "已停止" })[matrixAdapter.state] : "未连接"}
                </span>
              </li>
            </ul>

            <div className="mt-3 flex items-center justify-between border-t border-border pt-2.5 text-[11.5px]">
              <button
                type="button"
                onClick={() => navigate({ tab: "obs", view: "logs" })}
                className="font-medium text-muted hover:text-accent"
              >
                模型日志 →
              </button>
              <button
                type="button"
                onClick={() => navigate({ tab: "settings", view: "models" })}
                className="font-medium text-muted hover:text-accent"
              >
                切换模型
              </button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
