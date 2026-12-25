/** IM 适配层插件接口：飞书、Matrix 是实现，mock 用于本地模拟/测试。 */
import type { InboundMessage, Platform, RemoteAttachment } from "../types.ts";

export interface SendResult { msgId: string }

/** 撤回结果：失败时把平台原因带回来（code/msg、权限、超时等），不要只回 false */
export interface RecallResult { ok: boolean; error?: string }

/** 一条消息内的富文本片段：文字 + 平台内置表情 */
export type RichPart = { type: "text"; text: string } | { type: "emoji"; id: string; key: string };

/** 某条消息上的一个表情回复（审批兜底轮询用）。key 是平台原始表情标识。 */
export interface MessageReaction { key: string; senderId: string }

/** 断开重连后核对出的漏收窗口：missed 是平台有、本地没有的条数（表情回复不在此列） */
export interface AdapterGap { from: number; to: number; missed: number; checked_at: number; chats?: number; error?: string }

/** 连接健康时间线：状态变化、错误、漏收核对，给管理台看最近发生过什么 */
export interface AdapterEvent {
  at: number;
  kind: "connected" | "disconnected" | "reconnected" | "error" | "gap";
  message: string;
}

/** 入站全链路计数：收到事件 → 去重 → 转换 → 交给上层入池 */
export interface AdapterInboundCounters {
  received: number;
  duplicates: number;
  processed: number;
  conversion_errors: number;
  enqueue_errors: number;
}

/** 适配器连接状态：给管理台显示，不包含消息内容 */
export interface AdapterStatus {
  platform: Platform;
  state: "connecting" | "connected" | "reconnecting" | "stopped";
  /** 进入当前状态的时刻 */
  since: number;
  connected_at: number | null;
  disconnected_at: number | null;
  last_error?: string;
  last_error_at?: number;
  /** 最近一次收到平台事件的时刻（含重复投递） */
  last_event_at?: number | null;
  /** 最近一次成功交给上层入池的时刻 */
  last_inbound_at?: number | null;
  /** 进程启动以来重连成功次数 */
  reconnects?: number;
  counters?: AdapterInboundCounters;
  events?: AdapterEvent[];
  last_gap: AdapterGap | null;
  gap_history?: AdapterGap[];
}

export interface IMAdapter {
  verifyPair?(room: string, peer: string, bot: string): Promise<boolean>;
  readonly platform: Platform;
  /** 开始接收消息；适配器把平台消息转换成 InboundMessage 交给 sink */
  start(sink: (m: InboundMessage) => void): Promise<void>;
  stop(): Promise<void>;
  /** 仅在适配器能复用幂等键且重新核验通过时允许重试。 */
  sendText(externalChatId: string, text: string, canRetry?: () => Promise<boolean>): Promise<SendResult>;
  /** 发送图片（可选；未实现表示该平台不支持直接发图） */
  sendImage?(externalChatId: string, filePath: string, opts?: { caption?: string; mime?: string }): Promise<SendResult>;
  /** 发送表情包（如飞书 sticker file_key）；不支持的平台可抛错，上层回退为文本 */
  sendSticker?(externalChatId: string, stickerKey: string): Promise<SendResult>;
  /** 发送含平台内置表情的消息（飞书：post + emotion 元素）。未实现时上层把表情退回为 [emoji:id] 文本 */
  sendRich?(externalChatId: string, parts: RichPart[]): Promise<SendResult>;
  /** 检查消息是否已出现在聊天里（可选；未实现视为发送接口成功即确认） */
  confirm?(msgId: string): Promise<boolean>;
  /**
   * 列出某条消息上的表情回复（可选）。审批用它兜底：
   * 平台长连接事件可能晚到/丢失，轮询能保证贴了表情最终被认。
   */
  listReactions?(msgId: string): Promise<MessageReaction[]>;
  /** 给指定消息贴一个表情回复（可选）。返回平台 reactionId 供后续撤回 */
  addReaction?(externalChatId: string, msgId: string, emoji: string): Promise<string | null>;
  /** 撤回自己贴在某条消息上的表情回复（可选） */
  removeReaction?(externalChatId: string, msgId: string, reactionId: string): Promise<boolean>;
  /** 撤回自己发出的一条消息（可选；未实现表示该平台不支持）。失败时 error 说明原因 */
  recall?(externalChatId: string, msgId: string): Promise<RecallResult>;
  /** 按需下载消息里的远端附件（可选；未实现表示该平台不支持主动下载） */
  downloadRemote?(ref: RemoteAttachment): Promise<{ path: string; bytes: number }>;
  /** 长连接 / 收消息状态（可选；未实现表示该平台没有可展示的连接态） */
  status?(): AdapterStatus;
}
