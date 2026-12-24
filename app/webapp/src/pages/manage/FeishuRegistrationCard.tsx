import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Button, Card, CardTitle } from "../../components/ui.tsx";
import { useApi } from "../../lib/api-context.tsx";
import { friendlyError } from "../../lib/format.ts";
import type { FeishuConnectionInfo } from "../../lib/types.ts";

type Session = { session_id: string; qr_url: string; user_code?: string; interval: number; expires_at: number };
type Poll = { status: "pending"; interval: number } | { status: "ready"; app_id_masked: string };
const base = "/v1/adapters/feishu/registration/";

export function FeishuRegistrationCard({ info, now, disabled, onSaved }: {
  info: FeishuConnectionInfo;
  now: number;
  disabled: boolean;
  onSaved: (view: FeishuConnectionInfo) => void;
}) {
  const request = useApi();
  const [session, setSession] = useState<Session>();
  const [ready, setReady] = useState("");
  const [busy, setBusy] = useState<"begin" | "apply">();
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const remaining = session ? Math.max(0, Math.ceil((session.expires_at - now) / 1000)) : 0;
  const expired = !!session && !remaining;

  useEffect(() => {
    if (!session || expired || ready) return;
    let stopped = false;
    let timer: number;
    const poll = async () => {
      try {
        const result = await request<Poll>(base + "poll", { method: "POST", body: { session_id: session.session_id } });
        if (stopped) return;
        if (result.status === "ready") setReady(result.app_id_masked);
        else timer = window.setTimeout(poll, result.interval * 1000);
      } catch (e) {
        if (stopped) return;
        setError(friendlyError(e));
        setSession(undefined);
      }
    };
    timer = window.setTimeout(poll, session.interval * 1000);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [request, session, expired, ready]);

  const begin = async () => {
    setBusy("begin");
    setSuccess(false);
    setError("");
    setReady("");
    setSession(undefined);
    try {
      setSession(await request<Session>(base + "begin", { method: "POST" }));
    } catch (e) { setError(friendlyError(e)); }
    finally { setBusy(undefined); }
  };

  const cancel = () => {
    setSession(undefined);
    setReady("");
    setError("");
    void request(base + "cancel", { method: "POST", body: { session_id: session?.session_id } }).catch(() => {});
  };

  const apply = async () => {
    if (info.configured && !window.confirm(`确认用 ${ready} 替换 ${info.app_id_masked}？原连接将断开，本机保存的凭据将被覆盖。`)) return;
    setBusy("apply");
    setError("");
    try {
      const view = await request<FeishuConnectionInfo>(base + "apply", {
        method: "POST", body: { session_id: session?.session_id, replace: info.configured, updated_at: info.updated_at },
      });
      onSaved(view);
      setSession(undefined);
      setReady("");
      setSuccess(true);
    } catch (e) { setError(friendlyError(e)); }
    finally { setBusy(undefined); }
  };

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <CardTitle>扫码创建飞书机器人</CardTitle>
          <p className="mt-1 text-[12.5px] text-muted">用中国区飞书扫码授权，免填应用凭据。{info.configured ? "确认替换前，当前连接不受影响。" : "Lark 请使用下方手动配置。"}</p>
        </div>
        {!session || expired ? (
          <Button variant="primary" disabled={disabled || !!busy} onClick={begin}>
            {busy === "begin" ? "正在生成…" : expired || error ? "重新生成" : "生成二维码"}
          </Button>
        ) : <Button variant="ghost" disabled={!!busy} onClick={cancel}>取消接入</Button>}
      </div>
      <div aria-live="polite">
        {expired ? <p className="mt-3 text-sm text-amber">扫码会话已过期，请重新生成。</p> : session ? (
          <div className="mt-4 flex flex-wrap items-center gap-5 rounded-xl bg-surface2 p-4">
            {ready ? <>
              <div className="flex-1 text-sm">已授权应用 <strong>{ready}</strong></div>
              <Button variant="primary" disabled={disabled || !!busy} onClick={apply}>
                {busy ? "正在接入…" : info.configured ? "替换并连接" : "保存并连接"}
              </Button>
            </> : <>
              <QRCodeSVG value={session.qr_url} size={184} marginSize={4} title="飞书创建机器人授权二维码" />
              <div className="space-y-2 text-sm">
                <p className="font-semibold">打开飞书「扫一扫」，在手机上确认创建</p>
                {session.user_code && <p className="text-muted">如需输入用户码，请填写 <strong className="select-all tracking-wider text-text">{session.user_code}</strong></p>}
                <a href={session.qr_url} target="_blank" rel="noopener noreferrer" className="text-accent underline">在浏览器打开授权页</a>
              </div>
            </>}
            <span className="text-xs tabular-nums text-muted">{remaining} 秒后过期</span>
          </div>
        ) : null}
        {error && <p className="mt-3 text-sm text-bad">{error}</p>}
        {success && <p className="mt-3 text-sm text-ok">凭据已保存，连接状态见上方。{!info.enabled && "启动时自动连接已关闭，重启后需手动连接。"}</p>}
      </div>
    </Card>
  );
}
