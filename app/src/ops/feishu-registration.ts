import { randomUUID } from "node:crypto";
import { maskAppId } from "./feishu-connection.ts";

type Result = {
  supported_auth_methods?: string[];
  device_code?: string;
  verification_uri_complete?: string;
  verification_uri?: string;
  user_code?: string;
  expire_in?: number;
  interval?: number;
  error?: string;
  client_id?: string;
  client_secret?: string;
  user_info?: { tenant_brand?: string };
};

async function post(form: Record<string, string>): Promise<Result> {
  try {
    const res = await fetch("https://accounts.feishu.cn/oauth/v1/app/registration", {
      method: "POST", body: new URLSearchParams(form), redirect: "error", signal: AbortSignal.timeout(10000),
    });
    const data = await res.json() as Result;
    if (!data || typeof data !== "object" || (!res.ok && !data.error)) throw new Error();
    return data;
  } catch {
    throw new Error("飞书扫码服务暂时不可用，请检查网络后重试");
  }
}

type Session = {
  id: string;
  deviceCode: string;
  expiresAt: number;
  interval: number;
  nextPoll: number;
  polling: boolean;
  credentials?: { appId: string; appSecret: string };
};

// 每个管理服务只保留最近一次扫码。授权与写入分开，旧页面无法提交新会话。
export class FeishuRegistration {
  private session?: Session;
  private timer?: NodeJS.Timeout;

  constructor(private readonly send = post) {}

  async begin() {
    const init = await this.send({ action: "init" });
    if (!init.supported_auth_methods?.includes("client_secret")) throw new Error("飞书暂不支持扫码创建，请手动填写凭据");
    const data = await this.send({
      action: "begin", archetype: "PersonalAgent", auth_method: "client_secret", request_user_info: "open_id",
    });
    const url = new URL(data.verification_uri_complete || data.verification_uri || "about:blank");
    if (!data.device_code || data.error || url.protocol !== "https:" || !/(^|\.)feishu\.cn$/i.test(url.hostname)) {
      throw new Error("未获得有效的飞书授权链接，请重新生成");
    }
    url.searchParams.set("from", "rabbit-bot");
    url.searchParams.set("tp", "rabbit-bot");
    const ttl = Number(data.expire_in) > 0 ? Number(data.expire_in) : 600;
    const interval = Number(data.interval) > 0 ? Number(data.interval) : 5;
    const id = randomUUID();
    const expiresAt = Date.now() + ttl * 1000;
    this.session = { id, deviceCode: data.device_code, expiresAt, interval, nextPoll: Date.now() + interval * 1000, polling: false };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.cancel(id), ttl * 1000).unref();
    return { session_id: id, qr_url: url.href, user_code: data.user_code, expires_at: expiresAt, interval };
  }

  cancel(id: string) {
    if (this.session?.id === id) {
      this.session = undefined;
      clearTimeout(this.timer);
    }
  }

  private current(id: string) {
    const s = this.session;
    if (!s || s.id !== id || Date.now() >= s.expiresAt) throw new Error("扫码会话已失效，请重新生成");
    return s;
  }

  async poll(id: string) {
    const s = this.current(id);
    const ready = (appId: string) => ({ status: "ready", app_id_masked: maskAppId(appId) });
    if (s.credentials) return ready(s.credentials.appId);
    if (s.polling || Date.now() < s.nextPoll) return { status: "pending", interval: s.interval };
    s.polling = true;
    try {
      const r = await this.send({ action: "poll", device_code: s.deviceCode, tp: "ob_app" });
      this.current(id);
      if (r.error === "slow_down") s.interval += 5;
      if (r.error && !["authorization_pending", "slow_down"].includes(r.error)) {
        this.cancel(id);
        if (r.error === "access_denied") throw new Error("已取消飞书授权");
        if (r.error === "expired_token") throw new Error("二维码已过期，请重新生成");
        throw new Error("飞书授权失败，请重新生成");
      }
      if (r.user_info?.tenant_brand?.toLowerCase() === "lark") {
        this.cancel(id);
        throw new Error("扫码创建仅支持中国区飞书，Lark 请手动配置");
      }
      if (!r.error && r.client_id?.trim() && r.client_secret?.trim()) {
        s.credentials = { appId: r.client_id.trim(), appSecret: r.client_secret.trim() };
        s.deviceCode = "";
        return ready(s.credentials.appId);
      }
      return { status: "pending", interval: s.interval };
    } finally {
      s.nextPoll = Date.now() + s.interval * 1000;
      s.polling = false;
    }
  }

  apply(id: string, save: (credentials: { appId: string; appSecret: string }) => void) {
    const credentials = this.current(id).credentials;
    if (!credentials) throw new Error("请先完成飞书扫码授权");
    save(credentials);
    this.cancel(id);
  }
}
