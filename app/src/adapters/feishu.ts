/**
 * 飞书适配器：官方 @larksuiteoapi/node-sdk，长连接（WebSocket）事件模式，无需公网回调地址。
 * 需要环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET。
 * 需在开发者后台开通：机器人能力；事件 im.message.receive_v1（订阅方式选“长连接”）；
 * 权限：im:message（收发消息）、im:message.group_at_msg（群 @）、im:message.group_msg（可选：读群里所有消息）、
 *       im:message.p2p_msg（私聊）、im:chat:readonly（群名，可选）、contact:user.base:readonly（用户名，可选）。
 * 表情回复（可选）：事件 im.message.reaction.created_v1 + 权限 im:message.reactions:read 或 im:message:readonly。
 * 表情：出站含内置表情时发富文本 post（emotion 元素）；入站 emotion / 文本 [名字] 统一转成 [emoji:中文id]。
 * Markdown：出站文本包含 markdown 标记（如 ** 加粗）时发富文本 post 的 md 标签，由飞书渲染。
 */
import * as lark from "@larksuiteoapi/node-sdk";
import type { IMAdapter, MessageReaction, RecallResult, RichPart, SendResult, AdapterStatus, AdapterGap, AdapterEvent, AdapterInboundCounters } from "./types.ts";
import { inboundEmojiText, type EmojiTable } from "../core/emoji.ts";
import type { InboundMessage, MediaType, Attachment, RemoteAttachment } from "../types.ts";
import type { Logger } from "../core/logger.ts";
import { mediaId, saveFile, saveImage, type MediaOptions } from "../core/media.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FeishuOptions { appId: string; appSecret: string; domain: "feishu" | "lark"; fetchSenderName: boolean; reactions?: boolean; logRawEmoji?: boolean; emoji?: EmojiTable; media?: MediaOptions; filesDir?: string;
  /** 断开重连后核对漏收要扫的会话；不给就只扫本次进程见过的会话 */
  knownChats?: () => { id: string; kind: "private" | "group"; title: string }[];
  /** 某条平台消息是否已入池，用来区分「断线期间漏收」和「已经收到但重投」 */
  isStored?: (msgId: string) => boolean;
}

/** 从 image / post 消息里取出所有图的 image_key；取不到返回空数组。 */
export function imageKeysOf(msgType: string, content: string): string[] {
  let obj: any = {};
  try { obj = JSON.parse(content); } catch { return []; }
  if (msgType === "image") return typeof obj.image_key === "string" && obj.image_key ? [obj.image_key] : [];
  if (msgType === "post") {
    const body = obj.content ? obj : (obj.zh_cn ?? obj.en_us ?? Object.values(obj)[0] ?? {});
    const keys: string[] = [];
    const lines = Array.isArray(body.content) ? body.content : [];
    for (const line of lines) {
      if (!Array.isArray(line)) continue;
      for (const el of line) if (el?.tag === "img" && typeof el.image_key === "string" && el.image_key) keys.push(el.image_key);
    }
    return keys;
  }
  return [];
}

/** 从 image / post 消息里取第一张图的 image_key；取不到返回 null。 */
export function imageKeyOf(msgType: string, content: string): string | null {
  return imageKeysOf(msgType, content)[0] ?? null;
}

/**
 * 文件 / 语音 / 视频消息不自动下载：只生成附件 id 和远端定位信息，
 * 需要的时候由 Agent 用 chat action=download id=file_xxx 主动拉取。
 */
export function fileAttachmentOf(msgType: string, content: string, messageId: string): Attachment | null {
  const kind: RemoteAttachment["kind"] | null =
    msgType === "file" ? "file" : msgType === "audio" ? "audio" : msgType === "media" ? "video" : null;
  if (!kind) return null;
  let obj: any = {};
  try { obj = JSON.parse(content); } catch { return null; }
  if (typeof obj.file_key !== "string" || !obj.file_key) return null;
  const fileKey: string = obj.file_key;
  const fileName: string = typeof obj.file_name === "string" && obj.file_name
    ? obj.file_name
    : kind === "audio" ? "语音" : kind === "video" ? "视频" : "file";
  const id = mediaId("file", `${messageId}:${fileKey}`);
  return {
    id, path: "", mime: "application/octet-stream", width: 0, height: 0, bytes: 0,
    remote: { id, message_id: messageId, file_key: fileKey, file_name: fileName, kind },
  };
}

/** 群成员列表缓存 10 分钟：新进群或改名不会立刻反映，但不会每条消息都打接口。 */
const MEMBER_CACHE_TTL_MS = 10 * 60_000;

