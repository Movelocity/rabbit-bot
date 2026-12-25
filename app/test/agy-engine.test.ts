import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { App } from "../src/app.ts";
import { MockAdapter } from "../src/adapters/mock.ts";
import { Logger } from "../src/core/logger.ts";
import { makeWake } from "../src/core/queue.ts";
import { costUsd } from "../src/core/pricing.ts";
import { createAgyModelDescriptor } from "../src/agent/engine.ts";
import { createFauxModel } from "../src/agent/faux.ts";
import { listLlmSessions, readLlmSession } from "../src/ops/llm-logs.ts";
import { normalizeAgyModelId, parseAgyModelsOutput, resetAgyProbeCache } from "../src/ops/agy.ts";
import { parseRunnerUsage } from "../src/core/task-usage.ts";
import { readRunnerDigest } from "../src/core/runner-tail.ts";
import { startApiServer } from "../src/api.ts";

function makeFakeAgyScript(dir: string): { bin: string; invocationsFile: string } {
  const invocationsFile = path.join(dir, "agy-invocations.jsonl");
  const jsFile = path.join(dir, "fake-agy.mjs");
  const bin = process.platform === "win32" ? path.join(dir, "fake-agy.cmd") : path.join(dir, "fake-agy");

  const code = `#!/usr/bin/env node
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  console.log("1.5.25-mock");
  process.exit(0);
}
if (argv[0] === "models") {
  process.stdout.write("\\r⠋ Fetching available models...\\rgemini-4-carbon-medium   Gemini 4 Carbon (Medium)\\ngemini-4-neon-high       Gemini 4 Neon (High)\\n");
  process.exit(0);
}

function flagVal(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
}

const prompt = flagVal("-p") || "";
const model = flagVal("--model") || "";
const prevConv = flagVal("--conversation");
const convId = prevConv || "conv-mock-001";

fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({ model, prevConv, hasBridgeGuide: prompt.includes("rb-ufa") }) + "\\n");

// 提取唤醒池别名（如 [p1 mock私聊...]）并通过 rb-ufa 发送消息
const poolMatch = /\\[(p\\d+)\\s/.exec(prompt);
const pool = poolMatch ? poolMatch[1] : "p1";

console.log(JSON.stringify({ event: "init", conversation_id: convId, init: { model } }));
console.log(JSON.stringify({
  event: "step_update",
  step_update: {
    conversation_id: convId,
    step_index: 1,
    state: "DONE",
    step_type: "agent_response",
    usage: { input_tokens: 1200, output_tokens: 30, thinking_tokens: 10, cache_read_tokens: prevConv ? 5000 : 0, total_tokens: 1240 }
  }
}));

const payload = JSON.stringify({ action: "send", pool, content: prevConv ? "续接回复成功" : "首轮回复成功" });
const r = spawnSync("rb-ufa", ["chat", payload], { encoding: "utf8", env: process.env });

console.log(JSON.stringify({
  event: "step_update",
  step_update: {
    conversation_id: convId,
    step_index: 2,
    state: "DONE",
    step_type: "tool",
    tool_name: "run_command",
    tool_info: { name: "run_command", parameters: { CommandLine: "rb-ufa chat ..." }, output: r.stdout + r.stderr }
  }
}));

console.log(JSON.stringify({
  event: "result",
  result: {
    conversation_id: convId,
    status: r.status === 0 ? "SUCCESS" : "ERROR",
    error: r.status === 0 ? undefined : (r.stderr || r.stdout || "rb-ufa failed"),
    response: "处理完毕",
    num_turns: 1,
    usage: { input_tokens: 1200, output_tokens: 30, thinking_tokens: 10, cache_read_tokens: prevConv ? 5000 : 0, total_tokens: 1240 }
  }
}));
`;
  fs.writeFileSync(jsFile, code, "utf8");
  if (process.platform === "win32") {
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, { mode: 0o755 });
    fs.chmodSync(bin, 0o755);
  }
  return { bin, invocationsFile };
}

