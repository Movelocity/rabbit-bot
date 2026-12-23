import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { App, pickImageEntries } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { saveImage } from "../src/core/media.ts";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const log: any = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, wake: () => {} };

test("handleWake 会把图片消息的图传给引擎", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-wake-"));
  const cfg = { ...loadConfig(), dataDir };
  // 引擎会被替换成假的，模型只要占位（不碰真实凭据/网络）
  const app = new App({ cfg, model: { id: "fake/model" } as any, modelRuntime: {} as any, logger: log, dbFile: ":memory:", inMemorySessions: true });
  const calls: any[] = [];
  (app as any).engine = {
    seenPools: new Set(),
    takePendingHandoff: () => null,
    run: async (prompt: string, _limits: any, images?: any[]) => {
      calls.push({ prompt, images });
      return { assistantText: "", toolCalls: [], llmCalls: 1, tokens: 5, aborted: false };
    },
    dispose: async () => {},
  };

  // 造一张落盘的图 + 一条图片消息
  fs.mkdirSync(path.join(dataDir, "media"), { recursive: true });
  const a = saveImage(PNG_1PX, { dir: path.join(dataDir, "media"), maxEdge: 1024, maxBytes: 512000 }, "wake1");
  const saved = app.hub.ingest({
    platform: "feishu", external_chat_id: "oc_wake", pool_kind: "private", pool_title: "测试",
    msg_id: "m_wake_1", sender_id: "ou_1", sender_name: "主人", ts: Date.now(), text: "[图片]",
    reply_to: null, mentions: [], is_mention_me: false, media_type: "image", from_self: false, attachment: a,
  } as any);
  assert.ok(saved);

  await app.handleWake({ type: "message", pools: new Set([saved!.pool_id]), planFires: [], reasons: ["测试"], enqueuedAt: Date.now() });

  assert.equal(calls.length, 1, "应当调用一次引擎");
  assert.ok(Array.isArray(calls[0].images), "第三个参数应是图片数组");
  assert.equal(calls[0].images.length, 1);
  assert.equal(calls[0].images[0].type, "image");
  assert.ok(calls[0].images[0].data.length > 10);
  assert.match(calls[0].prompt, /附带图片/);
  assert.match(calls[0].prompt, new RegExp(`图片#img_[0-9a-f]+`), "提示词要带上图片 id");
  assert.match(calls[0].prompt, new RegExp(`#${saved!.seq} 图片#img_`), "提示词要能对应到消息 seq");
  await app.stop?.();
});

test("老图片没有 attachment.id：从文件名 img_xxx 反推，提示词里的 id 才能对上文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-wake-id-"));
  const a = saveImage(PNG_1PX, { dir, maxEdge: 1024, maxBytes: 512000 }, "img_abc1234567");
  const picked = pickImageEntries([{ seq: 9, msg_id: "om_old", media_type: "image", attachment: a }], 4);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, "img_abc1234567");
  assert.equal(picked[0].seq, 9);
});

test("私聊同轮相同图片只传一次，保留各消息索引", async () => {
  const { indexPrivateImages } = await import("../src/app.ts");
  const { images, index } = indexPrivateImages(["A","B","A"].map((data, seq) => ({
    seq, id: String(seq), image: { type:"image", mimeType:"image/png", data },
  })));
  assert.deepEqual(images.map(i=>i.data), ["A","B"]);
  assert.deepEqual(index.split("\n").map(line=>line.slice(-2)), ["图1","图2","图1"]);
});
