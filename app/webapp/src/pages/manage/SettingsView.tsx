import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useApi } from "../../lib/api-context.tsx";
import { cx } from "../../lib/cx.ts";
import { friendlyError, num } from "../../lib/format.ts";
import type {
  AckReactionSettings,
  ContextLimitSettings,
  LimitStatus,
  MemoryReviewSettings,
  ProjectHygieneResponse,
  ProjectHygieneScanResult,
  ProjectHygieneSettings,
  SchedulerSettings,
  SchedulerStatus,
  SendReviewSettings,
  SendReviewSettingsResponse,
  SteerSettings,
  SteerSettingsResponse,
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

const DEFAULT_STEER: SteerSettingsResponse = {
  onRunningMessage: "steer",
  stopCommand: true,
  confirmWaitMs: 1000,
  pacingEnabled: true,
  adapter: "antigravity",
  supports_steer: false,
};

const DEFAULT_ACK_REACTION: AckReactionSettings = {
  enabled: false,
  feishuEmoji: "OnIt",
  matrixEmoji: "👀",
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

  const [steer, setSteer] = useState<SteerSettingsResponse>(DEFAULT_STEER);
  const [steerStatus, setSteerStatus] = useState<Note>({ text: "" });
  const [steerSaving, setSteerSaving] = useState(false);

  const [ackReaction, setAckReaction] = useState<AckReactionSettings>(DEFAULT_ACK_REACTION);
  const [ackReactionStatus, setAckReactionStatus] = useState<Note>({ text: "" });
  const [ackReactionSaving, setAckReactionSaving] = useState(false);

  const [hygiene, setHygiene] = useState<ProjectHygieneResponse | null>(null);
  const [hygieneDraft, setHygieneDraft] = useState<ProjectHygieneSettings | null>(null);
  const [hygieneStatus, setHygieneStatus] = useState<Note>({ text: "" });
  const [hygieneSaving, setHygieneSaving] = useState(false);
  const [hygieneScanning, setHygieneScanning] = useState(false);

  const apply = useCallback((s: SchedulerSettings) => {
    setPrivateSec(String(Number((Number(s.privateWakeMs) / 1000).toFixed(2))));
    setGroupSec(String(Math.round(Number(s.groupWakeMs) / 1000)));
    setTaskSec(String(Math.round(Number(s.taskWakeMs) / 1000)));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [st, ufa, s, stCfg, arCfg, m, w, sr, ls, cl, ph] = await Promise.all([
        request<SchedulerStatus>("/v1/scheduler/status"),
        request<UfaModeResponse>("/v1/ufa/mode").catch(() => null),
        request<SchedulerSettings>("/v1/scheduler"),
        request<SteerSettingsResponse>("/v1/scheduler/steer").catch(() => null),
        request<AckReactionSettings>("/v1/scheduler/ack-reaction").catch(() => null),
        request<MemoryReviewSettings>("/v1/memory-review"),
        request<WatchdogSettings>("/v1/watchdog"),
        request<SendReviewSettingsResponse>("/v1/send-review"),
        request<LimitStatus>("/v1/limits"),
        request<ContextLimitSettings>("/v1/context-limit"),
        request<ProjectHygieneResponse>("/v1/project-hygiene").catch(() => null),
      ]);
      if (ufa) {
        setUfaInfo(ufa);
        setUfaMode(ufa.mode);
      } else {
        setUfaMode(st.paused ? "paused" : (st.ufa_adapter ?? "antigravity"));
      }
      apply(s);
      if (stCfg) setSteer(stCfg);
      if (arCfg) setAckReaction(arCfg);
      setMemoryReview(m);
      setWatchdog(w);
      setLimits(ls);
      setContextLimit(cl);
      if (ph) {
        setHygiene(ph);
        setHygieneDraft(ph.settings);
      }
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
      ["privateWakeMs", privateSec, "私聊唤醒间隔", true],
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

  const saveSteer = async () => {
    const confirmMs = Math.round(Number(steer.confirmWaitMs));
    if (!Number.isFinite(confirmMs) || confirmMs < 0 || confirmMs > 30000) {
      setSteerStatus({ text: "发后确认等待必须在 0~30000 毫秒之间", error: true });
      return;
    }
    setSteerSaving(true);
    setSteerStatus({ text: "" });
    try {
      const body: SteerSettings = {
        onRunningMessage: steer.onRunningMessage,
        stopCommand: steer.stopCommand,
        confirmWaitMs: confirmMs,
        pacingEnabled: steer.pacingEnabled,
      };
      setSteer(
        await request<SteerSettingsResponse>("/v1/scheduler/steer", {
          method: "PUT",
          body,
        }),
      );
      setSteerStatus({ text: "已保存" });
    } catch (e) {
      setSteerStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setSteerSaving(false);
    }
  };

  const saveAckReaction = async () => {
    const feishuEmoji = ackReaction.feishuEmoji.trim();
    const matrixEmoji = ackReaction.matrixEmoji.trim();
    if (!feishuEmoji || !matrixEmoji) {
      setAckReactionStatus({ text: "表情标识不能为空", error: true });
      return;
    }
    setAckReactionSaving(true);
    setAckReactionStatus({ text: "" });
    try {
      setAckReaction(
        await request<AckReactionSettings>("/v1/scheduler/ack-reaction", {
          method: "PUT",
          body: {
            enabled: ackReaction.enabled,
            feishuEmoji,
            matrixEmoji,
          },
        }),
      );
      setAckReactionStatus({ text: "已保存" });
    } catch (e) {
      setAckReactionStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setAckReactionSaving(false);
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
          body: {
            tokenLimit: contextLimit.tokenLimit,
            strategy: contextLimit.strategy ?? "framework",
          },
        }),
      );
      setContextLimitStatus({ text: "已保存，下一轮生效" });
    } catch (e) {
      setContextLimitStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setContextLimitSaving(false);
    }
  };

  const saveHygiene = async () => {
    if (!hygieneDraft) return;
    setHygieneSaving(true);
    setHygieneStatus({ text: "" });
    try {
      const res = await request<ProjectHygieneResponse>("/v1/project-hygiene", {
        method: "PUT",
        body: hygieneDraft,
      });
      setHygiene(res);
      setHygieneDraft(res.settings);
      setHygieneStatus({ text: "已保存" });
    } catch (e) {
      setHygieneStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setHygieneSaving(false);
    }
  };

  const triggerHygieneScan = async (dryRun: boolean) => {
    setHygieneScanning(true);
    setHygieneStatus({ text: "" });
    try {
      const res = await request<ProjectHygieneScanResult>("/v1/project-hygiene/scan", {
        method: "POST",
        body: { dryRun },
      });
      const fresh = await request<ProjectHygieneResponse>("/v1/project-hygiene");
      setHygiene(fresh);
      setHygieneDraft(fresh.settings);
      if (dryRun) {
        setHygieneStatus({
          text: `预览：${res.report?.triggeredCount ?? 0} 个达标，${res.report?.notifyProjects.length ?? 0} 个待提醒`,
        });
      } else {
        setHygieneStatus({
          text: res.notified ? `已写日程推荐（${res.outcome}）` : `未触发（${res.outcome}）`,
        });
      }
    } catch (e) {
      setHygieneStatus({ text: `扫描失败：${friendlyError(e)}`, error: true });
    } finally {
      setHygieneScanning(false);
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
              : saved.mode === "codex"
                ? `已启用 Codex (${saved.model})`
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
                  : ufaMode === "codex"
                    ? "Codex 自动唤醒"
                    : "Pi 自动唤醒"}
            </Badge>
            {ufaInfo ? (
              <Badge variant="info">
                {ufaInfo.provider} / {ufaInfo.model}
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 text-[11.5px] leading-[1.45] text-muted">
            可在线切换由本机 <code className="font-mono">agy -p</code> 无头适配、<code className="font-mono">codex exec</code> 无头适配、内置 Pi 引擎唤醒，或关闭自动唤醒仅收发入池；具体模型可在「对话模型」中细分选择。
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
                { value: "codex", label: "Codex 适配（codex exec 自动唤醒）" },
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
              单位：秒。默认私聊 <code>5</code> 秒合句；群聊填 <code>0</code> 时消息只入库、不被 tick 或 @ 唤醒。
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
                min={0}
                step="any"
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
          title="运行中纠偏与发送节奏"
          badge={
            <Badge variant={steer.supports_steer ? "done" : "info"}>
              {steer.supports_steer ? "Pi 实时 Steer" : "AGY 桥接拦截"}
            </Badge>
          }
          hint={
            steer.supports_steer
              ? "Pi 引擎支持运行中直接注入追加消息；建议保留默认发送确认与节奏以保准确。"
              : "Antigravity 单轮进程不支持运行中直接注入，开启「实时纠偏」后将在建任务/写文件前拦截新消息并退回重判。"
          }
          note={steerStatus}
          saving={steerSaving}
          disabled={loading}
          onSave={() => void saveSteer()}
        >
          <div className="grid grid-cols-2 gap-2 max-[520px]:grid-cols-1">
            <CompactField label="运行中来新消息">
              <Select
                compact
                value={steer.onRunningMessage}
                onValueChange={(value) =>
                  setSteer((x) => ({ ...x, onRunningMessage: value === "queue" ? "queue" : "steer" }))
                }
                options={[
                  { value: "steer", label: "实时纠偏（推荐）" },
                  { value: "queue", label: "排队等本轮结束" },
                ]}
                ariaLabel="运行中来新消息策略"
              />
            </CompactField>
            <CompactField label="/stop 强制打断">
              <Select
                compact
                value={steer.stopCommand ? "on" : "off"}
                onValueChange={(value) => setSteer((x) => ({ ...x, stopCommand: value === "on" }))}
                options={[
                  { value: "on", label: "开启" },
                  { value: "off", label: "关闭" },
                ]}
                ariaLabel="斜杠 stop 强制打断开关"
              />
            </CompactField>
            <CompactField label="分条发送节奏（pacing）">
              <Select
                compact
                value={steer.pacingEnabled ? "on" : "off"}
                onValueChange={(value) => setSteer((x) => ({ ...x, pacingEnabled: value === "on" }))}
                options={[
                  { value: "on", label: "开启（默认）" },
                  { value: "off", label: "关闭（立即连发）" },
                ]}
                ariaLabel="分条发送节奏"
              />
            </CompactField>
            <CompactField label="发后确认等待（ms，默认 1000）">
              <Input
                compact
                className="tabular-nums"
                type="number"
                min={0}
                max={30000}
                step={100}
                value={steer.confirmWaitMs}
                onChange={(e) => setSteer((x) => ({ ...x, confirmWaitMs: Number(e.target.value) }))}
              />
            </CompactField>
          </div>
        </SettingCard>

        <SettingCard
          title="消息受理表情回复"
          badge={
            <Badge variant={ackReaction.enabled ? "done" : "default"}>
              {ackReaction.enabled ? "已开启" : "已关闭"}
            </Badge>
          }
          hint={
            <>
              开始处理本轮消息时（不是入池去抖时），给每个会话池最后一条用户消息贴「在做了」表情回复，本轮结束自动撤回。飞书需开通{" "}
              <code>im:message.reactions:write_only</code> 权限。
            </>
          }
          note={ackReactionStatus}
          saving={ackReactionSaving}
          disabled={loading}
          onSave={() => void saveAckReaction()}
        >
          <div className="grid grid-cols-3 gap-2 max-[640px]:grid-cols-1">
            <CompactField label="状态">
              <Select
                compact
                value={ackReaction.enabled ? "on" : "off"}
                onValueChange={(value) => setAckReaction((x) => ({ ...x, enabled: value === "on" }))}
                options={[
                  { value: "off", label: "关闭（默认）" },
                  { value: "on", label: "开启" },
                ]}
                ariaLabel="消息受理表情回复开关"
              />
            </CompactField>
            <CompactField label="飞书表情（emoji_type）">
              <Input
                compact
                value={ackReaction.feishuEmoji}
                placeholder="OnIt"
                onChange={(e) => setAckReaction((x) => ({ ...x, feishuEmoji: e.target.value }))}
              />
            </CompactField>
            <CompactField label="Matrix 表情（reaction key）">
              <Input
                compact
                value={ackReaction.matrixEmoji}
                placeholder="👀"
                onChange={(e) => setAckReaction((x) => ({ ...x, matrixEmoji: e.target.value }))}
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
          title="项目定期整理（工作日 20:00）"
          badge={
            hygieneDraft ? (
              <Badge variant={hygieneDraft.enabled ? "done" : "default"}>
                {hygieneDraft.enabled ? "已开启" : "已关闭"}
              </Badge>
            ) : undefined
          }
          hint={
            <>
              扫描项目 <code>plan.md</code> / <code>context.md</code> 体量与任务跨度；达标时向日程池发建议（推荐{" "}
              <code>{hygieneDraft?.skillName || "project-hygiene"}</code> + 高质量 worker）并建审批单。
            </>
          }
          note={hygieneStatus}
          saving={hygieneSaving}
          disabled={!hygieneDraft}
          onSave={() => void saveHygiene()}
        >
          {hygieneDraft && hygiene ? (
            <div className="space-y-2.5">
              <div className="grid grid-cols-3 gap-2 max-[620px]:grid-cols-1">
                <CompactField label="总开关">
                  <Select
                    compact
                    value={hygieneDraft.enabled ? "on" : "off"}
                    onValueChange={(value) => setHygieneDraft((x) => (x ? { ...x, enabled: value === "on" } : x))}
                    options={[
                      { value: "off", label: "关闭（默认）" },
                      { value: "on", label: "开启（工作日定时）" },
                    ]}
                    ariaLabel="项目定期整理总开关"
                  />
                </CompactField>
                <CompactField label="触发日">
                  <Select
                    compact
                    value={hygieneDraft.workdaysOnly ? "workdays" : "daily"}
                    onValueChange={(value) =>
                      setHygieneDraft((x) => (x ? { ...x, workdaysOnly: value === "workdays" } : x))
                    }
                    options={[
                      { value: "workdays", label: "仅工作日（周一~五）" },
                      { value: "daily", label: "每天" },
                    ]}
                    ariaLabel="项目定期整理触发日"
                  />
                </CompactField>
                <CompactField label="触发时刻（小时 0-23）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={0}
                    max={23}
                    step={1}
                    value={hygieneDraft.hour}
                    onChange={(e) =>
                      setHygieneDraft((x) => (x ? { ...x, hour: Number(e.target.value) } : x))
                    }
                  />
                </CompactField>
                <CompactField label="plan.md 阈值（字节）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={512}
                    max={1048576}
                    step={512}
                    value={hygieneDraft.planMaxBytes}
                    onChange={(e) =>
                      setHygieneDraft((x) => (x ? { ...x, planMaxBytes: Number(e.target.value) } : x))
                    }
                  />
                </CompactField>
                <CompactField label="未整理任务数阈值">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={1}
                    max={10000}
                    step={1}
                    value={hygieneDraft.taskMinCount}
                    onChange={(e) =>
                      setHygieneDraft((x) => (x ? { ...x, taskMinCount: Number(e.target.value) } : x))
                    }
                  />
                </CompactField>
                <CompactField label="任务跨度阈值（天）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={0}
                    max={3650}
                    step={1}
                    value={hygieneDraft.taskMinSpanDays}
                    onChange={(e) =>
                      setHygieneDraft((x) => (x ? { ...x, taskMinSpanDays: Number(e.target.value) } : x))
                    }
                  />
                </CompactField>
              </div>
              <div className="grid grid-cols-3 gap-2 max-[620px]:grid-cols-1">
                <CompactField label="工作记忆上限（字）">
                  <Input
                    compact
                    className="tabular-nums"
                    type="number"
                    min={500}
                    max={200000}
                    step={500}
                    value={hygieneDraft.workingMemoryMaxChars}
                    onChange={(e) =>
                      setHygieneDraft((x) => (x ? { ...x, workingMemoryMaxChars: Number(e.target.value) } : x))
                    }
                  />
                </CompactField>
                <CompactField label="推荐高质量 worker（留空自动优选）">
                  <Select
                    compact
                    value={hygieneDraft.recommendedExecutor || "auto"}
                    onValueChange={(value) =>
                      setHygieneDraft((x) =>
                        x ? { ...x, recommendedExecutor: value === "auto" ? "" : value } : x,
                      )
                    }
                    options={[
                      {
                        value: "auto",
                        label: `自动优选（当前：${hygiene.report.recommendedWorker.executor}${hygiene.report.recommendedWorker.model ? ` · ${hygiene.report.recommendedWorker.model}` : ""}）`,
                      },
                      { value: "agy", label: "agy" },
                      { value: "claude", label: "claude" },
                      { value: "codex", label: "codex" },
                      { value: "opencode", label: "opencode" },
                    ]}
                    ariaLabel="推荐高质量 worker"
                  />
                </CompactField>
                <CompactField label="推荐模型覆盖（可选）">
                  <Input
                    compact
                    placeholder="留空用执行器高配默认"
                    value={hygieneDraft.recommendedModel}
                    onChange={(e) =>
                      setHygieneDraft((x) => (x ? { ...x, recommendedModel: e.target.value } : x))
                    }
                  />
                </CompactField>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-surface2/50 px-2.5 py-2 text-[11px]">
                <span className="text-muted">
                  达标 <b className="text-text">{hygiene.report.triggeredCount}</b> 项 / 待提醒{" "}
                  <b className="text-text">{hygiene.report.notifyProjects.length}</b> 项
                  {hygiene.state.lastScanDay ? ` · 上次扫描 ${hygiene.state.lastScanDay}（${hygiene.state.lastOutcome || "-"}）` : ""}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={hygieneScanning}
                    onClick={() => void triggerHygieneScan(true)}
                  >
                    仅预检
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={hygieneScanning}
                    onClick={() => void triggerHygieneScan(false)}
                  >
                    {hygieneScanning ? "执行中…" : "立即推日程建议"}
                  </Button>
                </div>
              </div>
              {(hygiene.report.workingMemory.triggered || hygiene.report.projects.some((p) => p.triggered)) && (
                <ul className="space-y-1 text-[11px] text-muted">
                  {hygiene.report.workingMemory.triggered && (
                    <li className="flex flex-wrap items-baseline justify-between gap-1 rounded bg-surface2/40 px-2 py-1">
                      <span className="font-medium text-text">
                        memory.md（工作记忆）
                        {hygiene.report.workingMemory.suppressed
                          ? `（已抑制：${hygiene.report.workingMemory.suppressed === "cooldown" ? "冷却中" : "已有进行中任务"}）`
                          : ""}
                      </span>
                      <span>{hygiene.report.workingMemory.reason}</span>
                    </li>
                  )}
                  {hygiene.report.projects
                    .filter((p) => p.triggered)
                    .slice(0, 6)
                    .map((p) => (
                      <li key={p.slug} className="flex flex-wrap items-baseline justify-between gap-1 rounded bg-surface2/40 px-2 py-1">
                        <span className="font-medium text-text">
                          {p.slug}
                          {p.suppressed ? `（已抑制：${p.suppressed === "cooldown" ? "冷却中" : "已有进行中任务"}）` : ""}
                        </span>
                        <span>{p.reasons.join("；")}</span>
                      </li>
                    ))}
                </ul>
              )}
            </div>
          ) : (
            <p className="text-[12px] text-muted">正在读取项目整理状态…</p>
          )}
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
          title="上下文压缩与交接"
          badge={
            contextLimit ? (
              <Badge variant={contextLimit.strategy === "native" ? "done" : "info"}>
                {contextLimit.strategy === "native"
                  ? "CLI 原生"
                  : `框架接管 · ${Math.round(contextLimit.tokenLimit / 1000)}k`}
              </Badge>
            ) : undefined
          }
          hint="框架接管会在上下文达到阈值时写交接文档并换新会话；CLI 原生把压缩交由 agy / codex 自身处理（内置 Pi 仍走框架接管）。下一轮生效。"
          note={contextLimitStatus}
          saving={contextLimitSaving}
          disabled={!contextLimit}
          onSave={() => void saveContextLimit()}
        >
          {contextLimit ? (
            <div className="flex flex-wrap gap-3">
              <CompactField label="压缩策略" className="sm:max-w-[260px]">
                <Select
                  compact
                  value={contextLimit.strategy ?? "framework"}
                  onValueChange={(value) =>
                    setContextLimit((x) =>
                      x ? { ...x, strategy: value as "framework" | "native" } : x,
                    )
                  }
                  options={[
                    { value: "framework", label: "框架接管（写交接换会话）" },
                    { value: "native", label: "底层 CLI 原生管理（agy / codex）" },
                  ]}
                  ariaLabel="上下文压缩策略"
                />
              </CompactField>
              <CompactField
                label="交接上限（框架接管时生效）"
                className="sm:max-w-[220px]"
              >
                <Select
                  compact
                  value={String(contextLimit.tokenLimit)}
                  disabled={(contextLimit.strategy ?? "framework") === "native"}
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
            </div>
          ) : (
            <p className="text-[12px] text-muted">正在读取上下文策略…</p>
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
