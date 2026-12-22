/**
 * pi 引擎封装：一个长期 pi 会话 + 自定义工具；关闭自动压缩；
 * 达到上下文 token 上限时：让 Agent 写交接文档 → 存档 → 新建会话并带上交接文档继续。
 */
import fs from "node:fs";
import path from "node:path";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { Config } from "../config.ts";
import type { Store } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { applyCommunityLoopGuardEnv, builtinLoopGuardExtension, callKey, communityLoopGuardPath } from "../core/loopguard.ts";
import { handoffPrompt } from "./prompt.ts";
import { costUsd, splitUsage } from "../core/pricing.ts";
import { runtimeDir } from "../core/runtime.ts";
import { AgyEngine } from "./agy-engine.ts";
import { CodexEngine } from "./codex-engine.ts";
import {
  ANTIGRAVITY_PROVIDER, adapterOfProvider, agyModelLabel, isAntigravityProvider, normalizeAgyModelId, resolveAgyBin,
  type UfaAdapter,
} from "../ops/agy.ts";
import {
  CODEX_PROVIDER, codexModelContextWindow, codexModelLabel, isCodexProvider, resolveCodexBin,
} from "../ops/codex.ts";

export interface ToolLog { name: string; args: unknown; result: string; isError: boolean; ok?: boolean }
export interface RunResult {
  assistantText: string;
  toolCalls: ToolLog[];
  llmCalls: number;
  /** 计入日额度的那种（缓存读按汇率折算过） */
  tokens: number;
  /** 没折算的原始 token，只用于观测 */
  rawTokens?: number;
  /** 上游报的美元成本（pi 按模型定价算好的） */
  cost?: number;
  /** 缓存命中的输入 token / 未命中 / 输出：额度按「钱」算之后，这三段才是账本 */
  cacheHit?: number;
  cacheMiss?: number;
  outTokens?: number;
  aborted: boolean;
  abortReason?: string;
  error?: string;
  handoffId?: number;
  contextTokens?: number | null;
  /** 中止时还没返回的工具调用（卡在哪儿）；正常结束为空 */
  pendingTools?: { name: string; args: unknown }[];
  /** 超时中止时区分：idle = 太久没进展，ceiling = 一直在动但超过单轮上限 */
  timeoutKind?: "idle" | "ceiling";
  /** 本轮实际耗时（毫秒） */
  elapsedMs?: number;
  /** 分段耗时（相对于本轮进入引擎） */
  timings?: {
    firstEventMs?: number;
    firstToolMs?: number;
    lastToolEndMs?: number;
  };
  /** 本轮结束时仍留在 steering 队列、未被模型消费的消息文本（供调用方回退游标） */
  unconsumedSteers?: string[];
}

export interface RunLimits {
  tokensLeft: number;
  callsLeft: number;
  /** 这个 session 已经聊够了（累计 token 到顶）：这轮说完就交接，换个新会话 */
  forceHandoff?: boolean;
}

/** 与 pi-ai 的 ImageContent 结构一致（不直接依赖内部类型路径）。 */
export interface ImagePart { type: "image"; data: string; mimeType: string }

/** 抽象：便于测试替换 */
export interface AgentEngine {
  /** 组装本轮提示词前处理会话刷新，避免在标记已读池之后清空 seenPools。 */
  prepareSession?(): void;
  /** 本会话里已经给过上下文的池（新会话时清空） */
  readonly seenPools: Set<string>;
  /** 当前引擎是否支持运行中原生 Steer-in（把新消息安全插进正在运行的对话） */
  readonly supportsSteer?: boolean;
  /** 新会话首轮需要带上的交接文档 */
  takePendingHandoff(): string | null;
  /** 本轮干净结束：把 takePendingHandoff 取走的交接标记为已消费 */
  commitPendingHandoff(): void;
  /** 本轮中止/报错：把取走的交接还原成未消费，下一轮还能用 */
  restorePendingHandoff(): void;
  run(prompt: string, limits: RunLimits, images?: ImagePart[]): Promise<RunResult>;
  /** 运行中向当前活跃会话注入追加消息；返回 true 表示已被引擎接收并投递，false 表示不可注入 */
  steer?(text: string, images?: ImagePart[]): Promise<boolean>;
  /** 立即中止当前正在运行的轮次；返回 true 表示触发了中止 */
  abortActive?(reason: string): boolean;
  /** 后台记忆梳理：独立临时会话，只给传入的工具（memory），用完即弃。 */
  review(prompt: string, limits: RunLimits, tools: ToolDefinition[], systemPrompt: string): Promise<RunResult>;
  /** 运行中换模型：丢掉现有会话，下一轮用新模型重建。 */
  switchModel(model: Model<any>, modelRuntime: ModelRuntime): void;
  dispose(): Promise<void>;
}

