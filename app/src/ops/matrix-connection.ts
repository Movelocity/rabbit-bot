import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import type { Logger } from "../core/logger.ts";
import { MatrixAdapter } from "../adapters/matrix.ts";
import { filesDir, mediaInboxDir } from "../core/runtime.ts";

type Credentials = { homeserver: string; userId: string; accessToken: string };
const file = (cfg: Config) => path.join(cfg.dataDir, "secrets", "matrix.json");

export function matrixCredentials(cfg: Config) {
  const { homeserver, userId, enabled } = cfg.adapters.matrix;
  if (fs.existsSync(file(cfg))) {
    try {
      const stored = JSON.parse(fs.readFileSync(file(cfg), "utf8"));
      const credentials = parseMatrix({
        homeserver: stored.homeserver, user_id: stored.userId, access_token: stored.accessToken,
      });
      return { ...credentials, enabled: true, source: "runtime" } as const;
    } catch {
      // 损坏时不自动切换到另一个账号，仍允许管理台重新配置或清除。
      return { homeserver, userId: "", accessToken: "", enabled: false, source: "runtime" } as const;
    }
  }
  const accessToken = process.env.MATRIX_TOKEN?.trim() || "";
  return { homeserver, userId, enabled, accessToken, source: accessToken ? "env" : "none" } as const;
}

export function saveMatrix(cfg: Config, creds: Credentials) {
  const target = file(cfg);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target + ".tmp", JSON.stringify({ homeserver: creds.homeserver, userId: creds.userId, accessToken: creds.accessToken }), { mode: 0o600 });
  fs.renameSync(target + ".tmp", target);
}

export function clearMatrix(cfg: Config) {
  fs.rmSync(file(cfg), { force: true });
}

export function parseMatrix(body: Record<string, unknown>): Credentials {
  const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
  const raw = text(body.homeserver);
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("请填写 HTTPS Homeserver 地址，不含登录信息、查询参数或片段");
  }
  const userId = text(body.user_id);
  const accessToken = text(body.access_token);
  if (!/^@[^:\s]+:\S+$/.test(userId)) throw new Error("请填写完整的 Matrix 用户 ID，例如 @bot:example.org");
  if (!accessToken || /\s/.test(accessToken)) throw new Error("请填写有效的 Access Token");
  return { homeserver: url.href.replace(/\/+$/, ""), userId, accessToken };
}

export async function verifyMatrix(creds: Credentials) {
  let id: string;
  try {
    const res = await fetch(creds.homeserver.replace(/\/+$/, "") + "/_matrix/client/v3/account/whoami", {
      headers: { Authorization: "Bearer " + creds.accessToken },
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error();
    id = (await res.json()).user_id;
  } catch {
    throw new Error("无法验证 Matrix 账号，请检查服务器地址和 Access Token");
  }
  if (id !== creds.userId) throw new Error("Access Token 与填写的 Matrix 用户 ID 不匹配");
}

export function createMatrixAdapter(cfg: Config, log: Logger, creds: Credentials) {
  const original = cfg.adapters.matrix;
  const server = creds.homeserver.replace(/\/+$/, "");
  // 原账号延用旧游标，其他账号独立同步，避免跨账号复用 since。
  const same = server === original.homeserver.replace(/\/+$/, "") && creds.userId === original.userId;
  const key = createHash("sha256").update(JSON.stringify([server, creds.userId])).digest("hex");
  return new MatrixAdapter({
    homeserver: server, userId: creds.userId, accessToken: creds.accessToken,
    stateFile: path.join(cfg.dataDir, same ? "matrix-sync.json" : `matrix-sync-${key}.json`),
    media: { dir: mediaInboxDir(cfg), maxEdge: cfg.media.maxEdge, maxBytes: cfg.media.maxBytes },
    filesDir: filesDir(cfg),
  }, log);
}
