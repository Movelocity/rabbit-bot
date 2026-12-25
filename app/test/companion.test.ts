import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  assert.deepEqual(decay({ joy: 1, concern: 1, caution: 1 }, 6 * H), {
    joy: 0.25,
    concern: 0.5,
    caution: 0.125,
  });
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
  verified = true;
  const wake = () => app.handleWake(makeWake("message", [b.pool_id]));
  const last = () => app.store.recentWakeLogs(1)[0];
  assert.equal(last().outcome, "skipped:unverified");
  let mode = "interrupt";
  (app as any).privateEngine.run = async () => {
    if (mode === "interrupt") add(false);
    if (mode === "reject") verified = false;
    const r = await app.hub.send(b.pool_id, "private_reply");
    return {
      assistantText: "private_reply",
      llmCalls: 1,
      tokens: 20,
      rawTokens: 80,
      contextTokens: 60,
      cacheHit: 60,
      cacheMiss: 10,
      outTokens: 10,
      aborted: false,
      toolCalls: [{ name: "chat", args: { action: "send", content: "private_reply" }, ok: r.ok }],
    };
  };
  await wake();
  assert.equal(last().outcome, "deferred:new-message");
  assert.equal(app.store.unreadCount(b.pool_id), 1);
  assert.equal(sends, 0);
  mode = "reject";
  await wake();
  assert.equal(last().outcome, "delivery:unverified");
  assert.equal(app.store.unreadCount(b.pool_id), 1);
  assert.equal(sends, 0);
  mode = "reply";
  verified = true;
  await wake();
  assert.equal(last().outcome, "ok");
  assert.deepEqual(last().pools, []);
  assert.equal(last().rawTokens, 80);
  assert.equal(last().contextTokens, 60);
  assert.equal(last().cacheHit, 60);
  assert.doesNotMatch(JSON.stringify(last()), /matrix_only|private_reply/);
  await wake();
  assert.equal(sends, 1);
  assert.equal(app.store.unreadCount(b.pool_id), 0);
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

