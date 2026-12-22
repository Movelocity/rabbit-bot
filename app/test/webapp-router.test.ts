import test from "node:test";
import assert from "node:assert/strict";
import {
  formatRoute,
  parseRoute,
  sameRoute,
  type Route,
} from "../webapp/src/lib/router.ts";

test("默认视图与非法降级", () => {
  assert.deepEqual(parseRoute(""), { tab: "overview" });
  assert.deepEqual(parseRoute("?tab=nope"), { tab: "overview" });
  assert.deepEqual(parseRoute("?tab=chat"), { tab: "chat" });

  assert.deepEqual(parseRoute("?tab=work"), { tab: "work", view: "tasks" });
  assert.deepEqual(parseRoute("?tab=work&view=nope"), { tab: "work", view: "tasks" });

  assert.deepEqual(parseRoute("?tab=obs"), { tab: "obs", view: "usage" });
  assert.deepEqual(parseRoute("?tab=obs&view=logs"), { tab: "obs", view: "logs" });
  assert.deepEqual(parseRoute("?tab=obs&view=nope"), { tab: "obs", view: "usage" });

  assert.deepEqual(parseRoute("?tab=settings"), { tab: "settings", view: "models" });
  assert.deepEqual(parseRoute("?tab=settings&view=nope"), { tab: "settings", view: "models" });
  assert.deepEqual(parseRoute("?tab=settings&view=bots&bot=feishu"), {
    tab: "settings",
    view: "bots",
    bot: "feishu",
  });
  assert.deepEqual(parseRoute("?tab=settings&view=approvals&id=7"), {
    tab: "settings",
    view: "approvals",
    id: 7,
  });
});

test("旧链接兼容映射", () => {
  assert.deepEqual(parseRoute("?tab=manage"), { tab: "obs", view: "usage" });
  assert.deepEqual(parseRoute("?tab=manage&view=llm-logs"), { tab: "obs", view: "logs" });
  assert.deepEqual(parseRoute("?tab=manage&view=feishu"), {
    tab: "settings",
    view: "bots",
    bot: "feishu",
  });
  assert.deepEqual(parseRoute("?tab=approvals"), { tab: "settings", view: "approvals" });
  assert.deepEqual(parseRoute("?tab=approvals&view=reads"), { tab: "settings", view: "reads" });
  assert.deepEqual(parseRoute("?tab=memories"), { tab: "settings", view: "memories" });
  assert.deepEqual(parseRoute("?tab=memories&view=graph"), { tab: "settings", view: "graph" });
  assert.deepEqual(parseRoute("?tab=business"), { tab: "settings", view: "graph" });
});

test("work 的 outputs / issues / project 约束", () => {
  assert.deepEqual(parseRoute("?tab=work&view=outputs&task=5"), {
    tab: "work",
    view: "outputs",
  });
  assert.deepEqual(parseRoute("?tab=work&view=outputs&path=tasks/12/report.md"), {
    tab: "work",
    view: "outputs",
    path: "tasks/12/report.md",
  });
  assert.deepEqual(parseRoute("?tab=work&view=issues&task=5"), {
    tab: "work",
    view: "issues",
  });
  assert.deepEqual(parseRoute("?tab=work&view=issues&path=2026-12-10-demo.md"), {
    tab: "work",
    view: "issues",
    path: "2026-12-10-demo.md",
  });
  assert.deepEqual(parseRoute("?tab=issues&path=a.md"), {
    tab: "work",
    view: "issues",
    path: "a.md",
  });
  assert.deepEqual(parseRoute("?tab=work&view=project"), {
    tab: "work",
    view: "tasks",
  });
  assert.deepEqual(parseRoute("?tab=work&view=project&slug=foo&task=3"), {
    tab: "work",
    view: "project",
    slug: "foo",
    task: 3,
  });
});

test("formatRoute 与 sameRoute 往返一致", () => {
  const cases: Route[] = [
    { tab: "overview" },
    { tab: "chat" },
    { tab: "work", view: "tasks", task: 12 },
    { tab: "work", view: "issues", path: "2026-12-10-demo.md" },
    { tab: "obs", view: "logs" },
    { tab: "settings", view: "models" },
    { tab: "settings", view: "bots", bot: "feishu" },
    { tab: "settings", view: "approvals", id: 9 },
  ];
  for (const r of cases) {
    assert.ok(sameRoute(parseRoute(formatRoute(r)), r));
  }
});

test("companion 设置页支持直接访问和刷新", () => {
  const url = "?tab=settings&view=companion";
  const route = parseRoute(url);
  assert.deepEqual(route, {tab:"settings",view:"companion"});
  assert.equal(formatRoute(route),url);
});
