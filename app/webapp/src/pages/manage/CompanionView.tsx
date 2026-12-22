import { useCallback, useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  Card,
  CardHead,
  CardTitle,
  StatusText,
  inputBaseClass,
} from "../../components/ui.tsx";
import { useApi } from "../../lib/api-context.tsx";
import { friendlyError } from "../../lib/format.ts";
import { usePolling } from "../../lib/use-polling.ts";

interface Snapshot {
  now: number;
  zone: string;
  paused: boolean;
  updated: number;
  quietUntil: number;
  nextCheck: number;
  lastShadow: number;
  mood: Record<"joy" | "concern" | "caution", number>;
  topics: {
    seq: number;
    kind: string;
    allowed: boolean;
    earliest: number;
    expires: number;
    sourceAt: number | null;
    simulated: boolean;
  }[];
  attempts: { seq: number; reason: string; ts: number }[];
}
const moods = [
  [
    "joy",
    "喜悦",
    3,
    "bg-amber",
    "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0",
  ],
  ["concern", "挂念", 6, "bg-rose", "M12 21 3.7 12.6C-1 7.3 5.8.2 12 6.3 18.2.2 25 7.3 20.3 12.6Z"],
  ["caution", "克制", 2, "bg-accent", "M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z"],
] as const;
const reasons: Record<string, string> = {
  would_send: "模拟发出",
  reply_only: "只在用户回复时接续",
  no_evidence: "来源失效",
  busy: "正在处理消息或有未读",
  unbound: "私聊绑定或成员校验未通过",
  quiet: "安静时段、勿扰或克制较高",
  recent: "距上次交流不足 90 分钟",
  cap: "已达当日上限或间隔不足 18 小时",
  unanswered: "上次模拟后尚无新互动",
};

