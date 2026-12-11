import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../src/env-defaults.ts";
import { loadConfig } from "../src/config.ts";
import { App } from "../src/app.ts";
import { MockAdapter } from "../src/adapters/mock.ts";
import { createFauxModel } from "../src/agent/faux.ts";
import { FakeClock } from "../src/core/clock.ts";
import { Logger } from "../src/core/logger.ts";
import { loadSteerSettings } from "../src/ops/steer-settings.ts";
import { makeWake } from "../src/core/queue.ts";

async function setup(over: any = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-steer-"));
  const cfg = loadConfig({
    dataDir,
    logDir: path.join(dataDir, "logs"),
    runtimeDir: path.join(dataDir, "runtime"),
    exec: { dir: path.join(dataDir, "sandbox") },
    send: { confirmWaitMs: 0, pacing: { enabled: false } },
    llm: { provider: "faux", model: "faux-brain" },
    ...over,
  });
  if (over.batchToTick === undefined) cfg.scheduler.batchToTick = false;
  const { model, modelRuntime } = await createFauxModel(dataDir);
  const clock = new FakeClock(Date.parse("2026-12-10T06:00:00Z"));
  const app = new App({
    cfg,
    model,
    modelRuntime,
    clock,
    logger: new Logger(null, true),
    inMemorySessions: true,
  });
  const mock = new MockAdapter();
  app.hub.addAdapter(mock);
  const wakes: any[] = [];
  app.onWakeDone = (e) => wakes.push(e);
  await app.start();
  const dm = (text: string, from = "tester") =>
    mock.inject({ chat: `dm-${from}`, kind: "private", from, text, ts: clock.now() });
  const settle = async (ms = 0) => {
    clock.advance(ms);
    await new Promise((r) => setTimeout(r, 15));
    await app.queue.idle();
  };
  const done = async () => {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { app, store: app.store, hub: app.hub, mock, cfg, clock, wakes, dm, settle, done, dataDir };
}

test("wake_log 记录分段耗时 timings（debounceMs / prepareMs / firstEventMs / totalMs）", async () => {
  const s = await setup();
  try {
    s.dm("你好");
    await s.settle(5000);
    assert.equal(s.wakes.length, 1);
    const w = s.wakes[0];
    assert.equal(typeof w.timings, "object");
    assert.equal(w.timings.debounceMs, 5000);
    assert.equal(typeof w.timings.queueWaitMs, "number");
    assert.equal(typeof w.timings.prepareMs, "number");
    assert.equal(typeof w.timings.totalMs, "number");
  } finally {
    await s.done();
  }
});

test("/stop 取消正在去抖的消息并立即回执，不触发 LLM", async () => {
  const s = await setup();
  let llmRuns = 0;
  const origRun = (s.app as any).engine.run.bind((s.app as any).engine);
  (s.app as any).engine.run = async (...args: any[]) => {
    llmRuns++;
    return origRun(...args);
  };
  try {
    s.dm("帮我建一个错的任务");
    s.clock.advance(1000);
    s.dm("/stop");
    await s.settle(10_000);
    assert.equal(llmRuns, 0, "/stop 应取消去抖中的消息，不再调用 LLM");
    assert.ok(s.mock.sent.some((m) => String(m.content).includes("已取消等待中的消息处理")));
  } finally {
    await s.done();
  }
});

test("运行中收到 /stop：立即触发 abortActive 并中止当前轮次", async () => {
  const s = await setup();
  let abortedReason = "";
  let releaseRun!: () => void;
  const hold = new Promise<void>((r) => { releaseRun = r; });

  (s.app as any).engine.abortActive = (why: string) => {
    abortedReason = why;
    releaseRun();
    return true;
  };
  (s.app as any).engine.run = async () => {
    await hold;
    return {
      assistantText: "",
      toolCalls: [],
      llmCalls: 1,
      tokens: 0,
      aborted: true,
      abortReason: abortedReason || "user-interrupt",
    };
  };

  try {
    s.dm("跑一个长任务");
    s.clock.advance(5000);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(s.app.activeWakeSummary(), "当前应有活跃唤醒");

    s.dm("/stop");
    await s.settle(20);
    assert.equal(abortedReason, "user-interrupt");
    assert.equal(s.wakes.at(-1)?.outcome, "aborted:user-interrupt");
    assert.ok(s.mock.sent.some((m) => String(m.content).includes("已中止当前轮次")));
  } finally {
    await s.done();
  }
});

test("PiEngine 运行中来新私聊消息触发 steer-in 注入并推进游标", async () => {
  const s = await setup();
  const steered: string[] = [];
  let finishRun!: () => void;
  const waitRun = new Promise<void>((r) => { finishRun = r; });

  const eng = (s.app as any).engine;
  Object.defineProperty(eng, "supportsSteer", { get: () => true });
  eng.steer = async (text: string) => {
    steered.push(text);
    return true;
  };
  eng.run = async () => {
    await waitRun;
    return {
      assistantText: "好的",
      toolCalls: [],
      llmCalls: 1,
      tokens: 10,
      aborted: false,
    };
  };

  try {
    s.dm("第一句");
    s.clock.advance(5000);
    await new Promise((r) => setTimeout(r, 20));

    s.dm("补充：只查不改");
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(steered.length, 1);
    assert.match(steered[0], /补充：只查不改/);
    assert.equal(s.store.poolsWithUnread().length, 0, "steer 成功后游标应已推进");

    finishRun();
    await s.settle(20);
    assert.deepEqual(s.wakes.at(-1)?.steeredSeqs, [2]);
  } finally {
    await s.done();
  }
});

test("PiEngine 尾部未消费的 steer-in 自动回退游标并补排唤醒", async () => {
  const s = await setup();
  let runCount = 0;
  let capturedSteerText = "";
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((r) => { releaseFirst = r; });

  const eng = (s.app as any).engine;
  Object.defineProperty(eng, "supportsSteer", { get: () => true });
  eng.steer = async (text: string) => {
    capturedSteerText = text;
    return true;
  };
  eng.run = async () => {
    runCount++;
    if (runCount === 1) {
      await holdFirst;
      return {
        assistantText: "第一轮回复",
        toolCalls: [],
        llmCalls: 1,
        tokens: 10,
        aborted: false,
        unconsumedSteers: [capturedSteerText],
      };
    }
    return {
      assistantText: "第二轮补回",
      toolCalls: [],
      llmCalls: 1,
      tokens: 10,
      aborted: false,
    };
  };

  try {
    s.dm("第一句");
    s.clock.advance(5000);
    await new Promise((r) => setTimeout(r, 20));
    s.dm("第二句在尾部到达");
    await new Promise((r) => setTimeout(r, 20));
    releaseFirst();
    await s.settle(20);
    assert.equal(runCount, 2, "未消费的 steer-in 应自动回退游标并触发第二次唤醒");
    assert.equal(s.store.poolsWithUnread().length, 0);
  } finally {
    await s.done();
  }
});

test("AgyEngine 桥接预检：有新未读时拦截副作用工具（task create），放行只读工具（task list）", async () => {
  const s = await setup();
  try {
    s.dm("第一句");
    s.hub.takeUnread(); // 模拟唤醒初已读第一句
    s.dm("等一下，先别建任务"); // 运行期间新来一条未读

    const guard = (s.app as any).guardBridgeToolCall.bind(s.app);
    const readRes = guard("task", { action: "list" });
    assert.equal(readRes, null, "只读工具不拦截");

    const writeRes = guard("task", { action: "create", name: "#测试" });
    assert.ok(writeRes?.block, "副作用工具应被新消息拦截");
    assert.match(writeRes.message, /等一下，先别建任务/);

    // 已被退回消费过一次后，再次调用不会无限死循环拦截
    const nextWriteRes = guard("task", { action: "create", name: "#修正后" });
    assert.equal(nextWriteRes, null);
  } finally {
    await s.done();
  }
});

test("loadSteerSettings 重启恢复配置", async () => {
  const s = await setup();
  try {
    const file = path.join(s.dataDir, "run", "steer.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      onRunningMessage: "queue",
      stopCommand: false,
      confirmWaitMs: 0,
      pacingEnabled: false,
    }));
    const fresh = loadConfig({ dataDir: s.dataDir, logDir: path.join(s.dataDir, "logs") });
    const loaded = loadSteerSettings(fresh);
    assert.deepEqual(loaded, {
      onRunningMessage: "queue",
      stopCommand: false,
      confirmWaitMs: 0,
      pacingEnabled: false,
    });
    assert.equal(fresh.scheduler.onRunningMessage, "queue");
    assert.equal(fresh.scheduler.stopCommand, false);
    assert.equal(fresh.send.confirmWaitMs, 0);
    assert.equal(fresh.send.pacing.enabled, false);
  } finally {
    await s.done();
  }
});
