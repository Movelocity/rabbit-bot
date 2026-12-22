import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { Logger } from "../src/core/logger.ts";
import { lastContext, turnUsage } from "../src/agent/codex-usage.ts";
import { CodexEngine } from "../src/agent/codex-engine.ts";
import { readCodexModelsCache } from "../src/ops/codex.ts";
import { adapterOfProvider } from "../src/ops/agy.ts";
import { pickTargetForAdapter, saveModelSettings } from "../src/ops/model-settings.ts";
import {
  effectiveContextLimitSettings,
  loadContextLimitSettings,
  saveContextLimitSettings,
  validateContextLimitSettings,
} from "../src/ops/context-limit-settings.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCodex(dir: string): string {
  const script = path.join(dir, "fake-codex.mjs");
  const sh = path.join(dir, "fake-codex");
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.179.0");
  process.exit(0);
}
const argsLog = process.env.FAKE_CODEX_ARGS_LOG;
const stdinPrompt = args.at(-1) === "-" ? fs.readFileSync(0, "utf8") : (args.at(-1) ?? "");
if (argsLog) fs.appendFileSync(argsLog, JSON.stringify({ args, prompt: stdinPrompt }) + "\\n");

const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
const isResume = args.includes("resume");
const threadId = isResume ? args[args.indexOf("resume") + 1] : "11111111-2222-3333-4444-555555555555";

