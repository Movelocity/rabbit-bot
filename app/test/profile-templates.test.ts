import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createProfile, listProfileTemplates } from "../src/ops/profiles.ts";

test("built-in profile templates include pm, companion, and screenwriter", () => {
  const templates = listProfileTemplates();
  assert.deepEqual(
    templates.map((t) => t.id),
    ["pm", "companion", "screenwriter"],
  );
  assert.equal(templates[0].name, "产品经理");
  assert.equal(templates[1].name, "陪聊助理");
  assert.equal(templates[2].name, "创作编剧");
});

test("createProfile applies selected template config and runtime files", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rb-tpl-home-"));
  const root = path.join(home, ".rabbit-bot");
  const env = { RABBIT_BOT_HOME: root };
  try {
    const res = createProfile({ name: "profile-B", template: "companion", start: false }, env, home);
    assert.equal(res.template, "companion");
    assert.equal(res.profile.agentName, "陪聊助理");
    const cfg = JSON.parse(fs.readFileSync(path.join(res.profile.dir, "config.json"), "utf8"));
    assert.equal(cfg.agent?.name, "陪聊助理");
    assert.equal(cfg.topics?.enabled, true);
    assert.equal(cfg.adapters?.feishu?.enabled, false);
    assert.ok(fs.existsSync(path.join(res.profile.dir, "runtime", "persona.md")));
    assert.ok(fs.existsSync(path.join(res.profile.dir, "runtime", "memory.md")));
    const persona = fs.readFileSync(path.join(res.profile.dir, "runtime", "persona.md"), "utf8");
    assert.match(persona, /陪聊助理/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("createProfile rejects unknown template id", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rb-tpl-bad-"));
  const env = { RABBIT_BOT_HOME: path.join(home, ".rabbit-bot") };
  try {
    assert.throws(
      () => createProfile({ name: "profile-Z", template: "nope", start: false }, env, home),
      /未知的 profile 模板/,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
