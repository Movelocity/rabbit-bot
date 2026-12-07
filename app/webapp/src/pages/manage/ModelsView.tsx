import { useCallback, useEffect, useMemo, useState } from "react";
import { useApi } from "../../lib/api-context.tsx";
import { cx } from "../../lib/cx.ts";
import { friendlyError } from "../../lib/format.ts";
import type {
  AgyCliStatus,
  ModelChoice,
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
  CardMeta,
  CardTitle,
  Empty,
  Field,
  Input,
  Select,
  StatusText,
} from "../../components/ui.tsx";

const keyOf = (choice: Pick<ModelChoice, "provider" | "model">) =>
  JSON.stringify([choice.provider, choice.model]);

const adapterOf = (provider?: string): UfaAdapter =>
  String(provider ?? "").trim().toLowerCase() === "antigravity" ? "antigravity" : "pi";

export function ModelsView({ reloadSignal }: { reloadSignal: number }) {
  const request = useApi();
  const [data, setData] = useState<ModelSettingsResponse | null>(null);
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [label, setLabel] = useState("");
  const [pick, setPick] = useState("");
  const [saving, setSaving] = useState(false);
  const [switching, setSwitching] = useState("");
  const [switchingAdapter, setSwitchingAdapter] = useState<UfaAdapter | "">("");
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: "" });

  const load = useCallback(async () => {
    setStatus({ text: "加载中…" });
    try {
      const next = await request<ModelSettingsResponse>("/v1/llm/models");
      setData(next);
      setChoices(next.choices);
      setStatus({ text: "" });
    } catch (e) {
      setStatus({ text: `加载失败：${friendlyError(e)}`, error: true });
    }
  }, [request]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (reloadSignal === 0) return;
    void load();
  }, [reloadSignal, load]);

  const merged = (
    saved: ModelSettings & { agy?: AgyCliStatus },
    previous: ModelSettingsResponse,
  ): ModelSettingsResponse => ({
    ...previous,
    provider: saved.provider,
    model: saved.model,
    adapter: saved.adapter ?? adapterOf(saved.provider),
    choices: saved.choices,
    lastPi: saved.lastPi ?? previous.lastPi,
    lastAgy: saved.lastAgy ?? previous.lastAgy,
    agy: saved.agy ?? previous.agy,
  });

  const persistChoices = async (next: ModelChoice[]) => {
    if (!data) return;
    setSaving(true);
    try {
      const saved = await request<ModelSettings>("/v1/llm/models", {
        method: "PUT",
        body: { choices: next },
      });
      setData(merged(saved, data));
      setChoices(saved.choices);
      setStatus({ text: "模型列表已保存" });
    } catch (e) {
      setStatus({ text: `保存失败：${friendlyError(e)}`, error: true });
    } finally {
      setSaving(false);
    }
  };

  const addCustom = async () => {
    const p = provider.trim();
    const m = model.trim();
    if (!p || !m) {
      setStatus({ text: "provider 和 model 都要填", error: true });
      return;
    }
    if (choices.some((c) => c.provider === p && c.model === m)) {
      setStatus({ text: "这个模型已经在列表里了", error: true });
      return;
    }
    const choice: ModelChoice = { provider: p, model: m, ...(label.trim() ? { label: label.trim() } : {}) };
    await persistChoices([...choices, choice]);
    setProvider("");
    setModel("");
    setLabel("");
  };

  const addAvailable = async () => {
    if (!pick || !data) return;
    const found = data.available.find((x) => keyOf(x) === pick);
    if (!found) return;
    if (choices.some((c) => c.provider === found.provider && c.model === found.model)) {
      setStatus({ text: "这个模型已经在列表里了", error: true });
      return;
    }
    await persistChoices([
      ...choices,
      { provider: found.provider, model: found.model, label: found.name },
    ]);
    setPick("");
  };

  const remove = async (choice: ModelChoice) => {
    if (!data) return;
    if (choice.provider === data.provider && choice.model === data.model) {
      setStatus({ text: "当前正在用的模型不能删，先切到别的模型", error: true });
      return;
    }
    await persistChoices(choices.filter((c) => keyOf(c) !== keyOf(choice)));
  };

  const switchTo = async (choice: ModelChoice) => {
    const key = keyOf(choice);
    setSwitching(key);
    setStatus({ text: `正在切换到 ${choice.provider}/${choice.model}…` });
    try {
      const saved = await request<ModelSettings>("/v1/llm/switch", {
        method: "POST",
        body: { provider: choice.provider, model: choice.model },
      });
      setData((prev) => (prev ? merged(saved, prev) : prev));
      setChoices(saved.choices);
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
      setStatus({
        text: `已切换到 ${saved.provider}/${saved.model}（${
          adapterOf(saved.provider) === "antigravity" ? "Antigravity CLI 适配" : "Pi 内置引擎"
        }）；下一轮唤醒生效。`,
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
      text: `正在切换 UFA 适配引擎为 ${target === "antigravity" ? "Antigravity CLI" : "Pi 内置引擎"}…`,
    });
    try {
      const saved = await request<ModelSettings & { agy?: AgyCliStatus }>("/v1/llm/adapter", {
        method: "POST",
        body: { adapter: target },
      });
      setData((prev) => (prev ? merged(saved, prev) : prev));
      setChoices(saved.choices);
      window.dispatchEvent(new Event("rabbit-bot:scheduler-changed"));
      setStatus({
        text: `UFA 已切换为 ${
          target === "antigravity" ? "Antigravity CLI (agy)" : "Pi 内置引擎"
        }（当前主模型：${saved.provider}/${saved.model}）。`,
      });
    } catch (e) {
      setStatus({ text: `切换适配引擎失败：${friendlyError(e)}`, error: true });
    } finally {
      setSwitchingAdapter("");
    }
  };

  const availableOptions = useMemo(() => {
    if (!data) return [];
    const existing = new Set(choices.map(keyOf));
    return data.available
      .filter((x) => !existing.has(keyOf(x)))
      .map((x) => ({
        value: keyOf(x),
        label: `${x.provider} / ${x.model}${x.name && x.name !== x.model ? ` · ${x.name}` : ""}`,
      }));
  }, [choices, data]);

  const currentAdapter: UfaAdapter = data ? (data.adapter ?? adapterOf(data.provider)) : "antigravity";
  const agy = data?.agy;

  return (
    <>
      <StatusText text={status.text} error={status.error} />

      <Card>
        <CardHead>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>UFA 适配引擎</CardTitle>
            <Badge variant={currentAdapter === "antigravity" ? "done" : "info"}>
              {currentAdapter === "antigravity" ? "Antigravity CLI (agy)" : "Pi 内置引擎"}
            </Badge>
            {agy ? (
              <Badge variant={agy.available ? "default" : "warn"}>
                {agy.available ? `agy ${agy.version}` : `agy 不可用：${agy.error || "未安装"}`}
              </Badge>
            ) : null}
          </div>
          <Badge variant="info">{data ? `${data.provider} / ${data.model}` : "—"}</Badge>
        </CardHead>
        <CardBody>
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              disabled={!data || saving || !!switching || !!switchingAdapter}
              onClick={() => void switchAdapter("antigravity")}
              className={cx(
                "flex flex-col items-start gap-1 rounded-[11px] border px-3 py-2.5 text-left transition disabled:opacity-60",
                currentAdapter === "antigravity"
                  ? "border-accent bg-accent-soft/60"
                  : "border-border bg-surface2 hover:border-accent/50",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-text">Antigravity 适配（agy -p）</span>
                <Badge variant={currentAdapter === "antigravity" ? "done" : "default"}>
                  {switchingAdapter === "antigravity"
                    ? "切换中…"
                    : currentAdapter === "antigravity"
                      ? "当前使用"
                      : "点击切换"}
                </Badge>
              </div>
              <span className="text-[11.5px] leading-relaxed text-muted">
                通过本机官方 <code className="font-mono">agy -p</code> 无头唤醒并桥接 UFA 工具，合规消耗 Antigravity 订阅配额（默认 Gemini 4 Carbon）。
              </span>
            </button>

            <button
              type="button"
              disabled={!data || saving || !!switching || !!switchingAdapter}
              onClick={() => void switchAdapter("pi")}
              className={cx(
                "flex flex-col items-start gap-1 rounded-[11px] border px-3 py-2.5 text-left transition disabled:opacity-60",
                currentAdapter === "pi"
                  ? "border-accent bg-accent-soft/60"
                  : "border-border bg-surface2 hover:border-accent/50",
              )}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-text">Pi 内置引擎（API 直连）</span>
                <Badge variant={currentAdapter === "pi" ? "done" : "default"}>
                  {switchingAdapter === "pi"
                    ? "切换中…"
                    : currentAdapter === "pi"
                      ? "当前使用"
                      : "点击切换"}
                </Badge>
              </div>
              <span className="text-[11.5px] leading-relaxed text-muted">
                进程内直接运行 <code className="font-mono">pi-coding-agent</code> 会话，使用环境变量配置的 DeepSeek / OpenRouter 等 API Key。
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

      <Card className="mt-2.5">
        <CardHead>
          <CardTitle>主备模型列表</CardTitle>
          <Badge>{choices.length} 个</Badge>
        </CardHead>
        <CardBody>
          {!choices.length ? (
            <Empty>还没有配置模型。</Empty>
          ) : (
            <div className="grid gap-1.5">
              {choices.map((choice) => {
                const active = data?.provider === choice.provider && data?.model === choice.model;
                const isAgy = adapterOf(choice.provider) === "antigravity";
                const key = keyOf(choice);
                return (
                  <div
                    key={key}
                    className="flex flex-wrap items-center gap-2 rounded-[10px] border border-border bg-surface2 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[12px]">
                          {choice.provider} / {choice.model}
                        </span>
                        <Badge variant={isAgy ? "info" : "default"}>
                          {isAgy ? "Antigravity" : "Pi"}
                        </Badge>
                        {active ? <Badge variant="done">使用中</Badge> : null}
                      </div>
                      {choice.label ? (
                        <div className="mt-0.5 text-[11px] text-muted">{choice.label}</div>
                      ) : null}
                    </div>
                    <Button
                      variant={active ? "ghost" : "primary"}
                      size="sm"
                      disabled={active || saving || !!switching || !!switchingAdapter}
                      onClick={() => void switchTo(choice)}
                    >
                      {active ? "当前" : switching === key ? "切换中…" : "切换"}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={active || saving || !!switching || !!switchingAdapter}
                      onClick={() => void remove(choice)}
                    >
                      删除
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
        <CardMeta className="px-4 pb-4">
          <span>直接切换到任意模型也会自动切到对应的 UFA 适配引擎（antigravity 或 Pi）。</span>
        </CardMeta>
      </Card>

      <Card className="mt-2.5">
        <CardHead>
          <CardTitle>添加模型</CardTitle>
        </CardHead>
        <CardBody>
          {availableOptions.length ? (
            <div className="mb-3 flex flex-wrap items-end gap-2">
              <Field label="从已就绪模型里选（含 Antigravity CLI 与有凭据的 Pi 模型）" grow>
                <Select
                  value={pick}
                  onValueChange={setPick}
                  options={[{ value: "", label: "选择模型…" }, ...availableOptions]}
                  ariaLabel="可用模型"
                />
              </Field>
              <Button variant="primary" size="sm" disabled={!pick || saving} onClick={() => void addAvailable()}>
                添加
              </Button>
            </div>
          ) : null}

          <div className="grid grid-cols-[minmax(120px,1fr)_minmax(160px,1.4fr)_minmax(120px,1fr)] items-end gap-2 max-[820px]:grid-cols-1">
            <Field label="provider">
              <Input
                value={provider}
                placeholder="antigravity / deepseek / openrouter…"
                onChange={(e) => setProvider(e.target.value)}
              />
            </Field>
            <Field label="model">
              <Input
                value={model}
                placeholder="gemini-4-carbon-medium / gemini-4-neon-high…"
                onChange={(e) => setModel(e.target.value)}
              />
            </Field>
            <Field label="备注（可选）">
              <Input value={label} placeholder="主用 / 高配 / 备用" onChange={(e) => setLabel(e.target.value)} />
            </Field>
          </div>
          <div className="mt-3">
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => void addCustom()}>
              {saving ? "保存中…" : "添加到列表"}
            </Button>
          </div>
          <p className="mt-2 text-[11.5px] leading-relaxed text-muted">
            Antigravity 侧填 <code className="font-mono">provider=antigravity</code>（支持简写{" "}
            <code className="font-mono">gemini-4-carbon</code>，自动映射为 Medium 档位）；也可在{" "}
            <code className="font-mono">config/local.json</code> 的 <code className="font-mono">llm.models</code> 预置。
          </p>
        </CardBody>
      </Card>
    </>
  );
}