export interface PiEngineDeps {
  cfg: Config;
  store: Store;
  log: Logger;
  tools: ToolDefinition[];
  systemPrompt: string | (() => string);
  model: Model<any>;
  modelRuntime: ModelRuntime;
  /** 测试时用内存会话 */
  inMemorySessions?: boolean;
  /** 运行时可传给 AgyEngine 的桥接副作用拦截钩子 */
  beforeBridgeToolCall?: (toolName: string, args: unknown) => { block: boolean; message: string } | null;
  /** 每次 assistant message_end 记一条逐次用量；不要在这里做聚合，聚合由上层读表完成 */
  onUsage?: (u: {
    ts: number; model: string; cacheHit: number; cacheMiss: number;
    outTokens: number; totalTokens: number; costUsd: number;
  }) => void;
}

const preview = (r: any): string => {
  const t = (r?.content ?? []).map((c: any) => (c.type === "text" ? c.text : `[${c.type}]`)).join("");
  return t.length > 300 ? t.slice(0, 300) + "…" : t;
};

export class PiEngine implements AgentEngine {
  readonly seenPools = new Set<string>();
  readonly supportsSteer = true;
  private session: AgentSession | null = null;
  private activeRun: {
    session: AgentSession;
    abort: (why: string) => void;
    deliveredSteerTexts: Set<string>;
  } | null = null;
  private pendingHandoff: string | null = null;
  private pendingHandoffId: number | null = null;
  /** 本轮已经从库里取走、但还没确认消费的交接：中止/报错时要还回去 */
  private takenHandoff: { id: number; content: string } | null = null;
  private loopGuardImpl: "pi-death-loop-guard" | "builtin" = "builtin";
  private readonly piDir: string;
  private readonly cwd: string;
  private readonly sessionDir: string;
  // 每次进程启动都新开会话：prompt/工具改动立刻生效，上下文唯一来源是 pool。
  // （continueRecent 会把上一个进程的 system prompt 一起带回来，改提示词等于白改。）
  private freshNext = true;

  constructor(private d: PiEngineDeps) {
    this.piDir = path.join(d.cfg.dataDir, "pi-agent");
    this.cwd = runtimeDir(d.cfg);
    this.sessionDir = path.join(d.cfg.dataDir, "sessions");
    for (const p of [this.piDir, this.cwd, this.sessionDir, path.join(d.cfg.dataDir, "handoffs")]) fs.mkdirSync(p, { recursive: true });
    // 交接文档不能是重启单点：上一进程写好后没等到下一次唤醒就没了（pendingHandoff 原是纯内存），
    // 启动时把库里最新一份未消费的捡回来，新会话照常带上交接继续。
    const restore = d.store.latestUnconsumedHandoff();
    if (restore) {
      this.pendingHandoff = restore.content;
      this.pendingHandoffId = restore.id;
      d.log.info(`启动捡回未消费交接 #${restore.id}，下一次唤醒将带给新会话`);
    }
  }

  get loopGuard() { return this.loopGuardImpl; }

  takePendingHandoff() {
    const h = this.pendingHandoff;
    const id = this.pendingHandoffId;
    this.pendingHandoff = null;
    this.pendingHandoffId = null;
    if (h !== null && id !== null) {
      // 先不标已消费：本轮可能被中止/报错，消息都还在池里，交接得下一轮接着用
      if (this.takenHandoff?.id !== id) this.takenHandoff = { id, content: h };
    }
    return h;
  }

  commitPendingHandoff() {
    const t = this.takenHandoff;
    this.takenHandoff = null;
    if (t) this.d.store.markHandoffConsumed(t.id);
  }

  restorePendingHandoff() {
    const t = this.takenHandoff;
    this.takenHandoff = null;
    if (!t) return;
    this.pendingHandoff = t.content;
    this.pendingHandoffId = t.id;
  }

  private systemPromptText(): string {
    return typeof this.d.systemPrompt === "function" ? this.d.systemPrompt() : this.d.systemPrompt;
  }

  private async buildLoader(settingsManager: SettingsManager, useCommunity: boolean, systemPrompt?: string) {
    const lg = this.d.cfg.loopGuard;
    const communityPath = useCommunity ? communityLoopGuardPath() : null;
    if (communityPath) applyCommunityLoopGuardEnv(lg);
    const loader = new DefaultResourceLoader({
      cwd: this.cwd, agentDir: this.piDir, settingsManager,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: systemPrompt ?? this.systemPromptText(),
      additionalExtensionPaths: communityPath ? [communityPath] : [],
      // codemode：模型写的 JS 跑在 QuickJS(WASM) 里，唯一能力是调用这些工具。
      // SDK 不会自动加载内置扩展，必须自己注册；不注册的话 tools 里写 codemode 只是个空名字。
      extensionFactories: [
        ...(communityPath ? [] : [{ name: "rabbit-bot-loop-guard", factory: builtinLoopGuardExtension(lg, (e) => this.d.log.warn(e)) as any }]),
        { name: "codemode", factory: createCodemodeExtension() },
      ],
    });
    await loader.reload();
    return { loader, community: !!communityPath };
  }

