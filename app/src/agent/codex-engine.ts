/**
 * Codex CLI (codex exec --json) 引擎封装：
 * - 复用共享的 127.0.0.1 回环工具桥 + `rb-ufa` 垫片，让 Codex 在不改动全局
 *   ~/.codex/config.toml 的前提下直接调用当前进程内存里的 UFA ToolDefinition[]；
 * - 使用 `--ignore-user-config`（认证仍走 CODEX_HOME）避免加载桌面插件与 notify hook，
 *   新建线程时额外传 `--no-subagents` 禁用子代理；
 * - 按 `thread_id` 续接会话（`codex exec resume <thread_id>`），达到上下文阈值时自动交接换新会话，
 *   并写入 `data/sessions/codex-<id>.jsonl` 供管理台日志与用量统计读取。
 */
import { lastContext, turnUsage, type CodexUsage } from "./codex-usage.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Config } from "../config.ts";
import type { Store } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { killTree, spawnPlan } from "../core/platform.ts";
import { runtimeDir } from "../core/runtime.ts";
import { CODEX_PROVIDER, resolveCodexBin } from "../ops/codex.ts";
import {
  CliBridgeServer,
  cleanOldInboxFiles,
  ensureRbUfaShims,
  extOfMime,
  previewText,
} from "./cli-bridge.ts";
import type { AgentEngine, ImagePart, RunLimits, RunResult } from "./engine.ts";
import { handoffPrompt } from "./prompt.ts";

export interface CodexEngineDeps {
  isolated?: boolean;
  cfg: Config;
  store: Store;
  log: Logger;
  tools: ToolDefinition[];
  systemPrompt: string | (() => string);
  model: Model<any>;
  inMemorySessions?: boolean;
  /** 测试可注入自定义 codex 可执行文件 */
  codexBin?: string;
  /** 桥接调用副作用工具前的预检：命中新未读时可拦截并提醒模型先看新消息 */
  beforeBridgeToolCall?: (toolName: string, args: unknown) => { block: boolean; message: string } | null;
  onUsage?: (u: {
    ts: number; model: string; cacheHit: number; cacheMiss: number;
    outTokens: number; totalTokens: number; costUsd: number;
  }) => void;
}

function buildCodexBridgeGuide(tools: ToolDefinition[], includeSystem?: string): string {
  const lines: string[] = [];
  if (includeSystem?.trim()) {
    lines.push(includeSystem.trim(), "");
  }
  lines.push(
    "## Rabbit 工具",
    "当前目录对应 /work。通过 shell 执行 rb-ufa <工具名> '<JSON参数>'，参数按需查 rb-ufa --help <工具名>。",
    "可用工具：" + tools.map(t => t.name).join("、"),
    '唯一出站通道是 rb-ufa chat \'{"action":"send","pool":"p1","content":"收到"}\'（替换实际池和内容）。普通输出只记日志。',
    '不回复时执行 rb-ufa chat \'{"action":"skip","reason":"原因"}\'。未读已注入，勿再次 unread 或 ack。',
    "禁止开子代理、检查业务源码、查询线上库或修改业务代码。重活通过 rb-ufa task 交给 WA。",
  );
  return lines.join("\n");
}

function normalizeEffort(raw?: string): string | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v || v === "off" || v === "none") return null;
  if (["minimal", "low", "medium", "high", "xhigh"].includes(v)) return v;
  return null;
}

export class CodexEngine implements AgentEngine {
  readonly seenPools = new Set<string>();
  readonly supportsSteer = false;
  private usageBaseline?: { id: string; started: number; total: CodexUsage };
  private threadId: string | null = null;
  private activeAbort: ((why: string) => void) | null = null;
  private pendingHandoff: string | null = null;
  private pendingHandoffId: number | null = null;
  private takenHandoff: { id: number; content: string } | null = null;
  private readonly cwd: string;
  private readonly sessionDir: string;
  private readonly inboxDir: string;
  private readonly binDir: string;
  private readonly bridge = new CliBridgeServer();