function idea(seq: number) {
  return {
    title: "主动交流",
    question: "怎样让讨论持续？",
    claim: "我觉得话题的连续性比每天提问次数更有意义",
    delta: "把提供新信息与联系次数分开考察",
    change: "observation",
    uncertainty: "关心类交流可能不同",
    proposal: "一起比较两种开场方式好吗？",
    evidence: [seq],
  };
}
const ok = async () => true;
test("Mind previews never grant contact, even with no pending thread", async () => {
  const { store, c, add } = fixture();
  const time = Date.parse("2026-01-02T10:30:00+08:00");
  const m = add("主动交流的质量究竟应该怎么判断呢");
  c.settle([m], [], time - H / 2);
  let calls = 0;
  const run = async (prompt: string) => {
    calls++;
    assert.ok(prompt.includes(m.text));
    return JSON.stringify(idea(m.seq));
  };
  await c.mind.reflect(
    time,
    run,
    async () => false,
    () => time,
  );
  assert.equal(calls, 0);
  await Promise.all([1, 2].map(() => c.mind.reflect(time, run, ok, () => time)));
  assert.equal(calls, 1);
  assert.equal(c.needsPairCheck(time), true);
  assert.deepEqual(c.shadow(time, false, true), ["policy_blocked", "policy_blocked"]);
  assert.equal(c.state().last_shadow, 0);
  assert.equal(c.mind.source(m.seq, time), m.text);
  assert.equal(c.read(m.seq, time), undefined);
  const again = new Companion(store, binding, "Asia/Shanghai");
  const view = again.snapshot(time).mind;
  assert.equal(view.topics[0].versions[0].proposal, idea(m.seq).proposal);
  assert.equal(view.days[0].blocked, 2);
  assert.equal(again.mind.due(time + 6 * H), false);
  const week = time + 168 * H;
  await again.mind.reflect(
    week,
    async () =>
      JSON.stringify({
        ...idea(m.seq),
        change: "counterexample",
        claim: "重要事件后的简单关心就足以传达温暖",
        proposal: null,
      }),
    ok,
    () => week,
  );
  assert.equal(again.snapshot(week).mind.topics[0].versions.length, 2);
  assert.equal(again.mind.due(week + 168 * H), false);
  store.db.prepare("DELETE FROM messages WHERE seq=?").run(m.seq);
  assert.equal(again.snapshot(week).mind.topics.length, 0);
  assert.equal(again.mind.source(m.seq, week), undefined);
  assert.equal(store.getCursor(c.pool), m.seq);
});
test("Mind refuses unsupported, empty, generic, replayed and revoked output", async () => {
  const { c, add } = fixture();
  const submit = async (n: number, f: (seq: number) => unknown) => {
    const now = time + n * H + H / 2,
      m = add("讨论主动交流的动机和内容差异", now - H / 2);
    c.settle([m], [], now - H / 2);
    await c.mind.reflect(
      now,
      async () => JSON.stringify(f(m.seq)),
      ok,
      () => now,
    );
    return c.mind.snapshot(now);
  };
  assert.equal((await submit(0, () => idea(9999))).runs[0].outcome, "failed");
  assert.equal((await submit(6, () => ({ skip: true }))).runs[0].outcome, "empty");
  assert.equal((await submit(12, idea)).runs.length, 2);
  assert.equal(
    (await submit(24, (id) => ({ ...idea(id), claim: "早上醒了吗你今天在干嘛" }))).runs[0].outcome,
    "duplicate",
  );
  assert.equal(
    (
      await submit(30, (id) => {
        c.forget();
        return idea(id);
      })
    ).topics.length,
    0,
  );
  assert.equal(c.mind.due(time + 48 * H), false);
});
test("Mind eligibility, explicit refusal, scope and pauses", async () => {
  const { c, store, add } = fixture();
  c.settle(
    [add("保密隐私不要读取任何材料"), add("跨池的无关记录不能作为输入", time, "@other:example.org")],
    [],
    time,
  );
  assert.equal(c.mind.due(time), false);
  const m = add("怎样让长期交流不被频率主导呢");
  c.settle([m], [], time);
  c.control(add("晚安"), time);
  assert.equal(c.mind.due(time), false);
  await c.mind.reflect(
    time + 13 * H,
    async () => JSON.stringify(idea(m.seq)),
    ok,
    () => time + 13 * H,
  );
  assert.equal(c.mind.snapshot(time + 13 * H).topics.length, 1);
  c.control(add("不要再聊这个了"), time + 14 * H);
  assert.equal(c.mind.snapshot(time + 14 * H).topics.length, 0);
  const other = new Companion(store, { ...binding, peer: "@new:example.org" }, "Asia/Shanghai");
  assert.equal(other.mind.snapshot(time + 14 * H).runs.length, 0);
});

test("Mind and invited thread use the same gate and only the invitation consumes quota", async () => {
  const { c, add, store } = fixture();
  const m = add("聊聊主动交流究竟需要哪些信息");
  c.settle([m, add("晚点可以问我")], [], time);
  await c.mind.reflect(
    time + H / 2,
    async () => JSON.stringify(idea(m.seq)),
    ok,
    () => time + H / 2,
  );
  assert.deepEqual(c.shadow(time + 2 * H, false, true), ["would_send", "policy_blocked", "policy_blocked"]);
  const candidates = c.snapshot(time + 2 * H).mind.topics[0].versions[0].candidates;
  assert.ok(candidates.every((x) => x.timing === "cap"));
  assert.deepEqual(candidates.map((x) => x.priority).sort(), [1, 2]);
  assert.equal(c.state().last_shadow, time + 2 * H);
  assert.equal(store.db.prepare("SELECT 1 FROM messages WHERE from_self=1").get(), undefined);
});

