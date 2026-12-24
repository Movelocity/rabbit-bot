import test from "node:test";
import assert from "node:assert/strict";
import { FeishuRegistration } from "../src/ops/feishu-registration.ts";

const begin = { device_code: "private-code", verification_uri_complete: "https://open.feishu.cn/register?code=abc", interval: 5, expire_in: 60 };
const auth = { client_id: "cli_test123456789", client_secret: "private-secret" };

test("飞书扫码：限速、授权、明确接入后一次性消费，响应不包含私密字段", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let calls = 0;
  const registration = new FeishuRegistration(async form => {
    if (form.action === "init") return { supported_auth_methods: ["client_secret"] };
    if (form.action === "begin") return begin;
    assert.equal(form.device_code, begin.device_code);
    return [{ error: "authorization_pending" }, { error: "slow_down" }, auth][calls++];
  });
  const view = await registration.begin();
  const id = view.session_id;
  assert.doesNotMatch(JSON.stringify(view), /private-code/);
  assert.equal(new URL(view.qr_url).searchParams.get("code"), "abc");
  assert.throws(() => registration.apply(id, () => {}), /先完成/);
  await registration.poll(id);
  assert.equal(calls, 0);
  t.mock.timers.tick(5000);
  await Promise.all([registration.poll(id), registration.poll(id)]);
  assert.equal(calls, 1);
  t.mock.timers.tick(5000);
  assert.equal((await registration.poll(id)).interval, 10);
  t.mock.timers.tick(10000);
  const result = await registration.poll(id);
  assert.equal(result.status, "ready");
  assert.doesNotMatch(JSON.stringify(result), /private-secret|private-code|cli_test123456789/);
  assert.deepEqual(await registration.poll(id), result);
  registration.apply(id, creds => assert.deepEqual(creds, { appId: auth.client_id, appSecret: auth.client_secret }));
  assert.throws(() => registration.apply(id, () => {}), /失效/);
});

test("飞书扫码：重新生成、取消、拒绝、Lark 和超时均不能接入", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const results = [{ error: "access_denied" }, { ...auth, user_info: { tenant_brand: "lark" } }];
  const r = new FeishuRegistration(async form => form.action === "poll" ? results.shift()! :
    { ...begin, supported_auth_methods: ["client_secret"] });
  const first = await r.begin();
  const second = await r.begin();
  await assert.rejects(r.poll(first.session_id), /失效/);
  r.cancel(second.session_id);
  await assert.rejects(r.poll(second.session_id), /失效/);
  for (const error of [/取消/, /Lark/]) {
    const { session_id } = await r.begin();
    t.mock.timers.tick(5000);
    await assert.rejects(r.poll(session_id), error);
    assert.throws(() => r.apply(session_id, () => {}), /失效/);
  }
  const last = await r.begin();
  t.mock.timers.tick(60000);
  await assert.rejects(r.poll(last.session_id), /失效/);
});
