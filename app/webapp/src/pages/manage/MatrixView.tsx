import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Card, CardHead, CardTitle, Input, StatusText } from "../../components/ui.tsx";
import { useApi } from "../../lib/api-context.tsx";
import { formatTs, friendlyError } from "../../lib/format.ts";
import type { MatrixConnectionInfo } from "../../lib/types.ts";
import { usePolling } from "../../lib/use-polling.ts";

const base = "/v1/adapters/matrix";
const labels = { connected: "已连接", connecting: "连接中", reconnecting: "重连中", stopped: "未连接" };

export function MatrixView({ reloadSignal, onBack }: { reloadSignal: number; onBack: () => void }) {
  const request = useApi();
  const [info, setInfo] = useState<MatrixConnectionInfo>();
  const [server, setServer] = useState("");
  const [user, setUser] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState({ text: "", error: false });
  const initialized = useRef(false);
  const revision = useRef(0);

  const load = useCallback(async () => {
    const seq = ++revision.current;
    try {
      const view = await request<MatrixConnectionInfo>(base);
      if (seq !== revision.current) return;
      setInfo(view);
      if (!initialized.current) {
        setServer(view.homeserver);
        setUser(view.user_id);
        initialized.current = true;
      }
    } catch (e) {
      if (seq === revision.current) setNote({ text: friendlyError(e), error: true });
    }
  }, [request]);

  useEffect(() => { void load(); }, [load, reloadSignal]);
  usePolling(load, 5000, !busy);

  const run = async (action: "credentials" | "connect" | "disconnect" | "clear") => {
    if (busy) return;
    const save = action === "credentials";
    const clear = action === "clear";
    if (save && info?.configured && !window.confirm("验证通过后将替换本 Profile 的 Matrix 凭据并重新连接，确认继续？")) return;
    if (clear && !window.confirm("删除本机 Matrix 凭据并断开连接？如已配置环境变量，将恢复使用它。")) return;
    revision.current++;
    setBusy(action);
    setNote({ text: save ? "正在验证账号并连接…" : "正在更新连接…", error: false });
    try {
      const view = await request<MatrixConnectionInfo>(clear ? base : base + "/" + action, {
        method: clear ? "DELETE" : save ? "PUT" : "POST",
        body: save ? { homeserver: server, user_id: user, access_token: token } : undefined,
      });
      setInfo(view);
      if (save || clear) {
        setServer(view.homeserver);
        setUser(view.user_id);
        setToken("");
      }
      setNote({ text: {
        credentials: "账号验证通过，凭据已保存并发起同步。", clear: "已删除本机凭据并断开连接。",
        connect: "已发起同步。", disconnect: "已断开，本次操作不更改启动设置。",
      }[action], error: false });
    } catch (e) {
      setNote({ text: friendlyError(e), error: true });
      await load();
    } finally { setBusy(""); }
  };

  const state = info?.connection?.state ?? "stopped";
  const active = state !== "stopped";
  return (
    <div className="max-w-3xl space-y-4">
      <Button variant="ghost" size="sm" onClick={onBack}>‹ 机器人列表</Button>
      <Card>
        <CardHead>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Matrix 机器人</CardTitle>
            <Badge variant={state === "connected" ? "done" : "default"}>{labels[state]}</Badge>
          </div>
          <Button size="sm" disabled={!!busy || !info?.configured} onClick={() => run(active ? "disconnect" : "connect")}>
            {active ? "断开连接" : "建立连接"}
          </Button>
        </CardHead>
        <p className="mt-3 break-all text-sm">{info?.user_id || "未配置账号"}</p>
        <p className="mt-1 text-xs text-muted">
          {info?.credential_source === "runtime" ? "管理台保存" : info?.credential_source === "env" ? "环境变量" : "未配置凭据"}
          {info?.configured && (info.enabled ? " · 启动时自动连接" : " · 启动时不自动连接")}
          {" · 最近入库 "}{formatTs(info?.inbound.last_stored_at) || "暂无"}
        </p>
      </Card>
      <Card>
        <CardTitle>接入已有 Matrix 账号</CardTitle>
        <form className="mt-4 space-y-4 text-sm" onSubmit={e => { e.preventDefault(); void run("credentials"); }}>
          <fieldset disabled={!!busy || !info} className="space-y-4">
            <label className="block space-y-1.5">
              <span>服务器地址（Homeserver）</span>
              <Input required type="url" value={server} onChange={e => setServer(e.target.value)} placeholder="https://matrix.example.org" />
            </label>
            <label className="block space-y-1.5">
              <span>机器人用户 ID</span>
              <Input required value={user} onChange={e => setUser(e.target.value)} placeholder="@bot:example.org" />
            </label>
            <label className="block space-y-1.5">
              <span>访问令牌（Access Token）</span>
              <Input required type="password" autoComplete="new-password" value={token} onChange={e => setToken(e.target.value)} placeholder="输入该账号的访问令牌" />
            </label>
            <p className="text-xs leading-relaxed text-muted">请确认服务器地址可信，令牌会发送到该地址验证。验证通过后仅保存在当前 Profile，重启时自动连接。</p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary" disabled={!token.trim() || !user.trim() || !server.trim()}>验证并连接</Button>
              {info?.credential_source === "runtime" && <Button variant="danger" onClick={() => run("clear")}>删除本机凭据</Button>}
            </div>
          </fieldset>
          <StatusText text={note.text} error={note.error} />
        </form>
      </Card>
    </div>
  );
}