/** 撤回失败的常见错误码：飞书的 msg 偏泛，补一句能直接行动的原因。 */
const RECALL_ERROR_HINTS: Record<number, string> = {
  230002: "机器人不在这个群",
  230009: "超过管理员设置的撤回时限",
  230026: "只能撤回机器人自己发出的消息",
  230027: "缺少 im:message:recall / im:message 权限",
  230054: "这种消息类型不支持撤回",
  230110: "消息已经被删除或撤回",
};

/** 从飞书 SDK 抛出的异常里取 code/msg，并附上常见的处置提示。导出以便测试。 */
export function feishuRecallError(e: unknown): string {
  const err = e as any;
  const data = err?.response?.data;
  const code = Number(data?.code ?? err?.code);
  const msg = data?.msg ?? data?.message ?? err?.message;
  const hint = Number.isFinite(code) ? RECALL_ERROR_HINTS[code] : undefined;
  return `code=${Number.isFinite(code) && code !== 0 ? code : "?"} msg=${msg ?? "未知错误"}${hint ? `（${hint}）` : ""}`;
}

const PLACEHOLDER: Record<string, [MediaType, string]> = {
  image: ["image", "[图片]"], audio: ["audio", "[语音]"], media: ["video", "[视频]"], file: ["file", "[文件]"],
  sticker: ["sticker", "[表情包]"], share_chat: ["other", "[群名片]"], share_user: ["other", "[个人名片]"],
  location: ["other", "[位置]"], video_chat: ["other", "[视频会议]"], merge_forward: ["other", "[合并转发]"],
};