test("时光按本地日期提取、去重、静默、溯源与遗忘", () => {
  const { c, add } = fixture();
  const now = Date.parse("2026-12-31T23:55:00+08:00");
  const m = add("明天是我的生日", now);
  c.settle(
    [
      m,
      add(m.text, now),
      add("明天可能出差", now),
      add("提醒我明天考试", now),
      add("明天搬家", now, "@other:test"),
    ],
    [],
    now,
  );
  const cal = c.calendar;
  const entries = cal.view(now, 2028).items.filter((e) => e.id);
  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.equal(e.day, "2028-01-01");
  assert.equal(cal.source(m.seq), m.text);
  assert.match(c.context(now, []), /我的生日/);
  assert.ok(cal.change("PUT", e.id, { ...e, muted: true }));
  assert.doesNotMatch(c.context(now, []), /我的生日/);
  assert.equal(cal.due(now + 3600000).length, 0);
  c.forget();
  assert.equal(cal.source(m.seq), undefined);
  assert.equal(cal.view(now, 2027).items.filter((e) => e.id).length, 0);
});
test("时光节日、跨年、日期校验与 Shadow", () => {
  const { c, add } = fixture();
  const cal = c.calendar;
  const items = cal.view(time).items;
  for (const [title, day] of [
    ["春节", "02-17"],
    ["除夕", "02-16"],
    ["冬至", "12-22"],
    ["母亲节", "05-10"],
    ["感恩节（美国）", "11-26"],
  ]) {
    assert.equal(items.find((e) => e.title === title)?.day, "2026-" + day);
  }
  const e = {
    title: "跨年旅行",
    start: "2025-12-31",
    end: "2026-01-04",
    kind: "生活",
    annual: false,
    muted: false,
  };
  assert.ok(!cal.change("POST", undefined, { ...e, start: "2025-02-29" }));
  assert.ok(!cal.change("POST", undefined, { ...e, annual: true }));
  assert.ok(cal.change("POST", undefined, e));
  assert.ok(!cal.change("POST", undefined, e));
  add("早", time - 3 * H);
  c.shadow(time, false, true);
  const event = cal.view(time).items.find((e) => e.id)!;
  assert.equal(event.reason, "candidate");
  assert.equal(c.state().last_shadow, 0);
  assert.ok(cal.change("DELETE", event.id, e));
  assert.equal(cal.due(time).length, 0);
});

