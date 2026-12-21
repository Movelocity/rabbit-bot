import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { denyReason } from "../src/core/host-read-policy.ts";
import { classify } from "../src/core/cmd-rules.ts";

test("loadConfig：启用 RABBIT_BOT_PROFILE 时隔离 runtime/data/logs、读取 profile config.json 并派生容器名", () => {
  const rbHome = fs.mkdtempSync(path.join(os.tmpdir(), "rb-profiles-"));
  const pDir = path.join(rbHome, "profile-A");
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, "config.json"), JSON.stringify({
    api: { port: 3748 },
    inject: { port: 3747 },
  }));

  const prevProfile = process.env.RABBIT_BOT_PROFILE;
  const prevHome = process.env.RABBIT_BOT_HOME;
  const prevRuntime = process.env.RABBIT_BOT_RUNTIME;
  try {
    process.env.RABBIT_BOT_PROFILE = "profile-A";
    process.env.RABBIT_BOT_HOME = rbHome;
    delete process.env.RABBIT_BOT_RUNTIME;

    const cfg = loadConfig();
    assert.equal(cfg.runtimeDir, path.join(pDir, "runtime"));
    assert.equal(cfg.dataDir, path.join(pDir, "data"));
    assert.equal(cfg.logDir, path.join(pDir, "logs"));
    assert.equal(cfg.api.port, 3748);
    assert.equal(cfg.inject.port, 3747);
    assert.equal(cfg.exec.shell.container, "rabbit-bot-profile-A-sbx");
  } finally {
    if (prevProfile === undefined) delete process.env.RABBIT_BOT_PROFILE;
    else process.env.RABBIT_BOT_PROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.RABBIT_BOT_HOME;
    else process.env.RABBIT_BOT_HOME = prevHome;
    if (prevRuntime === undefined) delete process.env.RABBIT_BOT_RUNTIME;
    else process.env.RABBIT_BOT_RUNTIME = prevRuntime;
    fs.rmSync(rbHome, { recursive: true, force: true });
  }
});

test("安全规则：拦截 ~/.rabbit-bot/<profile>/credentials/ 下的凭据读取", () => {
  const home = "/Users/tester";
  const credFile = path.join(home, ".rabbit-bot", "profile-A", "credentials", "env");
  assert.equal(denyReason(credFile, home), "本 bot 的凭据文件");

  const cmd = classify(`cat ${credFile}`, { cwd: "/work", home, writableRoots: ["/work"], readRoots: [] });
  assert.equal(cmd.verdict, "deny");
});