  constructor(private d: CodexEngineDeps) {
    this.cwd = runtimeDir(d.cfg);
    this.sessionDir = path.join(d.cfg.dataDir, "sessions");
    this.inboxDir = path.join(this.cwd, ".codex-inbox");
    this.binDir = path.join(d.cfg.dataDir, "run", "bin");
    for (const p of [this.cwd, this.sessionDir, this.inboxDir, this.binDir, path.join(d.cfg.dataDir, "handoffs")]) {
      fs.mkdirSync(p, { recursive: true });
    }
    ensureRbUfaShims(this.binDir);
    const restore = d.isolated ? null : d.store.latestUnconsumedHandoff();
    if (restore) {
      this.pendingHandoff = restore.content;
      this.pendingHandoffId = restore.id;
    }
  }

  takePendingHandoff(): string | null {
    const h = this.pendingHandoff;
    const id = this.pendingHandoffId;
    this.pendingHandoff = null;
    this.pendingHandoffId = null;
    if (h !== null && id !== null) {
      if (this.takenHandoff?.id !== id) this.takenHandoff = { id, content: h };
    }
    return h;
  }

  commitPendingHandoff(): void {
    const t = this.takenHandoff;
    this.takenHandoff = null;
    if (t) this.d.store.markHandoffConsumed(t.id);
  }

  restorePendingHandoff(): void {
    const t = this.takenHandoff;
    this.takenHandoff = null;
    if (!t) return;
    this.pendingHandoff = t.content;
    this.pendingHandoffId = t.id;
  }

  syncPendingHandoffFromStore(): void {
    if (this.d.isolated) return;
    if (this.pendingHandoff !== null) return;
    const restore = this.d.store.latestUnconsumedHandoff();
    if (restore) {
      this.pendingHandoff = restore.content;
      this.pendingHandoffId = restore.id;
    }
  }

  private systemPromptText(): string {
    return typeof this.d.systemPrompt === "function" ? this.d.systemPrompt() : this.d.systemPrompt;
  }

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

  resetSession(): void {
    this.threadId = null;
    this.usageBaseline = undefined;
    this.seenPools.clear();
  }

  switchModel(model: Model<any>, _modelRuntime: ModelRuntime): void {
    const previous = `${this.d.model.provider}/${this.d.model.id}`;
    this.d.model = model;
    this.resetSession();
    this.d.log.info(`Codex 模型已切换：${previous} → ${model.provider}/${model.id}；下一轮新建 codex 会话`);
  }

  async dispose(): Promise<void> {
    this.resetSession();
    await this.bridge.close();
  }

  private stageImages(images?: ImagePart[]): string[] {
    if (!images?.length) return [];
    cleanOldInboxFiles(this.inboxDir);
    const out: string[] = [];
    const ts = Date.now();
    images.forEach((img, idx) => {
      const ext = extOfMime(img.mimeType);
      const name = `wake-${ts}-${idx + 1}.${ext}`;
      const abs = path.join(this.inboxDir, name);
      fs.writeFileSync(abs, Buffer.from(img.data, "base64"));
      out.push(abs);
    });
    return out;
  }

