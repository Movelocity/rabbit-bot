import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createProfile, listProfiles, ProfileConflictError } from "../src/ops/profiles.ts";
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

test("listProfiles / createProfile：扫描并创建完整目录、config.json 与 bin/rb", () => {
  const rbHome = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ops-profiles-"));
  const env = { RABBIT_BOT_HOME: rbHome, RABBIT_BOT_PROFILE: "profile-A" };
  try {
    const a = createProfile({ name: "profile-A", apiPort: 3738, injectPort: 3737 }, env);
    assert.equal(a.profile.name, "profile-A");
    assert.equal(a.profile.apiPort, 3738);
    assert.equal(a.profile.hasBinRb, true);
    assert.equal(fs.existsSync(path.join(rbHome, "profile-A", "credentials")), true);
    assert.equal(fs.existsSync(path.join(rbHome, "profile-A", "runtime", "shared")), true);

    const b = createProfile({ name: "profile-B" }, env);
    assert.equal(b.profile.apiPort, 3748);
    assert.equal(b.profile.injectPort, 3747);

    const snap = listProfiles(env);
    assert.equal(snap.current, "profile-A");
    assert.equal(snap.profiles.length, 2);
    assert.equal(snap.profiles[0]?.current, true);
    assert.equal(snap.profiles[1]?.current, false);

    assert.throws(() => createProfile({ name: "profile-B" }, env), ProfileConflictError);
  } finally {
    fs.rmSync(rbHome, { recursive: true, force: true });
  }
});
