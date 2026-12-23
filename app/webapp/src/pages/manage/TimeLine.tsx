import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { Badge, Button, Card, CardHead, CardTitle, inputClass } from "../../components/ui.tsx";
import { useApi } from "../../lib/api-context.tsx";
import { friendlyError } from "../../lib/format.ts";
type Entry = {
  id: number;
  title: string;
  kind: string;
  annual: boolean;
  muted: boolean;
  start: string;
  end: string;
  day: string;
  until: string;
  seq: number | null;
  reason: string | null;
};
export type Calendar = { today: string; year: number; items: Entry[] };
const kinds = ["生活", "纪念日", "我们", "约定"];
const path = "/v1/companion/calendar";
export function TimeLine({
  current,
  load,
  Source,
  reasons,
}: {
  current: Calendar;
  load: () => Promise<void>;
  Source: React.ComponentType<{ seq: number }>;
  reasons: Record<string, string>;
}) {
  const request = useApi();
  const [year, setYear] = useState<number>();
  const [data, setData] = useState<Calendar | undefined>(current);
  const focusDay = useRef<string | undefined>(undefined);
  const [filter, setFilter] = useState("全部");
  const [draft, edit] = useState<Entry>();
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, refresh] = useState(0);
  const rail = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const revision = useRef(0);
  useEffect(() => {
    const v = ++revision.current;
    if (!year || year === current.year) {
      setData(current);
      return;
    }
    request<Calendar>(path + (year ? "?year=" + year : ""))
      .then((res) => {
        if (v === revision.current) {
          setData(res);
          fail("");
        }
      })
      .catch((e) => {
        if (v === revision.current) {
          setData(undefined);
          edit(undefined);
          fail(friendlyError(e));
        }
      });
    return () => {
      revision.current++;
    };
  }, [current, year, reload, request]);
  useLayoutEffect(() => {
    const target =
      rail.current?.querySelector<HTMLElement>('[data-day="' + focusDay.current + '"]') ?? anchor.current;
    if (rail.current) rail.current.scrollTop = target ? target.offsetTop - 88 : 0;
  }, [data?.year, data?.today, filter, reload]);
  async function save(e: Entry, remove = false) {
    if (remove && !window.confirm("删除「" + e.title + "」" + (e.annual ? "及其每年的记录" : "") + "？"))
      return;
    setBusy(true);
    fail("");
    try {
      await request(path + (e.id ? "/" + e.id : ""), {
        method: remove ? "DELETE" : e.id ? "PUT" : "POST",
        body: remove ? undefined : e,
      });
      await load();
      if (!remove) {
        const day = e.annual && e.start <= e.day && e.start.slice(4) === e.day.slice(4) ? e.day : e.start;
        focusDay.current = day;
        setYear(+day.slice(0, 4));
        setFilter("全部");
      }
      edit(undefined);
      refresh((n) => n + 1);
    } catch (err) {
      fail(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }
  if (!data) return <Card>{error || "正在读取时光…"}</Card>;
  const { today, items } = data;
  const y = data.year;
  const groups = new Map<string, Entry[]>();
  if (+today.slice(0, 4) === y) groups.set(today, []);
  for (const item of items) {
    if (filter !== "全部" && item.kind !== filter) continue;
    const key =
      item.day <= today && item.until >= today ? today : item.day < y + "-01-01" ? y + "-01-01" : item.day;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  const defaultDay = y === current.year ? today : y + "-01-01";
  const blank = {
    id: 0,
    title: "",
    kind: kinds.includes(filter) ? filter : "生活",
    day: defaultDay,
    start: defaultDay,
    end: defaultDay,
    until: defaultDay,
    annual: filter === "纪念日",
    muted: false,
    seq: null,
    reason: null,
  };
  return (
    <Card className="min-w-0">
      <CardHead>
        <CardTitle>时光</CardTitle>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            aria-label="上一年"
            disabled={y <= 1900}
            onClick={() => setYear(y - 1)}
          >
            ‹
          </Button>
          <select
            aria-label="浏览年份"
            className="bg-surface text-sm"
            value={y}
            onChange={(e) => setYear(+e.target.value)}
          >
            {Array.from({ length: 300 }, (_, i) => (
              <option key={i} value={1900 + i}>
                {1900 + i} 年
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="ghost"
            aria-label="下一年"
            disabled={y >= 2199}
            onClick={() => setYear(y + 1)}
          >
            ›
          </Button>
          <Button
            size="sm"
            onClick={() => {
              focusDay.current = undefined;
              setYear(undefined);
              refresh((n) => n + 1);
            }}
          >
            今天
          </Button>
          <Button size="sm" variant="primary" onClick={() => edit(blank)}>
            ＋ 记录
          </Button>
        </div>
      </CardHead>
      <div className="my-3 flex flex-wrap gap-1">
        {["全部", ...kinds, "节日"].map((k) => (
          <button
            key={k}
            aria-pressed={filter === k}
            onClick={() => setFilter(k)}
            className="cursor-pointer rounded-full px-3 py-1 text-xs text-muted hover:bg-surface2 aria-pressed:bg-surface2 aria-pressed:font-semibold aria-pressed:text-accent-ink"
          >
            {k}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-rose">
          {error}
        </p>
      )}
      {draft && (
        <form
          className="mb-4 space-y-3 rounded-xl bg-surface2 p-3"
          onSubmit={(ev) => {
            ev.preventDefault();
            void save(draft);
          }}
        >
          <div className="flex gap-2">
            <input
              autoFocus
              required
              maxLength={100}
              className={inputClass + " min-w-0 flex-1"}
              aria-label="事件标题"
              placeholder="想记住什么？"
              value={draft.title}
              onChange={(e) => edit({ ...draft, title: e.target.value })}
            />
            <select
              aria-label="事件类别"
              className={inputClass + " w-auto!"}
              value={draft.kind}
              onChange={(e) =>
                edit({
                  ...draft,
                  kind: e.target.value,
                  annual: e.target.value === "纪念日",
                  end: e.target.value === "纪念日" ? draft.start : draft.end,
                })
              }
            >
              {kinds.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label>
              日期
              <input
                required
                type="date"
                min="1900-01-01"
                max="2199-12-31"
                className={inputClass}
                value={draft.start}
                onChange={(e) => {
                  const start = e.target.value;
                  edit({
                    ...draft,
                    start,
                    end: draft.annual || draft.start === draft.end || start > draft.end ? start : draft.end,
                  });
                }}
              />
            </label>
            {!draft.annual && (
              <label>
                结束日期
                <input
                  required
                  type="date"
                  min={draft.start}
                  max="2199-12-31"
                  className={inputClass}
                  value={draft.end}
                  onChange={(e) => edit({ ...draft, end: e.target.value })}
                />
              </label>
            )}
            <label>
              <input
                type="checkbox"
                checked={draft.annual}
                onChange={(e) => edit({ ...draft, annual: e.target.checked, end: draft.start })}
              />{" "}
              每年公历重复
            </label>
            <label>
              <input
                type="checkbox"
                checked={draft.muted}
                onChange={(e) => edit({ ...draft, muted: e.target.checked })}
              />{" "}
              仅记录，不提起
            </label>
          </div>
          {draft.seq && <Source key={draft.seq} seq={draft.seq} />}
          <div className="flex gap-2">
            {!!draft.id && (
              <Button size="sm" variant="danger" disabled={busy} onClick={() => save(draft, true)}>
                删除
              </Button>
            )}
            <Button
              className="ml-auto"
              size="sm"
              disabled={busy}
              onClick={() => {
                edit(undefined);
                fail("");
              }}
            >
              取消
            </Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || !draft.title.trim()}>
              保存
            </Button>
          </div>
        </form>
      )}
      <div ref={rail} className="relative max-h-80 overflow-y-auto overscroll-contain">
        {Array.from(groups.keys())
          .sort()
          .map((day) => {
            const distance = (Date.parse(day) - Date.parse(today)) / 86400000;
            return (
              <div key={day} data-day={day} ref={day === today ? anchor : null} className="flex gap-3">
                <div
                  className={
                    "w-20 shrink-0 py-3 text-right text-xs tabular-nums " +
                    (distance ? "text-muted" : "font-semibold text-accent-ink")
                  }
                >
                  {day.slice(5).replace("-", "/")} 周{"日一二三四五六"[new Date(day).getUTCDay()]}
                  <div className="mt-1">
                    {distance === 0 ? "今天" : distance < 0 ? -distance + " 天前" : "还有 " + distance + " 天"}
                  </div>
                </div>
                <div className="relative min-w-0 flex-1 border-l border-border py-2 pl-4">
                  <span
                    className={
                      "absolute top-4 -left-1 size-2 rounded-full " + (distance ? "bg-border" : "bg-accent")
                    }
                  />
                  {groups.get(day)!.map((e) =>
                    e.id ? (
                      <button
                        key={e.id}
                        onClick={() => edit(e)}
                        className="flex w-full cursor-pointer flex-wrap items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface2"
                      >
                        <span className="wrap-anywhere font-medium">{e.title}</span>
                        <Badge>{e.kind}</Badge>
                        {e.muted && <Badge>仅记录</Badge>}
                        <span className="text-xs text-muted">
                          {e.annual
                            ? +e.day.slice(0, 4) > +e.start.slice(0, 4)
                              ? +e.day.slice(0, 4) - +e.start.slice(0, 4) + " 周年"
                              : "每年"
                            : e.day !== e.until
                              ? e.day + " 至 " + e.until
                              : ""}{" "}
                          {e.reason && (e.reason === "candidate" ? "Shadow · 可提起" : reasons[e.reason])}
                        </span>
                        <span className="ml-auto text-xs text-accent-ink">详情</span>
                      </button>
                    ) : (
                      <div key={e.title} className="px-2 py-1 text-muted">
                        {e.title}
                      </div>
                    ),
                  )}
                  {!groups.get(day)!.length && (
                    <button className="cursor-pointer px-2 py-1 text-accent-ink" onClick={() => edit(blank)}>
                      记录今天
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        {!groups.size && <p className="py-6 text-center text-muted">这一年还没有相关记录</p>}
      </div>
    </Card>
  );
}
