/**
 * 消息 intake（进入本轮唤醒）时的「在做了」表情回复跟踪器。
 *
 * 参考 erp-gva / super-agent 的 turn lifecycle 设计：
 * - 不在入池（debounce / 等 tick）时贴表情，只在真正被本轮消费处理时贴；
 * - 每个会话池只给本轮最后一条用户消息贴（运行中 steer 进新消息时可补贴新消息）；
 * - 本轮结束时撤回该轮贴过的所有表情；若贴表情请求在本轮结束后才返回，立即补撤；
 * - 任何平台错误只记告警日志，绝不影响主流程。
 */
import type { IMAdapter } from "../adapters/types.ts";
import type { Logger } from "./logger.ts";
import type { Platform, Pool, StoredMessage } from "../types.ts";

export interface AckReactionConfig {
  enabled: boolean;
  feishuEmoji?: string;
  matrixEmoji?: string;
}

interface AckRecord {
  platform: Platform;
  chatId: string;
  msgId: string;
  reactionId: string;
}

interface TurnState {
  ended: boolean;
  marked: Set<string>;
  records: AckRecord[];
  createdAt: number;
}

const MAX_TURN_AGE_MS = 15 * 60_000;

export class AckReactionTracker {
  private turns = new Map<string, TurnState>();
  private getConfig: () => AckReactionConfig | undefined;
  private getAdapter: (platform: string) => IMAdapter | undefined;
  private getPool: (poolId: string) => Pool | undefined;
  private log: Logger;
  private now: () => number;

  constructor(
    getConfig: () => AckReactionConfig | undefined,
    getAdapter: (platform: string) => IMAdapter | undefined,
    getPool: (poolId: string) => Pool | undefined,
    log: Logger,
    now: () => number = () => Date.now(),
  ) {
    this.getConfig = getConfig;
    this.getAdapter = getAdapter;
    this.getPool = getPool;
    this.log = log;
    this.now = now;
  }

  private emojiFor(platform: Platform): string | null {
    const cfg = this.getConfig();
    if (!cfg?.enabled) return null;
    if (platform === "feishu") return (cfg.feishuEmoji ?? "").trim() || "OnIt";
    if (platform === "matrix") return (cfg.matrixEmoji ?? "").trim() || "👀";
    return null;
  }

  /** 给本轮 messages 中每个私聊/群聊池的最后一条用户消息贴表情（异步不阻塞主流程）。 */
  markMessages(turnId: string, messages: StoredMessage[]): void {
    const cfg = this.getConfig();
    if (!cfg?.enabled || !turnId || !messages.length) return;
    this.cleanupExpired();

    // 按会话池取 seq 最大的非自己、非表情回复消息
    const latestByPool = new Map<string, { msg: StoredMessage; pool: Pool }>();
    for (const m of messages) {
      if (m.from_self || m.media_type === "reaction" || !m.msg_id) continue;
      const pool = this.getPool(m.pool_id);
      if (!pool || (pool.kind !== "private" && pool.kind !== "group")) continue;
      const prev = latestByPool.get(m.pool_id);
      if (!prev || m.seq >= prev.msg.seq) latestByPool.set(m.pool_id, { msg: m, pool });
    }
    if (!latestByPool.size) return;

    let state = this.turns.get(turnId);
    if (!state) {
      state = { ended: false, marked: new Set(), records: [], createdAt: this.now() };
      this.turns.set(turnId, state);
    }
    if (state.ended) return;

    for (const { msg: m, pool } of latestByPool.values()) {
      const dedupeKey = `${m.platform}:${m.msg_id}`;
      if (state.marked.has(dedupeKey)) continue;
      const emoji = this.emojiFor(m.platform);
      const adapter = this.getAdapter(m.platform);
      if (!emoji || !adapter?.addReaction) continue;
      const chatId = pool.external_id;
      const msgId = m.msg_id;
      const platform = m.platform;
      state.marked.add(dedupeKey);

      void adapter.addReaction(chatId, msgId, emoji)
        .then((reactionId) => {
          if (!reactionId) return;
          if (state!.ended) {
            // 极短轮次：addReaction 返回时本轮已结束，立刻补撤避免表情残留
            void adapter.removeReaction?.(chatId, msgId, reactionId).catch((e) => {
              this.log.warn(`补撤「在做了」表情失败 ${platform}:${msgId}：${(e as Error).message}`);
            });
            return;
          }
          state!.records.push({ platform, chatId, msgId, reactionId });
        })
        .catch((e) => {
          this.log.warn(`贴「在做了」表情失败 ${platform}:${msgId}：${(e as Error).message}`);
        });
    }
  }

  /** 本轮结束时撤回该轮记录的所有表情回复。 */
  async clearTurn(turnId: string): Promise<number> {
    const state = this.turns.get(turnId);
    if (!state) return 0;
    state.ended = true;
    this.turns.delete(turnId);
    const records = state.records;
    if (!records.length) return 0;
    const results = await Promise.allSettled(records.map(async (rec) => {
      const adapter = this.getAdapter(rec.platform);
      if (!adapter?.removeReaction) return false;
      return adapter.removeReaction(rec.chatId, rec.msgId, rec.reactionId);
    }));
    let removed = 0;
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) removed++;
      else if (r.status === "rejected") {
        this.log.warn(`撤回「在做了」表情异常：${(r.reason as Error)?.message ?? r.reason}`);
      }
    }
    return removed;
  }

  private cleanupExpired(): void {
    const cutoff = this.now() - MAX_TURN_AGE_MS;
    for (const [id, st] of this.turns) {
      if (st.createdAt < cutoff) this.turns.delete(id);
    }
  }
}
