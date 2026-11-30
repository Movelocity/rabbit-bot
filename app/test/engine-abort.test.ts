/** 引擎收尾：硬超时、中止不写交接、交接只看新文本、写文件失败也要释放会话、溢出换会话。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../src/env-defaults.ts";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { Logger } from "../src/core/logger.ts";
import { PiEngine } from "../src/agent/engine.ts";

function setup(over: any = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-engine-"));
  const cfg = loadConfig({
    dataDir, logDir: path.join(dataDir, "logs"), runtimeDir: path.join(dataDir, "runtime"),
    exec: { dir: path.join(dataDir, "sandbox") },
    llm: { provider: "faux", model: "faux-brain" },
    ...over,
  });
  cfg.limits.turnTimeoutMs = over.turnTimeoutMs ?? 10_000;
  cfg.limits.turnTimeoutGraceMs = over.turnTimeoutGraceMs ?? 0;
  cfg.handoff.contextTokenLimit = over.contextTokenLimit ?? 100_000;
  cfg.handoff.timeoutMs = over.handoffTimeoutMs ?? 5_000;
  const store = new Store(":memory:");
  const engine = new PiEngine({
    cfg, store, log: new Logger(null, true), tools: [], systemPrompt: "test",
    model: {} as any, modelRuntime: {} as any, inMemorySessions: true,
  });
  const done = () => fs.rmSync(dataDir, { recursive: true, force: true });
  return { cfg, store, engine, dataDir, done };
}

interface FakeOpts {
  tokens?: number;
  messages?: any[];
  prompt: (call: number) => Promise<void>;
}

function fakeSession(opts: FakeOpts) {
  const messages: any[] = opts.messages ?? [];
  let aborted = false;
  let call = 0;
  const s: any = {
    messages,
    disposed: false,
    subscribe() { return () => undefined; },
    async prompt() { call++; await opts.prompt(call); },
    async abort() { aborted = true; },
    getContextUsage() { return { tokens: opts.tokens ?? 100 }; },
    setActiveToolsByName() { /* no tools in unit test */ },
    dispose() { s.disposed = true; },
  };
  Object.defineProperty(s, "aborted", { get: () => aborted });
  return s;
}

const limits = { tokensLeft: Number.POSITIVE_INFINITY, callsLeft: Number.POSITIVE_INFINITY };

test("工具卡死：timeout+grace 内强制返回，不等 prompt 自己结束", async () => {
  const t = setup({ turnTimeoutMs: 40, turnTimeoutGraceMs: 30 });
  const sess = fakeSession({ prompt: () => new Promise<void>(() => undefined) });
  (t.engine as any).session = sess;
  const t0 = Date.now();
  const res = await t.engine.run("hi", limits);
  const elapsed = Date.now() - t0;
  assert.equal(res.aborted, true);
  assert.equal(res.abortReason, "turn-timeout");
  assert.ok(elapsed < 1000, `应在硬超时后返回，实际 ${elapsed}ms`);
  assert.equal(sess.disposed, true, "中止后旧会话要释放");
  assert.equal((t.engine as any).session, null, "下一轮必须新建会话");
  t.done();
});

test("中止不写交接：即使上下文已超限，也不能把半句话当交接", async () => {
  const t = setup({ contextTokenLimit: 1000 });
  const sess = fakeSession({
    tokens: 50_000,
    prompt: async () => { sessPush(sess, { role: "assistant", content: [], stopReason: "aborted" }); },
  });
  (t.engine as any).session = sess;
  const res = await t.engine.run("hi", limits);
  assert.equal(res.aborted, true);
  assert.equal(t.store.listHandoffs().length, 0, "中止轮不该生成交接");
  assert.equal(sess.disposed, true);
  t.done();
});