/** 是否包含 markdown 标记：命中才走 md 标签，普通文本保持 text 消息。导出以便测试。 */
export function looksLikeMarkdown(text: string): boolean {
  return (
    text.includes("**") ||
    /```[\s\S]*?```/.test(text) ||
    /`[^`\n]+`/.test(text) ||
    /^#{1,6}\s+\S/m.test(text) ||
    /^\s*[-*+]\s+\S/m.test(text) ||
    /^\s*\d+\.\s+\S/m.test(text) ||
    /^\s*>\s+\S/m.test(text) ||
    /^\s*\|.*\|\s*$/m.test(text) ||
    /\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/.test(text)
  );
}

/** markdown 文本 → 飞书富文本 post 内容（md 标签独占段落）。导出以便测试。 */
export function buildFeishuMarkdown(text: string): { zh_cn: { content: object[][] } } {
  return { zh_cn: { content: [[{ tag: "md", text }]] } };
}

/** 文字 + 表情片段 → 飞书富文本 post 内容（按换行分段；markdown 片段用 md 标签独占段落）。导出以便测试。 */
export function buildFeishuPost(parts: RichPart[]): { zh_cn: { content: object[][] } } {
  const lines: object[][] = [[]];
  const last = () => lines[lines.length - 1];
  // md 独占段落，后面紧跟的文字/表情要另起一段
  const afterMd = () => last().length === 1 && (last()[0] as any).tag === "md";
  for (const p of parts) {
    if (p.type === "emoji") {
      if (afterMd()) lines.push([]);
      last().push({ tag: "emotion", emoji_type: p.key });
      continue;
    }
    if (looksLikeMarkdown(p.text)) {
      if (last().length) lines.push([]);
      lines[lines.length - 1] = [{ tag: "md", text: p.text }];
      continue;
    }
    p.text.split("\n").forEach((seg, i) => {
      if (i > 0 || afterMd()) lines.push([]);
      if (seg) last().push({ tag: "text", text: seg });
    });
  }
  return { zh_cn: { content: lines.map((l) => (l.length ? l : [{ tag: "text", text: "" }])) } };
}

/** 把飞书消息 content 转成纯文本（非文字消息用占位描述）。导出以便测试。 */
export function feishuContentToText(msgType: string, content: string, mentions: { key: string; name: string }[] = [], emoji?: EmojiTable): { text: string; media: MediaType } {
  let obj: any = {};
  try { obj = JSON.parse(content); } catch { /* ignore */ }
  const fixMentions = (s: string) => mentions.reduce((acc, m) => acc.split(m.key).join(`@${m.name}`), s);
  const em = (s: string) => (emoji ? inboundEmojiText(s, emoji) : s);
  const emotion = (key?: string) => {
    const e = key && emoji ? emoji.byFeishuKey(key) : undefined;
    return e ? `[emoji:${e.id}]` : `[表情${key ? ":" + key : ""}]`;
  };
  if (msgType === "text") return { text: fixMentions(em(String(obj.text ?? ""))), media: "text" };
  if (msgType === "post") {
    const body = obj.content ? obj : (obj.zh_cn ?? obj.en_us ?? Object.values(obj)[0] ?? {});
    const parts: string[] = [];
    if (body.title) parts.push(body.title);
    let hasImage = false;
    const lines = Array.isArray(body.content) ? body.content : [];
    for (const line of lines) {
      const els = Array.isArray(line) ? line : [];
      parts.push(els.map((el) => el.tag === "text" ? em(el.text ?? "") : el.tag === "a" ? el.text ?? "" : el.tag === "at" ? `@${el.user_name ?? ""}` : el.tag === "img" ? "[图片]" : el.tag === "emotion" ? emotion(el.emoji_type) : el.tag === "media" ? "[视频]" : el.tag === "code_block" ? el.text ?? "" : el.tag === "md" ? em(el.text ?? "") : "").join(""));
      if (els.some((el) => el?.tag === "img")) hasImage = true;
    }
    // 富文本里带图（图 + 说明文字）也按图片消息处理，否则适配器不会去下载，只剩一个 [图片] 占位
    return { text: fixMentions(parts.join("\n")), media: hasImage ? "image" : "text" };
  }
  if (msgType === "file" && obj.file_name) return { text: `[文件:${obj.file_name}]`, media: "file" };
  const ph = PLACEHOLDER[msgType];
  return ph ? { text: ph[1], media: ph[0] } : { text: `[${msgType}消息]`, media: "other" };
}

export class FeishuAdapter implements IMAdapter {
  readonly platform = "feishu" as const;
  private client: lark.Client;
  private ws: lark.WSClient | null = null;
  private botOpenId = "";
  private names = new Map<string, string>();
  /** 群成员名字缓存：chat_id → { at, names }，10 分钟过期 */
  private chatMemberNames = new Map<string, { at: number; names: Map<string, string> }>();
  private chatTitles = new Map<string, string>();
  private chatKinds = new Map<string, "private" | "group">();
  private sink: ((m: InboundMessage) => void) | null = null;
  /** 最近处理过的 message_id / 事件键（重连后平台会重投未确认的事件） */
  private seen = new Set<string>();
  /** 串行处理入站事件：事件回调立即返回（尽快 ack，减少重投），处理按到达顺序进行 */
  private chain: Promise<void> = Promise.resolve();
  private disconnectedAt: number | null = null;
  private state: AdapterStatus["state"] = "stopped";
  private stateSince = Date.now();
  private connectedAt: number | null = null;
  private lastError: string | undefined;
  private lastErrorAt: number | undefined;
  private lastGap: AdapterGap | null = null;
  private gapChecking = false;
  /** 入站全链路计数：收到 → 去重 → 转换 → 交给 hub */
  private counters: AdapterInboundCounters = { received: 0, duplicates: 0, processed: 0, conversion_errors: 0, enqueue_errors: 0 };
  private lastEventAt: number | null = null;
  private lastInboundAt: number | null = null;
  private reconnects = 0;
  /** 最近发生过的连接 / 错误 / 漏收事件，管理台时间线用（只存状态，不存消息内容） */
  private events: AdapterEvent[] = [];
  private gapHistory: AdapterGap[] = [];
  private static readonly EVENT_LIMIT = 40;
  private static readonly GAP_LIMIT = 20;

  constructor(private opts: FeishuOptions, private log: Logger) {
    const domain = opts.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    this.client = new lark.Client({ appId: opts.appId, appSecret: opts.appSecret, domain, loggerLevel: lark.LoggerLevel.warn });
  }

  async start(sink: (m: InboundMessage) => void) {
    // 管理台可能连续点连接：已经在跑就不重复建连接
    if (this.ws || this.state === "connecting" || this.state === "connected") return;
    this.setState("connecting");
    try {
      const info: any = await this.client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
      this.botOpenId = info?.bot?.open_id ?? "";
      this.log.info(`feishu bot open_id=${this.botOpenId ? "ok" : "unknown"}`);
    } catch (e) { this.log.warn(`feishu: 获取机器人信息失败（@识别将不可用）：${(e as Error).message}`); }

    this.sink = sink;
    const handlers: Record<string, (data: any) => Promise<void>> = {
      "im.message.receive_v1": async (data) => {
        this.noteReceived();
        const id: string = data?.message?.message_id ?? "";
        if (this.markSeen(id)) return;
        this.enqueue(() => this.handleInbound(data, sink), "处理消息失败");
      },
    };
    if (this.opts.reactions) handlers["im.message.reaction.created_v1"] = async (data) => {
      this.noteReceived();
      const id = `reaction:${data?.message_id}:${data?.user_id?.open_id ?? ""}:${data?.reaction_type?.emoji_type ?? ""}:${data?.action_time ?? ""}`;
      if (this.markSeen(id)) return;
      this.enqueue(async () => {
        const m = await this.reactionToInbound(data);
        if (m) this.handoff(m, sink);
      }, "处理表情回复失败");
    };
    const dispatcher = new lark.EventDispatcher({}).register(handlers as any);
    const domain = this.opts.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    this.ws = new lark.WSClient({
      appId: this.opts.appId, appSecret: this.opts.appSecret, domain, loggerLevel: lark.LoggerLevel.warn, autoReconnect: true,
      onReady: () => {
        this.connectedAt = Date.now();
        this.disconnectedAt = null;
        this.setState("connected");
        this.record("connected", "长连接已建立");
        this.log.info("feishu: 长连接已建立");
      },
      onReconnecting: () => {
        const first = !this.disconnectedAt;
        this.disconnectedAt ??= Date.now();
        this.setState("reconnecting");
        if (first) this.record("disconnected", "长连接断开，正在重连");
        this.log.warn("feishu: 长连接重连中（不影响定时唤醒与发送，发送走 HTTP）");
      },
      onReconnected: () => {
        const from = this.disconnectedAt ?? 0;
        const to = Date.now();
        const s = from ? Math.round((to - from) / 1000) : 0;
        this.disconnectedAt = null;
        this.connectedAt = to;
        this.reconnects++;
        this.setState("connected");
        this.record("reconnected", `长连接恢复（断开约 ${s}s）`);
        this.log.info(`feishu: 长连接已恢复（断开约 ${s}s；平台只重投最近约 5 分钟的事件，更早的靠断开窗口核对）`);
        // 事件重投窗口有限：断开久了更早的消息不会再来，主动按会话扫一遍才知道漏了多少
        if (from && to - from > 2000) void this.checkGap(from, to);
      },
      onError: (e) => {
        const message = (e as Error)?.message ?? String(e);
        this.lastError = message;
        this.lastErrorAt = Date.now();
        // 同一个错误短时间会刷屏：时间线里 15 秒内只留一条
        const tail = this.events[this.events.length - 1];
        if (!(tail && tail.kind === "error" && tail.message === message && Date.now() - tail.at < 15_000))
          this.record("error", message);
        this.log.error("feishu: 长连接失败", e);
      },
    });
    try {
      await this.ws.start({ eventDispatcher: dispatcher });
    } catch (e) {
      this.ws = null;
      this.lastError = (e as Error)?.message ?? String(e);
      this.lastErrorAt = Date.now();
      this.setState("stopped");
      this.record("error", `启动长连接失败：${this.lastError}`);
      throw e;
    }
  }

  private noteReceived() {
    this.counters.received++;
    this.lastEventAt = Date.now();
  }

  /** 已经转成 InboundMessage，交给 hub；进程内计数和最后入池时间一起更新。 */
  private handoff(m: InboundMessage, sink: (m: InboundMessage) => void) {
    sink(m);
    this.counters.processed++;
    this.lastInboundAt = Date.now();
  }

  private async handleInbound(data: any, sink: (m: InboundMessage) => void) {
    let m: InboundMessage;
    try {
      m = await this.toInbound(data);
    } catch (e) {
      this.counters.conversion_errors++;
      throw e;
    }
    this.handoff(m, sink);
  }

  private record(kind: AdapterEvent["kind"], message: string) {
    this.events.push({ at: Date.now(), kind, message });
    if (this.events.length > FeishuAdapter.EVENT_LIMIT)
      this.events.splice(0, this.events.length - FeishuAdapter.EVENT_LIMIT);
  }

  /** 返回 true 表示重复（已见过） */
  private markSeen(id: string): boolean {
    if (!id) return false;
    if (this.seen.has(id)) {
      this.counters.duplicates++;
      this.log.info(`feishu: 重复投递已忽略 ${id}`);
      return true;
    }
    this.seen.add(id);
    if (this.seen.size > 5000) for (const k of [...this.seen].slice(0, 1000)) this.seen.delete(k);
    return false;
  }
  private enqueue(fn: () => Promise<void>, what: string) {
    this.chain = this.chain.then(fn).catch((e) => {
      this.counters.enqueue_errors++;
      this.log.error(`feishu: ${what}`, e);
    });
  }
  /** 测试用：直接投递一个原始事件 */
  async _deliver(event: "im.message.receive_v1", data: any) {
    this.noteReceived();
    const id: string = data?.message?.message_id ?? "";
    if (this.markSeen(id)) return;
    this.enqueue(() => {
      const sink = this.sink;
      return sink ? this.handleInbound(data, sink) : Promise.resolve();
    }, "处理消息失败");
    await this.chain;
  }

  private setState(s: AdapterStatus["state"]) {
    if (this.state === s) return;
    this.state = s;
    this.stateSince = Date.now();
  }

  status(): AdapterStatus {
    return {
      platform: this.platform,
      state: this.state,
      since: this.stateSince,
      connected_at: this.connectedAt,
      disconnected_at: this.disconnectedAt,
      ...(this.lastError ? { last_error: this.lastError } : {}),
      ...(this.lastErrorAt ? { last_error_at: this.lastErrorAt } : {}),
      last_event_at: this.lastEventAt,
      last_inbound_at: this.lastInboundAt,
      reconnects: this.reconnects,
      counters: { ...this.counters },
      events: [...this.events],
      last_gap: this.lastGap,
      gap_history: [...this.gapHistory],
    };
  }

  /** 管理台手动核对：默认最近 30 分钟，返回这次核对结果。 */
  async checkGapNow(minutes = 30): Promise<AdapterGap> {
    const mins = Math.min(Math.max(Math.round(minutes) || 30, 1), 7 * 24 * 60);
    const to = Date.now();
    return this.checkGap(to - mins * 60_000, to);
  }

  /** 断开窗口内平台有、本地没有的消息条数：用消息列表接口核对，只统计，不回填（回填会打乱 seq 顺序）。 */
  private async checkGap(from: number, to: number): Promise<AdapterGap> {
    if (this.gapChecking) return this.lastGap ?? { from, to, missed: 0, checked_at: Date.now(), error: "已有核对在进行" };
    this.gapChecking = true;
    let missed = 0;
    let chatsChecked = 0;
    let error: string | undefined;
    try {
      const chats = new Map<string, { id: string; kind: "private" | "group"; title: string }>();
      for (const c of this.opts.knownChats?.() ?? []) chats.set(c.id, c);
      for (const [id, kind] of this.chatKinds) if (!chats.has(id)) chats.set(id, { id, kind, title: this.chatTitles.get(id) ?? "" });
      chatsChecked = chats.size;
      for (const chat of chats.values()) {
        let pageToken = "";
        let pages = 0;
        try {
          do {
            const res: any = await this.client.im.v1.message.list({
              params: {
                container_id_type: "chat", container_id: chat.id,
                start_time: String(Math.floor(from / 1000)), end_time: String(Math.ceil(to / 1000)),
                sort_type: "ByCreateTimeAsc", page_size: 50,
                ...(pageToken ? { page_token: pageToken } : {}),
              },
            });
            for (const m of res?.data?.items ?? []) {
              if (m?.sender?.sender_type === "app") continue;
              if (this.opts.isStored?.(m.message_id)) continue;
              missed++;
            }
            pageToken = res?.data?.page_token ?? "";
            if (!res?.data?.has_more) break;
          } while (pageToken && ++pages < 20);
        } catch (e) { error = (e as Error).message; }
      }
    } catch (e) {
      error = (e as Error).message;
    } finally {
      this.gapChecking = false;
    }
    const gap: AdapterGap = { from, to, missed, checked_at: Date.now(), chats: chatsChecked, ...(error ? { error } : {}) };
    this.lastGap = gap;
    this.gapHistory.push(gap);
    if (this.gapHistory.length > FeishuAdapter.GAP_LIMIT)
      this.gapHistory.splice(0, this.gapHistory.length - FeishuAdapter.GAP_LIMIT);
    this.record("gap", error ? `漏收核对未完成：${error}` : missed > 0 ? `核对到 ${missed} 条未入池` : "漏收核对完成：没有漏收");
    const mins = Math.max(1, Math.round((to - from) / 60_000));
    if (missed > 0) this.log.warn(`feishu: ${mins} 分钟窗口内核对到 ${missed} 条消息本地没有（平台不会重投，已丢）`);
    else this.log.info(`feishu: ${mins} 分钟窗口核对完成：没有漏收${error ? `（部分会话核对失败：${error}）` : ""}`);
    return gap;
  }

  async stop() {
    const wasRunning = this.state !== "stopped";
    try { (this.ws as any)?.close?.(); } catch { /* ignore */ }
    this.ws = null;
    this.setState("stopped");
    if (wasRunning) this.record("disconnected", "已断开长连接");
  }

  private async toInbound(data: any): Promise<InboundMessage> {
    const msg = data.message;
    const senderOpenId: string = data.sender?.sender_id?.open_id ?? data.sender?.sender_id?.user_id ?? "unknown";
    const mentions: { key: string; name: string; id: string }[] = (msg.mentions ?? []).map((m: any) => ({ key: m.key, name: m.name, id: m.id?.open_id ?? "" }));
    for (const m of mentions) if (m.id && m.name) this.names.set(m.id, m.name);
    if (this.opts.logRawEmoji && /emotion|sticker|\[[^\]]{1,24}\]/.test(String(msg.content)))
      this.log.info(`feishu raw(${msg.message_type}): ${String(msg.content).slice(0, 400)}`);
    const { text: rawText, media } = feishuContentToText(msg.message_type, msg.content, mentions, this.opts.emoji);
    let text = rawText;
    // 图片：入池前先落盘（压缩后存 <runtimeDir>/media/inbox，容器里是 /work/media/inbox），
    // 唤醒时直接读，回复路径零等待。每张图生成稳定 id，消息文本写成 [图片#img_xxx]。
    let attachment: Attachment | null = null;
    const imageKeys = imageKeysOf(msg.message_type, msg.content);
    // 临时探针：任何非文本消息都留一行，确认到底走没走进图片分支
    if (msg.message_type !== "text") this.log.info(`feishu: 非文本消息 ${msg.message_type} → media=${media} 图${imageKeys.length}张 opts.media=${this.opts.media ? "有" : "无"}`);
    if (imageKeys.length && this.opts.media) {
      const ids = imageKeys.map((key) => mediaId("img", `${msg.message_id}:${key}`));
      this.log.info(`feishu: 图片消息 ${msg.message_id} 共 ${imageKeys.length} 张 id=${ids.join(",")}`);
      const results = await Promise.all(imageKeys.map((key, i): Promise<Attachment | null> =>
        this.downloadImage(msg.message_id, key, ids[i])
          .then((a) => (a ? { ...a, id: ids[i] } : null))
          .catch((e) => { this.log.warn(`feishu: 图片下载失败（保留 [图片] 占位）：${(e as Error).message}`); return null; }),
      ));
      const got = results.filter((x): x is Attachment => !!x);
      if (got.length) {
        attachment = got[0];
        // 富文本可能有多张图；按出现顺序把占位替换成各自的稳定 id
        let n = 0;
        text = text.replace(/\[图片\]/g, () => {
          const a = results[n++];
          return a?.id ? `[图片#${a.id}]` : "[图片]";
        });
      }
      this.log.info(`feishu: 图片${got.length ? `已落盘 ${got.length} 张（${got.map((a) => `${a.width}x${a.height} ${a.bytes}B`).join("，")}）` : "没拿到"}`);
    } else if (imageKeys.length) {
      this.log.warn("feishu: 收到图片但没有配置 media（不会下载）");
    } else if (media === "file" || media === "audio" || media === "video") {
      // 文件不自动下载：留 id 和远端信息，Agent 需要时主动拉
      attachment = fileAttachmentOf(msg.message_type, msg.content, msg.message_id);
      if (attachment?.id) {
        text = `${text}（附件id=${attachment.id}，未下载；需要时用 chat action=download id=${attachment.id}）`;
        this.log.info(`feishu: 文件消息 ${msg.message_id} id=${attachment.id} 保留待下载`);
      }
    }
    const kind = msg.chat_type === "p2p" ? "private" : "group";
    this.chatKinds.set(msg.chat_id, kind);
    return {
      platform: "feishu", external_chat_id: msg.chat_id, pool_kind: kind, pool_title: await this.chatTitle(msg.chat_id, kind),
      msg_id: msg.message_id, sender_id: senderOpenId, sender_name: await this.resolveSenderName(msg.chat_id, senderOpenId, kind),
      ts: Number(msg.create_time) || Date.now(), text, reply_to: msg.parent_id || null,
      mentions: mentions.map((m) => m.id).filter(Boolean),
      is_mention_me: !!this.botOpenId && mentions.some((m) => m.id === this.botOpenId),
      media_type: media, from_self: data.sender?.sender_type === "app" && senderOpenId === this.botOpenId,
      attachment,
    };
  }

  /** 拉取消息里的图片 → 压缩落盘（用图片 id 命名）。8 秒超时或失败返回 null，消息本身照常入池。 */
  private async downloadImage(messageId: string, imageKey: string, id: string): Promise<Attachment | null> {
    const work = (async () => {
      // 同一条富文本可能带多张图，并发下载时临时文件名要带 id，否则互相覆盖
      const tmp = path.join(os.tmpdir(), `rabbit-bot-${messageId}-${id}.img`);
      const res: any = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: imageKey },
        params: { type: "image" },
      });
      await res.writeFile(tmp);
      try { return saveImage(fs.readFileSync(tmp), this.opts.media!, id); }
      finally { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
    })();
    let timer: any;
    try {
      return await Promise.race([
        work,
        new Promise<null>((r) => { timer = setTimeout(() => { this.log.warn(`feishu: 图片下载超时 8s（${messageId}）`); r(null); }, 8000); timer.unref?.(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 按需下载文件 / 语音 / 视频，落到沙箱 files 目录；文件名用附件 id 防重名。 */
  async downloadRemote(ref: RemoteAttachment): Promise<{ path: string; bytes: number }> {
    if (!this.opts.filesDir) throw new Error("没有配置附件落盘目录（filesDir）");
    const tmp = path.join(os.tmpdir(), `rabbit-bot-${ref.message_id}-${ref.id}.file`);
    const res: any = await this.client.im.messageResource.get({
      path: { message_id: ref.message_id, file_key: ref.file_key },
      params: { type: "file" },
    });
    await res.writeFile(tmp);
    try {
      return saveFile(fs.readFileSync(tmp), this.opts.filesDir, ref.file_name, ref.id);
    } finally { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
  }

  /** 表情回复 → 一条池消息（不立即唤醒）。只处理真人的回复。 */
  private async reactionToInbound(data: any): Promise<InboundMessage | null> {
    if (data.operator_type && data.operator_type !== "user") return null;
    const key: string = data.reaction_type?.emoji_type ?? "";
    const userId: string = data.user_id?.open_id ?? data.user_id?.user_id ?? "unknown";
    const r: any = await this.client.im.v1.message.get({ path: { message_id: data.message_id } });
    const target = r?.data?.items?.[0];
    if (!target?.chat_id) return null;
    const chatId: string = target.chat_id;
    let kind = this.chatKinds.get(chatId);
    if (!kind) {
      try { const c: any = await this.client.im.v1.chat.get({ path: { chat_id: chatId } }); kind = c?.data?.chat_mode === "p2p" ? "private" : "group"; }
      catch { kind = "group"; }
      this.chatKinds.set(chatId, kind);
    }
    const e = this.opts.emoji?.byFeishuKey(key);
    const emo = e ? `[emoji:${e.id}]` : `[表情:${key}]`;
    const quoted = feishuContentToText(target.msg_type, target.body?.content ?? "{}", [], this.opts.emoji).text.replace(/\s+/g, " ").slice(0, 30);
    const mine = target.sender?.sender_type === "app" && (!this.botOpenId || target.sender?.id === this.botOpenId);
    return {
      platform: "feishu", external_chat_id: chatId, pool_kind: kind, pool_title: await this.chatTitle(chatId, kind),
      msg_id: `reaction:${data.message_id}:${userId}:${key}:${data.action_time ?? Date.now()}`,
      sender_id: userId, sender_name: await this.resolveSenderName(chatId, userId, kind), ts: Number(data.action_time) || Date.now(),
      text: `[表情回复] 给${mine ? "你" : ""}「${quoted}」点了 ${emo}`, reply_to: data.message_id,
      reaction_to: data.message_id, mentions: [],
      is_mention_me: false, media_type: "reaction", from_self: false, reaction_key: key,
    };
  }

  private async senderName(openId: string): Promise<string> {
    const cached = this.names.get(openId);
    if (cached) return cached;
    let name = `用户${openId.slice(-4)}`;
    if (this.opts.fetchSenderName) {
      try {
        const r: any = await this.client.contact.v3.user.get({ path: { user_id: openId }, params: { user_id_type: "open_id" } });
        if (r?.data?.user?.name) name = r.data.user.name;
      } catch { /* 无通讯录权限时用占位名 */ }
    }
    this.names.set(openId, name);
    return name;
  }

  /** 通讯录拿不到时的占位名：用户 + open_id 后 4 位。 */
  private isPlaceholderName(name: string): boolean {
    return /^用户[0-9A-Za-z_-]{1,8}$/.test(name);
  }

  /** 群聊里用群成员列表补名字；失败了不影响消息入池。 */
  private async resolveSenderName(chatId: string, openId: string, kind: string): Promise<string> {
    const name = await this.senderName(openId);
    if (kind !== "group" || !this.isPlaceholderName(name)) return name;
    const real = await this.memberName(chatId, openId);
    if (!real) return name;
    this.names.set(openId, real);
    return real;
  }

  private async memberName(chatId: string, openId: string): Promise<string | null> {
    const cached = this.chatMemberNames.get(chatId);
    if (!cached || Date.now() - cached.at >= MEMBER_CACHE_TTL_MS) await this.loadGroupMembers(chatId);
    return this.chatMemberNames.get(chatId)?.names.get(openId) ?? null;
  }

  private async loadGroupMembers(chatId: string): Promise<void> {
    const names = new Map<string, string>();
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < 10; page++) {
        const r: any = await this.client.im.v1.chatMembers.get({
          path: { chat_id: chatId },
          params: { member_id_type: "open_id", page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
        });
        if (typeof r?.code === "number" && r.code !== 0) throw new Error(`code=${r.code} msg=${r.msg}`);
        for (const item of r?.data?.items ?? []) {
          if (item?.member_id && item?.name) names.set(item.member_id, item.name);
        }
        if (!r?.data?.has_more || !r?.data?.page_token) break;
        pageToken = r.data.page_token;
      }
      this.chatMemberNames.set(chatId, { at: Date.now(), names });
      for (const [id, name] of names) {
        const old = this.names.get(id);
        if (!old || this.isPlaceholderName(old)) this.names.set(id, name);
      }
    } catch (e) {
      // 失败也记时间，避免每条消息都去撞接口；10 分钟后再试
      this.chatMemberNames.set(chatId, { at: Date.now(), names: this.chatMemberNames.get(chatId)?.names ?? new Map() });
      this.log.warn(`feishu: 拉取群成员失败（消息照常入池，${chatId}）：${(e as Error).message}`);
    }
  }

  private async chatTitle(chatId: string, kind: string): Promise<string> {
    if (kind === "private") return "私聊";
    const cached = this.chatTitles.get(chatId);
    if (cached) return cached;
    let title = "群聊";
    try {
      const r: any = await this.client.im.v1.chat.get({ path: { chat_id: chatId } });
      if (r?.data?.name) title = r.data.name;
    } catch { /* ignore */ }
    this.chatTitles.set(chatId, title);
    return title;
  }

  private async create(chatId: string, msgType: string, content: object): Promise<SendResult> {
    const r: any = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: msgType, content: JSON.stringify(content) },
    });
    if (r?.code !== 0 || !r?.data?.message_id) throw new Error(`飞书发送失败 code=${r?.code} msg=${r?.msg}`);
    return { msgId: r.data.message_id };
  }
  sendText(chatId: string, text: string) {
    return looksLikeMarkdown(text)
      ? this.create(chatId, "post", buildFeishuMarkdown(text))
      : this.create(chatId, "text", { text });
  }
  sendRich(chatId: string, parts: RichPart[]) { return this.create(chatId, "post", buildFeishuPost(parts)); }
  sendSticker(chatId: string, fileKey: string) { return this.create(chatId, "sticker", { file_key: fileKey }); }

  async confirm(msgId: string): Promise<boolean> {
    try {
      const r: any = await this.client.im.v1.message.get({ path: { message_id: msgId } });
      return r?.code === 0;
    } catch { return false; }
  }

  /** 审批兜底：长连接事件晚到/丢失时，轮询消息上的表情回复。 */
  async listReactions(msgId: string): Promise<MessageReaction[]> {
    const r: any = await this.client.im.v1.messageReaction.list({
      path: { message_id: msgId },
      params: { page_size: 50 },
    });
    const out: MessageReaction[] = [];
    for (const it of (r?.data?.items ?? [])) {
      if (it?.operator?.operator_type && it.operator.operator_type !== "user") continue;
      const key = it?.reaction_type?.emoji_type ?? "";
      const senderId = it?.operator?.operator_id ?? "";
      if (key && senderId) out.push({ key, senderId });
    }
    return out;
  }

  /** 给指定飞书消息贴表情回复（如 OnIt），返回 reaction_id 供本轮结束撤回。 */
  async addReaction(_chatId: string, msgId: string, emoji: string): Promise<string | null> {
    if (!msgId.startsWith("om_")) return null;
    try {
      const r: any = await this.client.im.v1.messageReaction.create({
        path: { message_id: msgId },
        data: { reaction_type: { emoji_type: emoji } },
      });
      if (r?.code !== 0) {
        this.log.warn(`feishu: 给消息 ${msgId} 贴表情 ${emoji} 失败：code=${r?.code ?? "?"} msg=${r?.msg ?? "未知错误"}`);
        return null;
      }
      const id = r?.data?.reaction_id;
      return typeof id === "string" && id ? id : null;
    } catch (e) {
      this.log.warn(`feishu: 给消息 ${msgId} 贴表情 ${emoji} 异常：${(e as Error).message}`);
      return null;
    }
  }

  /** 撤回指定飞书消息上的表情回复。 */
  async removeReaction(_chatId: string, msgId: string, reactionId: string): Promise<boolean> {
    if (!msgId.startsWith("om_") || !reactionId) return false;
    try {
      const r: any = await this.client.im.v1.messageReaction.delete({
        path: { message_id: msgId, reaction_id: reactionId },
      });
      if (r?.code !== 0) {
        this.log.warn(`feishu: 撤回消息 ${msgId} 表情 ${reactionId} 失败：code=${r?.code ?? "?"} msg=${r?.msg ?? "未知错误"}`);
        return false;
      }
      return true;
    } catch (e) {
      this.log.warn(`feishu: 撤回消息 ${msgId} 表情 ${reactionId} 异常：${(e as Error).message}`);
      return false;
    }
  }

  async recall(_chatId: string, msgId: string): Promise<RecallResult> {
    try {
      const r: any = await this.client.im.v1.message.delete({ path: { message_id: msgId } });
      if (r?.code !== 0) {
        const detail = feishuRecallError({ code: r?.code, message: r?.msg });
        this.log.warn(`feishu: 撤回消息 ${msgId} 失败：${detail}`);
        return { ok: false, error: detail };
      }
      return { ok: true };
    } catch (e) {
      const detail = feishuRecallError(e);
      this.log.warn(`feishu: 撤回消息 ${msgId} 失败：${detail}`);
      return { ok: false, error: detail };
    }
  }
}
