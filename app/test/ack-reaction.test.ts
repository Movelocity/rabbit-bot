import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AckReactionTracker, type AckReactionConfig } from "../src/core/ack-reaction.ts";
import {
  effectiveAckReactionSettings,
  loadAckReactionSettings,
  saveAckReactionSettings,
  validateAckReactionSettings,
} from "../src/ops/ack-reaction-settings.ts";
import type { Config } from "../src/config.ts";
import type { IMAdapter } from "../src/adapters/types.ts";
import type { Pool, StoredMessage } from "../src/types.ts";

function makeLogger() {
  const warns: string[] = [];
  return {
    warns,
    warn(msg: string) { warns.push(msg); },
  } as any;
}

function makeMsg(overrides: Partial<StoredMessage>): StoredMessage {
  return {
    seq: 1,
    pool_id: "feishu:chat-1",
    platform: "feishu",
    external_chat_id: "chat-1",
    msg_id: "om_1",
    sender_id: "u1",
    sender_name: "user-1",
    ts: 1000,
    text: "hello",
    reply_to: null,
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    from_self: false,
    ...overrides,
  } as StoredMessage;
}

function makePool(id: string, kind: Pool["kind"]): Pool {
  return {
    pool_id: id,
    platform: id.startsWith("matrix:") ? "matrix" : "feishu",
    external_id: id.split(":")[1] ?? id,
    kind,
    title: id,
    last_read_seq: 0,
    last_msg_seq: 1,
    last_msg_ts: 1000,
    last_activity_ts: 1000,
    archived: 0,
  } as Pool;
}

function makeAdapter(platform: "feishu" | "matrix") {
  const added: { chatId: string; msgId: string; emoji: string }[] = [];
  const removed: { chatId: string; msgId: string; reactionId: string }[] = [];
  let seq = 0;
  const adapter: IMAdapter = {
    platform,
    async start() {},
    async stop() {},
    async sendText() { return { msgId: "out-1" }; },
    async addReaction(chatId, msgId, emoji) {
      added.push({ chatId, msgId, emoji });
      return `rx-${++seq}`;
    },
    async removeReaction(chatId, msgId, reactionId) {
      removed.push({ chatId, msgId, reactionId });
      return true;
    },
  };
  return { adapter, added, removed };
}