  private appendSessionJsonl(threadId: string, entries: Record<string, unknown>[]): void {
    if (this.d.inMemorySessions || !threadId || !entries.length) return;
    const safeId = `codex-${threadId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const file = path.join(this.sessionDir, `${safeId}.jsonl`);
    const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    try {
      fs.appendFileSync(file, lines, "utf8");
    } catch { /* 日志落盘失败不影响主流程 */ }
  }

  prepareSession(): void {
    if (this.takeFreshFlag()) {
      this.resetSession();
      this.d.log.info("收到刷新标记：下一轮新建 codex 会话");
    }
  }

  async run(prompt: string, limits: RunLimits, images?: ImagePart[]): Promise<RunResult> {
    const imageAbsPaths = this.stageImages(images);
    const imageSuffix = imageAbsPaths.length
      ? `\n\n【本轮附带图片本地路径】\n${imageAbsPaths.map((p, i) => `${i + 1}. ${path.relative(this.cwd, p)}`).join("\n")}`
      : "";

    const isFresh = !this.threadId;
    const composedPrompt = isFresh
      ? `${buildCodexBridgeGuide(this.d.tools, this.systemPromptText())}\n\n---\n\n${prompt}${imageSuffix}`
      : `${prompt}${imageSuffix}`;

    let res = await this.execCodexTurn({
      prompt: composedPrompt,
      threadId: this.threadId,
      tools: this.d.tools,
      imagePaths: imageAbsPaths,
      limits,
      recordSessionLog: true,
      rawUserPromptForLog: prompt,
      trackActive: true,
    });

    // 若旧 thread_id 在本机 codex 已被清理，自动退回新建会话重试一次
    if (
      !isFresh
      && res.error
      && !res.toolCalls.length
      && /thread.*not found|session.*not found|unknown thread|no such thread|no rollout|invalid thread/i.test(res.error)
    ) {
      this.d.log.warn(`codex 旧会话 ${this.threadId} 不可用（${res.error.slice(0, 100)}），自动重建新会话重试`);
      this.resetSession();
      const retryPrompt = `${buildCodexBridgeGuide(this.d.tools, this.systemPromptText())}\n\n---\n\n${prompt}${imageSuffix}`;
      res = await this.execCodexTurn({
        prompt: retryPrompt,
        threadId: null,
        tools: this.d.tools,
        imagePaths: imageAbsPaths,
        limits,
        recordSessionLog: true,
        rawUserPromptForLog: prompt,
        trackActive: true,
      });
    }

    const ctxTokens = res.contextTokens ?? null;
    const nativeCompaction = this.d.cfg.handoff.strategy === "native";
    const tooLong = !nativeCompaction && !!limits.forceHandoff;
    const nearLimit = !nativeCompaction && ctxTokens !== null && ctxTokens >= this.d.cfg.handoff.contextTokenLimit;

    if (res.aborted) {
      this.d.log.warn(`codex 本轮被中止（${res.abortReason ?? "aborted"}），丢弃会话，下一轮新建`);
      this.restorePendingHandoff();
      this.resetSession();
    } else if (res.error) {
      this.d.log.warn(`codex 本轮报错（${res.error.slice(0, 120)}），丢弃会话，下一轮新建`);
      this.restorePendingHandoff();
      this.resetSession();
    } else if (this.d.isolated && (tooLong || nearLimit)) {
      this.resetSession();
    } else if (tooLong || nearLimit) {
      if (tooLong) this.d.log.info(`codex 会话累计已达上限，主动交接换新会话（上下文 ${ctxTokens ?? "?"} tokens）`);
      let made: { id: number | null; tokens: number; llmCalls: number } | null = null;
      try {
        made = await this.handoff(ctxTokens ?? 0, {
          tokensLeft: limits.tokensLeft - res.tokens,
          callsLeft: limits.callsLeft - res.llmCalls,
        });
        res.tokens += made.tokens;
        res.llmCalls += made.llmCalls;
        res.handoffId = made.id ?? undefined;
      } finally {
        if (made?.id != null) this.commitPendingHandoff();
        else this.restorePendingHandoff();
      }
    } else {
      this.commitPendingHandoff();
    }
    return res;
  }

  async review(prompt: string, limits: RunLimits, tools: ToolDefinition[], systemPrompt: string): Promise<RunResult> {
    const fullPrompt = tools.length
      ? `${buildCodexBridgeGuide(tools, systemPrompt)}\n\n---\n\n${prompt}`
      : `${systemPrompt.trim()}\n\n---\n\n${prompt}\n\n（注意：本次为只读判断，请勿调用任何工具，直接按要求输出结果文本。）`;
    return this.execCodexTurn({
      prompt: fullPrompt,
      threadId: null,
      tools,
      limits,
      recordSessionLog: false,
      rawUserPromptForLog: prompt,
    });
  }

  private async handoff(
    ctxTokens: number,
    limits: RunLimits,
  ): Promise<{ id: number | null; tokens: number; llmCalls: number }> {
    const threadId = this.threadId;
    this.d.log.info(`codex 上下文 ${ctxTokens} tokens 达到交接阈值，生成交接文档并切换新会话`);
    try {
      const timeoutMs = this.d.cfg.handoff.timeoutMs ?? 90_000;
      const r = await this.execCodexTurn({
        prompt: handoffPrompt(),
        threadId,
        tools: [],
        limits,
        timeoutMs,
        timeoutReason: "handoff-timeout",
        recordSessionLog: true,
        rawUserPromptForLog: handoffPrompt(),
      });
      if (r.aborted || r.error) {
        this.d.log.warn(`codex 交接未完成（${r.abortReason ?? r.error ?? "unknown"}），不写入残缺交接`);
        return { id: null, tokens: r.tokens, llmCalls: r.llmCalls };
      }
      const text = r.assistantText.trim();
      if (!text) {
        this.d.log.warn("codex 交接回复为空，跳过交接落库");
        return { id: null, tokens: r.tokens, llmCalls: r.llmCalls };
      }
      const file = path.join(this.d.cfg.dataDir, "handoffs", `handoff-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
      fs.writeFileSync(file, `${text}\n`);
      const id = this.d.store.addHandoff(text, ctxTokens || r.tokens, file);
      this.pendingHandoff = text;
      this.pendingHandoffId = id;
      this.d.log.info(`codex 交接文档 #${id} 已存档：${file}`);
      return { id, tokens: r.tokens, llmCalls: r.llmCalls };
    } finally {
      this.resetSession();
    }
  }

  abortActive(reason = "user-interrupt"): boolean {
    if (!this.activeAbort) return false;
    this.activeAbort(reason);
    return true;
  }

  private async execCodexTurn(opts: {
    prompt: string;
    threadId: string | null;
    tools: ToolDefinition[];
    imagePaths?: string[];
    limits: RunLimits;
    timeoutMs?: number;
    timeoutReason?: string;
    recordSessionLog: boolean;
    rawUserPromptForLog: string;
    trackActive?: boolean;
  }): Promise<RunResult> {
    const out: RunResult = {
      assistantText: "",
      toolCalls: [],
      llmCalls: 0,
      tokens: 0,
      rawTokens: 0,
      cost: 0,
      cacheHit: 0,
      cacheMiss: 0,
      outTokens: 0,
      aborted: false,
      contextTokens: null,
    };

    const bin = resolveCodexBin(this.d.codexBin);
    if (!bin) {
      throw new Error("未找到 codex CLI 可执行文件：请确认已安装 Codex CLI 或配置 CODEX_BIN");
    }

    const bridgeUrl = await this.bridge.ensureStarted();
    const invToken = crypto.randomBytes(24).toString("hex");
    const abortCtl = new AbortController();
    const modelId = String(this.d.model.id ?? "").trim();
    const rate = this.d.cfg.limits.cacheReadRate;
    const effort = normalizeEffort(this.d.cfg.llm.thinkingLevel);
    const lastMsgFile = path.join(this.inboxDir, `last-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);

    const pendingBridgeTools = new Map<string, { name: string; args: unknown }>();
    const sessionEntries: Record<string, unknown>[] = [];
    const startedAt = Date.now();
    let firstEventAt: number | null = null;
    let firstToolAt: number | null = null;
    let lastToolEndAt: number | null = null;
    let seenThreadId = opts.threadId;
    let baseline = opts.threadId ? this.usageBaseline : undefined;
    let completed = false;
    let lastAgentText = "";
    let streamError = "";

    const idleMs = Math.max(1, opts.timeoutMs ?? this.d.cfg.limits.turnTimeoutMs);
    const maxMs = Math.max(idleMs, this.d.cfg.limits.turnMaxMs ?? 1_800_000);
    const graceMs = Math.max(0, this.d.cfg.limits.turnTimeoutGraceMs ?? 15_000);
    const timeoutReason = opts.timeoutReason ?? "turn-timeout";

    let child: ReturnType<typeof spawn> | null = null;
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
      abortCtl.abort();
      if (child?.pid) killTree(child.pid, "SIGTERM");
      hardTimer = setTimeout(() => {
        if (child?.pid) killTree(child.pid, "SIGKILL");
        resolveHard("hard");
      }, graceMs);
    };

    const touch = () => {
      if (out.aborted) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abort(timeoutReason, "idle"), idleMs);
    };

    const ceilingTimer = setTimeout(() => abort(timeoutReason, "ceiling"), maxMs);

    this.bridge.invocations.set(invToken, {
      tools: new Map(opts.tools.map((t) => [t.name, t])),
      abortSignal: abortCtl.signal,
      inboxDir: this.inboxDir,
      cwd: this.cwd,
      viewHint: "可直接读取该本地文件查看",
      beforeToolCall: opts.trackActive ? this.d.beforeBridgeToolCall : undefined,
      onStart: (callId, name, args) => {
        touch();
        if (firstEventAt === null) firstEventAt = Date.now();
        if (firstToolAt === null) firstToolAt = Date.now();
        pendingBridgeTools.set(callId, { name, args });
      },
      onEnd: (ev) => {
        touch();
        lastToolEndAt = Date.now();
        pendingBridgeTools.delete(ev.callId);
        out.toolCalls.push({
          name: ev.name,
          args: ev.args,
          result: ev.result,
          isError: ev.isError,
          ...(typeof ev.ok === "boolean" ? { ok: ev.ok } : {}),
        });
        const nowIso = new Date().toISOString();
        sessionEntries.push(
          {
            type: "message",
            timestamp: nowIso,
            message: {
              role: "assistant",
              provider: CODEX_PROVIDER,
              model: modelId,
              content: [{ type: "toolCall", id: ev.callId, name: ev.name, arguments: ev.args }],
            },
          },
          {
            type: "message",
            timestamp: nowIso,
            message: {
              role: "toolResult",
              toolCallId: ev.callId,
              toolName: ev.name,
              isError: ev.isError,
              durationMs: ev.durationMs,
              content: [{ type: "text", text: ev.result }],
            },
          },
        );
        if (ev.halt) abort(ev.halt);
      },
    });

    const args: string[] = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--dangerously-bypass-approvals-and-sandbox",
      "-o",
      lastMsgFile,
    ];
    if (!opts.threadId) {
      args.push("--no-subagents", "-C", this.cwd);
    }
    if (modelId) {
      args.push("-m", modelId);
    }
    if (effort) {
      args.push("-c", `model_reasoning_effort=${effort}`);
    }
    if (opts.threadId) {
      args.push("resume", opts.threadId);
    }
    for (const imgPath of opts.imagePaths ?? []) {
      args.push(`--image=${imgPath}`);
    }
    args.push("-");

    const pathParts = [
      this.binDir,
      path.dirname(process.execPath),
      path.dirname(bin),
      process.env.PATH ?? "",
    ].filter(Boolean);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: pathParts.join(path.delimiter),
      RB_UFA_BRIDGE_URL: bridgeUrl,
      RB_UFA_BRIDGE_TOKEN: invToken,
    };

    if (opts.recordSessionLog) {
      if (!opts.threadId) {
        sessionEntries.push({
          type: "model_change",
          timestamp: new Date(startedAt).toISOString(),
          provider: CODEX_PROVIDER,
          modelId,
        });
      }
      sessionEntries.push({
        type: "message",
        timestamp: new Date(startedAt).toISOString(),
        message: {
          role: "user",
          timestamp: startedAt,
          content: [{ type: "text", text: opts.rawUserPromptForLog }],
        },
      });
    }

    let stderrBuf = "";

    const handleJsonLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let obj: any;
      try { obj = JSON.parse(trimmed); } catch { return; }
      touch();
      if (firstEventAt === null) firstEventAt = Date.now();

      if (obj.type === "thread.started" && typeof obj.thread_id === "string" && obj.thread_id) {
        seenThreadId = obj.thread_id;
        return;
      }
      if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
        const item = obj.item;
        if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
          lastAgentText = item.text;
        } else if (item.type === "command_execution") {
          const cmd = String(item.command ?? "");
          if (!/\brb-ufa\b/.test(cmd)) {
            if (firstToolAt === null) firstToolAt = Date.now();
            lastToolEndAt = Date.now();
            out.toolCalls.push({
              name: "codex:shell",
              args: { command: cmd },
              result: previewText(String(item.aggregated_output ?? item.output ?? "")),
              isError: String(item.status ?? "") === "failed",
            });
          }
        }
        return;
      }
      if (obj.type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
        out.llmCalls++;
        const total = {
          input_tokens: Number(obj.usage.input_tokens) || 0,
          cached_input_tokens: Number(obj.usage.cached_input_tokens) || 0,
          output_tokens: Number(obj.usage.output_tokens) || 0,
        };
        const prev = baseline?.id === seenThreadId ? baseline : undefined;
        const u = turnUsage(total, prev?.total);
        if (seenThreadId) {
          baseline = { id: seenThreadId, started: prev?.started ?? startedAt, total };
          completed = true;
          if (opts.recordSessionLog) this.usageBaseline = baseline;
        }
        const hit = Math.min(u.input_tokens, u.cached_input_tokens);
        const miss = u.input_tokens - hit;
        const outTok = u.output_tokens;
        const stepRaw = u.input_tokens + outTok;
        out.cacheMiss = (out.cacheMiss ?? 0) + miss;
        out.cacheHit = (out.cacheHit ?? 0) + hit;
        out.outTokens = (out.outTokens ?? 0) + outTok;
        out.rawTokens = (out.rawTokens ?? 0) + stepRaw;
        out.tokens += Math.ceil(miss + outTok + hit * rate);

        this.d.onUsage?.({
          ts: Date.now(),
          model: modelId,
          cacheHit: hit,
          cacheMiss: miss,
          outTokens: outTok,
          totalTokens: stepRaw,
          costUsd: 0,
        });
        if (out.tokens >= opts.limits.tokensLeft) abort("daily-token-cap");
        else if (out.llmCalls >= opts.limits.callsLeft) abort("daily-call-cap");
        return;
      }
      if (obj.type === "turn.failed") {
        const msg = obj.error?.message ?? obj.message ?? "codex turn failed";
        streamError = String(msg).trim();
        return;
      }
      if (obj.type === "error") {
        const msg = obj.message ?? obj.error?.message ?? "";
        if (msg) streamError = String(msg).trim();
      }
    };

    try {
      touch();
      if (opts.trackActive) this.activeAbort = abort;
      const plan = spawnPlan(bin, args);
      const exitPromise = new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
        try {
          child = spawn(plan.file, plan.args, {
            cwd: this.cwd,
            env,
            shell: plan.shell,
            windowsHide: true,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"],
          });
          child.stdin?.on("error", () => { /* child 可能已提前退出 */ });
          child.stdin?.end(opts.prompt, "utf8");
        } catch (e) {
          return resolve({ code: null, spawnError: (e as Error).message });
        }
        let lineBuf = "";
        child.stdout?.on("data", (chunk: Buffer | string) => {
          lineBuf += chunk.toString();
          let nl = lineBuf.indexOf("\n");
          while (nl >= 0) {
            const one = lineBuf.slice(0, nl);
            lineBuf = lineBuf.slice(nl + 1);
            handleJsonLine(one);
            nl = lineBuf.indexOf("\n");
          }
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          touch();
          stderrBuf += chunk.toString();
          if (stderrBuf.length > 8_000) stderrBuf = stderrBuf.slice(-8_000);
        });
        child.on("error", (e) => resolve({ code: null, spawnError: e.message }));
        child.on("close", (code) => {
          if (lineBuf.trim()) handleJsonLine(lineBuf);
          resolve({ code });
        });
      });

      const outcome = await Promise.race([exitPromise, hard]);
      if (outcome === "hard") {
        this.d.log.error(
          `codex 在 abort(${out.abortReason}) 后 ${graceMs}ms 仍未退出，强制放弃等待（在跑工具：${
            [...pendingBridgeTools.values()].map((t) => t.name).join(",") || "无"
          }）`,
        );
      } else if (!out.aborted) {
        if (outcome.spawnError) {
          out.error = outcome.spawnError;
        } else if (streamError && outcome.code !== 0) {
          out.error = streamError.slice(0, 500);
        } else if (outcome.code !== 0) {
          out.error = (streamError || stderrBuf.trim() || `codex 进程异常退出（code=${outcome.code}）`).slice(0, 500);
        }
      }

      let fileText = "";
      try {
        if (fs.existsSync(lastMsgFile)) {
          fileText = fs.readFileSync(lastMsgFile, "utf8");
          fs.rmSync(lastMsgFile, { force: true });
        }
      } catch { /* ignore */ }

      out.assistantText = (fileText || lastAgentText || "").trim();
      out.elapsedMs = Date.now() - startedAt;
      out.timings = {
        ...(firstEventAt !== null ? { firstEventMs: firstEventAt - startedAt } : {}),
        ...(firstToolAt !== null ? { firstToolMs: firstToolAt - startedAt } : {}),
        ...(lastToolEndAt !== null ? { lastToolEndMs: lastToolEndAt - startedAt } : {}),
      };

      if (out.aborted && pendingBridgeTools.size) {
        out.pendingTools = [...pendingBridgeTools.values()];
      }

      if (completed && baseline) {
        out.contextTokens = lastContext(baseline.id, baseline.started, baseline.total);
      }
      if (!out.aborted && !out.error && seenThreadId && opts.recordSessionLog) {
        this.threadId = seenThreadId;
      }

      if (opts.recordSessionLog && seenThreadId) {
        sessionEntries.push({
          type: "message",
          timestamp: new Date().toISOString(),
          message: {
            role: "assistant",
            provider: CODEX_PROVIDER,
            model: modelId,
            stopReason: out.aborted ? "aborted" : out.error ? "error" : "stop",
            durationMs: out.elapsedMs,
            usage: {
              input: out.cacheMiss ?? 0,
              output: out.outTokens ?? 0,
              cacheRead: out.cacheHit ?? 0,
              cacheWrite: 0,
              totalTokens: out.rawTokens ?? 0,
              cost: { total: 0 },
            },
            content: [{ type: "text", text: out.assistantText || (out.error ? `[error] ${out.error}` : "") }],
          },
        });
        this.appendSessionJsonl(seenThreadId, sessionEntries);
      }

      return out;
    } finally {
      if (opts.trackActive && this.activeAbort === abort) this.activeAbort = null;
      this.bridge.invocations.delete(invToken);
      clearTimeout(idleTimer);
      clearTimeout(ceilingTimer);
      clearTimeout(hardTimer);
      try { fs.rmSync(lastMsgFile, { force: true }); } catch { /* ignore */ }
    }
  }
}