  /**
   * 「刷新会话」的开关文件：`npm run ctl -- fresh` 写下它，下一次唤醒就换新会话。
   *
   * 为什么用文件而不是内存标志：ctl 是另一个进程，碰不到正在跑的 Agent；
   * 而这个动作本来也不急，下一轮再换正好，不用为了它重启。
   */
  private takeFreshFlag(): boolean {
    const p = path.join(this.d.cfg.dataDir, "run", "fresh-session");
    try {
      if (!fs.existsSync(p)) return false;
      fs.rmSync(p, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  private async ensureSession(): Promise<AgentSession> {
    if (this.takeFreshFlag()) {
      // 丢掉手里的会话引用，但不动磁盘上的旧会话文件（复盘时还要看）
      this.session = null;
      this.freshNext = true;
      this.d.log.info("收到刷新标记：下一轮开新会话");
    }
    if (this.session) return this.session;
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false }, // 需求 §9：关闭 pi 自带的自动压缩
      retry: { enabled: true, maxRetries: this.d.cfg.llm.maxRetries },
    } as any);
    let { loader, community } = await this.buildLoader(settingsManager, this.d.cfg.loopGuard.impl === "pi-death-loop-guard");
    if (community && loader.getExtensions().errors.length) {
      this.d.log.warn(`pi-death-loop-guard 加载失败，回退到内置实现：${JSON.stringify(loader.getExtensions().errors).slice(0, 300)}`);
      ({ loader, community } = await this.buildLoader(settingsManager, false));
    }
    this.loopGuardImpl = community ? "pi-death-loop-guard" : "builtin";

    const sessionManager = this.d.inMemorySessions
      ? SessionManager.inMemory(this.cwd)
      : this.freshNext ? SessionManager.create(this.cwd, this.sessionDir) : SessionManager.continueRecent(this.cwd, this.sessionDir);
    this.freshNext = false;
    const { session } = await createAgentSession({
      cwd: this.cwd, agentDir: this.piDir, model: this.d.model, thinkingLevel: this.d.cfg.llm.thinkingLevel,
      modelRuntime: this.d.modelRuntime, resourceLoader: loader, settingsManager, sessionManager,
      noTools: "builtin", tools: [...this.d.tools.map((t) => t.name), "codemode"], customTools: this.d.tools,
    });
    this.session = session;
    this.d.log.info(`pi 会话就绪 model=${this.d.model.provider}/${this.d.model.id} loopGuard=${this.loopGuardImpl} tools=${session.getActiveToolNames().join(",")}`);
    return session;
  }

  async run(prompt: string, limits: RunLimits, images?: ImagePart[]): Promise<RunResult> {
    const s = await this.ensureSession();
    const res = await this.runPrompt(s, prompt, limits, images, { trackActive: true });
    // 两条交接理由：
    // 1) 上下文快满了（单轮就会报错，得马上换）
    // 2) 这个 session 累计烧够了（还没满，但再聊下去每轮都变贵，主动换新）
    const ctxTokens = s.getContextUsage()?.tokens ?? null;
    res.contextTokens = ctxTokens;
    const tooLong = !!limits.forceHandoff;
    const nearLimit = ctxTokens !== null && ctxTokens >= this.d.cfg.handoff.contextTokenLimit;
    // 中止/报错都不能写交接：交接要的是一轮干净结束后的结论，
    // 拿半句话或旧回复当交接，下次新会话就会带着错误记忆继续。
    if (res.aborted) {
      this.d.log.warn(`本轮被中止（${res.abortReason ?? "aborted"}），丢弃会话，下一轮新建`);
      this.restorePendingHandoff();
      this.resetSession();
    } else if (res.error) {
      const overflow = nearLimit || /context length|context_length|maximum context|prompt is too long|too large|413/i.test(res.error);
      if (overflow) {
        this.d.log.warn(`上下文溢出（${res.error.slice(0, 120)}），直接换新会话，不写交接`);
      } else {
        this.d.log.warn(`本轮报错（${res.error.slice(0, 120)}），丢弃会话，避免失败的 prompt 留在上下文里`);
      }
      this.restorePendingHandoff();
      this.resetSession();
    } else if (tooLong || nearLimit) {
      if (tooLong) this.d.log.info(`这个 session 累计已聊够，主动换新会话（上下文 ${ctxTokens ?? "?"} tokens）`);
      let made: { id: number | null; tokens: number; llmCalls: number } | null = null;
      try {
        made = await this.handoff(s, ctxTokens ?? 0, { tokensLeft: limits.tokensLeft - res.tokens, callsLeft: limits.callsLeft - res.llmCalls });
        res.tokens += made.tokens; res.llmCalls += made.llmCalls; res.handoffId = made.id ?? undefined;
      } finally {
        // 新交接没写成：本轮取走的旧交接还回去，别让新会话丢了唯一的上下文线索
        if (made?.id != null) this.commitPendingHandoff();
        else this.restorePendingHandoff();
      }
    } else {
      this.commitPendingHandoff();
    }
    return res;
  }