console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
if (!isResume) {
  const help = execFileSync("rb-ufa", ["--help", "chat"], { encoding: "utf8" });
  if (stdinPrompt.includes("other、chat") && (!help.includes("send chat") || help.includes("other schema"))) throw Error("bad tool help");
  execFileSync("rb-ufa", ["chat", JSON.stringify({ action: "send", pool: "p1", content: "hi from codex" })], { stdio: "inherit" });
}
const text = isResume ? "resumed reply" : "first reply";
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
console.log(JSON.stringify({
  type: "turn.completed",
  usage: isResume ? { input_tokens: 2400, cached_input_tokens: 1600, output_tokens: 80 } : { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 10 },
}));
if (outFile) fs.writeFileSync(outFile, text, "utf8");
`,
    "utf8",
  );
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return sh;
}

test("readCodexModelsCache filters hidden models and preserves contextWindow", () => {
  const dir = makeTempDir("rb-codex-cache-");
  try {
    const file = path.join(dir, "models_cache.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        models: [
          { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", context_window: 272000, visibility: "list" },
          { slug: "gpt-hidden", display_name: "Hidden", context_window: 128000, visibility: "hide" },
          { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", context_window: 500000, visibility: "list" },
        ],
      }),
      "utf8",
    );
    const list = readCodexModelsCache(file);
    assert.deepEqual(
      list.map((m) => ({ provider: m.provider, model: m.model, name: m.name, contextWindow: m.contextWindow })),
      [
        { provider: "codex", model: "gpt-6.3-astra", name: "GPT-6.3-Astra", contextWindow: 272000 },
        { provider: "codex", model: "gpt-6.2-sol", name: "GPT-6.2-Sol", contextWindow: 500000 },
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("adapterOfProvider and model-settings handle codex", () => {
  assert.equal(adapterOfProvider("codex"), "codex");
  assert.equal(adapterOfProvider("antigravity"), "antigravity");
  assert.equal(adapterOfProvider("openrouter"), "pi");

  const dir = makeTempDir("rb-codex-settings-");
  try {
    const cfg = loadConfig();
    cfg.runtimeDir = dir;
    cfg.dataDir = path.join(dir, "data");
    cfg.llm = { ...cfg.llm, provider: "codex", model: "gpt-6.2-sol", models: [] };
    const saved = saveModelSettings(cfg, { provider: "codex", model: "gpt-6.2-sol" });
    assert.equal(saved.adapter, "codex");
    assert.equal(saved.lastCodex, "gpt-6.2-sol");
    const target = pickTargetForAdapter(
      { ...saved, provider: "antigravity", model: "gemini-4-carbon-medium", adapter: "antigravity" },
      "codex",
    );
    assert.deepEqual(target, { provider: "codex", model: "gpt-6.2-sol" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CodexEngine runs rb-ufa bridge, tracks non-duplicated cached usage, and resumes thread_id", async () => {
  const dir = makeTempDir("rb-codex-engine-");
  const argsLog = path.join(dir, "args.jsonl");
  const prevLog = process.env.FAKE_CODEX_ARGS_LOG;
  process.env.FAKE_CODEX_ARGS_LOG = argsLog;

  const cfg = loadConfig();
  cfg.runtimeDir = path.join(dir, "runtime");
  cfg.dataDir = path.join(dir, "data");
  cfg.llm = { ...cfg.llm, provider: "codex", model: "gpt-6.3-astra", thinkingLevel: "medium" };
  fs.mkdirSync(cfg.runtimeDir, { recursive: true });
  fs.mkdirSync(cfg.dataDir, { recursive: true });

  const store = new Store(path.join(cfg.dataDir, "test.db"));
  const sent: Array<Record<string, unknown>> = [];
  const usages: Array<{ cacheHit: number; cacheMiss: number; outTokens: number; totalTokens: number }> = [];
  const fakeBin = makeFakeCodex(dir);

  const engine = new CodexEngine({
    cfg,
    store,
    log: new Logger(null, true),
    tools: [
      { name: "other", description: "other schema" } as any,
      {
        name: "chat",
        label: "chat",
        description: "send chat",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string" },
            pool: { type: "string" },
            content: { type: "string" },
          },
          required: ["action"],
        } as any,
        execute: async (_id, params: any) => {
          sent.push(params);
          return { content: [{ type: "text", text: "sent ok" }], details: { ok: true } };
        },
      },
    ],
    systemPrompt: "sys prompt",
    model: { id: "gpt-6.3-astra", provider: "codex", name: "GPT-6.3-Astra" } as any,
    codexBin: fakeBin,
    onUsage: (u) => usages.push(u),
  });

  try {
    const img = { mimeType: "image/png", data: Buffer.from("fake-png").toString("base64") };
    const r1 = await engine.run("hello", { tokensLeft: 100_000, callsLeft: 10 }, [img]);
    assert.equal(r1.assistantText, "first reply");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].content, "hi from codex");
    // cached_input_tokens=400 is included in input_tokens=1000 => cacheMiss=600, reasoning already included in output
    assert.equal(r1.cacheMiss, 600);
    assert.equal(r1.cacheHit, 400);
    assert.equal(r1.outTokens, 50);
    assert.equal(r1.rawTokens, 1050);
    assert.equal(usages.length, 1);
    assert.equal(usages[0].cacheMiss, 600);

    const r2 = await engine.run("follow up", { tokensLeft: 100_000, callsLeft: 10 }, [img]);
    assert.equal(r2.assistantText, "resumed reply");
    assert.equal(r2.rawTokens, 1430);
    assert.equal(r2.cacheHit, 1200);
    assert.equal(r2.cacheMiss, 200);
    assert.equal(r2.outTokens, 30);
    assert.equal(r2.contextTokens, null);
    assert.equal(usages[1].totalTokens, 1430);

    const lines = fs.readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; prompt: string });
    assert.equal(lines.length, 2);
    assert.equal(lines[0].args.at(-1), "-");
    assert.ok(lines[0].args.some((a) => a.startsWith("--image=")));
    assert.ok(lines[0].args.findIndex((a) => a.startsWith("--image=")) < lines[0].args.length - 1);
    assert.ok(lines[0].prompt.includes("rb-ufa --help"));
    assert.ok(!lines[0].prompt.includes("other schema"));
    assert.ok(lines[0].args.includes("--ignore-user-config"));
    assert.ok(lines[0].args.includes("--no-subagents"));
    assert.ok(lines[0].args.includes("-C"));
    assert.ok(lines[0].args.includes("-m"));
    assert.equal(lines[1].args.at(-1), "-");
    assert.ok(lines[1].args.includes("resume"));
    assert.ok(lines[1].args.includes("11111111-2222-3333-4444-555555555555"));
    assert.ok(lines[1].args.findIndex((a) => a.startsWith("--image=")) > lines[1].args.indexOf("resume"));
    assert.ok(!lines[1].args.includes("-C"));
    assert.ok(lines[1].prompt.startsWith("follow up"));
    engine.seenPools.add("p1");
    fs.writeFileSync(path.join(cfg.dataDir, "run", "fresh-session"), "1");
    engine.prepareSession();
    assert.equal(engine.seenPools.has("p1"), false);
    engine.seenPools.add("p1");
    const fresh = await engine.run("fresh", { tokensLeft: 100_000, callsLeft: 10 });
    assert.equal(fresh.assistantText, "first reply");
    assert.equal(fresh.rawTokens, 1050);
    engine.prepareSession();
    assert.equal(engine.seenPools.has("p1"), true);
  } finally {
    await engine.dispose();
    store.close();
    if (prevLog === undefined) delete process.env.FAKE_CODEX_ARGS_LOG;
    else process.env.FAKE_CODEX_ARGS_LOG = prevLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff strategy persists and native skips automatic handoff in CodexEngine", async () => {
  const dir = makeTempDir("rb-codex-native-");
  const argsLog = path.join(dir, "args.jsonl");
  const prevLog = process.env.FAKE_CODEX_ARGS_LOG;
  process.env.FAKE_CODEX_ARGS_LOG = argsLog;

  const cfg = loadConfig();
  cfg.runtimeDir = path.join(dir, "runtime");
  cfg.dataDir = path.join(dir, "data");
  cfg.llm = { ...cfg.llm, provider: "codex", model: "gpt-6.3-astra" };
  cfg.handoff = { ...cfg.handoff, contextTokenLimit: 100_000, strategy: "native" };
  fs.mkdirSync(cfg.runtimeDir, { recursive: true });
  fs.mkdirSync(cfg.dataDir, { recursive: true });

  const validated = validateContextLimitSettings({ strategy: "native" }, effectiveContextLimitSettings(cfg));
  assert.equal(validated.strategy, "native");
  saveContextLimitSettings(cfg, validated);
  cfg.handoff.strategy = "framework";
  const loaded = loadContextLimitSettings(cfg);
  assert.equal(loaded?.strategy, "native");
  assert.equal(cfg.handoff.strategy, "native");
  cfg.handoff.contextTokenLimit = 100;

  const store = new Store(path.join(cfg.dataDir, "test.db"));
  const fakeBin = makeFakeCodex(dir);
  const engine = new CodexEngine({
    cfg,
    store,
    log: new Logger(null, true),
    tools: [
      {
        name: "chat",
        label: "chat",
        description: "send chat",
        parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } as any,
        execute: async () => ({ content: [{ type: "text", text: "ok" }], details: { ok: true } }),
      },
    ],
    systemPrompt: "sys",
    model: { id: "gpt-6.3-astra", provider: "codex", name: "GPT-6.3-Astra" } as any,
    codexBin: fakeBin,
  });

  try {
    // 即使单轮 token (1050) 远超 contextTokenLimit (100) 且 forceHandoff=true，native 也不触发 handoff。
    const r1 = await engine.run("hello", { tokensLeft: 100_000, callsLeft: 10, forceHandoff: true });
    assert.equal(r1.handoffId, undefined);
    const r2 = await engine.run("next", { tokensLeft: 100_000, callsLeft: 10, forceHandoff: true });
    assert.equal(r2.assistantText, "resumed reply");
    const lines = fs.readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; prompt: string });
    assert.equal(lines.length, 2, "不应额外发起 handoff 调用");
    assert.ok(lines[1].args.includes("resume"));
  } finally {
    await engine.dispose();
    store.close();
    if (prevLog === undefined) delete process.env.FAKE_CODEX_ARGS_LOG;
    else process.env.FAKE_CODEX_ARGS_LOG = prevLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex context matches the latest call, not the thread total or a stale record", () => {
  const home = makeTempDir("rb-usage-");
  try {
    const dir = path.join(home, "sessions", "2026", "01", "01");
    fs.mkdirSync(dir, { recursive: true });
    const started = Date.UTC(2026, 0, 1, 12);
    const total = { input_tokens: 30000, cached_input_tokens: 18000, output_tokens: 100 };
    const event = { type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: total, last_token_usage: { total_tokens: 10500 },
    } } };
    fs.writeFileSync(path.join(dir, "rollout-test-abc.jsonl"), JSON.stringify(event) + "\n");
    assert.equal(lastContext("abc", started, total, home), 10500);
    assert.equal(lastContext("abc", started, { ...total, output_tokens: 120 }, home), null);
    assert.deepEqual(turnUsage(total, { ...total, input_tokens: 40000 }), total);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