test("时光按本人明示的生日记录，换绑定后不可见", () => {
  const { c, add, store } = fixture();
  c.settle([add("我的生日是5月3号。")], [], time);
  const birthday = c.calendar.view(time).items.find((e) => e.id);
  assert.equal(birthday?.day, "2026-05-03");
  assert.equal(birthday?.annual, true);
  const other = new Companion(store, { ...binding, peer: "@other:test" }, "Asia/Shanghai");
  assert.equal(
    other.calendar.view(time).items.some((e) => e.id),
    false,
  );
});
test("L1 only responds to explicit private questions and never injects or commits an idea", async () => {
  const { c, store, add } = fixture();
  const m = add("我们继续谈谈主动交流的节奏和频率");
  c.settle([m], [], time);
  assert.equal(c.mind.due(time + H / 2 - 1), false);
  assert.equal(c.mind.due(time + H / 2), true);
  await c.mind.reflect(
    time + H / 2,
    async () => JSON.stringify(idea(m.seq)),
    ok,
    () => time + H / 2,
  );
  let request = add("普通聊天，今晚想吃面条");
  let verified = true;
  const tool = companionTool(
    c,
    () => [request],
    () => [],
    () => time + H,
    async () => verified,
  );
  const ask = async (action: string, extra = {}) =>
    JSON.stringify((await tool.execute("q", { action, ...extra })).content);
  assert.ok(!c.context(time + H, [request]).includes(idea(m.seq).claim));
  assert.ok(!(await ask("thoughts")).includes("连续性"));
  request = add("你最近在想什么？", time + H, "@other:example.org");
  assert.ok(!(await ask("thoughts")).includes("连续性"));
  request = add("你最近在想什么？", time + H);
  verified = false;
  assert.ok(!(await ask("thoughts")).includes("连续性"));
  verified = true;
  const before = store.db.prepare("SELECT total_changes() n").get();
  assert.match(await ask("thoughts"), /连续性/);
  assert.match(await ask("interests"), /主动交流/);
  assert.match(await ask("proposals"), /比较两种/);
  assert.match(await ask("history", { topic: 1 }), /连续性/);
  assert.match(await ask("search", { query: "节奏" }), /连续性/);
  assert.doesNotMatch(await ask("search", { query: "节奏" }), /我们继续谈谈/);
  assert.doesNotMatch(await ask("search", { query: "无关" }), /连续性/);
  assert.deepEqual(store.db.prepare("SELECT total_changes() n").get(), before);
  c.settle([request], [], time + H);
  assert.equal(c.mind.snapshot(time + H).pending, 0);
  c.forget();
  assert.doesNotMatch(await ask("thoughts"), /连续性/);
});
test("Shadow retries until ready across restarts without borrowing permission", async () => {
  const { c, store, add } = fixture();
  const m = add("讨论一下长期交流的意义和形式");
  c.settle([m], [], time);
  await c.mind.reflect(
    time + H / 2,
    async () => JSON.stringify(idea(m.seq)),
    ok,
    () => time + H / 2,
  );
  c.shadow(time + H / 2, true, true);
  const again = new Companion(store, binding, "Asia/Shanghai");
  assert.ok(again.needsPairCheck(time + H));
  again.shadow(time + H, false, true);
  again.shadow(time + 2 * H, false, true);
  const view = again.snapshot(time + 2 * H);
  assert.equal(view.lastShadow, 0);
  assert.equal(view.mind.days[0].checks, 6);
  const candidate = view.mind.topics[0].versions[0].candidates[0];
  assert.deepEqual(
    candidate.changes.map((x) => x.timing),
    ["ready", "recent", "busy"],
  );
  assert.equal(candidate.reason, "policy_blocked");
  assert.equal(again.needsPairCheck(time + 3 * H), false);
});
test("Mind merges related ideas and prevents stale output after a new turn", async () => {
  const { c, add } = fixture();
  const m = add("聊聊主动交流的各种形式");
  c.settle([m], [], time);
  await c.mind.reflect(
    time + H / 2,
    async () => JSON.stringify(idea(m.seq)),
    ok,
    () => time + H / 2,
  );
  const n = add("主动交流是否也可以从上次的争议继续", time + 6 * H);
  c.settle([n], [], time + 6 * H);
  await c.mind.reflect(
    time + 7 * H,
    async (prompt) => {
      assert.ok(prompt.includes(idea(m.seq).claim));
      return JSON.stringify({
        ...idea(n.seq),
        title: "持续对话",
        claim: "从分歧找到新的问题也有助于澄清原有判断",
        proposal: null,
        continueTopic: true,
      });
    },
    ok,
    () => time + 7 * H,
  );
  const view = c.mind.snapshot(time + 7 * H);
  assert.equal(view.topics.length, 1);
  assert.equal(view.topics[0].versions.length, 2);
  const t = time + 24 * H;
  const a = add("我在学习辨别不同种类的植物", t);
  c.settle([a], [], t);
  await c.mind.reflect(
    t + H,
    async () => {
      add("刚才那个问题还没说完", t + H);
      return JSON.stringify({
        ...idea(a.seq),
        title: "植物",
        claim: "观察叶片能为植物辨认提供帮助",
        proposal: null,
      });
    },
    ok,
    () => t + H,
  );
  assert.equal(c.mind.snapshot(t + H).runs[0].outcome, "stale");
});

test("L1 recognizes explicit questions but not casual statements, quoted requests or refusals", async () => {
  const { asksMind } = await import("../src/core/companion/mind.ts");
  for (const text of [
    "你最近在想什么？",
    "最近有什么想和我讨论的？",
    "上次聊完 AI 永生，你后来有什么新想法吗？",
    "有没有什么事情你和我的看法不一样？",
    "你有什么想和我一起尝试的吗？",
    "你最近都在想些什么",
    "你的观点变了吗？",
  ])
    assert.equal(asksMind(text), true, text);
  for (const text of [
    "我今天有个新想法",
    "我知道你想和我吃饭",
    "别查你最近在想什么",
    "她说“你最近在想什么？”",
    "今天聊聊广播",
    "不用告诉我你的观点",
  ])
    assert.equal(asksMind(text), false, text);
});