  /** 丢掉当前会话（abort / 溢出 / 交接后都用它），下一轮从池子重建上下文。 */
  private resetSession(): void {
    const s = this.session;
    this.session = null;
    this.freshNext = true;
    this.seenPools.clear();
    if (s) {
      try { s.dispose(); } catch { /* 已经坏了也要继续换新 */ }
    }
  }

  /**
   * 后台记忆梳理：每次新开一个临时会话，只给传入的工具（memory），
   * 不落盘、不碰主会话，也不能发消息或建任务。用完立即 dispose。
   */
  async review(prompt: string, limits: RunLimits, tools: ToolDefinition[], systemPrompt: string): Promise<RunResult> {
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: true, maxRetries: this.d.cfg.llm.maxRetries },
    } as any);
    const { loader } = await this.buildLoader(settingsManager, false, systemPrompt);
    const { session } = await createAgentSession({
      cwd: this.cwd, agentDir: this.piDir, model: this.d.model, thinkingLevel: this.d.cfg.llm.thinkingLevel,
      modelRuntime: this.d.modelRuntime, resourceLoader: loader, settingsManager,
      sessionManager: SessionManager.inMemory(this.cwd),
      noTools: "builtin", tools: [], customTools: tools,
    });
    try {
      return await this.runPrompt(session, prompt, limits);
    } finally {
      try { session.dispose(); } catch { /* 临时会话，dispose 失败不影响结果 */ }
    }
  }

  /**
   * 只取本轮新产生的 assistant 文本：pi 的 getLastAssistantText 会跳过空的中止消息往前找，
   * 交接 prompt 失败时就会把上一轮聊天回复当成交接文档。
   */
  private lastAssistantTextSince(s: AgentSession, from: number): string {
    const fresh = (s.messages as any[]).slice(from).filter((m) => m?.role === "assistant");
    for (let i = fresh.length - 1; i >= 0; i--) {
      const m = fresh[i];
      if (m.stopReason === "aborted" && !(m.content ?? []).length) continue;
      const text = (m.content ?? []).map((c: any) => (c.type === "text" ? c.text : "")).join("").trim();
      if (text) return text;
    }
    return "";
  }

  async steer(text: string, images?: ImagePart[]): Promise<boolean> {
    const active = this.activeRun;
    if (!active || active.session !== this.session || !active.session.isStreaming) return false;
    try {
      const outcome = await active.session.steer(text, images);
      return outcome === "queued" || outcome === "handled";
    } catch {
      return false;
    }
  }

  abortActive(reason = "user-interrupt"): boolean {
    const active = this.activeRun;
    if (!active) return false;
    active.abort(reason);
    return true;
  }

  private async runPrompt(
    s: AgentSession,
    prompt: string,
    limits: RunLimits,
    images?: ImagePart[],
    opts: { timeoutMs?: number; timeoutReason?: string; trackActive?: boolean } = {},
  ): Promise<RunResult> {
    const out: RunResult = { assistantText: "", toolCalls: [], llmCalls: 0, tokens: 0, rawTokens: 0, cost: 0, cacheHit: 0, cacheMiss: 0, outTokens: 0, aborted: false };
    const n0 = s.messages.length;
    const pendingArgs = new Map<string, { name: string; args: unknown }>();
    const startedAt = Date.now();
    let firstEventAt: number | null = null;
    let firstToolAt: number | null = null;
    let lastToolEndAt: number | null = null;
    // 超时是「空转」超时：每个事件（流式输出、工具开始/结束、一条消息结束）都算进展并重新计时，
    // 所以长但在动的轮次不会被误杀；真卡住（模型不出字、工具不返回）才会 idle 超时。
    // 另有绝对上限 turnMaxMs，防止一直有进展却永不结束。
    const idleMs = Math.max(1, opts.timeoutMs ?? this.d.cfg.limits.turnTimeoutMs);
    const maxMs = Math.max(idleMs, this.d.cfg.limits.turnMaxMs ?? 1_800_000);
    const timeoutReason = opts.timeoutReason ?? "turn-timeout";
    // 宽限期：abort 之后给审批/命令一点时间收尾。到了还回不来就强制返回，
    // 不能让一个卡死的工具把整个 runner 队列和 App.stop() 一起拖住。
    const graceMs = Math.max(0, this.d.cfg.limits.turnTimeoutGraceMs ?? 15_000);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveHard!: (v: "hard") => void;
    const hard = new Promise<"hard">((r) => { resolveHard = r; });
    const abort = (why: string, kind?: "idle" | "ceiling") => {
      if (out.aborted) return;
      out.aborted = true;
      out.abortReason = why;
      if (kind) out.timeoutKind = kind;
      clearTimeout(idleTimer);
      void s.abort();
      hardTimer = setTimeout(() => resolveHard("hard"), graceMs);
    };
    const touch = () => {
      if (out.aborted) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abort(timeoutReason, "idle"), idleMs);
    };
    const ceilingTimer = setTimeout(() => abort(timeoutReason, "ceiling"), maxMs);
    const deliveredSteerTexts = new Set<string>();
    const unsub = s.subscribe((ev: any) => {
      touch();
      if (firstEventAt === null) firstEventAt = Date.now();
      if (ev.type === "message_start" && ev.message?.role === "user") {
        const content = ev.message.content;
        const msgText = Array.isArray(content)
          ? content.map((c: any) => (c?.type === "text" ? String(c.text ?? "") : "")).join("")
          : typeof content === "string" ? content : "";
        if (msgText) deliveredSteerTexts.add(msgText);
      }
      if (ev.type === "tool_execution_start") {
        if (firstToolAt === null) firstToolAt = Date.now();
        pendingArgs.set(ev.toolCallId, { name: ev.toolName, args: ev.args });
      } else if (ev.type === "tool_execution_end") {
        lastToolEndAt = Date.now();
        const r = preview(ev.result);
        const ok = (ev.result as { details?: { ok?: unknown } } | undefined)?.details?.ok;
        out.toolCalls.push({ name: ev.toolName, args: pendingArgs.get(ev.toolCallId)?.args, result: r, isError: ev.isError, ...(typeof ok === "boolean" ? { ok } : {}) });
        // 宿主命令审批被拒 / 超时：工具带 halt 回来，立刻打断本轮。
        // 不能让模型换个写法继续试，那等于审批形同虚设。
        pendingArgs.delete(ev.toolCallId);
        const halt = (ev.result as { details?: { halt?: unknown } } | undefined)?.details?.halt;
        if (typeof halt === "string" && halt) abort(halt);
      } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
        out.llmCalls++;
        const u = ev.message.usage;
        if (u) {
          // 缓存读按 1/10 记：DeepSeek 的前缀缓存命中就是这个价，pi 已经在报 cacheRead 了。
          // 之前把 cacheRead 全额算进日额度，等于「几乎免费的重读」也按全价扣，
          // 一天 200 万的表看着满了，实际花的钱可能只有十分之一。
          // 原始 token 仍然记在 rawTokens 里，观测口径不变，变的是记账口径。
          out.rawTokens += u.totalTokens ?? ((u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0));
          out.tokens += (u.input ?? 0) + (u.output ?? 0)
            + Math.round((u.cacheRead ?? 0) * this.d.cfg.limits.cacheReadRate)
            + (u.cacheWrite ?? 0);
          out.cost += u.cost?.total ?? 0;
          // 三段记账（2026-11-07）：命中缓存的那部分几乎是免费的，未命中和输出才是钱。
          const sp = splitUsage(u);
          out.cacheHit = (out.cacheHit ?? 0) + sp.hit;
          out.cacheMiss = (out.cacheMiss ?? 0) + sp.miss;
          out.outTokens = (out.outTokens ?? 0) + sp.out;
          // 逐次用量（2026-11-10）：一条 assistant message_end 只记一次；成本和日额度分开算。
          const totalTokens = Number(u.totalTokens ?? ((u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)));
          const usd = costUsd(this.d.cfg.llm.model, sp, Date.now(), this.d.cfg.limits.offPeakHolidays ?? []);
          this.d.onUsage?.({
            ts: Date.now(), model: this.d.cfg.llm.model,
            cacheHit: sp.hit, cacheMiss: sp.miss, outTokens: sp.out,
            totalTokens, costUsd: usd,
          });
        }
        if (out.tokens >= limits.tokensLeft) abort("daily-token-cap");
        else if (out.llmCalls >= limits.callsLeft) abort("daily-call-cap");
      }
    });
    touch();
    if (opts.trackActive) {
      this.activeRun = { session: s, abort, deliveredSteerTexts };
    }
    try {
      const promptDone = s.prompt(prompt, images?.length ? { images } : undefined)
        .then(() => "done" as const, (e) => {
          out.error = (e as Error).message;
          return "done" as const;
        });
      const winner = await Promise.race([promptDone, hard]);
      if (winner === "hard") {
        out.aborted = true;
        out.abortReason ??= timeoutReason;
        this.d.log.warn(`runPrompt 强制结束（${out.abortReason}，宽限 ${graceMs}ms 内未收尾）`);
        // prompt 仍在后台跑：已经 abort 过，返回后由 run() 丢弃会话；这里只防止未处理 rejection
        void promptDone.catch(() => undefined);
      }
    } finally {
      if (opts.trackActive && this.activeRun?.session === s) {
        this.activeRun = null;
      }
      clearTimeout(idleTimer);
      clearTimeout(ceilingTimer);
      if (hardTimer) clearTimeout(hardTimer);
      unsub();
    }
    const last: any = s.messages[s.messages.length - 1];
    if (last?.role === "assistant" && last.stopReason === "error") out.error ??= last.errorMessage ?? "LLM 错误";
    const lastTool = out.toolCalls[out.toolCalls.length - 1];
    const n = this.d.cfg.loopGuard.blockThreshold;
    const tail = out.toolCalls.slice(-n);
    const guardHit = !!lastTool?.isError && (lastTool.result.includes("loop-guard") ||
      (tail.length === n && tail.every((c) => callKey(c.name, c.args) === callKey(lastTool.name, lastTool.args))));
    // 中止（防死循环 / 超时 / 上限）不是 LLM 故障
    if (out.aborted || guardHit || last?.stopReason === "aborted" || (out.error && /abort/i.test(out.error))) {
      out.aborted = true;
      out.abortReason ??= guardHit ? "loop-guard" : "aborted";
      if (out.error && /abort/i.test(out.error)) out.error = undefined;
    }
    out.assistantText = this.lastAssistantTextSince(s, n0);
    out.elapsedMs = Date.now() - startedAt;
    out.timings = {
      ...(firstEventAt !== null ? { firstEventMs: firstEventAt - startedAt } : {}),
      ...(firstToolAt !== null ? { firstToolMs: firstToolAt - startedAt } : {}),
      ...(lastToolEndAt !== null ? { lastToolEndMs: lastToolEndAt - startedAt } : {}),
    };
    const leftSteers = opts.trackActive ? s.getSteeringMessages?.() ?? [] : [];
    if (leftSteers.length) out.unconsumedSteers = [...leftSteers];
    if (out.aborted && pendingArgs.size) out.pendingTools = [...pendingArgs.values()];
    return out;
  }

  private async handoff(s: AgentSession, ctxTokens: number, limits: RunLimits): Promise<{ id: number | null; tokens: number; llmCalls: number }> {
    this.d.log.info(`上下文 ${ctxTokens} tokens ≥ ${this.d.cfg.handoff.contextTokenLimit}，开始交接`);
    let id: number | null = null;
    let r: RunResult | null = null;
    try {
      s.setActiveToolsByName([]);
      // 交接是收尾活，不能再用一整个 turnTimeout：主轮已经超时的情况下再等 5 分钟等于没超时
      r = await this.runPrompt(s, handoffPrompt(), { tokensLeft: Math.max(limits.tokensLeft, 1), callsLeft: Math.max(limits.callsLeft, 1) }, undefined, {
        timeoutMs: this.d.cfg.handoff.timeoutMs ?? 90_000,
        timeoutReason: "handoff-timeout",
      });
      const content = r.aborted ? "" : r.assistantText.trim();
      if (content) {
        const file = path.join(this.d.cfg.dataDir, "handoffs", `handoff-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
        fs.writeFileSync(file, content + "\n");
        id = this.d.store.addHandoff(content, ctxTokens, file);
        this.pendingHandoff = content;
        this.pendingHandoffId = id;
        this.d.log.info(`交接文档 #${id} 已存档：${file}`);
      } else {
        this.d.log.warn(`交接文档为空（${r.error ?? r.abortReason ?? "未知"}），仍然新开会话`);
      }
      return { id, tokens: r.tokens, llmCalls: r.llmCalls };
    } finally {
      // 不管写文件/落库哪一步抛错，都必须释放旧会话；否则之后每轮都在零工具会话里空转
      this.resetSession();
    }
  }

  switchModel(model: Model<any>, modelRuntime: ModelRuntime): void {
    const previous = `${this.d.model.provider}/${this.d.model.id}`;
    this.session?.dispose();
    this.session = null;
    this.d.model = model;
    this.d.modelRuntime = modelRuntime;
    this.freshNext = true;
    this.seenPools.clear();
    this.d.log.info(`模型已切换：${previous} → ${model.provider}/${model.id}；下一轮重建会话`);
  }

  async dispose() { this.session?.dispose(); this.session = null; }
}