function Source({ seq }: { seq: number }) {
  const request = useApi();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  async function toggle() {
    if (text) {
      setText("");
      return;
    }
    setBusy(true);
    try {
      setText((await request<{ text: string }>("/v1/companion/source/" + seq)).text);
    } catch (e) {
      setText(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        aria-expanded={!!text}
        className="mt-2 cursor-pointer text-xs text-accent-ink hover:underline"
        disabled={busy}
        onClick={toggle}
      >
        {busy ? "读取中…" : text ? "收起来源" : "查看来源片段"}
      </button>
      {text && (
        <blockquote className="mt-2 whitespace-pre-wrap wrap-anywhere rounded-lg bg-surface2 px-3 py-2 text-sm">
          {text}
        </blockquote>
      )}
    </>
  );
}
export function CompanionView({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [seq, setSeq] = useState("");
  const [limit, setLimit] = useState(20);
  const version = useRef(0);
  const load = useCallback(async () => {
    const v = ++version.current;
    setLoading(true);
    try {
      const result = await request<Snapshot>("/v1/companion");
      if (v === version.current) {
        setData(result);
        setError("");
      }
    } catch (e) {
      if (v === version.current) {
        setData(null);
        setError(friendlyError(e));
      }
    } finally {
      if (v === version.current) setLoading(false);
    }
  }, [request]);
  useEffect(() => {
    void load();
    return () => {
      version.current++;
    };
  }, [load, reloadSignal]);
  usePolling(load, 15000);
  if (!data)
    return (
      <div>
        <StatusText text={error || "读取陪伴状态…"} error={!!error} />
        {error && <Button onClick={load}>重试</Button>}
      </div>
    );
  const fmt = new Intl.DateTimeFormat("zh-CN", {
    timeZone: data.zone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const time = (ts: number) => (ts ? fmt.format(ts) : "—");
  const rows = data.attempts.filter(
    (a) => (!filter || a.reason === filter) && (!seq || String(a.seq) === seq),
  );
  const count = data.attempts.filter((a) => a.reason === "would_send").length;
  return (
    <div className="space-y-3.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="info">Shadow</Badge>
        <span>仅模拟，不发送主动消息</span>
        {data.paused && <Badge variant="warn">已暂停</Badge>}
        <div className="ml-auto flex items-center gap-2 text-xs text-muted">
          <span title={data.zone}>更新于 {time(data.now).slice(-8)} · 每 15 秒刷新</span>
          <Button size="sm" variant="ghost" disabled={loading} onClick={load}>
            刷新
          </Button>
        </div>
      </div>
      <Card>
        <CardHead>
          <CardTitle>当前情绪</CardTitle>
          <span className="text-xs text-muted">
            {data.updated ? "上次互动 " + time(data.updated) : "等待首次互动"}
          </span>
        </CardHead>
        <div className="mt-4 grid gap-5 sm:grid-cols-3 sm:gap-7">
          {moods.map(([key, label, half, tone, path]) => {
            const value = data.mood[key] * 100;
            return (
              <div key={key}>
                <div className="flex items-center gap-2 font-medium">
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={
                      key === "joy" ? "text-amber" : key === "concern" ? "text-rose" : "text-accent-ink"
                    }
                  >
                    <path d={path} />
                  </svg>
                  {label}
                  <span className="ml-auto text-xl tabular-nums" title={String(data.mood[key])}>
                    {!data.updated ? "—" : value > 0 && value < 0.1 ? "<0.1%" : value.toFixed(1) + "%"}
                  </span>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface3">
                  <div
                    className={"h-full rounded-full transition-all " + tone}
                    style={{ width: value + "%" }}
                  />
                </div>
                <div className="mt-2 text-xs text-muted">半衰期 {half} 小时</div>
              </div>
            );
          })}
        </div>
      </Card>
      <div className="grid items-stretch gap-3.5 lg:grid-cols-[1.6fr_1fr]">
        <Card className="min-w-0">
          <CardHead>
            <CardTitle>当前牵挂</CardTitle>
            <Badge>{data.topics.length} / 3</Badge>
          </CardHead>
          {data.topics.length === 0 ? (
            <div className="grid min-h-28 place-content-center text-center">
              <p className="font-medium">暂时没有未完话题</p>
              <p className="mt-1.5 text-xs text-muted">有后续的事会保留 48 小时，解决后移除。</p>
            </div>
          ) : (
            data.topics.map((t) => (
              <div key={t.seq} className="mt-3 border-t border-border pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">
                    {t.kind === "care" ? "关心" : "跟进"} · #{t.seq}
                  </span>
                  <Badge variant={t.simulated ? "done" : t.allowed ? "info" : "default"}>
                    {!t.sourceAt
                      ? "来源失效"
                      : t.simulated
                        ? "已模拟"
                        : !t.allowed
                          ? "只接续"
                          : t.earliest > data.now
                            ? "等待时机"
                            : "待评估"}
                  </Badge>
                  <span className="ml-auto text-xs text-muted">{t.sourceAt && time(t.sourceAt)}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  {t.allowed && <span>最早评估 {time(t.earliest)}</span>}
                  <span>到期 {time(t.expires)}</span>
                </div>
                {t.sourceAt && <Source seq={t.seq} />}
              </div>
            ))
          )}
        </Card>
        <Card>
          <CardHead>
            <CardTitle>主动行为检查</CardTitle>
            <span className="text-xs text-muted">{data.zone}</span>
          </CardHead>
          <dl className="mt-3 space-y-2.5 text-[13px]">
            {[
              [
                "下次检查",
                data.paused ? "暂停中" : data.nextCheck <= data.now ? "等待调度" : time(data.nextCheck),
              ],
              ["上次模拟发出", data.lastShadow ? time(data.lastShadow) : "暂无"],
              ["临时勿扰", data.quietUntil > data.now ? "至 " + time(data.quietUntil) : "未开启"],
              ["评估时段", "10:00 – 21:30"],
              ["频率限制", "每天 1 次，间隔至少 18 小时"],
            ].map(([k, v]) => (
              <div key={k} className="flex flex-wrap justify-between gap-x-3">
                <dt className="text-muted">{k}</dt>
                <dd className="tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>Shadow 决策记录</CardTitle>
            <p className="mt-1 text-xs text-muted">
              近 14 天共 {data.attempts.length} 条，模拟发出 {count} 次。同一话题的相同原因只记首次。
            </p>
          </div>
          <div className="flex max-w-full flex-wrap gap-2">
            <select
              aria-label="筛选决策"
              className={inputBaseClass + " max-w-44 px-2 py-1.5 text-xs"}
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setLimit(20);
              }}
            >
              <option value="">全部决策</option>
              {Object.entries(reasons).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            <input
              aria-label="来源序号"
              className={inputBaseClass + " max-w-24 px-2 py-1.5 text-xs"}
              placeholder="来源序号"
              inputMode="numeric"
              value={seq}
              onChange={(e) => {
                setSeq(e.target.value.replace(/\D/g, ""));
                setLimit(20);
              }}
            />
          </div>
        </div>
        {rows.length === 0 ? (
          <p className="mt-4 border-t border-border py-6 text-center text-sm text-muted">
            {filter || seq
              ? "没有符合筛选条件的记录"
              : "暂无决策记录。候选话题进入评估后，结果会显示在这里。"}
          </p>
        ) : (
          <div className="mt-4 divide-y divide-border border-t border-border">
            {rows.slice(0, limit).map((a) => (
              <div
                key={a.seq + ":" + a.reason}
                className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-3 text-[13px]"
              >
                <span className="tabular-nums text-muted">{time(a.ts)}</span>
                <button
                  title="筛选此话题"
                  className="cursor-pointer font-mono text-accent-ink hover:underline"
                  onClick={() => {
                    setSeq(String(a.seq));
                    setFilter("");
                    setLimit(20);
                  }}
                >
                  #{a.seq}
                </button>
                <Badge variant={a.reason === "would_send" ? "done" : "default"}>
                  {a.reason === "would_send" ? "模拟发出" : "跳过"}
                </Badge>
                <span>
                  {a.reason === "would_send" ? "符合主动联系条件" : (reasons[a.reason] ?? a.reason)}
                </span>
                <code className="ml-auto text-xs text-muted">{a.reason}</code>
              </div>
            ))}
          </div>
        )}
        {rows.length > limit && (
          <Button size="sm" variant="ghost" onClick={() => setLimit((n) => n + 20)}>
            加载更多（剩余 {rows.length - limit} 条）
          </Button>
        )}
      </Card>
    </div>
  );
}
