/** 项目定期整理检查：工作日 20:00 时间窗、文档体量与任务跨度判定、冷却/水位去重、日程池系统消息与 API。 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import { FakeClock } from "../src/core/clock.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { ensureSchedulePool } from "../src/core/schedules.ts";
import { createTask, updateTask } from "../src/core/tasks.ts";
import { Logger } from "../src/core/logger.ts";
import { startApiServer } from "../src/api.ts";
import {
  DEFAULT_PROJECT_HYGIENE_SETTINGS,
  parseHygieneWatermarkTaskId,
  projectHygieneDue,
  runProjectHygieneScan,
  saveProjectHygieneSettings,
  scanProjectHygiene,
} from "../src/ops/project-hygiene.ts";
import type { ExecutorInfo } from "../src/ops/executors.ts";
import type { Wake } from "../src/types.ts";

function mkEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-hygiene-"));
  const runtimeDir = path.join(dir, "runtime");
  const cfg = loadConfig({
    dataDir: path.join(dir, "data"),
    logDir: path.join(dir, "logs"),
    runtimeDir,
    exec: { dir: runtimeDir, sharedSkillsDir: "" },
    api: { enabled: true, port: 0, host: "127.0.0.1" },
  });
  const store = new Store(path.join(dir, "test.db"));
  fs.mkdirSync(path.join(runtimeDir, "shared", "projects"), { recursive: true });
  return { dir, runtimeDir, cfg, store };
}

function writeProjFile(runtimeDir: string, slug: string, file: string, content: string, mtimeMs?: number) {
  const p = path.join(runtimeDir, "shared", "projects", slug, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
  if (mtimeMs !== undefined) {
    const t = new Date(mtimeMs);
    fs.utimesSync(p, t, t);
  }
}

function seedMapProjects(store: Store, list: Array<{ slug: string; name?: string }>) {
  store.replaceBusinessMap({
    version: 1,
    types: [{ id: "project", name: "项目", description: "" }],
    objects: list.map((x) => ({
      id: `project:${x.slug}`, type: "project", name: x.name ?? x.slug, description: "",
      aliases: [], tags: [],
    })),
    relations: [],
    edges: [],
    actions: [],
    terms: [],
  });
}

const FAKE_EXECUTORS: ExecutorInfo[] = [
  { name: "opencode", bin: "/usr/bin/opencode", available: true, version: "1.0", error: "" },
  { name: "mimo", bin: "/usr/bin/mimo", available: true, version: "1.0", error: "" },
  { name: "codex", bin: "/usr/bin/codex", available: true, version: "1.0", error: "" },
  { name: "claude", bin: "/usr/bin/claude", available: true, version: "1.0", error: "" },
  { name: "agy", bin: "/usr/bin/agy", available: true, version: "1.0", error: "" },
];

test("projectHygieneDue：默认关闭；手动开启后仅在工作日 20:00 时间窗内且当日未扫描时触发", () => {
  const empty = { lastScanDay: "" };
  assert.equal(DEFAULT_PROJECT_HYGIENE_SETTINGS.enabled, false);
  assert.equal(
    projectHygieneDue(DEFAULT_PROJECT_HYGIENE_SETTINGS, empty, Date.parse("2026-12-10T20:00:00+08:00"), "Asia/Shanghai"),
    false,
  );

  const s = { ...DEFAULT_PROJECT_HYGIENE_SETTINGS, enabled: true };

  // 2026-12-10 周四 19:59 -> 未到点
  assert.equal(projectHygieneDue(s, empty, Date.parse("2026-12-10T19:59:00+08:00"), "Asia/Shanghai"), false);
  // 2026-12-10 周四 20:00 -> 到点
  assert.equal(projectHygieneDue(s, empty, Date.parse("2026-12-10T20:00:00+08:00"), "Asia/Shanghai"), true);
  // 2026-12-10 周四 21:59 -> 仍在 120 分钟补扫窗口内
  assert.equal(projectHygieneDue(s, empty, Date.parse("2026-12-10T21:59:00+08:00"), "Asia/Shanghai"), true);
  // 2026-12-10 周四 22:00 -> 超出窗口
  assert.equal(projectHygieneDue(s, empty, Date.parse("2026-12-10T22:00:00+08:00"), "Asia/Shanghai"), false);
  // 当天已扫过不再重复触发
  assert.equal(
    projectHygieneDue(s, { lastScanDay: "2026-12-10" }, Date.parse("2026-12-10T20:30:00+08:00"), "Asia/Shanghai"),
    false,
  );
  // 2026-12-12 周六 20:00 -> 非工作日不触发；关掉 workdaysOnly 后触发
  assert.equal(projectHygieneDue(s, empty, Date.parse("2026-12-12T20:00:00+08:00"), "Asia/Shanghai"), false);
  assert.equal(
    projectHygieneDue({ ...s, workdaysOnly: false }, empty, Date.parse("2026-12-12T20:00:00+08:00"), "Asia/Shanghai"),
    true,
  );
});

test("parseHygieneWatermarkTaskId：解析 history.md 中的最大整理任务水位", () => {
  assert.equal(parseHygieneWatermarkTaskId("普通正文"), null);
  assert.equal(
    parseHygieneWatermarkTaskId("# history\n<!-- project-hygiene: max_task_id=42 at=2026-12-10 -->\n"),
    42,
  );
  assert.equal(
    parseHygieneWatermarkTaskId("<!-- project-hygiene: last_task_id=10 -->\n<!-- project-hygiene: max_task_id=88 -->"),
    88,
  );
});

test("scanProjectHygiene：识别文档膨胀、任务跨度、水位过滤与进行中任务抑制", () => {
  const { dir, runtimeDir, cfg, store } = mkEnv();
  seedMapProjects(store, [
    { slug: "alpha", name: "Alpha项目" },
    { slug: "beta", name: "Beta项目" },
    { slug: "gamma", name: "Gamma项目" },
  ]);
  const now = Date.parse("2026-12-10T20:05:00+08:00");

  // alpha：已整理过（plan 3KB，history 水位 25，之后只有 2 条新任务）→ 不触发
  writeProjFile(runtimeDir, "alpha", "plan.md", "# Alpha\n" + "x".repeat(3000));
  writeProjFile(runtimeDir, "alpha", "context.md", "# Alpha ctx\n" + "y".repeat(2000));
  writeProjFile(runtimeDir, "alpha", "history.md", "# history\n<!-- project-hygiene: max_task_id=25 at=2026-12-10 -->\n");
  for (let i = 1; i <= 27; i++) {
    const t = createTask(store, {
      userId: "u1", poolId: "feishu:c1", work_dir: dir, goal: `alpha task ${i}`,
      context: { objects: ["project:alpha"] }, status: "done",
      start_at: now - (30 - i) * 86_400_000,
    });
    store.db.prepare("UPDATE tasks SET created_at=?, updated_at=? WHERE id=?").run(
      now - (30 - i) * 86_400_000, now - (30 - i) * 86_400_000, t.id,
    );
  }

  // beta：plan.md 超过 6KB 且有 22 条跨越 18 天的未整理任务 → 触发
  writeProjFile(runtimeDir, "beta", "plan.md", "# Beta\n" + "b".repeat(7000));
  writeProjFile(runtimeDir, "beta", "context.md", "# Beta ctx\nok\n");
  for (let i = 1; i <= 22; i++) {
    const ts = now - (19 - Math.floor((i * 18) / 22)) * 86_400_000;
    const t = createTask(store, {
      userId: "u1", poolId: "feishu:c1", work_dir: dir, goal: `beta task ${i}`,
      context: { objects: ["project:beta"] }, status: "done", start_at: ts,
    });
    store.db.prepare("UPDATE tasks SET created_at=?, updated_at=? WHERE id=?").run(ts, ts, t.id);
  }

  // gamma：文档很小，但已经存在一个待审批的整理任务 → 抑制提醒
  writeProjFile(runtimeDir, "gamma", "plan.md", "# Gamma\n" + "g".repeat(8000));
  createTask(store, {
    userId: "u1", poolId: "schedule:schedule", work_dir: runtimeDir,
    name: "#整理-gamma项目数据", goal: "使用 project-hygiene 整理 gamma 文档",
    context: { objects: ["project:gamma"] }, status: "pending_approval",
  });

  // delta：不在业务地图里，但 plan.md 行数超过 80 行 → 照样触发，并标注无地图对象
  writeProjFile(runtimeDir, "delta", "plan.md", Array.from({ length: 85 }, (_, i) => `- item ${i}`).join("\n"));

  const report = scanProjectHygiene(store, cfg, undefined, now, undefined, { executors: FAKE_EXECUTORS });
  const bySlug = new Map(report.projects.map((p) => [p.slug, p]));

  assert.equal(bySlug.get("alpha")?.triggered, false);
  assert.equal(bySlug.get("alpha")?.unorganizedTaskCount, 2);

  assert.equal(bySlug.get("beta")?.triggered, true);
  assert.equal(bySlug.get("beta")?.notify, true);
  assert.equal(bySlug.get("beta")?.hasMapObject, true);
  assert.ok(bySlug.get("beta")?.reasons.some((r) => r.includes("plan.md")));
  assert.ok(bySlug.get("beta")?.reasons.some((r) => r.includes("未整理任务 22 条")));

  assert.equal(bySlug.get("gamma")?.triggered, true);
  assert.equal(bySlug.get("gamma")?.suppressed, "active-task");
  assert.equal(bySlug.get("gamma")?.notify, false);

  assert.equal(bySlug.get("delta")?.triggered, true);
  assert.equal(bySlug.get("delta")?.hasMapObject, false);
  assert.deepEqual(
    report.notifyProjects.map((p) => p.slug).sort(),
    ["beta", "delta"],
  );
  assert.equal(report.recommendedWorker.executor, "agy");
  assert.equal(report.recommendedWorker.model, "gemini-4-hydrogen-high");
});

test("Scheduler + runProjectHygieneScan：未开启时不触发；开启后工作日 20:00 写日程池系统消息、推荐高质量 worker，并遵守冷却期", () => {
  const { runtimeDir, cfg, store } = mkEnv();
  seedMapProjects(store, [{ slug: "zeta", name: "Zeta" }]);
  writeProjFile(runtimeDir, "zeta", "plan.md", "# Zeta\n" + "z".repeat(8000));

  // 默认关闭时不触发
  const disabledRes = runProjectHygieneScan(store, cfg, {
    now: Date.parse("2026-12-10T20:00:10+08:00"),
    executors: FAKE_EXECUTORS,
  });
  assert.equal(disabledRes.ran, false);
  assert.equal(disabledRes.notified, false);

  saveProjectHygieneSettings(cfg, { ...DEFAULT_PROJECT_HYGIENE_SETTINGS, enabled: true });

  const t0 = Date.parse("2026-12-10T19:59:50+08:00"); // 周四 19:59:50
  const clock = new FakeClock(t0);
  const wakes: Wake[] = [];
  const schedPoolId = ensureSchedulePool(store);

  const scheduler = new Scheduler({
    tickMs: 180_000,
    activeTickMs: 60_000,
    activeWindowMs: 600_000,
    debounceMs: 5_000,
    debounceMaxWaitMs: 20_000,
    scheduleTickMs: 20_000,
  }, {
    clock,
    queue: { enqueue: (w) => { wakes.push(w); return "queued"; } },
    isPaused: () => false,
    poolsWithUnread: () => store.poolsWithUnread(),
    dueSchedules: (now) => store.dueSchedules(now),
    onScheduleTick: (now) => runProjectHygieneScan(store, cfg, { now, executors: FAKE_EXECUTORS }).notified,
    schedulePoolId: schedPoolId,
    log: () => {},
    warn: () => {},
  });
  scheduler.start();

  // 推进 20 秒 -> 20:00:10，命中窗口
  clock.advance(20_000);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].type, "schedule");
  assert.deepEqual([...wakes[0].pools], [schedPoolId]);

  const unread = store.unread(schedPoolId, 10);
  assert.equal(unread.length, 1);
  assert.equal(unread[0].sender_id, "system");
  assert.match(unread[0].text, /skills\/project-hygiene\/SKILL\.md/);
  assert.match(unread[0].text, /task.*action=create/);
  assert.match(unread[0].text, /executor="agy"/);
  assert.match(unread[0].text, /zeta/);

  // 同一天后续 tick 不重复写入
  clock.advance(20_000);
  assert.equal(store.unread(schedPoolId, 10).length, 1);
  assert.equal(wakes.length, 1);

  // 第二天（周五 20:00）因 7 天冷却期且无新增长，不重复提醒
  const nextDay = runProjectHygieneScan(store, cfg, {
    now: Date.parse("2026-12-11T20:00:10+08:00"),
    executors: FAKE_EXECUTORS,
  });
  assert.equal(nextDay.ran, true);
  assert.equal(nextDay.notified, false);

  // 若文档又明显暴涨 +3KB，即使在冷却期内也提前再次提醒
  writeProjFile(runtimeDir, "zeta", "plan.md", "# Zeta\n" + "z".repeat(11500));
  const grew = runProjectHygieneScan(store, cfg, {
    now: Date.parse("2026-12-14T20:00:10+08:00"), // 周一
    executors: FAKE_EXECUTORS,
  });
  assert.equal(grew.notified, true);
  assert.equal(store.unread(schedPoolId, 10).length, 2);

  scheduler.stop();
  store.close();
});

test("REST API /v1/project-hygiene 与 /scan：查询、修改设置与手动触发", async () => {
  const { runtimeDir, cfg, store } = mkEnv();
  writeProjFile(runtimeDir, "demo", "plan.md", "# Demo\n" + "d".repeat(7500));
  saveProjectHygieneSettings(cfg, {
    ...DEFAULT_PROJECT_HYGIENE_SETTINGS,
    recommendedExecutor: "claude",
  });

  let scheduleWakeCount = 0;
  const token = "k".repeat(32);
  const server = await startApiServer({
    cfg,
    store,
    log: new Logger(null, true),
    token,
    enqueueSchedule: () => { scheduleWakeCount++; },
  });
  assert.ok(server);
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  try {
    const r1 = await fetch(`${base}/v1/project-hygiene`, { headers: auth });
    assert.equal(r1.status, 200);
    const d1 = (await r1.json()) as any;
    assert.equal(d1.data.settings.recommendedExecutor, "claude");
    assert.equal(d1.data.report.notifyProjects[0].slug, "demo");

    // dryRun 仅预检，不发消息也不唤醒
    const r2 = await fetch(`${base}/v1/project-hygiene/scan`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(r2.status, 200);
    const d2 = (await r2.json()) as any;
    assert.equal(d2.data.notified, false);
    assert.equal(scheduleWakeCount, 0);

    // 真实触发 -> 写日程池系统消息 + 触发 schedule 唤醒
    const r3 = await fetch(`${base}/v1/project-hygiene/scan`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(r3.status, 200);
    const d3 = (await r3.json()) as any;
    assert.equal(d3.data.notified, true);
    assert.equal(scheduleWakeCount, 1);

    const schedUnread = store.unread(ensureSchedulePool(store), 10);
    assert.equal(schedUnread.length, 1);
    assert.match(schedUnread[0].text, /executor="claude"/);

    // PUT 修改阈值
    const r4 = await fetch(`${base}/v1/project-hygiene`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ ...d1.data.settings, planMaxBytes: 16384 }),
    });
    assert.equal(r4.status, 200);
    const d4 = (await r4.json()) as any;
    assert.equal(d4.data.settings.planMaxBytes, 16384);
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
    store.close();
  }
});

test("scanProjectHygiene + runProjectHygieneScan：主 Agent 工作记忆 memory.md 膨胀检测、冷却与日程提醒", () => {
  const { runtimeDir, cfg, store } = mkEnv();
  saveProjectHygieneSettings(cfg, { ...DEFAULT_PROJECT_HYGIENE_SETTINGS, enabled: true });

  // 写入超过 4000 字的工作记忆
  fs.writeFileSync(path.join(runtimeDir, "memory.md"), "## 约定\n- " + "记".repeat(4500) + "\n", "utf8");

  const t1 = Date.parse("2026-12-10T20:05:00+08:00");
  const r1 = runProjectHygieneScan(store, cfg, { now: t1, executors: FAKE_EXECUTORS });
  assert.equal(r1.notified, true);
  assert.equal(r1.report?.workingMemory.triggered, true);
  assert.equal(r1.report?.workingMemory.truncated, true);
  assert.equal(r1.report?.workingMemory.notify, true);
  assert.match(r1.messageText ?? "", /memory\.md/);
  assert.match(r1.messageText ?? "", /4000 字/);

  // 冷却期内只多 200 字 -> 不再触发
  fs.writeFileSync(path.join(runtimeDir, "memory.md"), "## 约定\n- " + "记".repeat(4700) + "\n", "utf8");
  const r2 = runProjectHygieneScan(store, cfg, {
    now: Date.parse("2026-12-11T20:05:00+08:00"),
    executors: FAKE_EXECUTORS,
  });
  assert.equal(r2.notified, false);
  assert.equal(r2.report?.workingMemory.suppressed, "cooldown");

  // 冷却期内暴涨 +1500 字 -> 提前突破冷却再次触发
  fs.writeFileSync(path.join(runtimeDir, "memory.md"), "## 约定\n- " + "记".repeat(6000) + "\n", "utf8");
  const r3 = runProjectHygieneScan(store, cfg, {
    now: Date.parse("2026-12-14T20:05:00+08:00"),
    executors: FAKE_EXECUTORS,
  });
  assert.equal(r3.notified, true);

  // 如果已经建了工作记忆整理任务（pending_approval）-> 抑制提醒
  createTask(store, {
    userId: "u1",
    poolId: "schedule:schedule",
    work_dir: runtimeDir,
    name: "#整理-工作记忆memory",
    goal: "清理 memory.md 并分流到项目文档",
    files: ["memory.md"],
    status: "pending_approval",
  });
  const r4 = runProjectHygieneScan(store, cfg, {
    now: Date.parse("2026-12-14T20:10:00+08:00"),
    force: true,
    executors: FAKE_EXECUTORS,
  });
  assert.equal(r4.notified, false);
  assert.equal(r4.report?.workingMemory.suppressed, "active-task");
  store.close();
});