export class SwitchableEngine implements AgentEngine {
  private pi: PiEngine | null = null;
  private agy: AgyEngine | null = null;
  private codex: CodexEngine | null = null;
  private mode: UfaAdapter;

  constructor(private d: PiEngineDeps & { agyBin?: string; codexBin?: string }) {
    this.mode = adapterOfProvider(d.model.provider);
    if (this.mode === "antigravity") this.ensureAgy();
    else if (this.mode === "codex") this.ensureCodex();
    else this.ensurePi();
  }

  private ensurePi(): PiEngine {
    if (!this.pi) this.pi = new PiEngine(this.d);
    return this.pi;
  }

  private ensureAgy(): AgyEngine {
    if (!this.agy) {
      this.agy = new AgyEngine({
        cfg: this.d.cfg,
        store: this.d.store,
        log: this.d.log,
        tools: this.d.tools,
        systemPrompt: this.d.systemPrompt,
        model: this.d.model,
        inMemorySessions: this.d.inMemorySessions,
        agyBin: this.d.agyBin,
        beforeBridgeToolCall: this.d.beforeBridgeToolCall,
        onUsage: this.d.onUsage,
      });
    }
    return this.agy;
  }

  private ensureCodex(): CodexEngine {
    if (!this.codex) {
      this.codex = new CodexEngine({
        cfg: this.d.cfg,
        store: this.d.store,
        log: this.d.log,
        tools: this.d.tools,
        systemPrompt: this.d.systemPrompt,
        model: this.d.model,
        inMemorySessions: this.d.inMemorySessions,
        codexBin: this.d.codexBin,
        beforeBridgeToolCall: this.d.beforeBridgeToolCall,
        onUsage: this.d.onUsage,
      });
    }
    return this.codex;
  }

