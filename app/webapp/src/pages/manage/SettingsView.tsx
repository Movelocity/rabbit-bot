import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useApi } from "../../lib/api-context.tsx";
import { cx } from "../../lib/cx.ts";
import { friendlyError, num } from "../../lib/format.ts";
import type {
  ContextLimitSettings,
  LimitStatus,
  MemoryReviewSettings,
  SchedulerSettings,
  SchedulerStatus,
  SendReviewSettings,
  SendReviewSettingsResponse,
  UfaMode,
  UfaModeResponse,
  WatchdogSettings,
} from "../../lib/types.ts";
import { Badge, Button, CardTitle, Input, Select } from "../../components/ui.tsx";

type Note = { text: string; error?: boolean };

const DEFAULT_MEMORY_REVIEW: MemoryReviewSettings = {
  enabled: false,
  everyTurns: 10,
  minIntervalSec: 300,
};

const DEFAULT_WATCHDOG: WatchdogSettings = {
  enabled: false,
  delayMs: 10000,
  cooldownMs: 600000,
};

const DEFAULT_SEND_REVIEW: SendReviewSettings = {
  enabled: false,
  defaultReview: false,
  primaryPoolId: null,
  overrides: {},
};

function InlineNote({ note }: { note: Note }) {
  if (!note.text) return null;
  return (
    <span
      role={note.error ? "alert" : "status"}
      className={cx(
        "max-w-[220px] truncate text-[11.5px]",
        note.error ? "text-bad" : "text-ok",
      )}
      title={note.text}
    >
      {note.text}
    </span>
  );
}

function CompactField({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx("block min-w-0", className)}>
      <span className="mb-1 block truncate text-[11px] text-muted" title={label}>
        {label}
      </span>
      {children}
    </label>
  );
}

function SettingCard({
  title,
  badge,
  hint,
  note,
  saving,
  disabled,
  onSave,
  children,
}: {
  title: string;
  badge?: ReactNode;
  hint: ReactNode;
  note: Note;
  saving: boolean;
  disabled?: boolean;
  onSave: () => void;
  children: ReactNode;
}) {
  return (
    <article className="flex flex-col gap-2 rounded-[12px] border border-border bg-surface px-3.5 py-3 shadow-[var(--rb-shadow)]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <CardTitle className="text-[13.5px] leading-snug">{title}</CardTitle>
          {badge}
        </div>
        <div className="flex flex-none items-center gap-2">
          <InlineNote note={note} />
          <Button
            variant="primary"
            size="xs"
            disabled={saving || disabled}
            onClick={onSave}
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
      <p className="text-[11.5px] leading-[1.45] text-muted">{hint}</p>
      <div className="mt-auto pt-0.5">{children}</div>
    </article>
  );
}