test("交接只取本轮新文本：上一轮回复不能被当成交接文档", async () => {
  const t = setup({ contextTokenLimit: 1000 });
  const sess = fakeSession({
    tokens: 50_000,
    messages: [{ role: "assistant", content: [{ type: "text", text: "上一轮的回复" }], stopReason: "stop" }],
    prompt: async (call) => {
      if (call === 1) sessPush(sess, { role: "assistant", content: [{ type: "text", text: "正常回复" }], stopReason: "stop" });
      else sessPush(sess, { role: "assistant", content: [], stopReason: "aborted" });
    },
  });
  (t.engine as any).session = sess;
  const res = await t.engine.run("hi", limits);
  assert.equal(res.aborted, false);
  assert.equal(t.store.listHandoffs().length, 0, "交接 prompt 没产出新文本就不写交接");
  t.done();
});

test("交接写文件抛错：会话仍然释放，下一轮能新建", async () => {
  const t = setup({ contextTokenLimit: 1000 });
  const sess = fakeSession({
    tokens: 50_000,
    prompt: async (call) => {
      sessPush(sess, { role: "assistant", content: [{ type: "text", text: call === 1 ? "正常回复" : "交接内容" }], stopReason: "stop" });
    },
  });
  (t.engine as any).session = sess;
  const orig = fs.writeFileSync;
  (fs as any).writeFileSync = (p: any, ...rest: any[]) => {
    if (String(p).includes(`${path.sep}handoffs${path.sep}`)) throw new Error("磁盘满");
    return (orig as any)(p, ...rest);
  };
  try {
    await assert.rejects(t.engine.run("hi", limits), /磁盘满/);
  } finally {
    (fs as any).writeFileSync = orig;
  }
  assert.equal(sess.disposed, true, "写交接失败也必须 dispose");
  assert.equal((t.engine as any).session, null);
  t.done();
});

test("上下文溢出报错：直接丢弃会话，不写交接", async () => {
  const t = setup({ contextTokenLimit: 1000 });
  const sess = fakeSession({
    tokens: 200_000,
    prompt: async () => { throw new Error("maximum context length is 128000 tokens"); },
  });
  (t.engine as any).session = sess;
  const res = await t.engine.run("hi", limits);
  assert.match(String(res.error), /maximum context length/);
  assert.equal(t.store.listHandoffs().length, 0);
  assert.equal(sess.disposed, true);
  assert.equal((t.engine as any).session, null);
  t.done();
});

test("中止后交接还原为未消费，下一轮还能带上", async () => {
  const t = setup({ contextTokenLimit: 1000 });
  const id = t.store.addHandoff("旧交接", null, null);
  (t.engine as any).pendingHandoff = "旧交接";
  (t.engine as any).pendingHandoffId = id;
  assert.equal(t.engine.takePendingHandoff(), "旧交接");
  const sess = fakeSession({
    tokens: 50_000,
    prompt: async () => { sessPush(sess, { role: "assistant", content: [], stopReason: "aborted" }); },
  });
  (t.engine as any).session = sess;
  await t.engine.run("hi", limits);
  assert.equal(t.store.latestUnconsumedHandoff()?.id, id, "中止轮不能把交接标成已消费");
  t.done();
});

function sessPush(sess: any, message: any) { sess.messages.push(message); }
test("空转超时：有事件进展就重新计时，总耗时超过 idle 窗口也不误杀", async () => {
  const t = setup({ turnTimeoutMs: 80, turnTimeoutGraceMs: 0 });
  const listeners: Array<(ev: any) => void> = [];
  const sess: any = {
    messages: [],
    disposed: false,
    subscribe(fn: (ev: any) => void) { listeners.push(fn); return () => undefined; },
    async prompt() {
      // 每 30ms 一个事件，共 300ms：总时长远超 80ms idle 窗口，但从不空转
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 30));
        for (const l of listeners) l({ type: "message_update" });
      }
      sess.messages.push({ role: "assistant", content: [{ type: "text", text: "完成" }], stopReason: "stop" });
    },
    async abort() { /* noop */ },
    getContextUsage() { return { tokens: 100 }; },
    setActiveToolsByName() { /* none */ },
    dispose() { sess.disposed = true; },
  };
  (t.engine as any).session = sess;
  const res = await t.engine.run("hi", limits);
  assert.equal(res.aborted, false, "有进展的长轮次不该被 idle 超时打断");
  assert.equal(res.assistantText, "完成");
  t.done();
});

