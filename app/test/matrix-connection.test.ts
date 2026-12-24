import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { startApiServer } from "../src/api.ts";
import { Store } from "../src/core/db.ts";
import { Hub } from "../src/core/hub.ts";
import { Logger } from "../src/core/logger.ts";
import { matrixCredentials, parseMatrix } from "../src/ops/matrix-connection.ts";

const input = { homeserver: "https://matrix.example.org/", user_id: "@bot:example.org", access_token: "test-private-value" };

test("Matrix 管理台只向有效的 HTTPS 服务器提交新令牌", () => {
  for (const homeserver of ["http://example.org", "https://a:b@example.org", "https://example.org/?key=1", "invalid"]) {
    assert.throws(() => parseMatrix({ ...input, homeserver }));
  }
  assert.throws(() => parseMatrix({ ...input, access_token: "" }));
  assert.throws(() => parseMatrix({ ...input, user_id: "bot" }));
});

test("Matrix 管理 API：验证与热连接、游标隔离、重读凭据、断开与环境回退", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-matrix-"));
  const cfg = loadConfig({ dataDir: dir, runtimeDir: dir, logDir: dir, exec: { dir },
    llm: { provider: "deepseek", model: "deepseek-flash", models: [] },
    adapters: { matrix: { enabled: false, userId: "@old:example.org", homeserver: "https://matrix.example.org" } },
  });
  cfg.api = { enabled: true, port: 0, host: "127.0.0.1" };
  const store = new Store(":memory:");
  const log = new Logger(null, true);
  const hub = new Hub(store, cfg, log, {} as any);
  const token = "m".repeat(32);
  const server = await startApiServer({ cfg, store, log, token, hub });
  const old = process.env.MATRIX_TOKEN;
  process.env.MATRIX_TOKEN = "env-private-value";
  t.after(async () => {
    if (old === undefined) delete process.env.MATRIX_TOKEN;
    else process.env.MATRIX_TOKEN = old;
    await hub.stopAdapters();
    server?.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const original = path.join(dir, "matrix-sync.json");
  fs.writeFileSync(original, JSON.stringify({ since: "original" }));
  const local = globalThis.fetch;
  let primes = 0;
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.equal((opts.headers as Record<string, string>).Authorization, "Bearer " + input.access_token);
    if (url.endsWith("/account/whoami")) return Response.json({ user_id: input.user_id });
    if (url.endsWith("/sync?timeout=0")) {
      primes++;
      return Response.json({ next_batch: "fresh" });
    }
    return new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("stopped"))));
  });
  const call = async (suffix = "", method = "GET", body?: unknown) => {
    const res = await local(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1/adapters/matrix${suffix}`, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.doesNotMatch(JSON.stringify(json), /private-value/);
    return { status: res.status, ...json };
  };
  assert.equal((await call()).data.credential_source, "env");
  const saved = await call("/credentials", "PUT", input);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.equal(saved.data.connection.state, "connected");
  assert.equal(matrixCredentials(cfg).accessToken, input.access_token);
  assert.equal(matrixCredentials(cfg).enabled, true);
  assert.equal(fs.statSync(path.join(dir, "secrets", "matrix.json")).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(original, "utf8")).since, "original");
  const active = hub.getAdapter("matrix");
  assert.equal((await call("/credentials", "PUT", { ...input, user_id: "@other:example.org" })).status, 400);
  assert.equal(hub.getAdapter("matrix"), active);
  assert.equal((await call("/disconnect", "POST")).data.connection, null);
  assert.equal(hub.getAdapter("matrix"), undefined);
  assert.equal((await call("/connect", "POST")).status, 200);
  assert.equal(primes, 1);
  assert.equal((await call("", "DELETE")).data.credential_source, "env");
  assert.equal(hub.getAdapter("matrix"), undefined);
});
