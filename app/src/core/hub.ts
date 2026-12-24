/**
 * 聊天池中枢：适配器 → 入池（去重、身份映射）→ 通知调度器；
 * 以及 send 工具用的“发送 → 等待确认 → 收集期间新消息”。
 */
import type { IMAdapter } from "../adapters/types.ts";
import type { AdapterStatus } from "../adapters/types.ts";
import type { Config } from "../config.ts";
import { Store } from "./db.ts";
import { parseEmoji, type EmojiTable } from "./emoji.ts";
import { isOwnerId } from "./owners.ts";
import { waitBefore, visibleLen } from "./pacing.ts";
import type { RichPart } from "../adapters/types.ts";
import type { Logger } from "./logger.ts";
import type { Scheduler } from "./scheduler.ts";
import type { InboundMessage, Platform, Pool, StoredMessage } from "../types.ts";
import type { ProposeResult, ReviewDecision, SendReviewRequest } from "./send-review.ts";
import path from "node:path";

export interface SendOutcome {
  ok: boolean;
  error?: string;
  /** true = 已进审核队列，主人批准后才会真正发到目标聊天 */
  queuedForReview?: boolean;
  /** 审核序号（queuedForReview=true 时有值） */
  reviewId?: number;
  /** true = 没发出去，因为发之前来了新消息，把话原样退回去让她重新判断 */
  held?: boolean;
  /** held 时被压住的那句（原样） */
  heldText?: string;
  sentParts: { kind: "text" | "sticker" | "image"; content: string; msgId: string; confirmed: boolean }[];
  newMessages: StoredMessage[];
}

export interface RecallOutcome {
  ok: boolean;
  error?: string;
  /** 撤回的消息 id（失败时也有，方便定位） */
  msgId?: string;
  /** 被撤回消息的内容（失败时也有） */
  text?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 入站全链路计数：平台事件到 hub 之后，去重 / 审批拦截 / 入库各自多少。 */
export interface HubInboundStats {
  attempts: number;
  stored: number;
  duplicates: number;
  self: number;
  approval_handled: number;
  last_stored_at: number | null;
}

/** 撤回用定位串：消息开头 5 个字符；不足 5 个字符时就是全文。 */
function recallHead(text: string): string {
  const chars = Array.from(text ?? "");
  return chars.slice(0, Math.min(5, chars.length)).join("");
}

export class Hub {
  privatePool?: string;
  allowRead?: (pool: string) => boolean;
  verifyRecipient?: (pool: string) => Promise<boolean>;
  onPrivateSendBlocked?: (reason: "superseded" | "unverified" | "uncertain") => void;
  private adapters = new Map<string, IMAdapter>();
  private inbound = new Map<string, HubInboundStats>();
  /** 投递节奏的基准：上一条发出的时刻和可见字数（见 core/pacing.ts） */
  private lastSendAt = 0;
  private lastSendLen = 0;
  scheduler: Scheduler | null = null;
  /** 审批闸门：入站先过它，命中的不进池、不进她的上下文（见 core/approval.ts） */
  approval?: { tryHandle(m: InboundMessage): boolean };
  /** 出站审核：这个池要不要审由 App 按配置实时判断；要审时先提交预览，贴 OK 才真正发 */
  review?: {
    shouldReview(poolId: string): boolean;
    propose(req: SendReviewRequest): Promise<ProposeResult>;
  };
  /** 入站前置控制（/stop 强制打断、运行中 steer-in）；返回 true 表示已接管，不再进常规调度 */
  onInboundControl?: (saved: StoredMessage, pool: Pool) => boolean;
  /** 每次 send 的回调（日志/测试）；seq 是最后一段消息的本地序号 */
  onSent?: (
    poolId: string,
    text: string,
    seq?: number,
    timing?: { startedAt: number; finishedAt: number; pacingMs: number; confirmWaitMs: number },
  ) => void;
  /** 被 takeUnread 消费掉、但还没喂给模型的图片消息（send 的"期间新消息"会顺带把游标推过图片） */
  private pendingMedia: StoredMessage[] = [];

  constructor(private store: Store, private cfg: Config, private log: Logger, readonly emoji: EmojiTable) {}