test("空转超时仍能抓住真卡住的轮次（有过进展后静默也会中止）", async () => {
  const t = setup({ turnTimeoutMs: 60, turnTimeoutGraceMs: 0 });
  const listeners: Array<(ev: any) => void> = [];
  const sess: any = {
    messages: [],
    disposed: false,
    subscribe(fn: (ev: any) => void) { listeners.push(fn); return () => undefined; },
    prompt() {
      for (const l of listeners) l({ type: "tool_execution_start", toolCallId: "x", args: {} });
      return new Promise<void>(() => undefined); // 之后再无任何事件
    },
    async abort() { /* noop */ },
    getContextUsage() { return { tokens: 100 }; },
    setActiveToolsByName() { /* none */ },
    dispose() { sess.disposed = true; },
  };
  (t.engine as any).session = sess;
  const res = await t.engine.run("hi", limits);
  assert.equal(res.aborted, true);
  assert.equal(res.abortReason, "turn-timeout");
  t.done();
});

test("绝对上限：一直有进展但超过 turnMaxMs 也要中止", async () => {
  const t = setup({ turnTimeoutMs: 60, turnTimeoutGraceMs: 0 });
  t.cfg.limits.turnMaxMs = 200;
  const listeners: Array<(ev: any) => void> = [];
  let tick: ReturnType<typeof setInterval> | undefined;
  const sess: any = {
    messages: [],
    disposed: false,
    subscribe(fn: (ev: any) => void) { listeners.push(fn); return () => undefined; },
    prompt() {
      // 每 20ms 一个事件，永不结束：idle 永远不触发，只能靠绝对上限
      tick = setInterval(() => { for (const l of listeners) l({ type: "message_update" }); }, 20);
      return new Promise<void>(() => undefined);
    },
    async abort() { clearInterval(tick); },
    getContextUsage() { return { tokens: 100 }; },
    setActiveToolsByName() { /* none */ },
    dispose() { sess.disposed = true; },
  };
  (t.engine as any).session = sess;
  const t0 = Date.now();
  const res = await t.engine.run("hi", limits);
  const elapsed = Date.now() - t0;
  clearInterval(tick);
  assert.equal(res.aborted, true);
  assert.equal(res.abortReason, "turn-timeout");
  assert.equal(res.timeoutKind, "ceiling");
  assert.ok(elapsed >= 190 && elapsed < 1000, `应在 turnMaxMs 附近中止，实际 ${elapsed}ms`);
  t.done();
});

test("中止时记下卡住的工具和超时类型，已返回的工具不算卡住", async () => {
  const t = setup({ turnTimeoutMs: 60, turnTimeoutGraceMs: 0 });
  const listeners: Array<(ev: any) => void> = [];
  const sess: any = {
    messages: [],
    disposed: false,
    subscribe(fn: (ev: any) => void) { listeners.push(fn); return () => undefined; },
    prompt() {
      const emit = (ev: any) => { for (const l of listeners) l(ev); };
      emit({ type: "tool_execution_start", toolCallId: "a", toolName: "read_file", args: { path: "/x" } });
      emit({ type: "tool_execution_end", toolCallId: "a", toolName: "read_file", result: { content: [] }, isError: false });
      emit({ type: "tool_execution_start", toolCallId: "b", toolName: "terminal", args: { cmd: "sleep 999" } });
      return new Promise<void>(() => undefined);
    },
    async abort() { /* noop */ },
    getContextUsage() { return { tokens: 100 }; },
    setActiveToolsByName() { /* none */ },
    dispose() { sess.disposed = true; },
  };
  (t.engine as any).session = sess;
  const res = await t.engine.run("hi", limits);
  assert.equal(res.aborted, true);
  assert.equal(res.timeoutKind, "idle");
  assert.deepEqual(res.toolCalls.map((c) => c.name), ["read_file"]);
  assert.deepEqual(res.toolCalls[0].args, { path: "/x" });
  assert.deepEqual(res.pendingTools, [{ name: "terminal", args: { cmd: "sleep 999" } }]);
  assert.ok((res.elapsedMs ?? 0) >= 50);
  t.done();
});