  private current(): AgentEngine {
    if (this.mode === "antigravity") return this.ensureAgy();
    if (this.mode === "codex") return this.ensureCodex();
    return this.ensurePi();
  }

  get activeAdapter(): UfaAdapter {
    return this.mode;
  }

  get loopGuard() {
    return this.mode === "pi" ? this.ensurePi().loopGuard : "builtin";
  }

  prepareSession(): void {
    this.current().prepareSession?.();
  }

  get seenPools(): Set<string> {
    return this.current().seenPools;
  }

  takePendingHandoff(): string | null {
    return this.current().takePendingHandoff();
  }

  commitPendingHandoff(): void {
    this.current().commitPendingHandoff();
  }

  restorePendingHandoff(): void {
    this.current().restorePendingHandoff();
  }

  get supportsSteer(): boolean {
    return this.current().supportsSteer === true;
  }

  run(prompt: string, limits: RunLimits, images?: ImagePart[]): Promise<RunResult> {
    return this.current().run(prompt, limits, images);
  }

  steer(text: string, images?: ImagePart[]): Promise<boolean> {
    const cur = this.current();
    return cur.steer ? cur.steer(text, images) : Promise.resolve(false);
  }

  abortActive(reason = "user-interrupt"): boolean {
    const cur = this.current();
    return cur.abortActive ? cur.abortActive(reason) : false;
  }

