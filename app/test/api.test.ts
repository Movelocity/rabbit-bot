/** REST API 的契约：鉴权、路由、返回体、沙盒文件边界。 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { Logger } from "../src/core/logger.ts";
import { startApiServer } from "../src/api.ts";
import { importBusinessMap } from "../src/ops/business-map.ts";
import { saveModelSettings } from "../src/ops/model-settings.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-api-"));
const cfg = loadConfig({
  dataDir: dir,
  logDir: path.join(dir, "logs"),
  api: { enabled: true, port: 0, host: "127.0.0.1" },
  // 单测会合并线上 local.json，外部技能库和运行时目录都要指到临时目录
  runtimeDir: path.join(dir, "runtime"),
  exec: { dir: path.join(dir, "sandbox"), sharedSkillsDir: "" },
  // 模型上下文也要钉死：否则本机 local.json 里换了模型，测试会拿「当前模型」去撞
  // 提交的清单——名字差一个 `google/` 前缀就算两个模型，断言跟着红。
  llm: { provider: "deepseek", model: "deepseek-flash", models: [] },
});
const store = new Store(path.join(dir, "test.db"));
const log = new Logger(null, true);
const token = "t".repeat(32);

let server: Awaited<ReturnType<typeof startApiServer>> = null;
let base = "";

test.before(async () => {
  store.insertMessage({
    platform: "feishu", external_chat_id: "c1", pool_kind: "private", msg_id: "m1",
    sender_id: "u1", sender_name: "小王", ts: Date.parse("2026-10-20T10:00:00+08:00"),
    text: "明天一起吃火锅", reply_to: null, mentions: [], is_mention_me: false, media_type: "text",
  });
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sandbox", "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sandbox", "skills", "demo", "SKILL.md"), "# demo\n");
  fs.writeFileSync(path.join(dir, "media", "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  server = await startApiServer({
    cfg, store, log, token,
    switchModel: async (provider, model) => saveModelSettings(cfg, { provider, model }),
    listModels: async () => [
      { provider: "deepseek", model: "deepseek-flash", name: "DeepSeek Flash" },
      { provider: "openrouter", model: "gemini-4-argon", name: "Gemini 4 Argon" },
    ],
  });
  const addr = server!.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

test.after(() => {
  server?.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (p: string, init: RequestInit & { auth?: string | null } = {}) => {
  const { auth, ...rest } = init;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth !== null) headers.authorization = auth ?? `Bearer ${token}`;
  const res = await fetch(`${base}${p}`, { ...rest, headers: { ...headers, ...(rest.headers as any) } });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
};

test("没有 token / token 不对：401", async () => {
  assert.equal((await call("/v1/pools", { auth: null })).status, 401);
  assert.equal((await call("/v1/pools", { auth: "Bearer wrong-wrong-wrong" })).status, 401);
});

test("健康检查不需要 token", async () => {
  const r = await call("/health", { auth: null });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, "ok");
});

test("GET /v1/wakes 返回裁剪后的唤醒摘要（不带工具输出和全文）", async () => {
  store.addWakeLog({
    ts: "2026-11-26T09:00:00.000Z", type: "message", reasons: ["私聊新消息"],
    pools: ["feishu:c1"], outcome: "aborted:turn-timeout", ms: 300000, sentCount: 0,
    read: [{ pool: "feishu:c1", seq: 1, from: "小王", text: "明天一起吃火锅" }],
    tools: [{ name: "read_file", args: { path: "/secret" }, result: "secret" }],
    assistantText: "不该回给浏览器的全文",
  });
  const r = await call("/v1/wakes?limit=5");
  assert.equal(r.status, 200);
  const row = r.body.data.find((x: any) => x.outcome === "aborted:turn-timeout");
  assert.ok(row, "应返回刚写入的唤醒");
  assert.equal(row.sentCount, 0);
  assert.deepEqual(row.read[0], { pool: "feishu:c1", seq: 1, from: "小王", text: "明天一起吃火锅" });
  assert.equal(row.tools, undefined);
  assert.equal(row.assistantText, undefined);
});

test("静态只读看板不需要 token：/ 和 /ui/* 都返回正确类型", async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  const html = await page.text();
  assert.match(html, /Rabbit Bot 管理台/);

  const assets = [...html.matchAll(/(?:src|href)="(\/ui\/assets\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assets.some((p) => p.endsWith(".js")), "index.html 应引用打包后的 JS");
  assert.ok(assets.some((p) => p.endsWith(".css")), "index.html 应引用打包后的 CSS");
  for (const asset of assets) {
    const res = await fetch(`${base}${asset}`);
    assert.equal(res.status, 200, asset);
    const type = res.headers.get("content-type") ?? "";
    if (asset.endsWith(".js")) assert.match(type, /javascript/);
    if (asset.endsWith(".css")) assert.match(type, /text\/css/);
  }

  for (const iconPath of ["/favicon.ico", "/ui/favicon.ico"]) {
    const icon = await fetch(`${base}${iconPath}`);
    assert.equal(icon.status, 200, iconPath);
    assert.match(icon.headers.get("content-type") ?? "", /image\/(x-icon|vnd\.microsoft\.icon)/);
  }

  for (const imagePath of ["/ui/logo.png", "/ui/apple-touch-icon.png"]) {
    const image = await fetch(`${base}${imagePath}`);
    assert.equal(image.status, 200, imagePath);
    assert.match(image.headers.get("content-type") ?? "", /image\/png/);
  }

  // 路径穿越不能读到 web/ 之外的文件（编码后的斜杠不会被 URL 规范化掉）
  assert.equal((await call("/ui/..%2fpackage.json")).status, 404);
});

test("池：列表、读消息、搜索", async () => {
  const list = await call("/v1/pools");
  assert.equal(list.status, 200);
  assert.equal(list.body.data[0].alias, "p1");
  assert.equal(list.body.data[0].total, 1);

  const msgs = await call("/v1/pools/p1/messages?limit=5");
  assert.equal(msgs.status, 200);
  assert.match(JSON.stringify(msgs.body.data.messages), /火锅/);

  const found = await call("/v1/pools/p1/search?q=火锅");
  assert.equal(found.body.data.hits, 1);
  const tooShort = await call("/v1/pools/p1/search?q=火");
  assert.equal(tooShort.status, 400);
});

test("用户：列表、手动改名、回填历史消息", async () => {
  const before = await call("/v1/users");
  assert.equal(before.status, 200);
  const user = before.body.data.find((u: any) => u.identities.some((i: any) => i.platform_user_id === "u1"));
  assert.ok(user);
  assert.equal(user.identities[0].display_name, "小王");

  const patched = await call(`/v1/users/${user.user_id}`, {
    method: "PATCH",
    body: JSON.stringify({ display_name: "王小明", backfill: true }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.data.display_name, "王小明");
  assert.equal(patched.body.data.alias, "王小明");
  assert.equal(patched.body.data.backfilled, 1);

  const after = await call("/v1/users");
  const updated = after.body.data.find((u: any) => u.user_id === user.user_id);
  assert.equal(updated.display_name, "王小明");
  assert.equal(updated.identities[0].display_name, "王小明");

  const msgs = await call("/v1/pools/p1/messages?limit=5");
  assert.equal(msgs.body.data.messages[0].sender, "王小明");
  assert.equal(msgs.body.data.messages[0].sender_name, "王小明", "backfill 后历史消息原名也改了");

  assert.equal((await call(`/v1/users/${user.user_id}`, {
    method: "PATCH", body: JSON.stringify({ display_name: "  " }),
  })).status, 400);
  assert.equal((await call("/v1/users/u_nope", {
    method: "PATCH", body: JSON.stringify({ display_name: "x" }),
  })).status, 404);

  // 自动名后来变了，人工别名也不能被冲掉
  store.resolveUser("feishu", "u1", "小王");
  const kept = (await call("/v1/users")).body.data.find((u: any) => u.user_id === user.user_id);
  assert.equal(kept.alias, "王小明");
  assert.equal(kept.display_name, "小王");
});

test("计划看板：建、列、勾目标、改状态、归档", async () => {
  const add = await call("/v1/plans", {
    method: "POST",
    body: JSON.stringify({ title: "问他结果", background: "他周三出结果", goals: ["问他", "记结果"] }),
  });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  const slug = add.body.data.slug;

  const list = await call("/v1/plans?status=all");
  assert.ok(list.body.data.some((p: any) => p.slug === slug && p.title === "问他结果"));

  const one = await call(`/v1/plans/${encodeURIComponent(slug)}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.data.goals_total, 2);

  const done = await call(`/v1/plans/${encodeURIComponent(slug)}`, {
    method: "PATCH",
    body: JSON.stringify({ goal_check: { goal: 1 } }),
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.data.goals[0].done, true);

  const archived = await call(`/v1/plans/${encodeURIComponent(slug)}`, { method: "DELETE" });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.data.status, "archived");

  const bad = await call("/v1/plans/99999", { method: "PATCH", body: JSON.stringify({ status: "done" }) });
  assert.equal(bad.status, 404);
  assert.match(bad.body.error, /没有计划/);
});

test("项目：读 shared/projects，改 plan.md / context.md", async () => {
  const root = path.join(dir, "runtime", "shared", "projects");
  fs.mkdirSync(path.join(root, "demo"), { recursive: true });
  fs.writeFileSync(path.join(root, "INDEX.md"), [
    "# 项目索引",
    "| slug | 项目 | 状态 | 业务地图 |",
    "|---|---|---|---|",
    "| demo | 演示项目 | 进行中 | — |",
  ].join("\n"));
  fs.writeFileSync(path.join(root, "demo", "context.md"), "# 演示项目 · 项目上下文\n\n是什么。\n");
  fs.writeFileSync(path.join(root, "demo", "plan.md"), "# 演示项目 · 计划\n\n## 当前目标\n\n把活干完。\n");

  const list = await call("/v1/projects");
  assert.equal(list.status, 200);
  const demo = list.body.data.find((p: any) => p.slug === "demo");
  assert.equal(demo.title, "演示项目", "标题和状态取自 INDEX.md");
  assert.equal(demo.status, "进行中");
  assert.match(demo.plan, /把活干完/);

  const one = await call("/v1/projects/demo");
  assert.equal(one.status, 200);
  assert.match(one.body.data.context, /是什么/);

  const patched = await call("/v1/projects/demo", {
    method: "PATCH",
    body: JSON.stringify({ plan: "# 新计划\n\n下一步。\n" }),
  });
  assert.equal(patched.status, 200);
  assert.match(patched.body.data.plan, /下一步/);
  assert.equal(fs.readFileSync(path.join(root, "demo", "plan.md"), "utf8"), "# 新计划\n\n下一步。\n");

  assert.equal((await call("/v1/projects/nope")).status, 404);
  assert.equal((await call("/v1/projects/nope", { method: "PATCH", body: JSON.stringify({ plan: "x" }) })).status, 404);
});

test("记忆：写、查；scope 按池类型推导", async () => {
  const add = await call("/v1/memories", {
    method: "POST",
    body: JSON.stringify({ user: "u1", content: "他对花生过敏", pool: "p1" }),
  });
  assert.equal(add.status, 201);
  assert.equal(add.body.data.scope, "private");

  const found = await call("/v1/memories?user=u1&pool=p1");
  assert.equal(found.body.data.length, 1);
  assert.equal(found.body.data[0].content, "他对花生过敏");
});

test("记忆：PUT 改正文，DELETE 删除", async () => {
  const add = await call("/v1/memories", {
    method: "POST",
    body: JSON.stringify({ user: "u-edit", content: "旧正文", pool: "p1" }),
  });
  const id = add.body.data.id;
  const put = await call(`/v1/memories/${id}`, {
    method: "PUT",
    body: JSON.stringify({ user: "u-edit", content: "新正文" }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const found = await call("/v1/memories?user=u-edit&pool=p1");
  assert.equal(found.body.data[0].content, "新正文");

  const del = await call(`/v1/memories/${id}?user=u-edit`, { method: "DELETE" });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.data.deleted, true);
  const after = await call("/v1/memories?user=u-edit&pool=p1");
  assert.equal(after.body.data.length, 0);
});

test("请求体：多字节正文按字节累积，超过 2MiB 返回 413", async () => {
  // 25 万汉字约 750KB，超过 512KB 的旧上限；逐块 toString 会在块边界切坏多字节字符
  const content = "重".repeat(250_000);
  const ok = await call("/v1/memories", {
    method: "POST",
    body: JSON.stringify({ user: "u-big-body", content, pool: "p1" }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body).slice(0, 200));
  const found = await call("/v1/memories?user=u-big-body&pool=p1");
  assert.equal(found.body.data[0].content, content);

  // 超限时服务端直接 destroy 连接，客户端拿不到响应体，只能看到请求失败
  await assert.rejects(() => call("/v1/memories", {
    method: "POST",
    body: JSON.stringify({ user: "u-big-body", content: "a".repeat(2 * 1024 * 1024 + 1024) }),
  }));
});

test("记忆：全局列表按创建倒序、支持过滤分页", async () => {
  const user = "u-global";
  const first = await call("/v1/memories", {
    method: "POST",
    body: JSON.stringify({ user, content: "第一件事", pool: "p1" }),
  });
  const second = await call("/v1/memories", {
    method: "POST",
    body: JSON.stringify({ user, content: "第二件事", pool: "p1" }),
  });
  assert.equal(second.status, 201);

  const list = await call(`/v1/memories?global=1&user=${user}`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.data.total, 2);
  assert.equal(list.body.data.rows[0].id, second.body.data.id);
  assert.equal(list.body.data.rows[0].content, "第二件事");
  assert.equal(list.body.data.rows[0].user_id, user);

  const page = await call(`/v1/memories?global=1&user=${user}&limit=1&offset=1`);
  assert.equal(page.body.data.total, 2);
  assert.equal(page.body.data.rows.length, 1);
  assert.equal(page.body.data.rows[0].id, first.body.data.id);

  const kw = await call(`/v1/memories?global=1&user=${user}&q=${encodeURIComponent("第二")}`);
  assert.equal(kw.body.data.total, 1);
  assert.equal(kw.body.data.rows[0].content, "第二件事");
});

test("人设与系统提示词：读默认、写运行时、读回", async () => {
  const persona = await call("/v1/persona");
  assert.equal(persona.status, 200);
  assert.equal(typeof persona.body.data.content, "string");

  const savedPersona = await call("/v1/persona", {
    method: "PUT",
    body: JSON.stringify({ content: "新的人设正文" }),
  });
  assert.equal(savedPersona.status, 200, JSON.stringify(savedPersona.body));
  assert.equal(savedPersona.body.data.source, "runtime");
  const readPersona = await call("/v1/persona");
  assert.equal(readPersona.body.data.content, "新的人设正文");
  assert.equal(fs.existsSync(path.join(cfg.runtimeDir, "persona.md")), true);

  const prompt = await call("/v1/prompts/system");
  assert.equal(prompt.status, 200);
  assert.ok(prompt.body.data.content.length > 0);

  const savedPrompt = await call("/v1/prompts/system", {
    method: "PUT",
    body: JSON.stringify({ content: "新的系统提示词" }),
  });
  assert.equal(savedPrompt.status, 200, JSON.stringify(savedPrompt.body));
  assert.equal(savedPrompt.body.data.source, "runtime");
  const readPrompt = await call("/v1/prompts/system");
  assert.equal(readPrompt.body.data.content, "新的系统提示词");
});

test("技能：列出设计文件和数据目录", async () => {
  const r = await call("/v1/skills");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, [{ name: "demo", description: "", skill: "skills/demo/SKILL.md", data: "skills/demo/data", has_data: false, readonly: false }]);
});

test("业务知识：没有地图返回空；有地图返回对象/关系/动作/术语", async () => {
  const empty = await call("/v1/business");
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.data.exists, false);
  assert.equal(empty.body.data.dir, path.join(cfg.runtimeDir, "business"));
  assert.deepEqual(empty.body.data.objects, []);

  const examples = path.resolve(import.meta.dirname, "../../docs/examples/business");
  const target = path.join(cfg.runtimeDir, "business");
  fs.cpSync(examples, target, { recursive: true });
  importBusinessMap(store, target);

  const r = await call("/v1/business");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.equal(d.exists, true);
  assert.equal(d.version, 1);
  assert.ok(d.types.length >= 5);
  assert.ok(d.objects.some((o: any) => o.id === "project:rabbit-bot" && o.graph_id === "default" && o.import_batch === ""));
  assert.ok(d.relations.some((rel: any) => rel.id === "repo_belongs_to_project" && rel.edge_count === 1 && rel.graph_id === "default"));
  assert.ok(d.edges.some((e: any) => e.relation === "repo_belongs_to_project" && e.from === "repo:rabbit-bot" && e.to === "project:rabbit-bot" && e.graph_id === "default"));
  assert.ok(d.edge_total >= d.edges.length);
  assert.equal(d.edges_truncated, false);
  assert.ok(d.actions.some((a: any) => a.id === "deploy"));
  assert.ok(d.terms.some((t: any) => t.term === "老地方"));

  // 写入口：PUT 全量替换
  const put = await call("/v1/business", {
    method: "PUT",
    body: JSON.stringify({
      version: 3,
      types: [{ id: "service", name: "服务" }],
      objects: [
        { id: "service:x", type: "service", name: "x" },
        { id: "service:y", type: "service", name: "y", graph_id: "codex", import_batch: "codex-62" },
      ],
      relations: [], edges: [], actions: [], terms: [],
    }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.data.version, 3);
  assert.ok(put.body.data.objects.some((o: any) => o.id === "service:x" && o.graph_id === "default"));
  assert.ok(put.body.data.objects.some((o: any) => o.id === "service:y" && o.graph_id === "codex" && o.import_batch === "codex-62"));

  // 只读 lint：报告异常但不改地图
  const lint = await call("/v1/business/lint");
  assert.equal(lint.status, 200, JSON.stringify(lint.body));
  assert.equal(lint.body.data.counts.objects, 2);
  assert.deepEqual(lint.body.data.counts.graphs.default, { objects: 1, relations: 0, edges: 0 });
  assert.deepEqual(lint.body.data.counts.graphs.codex, { objects: 1, relations: 0, edges: 0 });
  assert.ok(Array.isArray(lint.body.data.findings));

  fs.rmSync(target, { recursive: true, force: true });
});

test("沙盒文件：写读、越界拒绝", async () => {
  const put = await call("/v1/sandbox/file?path=notes/todo.md", {
    method: "PUT",
    body: JSON.stringify({ content: "- 买菜" }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));

  const got = await call("/v1/sandbox/file?path=notes/todo.md");
  assert.equal(got.body.data.content, "- 买菜");

  const listed = await call("/v1/sandbox/files?path=notes");
  assert.match(JSON.stringify(listed.body.data), /todo\.md/);

  const escape = await call("/v1/sandbox/file?path=../../etc/passwd", { method: "PUT", body: JSON.stringify({ content: "x" }) });
  assert.equal(escape.status, 400);
});

test("任务产出：列目录、读 markdown、越界拒绝", async () => {
  const out = path.join(dir, "runtime", "shared", "outputs", "task-7", "报告");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "summary.md"), "# 标题\n\n正文\n");
  fs.writeFileSync(path.join(out, "rows.csv"), "name,value\na,1\n");
  fs.writeFileSync(path.join(out, "image.bin"), Buffer.from([0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(out, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // 明确时间戳：产出按时间倒序，最新在最上面
  const now = Date.now() / 1000;
  const touch = (name: string, ageSec: number) => {
    const at = new Date(now - ageSec);
    fs.utimesSync(path.join(out, name), at, at);
  };
  touch("summary.md", 0);
  touch("image.png", 10);
  touch("rows.csv", 20);
  touch("image.bin", 30);
  const ordered = ["summary.md", "image.png", "rows.csv", "image.bin"];

  const root = await call("/v1/outputs");
  assert.equal(root.status, 200, JSON.stringify(root.body));
  assert.deepEqual(root.body.data.map((e: any) => e.name), ["task-7"]);

  const nested = await call(`/v1/outputs?path=${encodeURIComponent("task-7/报告")}`);
  assert.equal(nested.status, 200, JSON.stringify(nested.body));
  assert.deepEqual(nested.body.data.map((e: any) => e.name), ordered);

  const tree = await call("/v1/outputs/tree");
  assert.equal(tree.status, 200, JSON.stringify(tree.body));

  const rootInfo = await call("/v1/outputs/root");
  assert.equal(rootInfo.status, 200, JSON.stringify(rootInfo.body));
  assert.equal(rootInfo.body.data.path, fs.realpathSync(path.join(dir, "runtime", "shared", "outputs")));
  const task7 = tree.body.data.find((e: any) => e.path === "task-7");
  assert.equal(task7.kind, "dir");
  assert.deepEqual(task7.children.map((e: any) => e.name), ["报告"]);
  assert.deepEqual(
    task7.children[0].children.map((e: any) => e.name),
    ordered,
  );

  const md = await call(`/v1/outputs/file?path=${encodeURIComponent("task-7/报告/summary.md")}`);
  assert.equal(md.status, 200, JSON.stringify(md.body));
  assert.equal(md.body.data.ext, "md");
  assert.equal(md.body.data.content, "# 标题\n\n正文\n");

  const bin = await call(`/v1/outputs/file?path=${encodeURIComponent("task-7/报告/image.bin")}`);
  assert.equal(bin.body.data.binary, true);
  assert.equal(bin.body.data.content, "");

  const raw = await fetch(
    `${base}/v1/outputs/raw?path=${encodeURIComponent("task-7/报告/image.png")}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "image/png");
  assert.equal((await raw.arrayBuffer()).byteLength, 4);

  const escape = await call(`/v1/outputs/file?path=${encodeURIComponent("../../etc/passwd")}`);
  assert.equal(escape.status, 400);
  const rawEscape = await call(`/v1/outputs/raw?path=${encodeURIComponent("../../etc/passwd")}`);
  assert.equal(rawEscape.status, 400);
});

test("问题记录：列 shared/issues、提取一级标题、读正文与越界拒绝", async () => {
  const issuesDir = path.join(dir, "runtime", "shared", "issues");
  fs.mkdirSync(path.join(issuesDir, "nested"), { recursive: true });
  fs.writeFileSync(
    path.join(issuesDir, "2026-12-10-sample.md"),
    "---\ntags: [demo]\n---\n\n# 外部 Agent 分析标题\n\n正文内容\n",
  );
  fs.writeFileSync(path.join(issuesDir, "nested", "sub.md"), "# 子目录记录\n\n详细\n");

  const now = Date.now() / 1000;
  fs.utimesSync(path.join(issuesDir, "2026-12-10-sample.md"), new Date(now), new Date(now));
  fs.utimesSync(path.join(issuesDir, "nested"), new Date(now - 10), new Date(now - 10));

  const rootInfo = await call("/v1/issues/root");
  assert.equal(rootInfo.status, 200);
  assert.equal(rootInfo.body.data.path, fs.realpathSync(issuesDir));

  const tree = await call("/v1/issues/tree");
  assert.equal(tree.status, 200);
  const sample = tree.body.data.find((e: any) => e.path === "2026-12-10-sample.md");
  assert.equal(sample?.title, "外部 Agent 分析标题");
  const nested = tree.body.data.find((e: any) => e.path === "nested");
  assert.equal(nested?.kind, "dir");
  assert.equal(nested?.children?.[0]?.title, "子目录记录");

  const md = await call(`/v1/issues/file?path=${encodeURIComponent("2026-12-10-sample.md")}`);
  assert.equal(md.status, 200);
  assert.match(md.body.data.content, /# 外部 Agent 分析标题/);

  const escape = await call(`/v1/issues/file?path=${encodeURIComponent("../outputs")}`);
  assert.equal(escape.status, 400);
});

test("模型：列清单、保存备用模型、切换当前模型", async () => {
  const got = await call("/v1/llm/models");
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.data.provider, cfg.llm.provider);
  assert.equal(typeof got.body.data.model, "string");
  assert.ok(Array.isArray(got.body.data.choices));
  assert.deepEqual(got.body.data.available.map((m: any) => `${m.provider}/${m.model}`), [
    "deepseek/deepseek-flash",
    "openrouter/gemini-4-argon",
  ]);

  const put = await call("/v1/llm/models", {
    method: "PUT",
    body: JSON.stringify({
      choices: [
        { provider: "deepseek", model: "deepseek-flash" },
        { provider: "openrouter", model: "gemini-4-argon", label: "备用" },
      ],
    }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.data.choices.length, 2, JSON.stringify(put.body.data.choices));
  assert.deepEqual(put.body.data.choices.map((c: any) => `${c.provider}/${c.model}`), [
    "deepseek/deepseek-flash",
    "openrouter/gemini-4-argon",
  ]);
  assert.equal(put.body.data.choices[1].label, "备用");

  const switched = await call("/v1/llm/switch", {
    method: "POST",
    body: JSON.stringify({ provider: "openrouter", model: "gemini-4-argon" }),
  });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(switched.body.data.provider, "openrouter");
  assert.equal(switched.body.data.model, "gemini-4-argon");

  const bad = await call("/v1/llm/switch", {
    method: "POST",
    body: JSON.stringify({ provider: "openrouter" }),
  });
  assert.equal(bad.status, 400);
});

test("工作记忆：只读读取 memory.md", async () => {
  const file = path.join(dir, "runtime", "memory.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "- 正在改产出目录\n");
  const r = await call("/v1/working-memory");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.content, "- 正在改产出目录");
  assert.equal(r.body.data.chars, 9);
  assert.equal(r.body.data.path, file);
  fs.rmSync(file, { force: true });
});

test("图片：列表与原始字节，越界拒绝", async () => {
  const list = await call("/v1/images?source=inbox");
  assert.equal(list.status, 200);

  const raw = await fetch(`${base}/v1/images/file?path=media/a.png`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "image/png");
  assert.equal((await raw.arrayBuffer()).byteLength, 4);

  const escape = await call("/v1/images/file?path=../test.db");
  assert.equal(escape.status, 400);
});

test("任务面板：6 个路由 + 鉴权与校验", async () => {
  const created = await call("/v1/tasks", {
    method: "POST",
    body: JSON.stringify({
      name: "纪要", goal: "整理会议纪要", work_dir: dir, dispatch: false,
      deliverable: "notes.md", constraints: "只读", acceptance: "有结论", files: ["a.txt"],
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data.id;
  assert.equal(created.body.data.name, "#纪要");
  assert.equal(created.body.data.status, "pending_approval");
  assert.equal(created.body.data.goal, "整理会议纪要");
  assert.match(created.body.data.start_at_local, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  const got = await call(`/v1/tasks/${id}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.data.id, id);

  const list = await call("/v1/tasks?status=pending_approval&limit=10");
  assert.equal(list.status, 200);
  assert.ok(list.body.data.some((t: any) => t.id === id));

  const note = await call(`/v1/tasks/${id}/note`, { method: "POST", body: JSON.stringify({ line: "开始处理" }) });
  assert.equal(note.status, 200);
  assert.match(note.body.data.note, /开始处理/);

  const status = await call(`/v1/tasks/${id}/status`, {
    method: "POST",
    body: JSON.stringify({ status: "running", result: "进行中" }),
  });
  assert.equal(status.status, 200);
  assert.equal(status.body.data.status, "running");
  assert.equal(status.body.data.result, "进行中");

  const cancelled = await call(`/v1/tasks/${id}/cancel`, { method: "POST" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.status, "cancelled");

  // Bearer + 参数校验
  assert.equal((await call("/v1/tasks", { auth: null })).status, 401);
  assert.equal((await call("/v1/tasks", { method: "POST", body: JSON.stringify({ deliverable: "x" }) })).status, 400);
  assert.equal((await call("/v1/tasks", {
    method: "POST", body: JSON.stringify({ goal: "x", work_dir: dir, dispatch: false }),
  })).status, 201, "name 可选，系统返回任务号");
  assert.equal((await call("/v1/tasks", {
    method: "POST", body: JSON.stringify({ name: "  ", goal: "x", work_dir: dir, dispatch: false }),
  })).status, 201, "空白 name 按未填处理");
  assert.equal((await call(`/v1/tasks/${id}/note`, { method: "POST", body: JSON.stringify({ line: "  " }) })).status, 400);
  assert.equal((await call(`/v1/tasks/${id}/status`, { method: "POST", body: JSON.stringify({ status: "wat" }) })).status, 400);
  assert.equal((await call("/v1/tasks/999999")).status, 404);
  assert.equal((await call("/v1/tasks/abc")).status, 400);
});

test("记忆梳理设置：默认关闭，PUT 后生效并持久化", async () => {
  const get0 = await call("/v1/memory-review");
  assert.equal(get0.status, 200, JSON.stringify(get0.body));
  assert.equal(get0.body.data.enabled, false);

  const put = await call("/v1/memory-review", {
    method: "PUT",
    body: JSON.stringify({ enabled: true, everyTurns: 5, minIntervalSec: 60 }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body.data, { enabled: true, everyTurns: 5, minIntervalSec: 60 });

  assert.equal((await call("/v1/memory-review", {
    method: "PUT", body: JSON.stringify({ everyTurns: 0 }),
  })).status, 400);
});

test("未知路由 404，缺 token 时也不泄露路由", async () => {
  assert.equal((await call("/v1/nope")).status, 404);
  assert.equal((await call("/v1/nope", { auth: null })).status, 401);
  // Web 只读：原来的发消息写接口已经移除
  assert.equal((await call("/v1/pools/p1/messages", {
    method: "POST",
    body: JSON.stringify({ text: "只读看板不该能发消息" }),
  })).status, 404);
});
