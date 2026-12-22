/**
 * 外部无头 CLI 引擎（agy / codex）共用的本地回环工具桥与 `rb-ufa` 垫片：
 * - 仅监听 127.0.0.1 随机端口，按每次唤醒生成一次性 Bearer token；
 * - 将当前进程内存中的 UFA ToolDefinition[] 暴露给子进程通过 `rb-ufa` 调用，
 *   复用风格闸、防抢话、主聊天约束、任务审批、游标与 beforeBridgeToolCall 预检。
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolLog } from "./engine.ts";

export interface BridgeInvocation {
  tools: Map<string, ToolDefinition>;
  abortSignal: AbortSignal;
  inboxDir: string;
  cwd: string;
  viewHint?: string;
  beforeToolCall?: (toolName: string, args: unknown) => { block: boolean; message: string } | null;
  onStart: (callId: string, name: string, args: unknown) => void;
  onEnd: (entry: ToolLog & { callId: string; durationMs: number; halt?: string }) => void;
}

export const previewText = (text: string): string => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

export function extOfMime(mime: string): string {
  const m = String(mime ?? "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  return "jpg";
}

/** 从 TypeBox / JSON Schema 提取紧凑字段说明，供首轮系统说明参考。 */
export function summarizeToolSchema(t: ToolDefinition): string {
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

export const RB_UFA_SCRIPT = `#!/usr/bin/env node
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
    const query = argv[0] === "--help" && argv[1] ? "?name=" + encodeURIComponent(argv[1]) : "";
    const r = await fetch(url + "/tools" + query, { headers: { authorization: "Bearer " + token } });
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

export function ensureRbUfaShims(binDir: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  const jsPath = path.join(binDir, "rb-ufa.mjs");
  fs.writeFileSync(jsPath, RB_UFA_SCRIPT, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, "rb-ufa.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
  } else {
    const shPath = path.join(binDir, "rb-ufa");
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
    try { fs.chmodSync(shPath, 0o755); } catch { /* ignore */ }
  }
}

export class CliBridgeServer {
  private server: http.Server | null = null;
  private url = "";
  readonly invocations = new Map<string, BridgeInvocation>();

  async ensureStarted(): Promise<string> {
    if (this.server && this.url) return this.url;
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
          const name = url.searchParams.get("name");
          const tools = [...inv.tools.values()].filter(t => !name || t.name === name);
          const text = tools.map(summarizeToolSchema).join("\n");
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
                parts.push(`[图片已落盘：${rel}${inv.viewHint ? `，${inv.viewHint}` : ""}]`);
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
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.url = "";
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

export function cleanOldInboxFiles(inboxDir: string): void {
  try {
    const cutoff = Date.now() - 24 * 3600_000;
    for (const f of fs.readdirSync(inboxDir)) {
      const abs = path.join(inboxDir, f);
      try {
        if (fs.statSync(abs).mtimeMs < cutoff) fs.rmSync(abs, { force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
