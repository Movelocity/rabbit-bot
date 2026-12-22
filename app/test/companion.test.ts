import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core/clock.ts";
import { Store } from "../src/core/db.ts";
import { bindingFor, Companion, decay } from "../src/core/companion/state.ts";
import { companionTool } from "../src/core/companion/tool.ts";
import { App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { makeWake } from "../src/core/queue.ts";

const binding = { room: "!room:example.org", peer: "@peer:example.org", bot: "@bot:example.org" };
const time = Date.parse("2026-01-02T10:00:00+08:00"),
  H = 3600000;
function fixture(store = new Store(":memory:")) {
  const c = new Companion(store, binding, "Asia/Shanghai");
  const add = (text: string, ts = time, sender = binding.peer) => {
    const m = store.insertMessage({
      platform: "matrix",
      sender_id: sender,
      sender_name: "",
      ts,
      text,
      msg_id: crypto.randomUUID(),
      external_chat_id: binding.room,
      pool_kind: "private",
      media_type: "text",
      mentions: [],
      is_mention_me: false,
      reply_to: null,
    })!;
    store.advanceCursor(c.pool, m.seq);
    return m;
  };
  return { store, c, add };
}
test("codex binding requires exact profile and bot", () => {
  assert.equal(bindingFor(binding, binding.bot, "codex"), binding);
  for (const p of ["", "A", "companion", "Codex"]) assert.equal(bindingFor(binding, binding.bot, p), undefined);
  assert.equal(bindingFor(binding, "@other:example.org", "codex"), undefined);
  assert.equal(bindingFor(undefined, binding.bot, "codex"), undefined);
});
test("half-lives, actor and replay controls", () => {
  assert.deepEqual(decay({ joy: 1, concern: 1, caution: 1 }, 6 * H), { joy: 0.25, concern: 0.5, caution: 0.125 });
  const { c, add } = fixture();
  const batch = [add("终于完成"), add("终于好了"), add("你误会了", time, "@other:example.org")];
  c.settle(batch, [], time);
  const s = c.state();
  assert.equal(s.joy, 0.3);
  assert.equal(s.caution, 0);
  c.settle(batch, [], time + H);
  assert.deepEqual(c.state(), s);
});
test("uninvited followups stay reply-only and expire without archiving text", () => {
  const { c, add, store } = fixture();
  const m = add("明天再试一个程序");
  c.settle([m], [], time);
  assert.equal(c.read(m.seq, time + H), m.text);
  assert.deepEqual(c.shadow(time + 24 * H, false, true), ["reply_only"]);
  assert.equal(c.read(m.seq, time + 49 * H), undefined);
  for (const table of ["companion_state", "companion_threads", "companion_attempts"])
    assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM " + table).all()).includes(m.text));
});
test("shadow decisions survive restart, consume no messages and never create tasks, plans or schedules", () => {
  const { c, add, store } = fixture();
  const m = add("明天可以问问我");
  c.settle([m], [], time);
  assert.deepEqual(c.shadow(time + 2 * H, false, true), []);
  assert.deepEqual(c.shadow(time + 16 * H, false, true), ["quiet"]);
  const again = new Companion(store, binding, "Asia/Shanghai");
  assert.deepEqual(again.shadow(time + 24 * H, false, true), ["would_send"]);
  again.shadow(time + 25 * H, false, true);
  assert.equal(store.getCursor(c.pool), m.seq);
  for (const table of ["tasks", "schedules", "plans", "messages", "companion_attempts"])
    assert.equal(
      (store.db.prepare("SELECT count(*) n FROM " + table).get() as any).n,
      table === "messages" ? 1 : table === "companion_attempts" ? 2 : 0,
    );
});
test("unread, resolution, cancellation, scheduled and sensitive items", () => {
  const { c, add, store } = fixture();
  const m = add("稍后可以问我");
  c.settle([m], [], time);
  store.setCursor(c.pool, 0);
  assert.deepEqual(c.shadow(time + 2 * H, false, true), ["busy"]);
  const r = add("已经解决", time + 2 * H);
  c.settle([r], [], time + 2 * H);
  assert.equal(c.read(m.seq, time + 2 * H), undefined);
  for (const t of ["明天提醒我再问问我", "验证码明天可以问我", "明天不要问我"]) {
    const n = add(t);
    c.settle([n], [], time + 3 * H);
  }
  assert.ok(!c.shadow(time + 27 * H, false, true)?.includes("would_send"));
  c.control(add("别再问"), time + 27 * H);
  assert.equal(c.state().concern, 0);
});
test("tool rejects arbitrary seq and never consumes free text or authorizes contact", async () => {
  const { c, add } = fixture();
  const m = add("有个事情");
  const pending: any[] = [];
  const tool = companionTool(
    c,
    () => [m],
    () => pending,
    () => time,
  );
  await tool.execute("1", { action: "observe", seq: 999, cue: "care" });
  assert.equal(pending.length, 0);
  await tool.execute("2", { action: "observe", seq: m.seq, cue: "followup" });
  c.settle([m], pending, time);
  assert.deepEqual(c.shadow(time + H * 2, false, true), ["reply_only"]);
});
test("mixed wakes separate threads, cursors, prompts and shadow from the live adapter", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-companion-"));
  const old = process.env.RABBIT_BOT_PROFILE;
  const cfg = loadConfig();
  process.env.RABBIT_BOT_PROFILE = "codex";
  t.after(() => {
    if (old === undefined) delete process.env.RABBIT_BOT_PROFILE;
    else process.env.RABBIT_BOT_PROFILE = old;
  });
  Object.assign(cfg, { dataDir: dir, runtimeDir: dir, logDir: dir, companionShadow: binding });
  Object.assign(cfg.adapters.matrix, { enabled: true, userId: binding.bot });
  const errors: string[] = [];
  const logger: any = {
    info() {},
    warn() {},
    debug() {},
    wake() {},
    error(e: string) {
      errors.push(e);
    },
  };
  const clock = new FakeClock(time);
  const app = new App({
    clock,
    cfg,
    logger,
    model: { provider: "codex", id: "test" } as any,
    modelRuntime: {} as any,
    dbFile: ":memory:",
    inMemorySessions: true,
  });
  const priv: string[] = [],
    other: string[] = [];
  let sends = 0,
    verified = true;
  app.hub.addAdapter({
    platform: "matrix",
    async verifyPair() {
      return verified;
    },
    async start() {},
    async stop() {},
    async sendText() {
      sends++;
      return { msgId: "x" };
    },
  });
  for (const [engine, out] of [
    [app.engine, other],
    [(app as any).privateEngine, priv],
  ] as const)
    engine.run = async (p: string) => {
      out.push(p);
      return { assistantText: "", toolCalls: [], llmCalls: 1, tokens: 1, aborted: false };
    };
  const add = (web: boolean) =>
    app.store.insertMessage({
      platform: web ? "web" : "matrix",
      pool_kind: "private",
      external_chat_id: web ? "web" : binding.room,
      sender_id: binding.peer,
      sender_name: "",
      ts: clock.now(),
      msg_id: crypto.randomUUID(),
      text: web ? "web_only" : "matrix_only 明天可以问我",
      mentions: [],
      is_mention_me: false,
      media_type: "text",
      reply_to: null,
    })!;
  const a = add(true),
    b = add(false);
  app.queue.enqueue(makeWake("message", [a.pool_id, b.pool_id]));
  await app.queue.idle();
  assert.deepEqual(errors, []);
  assert.equal(priv.length, 1);
  assert.equal(other.length, 1);
  assert.ok(priv[0].includes("matrix_only") && !priv[0].includes("web_only"));
  assert.ok(other[0].includes("web_only") && !other[0].includes("matrix_only"));
  assert.equal(app.store.unreadCount(a.pool_id) + app.store.unreadCount(b.pool_id), 0);
  assert.equal((app as any).companion.state().seen, b.seq);
  clock.advance(24 * H);
  app.scheduler.start();
  clock.advance(31_000);
  await new Promise((resolve) => setImmediate(resolve));
  await app.queue.idle();
  app.scheduler.stop();
  const rows = app.store.db.prepare("SELECT reason FROM companion_attempts").all();
  assert.deepEqual(rows, [{ reason: "would_send" }]);
  assert.equal(priv.length, 1);
  assert.equal(other.length, 1);
  assert.equal(sends, 0);
  verified = false;
  const next = add(false);
  await app.handleWake(makeWake("message", [next.pool_id]));
  assert.equal(app.store.unreadCount(next.pool_id), 1);
  assert.equal(priv.length, 1);
  assert.equal(sends, 0);
  await app.stop();
});
test("pair loss, user pause, cap, and repeated evaluation cannot double fire", () => {
  const { c, add, store } = fixture();
  const ms = [add("晚点可以问问我"), add("稍后可以问我")];
  c.settle(ms, [], time);
  assert.deepEqual(c.shadow(time + 2 * H, false, false), ["unbound", "unbound"]);
  c.control(add("先别联系", time + 2 * H), time + 2 * H);
  assert.deepEqual(c.shadow(time + 3 * H, false, true), ["quiet", "quiet"]);
  assert.deepEqual(c.shadow(time + 24 * H, false, true), ["would_send", "cap"]);
  assert.deepEqual(c.shadow(time + 44 * H, false, true), []);
  assert.equal(
    (store.db.prepare("SELECT count(*) n FROM companion_attempts WHERE reason='would_send'").get() as any).n,
    1,
  );
});
test("bounded references, cross-scope reset, no retroactive indexing", () => {
  const { c, add, store } = fixture();
  const batch = Array.from({ length: 5 }, () => add("明天再试"));
  c.settle(batch, [], time);
  assert.equal(c.read(batch[0].seq, time), undefined);
  assert.equal((store.db.prepare("SELECT count(*) n FROM companion_threads").get() as any).n, 3);
  const different = new Companion(store, { ...binding, peer: "@another:example.org" }, "Asia/Shanghai");
  assert.equal(different.read(batch[4].seq, time), undefined);
  assert.equal((store.db.prepare("SELECT count(*) n FROM companion_threads").get() as any).n, 0);
});
test("resolution in a merged batch and pair verification both precede candidate selection", () => {
  const { c, add } = fixture();
  c.settle([add("明天可以再问我"), add("已经解决")], [], time);
  assert.deepEqual(c.shadow(time + 24 * H, false, true), []);
  assert.equal(c.needsPairCheck(time + 24 * H), false);
});
test("Matrix membership must match the exact two accounts, failures close the gate", async () => {
  const { MatrixAdapter } = await import("../src/adapters/matrix.ts");
  const a = new MatrixAdapter({ userId: binding.bot } as any, {} as any);
  for (const [members, ok] of [
    [[binding.bot, binding.peer], true],
    [[binding.bot], false],
    [[binding.bot, binding.peer, "@other:example.org"], false],
    [[binding.bot, "@other:example.org"], false],
  ] as const) {
    (a as any).request = async () => ({ joined: Object.fromEntries(members.map((m) => [m, {}])) });
    assert.equal(await a.verifyPair(binding.room, binding.peer, binding.bot), ok);
  }
  (a as any).request = async () => {
    throw Error("timeout");
  };
  assert.equal(await a.verifyPair(binding.room, binding.peer, binding.bot), false);
});