test("agy 辅助函数：模型简写映射、终端噪声清洗与零单价计费", () => {
  assert.equal(normalizeAgyModelId("gemini-4-carbon"), "gemini-4-carbon-medium");
  assert.equal(normalizeAgyModelId("Gemini 4 Carbon", "high"), "gemini-4-carbon-high");
  assert.equal(normalizeAgyModelId("gemini-4-carbon-low", "high"), "gemini-4-carbon-low");
  assert.equal(normalizeAgyModelId("gemini-helium"), "gemini-helium-medium");
  assert.equal(normalizeAgyModelId("Gemini Helium", "high"), "gemini-helium-high");
  assert.equal(normalizeAgyModelId("gemini-helium-xhigh", "low"), "gemini-helium-xhigh");

  const parsed = parseAgyModelsOutput(
    "\x1b[36m⠋ Fetching available models...\x1b[0m\rgemini-4-carbon-medium    Gemini 4 Carbon (Medium)\nclaude-sonnet-5-5-high    Claude Sonnet 5.5 (High)\n",
  );
  assert.deepEqual(parsed, [
    { provider: "antigravity", model: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { provider: "antigravity", model: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
  ]);

  assert.equal(costUsd("gemini-4-carbon-medium", { hit: 100_000, miss: 50_000, out: 10_000 }), 0);
  assert.equal(costUsd("gemini-helium-medium", { hit: 100_000, miss: 50_000, out: 10_000 }), 0);
  assert.ok(costUsd("deepseek-flash", { hit: 100_000, miss: 50_000, out: 10_000 }) > 0);
});

test("agy 作为本地 WA 执行器：runner.jsonl 用量聚合与日志摘要解析", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-agy-runner-"));
  try {
    const taskDir = path.join(root, "tasks", "9");
    fs.mkdirSync(taskDir, { recursive: true });
    const logFile = path.join(taskDir, "runner.jsonl");
    const startedAt = Date.now() - 2000;
    const lines = [
      { type: "ufa-dispatch", action: "start", executor: "agy", pid: 12345, at: startedAt },
      { event: "init", conversation_id: "conv-worker-9", init: { model: "gemini-4-hydrogen-high" } },
      {
        event: "step_update",
        step_update: {
          conversation_id: "conv-worker-9",
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "先读取任务文档并执行检查",
          duration_seconds: 1.5,
          usage: { input_tokens: 2000, output_tokens: 40, thinking_tokens: 20, cache_read_tokens: 0, total_tokens: 2040 },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "conv-worker-9",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "npm test" },
            output: "all tests passed",
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "conv-worker-9",
          step_index: 3,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "验证通过，准备回传结果",
          duration_seconds: 2.0,
          usage: { input_tokens: 300, output_tokens: 25, thinking_tokens: 5, cache_read_tokens: 1800, total_tokens: 325 },
        },
      },
      {
        event: "result",
        result: {
          conversation_id: "conv-worker-9",
          status: "SUCCESS",
          response: "验证通过，准备回传结果",
          duration_seconds: 3.5,
          num_turns: 1,
          usage: { input_tokens: 2300, output_tokens: 65, thinking_tokens: 25, cache_read_tokens: 1800, total_tokens: 2365 },
        },
      },
      { type: "ufa-dispatch", note: "process exited", code: 0, ms: 3600, at: startedAt + 3600 },
    ];
    fs.writeFileSync(logFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    const usage = parseRunnerUsage(logFile);
    assert.equal(usage.steps, 2);
    assert.equal(usage.inputTokens, 2300);
    assert.equal(usage.outputTokens, 65);
    assert.equal(usage.reasoningTokens, 25);
    assert.equal(usage.cacheReadTokens, 1800);
    assert.equal(usage.totalTokens, 2300 + 65 + 25 + 1800);
    assert.equal(usage.costUsd, 0);
    assert.equal(usage.durationMs, 3600);

    const digest = readRunnerDigest(
      { id: 9, executor: "agy", session_id: "conv-worker-9", attempt: 1, runner_started_at: startedAt },
      root,
    );
    assert.ok(digest.lastEventAt !== null);
    assert.equal(digest.lastTool?.name, "run_command");
    assert.equal(digest.lastTool?.input, "npm test");
    assert.match(digest.lastText ?? "", /验证通过/);
    assert.equal(digest.recent.length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AgyEngine 全链路：通过 rb-ufa 回环桥接投递消息、续接会话、写模型日志并在线切换引擎", async () => {
  resetAgyProbeCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-agy-e2e-"));
  const { bin: agyBin, invocationsFile } = makeFakeAgyScript(dir);

  const cfg = loadConfig({
    runtimeDir: path.join(dir, "runtime"),
    dataDir: path.join(dir, "data"),
    logDir: path.join(dir, "logs"),
    llm: {
      provider: "antigravity",
      model: "gemini-4-carbon",
      models: [
        { provider: "antigravity", model: "gemini-4-carbon", label: "主用 Carbon" },
        { provider: "faux", model: "faux-brain", label: "Pi 测试桩" },
      ],
    },
    send: { confirmWaitMs: 10, confirmViaApi: false, pacing: { enabled: false } },
    adapters: { feishu: { enabled: false }, matrix: { enabled: false } },
    api: { enabled: true, port: 0, host: "127.0.0.1" },
  });

  const faux = await createFauxModel(cfg.dataDir);
  const agyModel = createAgyModelDescriptor(cfg.llm.model, cfg.llm.thinkingLevel);
  const log = new Logger(cfg.logDir);
  const app = new App({
    cfg,
    model: agyModel,
    modelRuntime: faux.modelRuntime,
    logger: log,
    agyBin,
  });
  const mock = new MockAdapter();
  app.hub.addAdapter(mock);

  let srv: Awaited<ReturnType<typeof startApiServer>> | null = null;
  try {
    // 第 1 轮唤醒：新建 agy 会话并通过 rb-ufa 发消息
    await app.hub.ingest({
      platform: "mock",
      external_chat_id: "c1",
      pool_kind: "private",
      pool_title: "测试会话",
      msg_id: "m1",
      sender_id: "u1",
      sender_name: "测试员甲",
      ts: Date.now(),
      text: "第一条消息",
      reply_to: null,
      mentions: [],
      is_mention_me: false,
      media_type: "text",
      from_self: false,
    });
    app.queue.enqueue(makeWake("message", ["mock:c1"], "私聊新消息"));
    await app.queue.idle();

    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].content, "首轮回复成功");

    // 第 2 轮唤醒：应自动携带 --conversation conv-mock-001 续接会话，且不再重发桥接大段头
    await app.hub.ingest({
      platform: "mock",
      external_chat_id: "c1",
      pool_kind: "private",
      pool_title: "测试会话",
      msg_id: "m2",
      sender_id: "u1",
      sender_name: "测试员甲",
      ts: Date.now() + 1000,
      text: "第二条消息",
      reply_to: null,
      mentions: [],
      is_mention_me: false,
      media_type: "text",
      from_self: false,
    });
    app.queue.enqueue(makeWake("message", ["mock:c1"], "私聊新消息"));
    await app.queue.idle();

    assert.equal(mock.sent.length, 2);
    assert.equal(mock.sent[1].content, "续接回复成功");

    const calls = fs.readFileSync(invocationsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, "gemini-4-carbon-medium");
    assert.equal(calls[0].prevConv, null);
    assert.equal(calls[0].hasBridgeGuide, true);
    assert.equal(calls[1].prevConv, "conv-mock-001");
    assert.equal(calls[1].hasBridgeGuide, false);

    // 验证模型日志 JSONL 可被管理台直接读取
    const sessions = listLlmSessions(cfg);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].provider, "antigravity");
    assert.equal(sessions[0].model, "gemini-4-carbon-medium");
    const detail = readLlmSession(cfg, sessions[0].id);
    assert.ok(detail && detail.messages.length >= 4);

    // 验证管理 API 在线切换 UFA 适配模式（antigravity -> pi -> paused -> antigravity）
    const token = "test-token";
    srv = await startApiServer({
      cfg,
      store: app.store,
      log,
      token,
      agyBin,
      scheduler: app.scheduler,
      switchModel: async (provider, model) => {
        if (provider === "faux") {
          app.engine.switchModel(faux.model, faux.modelRuntime);
          cfg.llm.provider = "faux";
          cfg.llm.model = model;
          return {
            provider: "faux",
            model,
            adapter: "pi",
            choices: cfg.llm.models ?? [],
            lastAgy: "gemini-4-carbon-medium",
            lastPi: { provider: "faux", model },
          };
        }
        return app.switchModel(provider, model);
      },
      listModels: () => app.listAvailableModels(),
    });
    const port = (srv.address() as AddressInfo).port;
    const api = async (p: string, init: RequestInit = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(init.headers || {}),
        },
      });
      return { status: r.status, body: await r.json() as any };
    };

    const modelsRes = await api("/v1/llm/models");
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.body.data.adapter, "antigravity");
    assert.equal(modelsRes.body.data.agy.available, true);
    assert.equal(modelsRes.body.data.agy.version, "1.5.25-mock");

    const toPaused = await api("/v1/ufa/mode", { method: "PUT", body: JSON.stringify({ mode: "paused" }) });
    assert.equal(toPaused.status, 200);
    assert.equal(toPaused.body.data.mode, "paused");
    assert.equal(app.store.isPaused(), true);

    const backToAgy = await api("/v1/ufa/mode", { method: "PUT", body: JSON.stringify({ mode: "antigravity" }) });
    assert.equal(backToAgy.status, 200);
    assert.equal(backToAgy.body.data.mode, "antigravity");
    assert.equal(backToAgy.body.data.model, "gemini-4-carbon-medium");
    assert.equal(app.store.isPaused(), false);
  } finally {
    if (srv) await new Promise<void>((r) => srv!.close(() => r()));
    await app.stop();
    resetAgyProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