  addAdapter(a: IMAdapter) { this.adapters.set(a.platform, a); }
  getAdapter(platform: string): IMAdapter | undefined { return this.adapters.get(platform); }
  /** 管理台连接/断开：只动指定平台，不影响其他适配器 */
  async startAdapter(platform: string) {
    const a = this.adapters.get(platform);
    if (!a) throw new Error(`没有 ${platform} 适配器`);
    await a.start((m) => this.ingest(m));
  }
  async stopAdapter(platform: string) {
    const a = this.adapters.get(platform);
    if (a) await a.stop();
  }
  /** 移除发送路径，避免删除凭据后仍用旧实例发消息。 */
  async removeAdapter(platform: string) {
    const adapter = this.adapters.get(platform);
    this.adapters.delete(platform);
    await adapter?.stop();
  }
  /** 换一份适配器（如凭据更新后重建）：先停旧的，再挂新的并启动 */
  async replaceAdapter(a: IMAdapter, start = true) {
    const old = this.adapters.get(a.platform);
    if (old && old !== a) await old.stop();
    this.adapters.set(a.platform, a);
    if (start) await a.start((m) => this.ingest(m));
  }
  /** 给管理台顶栏 / 飞书对接页用：各适配器连接状态；不返回消息内容 */
  adapterStatus(): AdapterStatus[] {
    const out: AdapterStatus[] = [];
    for (const a of this.adapters.values()) {
      try { const s = a.status?.(); if (s) out.push(s); } catch { /* 状态读取失败不影响收发 */ }
    }
    return out;
  }
  /** hub 侧入站计数：与适配器计数互补，能看到平台事件有没有真的落库。 */
  inboundStats(platform: string): HubInboundStats {
    return { ...(this.inbound.get(platform) ?? { attempts: 0, stored: 0, duplicates: 0, self: 0, approval_handled: 0, last_stored_at: null }) };
  }
  private statsFor(platform: string): HubInboundStats {
    let st = this.inbound.get(platform);
    if (!st) {
      st = { attempts: 0, stored: 0, duplicates: 0, self: 0, approval_handled: 0, last_stored_at: null };
      this.inbound.set(platform, st);
    }
    return st;
  }
  async startAdapters() {
    // 单个平台连不上（凭据过期、网络问题）不能拖垮整个服务：管理台还要能起来改配置
    for (const a of this.adapters.values()) {
      try { await a.start((m) => this.ingest(m)); }
      catch (e) { this.log.error(`适配器 ${a.platform} 启动失败（服务继续启动）`, e); }
    }
  }
  async stopAdapters() { for (const a of this.adapters.values()) await a.stop(); }

  /** 入池；返回入库后的消息（重复则 null） */
  ingest(m: InboundMessage): StoredMessage | null {
    const st = this.statsFor(m.platform);
    st.attempts++;
    // 只有闸门明确认领的审批裁决才不进池；同一聊天里的正常消息照常入池
    if (this.approval?.tryHandle(m)) { st.approval_handled++; return null; }
    const saved = this.store.insertMessage(m);
    if (!saved) {
      st.duplicates++;
      if (!m.from_self) this.log.info(`重复消息已忽略（平台重投？）${m.platform}:${m.msg_id}`);
      return null;
    }
    if (saved.from_self) { st.self++; return saved; }
    st.stored++;
    st.last_stored_at = Date.now();
    const pool = this.store.getPool(saved.pool_id)!;
    // 群聊和私聊是两种节奏：
    //   私聊＝对话，消息进来就该醒（表情回复除外，等 tick 省 token）
    //   群聊＝默认潜水，攒到 tick 周期一起看；只有被 @ 才立刻看这一屏
    //          （"被点到名"是别人明确在跟你说话，等 tick 就错过了对话时机）
    //   主人没有特权：谁的消息都一样等 tick，标 [主人] 只是给她一个"这是谁"的线索
    //   群聊唤醒间隔 = 0（scheduler.tickMs）时群消息只入池，被 @ 也不唤醒
    const groupWakeOff = pool.kind === "group" && (this.cfg.scheduler.tickMs ?? 0) <= 0;
    const urgent = !groupWakeOff && saved.media_type !== "reaction" && (pool.kind === "private" || saved.is_mention_me);
    const where = pool.kind === "private"
      ? "私聊"
      : groupWakeOff
        ? "群聊：不唤醒"
        : saved.is_mention_me
          ? "群聊被@：立刻看"
          : "群聊：等 tick";
    const who = this.store.userDisplayName(saved.platform, saved.sender_id) || saved.sender_name;
    if (this.privatePool !== saved.pool_id) this.log.info(`入池 ${saved.pool_id} #${saved.seq} ${who}: ${saved.text.slice(0, 60)}〔${where}〕`);
    if (this.onInboundControl?.(saved, pool)) return saved;
    this.scheduler?.onMessage(
      saved.pool_id,
      urgent,
      pool.kind === "private" ? "私聊新消息" : groupWakeOff ? "群聊唤醒已关闭" : "群聊被@",
      pool.kind === "private" ? "private" : "group",
      pool.kind === "group" && saved.is_mention_me && !groupWakeOff,
    );
    return saved;
  }

