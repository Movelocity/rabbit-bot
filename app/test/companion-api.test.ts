import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { Logger } from "../src/core/logger.ts";
import { startApiServer } from "../src/api.ts";
import { Companion } from "../src/core/companion/state.ts";

for (const enabled of [false, true])
  test("companion monitor enabled=" + enabled, async (t) => {
    const cfg = loadConfig({
      dataDir: mkdtempSync(join(tmpdir(), "companion-api-")),
      api: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const store = new Store(":memory:");
    const token = "m".repeat(32);
    const c = enabled
      ? new Companion(store, { bot: "@bot:test", peer: "@peer:test", room: "!room:test" }, "Asia/Shanghai")
      : null;
    let now = Date.parse("2026-12-22T10:00:00+08:00");
    const server = await startApiServer({
      cfg,
      store,
      log: new Logger(null, true),
      token,
      companion: c
        ? {
            snapshot: () => c.snapshot(now),
            source: (seq) => c.read(seq, now),
          }
        : undefined,
    });
    t.after(() => {
      server?.close();
      store.close();
    });
    const base = "http://127.0.0.1:" + (server!.address() as AddressInfo).port;
    const get = (path: string, method = "GET") =>
      fetch(base + "/v1/" + path, { method, headers: { authorization: "Bearer " + token } });
    assert.equal((await fetch(base + "/v1/companion")).status, 401);
    assert.equal((await (await get("auth/me")).json()).data.companion, enabled);
    assert.equal((await get("companion", "POST")).status, 404);
    if (!c) {
      assert.equal((await get("companion")).status, 404);
      assert.equal((await get("companion/source/1")).status, 404);
      assert.equal(
        store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='companion_state'").get(),
        undefined,
      );
      return;
    }
    const m = store.insertMessage({
      platform: "matrix",
      external_chat_id: "!room:test",
      pool_kind: "private",
      sender_id: "@peer:test",
      sender_name: "",
      ts: now,
      text: "晚点可以问我",
      media_type: "text",
      msg_id: "m",
      mentions: [],
      reply_to: null,
      is_mention_me: false,
    })!;
    store.advanceCursor(c.pool, m.seq);
    c.settle([m], [{ seq: m.seq, cue: "shared_win" }], now);
    now += 3 * 3600000;
    c.shadow(now, false, true);
    const before = c.state();
    const response = await get("companion");
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const { data } = await response.json();
    assert.equal(data.mood.joy, 0.15);
    assert.equal(data.attempts[0].reason, "would_send");
    assert.equal(data.topics[0].simulated, true);
    assert.ok(!JSON.stringify(data).includes(m.text));
    assert.equal((await (await get("companion/source/" + m.seq)).json()).data.text, m.text);
    assert.equal((await get("companion/source/999")).status, 404);
    now += 48 * 3600000;
    assert.equal((await get("companion/source/" + m.seq)).status, 404);
    assert.equal((await (await get("companion")).json()).data.topics.length, 0);
    assert.deepEqual(c.state(), before);
  });
