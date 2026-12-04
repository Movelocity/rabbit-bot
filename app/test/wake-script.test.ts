/**
 * 唤醒剧本：路由化之后，剧本正文住 scene-*.md，唤醒消息里只留「这轮读哪个文件」。
 * 所以每个剧本测两件事：
 *   1. 唤醒消息有没有把这一轮指向正确的文件（路由不漏）
 *   2. 那个文件里有没有该有的话（文案没写丢）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { wakePrompt } from "../src/agent/prompt.ts";
import { render } from "../src/agent/template.ts";
import { appendScheduleEvent, ensureSchedulePool } from "../src/core/schedules.ts";

function mkWake(type: "message" | "tick" | "schedule"): any {
  return { type, pools: new Set<string>(), planFires: [], reasons: ["test"], enqueuedAt: Date.now() };
}

function mkStore() {
  return new Store(":memory:");
}

test("tick 剧本：路由指向 scene-tick，只报正事、不为存在感开口", () => {
  const s = mkStore();
  const p = wakePrompt(s, { wake: mkWake("tick"), now: Date.now(), unread: [], context: new Map() });
  assert.match(p, /^【test】/, "第一行给唤醒原因");
  assert.match(p, /read_file prompt\/scene-tick\.md/, "要指路，不然她不知道读哪份");

  const script = render("scene-tick", {});
  assert.match(script, /先看手上有没有正事/, "醒过来先看工作，不是先找话说");
  assert.match(script, /只有这几种情况开口/, "开口要有工作理由");
  assert.match(script, /不为了「保持存在感」而开口/, "不许为存在感发言");
  assert.match(script, /action=skip|skip/, "仍要留闭嘴的口子");
  assert.doesNotMatch(script, /默认说点什么/, "旧文案的默认闲聊已废弃");
  assert.doesNotMatch(script, /话题库/, "工作场景不再翻话题库");
  assert.doesNotMatch(script, /有人刚说了话/, "三类剧本不能串味");
});

test("message 剧本：路由指向 scene-message，先判断需求再回", () => {
  const s = mkStore();
  const p = wakePrompt(s, { wake: mkWake("message"), now: Date.now(), unread: [], context: new Map() });
  assert.match(p, /^【test】/);
  assert.match(p, /read_file prompt\/scene-message\.md/);

  const script = render("scene-message", {});
  assert.match(script, /有人刚说了话/);
  assert.match(script, /先判断他要什么/, "先判断需求类型");
  assert.match(script, /默认只回有信息的部分/, "不闲聊、不注水");
  assert.match(script, /不连发/, "不连发");
  assert.doesNotMatch(script, /连发 2~3 条/, "旧的连发闲聊已废弃");
  assert.doesNotMatch(script, /往下延半步/, "不再要求为续聊而续聊");
  assert.doesNotMatch(script, /定时检查/);
});

test("schedule 剧本：路由指向 scene-schedule，并从共用日程池读到原文", () => {
  const s = mkStore();
  const now = Date.now();
  const poolId = ensureSchedulePool(s);
  appendScheduleEvent(s, {
    id: 7, title: "交周报", content: "提醒他周五下班前交周报",
    kind: "delay", cron: null, delay_minutes: 1, next_at: now, status: "active",
    last_fired_at: null, created_at: now, updated_at: now,
  }, now);
  const wake = mkWake("schedule");
  wake.pools = new Set([poolId]);
  const unread = s.unread(poolId);
  const p = wakePrompt(s, { wake, now, unread, context: new Map() });
  assert.match(p, /^【test】/);
  assert.match(p, /read_file prompt\/scene-schedule\.md/);
  assert.match(p, /日程/);
  assert.match(p, /提醒他周五下班前交周报/, "日程原文要进提示词");
  assert.equal(s.poolsWithUnread().includes(poolId), true);

  const script = render("scene-schedule", {});
  assert.match(script, /日程池有到点的事件/);
  assert.match(script, /不要往这个池发消息/);
  assert.match(script, /不代表现在还合适/, "过期日程允许跳过");
});

test("说话人名字用身份映射，且不额外插入「谁在说话」提示", () => {
  const s = mkStore();
  const m = s.insertMessage({
    platform: "feishu", external_chat_id: "c1", pool_kind: "group", msg_id: "m1",
    sender_id: "ou_x", sender_name: "用户144b", ts: Date.now(), text: "在吗",
    reply_to: null, mentions: [], is_mention_me: true, media_type: "text",
  })!;
  s.renameUser(m.user_id!, "张三");
  const wake = mkWake("message");
  wake.pools = new Set([m.pool_id]);
  const p = wakePrompt(s, { wake, now: Date.now(), unread: [m], context: new Map() });
  assert.match(p, /张三\(u_/);
  assert.doesNotMatch(p, /用户144b/);
  assert.doesNotMatch(p, /本轮消息发送者|正在跟你说话的人/);
});

test("状态行：不再展示主动次数与上次主动", () => {
  const s = mkStore();
  const p = wakePrompt(s, { wake: mkWake("tick"), now: Date.now(), unread: [], context: new Map() });
  assert.match(p, /## 状态/);
  assert.match(p, /距上次对话：/);
  assert.doesNotMatch(p, /上次主动/);
  assert.doesNotMatch(p, /今天已主动/);
});

test("连续相同文本消息折叠为 (×n)，不跨他人消息或非文本附件误合", () => {
  const s = mkStore();
  const base = Date.parse("2026-12-03T10:00:00Z");
  const ins = (id: string, sender: string, text: string, offsetMin: number, media: "text" | "image" = "text") =>
    s.insertMessage({
      platform: "feishu", external_chat_id: "c_fold", pool_kind: "group", msg_id: id,
      sender_id: sender, sender_name: sender, ts: base + offsetMin * 60_000, text,
      reply_to: null, mentions: [], is_mention_me: false, media_type: media,
    })!;

  // 近期上下文：连续 3 条相同文本折叠，夹在后面的另一条独立保留
  const c1 = ins("c1", "ou_a", "打卡", 0);
  const c2 = ins("c2", "ou_a", "打卡", 1);
  const c3 = ins("c3", "ou_a", "打卡", 2);
  const c4 = ins("c4", "ou_b", "收到", 3);
  s.advanceCursor(c4.pool_id, c4.seq);

  // 未读：连续 2 条相同文本折叠；中间别人插话后同文不再合并；两张无 id 图片不合并
  const u1 = ins("u1", "ou_a", "+1", 10);
  const u2 = ins("u2", "ou_a", "+1", 12);
  const u3 = ins("u3", "ou_b", "+1", 13);
  const u4 = ins("u4", "ou_a", "+1", 14);
  const u5 = ins("u5", "ou_a", "[图片]", 15, "image");
  const u6 = ins("u6", "ou_a", "[图片]", 16, "image");

  const wake = mkWake("message");
  wake.pools = new Set([u1.pool_id]);
  const p = wakePrompt(s, {
    wake,
    now: base + 20 * 60_000,
    unread: [u1, u2, u3, u4, u5, u6],
    context: new Map([[c1.pool_id, [c1, c2, c3, c4]]]),
  });

  // 近期上下文不带 seq，3 条「打卡」合并成 1 条 (×3)
  assert.match(p, /18:00~12-03 18:02 ou_a\(u_[0-9a-f]+\) \(×3\): 打卡/);
  // 未读消息带起止 seq，u1~u2 合并成 (×2)，u3 和 u4 各自独立
  assert.match(p, new RegExp(`#${u1.seq}~#${u2.seq} .*ou_a\\(u_[0-9a-f]+\\) \\(×2\\): \\+1`));
  assert.match(p, new RegExp(`#${u3.seq} .*ou_b\\(u_[0-9a-f]+\\): \\+1`));
  assert.match(p, new RegExp(`#${u4.seq} .*ou_a\\(u_[0-9a-f]+\\): \\+1`));
  // 两张图片绝不能合并成 (×2)
  assert.doesNotMatch(p, /\(×2\): \[图片\]/);
  assert.match(p, new RegExp(`#${u5.seq} .*\\[图片\\]`));
  assert.match(p, new RegExp(`#${u6.seq} .*\\[图片\\]`));
});

test("schedule 池不注入历史已读事件作为近期上下文，避免跨日程污染", () => {
  const s = mkStore();
  const now = Date.parse("2026-12-03T10:00:00Z");
  const poolId = ensureSchedulePool(s);
  const old = appendScheduleEvent(s, {
    id: 1, title: "一次性旧检查", content: "检查某台测试服务是否重启完成",
    kind: "delay", cron: null, delay_minutes: 15, next_at: now - 86_400_000, status: "done",
    last_fired_at: now - 86_400_000, created_at: now - 90_000_000, updated_at: now - 86_400_000,
  }, now - 86_400_000);
  s.advanceCursor(poolId, old.seq);

  const cur = appendScheduleEvent(s, {
    id: 2, title: "每日汇总", content: "整理今日任务进展发到主聊天",
    kind: "cron", cron: "0 18 * * 1-5", delay_minutes: null, next_at: now, status: "active",
    last_fired_at: null, created_at: now - 86_400_000, updated_at: now,
  }, now);

  const wake = mkWake("schedule");
  wake.pools = new Set([poolId]);
  const p = wakePrompt(s, {
    wake,
    now,
    unread: [cur],
    context: new Map([[poolId, [old]]]),
  });

  assert.doesNotMatch(p, /近期上下文/);
  assert.doesNotMatch(p, /一次性旧检查/);
  assert.match(p, /整理今日任务进展发到主聊天/);
});

test("App.handleWake 首次唤醒 schedule 池时不读取历史已读日程", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-sched-wake-"));
  const cfg = { ...loadConfig(), dataDir };
  const noopLog: any = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, wake: () => {} };
  const app = new App({
    cfg, model: { id: "fake/model" } as any, modelRuntime: {} as any,
    logger: noopLog, dbFile: ":memory:", inMemorySessions: true,
  });
  const prompts: string[] = [];
  (app as any).engine = {
    seenPools: new Set<string>(),
    takePendingHandoff: () => null,
    run: async (prompt: string) => {
      prompts.push(prompt);
      return { assistantText: "", toolCalls: [], llmCalls: 1, tokens: 5, aborted: false };
    },
    dispose: async () => {},
  };

  try {
    const now = Date.parse("2026-12-03T10:00:00Z");
    const poolId = ensureSchedulePool(app.store);
    const old = appendScheduleEvent(app.store, {
      id: 7, title: "旧服务检查", content: "检查历史构建结果",
      kind: "delay", cron: null, delay_minutes: 15, next_at: now - 86_400_000, status: "done",
      last_fired_at: now - 86_400_000, created_at: now - 90_000_000, updated_at: now - 86_400_000,
    }, now - 86_400_000);
    app.store.advanceCursor(poolId, old.seq);

    appendScheduleEvent(app.store, {
      id: 6, title: "每日进展整理", content: "整理今日进展草稿",
      kind: "cron", cron: "0 18 * * 1-5", delay_minutes: null, next_at: now, status: "active",
      last_fired_at: null, created_at: now - 86_400_000, updated_at: now,
    }, now);

    await app.handleWake({
      type: "schedule",
      pools: new Set([poolId]),
      planFires: [],
      reasons: ["日程到点 1 条"],
      enqueuedAt: now,
    });

    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /近期上下文/);
    assert.doesNotMatch(prompts[0], /旧服务检查/);
    assert.match(prompts[0], /每日进展整理/);
  } finally {
    await app.stop?.();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