  review(prompt: string, limits: RunLimits, tools: ToolDefinition[], systemPrompt: string): Promise<RunResult> {
    return this.current().review(prompt, limits, tools, systemPrompt);
  }

  switchModel(model: Model<any>, modelRuntime: ModelRuntime): void {
    const nextMode: UfaAdapter = adapterOfProvider(model.provider);
    this.d.model = model;
    this.d.modelRuntime = modelRuntime;
    if (nextMode !== this.mode) {
      if (this.mode === "pi" && this.pi) {
        void this.pi.dispose();
        this.pi.seenPools.clear();
      }
      if (this.mode === "antigravity" && this.agy) {
        this.agy.resetSession();
      }
      if (this.mode === "codex" && this.codex) {
        this.codex.resetSession();
      }
      this.mode = nextMode;
      if (nextMode === "antigravity") {
        const agy = this.ensureAgy();
        agy.syncPendingHandoffFromStore();
        agy.switchModel(model, modelRuntime);
      } else if (nextMode === "codex") {
        const codex = this.ensureCodex();
        codex.syncPendingHandoffFromStore();
        codex.switchModel(model, modelRuntime);
      } else {
        const pi = this.ensurePi();
        pi.switchModel(model, modelRuntime);
      }
      this.d.log.info(`UFA 适配引擎已切换为 ${nextMode}（${model.provider}/${model.id}）`);
      return;
    }
    this.current().switchModel(model, modelRuntime);
  }

  async dispose(): Promise<void> {
    await Promise.all([
      this.pi ? this.pi.dispose() : Promise.resolve(),
      this.agy ? this.agy.dispose() : Promise.resolve(),
      this.codex ? this.codex.dispose() : Promise.resolve(),
    ]);
  }
}

