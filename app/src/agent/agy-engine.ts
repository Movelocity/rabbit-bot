/**
 * Antigravity CLI (agy -p) 引擎封装：
 * - 通过官方合规的 `agy -p --output-format stream-json` 无头模式运行 UFA；
 * - 进程内起一个仅监听 127.0.0.1 的临时回环工具桥 + `rb-ufa` 命令行垫片，
 *   让 agy 在不暴露全局端口、不改全局 MCP 配置的前提下，直接调用当前进程内存里的
 *   rabbit-bot UFA ToolDefinition[]（100% 复用风格闸、防抢话、主聊天约束、任务审批与游标）；
 * - 按 `conversation_id` 续接会话，达到上下文阈值时自动生成交接文档并换新会话，
 *   同时写入 `data/sessions/agy-<id>.jsonl` 供管理台「模型日志」与「用量统计」直接读取。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Config } from "../config.ts";
import type { Store } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { killTree, spawnPlan } from "../core/platform.ts";
import { runtimeDir } from "../core/runtime.ts";
import { ANTIGRAVITY_PROVIDER, normalizeAgyModelId, resolveAgyBin } from "../ops/agy.ts";
import type { AgentEngine, ImagePart, RunLimits, RunResult, ToolLog } from "./engine.ts";
import { handoffPrompt } from "./prompt.ts";

export interface AgyEngineDeps {
  cfg: Config;
  store: Store;
  log: Logger;
  tools: ToolDefinition[];
  systemPrompt: string | (() => string);
  model: Model<any>;
  inMemorySessions?: boolean;
  /** 测试可注入自定义 agy 可执行文件 */
  agyBin?: string;
  /** 桥接调用副作用工具前的预检：命中新未读时可拦截并提醒模型先看新消息 */
  beforeBridgeToolCall?: (toolName: string, args: unknown) => { block: boolean; message: string } | null;
  onUsage?: (u: {
    ts: number; model: string; cacheHit: number; cacheMiss: number;
    outTokens: number; totalTokens: number; costUsd: number;
  }) => void;
}

interface ActiveInvocation {
  tools: Map<string, ToolDefinition>;
  abortSignal: AbortSignal;
  inboxDir: string;
  cwd: string;
  beforeToolCall?: (toolName: string, args: unknown) => { block: boolean; message: string } | null;
  onStart: (callId: string, name: string, args: unknown) => void;
  onEnd: (entry: ToolLog & { callId: string; durationMs: number; halt?: string }) => void;
}

const previewText = (text: string): string => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