export function SettingsView({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [ufaMode, setUfaMode] = useState<UfaMode>("antigravity");
  const [ufaInfo, setUfaInfo] = useState<UfaModeResponse | null>(null);
  const [ufaStatus, setUfaStatus] = useState<Note>({ text: "" });
  const [ufaSaving, setUfaSaving] = useState(false);

  const [privateSec, setPrivateSec] = useState("");
  const [groupSec, setGroupSec] = useState("");
  const [taskSec, setTaskSec] = useState("");
  const [status, setStatus] = useState<Note>({ text: "" });
  const [saving, setSaving] = useState(false);

  const [memoryReview, setMemoryReview] = useState<MemoryReviewSettings>(DEFAULT_MEMORY_REVIEW);
  const [memoryStatus, setMemoryStatus] = useState<Note>({ text: "" });
  const [memorySaving, setMemorySaving] = useState(false);

  const [watchdog, setWatchdog] = useState<WatchdogSettings>(DEFAULT_WATCHDOG);
  const [watchdogStatus, setWatchdogStatus] = useState<Note>({ text: "" });
  const [watchdogSaving, setWatchdogSaving] = useState(false);

  const [sendReview, setSendReview] = useState<SendReviewSettings>(DEFAULT_SEND_REVIEW);
  const [sendReviewReady, setSendReviewReady] = useState(true);
  const [sendReviewStatus, setSendReviewStatus] = useState<Note>({ text: "" });
  const [sendReviewSaving, setSendReviewSaving] = useState(false);

  const [limits, setLimits] = useState<LimitStatus | null>(null);
  const [limitsStatus, setLimitsStatus] = useState<Note>({ text: "" });
  const [limitsSaving, setLimitsSaving] = useState(false);

  const [contextLimit, setContextLimit] = useState<ContextLimitSettings | null>(null);
  const [contextLimitStatus, setContextLimitStatus] = useState<Note>({ text: "" });
  const [contextLimitSaving, setContextLimitSaving] = useState(false);

  const apply = useCallback((s: SchedulerSettings) => {
    setPrivateSec(String(Math.round(Number(s.privateWakeMs) / 1000)));
    setGroupSec(String(Math.round(Number(s.groupWakeMs) / 1000)));
    setTaskSec(String(Math.round(Number(s.taskWakeMs) / 1000)));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [st, ufa, s, m, w, sr, ls, cl] = await Promise.all([
        request<SchedulerStatus>("/v1/scheduler/status"),
        request<UfaModeResponse>("/v1/ufa/mode").catch(() => null),
        request<SchedulerSettings>("/v1/scheduler"),
        request<MemoryReviewSettings>("/v1/memory-review"),
        request<WatchdogSettings>("/v1/watchdog"),
        request<SendReviewSettingsResponse>("/v1/send-review"),
        request<LimitStatus>("/v1/limits"),
        request<ContextLimitSettings>("/v1/context-limit"),
      ]);
      if (ufa) {
        setUfaInfo(ufa);
        setUfaMode(ufa.mode);
      } else {
        setUfaMode(st.paused ? "paused" : (st.ufa_adapter ?? "antigravity"));
      }
      apply(s);
      setMemoryReview(m);
      setWatchdog(w);
      setLimits(ls);
      setContextLimit(cl);
      setSendReview({
        enabled: sr.enabled,
        defaultReview: sr.defaultReview,
        primaryPoolId: sr.primaryPoolId ?? null,
        overrides: sr.overrides ?? {},
      });
      setSendReviewReady(sr.ready !== false);
      setLoadError("");
    } catch (e) {
      setLoadError(`加载失败：${friendlyError(e)}`);
    } finally {
      setLoading(false);
    }
  }, [request, apply]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (reloadSignal === 0) return;
    void load();
  }, [reloadSignal, load]);

  const save = async () => {
    const fields: [keyof SchedulerSettings, string, string, boolean][] = [
      ["privateWakeMs", privateSec, "私聊唤醒间隔", false],
      ["groupWakeMs", groupSec, "群聊唤醒间隔", true],
      ["taskWakeMs", taskSec, "任务群唤醒间隔", false],
    ];
    const body = {} as SchedulerSettings;
    for (const [key, raw, label, allowZero] of fields) {
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds < 0 || (!allowZero && seconds <= 0)) {
        setStatus({ text: allowZero ? `${label}不能小于 0 秒` : `${label}必须大于 0 秒`, error: true });
        return;
      }
      body[key] = Math.round(seconds * 1000);
    }
    setSaving(true);
    setStatus({ text: "" });
    try {
      apply(
        await request<SchedulerSettings>("/v1/scheduler", {
          method: "PUT",
          body,
        }),
      );
      setStatus({ text: "已保存" });
    } catch (e) {
      setStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setSaving(false);
    }
  };

  const saveMemoryReview = async () => {
    setMemorySaving(true);
    setMemoryStatus({ text: "" });
    try {
      setMemoryReview(
        await request<MemoryReviewSettings>("/v1/memory-review", {
          method: "PUT",
          body: memoryReview,
        }),
      );
      setMemoryStatus({ text: "已保存" });
    } catch (e) {
      setMemoryStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setMemorySaving(false);
    }
  };

  const saveWatchdog = async () => {
    setWatchdogSaving(true);
    setWatchdogStatus({ text: "" });
    try {
      setWatchdog(
        await request<WatchdogSettings>("/v1/watchdog", {
          method: "PUT",
          body: watchdog,
        }),
      );
      setWatchdogStatus({ text: "已保存" });
    } catch (e) {
      setWatchdogStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setWatchdogSaving(false);
    }
  };

  const saveSendReview = async () => {
    setSendReviewSaving(true);
    setSendReviewStatus({ text: "" });
    try {
      const saved = await request<SendReviewSettingsResponse>("/v1/send-review", {
        method: "PUT",
        body: {
          enabled: sendReview.enabled,
          defaultReview: sendReview.defaultReview,
          primaryPoolId: sendReview.primaryPoolId,
          overrides: sendReview.overrides,
        },
      });
      setSendReview({
        enabled: saved.enabled,
        defaultReview: saved.defaultReview,
        primaryPoolId: saved.primaryPoolId ?? null,
        overrides: saved.overrides ?? {},
      });
      setSendReviewReady(saved.ready !== false);
      setSendReviewStatus({ text: "已保存" });
    } catch (e) {
      setSendReviewStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setSendReviewSaving(false);
    }
  };

  const saveLimits = async () => {
    if (!limits) return;
    setLimitsSaving(true);
    setLimitsStatus({ text: "" });
    try {
      setLimits(
        await request<LimitStatus>("/v1/limits", {
          method: "PUT",
          body: {
            dailyLlmCalls: limits.dailyLlmCalls,
            dailyTokens: limits.dailyTokens,
            dailyCny: limits.dailyCny,
          },
        }),
      );
      setLimitsStatus({ text: "已保存，下一轮生效" });
    } catch (e) {
      setLimitsStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setLimitsSaving(false);
    }
  };

  const saveContextLimit = async () => {
    if (!contextLimit) return;
    setContextLimitSaving(true);
    setContextLimitStatus({ text: "" });
    try {
      setContextLimit(
        await request<ContextLimitSettings>("/v1/context-limit", {
          method: "PUT",
          body: { tokenLimit: contextLimit.tokenLimit },
        }),
      );
      setContextLimitStatus({ text: "已保存，下一轮生效" });
    } catch (e) {
      setContextLimitStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setContextLimitSaving(false);
    }
  };

  const saveUfaSwitch = async () => {
    setUfaSaving(true);
    setUfaStatus({ text: "" });
    try {
      const saved = await request<UfaModeResponse>("/v1/ufa/mode", {
        method: "PUT",
        body: { mode: ufaMode },
      });
      setUfaInfo(saved);
      setUfaMode(saved.mode);
      setUfaStatus({
        text:
          saved.mode === "paused"
            ? "已切至仅入池"
            : saved.mode === "antigravity"
              ? `已启用 Antigravity (${saved.model})`
              : `已启用 Pi (${saved.model})`,
      });
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
    } catch (e) {
      setUfaStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setUfaSaving(false);
    }
  };

  const setLimitNumber = (
    key: keyof Pick<LimitStatus, "dailyLlmCalls" | "dailyTokens" | "dailyCny">,
    raw: string,
  ) => {
    setLimits((x) => (x ? { ...x, [key]: raw === "" ? 0 : Number(raw) } : x));
  };

  return (
    <div className="max-w-5xl space-y-2.5">
      {loadError ? (
        <p
          role="alert"
          className="rounded-[9px] border border-bad/30 bg-rose-soft px-3 py-2 text-[12px] text-bad"
        >
          {loadError}
        </p>
      ) : null}

      <article className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-[12px] border border-border bg-surface px-3.5 py-2.5 shadow-[var(--rb-shadow)]">
        <div className="min-w-[240px] flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cx(
                "size-[8px] flex-none rounded-full",
                ufaMode === "paused" ? "bg-amber" : "bg-ok",
              )}
            />
            <CardTitle className="text-[13.5px] leading-snug">UFA 唤醒与适配模式</CardTitle>
            <Badge variant={ufaMode === "paused" ? "warn" : "done"}>
              {ufaMode === "paused"
                ? "仅入池"
                : ufaMode === "antigravity"
                  ? "Antigravity 自动唤醒"
                  : "Pi 自动唤醒"}
            </Badge>
            {ufaInfo ? (
              <Badge variant="info">
                {ufaInfo.provider} / {ufaInfo.model}
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-[11.5px] leading-[1.45] text-muted">
            可在线切换由本机 <code className="font-mono">agy -p</code> 无头适配唤醒、内置 Pi 引擎唤醒，或关闭自动唤醒仅收发入池；具体模型可在「对话模型」中细分选择。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-[520px]:w-full">
          <InlineNote note={ufaStatus} />
          <div className="w-[268px] max-[520px]:flex-1">
            <Select
              compact
              value={ufaMode}
              onValueChange={(value) => setUfaMode(value as UfaMode)}
              options={[
                { value: "antigravity", label: "Antigravity 适配（agy 自动唤醒）" },
                { value: "pi", label: "Pi 内置引擎（API 自动唤醒）" },
                { value: "paused", label: "关闭自动唤醒（仅收发入池）" },
              ]}
              ariaLabel="UFA 唤醒与适配模式"
            />
          </div>
          <Button
            variant="primary"
            size="xs"
            disabled={loading || ufaSaving}
            onClick={() => void saveUfaSwitch()}
          >
            {ufaSaving ? "保存中…" : "保存"}
          </Button>
        </div>
      </article>

      <div className="grid gap-2.5 min-[1100px]:grid-cols-2">
        <SettingCard
          title="唤醒间隔"
          badge={
            groupSec !== "" && Number(groupSec) === 0 ? (
              <Badge variant="warn">群聊不唤醒</Badge>
            ) : undefined
          }
          hint={
            <>
              单位：秒。群聊填 <code>0</code> 时消息只入库、不被 tick 或 @ 唤醒；私聊、任务、日程照常。
            </>
          }
          note={status}
          saving={saving}
          disabled={loading}
          onSave={() => void save()}
        >
          <div className="grid grid-cols-3 gap-2 max-[520px]:grid-cols-1">
            <CompactField label="私聊（秒）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={1}
                step={1}
                value={privateSec}
                onChange={(e) => setPrivateSec(e.target.value)}
              />
            </CompactField>
            <CompactField label="群聊（秒，0=关闭）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={0}
                step={1}
                value={groupSec}
                onChange={(e) => setGroupSec(e.target.value)}
              />
            </CompactField>
            <CompactField label="任务群（秒）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={1}
                step={1}
                value={taskSec}
                onChange={(e) => setTaskSec(e.target.value)}
              />
            </CompactField>
          </div>
        </SettingCard>

        <SettingCard
          title="日额度"
          badge={limits ? <Badge>{limits.today.day}</Badge> : undefined}
          hint={
            <>
              当日达上限后停止唤醒，下一轮生效。调用 / token 填 <code>-1</code> 不限，花费填 <code>0</code> 不限。
            </>
          }
          note={limitsStatus}
          saving={limitsSaving}
          disabled={!limits}
          onSave={() => void saveLimits()}
        >
          {limits ? (
            <div className="space-y-2">
              <div className="grid grid-cols-3 divide-x divide-border rounded-[8px] border border-border bg-surface2/60 py-1 text-[11px] max-[520px]:grid-cols-1 max-[520px]:divide-x-0 max-[520px]:divide-y">
                <div className="flex flex-wrap items-baseline justify-between gap-x-1 px-2.5 py-0.5">
                  <span className="text-muted">
                    今日 <b className="font-semibold tabular-nums text-text">{num(limits.today.llm_calls)}</b> 次
                  </span>
                  <span className="text-[10.5px] tabular-nums text-faint">
                    {limits.dailyLlmCalls < 0 ? "不限" : `剩 ${num(limits.today.calls_left ?? 0)}`}
                  </span>
                </div>
                <div className="flex flex-wrap items-baseline justify-between gap-x-1 px-2.5 py-0.5">
                  <span className="text-muted">
                    Token <b className="font-semibold tabular-nums text-text">{num(limits.today.tokens)}</b>
                  </span>
                  <span className="text-[10.5px] tabular-nums text-faint">
                    {limits.dailyTokens < 0 ? "不限" : `剩 ${num(limits.today.tokens_left ?? 0)}`}
                  </span>
                </div>
                <div className="flex flex-wrap items-baseline justify-between gap-x-1 px-2.5 py-0.5">
                  <span className="text-muted">
                    花费 <b className="font-semibold tabular-nums text-text">¥{Number(limits.today.cost_cny || 0).toFixed(2)}</b>
                  </span>
                  <span className="text-[10.5px] tabular-nums text-faint">
                    {limits.dailyCny > 0 ? `剩 ¥${Number(limits.today.cny_left ?? 0).toFixed(2)}` : "不限"}
                  </span>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2 max-[520px]:grid-cols-1">
                <CompactField label="调用上限（-1 不限）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={-1}
                    step={1}
                    value={limits.dailyLlmCalls}
                    onChange={(e) => setLimitNumber("dailyLlmCalls", e.target.value)}
                  />
                </CompactField>
                <CompactField label="Token 上限（-1 不限）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={-1}
                    step={1}
                    value={limits.dailyTokens}
                    onChange={(e) => setLimitNumber("dailyTokens", e.target.value)}
                  />
                </CompactField>
                <CompactField label="花费上限（元，0 不限）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={0}
                    step={0.01}
                    value={limits.dailyCny}
                    onChange={(e) => setLimitNumber("dailyCny", e.target.value)}
                  />
                </CompactField>
              </div>
            </div>
          ) : (
            <p className="text-[12px] text-muted">正在读取额度…</p>
          )}
        </SettingCard>

        <SettingCard
          title="后台记忆梳理"
          badge={
            <Badge variant={memoryReview.enabled ? "done" : "default"}>
              {memoryReview.enabled ? "已开启" : "已关闭"}
            </Badge>
          }
          hint="到点另起仅带 memory 工具的会话提炼近期事实；技能与业务关系不走此处。"
          note={memoryStatus}
          saving={memorySaving}
          disabled={loading}
          onSave={() => void saveMemoryReview()}
        >
          <div className="grid grid-cols-3 gap-2 max-[520px]:grid-cols-1">
            <CompactField label="总开关">
              <Select
                compact
                value={memoryReview.enabled ? "on" : "off"}
                onValueChange={(value) => setMemoryReview((x) => ({ ...x, enabled: value === "on" }))}
                options={[
                  { value: "off", label: "关闭" },
                  { value: "on", label: "开启" },
                ]}
                ariaLabel="后台记忆梳理总开关"
              />
            </CompactField>
            <CompactField label="每 N 个用户回合">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={1}
                max={1000}
                step={1}
                value={memoryReview.everyTurns}
                onChange={(e) => setMemoryReview((x) => ({ ...x, everyTurns: Number(e.target.value) }))}
              />
            </CompactField>
            <CompactField label="最小间隔（秒）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={30}
                max={86400}
                step={1}
                value={memoryReview.minIntervalSec}
                onChange={(e) => setMemoryReview((x) => ({ ...x, minIntervalSec: Number(e.target.value) }))}
              />
            </CompactField>
          </div>
        </SettingCard>

        <SettingCard
          title="发完消息后的看门狗"
          badge={
            <Badge variant={watchdog.enabled ? "done" : "default"}>
              {watchdog.enabled ? "已开启" : "已关闭"}
            </Badge>
          }
          hint={
            <>
              发消息静默 N 秒后无工具复核：仅自动放行「只欠点头」的项目内动作（提示词见 <code>watchdog</code>）。
            </>
          }
          note={watchdogStatus}
          saving={watchdogSaving}
          disabled={loading}
          onSave={() => void saveWatchdog()}
        >
          <div className="grid grid-cols-3 gap-2 max-[520px]:grid-cols-1">
            <CompactField label="总开关">
              <Select
                compact
                value={watchdog.enabled ? "on" : "off"}
                onValueChange={(value) => setWatchdog((x) => ({ ...x, enabled: value === "on" }))}
                options={[
                  { value: "off", label: "关闭" },
                  { value: "on", label: "开启" },
                ]}
                ariaLabel="看门狗总开关"
              />
            </CompactField>
            <CompactField label="静默多久后复核（秒）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={1}
                max={3600}
                step={1}
                value={Math.round(watchdog.delayMs / 1000)}
                onChange={(e) => setWatchdog((x) => ({ ...x, delayMs: Number(e.target.value) * 1000 }))}
              />
            </CompactField>
            <CompactField label="同一池冷却（秒）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={0}
                max={86400}
                step={1}
                value={Math.round(watchdog.cooldownMs / 1000)}
                onChange={(e) => setWatchdog((x) => ({ ...x, cooldownMs: Number(e.target.value) * 1000 }))}
              />
            </CompactField>
          </div>
        </SettingCard>

        <SettingCard
          title="上下文交接"
          badge={
            contextLimit ? (
              <Badge variant="info">{Math.round(contextLimit.tokenLimit / 1000)}k</Badge>
            ) : undefined
          }
          hint="上下文涨到这一档即自动写交接文档并切换新会话，避免越聊越贵与长上下文降智。下一轮生效。"
          note={contextLimitStatus}
          saving={contextLimitSaving}
          disabled={!contextLimit}
          onSave={() => void saveContextLimit()}
        >
          {contextLimit ? (
            <CompactField label="上下文上限" className="sm:max-w-[220px]">
              <Select
                compact
                value={String(contextLimit.tokenLimit)}
                onValueChange={(value) =>
                  setContextLimit((x) => (x ? { ...x, tokenLimit: Number(value) } : x))
                }
                options={[
                  { value: "60000", label: "60k" },
                  { value: "100000", label: "100k" },
                  { value: "200000", label: "200k" },
                  { value: "500000", label: "500k" },
                  { value: "800000", label: "800k" },
                ]}
                ariaLabel="上下文交接阈值"
              />
            </CompactField>
          ) : (
            <p className="text-[12px] text-muted">正在读取上下文阈值…</p>
          )}
        </SettingCard>

        <SettingCard
          title="发送审核"
          badge={
            !sendReviewReady ? (
              <Badge variant="closed">未配审批房</Badge>
            ) : (
              <Badge variant={sendReview.enabled ? "done" : "default"}>
                {sendReview.enabled ? "已开启" : "已关闭"}
              </Badge>
            )
          }
          hint="消息先在审批房预览，贴 OK/👍 才发出；主聊天默认直发，单群开关在「会话」页顶部。"
          note={sendReviewStatus}
          saving={sendReviewSaving}
          disabled={loading}
          onSave={() => void saveSendReview()}
        >
          <div className="space-y-2">
            {!sendReviewReady && (
              <p className="rounded-[7px] border border-bad/30 bg-rose-soft px-2 py-1 text-[11px] leading-snug text-bad">
                审批房未配置：需在 config/local.json 的 sendReview（或 approval）配置 platform / roomId / ownerIds 并重启。
              </p>
            )}
            <div className="grid grid-cols-2 gap-2 max-[520px]:grid-cols-1">
              <CompactField label="总开关">
                <Select
                  compact
                  value={sendReview.enabled ? "on" : "off"}
                  onValueChange={(value) => setSendReview((x) => ({ ...x, enabled: value === "on" }))}
                  options={[
                    { value: "off", label: "关闭（全部直接发）" },
                    { value: "on", label: "开启" },
                  ]}
                  ariaLabel="发送审核总开关"
                />
              </CompactField>
              <CompactField label="未单独设置的会话">
                <Select
                  compact
                  value={sendReview.defaultReview ? "review" : "direct"}
                  onValueChange={(value) =>
                    setSendReview((x) => ({ ...x, defaultReview: value === "review" }))
                  }
                  options={[
                    { value: "review", label: "需审批" },
                    { value: "direct", label: "直接发送" },
                  ]}
                  ariaLabel="发送审核默认策略"
                />
              </CompactField>
            </div>
          </div>
        </SettingCard>
      </div>
    </div>
  );
}