export function createCodexModelDescriptor(rawModelId: string): Model<any> {
  const id = String(rawModelId ?? "").trim();
  return {
    id,
    name: codexModelLabel(id),
    api: "codex-cli",
    provider: CODEX_PROVIDER,
    baseUrl: "codex://local",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: codexModelContextWindow(id),
    maxTokens: 65_536,
  } as unknown as Model<any>;
}

export function createAgyModelDescriptor(rawModelId: string, thinkingLevel?: string): Model<any> {
  const id = normalizeAgyModelId(rawModelId, thinkingLevel);
  return {
    id,
    name: agyModelLabel(id),
    api: "agy-cli",
    provider: ANTIGRAVITY_PROVIDER,
    baseUrl: "agy://local",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  } as unknown as Model<any>;
}

/** 解析模型：真实 provider 需对应环境变量里的 API key（pi 自己读取）；antigravity 校验本机 agy CLI。
 *
 * 模型自带的 maxTokens 有的等于整个上下文（gemini-4-argon 943k，3.8-flash 65k）。
 * OpenRouter 按「输入 token + max_tokens」预扣余额，一个聊天请求就能报
 * 402 requires more credits。pi 每次请求前还会从 runtime 重新取模型，改内存里的对象没用——
 * 得把覆盖写进 models.json（pi 的磁盘配置），maxTokens 压到对话够用的量，context 和价格照抄目录。
 */
export async function resolveModel(
  cfg: Config,
  opts: { agyBin?: string; codexBin?: string } = {},
): Promise<{ model: Model<any>; modelRuntime: ModelRuntime }> {
  const piDir = path.join(cfg.dataDir, "pi-agent");
  fs.mkdirSync(piDir, { recursive: true });
  const authPath = path.join(piDir, "auth.json");
  const modelsPath = path.join(piDir, "models.json");
  const cap = cfg.llm.maxTokens ?? 16384;

  if (isAntigravityProvider(cfg.llm.provider)) {
    const bin = resolveAgyBin(opts.agyBin);
    if (!bin) {
      throw new Error("未找到 agy CLI：请先安装 Antigravity CLI 或设置环境变量 AGY_BIN");
    }
    const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
    const model = createAgyModelDescriptor(cfg.llm.model, cfg.llm.thinkingLevel);
    return { model, modelRuntime };
  }

  if (isCodexProvider(cfg.llm.provider)) {
    const bin = resolveCodexBin(opts.codexBin);
    if (!bin) {
      throw new Error("未找到 codex CLI：请先安装 Codex CLI 或设置环境变量 CODEX_BIN");
    }
    const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
    const model = createCodexModelDescriptor(cfg.llm.model);
    return { model, modelRuntime };
  }

  // 先不带覆盖读一次内置目录，拿到原厂条目（context/cost/compat 都在里面）
  const pristine = await ModelRuntime.create({ authPath, modelsPath: path.join(piDir, "__builtin__.json") });
  const base = pristine.getModel(cfg.llm.provider, cfg.llm.model);
  if (base && base.maxTokens > cap) ensureModelOverride(modelsPath, cfg.llm.provider, base, cap);

  const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
  const model = modelRuntime.getModel(cfg.llm.provider, cfg.llm.model);
  if (!model) throw new Error(`pi 中找不到模型 ${cfg.llm.provider}/${cfg.llm.model}（可运行 npm run ctl -- models 查看）`);
  const available = await modelRuntime.getAvailable(cfg.llm.provider);
  if (!available.some((m) => m.id === model.id)) throw new Error(`模型 ${cfg.llm.provider}/${cfg.llm.model} 没有可用凭据：请设置该 provider 的 API key 环境变量`);
  return { model, modelRuntime };
}

/** 把「目录原条目 + 压过的 maxTokens」写进 models.json，其他 provider/model 原样保留。 */
export function ensureModelOverride(modelsPath: string, provider: string, base: Model<any>, cap: number): void {
  const entry: Record<string, unknown> = { ...(base as any), maxTokens: cap };
  delete entry.type;
  let doc: any = {};
  try { doc = JSON.parse(fs.readFileSync(modelsPath, "utf-8")); } catch { doc = {}; }
  doc.providers ??= {};
  doc.providers[provider] ??= {};
  const list: any[] = Array.isArray(doc.providers[provider].models) ? doc.providers[provider].models : [];
  const i = list.findIndex((m) => m?.id === base.id);
  if (i >= 0) list[i] = entry; else list.push(entry);
  doc.providers[provider].models = list;
  fs.writeFileSync(modelsPath, `${JSON.stringify(doc, null, 2)}\n`);
}