function extOfMime(mime: string): string {
  const m = String(mime ?? "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  return "jpg";
}

/** 从 TypeBox / JSON Schema 提取紧凑字段说明，供首轮系统说明给 agy 参考。 */
function summarizeToolSchema(t: ToolDefinition): string {
  const schema = (t as { parameters?: Record<string, any> }).parameters;
  const props = schema?.properties && typeof schema.properties === "object"
    ? Object.entries(schema.properties as Record<string, any>)
    : [];
  const req = new Set<string>(Array.isArray(schema?.required) ? schema.required : []);
  const fields = props.map(([k, v]) => {
    const star = req.has(k) ? "*" : "";
    const desc = typeof v?.description === "string" ? v.description.slice(0, 80) : "";
    return desc ? `${k}${star}(${desc})` : `${k}${star}`;
  });
  return `- \`${t.name}\`：${t.description}${fields.length ? `\n  参数：${fields.join("；")}` : ""}`;
}

function buildBridgeGuide(tools: ToolDefinition[], includeSystem?: string): string {
  const lines: string[] = [];
  if (includeSystem?.trim()) {
    lines.push(includeSystem.trim(), "");
  }
  lines.push(
    "## Antigravity UFA 运行桥接规程（硬性边界）",
    "",
    "你正通过 Antigravity Headless 模式担任 `rabbit-bot` 的内置 UFA（前脑），当前工作目录即运行时根目录（对应提示词中的 `/work`）。",
    "",
    "1. **工具调用方式**：凡提示词中提到的 `chat`、`task`、`memory`、`working_memory`、`knowledge`、`map`、`skills`、`schedule`、`approval`、`pm`、`read_file`、`edit_file`、`upload` 等 UFA 工具，一律通过 `run_command` 执行本轮已注入 PATH 的 `rb-ufa` 命令调用：",
    "   - 语法：`rb-ufa <工具名> '<JSON参数>'`（请用单引号包裹 JSON，避免 shell 变量展开）",
    "   - 发消息示例：`rb-ufa chat '{\"action\":\"send\",\"pool\":\"p1\",\"content\":\"收到，我马上安排。\"}'`",
    "   - 本轮不回示例：`rb-ufa chat '{\"action\":\"skip\",\"reason\":\"群聊未点名且无需插话\"}'`",
    "   - 建任务示例：`rb-ufa task '{\"action\":\"create\",\"name\":\"#修复构建\",\"goal\":\"...\",\"deliverable\":\"...\",\"constraints\":\"...\",\"acceptance\":\"...\",\"work_dir\":\"/abs/path\",\"objects\":[\"project:xxx\"]}'`",
    "2. **唯一出站通道**：只有调用 `rb-ufa chat '{\"action\":\"send\",...}'` 的内容才会被飞书/网页端用户看到；你直接输出的普通回复仅写入后台日志。决定不回复时必须调 `rb-ufa chat '{\"action\":\"skip\",\"reason\":\"...\"}'`。",
    "3. **严禁越界自查或开子代理**：不要调用 `invoke_subagent`、`define_subagent`、`run_workflow` 或 `browser_subagent` 去翻业务源码、查线上库或改业务代码；重活一律通过 `rb-ufa task` 建单交给 WA（opencode）执行。",
    "4. **当前轮未读已由调度器注入**：不要运行 `npm --prefix app run ufa -- chat unread` 或 `chat ack`，直接处理下方唤醒消息中的未读内容即可；本地 `prompt/scene-*.md`、`skills/*/SKILL.md`、`memory.md`、`shared/` 位于当前目录，可直接用 `view_file` 或 `rb-ufa read_file` 读取。",
    "",
    "### 当前可用 `rb-ufa` 工具清单",
    ...tools.map(summarizeToolSchema),
  );
  return lines.join("\n");
}

const RB_UFA_SCRIPT = `#!/usr/bin/env node
const url = process.env.RB_UFA_BRIDGE_URL;
const token = process.env.RB_UFA_BRIDGE_TOKEN;
if (!url || !token) {
  console.error("rb-ufa: missing RB_UFA_BRIDGE_URL / RB_UFA_BRIDGE_TOKEN");
  process.exit(2);
}

function parseValue(v) {
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\\d+(\\.\\d+)?$/.test(v) && v.length < 16) return Number(v);
  if ((v.startsWith("[") && v.endsWith("]")) || (v.startsWith("{") && v.endsWith("}"))) {
    try { return JSON.parse(v); } catch {}
  }
  return v;
}

function parseCliFlags(tool, rest) {
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) continue;
    const body = a.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      out[body.slice(0, eq)] = parseValue(body.slice(eq + 1));
      continue;
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[body] = parseValue(next);
      i++;
    } else {
      out[body] = true;
    }
  }
  if (tool === "chat" && out.text !== undefined && out.content === undefined) {
    out.content = String(out.text);
    delete out.text;
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "--list") {
    const r = await fetch(url + "/tools", { headers: { authorization: "Bearer " + token } });
    console.log(await r.text());
    process.exit(r.ok ? 0 : 1);
  }
  const tool = argv[0];
  const rest = argv.slice(1);
  let args = {};
  if (rest.length === 1 && !rest[0].startsWith("--")) {
    const raw = rest[0].trim();
    args = raw ? JSON.parse(raw) : {};
  } else if (rest.length > 0 && rest[0].startsWith("--")) {
    args = parseCliFlags(tool, rest);
  } else if (rest.length > 1) {
    args = JSON.parse(rest.join(" "));
  }
  const r = await fetch(url + "/call", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify({ tool, args }),
  });
  const data = await r.json().catch(() => ({ ok: false, text: "bridge invalid json", isError: true }));
  if (data.text) process.stdout.write(String(data.text) + (String(data.text).endsWith("\\n") ? "" : "\\n"));
  process.exit(data.isError || !r.ok ? 1 : 0);
}

main().catch((e) => {
  console.error("rb-ufa error:", e && e.message ? e.message : String(e));
  process.exit(1);
});
`;

export class AgyEngine implements AgentEngine {
  readonly seenPools = new Set<string>();
  readonly supportsSteer = false;
  private conversationId: string | null = null;
  private activeAbort: ((why: string) => void) | null = null;
  private pendingHandoff: string | null = null;
  private pendingHandoffId: number | null = null;
  private takenHandoff: { id: number; content: string } | null = null;
  private readonly cwd: string;
  private readonly sessionDir: string;
  private readonly inboxDir: string;
  private readonly binDir: string;
  private server: http.Server | null = null;
  private bridgeUrl = "";
  private readonly invocations = new Map<string, ActiveInvocation>();

  constructor(private d: AgyEngineDeps) {
    this.cwd = runtimeDir(d.cfg);
    this.sessionDir = path.join(d.cfg.dataDir, "sessions");
    this.inboxDir = path.join(this.cwd, ".agy-inbox");
    this.binDir = path.join(d.cfg.dataDir, "run", "bin");
    for (const p of [this.cwd, this.sessionDir, this.inboxDir, this.binDir, path.join(d.cfg.dataDir, "handoffs")]) {
      fs.mkdirSync(p, { recursive: true });
    }
    this.ensureShimScripts();
    const restore = d.store.latestUnconsumedHandoff();
    if (restore) {
      this.pendingHandoff = restore.content;
      this.pendingHandoffId = restore.id;
    }
  }

  private ensureShimScripts(): void {
    const jsPath = path.join(this.binDir, "rb-ufa.mjs");
    fs.writeFileSync(jsPath, RB_UFA_SCRIPT, "utf8");
    if (process.platform === "win32") {
      const cmdPath = path.join(this.binDir, "rb-ufa.cmd");
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    } else {
      const shPath = path.join(this.binDir, "rb-ufa");
      fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
      try { fs.chmodSync(shPath, 0o755); } catch { /* ignore */ }
    }
  }

  private async ensureBridgeServer(): Promise<string> {
    if (this.server && this.bridgeUrl) return this.bridgeUrl;
    const srv = http.createServer(async (req, res) => {
      try {
        const auth = String(req.headers.authorization ?? "");
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const inv = token ? this.invocations.get(token) : undefined;
        if (!inv) {
          res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ isError: true, text: "unauthorized bridge token" }));
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/tools") {
          const text = [...inv.tools.values()].map(summarizeToolSchema).join("\n");
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          res.end(text);
          return;
        }
        if (req.method === "POST" && url.pathname === "/call") {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const body = raw ? JSON.parse(raw) as { tool?: string; args?: unknown } : {};
          const toolName = String(body.tool ?? "").trim();
          const toolDef = inv.tools.get(toolName);
          if (!toolDef) {
            res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({
              isError: true,
              text: `未知工具：${toolName}（可用：${[...inv.tools.keys()].join(", ")}）`,
            }));
            return;
          }
          const callId = `rb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const args = (body.args && typeof body.args === "object") ? body.args : {};
          const t0 = Date.now();
          inv.onStart(callId, toolName, args);
          const precheck = inv.beforeToolCall?.(toolName, args);
          if (precheck?.block) {
            inv.onEnd({
              callId,
              name: toolName,
              args,
              result: previewText(precheck.message),
              isError: false,
              ok: false,
              durationMs: Date.now() - t0,
            });
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ isError: false, ok: false, text: precheck.message }));
            return;
          }
          try {
            const result: any = await (toolDef as any).execute(callId, args, inv.abortSignal, undefined, undefined);
            const parts: string[] = [];
            for (const c of result?.content ?? []) {
              if (c?.type === "text" && c.text) {
                parts.push(String(c.text));
              } else if (c?.type === "image" && c.data) {
                const ext = extOfMime(c.mimeType ?? "image/jpeg");
                const name = `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
                const abs = path.join(inv.inboxDir, name);
                fs.writeFileSync(abs, Buffer.from(String(c.data), "base64"));
                const rel = path.relative(inv.cwd, abs);
                parts.push(`[图片已落盘：${rel}，请用 view_file 查看]`);
              }
            }
            const text = parts.join("\n").trim() || "(ok)";
            const ok = result?.details?.ok;
            const halt = typeof result?.details?.halt === "string" ? result.details.halt : undefined;
            inv.onEnd({
              callId,
              name: toolName,
              args,
              result: previewText(text),
              isError: false,
              ...(typeof ok === "boolean" ? { ok } : {}),
              durationMs: Date.now() - t0,
              halt,
            });
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ isError: false, ok: ok ?? true, text }));
            return;
          } catch (e) {
            const errText = (e as Error).message || String(e);
            inv.onEnd({
              callId,
              name: toolName,
              args,
              result: previewText(errText),
              isError: true,
              ok: false,
              durationMs: Date.now() - t0,
            });
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ isError: true, ok: false, text: `工具执行出错：${errText}` }));
            return;
          }
        }
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ isError: true, text: "not found" }));
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ isError: true, text: (e as Error).message }));
      }
    });
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve());
    });
    srv.unref();
    const port = (srv.address() as AddressInfo).port;
    this.server = srv;
    this.bridgeUrl = `http://127.0.0.1:${port}`;
    return this.bridgeUrl;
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
    this.conversationId = null;
    this.seenPools.clear();
  }

  switchModel(model: Model<any>, _modelRuntime: ModelRuntime): void {
    const previous = `${this.d.model.provider}/${this.d.model.id}`;
    this.d.model = model;
    this.resetSession();
    this.d.log.info(`Antigravity 模型已切换：${previous} → ${model.provider}/${model.id}；下一轮新建 agy 会话`);
  }

  async dispose(): Promise<void> {
    this.resetSession();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.bridgeUrl = "";
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }

  private stageImages(images?: ImagePart[]): string[] {
    if (!images?.length) return [];
    this.cleanOldInboxFiles();
    const out: string[] = [];
    const ts = Date.now();
    images.forEach((img, idx) => {
      const ext = extOfMime(img.mimeType);
      const name = `wake-${ts}-${idx + 1}.${ext}`;
      const abs = path.join(this.inboxDir, name);
      fs.writeFileSync(abs, Buffer.from(img.data, "base64"));
      out.push(path.relative(this.cwd, abs));
    });
    return out;
  }

  private cleanOldInboxFiles(): void {
    try {
      const cutoff = Date.now() - 24 * 3600_000;
      for (const f of fs.readdirSync(this.inboxDir)) {
        const abs = path.join(this.inboxDir, f);
        try {
          if (fs.statSync(abs).mtimeMs < cutoff) fs.rmSync(abs, { force: true });
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  private appendSessionJsonl(convId: string, entries: Record<string, unknown>[]): void {
    if (this.d.inMemorySessions || !convId || !entries.length) return;
    const safeId = `agy-${convId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const file = path.join(this.sessionDir, `${safeId}.jsonl`);
    const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    try {
      fs.appendFileSync(file, lines, "utf8");
    } catch { /* 日志落盘失败不影响主流程 */ }
  }

  async run(prompt: string, limits: RunLimits, images?: ImagePart[]): Promise<RunResult> {
    if (this.takeFreshFlag()) {
      this.resetSession();
      this.d.log.info("收到刷新标记：下一轮新建 agy 会话");
    }
    const stagedPaths = this.stageImages(images);
    const imageSuffix = stagedPaths.length
      ? `\n\n【本轮附带图片本地路径（可直接用 view_file 查看）】\n${stagedPaths.map((p, i) => `${i + 1}. ${p}`).join("\n")}`
      : "";

    const isFresh = !this.conversationId;
    const composedPrompt = isFresh
      ? `${buildBridgeGuide(this.d.tools, this.systemPromptText())}\n\n---\n\n${prompt}${imageSuffix}`
      : `${prompt}${imageSuffix}`;

    let res = await this.execAgyTurn({
      prompt: composedPrompt,
      conversationId: this.conversationId,
      tools: this.d.tools,
      limits,
      recordSessionLog: true,
      rawUserPromptForLog: prompt,
      trackActive: true,
    });

    // 若旧 conversation_id 在本机 agy 已被清理，自动退回新建会话重试一次
    if (
      !isFresh
      && res.error
      && !res.toolCalls.length
      && /conversation.*not found|unknown conversation|no such conversation|invalid conversation/i.test(res.error)
    ) {
      this.d.log.warn(`agy 旧会话 ${this.conversationId} 不可用（${res.error.slice(0, 100)}），自动重建新会话重试`);
      this.resetSession();
      const retryPrompt = `${buildBridgeGuide(this.d.tools, this.systemPromptText())}\n\n---\n\n${prompt}${imageSuffix}`;
      res = await this.execAgyTurn({
        prompt: retryPrompt,
        conversationId: null,
        tools: this.d.tools,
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
      this.d.log.warn(`agy 本轮被中止（${res.abortReason ?? "aborted"}），丢弃会话，下一轮新建`);
      this.restorePendingHandoff();
      this.resetSession();
    } else if (res.error) {
      this.d.log.warn(`agy 本轮报错（${res.error.slice(0, 120)}），丢弃会话，下一轮新建`);
      this.restorePendingHandoff();
      this.resetSession();
    } else if (tooLong || nearLimit) {
      if (tooLong) this.d.log.info(`agy 会话累计已达上限，主动交接换新会话（上下文 ${ctxTokens ?? "?"} tokens）`);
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
      ? `${buildBridgeGuide(tools, systemPrompt)}\n\n---\n\n${prompt}`
      : `${systemPrompt.trim()}\n\n---\n\n${prompt}\n\n（注意：本次为只读判断，请勿调用任何工具，直接按要求输出结果文本。）`;
    return this.execAgyTurn({
      prompt: fullPrompt,
      conversationId: null,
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
    const convId = this.conversationId;
    this.d.log.info(`agy 上下文 ${ctxTokens} tokens 达到交接阈值，生成交接文档并切换新会话`);
    try {
      const timeoutMs = this.d.cfg.handoff.timeoutMs ?? 90_000;
      const r = await this.execAgyTurn({
        prompt: handoffPrompt(),
        conversationId: convId,
        tools: [],
        limits,
        timeoutMs,
        timeoutReason: "handoff-timeout",
        recordSessionLog: true,
        rawUserPromptForLog: handoffPrompt(),
      });
      if (r.aborted || r.error) {
        this.d.log.warn(`agy 交接未完成（${r.abortReason ?? r.error ?? "unknown"}），不写入残缺交接`);
        return { id: null, tokens: r.tokens, llmCalls: r.llmCalls };
      }
      const text = r.assistantText.trim();
      if (!text) {
        this.d.log.warn("agy 交接回复为空，跳过交接落库");
        return { id: null, tokens: r.tokens, llmCalls: r.llmCalls };
      }
      const file = path.join(this.d.cfg.dataDir, "handoffs", `handoff-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
      fs.writeFileSync(file, `${text}\n`);
      const id = this.d.store.addHandoff(text, ctxTokens || r.tokens, file);
      this.pendingHandoff = text;
      this.pendingHandoffId = id;
      this.d.log.info(`agy 交接文档 #${id} 已存档：${file}`);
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

  private async execAgyTurn(opts: {
    prompt: string;
    conversationId: string | null;
    tools: ToolDefinition[];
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

    const bin = resolveAgyBin(this.d.agyBin);
    if (!bin) {
      throw new Error("未找到 agy CLI 可执行文件：请确认已安装 Antigravity CLI 或配置 AGY_BIN");
    }

    const bridgeUrl = await this.ensureBridgeServer();
    const invToken = crypto.randomBytes(24).toString("hex");
    const abortCtl = new AbortController();
    const modelId = normalizeAgyModelId(this.d.model.id, this.d.cfg.llm.thinkingLevel);
    const rate = this.d.cfg.limits.cacheReadRate;

    const pendingBridgeTools = new Map<string, { name: string; args: unknown }>();
    const pendingNativeTools = new Map<number, { name: string; args: unknown }>();
    const sessionEntries: Record<string, unknown>[] = [];
    const startedAt = Date.now();
    let firstEventAt: number | null = null;
    let firstToolAt: number | null = null;
    let lastToolEndAt: number | null = null;
    let seenConvId = opts.conversationId;
    let streamedText = "";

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

    this.invocations.set(invToken, {
      tools: new Map(opts.tools.map((t) => [t.name, t])),
      abortSignal: abortCtl.signal,
      inboxDir: this.inboxDir,
      cwd: this.cwd,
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
              provider: ANTIGRAVITY_PROVIDER,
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
      "-p",
      opts.prompt,
      "--model",
      modelId,
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
    ];
    if (opts.conversationId) {
      args.push("--conversation", opts.conversationId);
    }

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
      if (!opts.conversationId) {
        sessionEntries.push({
          type: "model_change",
          timestamp: new Date(startedAt).toISOString(),
          provider: ANTIGRAVITY_PROVIDER,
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
    let finalResultObj: any = null;

    const handleJsonLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let obj: any;
      try { obj = JSON.parse(trimmed); } catch { return; }
      touch();
      if (firstEventAt === null) firstEventAt = Date.now();

      if (typeof obj.conversation_id === "string" && obj.conversation_id) {
        seenConvId = obj.conversation_id;
      }
      if (obj.event === "step_update" && obj.step_update) {
        const su = obj.step_update;
        if (typeof su.conversation_id === "string" && su.conversation_id) {
          seenConvId = su.conversation_id;
        }
        const idx = Number(su.step_index ?? -1);
        if (su.step_type === "tool") {
          const tName = String(su.tool_name ?? su.tool_info?.name ?? "tool");
          const params = su.tool_info?.parameters ?? {};
          const cmdLine = typeof params?.CommandLine === "string" ? params.CommandLine : "";
          const isRbUfaRun = tName === "run_command" && /\brb-ufa\b/.test(cmdLine);
          if (su.state === "ACTIVE") {
            if (firstToolAt === null) firstToolAt = Date.now();
            if (!isRbUfaRun) pendingNativeTools.set(idx, { name: `agy:${tName}`, args: params });
          } else if (su.state === "DONE") {
            lastToolEndAt = Date.now();
            pendingNativeTools.delete(idx);
            if (!isRbUfaRun) {
              const outStr = previewText(String(su.tool_info?.output ?? ""));
              out.toolCalls.push({
                name: `agy:${tName}`,
                args: params,
                result: outStr,
                isError: false,
              });
            }
          }
        } else if (su.step_type === "agent_response") {
          if (typeof su.text_delta === "string") {
            streamedText += su.text_delta;
          }
          if (su.state === "DONE") {
            out.llmCalls++;
            const u = su.usage;
            if (u && typeof u === "object") {
              const miss = Number(u.input_tokens ?? 0) || 0;
              const hit = Number(u.cache_read_tokens ?? 0) || 0;
              const outTok = (Number(u.output_tokens ?? 0) || 0) + (Number(u.thinking_tokens ?? 0) || 0);
              const stepRaw = miss + hit + outTok;
              out.cacheMiss = (out.cacheMiss ?? 0) + miss;
              out.cacheHit = (out.cacheHit ?? 0) + hit;
              out.outTokens = (out.outTokens ?? 0) + outTok;
              out.rawTokens = (out.rawTokens ?? 0) + stepRaw;
              out.tokens += Math.ceil(miss + outTok + hit * rate);
              out.contextTokens = stepRaw;
              this.d.onUsage?.({
                ts: Date.now(),
                model: modelId,
                cacheHit: hit,
                cacheMiss: miss,
                outTokens: outTok,
                totalTokens: stepRaw,
                costUsd: 0,
              });
            }
            if (out.tokens >= opts.limits.tokensLeft) abort("daily-token-cap");
            else if (out.llmCalls >= opts.limits.callsLeft) abort("daily-call-cap");
          }
        }
      } else if (obj.event === "result" && obj.result) {
        finalResultObj = obj.result;
        if (typeof obj.result.conversation_id === "string" && obj.result.conversation_id) {
          seenConvId = obj.result.conversation_id;
        }
      } else if (typeof obj.status === "string" && ("response" in obj || "error" in obj)) {
        // 兼容直接输出单行 JSON 信封的情况
        finalResultObj = obj;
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
            stdio: ["ignore", "pipe", "pipe"],
          });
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
          `agy 在 abort(${out.abortReason}) 后 ${graceMs}ms 仍未退出，强制放弃等待（在跑工具：${
            [...pendingBridgeTools.values(), ...pendingNativeTools.values()].map((t) => t.name).join(",") || "无"
          }）`,
        );
      } else if (!out.aborted) {
        if (outcome.spawnError) {
          out.error = outcome.spawnError;
        } else if (finalResultObj && finalResultObj.status && finalResultObj.status !== "SUCCESS") {
          out.error = String(finalResultObj.error || `agy status=${finalResultObj.status}`).trim();
        } else if (outcome.code !== 0 && !finalResultObj) {
          out.error = (stderrBuf.trim() || `agy 进程异常退出（code=${outcome.code}）`).slice(0, 500);
        }
      }

      // 若上游只汇总在 result.usage 而未推 step_update usage，兜底补齐统计
      if (out.llmCalls === 0 && finalResultObj?.usage && !out.error && !out.aborted) {
        const u = finalResultObj.usage;
        const miss = Number(u.input_tokens ?? 0) || 0;
        const hit = Number(u.cache_read_tokens ?? 0) || 0;
        const outTok = (Number(u.output_tokens ?? 0) || 0) + (Number(u.thinking_tokens ?? 0) || 0);
        const raw = miss + hit + outTok;
        out.llmCalls = Math.max(1, Number(finalResultObj.num_turns ?? 1) || 1);
        out.cacheMiss = miss;
        out.cacheHit = hit;
        out.outTokens = outTok;
        out.rawTokens = raw;
        out.tokens = Math.ceil(miss + outTok + hit * rate);
        out.contextTokens = raw;
        this.d.onUsage?.({
          ts: Date.now(),
          model: modelId,
          cacheHit: hit,
          cacheMiss: miss,
          outTokens: outTok,
          totalTokens: raw,
          costUsd: 0,
        });
      }

      out.assistantText = String(finalResultObj?.response ?? streamedText ?? "").trim();
      out.elapsedMs = Date.now() - startedAt;
      out.timings = {
        ...(firstEventAt !== null ? { firstEventMs: firstEventAt - startedAt } : {}),
        ...(firstToolAt !== null ? { firstToolMs: firstToolAt - startedAt } : {}),
        ...(lastToolEndAt !== null ? { lastToolEndMs: lastToolEndAt - startedAt } : {}),
      };

      if (out.aborted) {
        const pending = [...pendingBridgeTools.values(), ...pendingNativeTools.values()];
        if (pending.length) out.pendingTools = pending;
      }

      if (!out.aborted && !out.error && seenConvId && opts.recordSessionLog) {
        this.conversationId = seenConvId;
      }

      if (opts.recordSessionLog && seenConvId) {
        sessionEntries.push({
          type: "message",
          timestamp: new Date().toISOString(),
          message: {
            role: "assistant",
            provider: ANTIGRAVITY_PROVIDER,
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
        this.appendSessionJsonl(seenConvId, sessionEntries);
      }

      return out;
    } finally {
      if (opts.trackActive && this.activeAbort === abort) this.activeAbort = null;
      this.invocations.delete(invToken);
      clearTimeout(idleTimer);
      clearTimeout(ceilingTimer);
      clearTimeout(hardTimer);
    }
  }
}