test("默认关闭时不贴不撤", async () => {
  const log = makeLogger();
  const feishu = makeAdapter("feishu");
  const tracker = new AckReactionTracker(
    () => undefined,
    (p) => (p === "feishu" ? feishu.adapter : undefined),
    (id) => makePool(id, "private"),
    log,
  );
  tracker.markMessages("t1", [makeMsg({ seq: 1, msg_id: "om_1" })]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(feishu.added.length, 0);
  assert.equal(await tracker.clearTurn("t1"), 0);
});

test("按会话池只给最后一条非自己、非表情回复消息贴表情，并在本轮结束撤回", async () => {
  const log = makeLogger();
  const feishu = makeAdapter("feishu");
  const matrix = makeAdapter("matrix");
  const cfg: AckReactionConfig = { enabled: true, feishuEmoji: "OnIt", matrixEmoji: "👀" };
  const pools = new Map<string, Pool>([
    ["feishu:chat-1", makePool("feishu:chat-1", "private")],
    ["feishu:grp-1", makePool("feishu:grp-1", "group")],
    ["matrix:room-1", makePool("matrix:room-1", "private")],
    ["feishu:task-1", makePool("feishu:task-1", "task")],
  ]);
  const tracker = new AckReactionTracker(
    () => cfg,
    (p) => (p === "feishu" ? feishu.adapter : p === "matrix" ? matrix.adapter : undefined),
    (id) => pools.get(id),
    log,
  );

  tracker.markMessages("t1", [
    makeMsg({ seq: 1, pool_id: "feishu:chat-1", msg_id: "om_1" }),
    makeMsg({ seq: 2, pool_id: "feishu:chat-1", msg_id: "om_2" }),
    makeMsg({ seq: 3, pool_id: "feishu:chat-1", msg_id: "om_3", from_self: true }),
    makeMsg({ seq: 4, pool_id: "feishu:chat-1", msg_id: "om_4", media_type: "reaction" }),
    makeMsg({ seq: 5, pool_id: "feishu:grp-1", msg_id: "om_5" }),
    makeMsg({ seq: 6, pool_id: "feishu:task-1", msg_id: "om_6" }),
    makeMsg({ seq: 7, pool_id: "matrix:room-1", platform: "matrix", msg_id: "$ev1" }),
  ]);

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(feishu.added, [
    { chatId: "chat-1", msgId: "om_2", emoji: "OnIt" },
    { chatId: "grp-1", msgId: "om_5", emoji: "OnIt" },
  ]);
  assert.deepEqual(matrix.added, [
    { chatId: "room-1", msgId: "$ev1", emoji: "👀" },
  ]);

  const removed = await tracker.clearTurn("t1");
  assert.equal(removed, 3);
  assert.equal(feishu.removed.length, 2);
  assert.equal(matrix.removed.length, 1);
  assert.equal(log.warns.length, 0);
});

test("同一轮运行中 steer 新消息可以补贴，且不会重复贴同一条", async () => {
  const log = makeLogger();
  const feishu = makeAdapter("feishu");
  const tracker = new AckReactionTracker(
    () => ({ enabled: true }),
    () => feishu.adapter,
    (id) => makePool(id, "private"),
    log,
  );
  tracker.markMessages("t1", [makeMsg({ seq: 1, msg_id: "om_1" })]);
  tracker.markMessages("t1", [makeMsg({ seq: 1, msg_id: "om_1" })]);
  tracker.markMessages("t1", [makeMsg({ seq: 2, msg_id: "om_2" })]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(feishu.added.map((a) => a.msgId), ["om_1", "om_2"]);
  assert.equal(await tracker.clearTurn("t1"), 2);
});

test("极短轮次：addReaction 在 clearTurn 之后才返回时自动补撤", async () => {
  const log = makeLogger();
  let resolveAdd!: (id: string) => void;
  const removed: string[] = [];
  const adapter: IMAdapter = {
    platform: "feishu",
    async start() {},
    async stop() {},
    async sendText() { return { msgId: "out-1" }; },
    addReaction() { return new Promise((r) => { resolveAdd = r; }); },
    async removeReaction(_c, _m, id) { removed.push(id); return true; },
  };
  const tracker = new AckReactionTracker(
    () => ({ enabled: true }),
    () => adapter,
    (id) => makePool(id, "private"),
    log,
  );
  tracker.markMessages("t1", [makeMsg({ seq: 1, msg_id: "om_1" })]);
  await tracker.clearTurn("t1");
  resolveAdd("rx-late");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(removed, ["rx-late"]);
});

test("适配器抛错时只记告警，不影响主流程", async () => {
  const log = makeLogger();
  const adapter: IMAdapter = {
    platform: "feishu",
    async start() {},
    async stop() {},
    async sendText() { return { msgId: "out-1" }; },
    async addReaction() { throw new Error("permission denied"); },
  };
  const tracker = new AckReactionTracker(
    () => ({ enabled: true }),
    () => adapter,
    (id) => makePool(id, "private"),
    log,
  );
  tracker.markMessages("t1", [makeMsg({ seq: 1, msg_id: "om_1" })]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(log.warns.length, 1);
  assert.match(log.warns[0]!, /permission denied/);
  assert.equal(await tracker.clearTurn("t1"), 0);
});

test("配置持久化：默认关闭，保存后可加载覆盖，非法值报错", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-ack-cfg-"));
  try {
    const cfg = { dataDir: dir, scheduler: {} } as unknown as Config;
    assert.deepEqual(effectiveAckReactionSettings(cfg), {
      enabled: false,
      feishuEmoji: "OnIt",
      matrixEmoji: "👀",
    });

    const saved = validateAckReactionSettings({
      enabled: true,
      feishuEmoji: " Typing ",
      matrixEmoji: " ⏳ ",
    });
    assert.deepEqual(saved, { enabled: true, feishuEmoji: "Typing", matrixEmoji: "⏳" });
    saveAckReactionSettings(cfg, saved);

    const freshCfg = { dataDir: dir, scheduler: {} } as unknown as Config;
    const loaded = loadAckReactionSettings(freshCfg);
    assert.deepEqual(loaded, saved);
    assert.deepEqual(effectiveAckReactionSettings(freshCfg), saved);

    assert.throws(() => validateAckReactionSettings({ enabled: "yes" }), /布尔值/);
    assert.throws(() => validateAckReactionSettings({ enabled: true, feishuEmoji: "   " }), /feishuEmoji/);
    assert.throws(() => validateAckReactionSettings({ enabled: true, matrixEmoji: "x".repeat(65) }), /matrixEmoji/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
