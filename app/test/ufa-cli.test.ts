/** 增量 UFA CLI 测试：验证任务闭环、静默游标同步、PM 体检衔接、审批与记忆知识读写。 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { EmojiTable } from "../src/core/emoji.ts";
import { Hub } from "../src/core/hub.ts";
import { Logger } from "../src/core/logger.ts";
import { startApiServer } from "../src/api.ts";
import { createApproval } from "../src/core/approvals.ts";
import { replaceBusinessMap } from "../src/ops/business-map.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rabbit-bot-ufa-cli-"));
const dbPath = path.join(root, "rabbit-bot.db");
const docDir = path.join(root, "ufa-docs");
const workDir = path.join(root, "workspace");
const appDir = path.resolve(import.meta.dirname, "..");
const script = path.resolve(appDir, "scripts", "ufa.ts");

fs.mkdirSync(workDir, { recursive: true });

const execFileAsync = promisify(execFile);

function ufa(args: string[]): string {
  return execFileSync(
    process.execPath,
    ["--import", "tsx", script, ...args, "--db", dbPath],
    { cwd: appDir, encoding: "utf8" },
  );
}

async function ufaAsyncJson<T = any>(args: string[]): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", script, ...args, "--db", dbPath, "--json"],
    { cwd: appDir, encoding: "utf8" },
  );
  return JSON.parse(stdout) as T;
}

function ufaJson<T = any>(args: string[]): T {
  return JSON.parse(ufa([...args, "--json"])) as T;
}

test.before(() => {
  const store = new Store(dbPath);
  replaceBusinessMap(store, {
    version: 1,
    types: [{ id: "project", name: "项目" }],
    objects: [
      { id: "project:demo-proj", type: "project", name: "示例项目", source: { kind: "path", value: workDir } },
    ],
    relations: [],
    edges: [],
    actions: [],
    terms: [],
  });
  store.close();
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("ufa task 全流程闭环且默认同步游标不留未读", () => {
  const created = ufaJson<{ task: any }>([
    "task", "create",
    "--name", "#补齐接口单测",
    "--goal", "为订单状态校验补齐边界单元测试",
    "--deliverable", "新增单测文件并全部通过",
    "--constraints", "不改动生产接口签名",
    "--acceptance", "npm test 全绿且覆盖空值与越界输入",
    "--work-dir", workDir,
    "--doc-dir", docDir,
  ]);
  const id = created.task.id as number;
  assert.equal(created.task.status, "pending_approval");
  assert.deepEqual(created.task.projects, ["demo-proj"]);
  assert.ok(fs.existsSync(created.task.doc_path), "任务文档应自动生成");

  const claimed = ufaJson<{ task: any; brief: string }>([
    "task", "claim", String(id),
    "--worker", `agy-wa-${id}`,
    "--doc-dir", docDir,
  ]);
  assert.equal(claimed.task.status, "running");
  assert.equal(claimed.task.worker_id, `agy-wa-${id}`);
  assert.equal(claimed.task.attempt, 1);
  assert.match(claimed.brief, /WA 派单简报/);

  const progressed = ufaJson([
    "task", "progress", String(id),
    "--stage", "testing",
    "--note", "已完成 4 个边界用例编写",
  ]);
  assert.equal(progressed.stage, "testing");

  const blocked = ufaJson([
    "task", "block", String(id),
    "--note", "空订单号应抛错还是返回 false，需拍板（选项 A 抛错 / B 返回 false）",
  ]);
  assert.equal(blocked.status, "blocked");

  ufa(["task", "note", String(id), "拍板选 A：统一抛参数错误"]);
  ufa(["task", "claim", String(id), "--doc-dir", docDir]);

  const done = ufaJson([
    "task", "complete", String(id),
    "--result", "新增 5 条边界测试并执行通过",
    "--artifact", path.join(workDir, "order.test.ts"),
  ]);
  assert.equal(done.status, "done");
  assert.match(done.result, /新增 5 条边界测试/);

  // 校验事件已完整记录，同时任务池与发起池均无未读（不惊醒后台飞书进程）
  const events = ufaJson<{ count: number; events: any[] }>(["task", "updates", String(id)]);
  assert.ok(events.count >= 5);

  const store = new Store(dbPath);
  try {
    const unreadPools = store.poolsWithUnread();
    assert.deepEqual(unreadPools, [], "默认不应留下未读池唤醒守护进程");
  } finally {
    store.close();
  }

  // board 快照中 PM 体检应为 0 红 0 黄
  const board = ufaJson<{ pm: { red: number; yellow: number }; recent_settled: any[] }>(["board"]);
  assert.equal(board.pm.red, 0);
  assert.equal(board.pm.yellow, 0);
  assert.equal(board.recent_settled[0]?.id, id);
});

test("ufa approval：支持普通 worker 权限裁决，拒绝宿主机闸门自批", () => {
  let workerApprovalId = 0;
  let hostApprovalId = 0;
  const store = new Store(dbPath);
  try {
    workerApprovalId = createApproval(store, {
      taskId: 1,
      workerId: "opencode-1",
      action: "network:npm-install",
      why: "安装测试依赖",
    }).id;
    hostApprovalId = createApproval(store, {
      taskId: 1,
      workerId: "host",
      action: "host-shell",
      why: "执行宿主机命令",
    }).id;
  } finally {
    store.close();
  }

  const decided = ufaJson(["approval", "decide", String(workerApprovalId), "approved", "--by", "owner_test"]);
  assert.equal(decided.status, "approved");

  assert.throws(
    () => ufa(["approval", "decide", String(hostApprovalId), "approved", "--by", "owner_test"]),
    /宿主机闸门/,
  );
});

test("ufa memory 与 knowledge：增查改与失效归档闭环", () => {
  const m1 = ufaJson<{ id: number }>(["memory", "add", "--user", "u_demo", "--content", "项目周报每周五下午四点前对齐"]);
  assert.ok(m1.id > 0);

  const m2 = ufaJson<{ id: number; superseded: number }>([
    "memory", "add",
    "--user", "u_demo",
    "--content", "项目周报改为每周四下午五点前对齐",
    "--supersede", String(m1.id),
  ]);
  assert.equal(m2.superseded, m1.id);

  const validList = ufaJson<{ rows: any[] }>(["memory", "list", "--user", "u_demo"]);
  assert.equal(validList.rows.length, 1);
  assert.equal(validList.rows[0].id, m2.id);

  const k = ufaJson<{ id: number }>([
    "knowledge", "add",
    "--title", "本地管理台验证口径",
    "--body", "统一走 localhost:3738 根路径，不使用 127.0.0.1。",
    "--tags", "webapp,验收",
    "--object-id", "project:demo-proj",
  ]);
  const found = ufaJson<{ count: number; rows: any[] }>(["knowledge", "search", "--tag", "webapp"]);
  assert.equal(found.count, 1);
  assert.equal(found.rows[0].id, k.id);

  ufa(["knowledge", "archive", String(k.id)]);
  const afterArchive = ufaJson<{ count: number }>(["knowledge", "search", "--tag", "webapp"]);
  assert.equal(afterArchive.count, 0);
});

test("ufa chat unread/ack/send 与内置 UFA 在线开关：默认忽略群聊未读且支持直接同步", async () => {
  const store = new Store(dbPath);
  const cfg = loadConfig({
    dataDir: root,
    logDir: path.join(root, "logs"),
    runtimeDir: path.join(root, "runtime"),
    send: { confirmWaitMs: 0, confirmViaApi: false, pacing: { enabled: false } },
    api: { enabled: true, port: 0, host: "127.0.0.1" },
  });
  const log = new Logger(null, true);
  const hub = new Hub(store, cfg, log, EmojiTable.load(null, {}));
  const delivered: { chatId: string; text: string }[] = [];
  hub.addAdapter({
    platform: "feishu",
    async start() {},
    async stop() {},
    async sendText(chatId: string, text: string) {
      delivered.push({ chatId, text });
      return { msgId: `sent-${delivered.length}` };
    },
  });

  // 分别插入私聊未读、群聊未读与任务池未读（通过 --relay 保留未读）
  store.insertMessage({
    platform: "feishu",
    external_chat_id: "oc_priv_owner",
    pool_kind: "private",
    pool_title: "项目负责人私聊",
    msg_id: "m_priv_1",
    sender_id: "u_owner",
    sender_name: "owner_user",
    ts: Date.now() - 2000,
    text: "看一下订单校验单测跑到哪一步了",
    reply_to: null,
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    from_self: false,
  });
  store.insertMessage({
    platform: "feishu",
    external_chat_id: "oc_group_noise",
    pool_kind: "group",
    pool_title: "业务讨论群",
    msg_id: "m_grp_1",
    sender_id: "u_peer",
    sender_name: "peer_user",
    ts: Date.now() - 1000,
    text: "群里日常闲聊消息",
    reply_to: null,
    mentions: [],
    is_mention_me: false,
    media_type: "text",
    from_self: false,
  });

  const token = "t".repeat(24);
  const server = await startApiServer({ cfg, store, hub, log, token });
  const port = (server!.address() as AddressInfo).port;
  const apiUrl = `http://127.0.0.1:${port}`;

  try {
    // 1) 在线关闭与开启内置 UFA 接口校验
    const badRes = await fetch(`${apiUrl}/v1/scheduler/paused`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ paused: "yes" }),
    });
    assert.equal(badRes.status, 400);

    const pauseRes = await fetch(`${apiUrl}/v1/scheduler/paused`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(store.isPaused(), true);

    // 2) 创建一条带 --relay 的任务备注，制造任务池未读
    ufa(["task", "note", "1", "外部执行器已完成覆盖率复核", "--relay"]);

    // 3) chat unread 默认只返回 private + task，忽略 group 未读
    const unreadSnap = ufaJson<{ pool_count: number; pools: any[] }>(["chat", "unread"]);
    assert.equal(unreadSnap.pool_count, 2);
    const kinds = new Set(unreadSnap.pools.map((p) => p.kind));
    assert.deepEqual(kinds, new Set(["private", "task"]));

    // 4) 即使群聊仍有未读，chat send 也能直接向私聊发出进度同步且不吞群聊游标
    const privPool = unreadSnap.pools.find((p) => p.kind === "private")!;
    const sendOut = await ufaAsyncJson<{ pool_id: string; sent_parts: any[] }>([
      "chat", "send", privPool.alias,
      "--text", "结论：#1 已完成单测与覆盖率复核。",
      "--api-url", apiUrl,
      "--api-token", token,
    ]);
    assert.equal(sendOut.pool_id, "feishu:oc_priv_owner");
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /#1 已完成/);

    // 5) ack 推进私聊与任务池游标后，private+task 未读清零，而群聊未读保持原样未动
    ufa(["chat", "ack", "--all", "--kinds", "private,task"]);
    const afterAck = ufaJson<{ pool_count: number }>(["chat", "unread"]);
    assert.equal(afterAck.pool_count, 0);
    assert.equal(store.unreadCount("feishu:oc_group_noise"), 1, "群聊游标不应被误推进");
  } finally {
    server?.closeAllConnections?.();
    server?.close();
    store.close();
  }
});