  /**
   * 直接往某个聊天发一条系统通知：不走节奏、不触发唤醒。
   * remember=true 时按「自己发的消息」入池，她下次醒来能看见（任务审批用）。
   * 默认不入池：host shell 审批提示属于「不该变成聊天素材」的那类（见 docs/SPEC-host-shell-approval.md）。
   */
  async sendSystem(
    platform: string,
    chatId: string,
    text: string,
    opts: { remember?: boolean; meta?: Record<string, unknown> } = {},
  ): Promise<{ ok: boolean; error?: string; msgId?: string }> {
    const adapter = this.adapters.get(platform);
    if (!adapter) return { ok: false, error: `平台 ${platform} 没有可用的适配器` };
    try {
      // msgId 要往上带：审批闸门靠它认「表情贴在哪一条上」
      const r = await adapter.sendText(chatId, text);
      if (opts.remember) this.rememberSystem(adapter.platform, chatId, text, r?.msgId, opts.meta);
      return { ok: true, msgId: r?.msgId };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * 系统通知也要按「自己发的消息」入池，下一次唤醒时她才看得到自己发过什么。
   *
   * Matrix 靠 sync 把机器人自己的消息回灌，本来就是入池的；飞书不会回投自己发的消息，
   * 同一个通知在飞书里等于被隐藏——她看不到审批提示和裁决回执，接不上后面的对话。
   * 这里显式补一条 from_self（不是未读、不触发唤醒），把两边行为对齐。
   */
  private rememberSystem(platform: Platform, chatId: string, text: string, msgId?: string, meta?: Record<string, unknown>) {
    const pool = this.store.getPool(Store.poolIdFor(platform, chatId));
    if (!pool) return; // 没聊过的聊天不凭空建池
    this.store.insertMessage({
      platform, external_chat_id: chatId, pool_kind: pool.kind, pool_title: pool.title,
      msg_id: msgId || `system:${platform}:${chatId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      sender_id: "self", sender_name: this.cfg.agent.name, ts: Date.now(), text, reply_to: null,
      mentions: [], is_mention_me: false, media_type: "text", from_self: true, meta: meta ?? null,
    });
  }

  /** 收集所有池的未读并推进游标（send 返回值、唤醒时读池都走这里） */
  takeUnread(poolIds?: string[], opts: { excludeTask?: boolean } = {}): StoredMessage[] {
    // 群聊唤醒间隔 = 0：群消息只入池、不参与任何唤醒（包括私聊唤醒时顺带读池），
    // 避免她在私聊里醒来却顺手回了一个没被唤醒的群。显式指定池（任务等）不受影响。
    const groupOff = (this.cfg.scheduler?.tickMs ?? 0) <= 0;
    const ids = (poolIds ?? this.store.poolsWithUnread())
      .filter((id) => !(poolIds === undefined && groupOff && this.store.getPool(id)?.kind === "group"));
    const out: StoredMessage[] = [];
    for (const id of ids) {
      if (this.allowRead && !this.allowRead(id)) continue;
      // Private messages arriving during tool execution must keep their cursor until a verified wake.
      if (opts.excludeTask && id === this.privatePool) continue;
      // 任务池事件只是进度，不是「他又说话了」：send 时不拿它打断正常对话
      if (opts.excludeTask && this.store.getPool(id)?.kind === "task") continue;
      const msgs = this.store.unread(id, this.cfg.context.maxUnreadPerPool);
      if (!msgs.length) continue;
      out.push(...msgs);
      // 图片消息额外留一份：send 的"期间新消息"会顺带把游标推过它，那一轮只拿到文字，
      // 不留档的话这张图永远不会进任何一轮 prompt
      for (const m of msgs) if (m.media_type === "image" && m.attachment) this.rememberPendingMedia(m);
      // 游标推进到池内最新（含被截断的旧消息，避免无限堆积）
      this.store.advanceCursor(id, Math.max(msgs[msgs.length - 1].seq, this.store.maxSeq(id)));
    }
    return out;
  }

  private rememberPendingMedia(m: StoredMessage) {
    if (this.pendingMedia.some((x) => x.seq === m.seq)) return;
    this.pendingMedia.push(m);
    if (this.pendingMedia.length > 20) this.pendingMedia.splice(0, this.pendingMedia.length - 20);
  }

  /** 取出还没给模型看过的图片消息（取完清空） */
  takePendingMedia(): StoredMessage[] {
    const out = this.pendingMedia.filter(m => !this.allowRead || this.allowRead(m.pool_id));
    this.pendingMedia = this.pendingMedia.filter(m => !out.includes(m));
    return out;
  }

  /**
   * 按消息里的附件 id 主动下载远端文件（飞书文件默认不落盘）。
   * 下载成功后回写 attachment，后续再要直接返回本地路径。
   */
  async downloadAttachment(id: string): Promise<{ ok: boolean; path?: string; bytes?: number; name?: string; error?: string }> {
    const key = id.trim();
    if (!key) return { ok: false, error: "缺少附件 id" };
    const found = this.store.findAttachment(key);
    if (!found) return { ok: false, error: `没有这个附件 id：${key}（消息里会写成 file_xxx）` };
    const { message, attachment } = found;
    if (attachment.path) return { ok: true, path: attachment.path, bytes: attachment.bytes, name: path.basename(attachment.path) };
    const remote = attachment.remote;
    if (!remote) return { ok: false, error: "这个附件没有可下载的远端信息" };
    const adapter = this.adapters.get(message.platform);
    if (!adapter?.downloadRemote) return { ok: false, error: `平台 ${message.platform} 不支持主动下载附件` };
    try {
      const saved = await adapter.downloadRemote(remote);
      this.store.updateAttachment(message.seq, { ...attachment, path: saved.path, bytes: saved.bytes, remote: null });
      return { ok: true, path: saved.path, bytes: saved.bytes, name: path.basename(saved.path) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * 撤回自己发出的一条消息。用消息开头的 5 个字符定位（不足 5 个字符就写全文），
   * 同前缀取最近的一条。平台失败原因原样带回（权限、时限、已删除等），不要吞成 false。
   */
  async recall(poolRef: string, prefix?: string): Promise<RecallOutcome> {
    const pool = this.store.resolvePool(poolRef);
    if (!pool) return { ok: false, error: `未知的池 ${poolRef}` };
    const adapter = this.adapters.get(pool.platform);
    if (!adapter) return { ok: false, error: `平台 ${pool.platform} 没有可用的适配器` };
    if (!adapter.recall) return { ok: false, error: `平台 ${pool.platform} 不支持撤回消息` };

    const key = String(prefix ?? "").trim();
    if (!key) return { ok: false, error: "撤回哪条：给消息开头的 5 个字符（不足 5 个字符就给全文）" };

    // 最近 200 条，从新往旧找；同前缀取最新一条
    const recent = this.store.recentMessages(pool.pool_id, 200).reverse();
    const target = recent.find((m) => m.from_self && recallHead(m.text) === key);
    if (!target) {
      const other = recent.find((m) => !m.from_self && recallHead(m.text) === key);
      if (other) return { ok: false, msgId: other.msg_id, text: other.text, error: "只能撤回自己发出的消息" };
      return { ok: false, error: `没有找到开头是「${key}」的你发出的消息（要写开头的 5 个字符，不足 5 个字符写全文）` };
    }

    try {
      const r = await adapter.recall(pool.external_id, target.msg_id);
      if (!r.ok) return { ok: false, msgId: target.msg_id, text: target.text, error: r.error ?? "平台没有返回失败原因" };
      this.log.info(`已撤回 ${pool.pool_id} ${target.msg_id}: ${target.text.slice(0, 40)}`);
      return { ok: true, msgId: target.msg_id, text: target.text };
    } catch (e) {
      return { ok: false, msgId: target.msg_id, text: target.text, error: (e as Error).message };
    }
  }

  /** 目标池里的「未通过」事件：以调度器身份留痕，下一轮读池时 agent 能看到。 */
  private emitUnsent(pool: Pool, content: string, decision: ReviewDecision): void {
    const preview = content.replace(/\s+/g, " ").trim();
    const shown = Array.from(preview).length > 60 ? `${Array.from(preview).slice(0, 60).join("")}…` : preview;
    const why = decision === "timeout" ? "超时未裁决，按不发送处理" : "主人驳回，不发送";
    const text = `发送审核未通过：你发给「${this.store.poolDisplayTitle(pool)}」的消息没有发出（${why}）。原内容：「${shown}」`;
    const now = Date.now();
    const saved = this.store.insertMessage({
      platform: pool.platform, external_chat_id: pool.external_id, pool_kind: pool.kind, pool_title: pool.title,
      msg_id: `send-review-unsent:${pool.pool_id}:${now}:${Math.random().toString(36).slice(2, 8)}`,
      sender_id: "dispatcher", sender_name: "调度器", ts: now, text, reply_to: null,
      mentions: [], is_mention_me: false, media_type: "text", from_self: false,
    });
    if (saved) this.log.info(`发送审核未通过：已写入调度器事件 ${this.store.poolAlias(pool.pool_id)} #${saved.seq}`);
  }

  /** send(pool, content)：审核 → 表情解析 → 发送 → 等待约 1 秒确认 → 收集期间新消息 */
  async send(
    poolRef: string,
    content: string,
    opts: { internal?: boolean; reviewed?: boolean; direct?: boolean } = {},
  ): Promise<SendOutcome> {
    const sendStartedAt = Date.now();
    let pacingMs = 0;
    const pool = this.store.resolvePool(poolRef);
    if (!pool) return { ok: false, error: `未知的池 ${poolRef}`, sentParts: [], newMessages: [] };
    const adapter = this.adapters.get(pool.platform);
    if (!adapter) return { ok: false, error: `平台 ${pool.platform} 没有可用的适配器`, sentParts: [], newMessages: [] };
    if (!content.trim()) return { ok: false, error: "内容为空", sentParts: [], newMessages: [] };

    // 节奏：想是一次想完的，发要一条一条发。系统提示不排队（那是通知，不是她说话）
    if (!opts.internal && !opts.direct && this.cfg.send.pacing?.enabled) {
      const wait = waitBefore(this.lastSendLen, this.lastSendAt, Date.now());
      if (wait > 0) {
        pacingMs = wait;
        await sleep(wait);
      }
    }

    // 这期间他要是又说话了，这一句就先压住不发。
    // 她是在「上一条消息」的基础上想好这几句的；人已经补了新信息，
    // 照着旧前提继续说是最像机器的一件事。原话退回去，让她看完再决定发不发、改不改。
    // direct=true（外部 UFA 显式指定目标池发送）不做跨池拦截，避免被忽略的群聊未读挡住发送。
    if (!opts.internal && !opts.reviewed && !opts.direct) {
      const fresh = this.takeUnread(undefined, { excludeTask: true });
      if (fresh.length) {
        return { ok: false, held: true, heldText: content, error: "发之前来了新消息", sentParts: [], newMessages: fresh };
      }
    }

    const privateChat = pool.pool_id === this.privatePool;
    // 私聊补充消息只由下一次核验后的唤醒消费。成员查询期间也可能有新消息到达。
    const pending = () => privateChat && this.store.unreadCount(pool.pool_id) > 0;
    const verified = !pending() && (!this.verifyRecipient || await this.verifyRecipient(pool.pool_id));
    if (pending()) {
      this.onPrivateSendBlocked?.("superseded");
      return { ok:false, error:"有新消息，旧回复已暂停。结束本轮，系统会合并处理，不要重发。", sentParts:[], newMessages:[] };
    }
    if (!verified) {
      if (privateChat) this.onPrivateSendBlocked?.("unverified");
      return { ok:false, error:"无法核实私聊接收人，结束本轮，不要重发。", sentParts:[], newMessages:[] };
    }
    // 出站审核：这里只把预览发到审批聊天，目标聊天一个字都还没收到。
    // 主人贴 OK 后 gate 会再调一次 send({ reviewed: true }) 真正发送。
    if (!opts.internal && !opts.reviewed && this.review?.shouldReview(pool.pool_id)) {
      if (pool.pool_id === this.privatePool)
        return {ok:false,error:"私聊内容不转入审核房",sentParts:[],newMessages:[]};
      const r = await this.review.propose({
        platform: pool.platform,
        chatId: pool.external_id,
        poolRef: pool.pool_id,
        poolTitle: this.store.poolDisplayTitle(pool),
        kind: pool.kind,
        content,
        deliver: async () => {
          const sent = await this.send(poolRef, content, { reviewed: true, direct: opts.direct });
          return { ok: sent.ok, error: sent.error };
        },
        notifyUnsent: (decision) => this.emitUnsent(pool, content, decision),
      });
      if (r.queued) {
        return { ok: true, queuedForReview: true, reviewId: r.id, sentParts: [], newMessages: [] };
      }
      return { ok: false, error: r.error ?? "发送审核不可用，这条没有发", sentParts: [], newMessages: [] };
    }

    const parts: SendOutcome["sentParts"] = [];
    // 把片段组装成消息：文字+内置表情合成一条（富文本），表情包单独一条
    let rich: RichPart[] = [];
    const flush = async () => {
      if (!rich.length) return;
      const chunk = rich; rich = [];
      const asText = chunk.map((p) => (p.type === "text" ? p.text : `[emoji:${p.id}]`)).join("");
      if (chunk.some((p) => p.type === "emoji") && adapter.sendRich) {
        const r = await adapter.sendRich(pool.external_id, chunk);
        parts.push({ kind: "text", content: asText, msgId: r.msgId, confirmed: false });
      } else {
        const r = await adapter.sendText(pool.external_id, asText, privateChat ? async () =>
          !pending() && !!await this.verifyRecipient?.(pool.pool_id) && !pending() : undefined);
        parts.push({ kind: "text", content: asText, msgId: r.msgId, confirmed: false });
      }
    };
    try {
      for (const seg of parseEmoji(content, this.emoji)) {
        if (seg.type === "text") rich.push({ type: "text", text: seg.text });
        else if (seg.entry.sticker && adapter.sendSticker) {
          await flush();
          const r = await adapter.sendSticker(pool.external_id, seg.entry.sticker);
          parts.push({ kind: "sticker", content: `[emoji:${seg.id}]`, msgId: r.msgId, confirmed: false });
        } else if (seg.entry.feishu) rich.push({ type: "emoji", id: seg.id, key: seg.entry.feishu });
        else rich.push({ type: "text", text: `[emoji:${seg.id}]` });
      }
      await flush();
    } catch (e) {
      if (privateChat) this.onPrivateSendBlocked?.("uncertain");
      this.log.error(`发送失败 ${pool.pool_id}`, e);
      return { ok: false, error: (e as Error).message, sentParts: parts, newMessages: opts.internal || opts.reviewed || opts.direct ? [] : this.takeUnread(undefined, { excludeTask: true }) };
    }
    // 节奏的基准：这一条发出去的时刻和长度，决定下一条要等多久
    if (!opts.internal && parts.length) {
      this.lastSendAt = Date.now();
      this.lastSendLen = visibleLen(content);
    }

    // Matrix 返回 event_id 即确认。隔离私聊不会借等待窗口消费后续消息。
    const confirmWaitMs = privateChat && adapter.platform === "matrix" ? 0 : Math.max(0, this.cfg.send.confirmWaitMs);
    if (confirmWaitMs > 0) await sleep(confirmWaitMs);
    let lastSeq = 0;
    for (const p of parts) {
      p.confirmed = adapter.confirm && (this.cfg.send.confirmViaApi || adapter.platform === "mock") ? await adapter.confirm(p.msgId) : true;
      // 自己发的消息也入池（from_self），保证池里是完整对话；
      // internal=true 的是系统提示（额度用尽等）：入库留痕，但 recentMessages 会排掉，不污染上下文
      const saved = this.store.insertMessage({
        platform: pool.platform, external_chat_id: pool.external_id, pool_kind: pool.kind, msg_id: p.msgId,
        sender_id: "self", sender_name: this.cfg.agent.name, ts: Date.now(), text: p.content, reply_to: null,
        mentions: [], is_mention_me: false, media_type: p.kind === "sticker" ? "sticker" : "text", from_self: true,
        internal: opts.internal === true,
      });
      if (saved) lastSeq = saved.seq;
    }
    this.scheduler?.markActive();
    this.onSent?.(pool.pool_id, content, lastSeq || undefined, {
      startedAt: sendStartedAt,
      finishedAt: Date.now(),
      pacingMs,
      confirmWaitMs,
    });
    // internal 的系统提示不能吃掉未读：它只是通知，用户的话还得等下次唤醒去读。
    // reviewed 是审核通过后的补发，此刻没有一轮 agent 在等返回值；吃掉未读会让新消息
    // 既没进下一轮 prompt、也不再触发唤醒。留着，交给调度器下一次唤醒去读。
    return { ok: true, sentParts: parts, newMessages: opts.internal || opts.reviewed || opts.direct ? [] : this.takeUnread(undefined, { excludeTask: true }) };
  }

  /** sendImage(pool, filePath, opts)：发送原生图片（目前 Matrix 等支持的平台走 m.image） */
  async sendImage(
    poolRef: string,
    filePath: string,
    opts: { caption?: string; mime?: string; internal?: boolean; direct?: boolean } = {},
  ): Promise<SendOutcome> {
    const sendStartedAt = Date.now();
    let pacingMs = 0;
    const pool = this.store.resolvePool(poolRef);
    if (!pool) return { ok: false, error: `未知的池 ${poolRef}`, sentParts: [], newMessages: [] };
    const adapter = this.adapters.get(pool.platform);
    if (!adapter) return { ok: false, error: `平台 ${pool.platform} 没有可用的适配器`, sentParts: [], newMessages: [] };
    if (this.verifyRecipient && !await this.verifyRecipient(pool.pool_id))
      return {ok:false,error:"当前私聊绑定无效",sentParts:[],newMessages:[]};
    if (!adapter.sendImage) {
      return { ok: false, error: `平台 ${pool.platform} 暂不支持直接发图片`, sentParts: [], newMessages: [] };
    }
    const caption = opts.caption?.trim() || undefined;
    const label = caption ? `[图片：${caption}]` : `[图片：${path.basename(filePath)}]`;

    if (!opts.internal && !opts.direct && this.cfg.send.pacing?.enabled) {
      const wait = waitBefore(this.lastSendLen, this.lastSendAt, Date.now());
      if (wait > 0) {
        pacingMs = wait;
        await sleep(wait);
      }
    }

    if (!opts.internal && !opts.direct) {
      const fresh = this.takeUnread(undefined, { excludeTask: true });
      if (fresh.length) {
        return { ok: false, held: true, heldText: label, error: "发之前来了新消息", sentParts: [], newMessages: fresh };
      }
    }

    let msgId: string;
    try {
      const r = await adapter.sendImage(pool.external_id, filePath, { caption, mime: opts.mime });
      msgId = r.msgId;
    } catch (e) {
      this.log.error(`发送图片失败 ${pool.pool_id}`, e);
      return {
        ok: false,
        error: (e as Error).message,
        sentParts: [],
        newMessages: opts.internal || opts.direct ? [] : this.takeUnread(undefined, { excludeTask: true }),
      };
    }

    if (!opts.internal) {
      this.lastSendAt = Date.now();
      this.lastSendLen = visibleLen(label);
    }

    const confirmWaitMs = Math.max(0, this.cfg.send.confirmWaitMs);
    if (confirmWaitMs > 0) await sleep(confirmWaitMs);
    const confirmed = adapter.confirm && (this.cfg.send.confirmViaApi || adapter.platform === "mock")
      ? await adapter.confirm(msgId)
      : true;
    const saved = this.store.insertMessage({
      platform: pool.platform,
      external_chat_id: pool.external_id,
      pool_kind: pool.kind,
      msg_id: msgId,
      sender_id: "self",
      sender_name: this.cfg.agent.name,
      ts: Date.now(),
      text: label,
      reply_to: null,
      mentions: [],
      is_mention_me: false,
      media_type: "image",
      from_self: true,
      internal: opts.internal === true,
    });
    this.scheduler?.markActive();
    this.onSent?.(pool.pool_id, label, saved?.seq || undefined, {
      startedAt: sendStartedAt,
      finishedAt: Date.now(),
      pacingMs,
      confirmWaitMs,
    });
    return {
      ok: true,
      sentParts: [{ kind: "image", content: label, msgId, confirmed }],
      newMessages: opts.internal || opts.direct ? [] : this.takeUnread(undefined, { excludeTask: true }),
    };
  }
}
