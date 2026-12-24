import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "../lib/api-context.tsx";
import { cx } from "../lib/cx.ts";
import { friendlyError } from "../lib/format.ts";
import type { CreateProfileResult, ProfileEntry, ProfilesSnapshot } from "../lib/types.ts";
import { Modal } from "./Modal.tsx";
import { Badge, Button } from "./ui.tsx";

function profileUrl(apiPort: number): string {
  const { protocol, hostname, search } = window.location;
  return `${protocol}//${hostname}:${apiPort}/${search}`;
}

export function ProfileSwitcher() {
  const request = useApi();
  const [snap, setSnap] = useState<ProfilesSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const [name, setName] = useState("");
  const [template, setTemplate] = useState("");
  const [apiPort, setApiPort] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState("");
  const [created, setCreated] = useState<CreateProfileResult | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await request<ProfilesSnapshot>("/v1/profiles");
      setSnap(data);
      setLoadErr("");
    } catch (e) {
      setLoadErr(friendlyError(e));
    }
  }, [request]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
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
  }, [open, refresh]);

  const currentLabel = snap?.current || "default";

  const openCreateModal = () => {
    setOpen(false);
    setName("");
    setTemplate("");
    setApiPort("");
    setAutoStart(true);
    setSubmitErr("");
    setCreated(null);
    setCreating(true);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setSubmitErr("请输入 Profile 名称");
      return;
    }
    setSubmitting(true);
    setSubmitErr("");
    try {
      const res = await request<CreateProfileResult>("/v1/profiles", {
        method: "POST",
        body: {
          name: trimmed,
          template: template || undefined,
          apiPort: apiPort.trim() ? Number(apiPort.trim()) : undefined,
          start: autoStart,
        },
      });
      setCreated(res);
      await refresh();
    } catch (err) {
      setSubmitErr(friendlyError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const switchTo = (p: ProfileEntry) => {
    setOpen(false);
    if (p.current) return;
    window.location.assign(profileUrl(p.apiPort));
  };

  return (
    <>
      <div ref={rootRef} className="relative flex-none">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-haspopup="menu"
          title="切换或新建 Profile"
          className="flex h-[26px] max-md:h-[30px] items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-[12.5px] font-medium text-text transition hover:border-line-strong hover:bg-surface2"
        >
          <span className="size-1.5 flex-none rounded-full bg-ok" />
          <span className="max-w-[120px] truncate">{currentLabel}</span>
          <svg
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={cx("size-3 text-faint transition-transform", open && "rotate-180")}
            aria-hidden="true"
          >
            <path d="M4 6l4 4 4-4" />
          </svg>
        </button>

        {open && (
          <div
            role="menu"
            className="absolute right-0 top-full z-40 mt-1.5 w-[270px] rounded-[12px] border border-border bg-surface p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.2)]"
          >
            <div className="px-2 py-1 text-[11px] font-medium text-faint">
              Profiles（~/.rabbit-bot）
            </div>
            {loadErr && (
              <div className="px-2 py-1.5 text-[12px] text-bad">{loadErr}</div>
            )}
            <div className="max-h-[260px] space-y-0.5 overflow-auto">
              {(snap?.profiles ?? []).map((p) => (
                <button
                  key={p.name}
                  type="button"
                  role="menuitem"
                  disabled={!p.current && !p.running}
                  onClick={() => switchTo(p)}
                  className={cx(
                    "flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] transition",
                    p.current
                      ? "bg-accent-soft text-accent-ink"
                      : p.running
                        ? "text-text hover:bg-surface2"
                        : "cursor-not-allowed text-faint opacity-75",
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cx(
                          "size-1.5 flex-none rounded-full",
                          p.running ? "bg-ok" : "bg-muted/40",
                        )}
                      />
                      <span className="truncate font-medium">{p.name}</span>
                      {p.current && (
                        <Badge variant="info" className="text-[10px]">当前</Badge>
                      )}
                    </div>
                    <div className="mt-0.5 pl-3 font-mono text-[11px] text-faint">
                      :{p.apiPort} · {p.running ? "运行中" : "未启动"}
                    </div>
                  </div>
                  {!p.current && p.running && (
                    <span className="shrink-0 text-[11px] text-muted">切换 →</span>
                  )}
                </button>
              ))}
              {snap && snap.profiles.length === 0 && (
                <div className="px-2.5 py-2 text-[12px] text-faint">暂无其他 Profile</div>
              )}
            </div>

            <div className="mt-1.5 border-t border-border pt-1.5">
              <button
                type="button"
                role="menuitem"
                onClick={openCreateModal}
                className="flex w-full items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12.5px] font-medium text-accent-ink transition hover:bg-accent-soft"
              >
                <span>+ 新建 Profile</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {creating && (
        <Modal title="新建 Profile" onClose={() => setCreating(false)}>
          {created ? (
            <div className="space-y-3 text-[13px]">
              <div className="rounded-[10px] border border-ok/35 bg-ok-soft px-3.5 py-2.5 text-text">
                已创建 Profile <span className="font-mono font-semibold">{created.profile.name}</span>
              </div>
              <dl className="space-y-1.5 rounded-[10px] border border-border bg-surface2 p-3 text-[12.5px]">
                <div className="flex justify-between gap-3">
                  <dt className="text-faint">目录</dt>
                  <dd className="break-all font-mono text-text">{created.profile.dir}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-faint">CLI 入口</dt>
                  <dd className="break-all font-mono text-text">{created.profile.dir}/bin/rb</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-faint">端口（API / Inject）</dt>
                  <dd className="font-mono text-text">
                    {created.profile.apiPort} / {created.profile.injectPort}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-faint">状态</dt>
                  <dd className="text-text">{created.startMessage}</dd>
                </div>
              </dl>
              <p className="text-[12px] text-muted">
                请将 LLM API Key 等凭据写入 <code className="font-mono">{created.profile.dir}/credentials/env</code>；飞书凭据可在新实例「设置 → 机器人管理」里配置。
              </p>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" onClick={() => setCreating(false)}>
                  关闭
                </Button>
                {created.started && (
                  <Button
                    variant="primary"
                    onClick={() => window.open(profileUrl(created.profile.apiPort), "_blank", "noopener")}
                  >
                    打开新 Profile 管理台
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <form onSubmit={handleCreate} className="space-y-3.5 text-[13px]">
              {(snap?.templates?.length ?? 0) > 0 && (
                <div className="space-y-1.5">
                  <span className="text-[12px] font-medium text-muted">角色模板</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setTemplate("")}
                      className={cx(
                        "rounded-[9px] border px-2.5 py-2 text-left transition",
                        template === ""
                          ? "border-accent bg-accent-soft/60"
                          : "border-border bg-surface2 hover:border-accent/50",
                      )}
                    >
                      <div className="text-[12.5px] font-medium text-text">空白默认</div>
                      <div className="mt-0.5 text-[11px] text-faint">沿用仓库默认人设</div>
                    </button>
                    {(snap?.templates ?? []).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          setTemplate(t.id);
                          if (!name.trim() && t.defaultProfileName) {
                            setName(t.defaultProfileName);
                          }
                        }}
                        className={cx(
                          "rounded-[9px] border px-2.5 py-2 text-left transition",
                          template === t.id
                            ? "border-accent bg-accent-soft/60"
                            : "border-border bg-surface2 hover:border-accent/50",
                        )}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[12.5px] font-medium text-text">{t.name}</span>
                          {t.defaultProfileName && (
                            <span className="font-mono text-[10px] text-faint">{t.defaultProfileName}</span>
                          )}
                        </div>
                        <div className="mt-0.5 line-clamp-1 text-[11px] text-faint">{t.summary}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-muted">Profile 名称</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 profile-B"
                  autoFocus
                  className="w-full rounded-[9px] border border-border bg-surface2 px-3 py-2 font-mono text-[13px] text-text outline-none focus:border-accent"
                />
                <span className="block text-[11px] text-faint">
                  只允许字母、数字、点、下划线、连字符；目录将建在 ~/.rabbit-bot/&lt;name&gt;/
                </span>
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-muted">Web / API 端口（可选）</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={apiPort}
                  onChange={(e) => setApiPort(e.target.value)}
                  placeholder="留空自动分配（如 3748）"
                  className="w-full rounded-[9px] border border-border bg-surface2 px-3 py-2 font-mono text-[13px] text-text outline-none focus:border-accent"
                />
              </label>

              <label className="flex items-center gap-2 text-[12.5px] text-text">
                <input
                  type="checkbox"
                  checked={autoStart}
                  onChange={(e) => setAutoStart(e.target.checked)}
                  className="size-4 rounded border-border accent-accent"
                />
                <span>创建后立即通过 pm2 启动（默认仅开网页直聊，免飞书凭据即可启动）</span>
              </label>

              {submitErr && (
                <div className="rounded-[9px] border border-bad/40 bg-rose-soft px-3 py-2 text-[12px] text-bad">
                  {submitErr}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" onClick={() => setCreating(false)} disabled={submitting}>
                  取消
                </Button>
                <Button type="submit" variant="primary" disabled={submitting}>
                  {submitting ? "创建中…" : "创建 Profile"}
                </Button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </>
  );
}