test("upgrade preserves old Shadow observations and wakes pending candidates once", async () => {
  const { c, store, add } = fixture();
  const m = add("主动交流与主动提问频率有什么关联");
  c.settle([m], [], time);
  await c.mind.reflect(
    time + H,
    async () => JSON.stringify(idea(m.seq)),
    ok,
    () => time + H,
  );
  c.shadow(time + H, true, true);
  store.db.exec("DROP TABLE mind_checks");
  store.db.prepare("UPDATE companion_state SET next_check=?").run(time + 24 * H);
  const updated = new Companion(store, binding, "Asia/Shanghai");
  assert.ok(updated.needsPairCheck(time + 2 * H));
  updated.shadow(time + 2 * H, false, true);
  assert.equal(updated.snapshot(time + 2 * H).mind.days[0].checks, 4);
  const again = new Companion(store, binding, "Asia/Shanghai");
  assert.ok(again.state().next_check > time + 2 * H);
});

test("privateTurn guardBridgeToolCall allows current-session image send while blocking cross-pool and view/download", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-companion-guard-"));
  const old = process.env.RABBIT_BOT_PROFILE;
  process.env.RABBIT_BOT_PROFILE = "codex";
  t.after(() => {
    if (old === undefined) delete process.env.RABBIT_BOT_PROFILE;
    else process.env.RABBIT_BOT_PROFILE = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = loadConfig();
  Object.assign(cfg, {
    dataDir: dir,
    runtimeDir: dir,
    logDir: dir,
    companionShadow: binding,
    exec: { ...cfg.exec, dir },
  });
  Object.assign(cfg.adapters.matrix, { enabled: true, userId: binding.bot });
  const logger: any = { info() {}, warn() {}, debug() {}, wake() {}, error() {} };
  const app = new App({
    clock: new FakeClock(time),
    cfg,
    logger,
    model: { provider: "codex", id: "test" } as any,
    modelRuntime: {} as any,
    dbFile: ":memory:",
    inMemorySessions: true,
  });
  const otherMsg = app.store.insertMessage({
    platform: "web",
    pool_kind: "private",
    external_chat_id: "web",
    sender_id: binding.peer,
    sender_name: "",
    ts: time,
    msg_id: crypto.randomUUID(),
    text: "other pool",
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    reply_to: null,
  })!;
  const privMsg = app.store.insertMessage({
    platform: "matrix",
    pool_kind: "private",
    external_chat_id: binding.room,
    sender_id: binding.peer,
    sender_name: "",
    ts: time,
    msg_id: crypto.randomUUID(),
    text: "priv pool",
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    reply_to: null,
  })!;
  const privAlias = app.store.poolAlias(privMsg.pool_id);
  const otherAlias = app.store.poolAlias(otherMsg.pool_id);
  (app as any).privateTurn = true;
  const guard = (tool: string, args: unknown) => (app as any).guardBridgeToolCall(tool, args);

  assert.equal(guard("chat", { action: "send", pool: privAlias, image: "shared/a.png", content: "看看这张图" }), null);
  assert.equal(guard("chat", { action: "send", image: "shared/a.png", content: "默认本会话" }), null);

  const crossImg = guard("chat", { action: "send", pool: otherAlias, image: "shared/a.png", content: "跨池发图" });
  assert.equal(crossImg?.block, true);
  assert.match(crossImg?.message ?? "", /私聊隔离/);

  const crossText = guard("chat", { action: "send", pool: otherAlias, content: "跨池文本" });
  assert.equal(crossText?.block, true);

  const viewBlocked = guard("chat", { action: "view", path: "图片#img_x" });
  assert.equal(viewBlocked?.block, true);

  const downloadBlocked = guard("chat", { action: "download", id: "file_x" });
  assert.equal(downloadBlocked?.block, true);

  await app.stop();
});

test("privateTurn sends shared image through fake Matrix adapter and records outgoing media_type=image", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-companion-img-"));
  const old = process.env.RABBIT_BOT_PROFILE;
  process.env.RABBIT_BOT_PROFILE = "codex";
  t.after(() => {
    if (old === undefined) delete process.env.RABBIT_BOT_PROFILE;
    else process.env.RABBIT_BOT_PROFILE = old;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, "shared"), { recursive: true });
  const imgFile = join(dir, "shared", "astra.png");
  writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const cfg = loadConfig();
  Object.assign(cfg, {
    dataDir: dir,
    runtimeDir: dir,
    logDir: dir,
    companionShadow: binding,
    exec: { ...cfg.exec, dir },
    send: { ...cfg.send, confirmWaitMs: 0, pacing: { ...cfg.send.pacing, enabled: false } },
  });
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

  const sentImages: Array<{ chatId: string; filePath: string; opts: unknown }> = [];
  app.hub.addAdapter({
    platform: "matrix",
    async verifyPair() {
      return true;
    },
    async start() {},
    async stop() {},
    async sendText() {
      return { msgId: "$txt-1" };
    },
    async sendImage(chatId, filePath, opts) {
      sentImages.push({ chatId, filePath, opts });
      return { msgId: "$img-1" };
    },
  });

  const otherMsg = app.store.insertMessage({
    platform: "web",
    pool_kind: "private",
    external_chat_id: "web",
    sender_id: binding.peer,
    sender_name: "",
    ts: clock.now(),
    msg_id: crypto.randomUUID(),
    text: "other",
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    reply_to: null,
  })!;
  const privMsg = app.store.insertMessage({
    platform: "matrix",
    pool_kind: "private",
    external_chat_id: binding.room,
    sender_id: binding.peer,
    sender_name: "",
    ts: clock.now(),
    msg_id: crypto.randomUUID(),
    text: "发一张图给我看看",
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    reply_to: null,
  })!;
  const privAlias = app.store.poolAlias(privMsg.pool_id);
  const otherAlias = app.store.poolAlias(otherMsg.pool_id);

  let crossBlocked: { block: boolean; message: string } | null = null;
  let viewBlocked: { block: boolean; message: string } | null = null;
  let downloadBlocked: { block: boolean; message: string } | null = null;
  let toolOk = false;

  (app as any).privateEngine.run = async () => {
    const engine = (app as any).privateEngine;
    const chatTool = engine.d.tools.find((tool: any) => tool.name === "chat");
    const precheck = engine.d.beforeBridgeToolCall("chat", {
      action: "send",
      pool: privAlias,
      image: "shared/astra.png",
      content: "出片啦",
    });
    assert.equal(precheck, null);
    const res = await chatTool.execute("call-1", {
      action: "send",
      pool: privAlias,
      image: "shared/astra.png",
      content: "出片啦",
    });
    toolOk = res?.details?.ok === true;
    crossBlocked = engine.d.beforeBridgeToolCall("chat", {
      action: "send",
      pool: otherAlias,
      image: "shared/astra.png",
      content: "越权",
    });
    viewBlocked = engine.d.beforeBridgeToolCall("chat", { action: "view", path: "图片#img_x" });
    downloadBlocked = engine.d.beforeBridgeToolCall("chat", { action: "download", id: "file_x" });
    return {
      assistantText: "",
      llmCalls: 1,
      tokens: 10,
      aborted: false,
      toolCalls: [{ name: "chat", args: { action: "send", pool: privAlias, image: "shared/astra.png" }, ok: toolOk }],
    };
  };

  await app.handleWake(makeWake("message", [privMsg.pool_id]));

  assert.deepEqual(errors, []);
  assert.equal(toolOk, true);
  assert.equal(sentImages.length, 1);
  assert.equal(sentImages[0].chatId, binding.room);
  assert.equal(realpathSync(sentImages[0].filePath), realpathSync(imgFile));
  assert.deepEqual(sentImages[0].opts, { caption: "出片啦", mime: undefined });
  assert.equal((crossBlocked as any)?.block, true);
  assert.equal((viewBlocked as any)?.block, true);
  assert.equal((downloadBlocked as any)?.block, true);

  const recent = app.store.recentMessages(privMsg.pool_id, 10);
  const imgRow = recent.find((m) => m.msg_id === "$img-1");
  assert.ok(imgRow);
  assert.equal(imgRow.from_self, true);
  assert.equal(imgRow.media_type, "image");
  assert.equal(imgRow.text, "[图片：出片啦]");
  assert.equal(app.store.recentWakeLogs(1)[0]?.outcome, "ok");

  await app.stop();
});
