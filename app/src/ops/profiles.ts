/** 多 profile 管理：扫描、创建 ~/.rabbit-bot/<profile>/ 目录与 bin/rb，并按需拉起 pm2。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { APP_ROOT } from "../config.ts";
import { expandHome, profileName } from "../core/platform.ts";

export interface ProfileEntry {
  name: string;
  dir: string;
  apiPort: number;
  injectPort: number;
  hasCredentials: boolean;
  hasBinRb: boolean;
  running: boolean;
  pid: number | null;
  agentName: string | null;
  current: boolean;
}

export interface ProfileTemplate {
  id: string;
  name: string;
  summary: string;
  defaultProfileName?: string;
  config?: Record<string, unknown>;
}

export interface ProfilesSnapshot {
  current: string | null;
  root: string;
  profiles: ProfileEntry[];
  templates: ProfileTemplate[];
}

export interface CreateProfileInput {
  name: string;
  template?: string;
  apiPort?: number;
  injectPort?: number;
  start?: boolean;
}

export interface CreateProfileResult {
  profile: ProfileEntry;
  template: string | null;
  started: boolean;
  startMessage: string;
}

export const PROFILE_TEMPLATES_DIR = path.resolve(APP_ROOT, "templates", "profiles");

export function listProfileTemplates(dir = PROFILE_TEMPLATES_DIR): ProfileTemplate[] {
  if (!fs.existsSync(dir)) return [];
  const order = new Map([["pm", 0], ["companion", 1], ["screenwriter", 2]]);
  const out: ProfileTemplate[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const metaFile = path.join(dir, ent.name, "template.json");
    if (!fs.existsSync(metaFile)) continue;
    const meta = readJsonSafe(metaFile);
    const id = String(meta.id ?? ent.name).trim();
    const name = String(meta.name ?? id).trim();
    if (!id || !name) continue;
    out.push({
      id,
      name,
      summary: String(meta.summary ?? "").trim(),
      ...(typeof meta.defaultProfileName === "string" && meta.defaultProfileName.trim()
        ? { defaultProfileName: meta.defaultProfileName.trim() }
        : {}),
      ...(meta.config && typeof meta.config === "object" && !Array.isArray(meta.config)
        ? { config: meta.config as Record<string, unknown> }
        : {}),
    });
  }
  out.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99) || a.id.localeCompare(b.id));
  return out;
}

function copyTemplateFiles(templateDir: string, runtimeDir: string): void {
  for (const name of ["persona.md", "memory.md"]) {
    const src = path.join(templateDir, name);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.copyFileSync(src, path.join(runtimeDir, name));
    }
  }
  const promptSrc = path.join(templateDir, "prompt");
  if (fs.existsSync(promptSrc) && fs.statSync(promptSrc).isDirectory()) {
    const promptDst = path.join(runtimeDir, "prompt");
    fs.mkdirSync(promptDst, { recursive: true });
    for (const ent of fs.readdirSync(promptSrc, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith(".md")) {
        fs.copyFileSync(path.join(promptSrc, ent.name), path.join(promptDst, ent.name));
      }
    }
  }
}

export function profilesRoot(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const raw = String(env.RABBIT_BOT_HOME ?? "").trim();
  return raw ? path.resolve(expandHome(raw, home)) : path.join(home, ".rabbit-bot");
}

function readJsonSafe(file: string): Record<string, any> {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readRunningPid(dataDir: string): number | null {
  try {
    const raw = fs.readFileSync(path.join(dataDir, "run", "main.pid"), "utf8");
    const pid = Number(JSON.parse(raw)?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export function renderBinRb(name: string, appDir = APP_ROOT): string {
  return `#!/usr/bin/env bash
set -euo pipefail
export RABBIT_BOT_PROFILE="${name}"
APP_DIR="${appDir}"
PM2_NAME="rabbit-bot-${name}"
[ -x "$HOME/.local/node22/bin/node" ] && export PATH="$HOME/.local/node22/bin:$PATH"

CMD="\${1:-help}"
shift || true

case "$CMD" in
  inject)
    exec "$APP_DIR/scripts/inject.sh" "$@"
    ;;
  doctor)
    exec "$APP_DIR/scripts/doctor.sh" "$@"
    ;;
  fg)
    exec "$APP_DIR/scripts/run.sh" fg
    ;;
  start)
    cd "$APP_DIR" && exec pm2 start ecosystem.config.cjs --update-env
    ;;
  restart)
    exec pm2 restart "$PM2_NAME"
    ;;
  stop)
    exec pm2 stop "$PM2_NAME"
    ;;
  logs)
    exec pm2 logs "$PM2_NAME" "$@"
    ;;
  status|pause|resume|fresh|usage|wakes|plans|handoffs|identities|link|models)
    cd "$APP_DIR" && exec node dist/ctl.js "$CMD" "$@"
    ;;
  *)
    echo "用法: rb <status|pause|resume|fresh|usage|wakes|plans|handoffs|identities|link|models|inject|doctor|fg|start|restart|stop|logs>" >&2
    exit 64
    ;;
esac
`;
}

export function listProfiles(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): ProfilesSnapshot {
  const root = profilesRoot(env, home);
  const current = profileName(env) || null;
  const profiles: ProfileEntry[] = [];
  if (fs.existsSync(root)) {
    const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const dir = path.join(root, ent.name);
      const cfg = readJsonSafe(path.join(dir, "config.json"));
      const apiPort = Number(cfg.api?.port ?? 3738);
      const injectPort = Number(cfg.inject?.port ?? 3737);
      const dataDir = cfg.dataDir ? path.resolve(APP_ROOT, expandHome(String(cfg.dataDir), home)) : path.join(dir, "data");
      const pid = readRunningPid(dataDir);
      profiles.push({
        name: ent.name,
        dir,
        apiPort: Number.isFinite(apiPort) ? apiPort : 3738,
        injectPort: Number.isFinite(injectPort) ? injectPort : 3737,
        hasCredentials: fs.existsSync(path.join(dir, "credentials", "env")),
        hasBinRb: fs.existsSync(path.join(dir, "bin", "rb")),
        running: pid !== null,
        pid,
        agentName: typeof cfg.agent?.name === "string" && cfg.agent.name.trim() ? cfg.agent.name.trim() : null,
        current: ent.name === current,
      });
    }
  }
  return { current, root, profiles, templates: listProfileTemplates() };
}

function nextAvailablePorts(existing: ProfileEntry[]): { apiPort: number; injectPort: number } {
  const used = new Set<number>();
  for (const p of existing) {
    used.add(p.apiPort);
    used.add(p.injectPort);
  }
  let apiPort = 3738;
  while (used.has(apiPort) || used.has(apiPort - 1)) apiPort += 10;
  return { apiPort, injectPort: apiPort - 1 };
}

export class ProfileConflictError extends Error {}

export function createProfile(
  input: CreateProfileInput,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  templatesDir = PROFILE_TEMPLATES_DIR,
): CreateProfileResult {
  const name = profileName({ RABBIT_BOT_PROFILE: input.name });
  if (!name) throw new Error("profile 名称不能为空");
  const templateId = String(input.template ?? "").trim();
  const matchedTemplate = templateId
    ? listProfileTemplates(templatesDir).find((t) => t.id === templateId)
    : undefined;
  if (templateId && !matchedTemplate) {
    throw new Error(`未知的 profile 模板：${templateId}`);
  }
  const snap = listProfiles(env, home);
  const dir = path.join(snap.root, name);
  if (fs.existsSync(dir)) {
    throw new ProfileConflictError(`profile "${name}" 已存在：${dir}`);
  }

  const suggested = nextAvailablePorts(snap.profiles);
  const apiPort = input.apiPort !== undefined ? Number(input.apiPort) : suggested.apiPort;
  const injectPort = input.injectPort !== undefined ? Number(input.injectPort) : apiPort - 1;
  for (const [label, port] of [["apiPort", apiPort], ["injectPort", injectPort]] as const) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`${label} 必须是 1024–65535 的整数`);
    }
  }
  if (apiPort === injectPort) throw new Error("apiPort 和 injectPort 不能相同");

  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(path.join(dir, "credentials"), { recursive: true });
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  fs.mkdirSync(path.join(runtimeDir, "shared"), { recursive: true });
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });

  const safeContainer = `rabbit-bot-${name.replace(/[^A-Za-z0-9_.-]/g, "-")}-sbx`;
  const baseConfig: Record<string, unknown> = {
    ...(matchedTemplate?.config ?? {}),
    inject: { port: injectPort },
    api: { port: apiPort },
    adapters: { feishu: { enabled: false } },
    exec: { shell: { container: safeContainer } },
  };
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify(baseConfig, null, 2) + "\n",
    "utf8",
  );

  if (matchedTemplate) {
    copyTemplateFiles(path.join(templatesDir, matchedTemplate.id), runtimeDir);
  }

  const rbPath = path.join(dir, "bin", "rb");
  fs.writeFileSync(rbPath, renderBinRb(name), { mode: 0o755 });

  let started = false;
  let startMessage = `已创建，可执行 ${rbPath} start 启动`;
  if (input.start) {
    const r = spawnSync("pm2", ["start", "ecosystem.config.cjs", "--update-env"], {
      cwd: APP_ROOT,
      env: { ...process.env, ...env, RABBIT_BOT_PROFILE: name },
      encoding: "utf8",
      timeout: 15000,
    });
    if (r.status === 0) {
      started = true;
      startMessage = `已通过 pm2 启动（rabbit-bot-${name}）`;
    } else {
      startMessage = `目录已创建，但 pm2 启动失败：${(r.stderr || r.stdout || "未知错误").trim()}`;
    }
  }

  const after = listProfiles(env, home).profiles.find((p) => p.name === name)!;
  return { profile: after, template: matchedTemplate?.id ?? null, started, startMessage };
}
