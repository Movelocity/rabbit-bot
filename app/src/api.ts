/**
 * 本地 REST API：把「池 / 计划 / 记忆 / 图片 / 联网 / 沙盒文件」暴露给沙盒里的技能脚本。
 *
 * 设计约束：
 *   - 只做宿主能力的出口，沙盒不挂库、不挂 scripts；
 *   - 所有请求必须带 Bearer token（token 自动生成到 data/run/api.token，并注入容器环境变量）；
 *   - 绑定地址由 config.api.host 决定（默认 0.0.0.0，容器才连得上，见 docs/sandbox-api.md）；
 *   - 返回体固定 {ok:true,data} / {ok:false,error}，和 CLI 的 JSON 约定一致。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { APP_ROOT, type Config, type ModelChoice } from "./config.ts";
import type { Store } from "./core/db.ts";
import { isInside } from "./core/platform.ts";
import type { Hub } from "./core/hub.ts";
import type { Logger } from "./core/logger.ts";
import { WebAuth, effectiveWebChat } from "./core/web-auth.ts";
import { ensureWebPool, listWebMessages, sendWebMessage } from "./ops/webchat.ts";
import { archivePool, listPools, readPool, searchPool } from "./ops/pools.ts";
import { listLlmSessions, readLlmSession } from "./ops/llm-logs.ts";
import {
  addGoals, addProgress, archiveBoard, checkGoal, createBoard, getBoard, listBoards, updateBoard,
  BOARD_STATUSES, type BoardStatus,
} from "./core/board.ts";
import { formatBoard } from "./ops/board.ts";
import { appendNote, cancelTask, createTask, getTask, isTaskStatus, normalizeTaskName, TASK_STATUSES, taskDisplayName, taskProjectSlugs, updateTask, type Task } from "./core/tasks.ts";
import { parseEtaMs } from "./core/eta.ts";
import {
  WorkerMismatchError, completeTask, failTask, progressTask, touchTask,
} from "./core/workers.ts";
import { appendTaskEvent, listTaskEvents } from "./core/task-events.ts";
import { appendTaskAudit, buildAuditLine, quoteArg } from "./core/task-audit.ts";
import { resumeTask, runnerAlive, startTask, stopTask, taskDocPath, writeTaskDoc } from "./core/dispatch.ts";
import { retryTask } from "./core/task-retry.ts";
import {
  APPROVAL_STATUSES, ApprovalConflictError, createApproval, decideApproval, getApproval,
  isApprovalStatus,
} from "./core/approvals.ts";
import { formatTask, getTaskView, listTaskViews } from "./ops/tasks.ts";
import { taskStats } from "./ops/task-stats.ts";
import { auditTasks, type PmTaskRow } from "./core/pm.ts";
import { getApprovalView, listApprovalViews } from "./ops/approvals.ts";
import {
  addHostReadRoot, checkHostRead, HostReadRootError, hostReadLogStats, hostReadSettings, listHostReadLog,
  removeHostReadRoot, setUnknownPolicy,
} from "./core/host-read.ts";
import { addMemory, closeMemory, deleteMemory, listMemoriesGlobal, searchMemories, traceMemory, updateMemory } from "./ops/memories.ts";
import { getProject, listProjects, updateProject } from "./ops/projects.ts";
import { listPrompts, markFreshSession, readPersona, readPrompt, writePersona, writePrompt } from "./ops/runtime-files.ts";
import { imageRoots, listImages, resolveImagePath } from "./ops/images.ts";
import { fetchWeb, searchWeb } from "./ops/web.ts";
import { listSandboxFiles, readSandboxFile, writeSandboxFile } from "./ops/exec.ts";
import { ProfileConflictError, createProfile, listProfiles } from "./ops/profiles.ts";
import { listOutputs, listOutputTree, outputsRoot, readOutput, readOutputRaw } from "./ops/outputs.ts";
import { issuesRoot, listIssues, listIssueTree, readIssue, readIssueRaw } from "./ops/issues.ts";
import { readWorkingMemory } from "./core/working-memory.ts";
import {
  effectiveModelSettings, normalizeChoice, pickTargetForAdapter, saveModelSettings, MAX_MODEL_CHOICES, type ModelSettings,
} from "./ops/model-settings.ts";
import { ANTIGRAVITY_PROVIDER, probeAgy, type UfaAdapter } from "./ops/agy.ts";
import { CODEX_PROVIDER, probeCodex } from "./ops/codex.ts";
import { listSkills } from "./ops/skills.ts";
import { configureExecutorCache, listExecutorsAsync, refreshExecutors } from "./ops/executors.ts";
import { DEFAULT_EXECUTOR, EXECUTORS, isExecutor } from "./core/executor.ts";
import { effectiveExecutorPreference, saveExecutorPreference } from "./ops/executor-preference.ts";
import { ensureBusinessSeeded, loadBusinessMap, relationEdges, replaceBusinessMap } from "./ops/business-map.ts";
import { lintBusinessMap, writeBusinessLintReport } from "./ops/business-lint.ts";
import { boardDir, businessDir, sharedDir } from "./core/runtime.ts";
import { usageByModel, usageCalls, usageSeries, usageSummary } from "./ops/usage.ts";
import {
  effectiveLimitSettings, limitStatus, saveLimitSettings, validateLimitSettings,
} from "./ops/limit-settings.ts";
import {
  applyContextLimitSettings, effectiveContextLimitSettings, saveContextLimitSettings, validateContextLimitSettings,
} from "./ops/context-limit-settings.ts";
import { createSchedule, formatSchedule, isScheduleStatus } from "./core/schedules.ts";
import {
  applySchedulerSettings, effectiveSchedulerSettings, saveSchedulerSettings, validateSchedulerSettings,
} from "./ops/scheduler-settings.ts";
import {
  applySteerSettings, effectiveSteerSettings, saveSteerSettings, validateSteerSettings,
} from "./ops/steer-settings.ts";
import {
  applyAckReactionSettings, effectiveAckReactionSettings, saveAckReactionSettings, validateAckReactionSettings,
} from "./ops/ack-reaction-settings.ts";
import {
  effectiveMemoryReviewSettings, saveMemoryReviewSettings, validateMemoryReviewSettings,
} from "./ops/memory-review.ts";
import {
  effectiveProjectHygieneSettings, loadProjectHygieneState, runProjectHygieneScan,
  saveProjectHygieneSettings, scanProjectHygiene, validateProjectHygieneSettings,
} from "./ops/project-hygiene.ts";
import {
  applyWatchdogSettings, effectiveWatchdogSettings, saveWatchdogSettings, validateWatchdogSettings,
} from "./ops/watchdog-settings.ts";
import {
  applySendReviewSettings, effectiveSendReviewSettings, mainPoolId, saveSendReviewSettings, validateSendReviewSettings,
} from "./ops/send-review-settings.ts";
import { resolveSendReviewConfig, sendReviewReady } from "./core/send-review.ts";
import {
  clearFeishuCredentials, createFeishuAdapter, effectiveFeishuCredentials, feishuCredentialView,
  saveFeishuCredentials, verifyFeishuCredentials,
} from "./ops/feishu-connection.ts";
import { clearMatrix, createMatrixAdapter, matrixCredentials, parseMatrix, saveMatrix, verifyMatrix } from "./ops/matrix-connection.ts";
import { FeishuRegistration } from "./ops/feishu-registration.ts";
import { FeishuAdapter } from "./adapters/feishu.ts";
import type { Scheduler } from "./core/scheduler.ts";

const MAX_BODY = 2 * 1024 * 1024;
const DEFAULT_PORT = 3738;
const MAX_BUSINESS_EDGES = 1000;

export interface ApiDeps {
  companion?: ReturnType<import("./app.ts").App["companionMonitor"]>;
  cfg: Config;
  store: Store;
  log: Logger;
  token: string;
  /** 任务完成置位 pending tick 时喊一声；没注入就只落标记（测试/只读进程） */
  enqueue?: () => void;
  /** 测试注入：替换任务执行器可执行文件 */
  executorBin?: string;
  /** 测试注入：替换 Antigravity CLI 可执行文件 */
  agyBin?: string;
  codexBin?: string;
  /** 聊天中枢：网页直聊把用户消息直接 ingest 进池；没注入时 /v1/webchat/send 不可用 */
  hub?: Hub;
  /** 任务建好后发审批提示（原聊天或 IM 审批房）；不传则只能在 Web 任务页审批 */
  onTaskCreated?: (task: Task) => void;
  /** 任务在 Web 审批/驳回/取消后，清掉 IM 里的待审提示并回执主聊天 */
  onTaskDecided?: (taskId: number, decision: "approved" | "rejected" | "cancelled") => void;
  /** 调度器：Web 保存调度设置后调用 updateConfig 立即生效；日程变更后叫它马上重查 */
  scheduler?: Pick<Scheduler, "updateConfig"> &
    Partial<Pick<Scheduler, "notifyScheduleChange" | "stats">>;
  /** 手动触发项目整理建议写入日程池后，立刻唤醒日程处理 */
  enqueueSchedule?: () => void;
  /** 管理台换主模型：由 App 负责校验凭据、持久化并重建会话 */
  switchModel?: (provider: string, model: string) => Promise<ModelSettings>;
  /** 管理台可选模型：返回当前有凭据的模型 */
  listModels?: () => Promise<{ provider: string; model: string; name: string }[]>;
  /** 管理台手动中止当前正在运行的唤醒 */
  abortActiveWake?: (reason?: string) => { aborted: boolean; wakeType: string | null };
  /** 查询当前是否有正在运行的唤醒 */
  activeWakeSummary?: () => { type: string; pools: string[]; started_at: number } | null;
  /** 宿主机审批闸门：Web 裁决后让正在等的那条立刻放行/拒绝 */
  hostGate?: {
    readonly pendingRowId: number | null;
    settleByRow(rowId: number, decision: "approved" | "rejected", by?: string): boolean;
  };
}

const WEB_ROOT = path.join(APP_ROOT, "web");

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/**
 * 本地 Web 控制台的静态文件。未登录也能打开页面；接口仍然要 token。
 * 只认 `/`（index.html）、`/favicon.ico` 和 `/ui/*`，碰到路径穿越就当没这个文件，继续走 404。
 * 旧的 `/chat` 不再单独出页面，统一由 `/` 承担（见请求入口的 302）。
 */
function serveStatic(pathname: string, res: http.ServerResponse, method: string): boolean {
  if (
    pathname !== "/" &&
    pathname !== "/ui" &&
    pathname !== "/favicon.ico" &&
    !pathname.startsWith("/ui/")
  ) return false;
  let rel: string;
  try {
    rel = pathname === "/" || pathname === "/ui"
      ? "index.html"
      : pathname === "/favicon.ico"
        ? "favicon.ico"
        : decodeURIComponent(pathname.slice("/ui/".length));
  } catch {
    return false;
  }
  const abs = path.resolve(WEB_ROOT, rel);
  if (!isInside(WEB_ROOT, abs)) return false;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const buf = fs.readFileSync(abs);
  res.writeHead(200, {
    "content-type": MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream",
    "content-length": buf.length,
    "cache-control": "no-cache",
  });
  res.end(method === "HEAD" ? undefined : buf);
  return true;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const safeEqual = (a: string, b: string): boolean => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_BODY) {
        done = true;
        reject(new HttpError(413, `body 太大（上限 ${MAX_BODY} 字节）`));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (done) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new HttpError(400, "不是合法 JSON")); }
    });
    req.on("error", reject);
  });
}

const qInt = (v: string | null): number | undefined => {
  if (v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const qBool = (v: string | null): boolean => v === "1" || v === "true";

function bodyWorkerId(body: any): string {
  if (typeof body.worker_id !== "string" || !body.worker_id.trim()) throw new HttpError(400, "缺少 worker_id");
  return body.worker_id.trim();
}

function validateWorkDir(raw: unknown): string {
  const workDir = typeof raw === "string" ? raw.trim() : "";
  if (!workDir) throw new HttpError(400, "缺少 work_dir（任务工作目录，绝对路径）");
  if (!path.isAbsolute(workDir)) throw new HttpError(400, `work_dir 必须是绝对路径：${workDir}`);
  let stat: fs.Stats;
  try { stat = fs.statSync(workDir); } catch {
    throw new HttpError(400, `work_dir 不存在：${workDir}`);
  }
  if (!stat.isDirectory()) throw new HttpError(400, `work_dir 不是目录：${workDir}`);
  return workDir;
}

function validateExecutor(raw: unknown): string {
  const executor = raw === undefined ? DEFAULT_EXECUTOR : raw;
  if (!isExecutor(executor)) {
    throw new HttpError(400, `executor 只能是 ${EXECUTORS.join(" / ")}`);
  }
  return executor;
}

function normalizeFiles(raw: unknown): string | undefined {
  if (Array.isArray(raw)) return JSON.stringify(raw.map((x) => String(x)));
  if (typeof raw === "string") return raw;
  return undefined;
}

/** 起 API；cfg.api.enabled=false 时返回 null。 */
/** 写一条 API 侧的任务审计指令：只留痕，不计未读。 */
function auditTaskApi(
  store: Store,
  taskId: number,
  action: string,
  detail = "",
  args: Record<string, unknown> | null = null,
  ok = true,
  result?: string,
): void {
  appendTaskAudit(store, {
    taskId,
    action,
    text: buildAuditLine(action, taskId, detail),
    source: "api",
    args,
    ok,
    result,
  });
}

/** 飞书对接页的只读视图：凭据只给掩码，连接状态来自适配器，入站计数来自 hub。 */
function feishuConnectionView(d: ApiDeps) {
  const adapter = d.hub?.getAdapter("feishu");
  return {
    platform: "feishu" as const,
    enabled: d.cfg.adapters.feishu.enabled,
    ...feishuCredentialView(d.cfg),
    connection: adapter?.status?.() ?? null,
    inbound: d.hub?.inboundStats("feishu") ?? {
      attempts: 0, stored: 0, duplicates: 0, self: 0, approval_handled: 0, last_stored_at: null,
    },
  };
}

function matrixConnectionView(d: ApiDeps) {
  const creds = matrixCredentials(d.cfg);
  return {
    platform: "matrix", enabled: creds.enabled, configured: !!creds.accessToken,
    credential_source: creds.source, homeserver: creds.homeserver,
    user_id: creds.accessToken || d.cfg.companionShadow ? creds.userId : "",
    connection: d.hub?.getAdapter("matrix")?.status?.() ?? null,
    inbound: d.hub?.inboundStats("matrix") ?? { last_stored_at: null },
  };
}

export async function startApiServer(d: ApiDeps): Promise<http.Server | null> {
  if (d.cfg.api?.enabled === false) return null;
  // 老库第一次启动：把 runtime/business 的文件地图导一次；之后只读 SQLite
  try { ensureBusinessSeeded(d.store, businessDir(d.cfg)); } catch { /* 坏地图不挡 API */ }
  // 网页直聊池先建出来，管理台的会话列表和主聊天设置才能在第一条消息之前看到它
  try { const ws = effectiveWebChat(d.cfg); if (ws.enabled) ensureWebPool(d.store, ws); } catch { /* 配置不完整不挡 API */ }
  const webAuth = new WebAuth(d.store, d.cfg);
  // 启动即读回上次探测结果并后台刷新，别让第一个开页面的请求等 spawn
  configureExecutorCache(path.join(d.cfg.runtimeDir, "executors.json"));
  void refreshExecutors();
  const port = d.cfg.api?.port ?? DEFAULT_PORT;
  const host = d.cfg.api?.host ?? "0.0.0.0";
  /** 给任务子进程的回环地址；listen 后才知道真实端口 */
  let apiBase = "";

  /** 读接口的短 TTL 缓存：同一页面并发/轮询请求只算一次；写请求会整体清空。 */
  const responseCache = new Map<string, { at: number; body: string }>();
  const CACHE_TTL: [RegExp, number][] = [
    [/^\/v1\/outputs\/tree$/, 3_000],
    [/^\/v1\/issues\/tree$/, 3_000],
    [/^\/v1\/tasks\/stats$/, 30_000],
    [/^\/v1\/usage$/, 5_000],
    [/^\/v1\/approvals$/, 1_000],
  ];
  const cacheTtlFor = (pathname: string): number =>
    CACHE_TTL.find(([re]) => re.test(pathname))?.[1] ?? 0;

  const registration = new FeishuRegistration();
  let matrixBusy = false;
  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";

    const send = (code: number, obj: unknown) => {
      if (res.writableEnded) return;
      const payload = JSON.stringify(obj);
      const ttl = method === "GET" && code === 200 ? cacheTtlFor(url.pathname) : 0;
      if (ttl) {
        if (responseCache.size > 300) responseCache.clear();
        responseCache.set(`${url.pathname}${url.search}`, { at: Date.now(), body: payload });
      }
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
    };
    const reply = (code: number, data: unknown) => send(code, { ok: true, data });
    const fail = (code: number, error: string) => send(code, { ok: false, error });

    res.on("finish", () => d.log.info(`api ${method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`));

    // 健康检查不需要 token（只回状态，不含业务数据）
    if (method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
      return reply(200, { status: "ok", exec: d.cfg.exec.shell.mode, time: Date.now() });
    }

    // 历史和书签里的 /chat 直接回到统一入口；不保留第二个页面
    if ((method === "GET" || method === "HEAD") &&
      (url.pathname === "/chat" || url.pathname === "/chat.html" || url.pathname === "/ui/chat")) {
      res.writeHead(302, { location: "/?tab=chat" });
      return res.end();
    }

    // 静态控制台也不鉴权：页面只是壳子，所有数据接口仍要 Bearer token
    if ((method === "GET" || method === "HEAD") && serveStatic(url.pathname, res, method)) return;
    if (method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }

    const auth = String(req.headers.authorization ?? "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : String(req.headers["x-rabbit-bot-token"] ?? "");
    const apiAuth = safeEqual(bearer, d.token);
    const webSession = apiAuth ? null : webAuth.verify(bearer);
    const isWebchat = parts[0] === "v1" && parts[1] === "webchat";
    const isAuth = parts[0] === "v1" && parts[1] === "auth";

    // Web 登录的公共入口：状态、首次设置密码、登录。这里不需要 token。
    // 登录成功后拿到的会话 token 和管理台共用（见下面的鉴权），/v1/webchat/* 是兼容旧客户端的别名。
    const publicAuth = (isWebchat || isAuth) && (
      (method === "GET" && parts.length === 3 && parts[2] === "status") ||
      (method === "POST" && parts.length === 3 && (parts[2] === "setup" || parts[2] === "login"))
    );
    if (publicAuth) {
      try {
        const ws = effectiveWebChat(d.cfg);
        const body = method === "POST" ? await readBody(req) : {};
        if (parts[2] === "status") {
          return reply(200, {
            enabled: ws.enabled,
            username: ws.username,
            agent: String(d.cfg.agent?.name ?? "").trim() || "机器人",
            setup_required: ws.enabled && webAuth.setupRequired(),
            authenticated: !!webSession,
            pool: ws.pool,
            title: ws.title,
          });
        }
        if (!ws.enabled) throw new HttpError(403, "Web 登录没有开启");
        if (parts[2] === "setup") {
          if (typeof body.password !== "string") throw new HttpError(400, "缺少 password");
          try {
            const session = webAuth.setup(body.password);
            return reply(200, { token: session.token, username: session.username, expires_at: session.expires_at });
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
        }
        const username = typeof body.username === "string" ? body.username.trim() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!username || !password) throw new HttpError(400, "缺少用户名或密码");
        const session = webAuth.login(username, password);
        if (!session) {
          d.log.warn(`web auth: 登录失败 ${username}（${req.socket.remoteAddress ?? "?"}）`);
          throw new HttpError(401, "用户名或密码不对");
        }
        return reply(200, { token: session.token, username: session.username, expires_at: session.expires_at });
      } catch (e) {
        const err = e as Error;
        return fail(e instanceof HttpError ? e.status : 400, err.message);
      }
    }

    if (!apiAuth && !webSession) return fail(401, "token 不对");

    // 登录之后的读缓存：命中直接回 body，不再走下面的查询
    if (method === "GET") {
      const ttl = cacheTtlFor(url.pathname);
      const hit = ttl ? responseCache.get(`${url.pathname}${url.search}`) : undefined;
      if (hit && Date.now() - hit.at < ttl) {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(hit.body),
          "x-cache": "hit",
        });
        return res.end(hit.body);
      }
    } else {
      responseCache.clear();
    }

    try {
      if (parts[0] !== "v1") throw new HttpError(404, "只支持 /v1/*");
      const body = ["POST", "PUT", "PATCH"].includes(method) ? await readBody(req) : {};

      switch (parts[1]) {
        case "pools": {
          if (parts.length === 2 && method === "GET") {
            const inc = url.searchParams.get("archived");
            return reply(200, listPools(d.store, {
              includeArchived: inc === "1" || inc === "true",
              mainPoolId: mainPoolId(d.cfg),
            }));
          }
          if (parts.length === 4 && parts[3] === "archive" && (method === "POST" || method === "PUT")) {
            const archived = body.archived === undefined ? true : !!body.archived;
            return reply(200, archivePool(d.store, parts[2], archived));
          }
          if (parts.length === 4 && parts[3] === "messages" && method === "GET") {
            return reply(200, readPool(d.store, parts[2], {
              limit: qInt(url.searchParams.get("limit")),
              beforeSeq: qInt(url.searchParams.get("before_seq")),
            }));
          }
          if (parts.length === 4 && parts[3] === "search" && method === "GET") {
            return reply(200, searchPool(
              d.store, url.searchParams.get("q") ?? "", parts[2], qInt(url.searchParams.get("limit")),
              (url.searchParams.get("only") as "self" | "other" | null) ?? undefined,
            ));
          }
          if (parts.length === 4 && parts[3] === "send" && method === "POST") {
            if (!d.hub) throw new HttpError(503, "聊天中枢没有就绪，暂时不能发消息");
            const text = typeof body.text === "string"
              ? body.text
              : (typeof body.content === "string" ? body.content : "");
            if (!text.trim()) throw new HttpError(400, "text 不能为空");
            let ref = parts[2];
            try { ref = decodeURIComponent(parts[2]); } catch { /* keep raw */ }
            const pool = d.store.resolvePool(ref);
            if (!pool) throw new HttpError(404, `没有找到会话池：${ref}`);
            const sent = await d.hub.send(pool.pool_id, text, { direct: true });
            if (!sent.ok) throw new HttpError(502, sent.error ?? "消息发送失败");
            return reply(200, {
              pool: d.store.poolAlias(pool.pool_id),
              pool_id: pool.pool_id,
              queued_for_review: !!sent.queuedForReview,
              review_id: sent.reviewId ?? null,
              sent_parts: sent.sentParts,
            });
          }
          throw new HttpError(404, "用法：GET /v1/pools?archived=1、/v1/pools/:ref/messages、/v1/pools/:ref/search?q=、POST /v1/pools/:ref/archive、POST /v1/pools/:ref/send");
        }
        case "wakes": {
          if (parts.length === 2 && method === "GET") {
            const limit = Math.min(Math.max(qInt(url.searchParams.get("limit")) ?? 20, 1), 200);
            // wake_log 里塞了工具参数/结果和全文，管理台只需要判断「这一轮有没有出事」，
            // 返回前裁掉大字段，避免一屏把整个 prompt 和工具输出传回浏览器。
            const wakes = d.store.recentWakeLogs(limit).map((w: any) => ({
              ts: w.ts,
              type: w.type,
              reasons: w.reasons ?? [],
              pools: w.pools ?? [],
              outcome: String(w.outcome ?? ""),
              ms: Number(w.ms ?? 0),
              sentCount: Number(w.sentCount ?? 0),
              read: Array.isArray(w.read)
                ? w.read.map((r: any) => ({ pool: r.pool, seq: r.seq, from: r.from, text: r.text }))
                : [],
              ...(w.timings && typeof w.timings === "object" ? { timings: w.timings } : {}),
              error: w.error,
            }));
            return reply(200, wakes);
          }
          if (parts.length === 3 && parts[2] === "abort" && method === "POST") {
            const out = d.abortActiveWake?.("user-interrupt") ?? { aborted: false, wakeType: null };
            return reply(200, { aborted: out.aborted, wake_type: out.wakeType });
          }
          throw new HttpError(404, "用法：GET /v1/wakes?limit=20、POST /v1/wakes/abort");
        }
        case "llm-logs": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, listLlmSessions(d.cfg, { limit: qInt(url.searchParams.get("limit")) }));
          }
          if (parts.length === 3 && method === "GET") {
            const log = readLlmSession(d.cfg, decodeURIComponent(parts[2]), {
              limit: qInt(url.searchParams.get("limit")),
              before: qInt(url.searchParams.get("before")),
            });
            if (!log) throw new HttpError(404, "没有这个会话日志");
            return reply(200, log);
          }
          throw new HttpError(404, "用法：GET /v1/llm-logs?limit=30、GET /v1/llm-logs/:id?limit=40&before=N");
        }
        case "llm": {
          if (parts.length === 3 && parts[2] === "models" && method === "GET") {
            const settings = effectiveModelSettings(d.cfg);
            let available: { provider: string; model: string; name: string }[] = [];
            let availableError: string | undefined;
            if (d.listModels) {
              try { available = await d.listModels(); }
              catch (e) { availableError = (e as Error).message; }
            }
            const [agy, codex] = await Promise.all([probeAgy(d.agyBin), probeCodex(d.codexBin)]);
            return reply(200, { ...settings, agy, codex, available, ...(availableError ? { available_error: availableError } : {}) });
          }
          if (parts.length === 3 && parts[2] === "models" && method === "PUT") {
            if (!Array.isArray(body.choices)) throw new HttpError(400, "choices 要是数组");
            if (body.choices.length > MAX_MODEL_CHOICES) {
              throw new HttpError(400, `最多只能配置 ${MAX_MODEL_CHOICES} 个模型`);
            }
            const choices = (body.choices as unknown[]).map(normalizeChoice);
            if (choices.some((x) => !x)) throw new HttpError(400, "每个模型都要有 provider 和 model");
            return reply(200, saveModelSettings(d.cfg, {
              choices: choices.filter((x): x is ModelChoice => !!x),
            }));
          }
          if (parts.length === 3 && parts[2] === "switch" && method === "POST") {
            if (!d.switchModel) throw new HttpError(400, "当前进程不支持切换模型");
            const provider = typeof body.provider === "string" ? body.provider.trim() : "";
            const model = typeof body.model === "string" ? body.model.trim() : "";
            if (!provider || !model) throw new HttpError(400, "缺少 provider / model");
            return reply(200, await d.switchModel(provider, model));
          }
          if (parts.length === 3 && parts[2] === "adapter" && method === "POST") {
            if (!d.switchModel) throw new HttpError(400, "当前进程不支持切换 UFA 适配引擎");
            const adapterRaw = typeof body.adapter === "string" ? body.adapter.trim().toLowerCase() : "";
            if (adapterRaw !== "antigravity" && adapterRaw !== "codex" && adapterRaw !== "pi") {
              throw new HttpError(400, "adapter 只能是 antigravity、codex 或 pi");
            }
            const adapter: UfaAdapter = adapterRaw;
            const explicitProvider = typeof body.provider === "string" ? body.provider.trim() : "";
            const explicitModel = typeof body.model === "string" ? body.model.trim() : "";
            let target: { provider: string; model: string } | null = null;
            if (adapter === "antigravity" && explicitModel) {
              target = { provider: ANTIGRAVITY_PROVIDER, model: explicitModel };
            } else if (adapter === "codex" && explicitModel) {
              target = { provider: CODEX_PROVIDER, model: explicitModel };
            } else if (
              adapter === "pi"
              && explicitProvider
              && explicitModel
              && explicitProvider.toLowerCase() !== ANTIGRAVITY_PROVIDER
              && explicitProvider.toLowerCase() !== CODEX_PROVIDER
            ) {
              target = { provider: explicitProvider, model: explicitModel };
            } else {
              const available = d.listModels ? await d.listModels().catch(() => []) : [];
              target = pickTargetForAdapter(effectiveModelSettings(d.cfg), adapter, available);
            }
            if (!target) {
              throw new HttpError(400, "尚未配置可用的 Pi 模型，请先在「对话模型」添加模型并配置凭据");
            }
            const saved = await d.switchModel(target.provider, target.model);
            const [agy, codex] = await Promise.all([probeAgy(d.agyBin), probeCodex(d.codexBin)]);
            return reply(200, { ...saved, agy, codex });
          }
          throw new HttpError(404, "用法：GET|PUT /v1/llm/models、POST /v1/llm/switch {provider, model}、POST /v1/llm/adapter {adapter}");
        }
        case "ufa": {
          if (parts.length === 3 && parts[2] === "mode" && method === "GET") {
            const settings = effectiveModelSettings(d.cfg);
            const paused = d.store.isPaused();
            const [agy, codex] = await Promise.all([probeAgy(d.agyBin), probeCodex(d.codexBin)]);
            return reply(200, {
              mode: paused ? "paused" : settings.adapter,
              paused,
              adapter: settings.adapter,
              provider: settings.provider,
              model: settings.model,
              agy,
              codex,
            });
          }
          if (parts.length === 3 && parts[2] === "mode" && (method === "PUT" || method === "POST")) {
            const mode = typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "";
            if (mode !== "antigravity" && mode !== "codex" && mode !== "pi" && mode !== "paused") {
              throw new HttpError(400, "mode 只能是 antigravity、codex、pi 或 paused");
            }
            if (mode === "paused") {
              d.store.setPaused(true);
              d.log?.info("UFA 已在线切为仅入池（关闭自动唤醒）");
            } else {
              if (!d.switchModel) throw new HttpError(400, "当前进程不支持在线切换 UFA 适配引擎");
              const current = effectiveModelSettings(d.cfg);
              const explicitProvider = typeof body.provider === "string" ? body.provider.trim() : "";
              const explicitModel = typeof body.model === "string" ? body.model.trim() : "";
              let target: { provider: string; model: string } | null = null;
              if (mode === "antigravity" && explicitModel) {
                target = { provider: ANTIGRAVITY_PROVIDER, model: explicitModel };
              } else if (mode === "codex" && explicitModel) {
                target = { provider: CODEX_PROVIDER, model: explicitModel };
              } else if (
                mode === "pi"
                && explicitProvider
                && explicitModel
                && explicitProvider.toLowerCase() !== ANTIGRAVITY_PROVIDER
                && explicitProvider.toLowerCase() !== CODEX_PROVIDER
              ) {
                target = { provider: explicitProvider, model: explicitModel };
              } else {
                const available = d.listModels ? await d.listModels().catch(() => []) : [];
                target = pickTargetForAdapter(current, mode, available);
              }
              if (!target) {
                throw new HttpError(400, "尚未配置可用的 Pi 模型，请先在「对话模型」添加模型并配置凭据");
              }
              await d.switchModel(target.provider, target.model);
              d.store.setPaused(false);
              d.log?.info(`UFA 模式已在线切换为 ${mode}（${target.provider}/${target.model}，自动唤醒已开启）`);
            }
            const settings = effectiveModelSettings(d.cfg);
            const paused = d.store.isPaused();
            const [agy, codex] = await Promise.all([probeAgy(d.agyBin), probeCodex(d.codexBin)]);
            return reply(200, {
              mode: paused ? "paused" : settings.adapter,
              paused,
              adapter: settings.adapter,
              provider: settings.provider,
              model: settings.model,
              agy,
              codex,
            });
          }
          throw new HttpError(404, "用法：GET|PUT|POST /v1/ufa/mode {mode: 'antigravity'|'codex'|'pi'|'paused'}");
        }
        case "users": {
          if (parts.length === 2 && method === "GET") return reply(200, d.store.listUsers());
          if (parts.length === 3 && method === "PATCH") {
            const raw = typeof body.alias === "string" ? body.alias : body.display_name;
            const displayName = typeof raw === "string" ? raw.trim() : "";
            if (!displayName) throw new HttpError(400, "缺少 alias");
            const backfill = body.backfill === true || body.backfill === "1" || body.backfill === "true";
            const result = d.store.renameUser(decodeURIComponent(parts[2]), displayName, { backfill });
            if (!result) throw new HttpError(404, `用户不存在：${parts[2]}`);
            return reply(200, result);
          }
          throw new HttpError(404, "用法：GET /v1/users、PATCH /v1/users/:user_id {alias}");
        }
        case "projects": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, listProjects(d.cfg));
          }
          if (parts.length === 3 && method === "GET") {
            const p = getProject(d.cfg, decodeURIComponent(parts[2]));
            if (!p) throw new HttpError(404, `没有项目 ${parts[2]}`);
            return reply(200, p);
          }
          if (parts.length === 3 && method === "PATCH") {
            try {
              return reply(200, updateProject(d.cfg, decodeURIComponent(parts[2]), {
                context: body.context,
                plan: body.plan,
              }));
            } catch (e) {
              const msg = (e as Error).message;
              throw new HttpError(/没有项目/.test(msg) ? 404 : 400, msg);
            }
          }
          throw new HttpError(404, "用法：GET /v1/projects、GET/PATCH /v1/projects/:slug");
        }
        case "plans": {
          const dir = boardDir(d.cfg);
          if (parts.length === 2 && method === "GET") {
            const want = String(url.searchParams.get("status") ?? "all").trim().toLowerCase();
            const status = want === "all" ? "all" : (BOARD_STATUSES.includes(want as BoardStatus) ? want as BoardStatus : "all");
            return reply(200, listBoards(dir, status).map(formatBoard));
          }
          if (parts.length === 2 && method === "POST") {
            const b = createBoard(dir, {
              title: body.title,
              background: body.background,
              goals: Array.isArray(body.goals) ? body.goals : undefined,
              pool: typeof body.pool === "string" ? body.pool : null,
              tags: Array.isArray(body.tags) ? body.tags : undefined,
            }, Date.now());
            return reply(201, formatBoard(b));
          }
          if (parts.length === 3 && method === "GET") {
            const b = getBoard(dir, decodeURIComponent(parts[2]));
            if (!b) throw new HttpError(404, `没有计划 ${parts[2]}`);
            return reply(200, formatBoard(b));
          }
          if (parts.length === 3 && method === "PATCH") {
            const slug = decodeURIComponent(parts[2]);
            const want = body.status === undefined ? undefined : String(body.status).trim().toLowerCase();
            if (want !== undefined && !BOARD_STATUSES.includes(want as BoardStatus)) {
              throw new HttpError(400, `status 只能是 ${BOARD_STATUSES.join(" / ")}`);
            }
            if (want === "archived") return reply(200, formatBoard(archiveBoard(dir, slug)));
            let b = getBoard(dir, slug);
            if (!b) throw new HttpError(404, `没有计划 ${slug}`);
            if (body.background !== undefined || want !== undefined || Array.isArray(body.tags)) {
              b = updateBoard(dir, slug, { background: body.background, status: want as BoardStatus | undefined, tags: Array.isArray(body.tags) ? body.tags : undefined });
            }
            if (Array.isArray(body.goal_add)) b = addGoals(dir, slug, body.goal_add.map((x: unknown) => String(x)));
            if (body.goal_check && typeof body.goal_check === "object") {
              const g = body.goal_check as { goal?: string | number; done?: boolean };
              b = checkGoal(dir, slug, g.goal ?? "", g.done !== false);
            }
            if (typeof body.progress === "string" && body.progress.trim()) b = addProgress(dir, slug, body.progress);
            return reply(200, formatBoard(b));
          }
          if (parts.length === 3 && method === "DELETE") {
            return reply(200, formatBoard(archiveBoard(dir, decodeURIComponent(parts[2]))));
          }
          throw new HttpError(404, "用法：GET/POST /v1/plans、GET/PATCH/DELETE /v1/plans/:id");
        }
        case "schedules": {
          const tz = d.cfg.timezone;
          if (parts.length === 2 && method === "GET") {
            const want = String(url.searchParams.get("status") ?? "all").trim().toLowerCase();
            const status = want === "all" ? undefined : (isScheduleStatus(want) ? want : null);
            if (status === null) throw new HttpError(400, "status 只能是 active / cancelled / done / all");
            return reply(200, d.store.listSchedules(status).map((s) => formatSchedule(s, tz)));
          }
          if (parts.length === 2 && method === "POST") {
            let created;
            try {
              created = createSchedule(d.store, body, Date.now(), tz);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            d.scheduler?.notifyScheduleChange?.();
            return reply(201, formatSchedule(created, tz));
          }
          const id = parts.length >= 3 ? Number(parts[2]) : NaN;
          if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "日程 id 要是正整数");
          if (parts.length === 3 && method === "GET") {
            const s = d.store.getSchedule(id);
            if (!s) throw new HttpError(404, `没有日程 #${id}`);
            return reply(200, formatSchedule(s, tz));
          }
          if (parts.length === 3 && (method === "PATCH" || method === "DELETE")) {
            const want = method === "DELETE"
              ? "cancelled"
              : String(body.status ?? "").trim().toLowerCase();
            if (!isScheduleStatus(want)) throw new HttpError(400, "status 只能是 active / cancelled / done");
            const s = d.store.setScheduleStatus(id, want, Date.now());
            if (!s) throw new HttpError(404, `没有日程 #${id}`);
            d.scheduler?.notifyScheduleChange?.();
            return reply(200, formatSchedule(s, tz));
          }
          throw new HttpError(404, "用法：GET|POST /v1/schedules、GET/PATCH/DELETE /v1/schedules/:id");
        }
        case "tasks": {
          if (parts.length === 2 && method === "GET") {
            const status = url.searchParams.get("status");
            if (status && !isTaskStatus(status)) {
              throw new HttpError(400, `status 只能是 ${TASK_STATUSES.join(" / ")}`);
            }
            return reply(200, listTaskViews(d.store, {
              status: status ? status as any : undefined,
              limit: qInt(url.searchParams.get("limit")),
            }));
          }
          if (parts.length === 2 && method === "POST") {
            if (body.name !== undefined && typeof body.name !== "string") throw new HttpError(400, "name 要是字符串");
            if (typeof body.goal !== "string" || !body.goal.trim()) throw new HttpError(400, "缺少 goal");
            const workDir = validateWorkDir(body.work_dir);
            const executor = body.executor === undefined
              ? effectiveExecutorPreference(d.cfg)
              : validateExecutor(body.executor);
            const etaMs = body.eta_ms !== undefined
              ? (typeof body.eta_ms === "number" && Number.isFinite(body.eta_ms) ? Math.max(0, Math.floor(body.eta_ms)) : null)
              : parseEtaMs(body.eta);
            if (etaMs === null) throw new HttpError(400, "eta/eta_ms 看不懂：eta 给分钟数或 30m/2h，eta_ms 给毫秒");
            const initStatus = body.status === undefined ? "pending_approval" : body.status;
            if (initStatus !== "pending_approval" && initStatus !== "pending") {
              throw new HttpError(400, "status 只能是 pending_approval 或 pending");
            }
            let context: { objects?: string[]; relations?: string[]; forbidden?: string[] } | undefined;
            if (body.context !== undefined) {
              if (!body.context || typeof body.context !== "object" || Array.isArray(body.context)) {
                throw new HttpError(400, "context 必须是对象");
              }
              const rawCtx = body.context as Record<string, unknown>;
              const arrOf = (k: string): string[] => {
                if (rawCtx[k] === undefined) return [];
                if (!Array.isArray(rawCtx[k]) || !rawCtx[k].every((x) => typeof x === "string")) {
                  throw new HttpError(400, `context.${k} 必须是字符串数组`);
                }
                return (rawCtx[k] as string[]).map((x) => x.trim()).filter(Boolean);
              };
              const objects = arrOf("objects");
              const relations = arrOf("relations");
              const forbidden = arrOf("forbidden");
              if (objects.length || relations.length || forbidden.length) {
                const map = loadBusinessMap(d.store);
                if (!map) throw new HttpError(400, "数据库里还没有业务地图，无法校验 context");
                const bad = [...new Set([...objects, ...relations, ...forbidden])]
                  .filter((id) => !map.byId.has(id) && !map.relationsById.has(id));
                if (bad.length) throw new HttpError(400, `业务地图里没有这些 id：${bad.join(", ")}`);
              }
              context = { objects, relations, forbidden };
            }
            const task = createTask(d.store, {
              userId: typeof body.user_id === "string" ? body.user_id : "",
              poolId: typeof body.pool_id === "string" ? body.pool_id : "",
              name: body.name,
              goal: body.goal,
              deliverable: typeof body.deliverable === "string" ? body.deliverable : undefined,
              constraints: typeof body.constraints === "string" ? body.constraints : undefined,
              acceptance: typeof body.acceptance === "string" ? body.acceptance : undefined,
              files: Array.isArray(body.files) || typeof body.files === "string" ? body.files : undefined,
              context,
              start_at: typeof body.start_at === "number" ? body.start_at : undefined,
              work_dir: workDir,
              executor,
              model: typeof body.model === "string" ? body.model : undefined,
              eta_ms: etaMs ?? undefined,
              status: initStatus,
            });
            auditTaskApi(d.store, task.id, "create", `work_dir=${quoteArg(task.work_dir)} executor=${task.executor} status=${task.status}`, {
              work_dir: task.work_dir, executor: task.executor, goal: task.goal, status: task.status,
            });
            // dispatch=true 只作为测试/内部逃生口，Web 和 UFA 都不走这条路。
            if (body.dispatch !== true) {
              if (task.status === "pending_approval") {
                d.onTaskCreated?.(task);
              } else {
                writeTaskDoc(d.store, task, { apiBase, runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg) });
              }
              return reply(201, formatTask(getTask(d.store, task.id) ?? task));
            }
            writeTaskDoc(d.store, task, { apiBase, runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg) });
            const started = await startTask(d.store, getTask(d.store, task.id)!, {
              apiBase, token: d.token, dataDir: d.cfg.dataDir, executorBin: d.executorBin,
              runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg),
            });
            return reply(201, formatTask(started.task));
          }
          if (parts.length === 3 && parts[2] === "stats" && method === "GET") {
            const now = Date.now();
            const from = qInt(url.searchParams.get("from")) ?? 0;
            const to = qInt(url.searchParams.get("to")) ?? now;
            if (!(to >= from)) throw new HttpError(400, "to 必须大于等于 from");
            return reply(200, taskStats(d.store, d.cfg.dataDir, { from, to }));
          }
          const id = Number(parts[2]);
          if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "任务 id 要是正整数");
          if (parts.length === 3 && method === "GET") {
            const view = getTaskView(d.store, id, { recentEvents: 5 });
            if (!view) throw new HttpError(404, `没有任务 #${id}`);
            return reply(200, view);
          }
          if (parts.length === 4 && parts[3] === "doc" && method === "GET") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            const docPath = taskDocPath(task, d.cfg.runtimeDir);
            let content = "";
            let exists = false;
            try {
              content = fs.readFileSync(docPath, "utf8");
              exists = true;
            } catch {
              exists = false;
            }
            return reply(200, { path: docPath, exists, content });
          }
          if (parts.length === 4 && parts[3] === "events" && method === "GET") {
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            const messages = listTaskEvents(d.store, id, { limit: qInt(url.searchParams.get("limit")) });
            const task = getTask(d.store, id)!;
            return reply(200, { task_id: id, pool_id: task.task_pool_id, messages });
          }
          if (parts.length === 4 && parts[3] === "note" && method === "POST") {
            if (typeof body.line !== "string" || !body.line.trim()) throw new HttpError(400, "line 不能为空");
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            const noted = appendNote(d.store, id, body.line);
            auditTaskApi(d.store, id, "note", quoteArg(body.line), { line: body.line });
            return reply(200, formatTask(noted));
          }
          if (parts.length === 4 && parts[3] === "approve" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            if (task.status !== "pending_approval") {
              throw new HttpError(409, `任务 #${id} 当前是 ${task.status}，只有 pending_approval 能审批通过`);
            }
            const patch: Parameters<typeof updateTask>[2] = {};
            const changed: string[] = [];
            const put = <K extends keyof typeof patch>(key: K, value: (typeof patch)[K]) => {
              if (value === undefined) return;
              patch[key] = value;
              if (value !== (task as any)[key]) changed.push(String(key));
            };
            const optString = (key: string): string | undefined => {
              if (body[key] === undefined) return undefined;
              if (typeof body[key] !== "string") throw new HttpError(400, `${key} 要是字符串`);
              return body[key];
            };

            if (body.name !== undefined) {
              if (typeof body.name !== "string" || !body.name.trim()) {
                throw new HttpError(400, "name 不能为空（短任务名，格式 #xxx）");
              }
              put("name", normalizeTaskName(body.name));
            }
            if (body.goal !== undefined) {
              if (typeof body.goal !== "string" || !body.goal.trim()) throw new HttpError(400, "goal 不能为空");
              put("goal", body.goal);
            }
            put("deliverable", optString("deliverable"));
            put("constraints", optString("constraints"));
            put("acceptance", optString("acceptance"));
            if (body.files !== undefined) {
              const files = normalizeFiles(body.files);
              if (files === undefined) throw new HttpError(400, "files 要是字符串或字符串数组");
              put("files", files);
            }
            if (body.work_dir !== undefined) put("work_dir", validateWorkDir(body.work_dir));
            if (body.executor !== undefined) put("executor", validateExecutor(body.executor));
            put("model", optString("model"));
            if (body.eta_ms !== undefined || body.eta !== undefined) {
              const etaMs = body.eta_ms !== undefined
                ? (typeof body.eta_ms === "number" && Number.isFinite(body.eta_ms) ? Math.max(0, Math.floor(body.eta_ms)) : null)
                : parseEtaMs(body.eta);
              if (etaMs === null) throw new HttpError(400, "eta/eta_ms 看不懂：eta 给分钟数或 30m/2h，eta_ms 给毫秒");
              if (etaMs !== undefined) put("eta_ms", etaMs);
            }

            const updated = Object.keys(patch).length ? updateTask(d.store, id, patch) : task;
            writeTaskDoc(d.store, updated, { apiBase, runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg) });
            const by = typeof body.by === "string" && body.by.trim() ? body.by.trim() : "web";
            appendNote(d.store, id, changed.length
              ? `Web 审批通过（by=${by}；修改字段：${changed.join(", ")}）`
              : `Web 审批通过（by=${by}）`);

            try {
              const started = await startTask(d.store, getTask(d.store, id)!, {
                apiBase, token: d.token, dataDir: d.cfg.dataDir, executorBin: d.executorBin,
                runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg),
              });
              auditTaskApi(d.store, id, "approve", changed.length ? `fields=${changed.join(",")}` : "", { fields: changed, by });
              d.onTaskDecided?.(id, "approved");
              return reply(200, formatTask(started.task));
            } catch (e) {
              const message = (e as Error).message;
              const fresh = getTask(d.store, id);
              if (!fresh || !runnerAlive(fresh, d.cfg.dataDir)) {
                updateTask(d.store, id, { status: "pending_approval", runner_pid: null, runner_started_at: null });
              }
              appendNote(d.store, id, `启动失败：${message}`);
              throw new HttpError(500, `任务 #${id} 启动失败：${message}`);
            }
          }
          if (parts.length === 4 && parts[3] === "reject" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            if (task.status !== "pending_approval") {
              throw new HttpError(409, `任务 #${id} 当前是 ${task.status}，只有 pending_approval 能驳回`);
            }
            const reason = typeof body.reason === "string" ? body.reason.trim() : "";
            const cancelled = updateTask(d.store, id, { status: "cancelled" });
            appendNote(d.store, id, reason ? `Web 驳回：${reason}` : "Web 驳回");
            auditTaskApi(d.store, id, "reject", reason ? quoteArg(reason) : "", { reason }, true);
            d.onTaskDecided?.(id, "rejected");
            return reply(200, formatTask(getTask(d.store, id) ?? cancelled));
          }
          if (parts.length === 4 && parts[3] === "start" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            if (task.status === "pending_approval") {
              throw new HttpError(409, `任务 #${id} 等待审批，必须走 /v1/tasks/${id}/approve，不能直接 start`);
            }
            if (!task.work_dir) throw new HttpError(400, `任务 #${id} 没有 work_dir，不能启动`);
            if (runnerAlive(task, d.cfg.dataDir)) throw new HttpError(409, `任务 #${id} 已在运行`);
            writeTaskDoc(d.store, task, { apiBase, runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg) });
            const started = await startTask(d.store, getTask(d.store, id)!, {
              apiBase, token: d.token, dataDir: d.cfg.dataDir, executorBin: d.executorBin,
              runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg),
            });
            auditTaskApi(d.store, id, "start", `attempt=${started.task.attempt}`, { attempt: started.task.attempt });
            return reply(200, formatTask(started.task));
          }
          if (parts.length === 4 && parts[3] === "retry" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            if (runnerAlive(task, d.cfg.dataDir)) throw new HttpError(409, `任务 #${id} 正在运行，先停止再重派`);
            const retried = retryTask(d.store, id);
            auditTaskApi(d.store, id, "retry", `attempt=${retried.attempt}`, { attempt: retried.attempt });
            d.onTaskCreated?.(retried);
            return reply(200, formatTask(retried));
          }
          if (parts.length === 4 && parts[3] === "resume" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            if (!String(task.session_id ?? "").trim()) {
              throw new HttpError(409, `任务 #${id} 没有 session_id，不能恢复；请先 start 或重新创建`);
            }
            if (runnerAlive(task, d.cfg.dataDir)) throw new HttpError(409, `任务 #${id} 已在运行`);
            const resumed = await resumeTask(d.store, task, {
              apiBase, token: d.token, dataDir: d.cfg.dataDir,
              runtimeDir: d.cfg.runtimeDir, sharedDir: sharedDir(d.cfg), businessDir: businessDir(d.cfg),
            });
            auditTaskApi(d.store, id, "resume", `attempt=${resumed.task.attempt}`, { attempt: resumed.task.attempt });
            return reply(200, formatTask(resumed.task));
          }
          if (parts.length === 4 && parts[3] === "stop" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            const stopped = await stopTask(d.store, task, { dataDir: d.cfg.dataDir });
            auditTaskApi(d.store, id, "stop", `pid=${task.runner_pid ?? "（无）"} status=${stopped.status}`, {
              pid: task.runner_pid, status: stopped.status,
            });
            return reply(200, formatTask(stopped));
          }
          if (parts.length === 4 && parts[3] === "cancel" && method === "POST") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            if (runnerAlive(task, d.cfg.dataDir)) await stopTask(d.store, task, { dataDir: d.cfg.dataDir });
            const resumed = cancelTask(d.store, id);
            auditTaskApi(d.store, id, "cancel", `status=${resumed.status}`, { status: resumed.status });
            d.onTaskDecided?.(id, "cancelled");
            return reply(200, formatTask(resumed));
          }
          if (parts.length === 4 && parts[3] === "status" && method === "POST") {
            if (!isTaskStatus(body.status)) throw new HttpError(400, `status 只能是 ${TASK_STATUSES.join(" / ")}`);
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            const updated = updateTask(d.store, id, {
              status: body.status,
              result: typeof body.result === "string" ? body.result : undefined,
              artifact: typeof body.artifact === "string" ? body.artifact : undefined,
            });
            auditTaskApi(d.store, id, "status", String(updated.status), {
              status: updated.status, result: body.result, artifact: body.artifact,
            });
            // 终态写一条任务事件，交给下一次任务事件 tick 批量带走；这里不立即 enqueue。
            if (body.status === "done" || body.status === "failed" || body.status === "blocked") {
              appendTaskEvent(d.store, id, {
                text: `任务状态：${body.status}`,
                sender: "dispatcher",
                senderName: "调度器",
              });
            }
            return reply(200, formatTask(updated));
          }
          if (parts.length === 4 && parts[3] === "touch" && method === "POST") {
            const workerId = bodyWorkerId(body);
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            const task = touchTask(d.store, id, workerId);
            if (!task) throw new HttpError(400, `任务 #${id} 不在运行`);
            return reply(200, { lease_until: task.lease_until });
          }
          if (parts.length === 4 && parts[3] === "progress" && method === "POST") {
            const workerId = bodyWorkerId(body);
            if (typeof body.stage !== "string" || !body.stage.trim()) throw new HttpError(400, "缺少 stage");
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            return reply(200, formatTask(progressTask(d.store, id, {
              workerId,
              stage: body.stage,
              note: typeof body.note === "string" ? body.note : undefined,
            })));
          }
          if (parts.length === 4 && parts[3] === "complete" && method === "POST") {
            const workerId = bodyWorkerId(body);
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            return reply(200, formatTask(completeTask(d.store, id, {
              workerId,
              result: typeof body.result === "string" ? body.result : undefined,
              artifact: typeof body.artifact === "string" ? body.artifact : undefined,
              note: typeof body.note === "string" ? body.note : undefined,
            }, d.enqueue)));
          }
          if (parts.length === 4 && parts[3] === "fail" && method === "POST") {
            const workerId = bodyWorkerId(body);
            if (!getTask(d.store, id)) throw new HttpError(404, `没有任务 #${id}`);
            return reply(200, formatTask(failTask(d.store, id, {
              workerId,
              error: typeof body.error === "string" ? body.error : undefined,
              retryable: body.retryable === true,
            }, d.enqueue)));
          }
          if (parts.length === 4 && parts[3] === "snapshot" && method === "GET") {
            const task = getTask(d.store, id);
            if (!task) throw new HttpError(404, `没有任务 #${id}`);
            const recent = listTaskEvents(d.store, id, { limit: 5 });
            const fresh = getTask(d.store, id)!;
            return reply(200, {
              task: {
                id: task.id,
                name: taskDisplayName(task),
                goal: task.goal,
                pool_id: task.pool_id,
                task_pool_id: fresh.task_pool_id,
                status: task.status,
                stage: task.stage,
                note: task.note,
                projects: taskProjectSlugs(task),
                result: task.result,
                artifact: task.artifact,
                work_dir: task.work_dir,
                executor: task.executor,
                model: task.model,
                session_id: task.session_id,
                runner_pid: task.runner_pid,
                runner_started_at: task.runner_started_at,
                doc_path: task.doc_path,
                worker_id: task.worker_id,
                claimed_at: task.claimed_at,
                lease_until: task.lease_until,
                attempt: task.attempt,
                eta_ms: task.eta_ms,
                exec_usage_at: task.exec_usage_at,
                exec_steps: task.exec_steps,
                exec_duration_ms: task.exec_duration_ms,
                exec_total_tokens: task.exec_total_tokens,
                exec_cost_usd: task.exec_cost_usd,
                updated_at: task.updated_at,
              },
              recent_events: recent,
            });
          }
          throw new HttpError(404, "用法：GET|POST /v1/tasks、GET /v1/tasks/:id、GET /v1/tasks/:id/events、POST /v1/tasks/:id/approve|reject|start|resume|retry|stop|note|cancel|status|touch|progress|complete|fail、GET /v1/tasks/:id/snapshot");
        }
        case "approvals": {
          if (parts.length === 2 && method === "POST") {
            if (typeof body.action !== "string" || !body.action.trim()) throw new HttpError(400, "缺少 action");
            if (body.timeout_s !== undefined && (typeof body.timeout_s !== "number" || !Number.isFinite(body.timeout_s) || body.timeout_s <= 0)) {
              throw new HttpError(400, "timeout_s 要是正数");
            }
            return reply(201, createApproval(d.store, {
              taskId: body.task_id,
              workerId: typeof body.worker_id === "string" ? body.worker_id : undefined,
              action: body.action,
              detail: typeof body.detail === "string" ? body.detail : undefined,
              why: typeof body.why === "string" ? body.why : undefined,
              timeoutS: body.timeout_s,
            }, d.enqueue));
          }
          if (parts.length === 2 && method === "GET") {
            const status = url.searchParams.get("status");
            if (status && !isApprovalStatus(status)) {
              throw new HttpError(400, `status 只能是 ${APPROVAL_STATUSES.join(" / ")}`);
            }
            return reply(200, listApprovalViews(d.store, {
              status: status ? status as any : undefined,
              taskId: qInt(url.searchParams.get("task_id")),
              limit: qInt(url.searchParams.get("limit")),
            }));
          }
          const id = Number(parts[2]);
          if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "审批 id 要是正整数");
          if (parts.length === 3 && method === "GET") {
            const a = getApprovalView(d.store, id);
            if (!a) throw new HttpError(404, `没有审批 #${id}`);
            return reply(200, a);
          }
          if (parts.length === 4 && parts[3] === "decide" && method === "POST") {
            if (body.decision !== "approved" && body.decision !== "rejected") {
              throw new HttpError(400, 'decision 只能是 "approved" 或 "rejected"');
            }
            if (typeof body.by !== "string" || !body.by.trim()) throw new HttpError(400, "缺少 by");
            const row = getApproval(d.store, id);
            if (!row) throw new HttpError(404, `没有审批 #${id}`);
            // 宿主机闸门（命令 / 读文件）只认浏览器登录会话：沙盒里也有 API token，不能让她自己批自己
            const hostRow = row.worker_id === "host" || d.hostGate?.pendingRowId === id;
            if (hostRow && !webSession) throw new HttpError(403, "宿主机审批只能在管理台登录后裁决");
            const decided = decideApproval(d.store, id, {
              decision: body.decision,
              by: body.by,
            }, d.enqueue);
            if (hostRow) d.hostGate?.settleByRow(id, body.decision, body.by);
            return reply(200, decided);
          }
          throw new HttpError(404, "用法：GET|POST /v1/approvals、GET /v1/approvals/:id、POST /v1/approvals/:id/decide");
        }
        case "host-read": {
          // 白名单与读取记录。改动只认浏览器登录会话：沙盒拿得到 API token，不能让她给自己开白名单。
          const needSession = () => {
            if (!webSession) throw new HttpError(403, "改宿主读取白名单要在管理台登录后操作");
          };
          if (parts.length === 2 && method === "GET") {
            const day = 86400_000;
            return reply(200, {
              ...hostReadSettings(d.cfg),
              stats: { day: hostReadLogStats(d.store, Date.now() - day), week: hostReadLogStats(d.store, Date.now() - 7 * day) },
            });
          }
          if (parts.length === 2 && method === "PUT") {
            needSession();
            if (body.unknown !== "ask" && body.unknown !== "allow") throw new HttpError(400, 'unknown 只能是 "ask" 或 "allow"');
            setUnknownPolicy(d.cfg, body.unknown);
            return reply(200, hostReadSettings(d.cfg));
          }
          if (parts[2] === "roots" && parts.length === 3 && method === "POST") {
            needSession();
            try {
              addHostReadRoot(d.cfg, String(body.path ?? ""), typeof body.note === "string" ? body.note : "");
            } catch (e) {
              if (e instanceof HostReadRootError) throw new HttpError(400, e.message);
              throw e;
            }
            return reply(201, hostReadSettings(d.cfg));
          }
          if (parts[2] === "roots" && parts.length === 3 && method === "DELETE") {
            needSession();
            const p = url.searchParams.get("path") ?? String(body.path ?? "");
            if (!p) throw new HttpError(400, "缺少 path");
            if (!removeHostReadRoot(d.cfg, p)) throw new HttpError(404, `白名单里没有（或不是管理台加的）：${p}`);
            return reply(200, hostReadSettings(d.cfg));
          }
          if (parts[2] === "log" && parts.length === 3 && method === "GET") {
            return reply(200, listHostReadLog(d.store, {
              outcome: url.searchParams.get("outcome") || undefined,
              q: url.searchParams.get("q") || undefined,
              limit: qInt(url.searchParams.get("limit")),
              before: qInt(url.searchParams.get("before")),
            }));
          }
          if (parts[2] === "check" && parts.length === 3 && method === "GET") {
            const p = url.searchParams.get("path") ?? "";
            if (!p.startsWith("~") && !path.isAbsolute(p)) throw new HttpError(400, "path 要绝对路径或 ~/...");
            return reply(200, checkHostRead(d.cfg, p));
          }
          throw new HttpError(404, "用法：GET|PUT /v1/host-read、POST|DELETE /v1/host-read/roots、GET /v1/host-read/log、GET /v1/host-read/check?path=");
        }
        case "usage": {
          const now = Date.now();
          if (parts.length === 3 && parts[2] === "calls" && method === "GET") {
            const from = qInt(url.searchParams.get("from")) ?? now - 24 * 3600e3;
            const to = qInt(url.searchParams.get("to")) ?? now;
            if (!(to > from)) throw new HttpError(400, "to 必须大于 from");
            const rawLimit = qInt(url.searchParams.get("limit")) ?? 200;
            const limit = Math.min(500, Math.max(1, Math.round(rawLimit)));
            return reply(200, { from, to, calls: usageCalls(d.store, from, to, limit, d.cfg.timezone) });
          }
          if (parts.length === 2 && method === "GET") {
            const rawBucket = url.searchParams.get("bucket");
            if (rawBucket !== null && rawBucket !== "hour" && rawBucket !== "day") {
              throw new HttpError(400, "bucket 只能是 hour 或 day");
            }
            const bucket = (rawBucket ?? "hour") as "hour" | "day";
            const from = qInt(url.searchParams.get("from")) ?? now - 24 * 3600e3;
            const to = qInt(url.searchParams.get("to")) ?? now;
            if (!(to > from)) throw new HttpError(400, "to 必须大于 from");
            if (to - from > 90 * 86400e3) throw new HttpError(400, "时间范围最大 90 天");
            return reply(200, {
              bucket, from, to,
              summary: usageSummary(d.store, from, to, d.cfg.timezone),
              series: usageSeries(d.store, from, to, bucket, d.cfg.timezone),
              by_model: usageByModel(d.store, from, to),
            });
          }
          throw new HttpError(404, "用法：GET /v1/usage?bucket=hour|day&from=&to=、GET /v1/usage/calls?from=&to=&limit=");
        }
        case "limits": {
          if (parts.length === 2 && method === "GET") return reply(200, limitStatus(d.cfg, d.store));
          if (parts.length === 2 && method === "PUT") {
            const current = effectiveLimitSettings(d.cfg);
            const source = body !== null && typeof body === "object" ? body as Record<string, unknown> : {};
            let settings;
            try {
              settings = validateLimitSettings({
                dailyLlmCalls: source.dailyLlmCalls ?? current.dailyLlmCalls,
                dailyTokens: source.dailyTokens ?? current.dailyTokens,
                dailyCny: source.dailyCny ?? current.dailyCny,
              });
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            // 先落盘再应用：写文件失败就整体不动，不出现「接口回了 200 但重启后丢」
            try {
              saveLimitSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入日额度设置失败：${(e as Error).message}`);
            }
            return reply(200, limitStatus(d.cfg, d.store));
          }
          throw new HttpError(404, "用法：GET|PUT /v1/limits");
        }
        case "context-limit": {
          if (parts.length === 2 && method === "GET") return reply(200, effectiveContextLimitSettings(d.cfg));
          if (parts.length === 2 && method === "PUT") {
            let settings;
            try {
              settings = validateContextLimitSettings(body, effectiveContextLimitSettings(d.cfg));
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            try {
              saveContextLimitSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入上下文阈值失败：${(e as Error).message}`);
            }
            applyContextLimitSettings(d.cfg, settings);
            return reply(200, effectiveContextLimitSettings(d.cfg));
          }
          throw new HttpError(404, "用法：GET|PUT /v1/context-limit");
        }
        case "scheduler": {
          if (parts.length === 2 && method === "GET") return reply(200, effectiveSchedulerSettings(d.cfg));
          // 运行态：给 Web 顶栏倒计时用，和 GET /v1/scheduler 的设置契约分开，老客户端不受影响
          if (parts.length === 3 && parts[2] === "status" && method === "GET") {
            const stats = d.scheduler?.stats?.();
            const ms = effectiveModelSettings(d.cfg);
            return reply(200, {
              available: !!stats,
              now: Date.now(),
              paused: d.store.isPaused(),
              ufa_adapter: ms.adapter,
              ufa_provider: ms.provider,
              ufa_model: ms.model,
              last_tick_at: stats?.lastTickAt ?? null,
              next_tick_at: stats?.nextTickAt ?? null,
              next_task_at: stats?.nextTaskAt ?? null,
              next_schedule_at: stats?.nextScheduleAt ?? null,
              debouncing: stats?.debouncing ?? [],
              recovered: stats?.recovered ?? 0,
              pauses_detected: stats?.pausesDetected ?? 0,
              tick_ms: d.cfg.scheduler.tickMs,
              active_tick_ms: d.cfg.scheduler.activeTickMs,
              active_window_ms: d.cfg.scheduler.activeWindowMs,
              running_wake: d.activeWakeSummary?.() ?? null,
            });
          }
          if (parts.length === 3 && parts[2] === "steer") {
            const ms = effectiveModelSettings(d.cfg);
            const meta = { adapter: ms.adapter, supports_steer: ms.adapter === "pi" };
            if (method === "GET") {
              return reply(200, { ...effectiveSteerSettings(d.cfg), ...meta });
            }
            if (method === "PUT") {
              let settings;
              try {
                settings = validateSteerSettings(body);
              } catch (e) {
                throw new HttpError(400, (e as Error).message);
              }
              try {
                saveSteerSettings(d.cfg, settings);
              } catch (e) {
                throw new HttpError(500, `写入纠偏与发送设置失败：${(e as Error).message}`);
              }
              applySteerSettings(d.cfg, settings);
              return reply(200, { ...effectiveSteerSettings(d.cfg), ...meta });
            }
          }
          if (parts.length === 3 && parts[2] === "ack-reaction") {
            if (method === "GET") {
              return reply(200, effectiveAckReactionSettings(d.cfg));
            }
            if (method === "PUT") {
              let settings;
              try {
                settings = validateAckReactionSettings(body);
              } catch (e) {
                throw new HttpError(400, (e as Error).message);
              }
              try {
                saveAckReactionSettings(d.cfg, settings);
              } catch (e) {
                throw new HttpError(500, `写入受理表情设置失败：${(e as Error).message}`);
              }
              applyAckReactionSettings(d.cfg, settings);
              return reply(200, effectiveAckReactionSettings(d.cfg));
            }
          }
          if (parts.length === 3 && parts[2] === "paused" && (method === "PUT" || method === "POST")) {
            if (typeof body.paused !== "boolean") {
              throw new HttpError(400, "paused 必须是布尔值（true = 关闭内置 UFA 自动唤醒，false = 开启自动唤醒）");
            }
            d.store.setPaused(body.paused);
            d.log?.info(body.paused ? "内置 UFA 已在线关闭（消息与事件继续入池，不自动唤醒）" : "内置 UFA 已在线恢复自动唤醒");
            return reply(200, { paused: d.store.isPaused(), now: Date.now() });
          }
          if (parts.length === 2 && method === "PUT") {
            let settings;
            try {
              settings = validateSchedulerSettings(body);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            // 先落盘再应用：写文件失败就整体不动，不出现「接口回了 200 但重启后丢」
            try {
              saveSchedulerSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入调度设置失败：${(e as Error).message}`);
            }
            applySchedulerSettings(d.cfg, settings);
            d.scheduler?.updateConfig({
              privateWakeMs: settings.privateWakeMs,
              tickMs: settings.groupWakeMs,
              taskTickMs: settings.taskWakeMs,
            });
            return reply(200, effectiveSchedulerSettings(d.cfg));
          }
          throw new HttpError(404, "用法：GET|PUT /v1/scheduler、GET /v1/scheduler/status、GET|PUT /v1/scheduler/steer、GET|PUT /v1/scheduler/ack-reaction、PUT /v1/scheduler/paused");
        }
        case "adapters": {
          // 各平台仅返回公开的连接信息。
          if (parts.length === 2 && method === "GET") {
            return reply(200, { now: Date.now(), bots: [feishuConnectionView(d), matrixConnectionView(d)] });
          }
          // 顶栏 / 飞书对接页：连接态、漏收与入站计数，不返回消息内容
          if (parts.length === 3 && parts[2] === "status" && method === "GET") {
            return reply(200, { now: Date.now(), adapters: d.hub?.adapterStatus() ?? [] });
          }
          if (parts[2] === "matrix") {
            if (parts.length === 3 && method === "GET") return reply(200, matrixConnectionView(d));
            const action = parts.length === 4 ? parts[3] : "";
            const saving = method === "PUT" && action === "credentials";
            const clearing = method === "DELETE" && parts.length === 3;
            if (!saving && !clearing && !(method === "POST" && ["connect", "disconnect"].includes(action))) {
              throw new HttpError(404, "未知 Matrix 操作");
            }
            if (matrixBusy) throw new HttpError(409, "Matrix 正在更新，请稍后再试");
            matrixBusy = true;
            try {
              if (clearing || action === "disconnect") {
                if (clearing) clearMatrix(d.cfg);
                await d.hub?.removeAdapter("matrix");
              } else {
                const original = d.cfg.adapters.matrix;
                let creds;
                try {
                  creds = saving ? parseMatrix(body) : matrixCredentials(d.cfg);
                  if (!creds.accessToken) throw new Error("请先配置 Matrix 凭据");
                  if (d.cfg.companionShadow && (!original.enabled || creds.userId !== original.userId ||
                    creds.homeserver.replace(/\/+$/, "") !== original.homeserver.replace(/\/+$/, ""))) {
                    throw new Error("陪伴模式已绑定 Matrix 身份，请保留原服务器与账号");
                  }
                  await verifyMatrix(creds);
                } catch (e) { throw new HttpError(400, (e as Error).message); }
                if (saving) saveMatrix(d.cfg, creds);
                if (d.hub) {
                  try { await d.hub.replaceAdapter(createMatrixAdapter(d.cfg, d.log, creds)); }
                  catch {
                    await d.hub.removeAdapter("matrix");
                    throw new HttpError(502, "Matrix 凭据已验证，但同步失败，请检查服务器后重新连接");
                  }
                }
              }
              return reply(200, matrixConnectionView(d));
            } finally { matrixBusy = false; }
          }
          if (parts[2] !== "feishu") throw new HttpError(404, "用法：GET /v1/adapters/status、/v1/adapters/feishu");

          if (parts.length === 3 && method === "GET") return reply(200, feishuConnectionView(d));

          if (parts.length === 5 && parts[3] === "registration" && method === "POST") {
            const id = String(body.session_id ?? "");
            try {
              switch (parts[4]) {
                case "begin": return reply(200, await registration.begin());
                case "poll": return reply(200, await registration.poll(id));
                case "cancel":
                  registration.cancel(id);
                  return reply(200, { cancelled: true });
                case "apply": {
                  const current = effectiveFeishuCredentials(d.cfg);
                  if (current.source !== "none" && (body.replace !== true || body.updated_at !== current.updatedAt)) {
                    throw new HttpError(409, "已有飞书凭据，请刷新后确认替换");
                  }
                  registration.apply(id, creds => saveFeishuCredentials(d.cfg, { ...creds, domain: "feishu" }));
                  break;
                }
                default: throw new HttpError(404, "未知扫码操作");
              }
            } catch (e) {
              if (e instanceof HttpError) throw e;
              throw new HttpError(400, (e as Error).message);
            }
            if (d.hub) {
              const adapter = createFeishuAdapter(d.cfg, { store: d.store, emoji: d.hub.emoji, log: d.log });
              if (adapter) {
                try { await d.hub.replaceAdapter(adapter, true); }
                catch { throw new HttpError(502, "凭据已保存，连接失败，请点击建立连接重试"); }
              }
            }
            return reply(200, feishuConnectionView(d));
          }

          // 删除运行时凭据，回退环境变量；同时断开当前连接，避免继续用旧凭据
          if (parts.length === 3 && method === "DELETE") {
            clearFeishuCredentials(d.cfg);
            await d.hub?.stopAdapter("feishu");
            return reply(200, feishuConnectionView(d));
          }

          if (parts.length === 4 && parts[3] === "credentials" && method === "PUT") {
            const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
            const current = effectiveFeishuCredentials(d.cfg);
            const keepRuntime = current.source === "runtime";
            const appId = text(body.app_id) || (keepRuntime ? current.appId : "");
            const appSecret = text(body.app_secret) || (keepRuntime ? current.appSecret : "");
            if (!appId) throw new HttpError(400, "App ID 不能为空（环境变量里的凭据不会复制到本机文件）");
            if (!appSecret) throw new HttpError(400, "App Secret 不能为空（环境变量里的凭据不会复制到本机文件）");
            const domain = body.domain === undefined ? current.domain : body.domain;
            if (domain !== "feishu" && domain !== "lark") throw new HttpError(400, "domain 只能是 feishu 或 lark");
            if (body.verify !== false) {
              const v = await verifyFeishuCredentials(appId, appSecret, domain);
              if (!v.ok) throw new HttpError(400, `凭据验证失败：${v.error ?? "未知错误"}`);
            }
            saveFeishuCredentials(d.cfg, { appId, appSecret, domain });
            const status = d.hub?.getAdapter("feishu")?.status?.();
            const wasRunning = !!status && status.state !== "stopped";
            if (d.hub && (wasRunning || d.cfg.adapters.feishu.enabled)) {
              const next = createFeishuAdapter(d.cfg, { store: d.store, emoji: d.hub.emoji, log: d.log });
              if (next) {
                try { await d.hub.replaceAdapter(next, true); }
                catch (e) { throw new HttpError(502, `凭据已保存，但重新连接失败：${(e as Error).message}`); }
              }
            }
            return reply(200, feishuConnectionView(d));
          }

          if (parts.length === 4 && parts[3] === "connect" && method === "POST") {
            if (!d.hub) throw new HttpError(400, "当前进程没有聊天中枢，无法连接");
            const creds = effectiveFeishuCredentials(d.cfg);
            if (creds.source === "none") throw new HttpError(400, "还没有可用的飞书凭据，请先填写并保存");
            const adapter = createFeishuAdapter(d.cfg, { store: d.store, emoji: d.hub.emoji, log: d.log }, creds);
            if (!adapter) throw new HttpError(400, "飞书凭据不完整");
            try { await d.hub.replaceAdapter(adapter, true); }
            catch (e) { throw new HttpError(502, `连接失败：${(e as Error).message}`); }
            return reply(200, feishuConnectionView(d));
          }

          if (parts.length === 4 && parts[3] === "disconnect" && method === "POST") {
            await d.hub?.stopAdapter("feishu");
            return reply(200, feishuConnectionView(d));
          }

          if (parts.length === 4 && parts[3] === "check-gap" && method === "POST") {
            if (!d.hub) throw new HttpError(400, "当前进程没有聊天中枢，无法核对");
            const current = d.hub.getAdapter("feishu");
            let adapter: FeishuAdapter;
            if (current instanceof FeishuAdapter) adapter = current;
            else {
              const creds = effectiveFeishuCredentials(d.cfg);
              if (creds.source === "none") throw new HttpError(400, "还没有可用的飞书凭据");
              const created = createFeishuAdapter(d.cfg, { store: d.store, emoji: d.hub.emoji, log: d.log }, creds);
              if (!created) throw new HttpError(400, "飞书凭据不完整");
              d.hub.addAdapter(created);
              adapter = created;
            }
            const gap = await adapter.checkGapNow(Number(body.minutes ?? 30));
            return reply(200, { now: Date.now(), gap, view: feishuConnectionView(d) });
          }

          throw new HttpError(404, "用法：GET /v1/adapters/feishu、PUT /v1/adapters/feishu/credentials、POST /v1/adapters/feishu/connect|disconnect|check-gap");
        }
        case "watchdog": {
          if (parts.length === 2 && method === "GET") return reply(200, effectiveWatchdogSettings(d.cfg));
          if (parts.length === 2 && method === "PUT") {
            let settings;
            try {
              settings = validateWatchdogSettings(body);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            try {
              saveWatchdogSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入看门狗设置失败：${(e as Error).message}`);
            }
            applyWatchdogSettings(d.cfg, settings);
            return reply(200, effectiveWatchdogSettings(d.cfg));
          }
          throw new HttpError(404, "用法：GET|PUT /v1/watchdog");
        }
        case "companion": {
          if (!d.companion) throw new HttpError(404, "未找到该接口");
          res.setHeader("Cache-Control", "private, no-store");
          if (!await d.companion.canRead()) throw new HttpError(403, "暂时无法确认陪伴私聊成员");
          if (parts[2] === "calendar") {
            if (method === "GET" && parts.length === 3) {
              const year = url.searchParams.get("year");
              if (year !== null && !/^(19|20|21)\d{2}$/.test(year)) throw new HttpError(400, "年份超出范围");
              return reply(200, d.companion.calendar(year ? Number(year) : undefined));
            }
            const id = parts.length === 4 && /^[1-9]\d*$/.test(parts[3]) ? Number(parts[3]) : undefined;
            if ((method === "POST" && parts.length === 3) || (id && (method === "PUT" || method === "DELETE"))) {
              if (!d.companion.changeEvent(method, id, body))
                throw new HttpError(400, "请检查日期、标题、记录是否已存在或已删除");
              return reply(200, {ok:true});
            }
          }
          if (method !== "GET") throw new HttpError(404, "未找到该接口");
          if (parts.length === 2) {
            const snapshot = d.companion.snapshot();
            return reply(200, url.searchParams.has("calendar") ? { ...snapshot, calendar: d.companion.calendar() } : snapshot);
          }
          if (parts.length === 4 && parts[2] === "source" && /^[1-9]\d*$/.test(parts[3])) {
            const text = d.companion.source(Number(parts[3]));
            if (text) return reply(200, {text});
          }
          throw new HttpError(404, "来源不可用或已过期");
        }
        case "memory-review": {
          if (parts.length === 2 && method === "GET") return reply(200, effectiveMemoryReviewSettings(d.cfg));
          if (parts.length === 2 && method === "PUT") {
            let settings;
            try {
              settings = validateMemoryReviewSettings(body);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            try {
              saveMemoryReviewSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入记忆梳理设置失败：${(e as Error).message}`);
            }
            return reply(200, effectiveMemoryReviewSettings(d.cfg));
          }
          throw new HttpError(404, "用法：GET|PUT /v1/memory-review");
        }
        case "project-hygiene": {
          if (parts.length === 2 && method === "GET") {
            const settings = effectiveProjectHygieneSettings(d.cfg);
            const state = loadProjectHygieneState(d.cfg);
            const report = scanProjectHygiene(d.store, d.cfg, settings, Date.now(), state);
            return reply(200, { settings, state, report });
          }
          if (parts.length === 2 && method === "PUT") {
            let settings;
            try {
              settings = validateProjectHygieneSettings(body);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            try {
              saveProjectHygieneSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入项目定期整理设置失败：${(e as Error).message}`);
            }
            const effective = effectiveProjectHygieneSettings(d.cfg);
            const state = loadProjectHygieneState(d.cfg);
            const report = scanProjectHygiene(d.store, d.cfg, effective, Date.now(), state);
            return reply(200, { settings: effective, state, report });
          }
          if (parts.length === 3 && parts[2] === "scan" && method === "POST") {
            const dryRun = body.dryRun === true;
            const res = runProjectHygieneScan(d.store, d.cfg, { force: true, dryRun });
            if (res.notified) d.enqueueSchedule?.();
            return reply(200, res);
          }
          throw new HttpError(404, "用法：GET|PUT /v1/project-hygiene、POST /v1/project-hygiene/scan");
        }
        case "send-review": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, { ...effectiveSendReviewSettings(d.cfg), ready: sendReviewReady(d.cfg) });
          }
          if (parts.length === 2 && method === "PUT") {
            let settings;
            try {
              settings = validateSendReviewSettings(body);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            // 主对话必须真实存在，避免写进一个永远收不到审批的池
            if (settings.primaryPoolId && !d.store.getPool(settings.primaryPoolId)) {
              throw new HttpError(400, `没有这个会话池：${settings.primaryPoolId}`);
            }
            // 任务池是内部执行池，不能当主聊天（任务汇报/审批不该发进任务会话）
            const primaryPool = settings.primaryPoolId ? d.store.getPool(settings.primaryPoolId) : null;
            if (primaryPool?.kind === "task") {
              throw new HttpError(400, "任务会话是内部池，不能设为主聊天");
            }
            // 没配审批去处时不允许打开：否则所有出站消息都会 fail-closed 被拦下。
            // 用这次要保存的设置算，而不是还没应用的旧 cfg，否则「刚指定主对话就打开」会被误拒。
            const resolved = resolveSendReviewConfig(d.cfg);
            const hasTarget = !!resolved.roomId || !!settings.primaryPoolId;
            if (settings.enabled && (!hasTarget || !(resolved.ownerIds ?? []).length)) {
              throw new HttpError(400, "审批去处没配好：先在 config/local.json 的 sendReview 或 approval 里配置 platform / roomId / ownerIds，或指定一个主对话池");
            }
            try {
              saveSendReviewSettings(d.cfg, settings);
            } catch (e) {
              throw new HttpError(500, `写入发送审核设置失败：${(e as Error).message}`);
            }
            applySendReviewSettings(d.cfg, settings);
            return reply(200, { ...effectiveSendReviewSettings(d.cfg), ready: sendReviewReady(d.cfg) });
          }
          throw new HttpError(404, "用法：GET|PUT /v1/send-review");
        }
        case "persona": {
          if (parts.length === 2 && method === "GET") return reply(200, readPersona(d.cfg));
          if (parts.length === 2 && method === "PUT") {
            if (typeof body.content !== "string") throw new HttpError(400, "缺少 content");
            const saved = writePersona(d.cfg, body.content);
            markFreshSession(d.cfg);
            return reply(200, saved);
          }
          throw new HttpError(404, "用法：GET|PUT /v1/persona {content}");
        }
        case "prompts": {
          if (parts.length === 2 && method === "GET") return reply(200, listPrompts(d.cfg));
          if (parts.length === 3 && method === "GET") return reply(200, readPrompt(d.cfg, parts[2]));
          if (parts.length === 3 && method === "PUT") {
            if (typeof body.content !== "string") throw new HttpError(400, "缺少 content");
            const saved = writePrompt(d.cfg, parts[2], body.content);
            markFreshSession(d.cfg);
            return reply(200, saved);
          }
          throw new HttpError(404, "用法：GET /v1/prompts、GET|PUT /v1/prompts/:name {content}");
        }
        case "memories": {
          if (parts.length === 2 && method === "GET") {
            const user = url.searchParams.get("user") ?? undefined;
            const global = url.searchParams.get("global");
            // 带 global=1（或干脆不给 user）走管理台全局列表；给 user 仍按原来「该用户在当前池可见」查。
            if (!user || global === "1" || global === "true") {
              const status = url.searchParams.get("status");
              return reply(200, listMemoriesGlobal(d.store, {
                user,
                kind: url.searchParams.get("kind") ?? undefined,
                scope: url.searchParams.get("scope") ?? undefined,
                status: status === "valid" || status === "expired" ? status : undefined,
                q: url.searchParams.get("q") ?? undefined,
                limit: qInt(url.searchParams.get("limit")),
                offset: qInt(url.searchParams.get("offset")),
              }));
            }
            const all = url.searchParams.get("all");
            return reply(200, searchMemories(d.store, {
              user,
              pool: url.searchParams.get("pool") ?? undefined,
              limit: qInt(url.searchParams.get("limit")),
              at: url.searchParams.get("at") ?? undefined,
              all: all === "1" || all === "true",
            }));
          }
          if (parts.length === 2 && method === "POST") {
            return reply(201, addMemory(d.store, {
              user: body.user, content: body.content, pool: body.pool, kind: body.kind, scope: body.scope,
              from: body.from, until: body.until, supersede: body.supersede,
            }));
          }
          if (parts.length === 3 && method === "PATCH") {
            // 只关掉，不写新的：事实过期但没有替代的说法时用这个
            return reply(200, closeMemory(d.store, { user: body.user, id: parts[2], at: body.at }));
          }
          if (parts.length === 3 && method === "PUT") {
            return reply(200, updateMemory(d.store, {
              user: body.user, id: parts[2], content: body.content, from: body.from,
            }));
          }
          if (parts.length === 3 && method === "DELETE") {
            return reply(200, deleteMemory(d.store, {
              user: body.user ?? url.searchParams.get("user") ?? undefined,
              id: parts[2],
            }));
          }
          if (parts.length === 4 && parts[3] === "trace" && method === "GET") {
            return reply(200, traceMemory(d.store, {
              user: url.searchParams.get("user") ?? undefined,
              id: parts[2],
              before: qInt(url.searchParams.get("before")),
              after: qInt(url.searchParams.get("after")),
            }));
          }
          throw new HttpError(404, "用法：GET /v1/memories?user=&pool=[&at=ISO][&all=1]、GET /v1/memories?global=1[&user=&kind=&scope=&status=&q=&limit=&offset=]、GET /v1/memories/:id/trace?user=、POST /v1/memories、PATCH /v1/memories/:id（关闭）、PUT /v1/memories/:id（改正文）、DELETE /v1/memories/:id?user=");
        }
        case "images": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, listImages(d.store, d.cfg.dataDir, {
              source: url.searchParams.get("source") ?? undefined,
              page: qInt(url.searchParams.get("page")),
              size: qInt(url.searchParams.get("size")),
              roots: imageRoots(d.cfg),
            }));
          }
          if (parts.length === 3 && parts[2] === "file" && method === "GET") {
            const abs = resolveImagePath(d.cfg.dataDir, url.searchParams.get("path") ?? "", imageRoots(d.cfg));
            const buf = fs.readFileSync(abs);
            res.writeHead(200, {
              "content-type": MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream",
              "content-length": buf.length,
              "cache-control": "private, max-age=60",
            });
            return res.end(buf);
          }
          throw new HttpError(404, "用法：GET /v1/images、GET /v1/images/file?path=media/x.jpg");
        }
        case "auth": {
          const ws = effectiveWebChat(d.cfg);
          if (parts.length === 3 && parts[2] === "me" && method === "GET") {
            return reply(200, {
              username: webSession?.username ?? ws.username,
              agent: String(d.cfg.agent?.name ?? "").trim() || "机器人",
              pool: ws.pool,
              title: ws.title,
              /** token = 直接拿 RABBIT_BOT_API_TOKEN 进来的，没有浏览器登录会话 */
              companion: !!d.companion,
              via: webSession ? "session" : "token",
            });
          }
          if (parts.length === 3 && parts[2] === "logout" && method === "POST") {
            webAuth.logout(bearer);
            return reply(200, { ok: true });
          }
          throw new HttpError(404, "用法：GET /v1/auth/status|me、POST /v1/auth/setup|login|logout");
        }
        case "webchat": {
          const ws = effectiveWebChat(d.cfg);
          if (!ws.enabled) throw new HttpError(403, "Web 登录没有开启");
          if (parts.length === 3 && parts[2] === "me" && method === "GET") {
            return reply(200, {
              username: ws.username,
              agent: String(d.cfg.agent?.name ?? "").trim() || "机器人",
              pool: ws.pool,
              title: ws.title,
            });
          }
          if (parts.length === 3 && parts[2] === "logout" && method === "POST") {
            webAuth.logout(bearer);
            return reply(200, { ok: true });
          }
          if (parts.length === 3 && parts[2] === "messages" && method === "GET") {
            return reply(200, listWebMessages(d.store, ws, {
              afterSeq: qInt(url.searchParams.get("after_seq")) ?? undefined,
              limit: qInt(url.searchParams.get("limit")) ?? undefined,
            }));
          }
          if (parts.length === 3 && parts[2] === "send" && method === "POST") {
            if (!d.hub) throw new HttpError(503, "聊天中枢没有就绪，暂时不能发消息");
            if (typeof body.text !== "string") throw new HttpError(400, "缺少 text");
            try {
              return reply(201, sendWebMessage({ store: d.store, hub: d.hub, settings: ws }, body.text));
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
          }
          throw new HttpError(404, "用法：GET /v1/webchat/status、POST /v1/webchat/setup|login|send|logout、GET /v1/webchat/me|messages");
        }
        case "web": {
          if (parts.length === 3 && parts[2] === "search" && method === "GET") {
            return reply(200, await searchWeb(url.searchParams.get("q") ?? "", {
              count: qInt(url.searchParams.get("count")),
              content: qBool(url.searchParams.get("content")),
            }));
          }
          if (parts.length === 3 && parts[2] === "fetch" && method === "POST") {
            return reply(200, await fetchWeb(String(body.url ?? "")));
          }
          throw new HttpError(404, "用法：GET /v1/web/search?q=、POST /v1/web/fetch {url}");
        }
        case "skills": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, listSkills(d.cfg).map((s) => ({
              name: s.name,
              description: s.description,
              skill: s.path,
              data: s.readonly ? null : `skills/${s.name}/data`,
              has_data: s.hasData,
              readonly: s.readonly,
            })));
          }
          throw new HttpError(404, "用法：GET /v1/skills");
        }
        case "executors": {
          if (parts.length === 2 && method === "GET") return reply(200, await listExecutorsAsync());
          throw new HttpError(404, "用法：GET /v1/executors");
        }
        case "executor-preference": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, { executor: effectiveExecutorPreference(d.cfg) });
          }
          if (parts.length === 2 && method === "PUT") {
            const executor = body.executor;
            if (!isExecutor(executor)) {
              throw new HttpError(400, `executor 只能是 ${EXECUTORS.join(" / ")}`);
            }
            return reply(200, { executor: saveExecutorPreference(d.cfg, executor) });
          }
          throw new HttpError(404, "用法：GET|PUT /v1/executor-preference");
        }
        case "pm": {
          if (parts.length === 3 && parts[2] === "audit" && method === "GET") {
            const rows = d.store.db
              .prepare(
                `SELECT id, name, goal, acceptance, status, doc_path, result, artifact, note,
                        lease_until, created_at, updated_at, end_at
                   FROM tasks ORDER BY id DESC LIMIT 200`,
              )
              .all() as PmTaskRow[];
            const report = auditTasks(rows, { now: Date.now() });
            return reply(200, {
              headline: report.headline,
              red: report.red,
              yellow: report.yellow,
              findings: report.findings,
              tasks: rows.length,
              checked_at: new Date().toISOString(),
            });
          }
          throw new HttpError(404, "用法：GET /v1/pm/audit");
        }
        case "business": {
          if (parts.length === 2 && method === "GET") {
            let map;
            try {
              map = loadBusinessMap(d.store);
            } catch (e) {
              throw new HttpError(400, `业务地图读取失败：${(e as Error).message}`);
            }
            if (!map) {
              return reply(200, {
                exists: false, dir: businessDir(d.cfg), version: null,
                types: [], objects: [], relations: [], actions: [], terms: [], edges: [],
                edge_total: 0, edges_truncated: false,
              });
            }
            const relations = map.relations.map((r) => ({
              id: r.id, name: r.name, fromType: r.fromType, toType: r.toType,
              kind: r.kind, cardinality: r.cardinality, direction: r.direction,
              risk: r.risk, semantics: r.semantics,
              graph_id: r.graph_id, import_batch: r.import_batch,
              edge_count: relationEdges(map, r.id).length,
            }));
            const edges: { relation: string; relation_name: string; from: string; to: string; graph_id: string; import_batch: string; evidence: string | null }[] = [];
            let edgeTotal = 0;
            for (const r of map.relations) {
              const es = relationEdges(map, r.id);
              edgeTotal += es.length;
              for (const e of es) {
                if (edges.length >= MAX_BUSINESS_EDGES) continue;
                edges.push({
                  relation: r.id, relation_name: r.name, from: e.from, to: e.to,
                  graph_id: e.graph_id, import_batch: e.import_batch, evidence: e.evidence ?? null,
                });
              }
            }
            return reply(200, {
              exists: true, dir: map.dir || businessDir(d.cfg), version: map.version,
              types: map.types,
              objects: map.objects,
              relations,
              actions: map.actions,
              terms: map.terms,
              edges,
              edge_total: edgeTotal,
              edges_truncated: edgeTotal > edges.length,
            });
          }
          if (parts.length === 2 && method === "PUT") {
            try {
              return reply(200, replaceBusinessMap(d.store, body));
            } catch (e) {
              throw new HttpError(400, `业务地图写入失败：${(e as Error).message}`);
            }
          }
          if (parts.length === 3 && parts[2] === "lint" && method === "GET") {
            const report = lintBusinessMap(d.store);
            try { writeBusinessLintReport(d.cfg, report); } catch { /* 报告落盘失败不影响返回 */ }
            return reply(200, report);
          }
          throw new HttpError(404, "用法：GET|PUT /v1/business、GET /v1/business/lint（只读检查）");
        }
        case "outputs":
        case "issues": {
          const ops = parts[1] === "issues"
            ? {
              prefix: "/v1/issues",
              list: listIssues,
              tree: listIssueTree,
              root: issuesRoot,
              file: readIssue,
              raw: readIssueRaw,
            }
            : {
              prefix: "/v1/outputs",
              list: listOutputs,
              tree: listOutputTree,
              root: outputsRoot,
              file: readOutput,
              raw: readOutputRaw,
            };
          if (parts.length === 2 && method === "GET") {
            return reply(200, ops.list(d.cfg, url.searchParams.get("path") ?? ""));
          }
          if (parts.length === 3 && parts[2] === "tree" && method === "GET") {
            return reply(200, ops.tree(d.cfg));
          }
          if (parts.length === 3 && parts[2] === "root" && method === "GET") {
            return reply(200, { path: ops.root(d.cfg) });
          }
          if (parts.length === 3 && parts[2] === "file" && method === "GET") {
            return reply(200, ops.file(d.cfg, url.searchParams.get("path") ?? ""));
          }
          if (parts.length === 3 && parts[2] === "raw" && method === "GET") {
            const raw = ops.raw(d.cfg, url.searchParams.get("path") ?? "");
            res.writeHead(200, {
              "content-type": raw.mime,
              "content-length": raw.buffer.length,
              "cache-control": "private, max-age=60",
            });
            return res.end(raw.buffer);
          }
          throw new HttpError(404, `用法：GET ${ops.prefix}?path=、GET ${ops.prefix}/tree、GET ${ops.prefix}/root、GET ${ops.prefix}/file?path=、GET ${ops.prefix}/raw?path=`);
        }
        case "working-memory": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, readWorkingMemory(d.cfg));
          }
          throw new HttpError(404, "用法：GET /v1/working-memory");
        }
        case "sandbox": {
          // 只暴露文件区；`sb run` 不给 —— 技能脚本本来就在 shell 里
          if (parts.length === 3 && parts[2] === "files" && method === "GET") {
            return reply(200, listSandboxFiles(d.cfg, url.searchParams.get("path") ?? ""));
          }
          if (parts.length === 3 && parts[2] === "file" && method === "GET") {
            return reply(200, readSandboxFile(d.cfg, url.searchParams.get("path") ?? ""));
          }
          if (parts.length === 3 && parts[2] === "file" && method === "PUT") {
            return reply(200, writeSandboxFile(d.cfg, url.searchParams.get("path") ?? "", body.content));
          }
          throw new HttpError(404, "用法：GET /v1/sandbox/files?path=、GET|PUT /v1/sandbox/file?path=");
        }
        case "profiles": {
          if (parts.length === 2 && method === "GET") {
            return reply(200, listProfiles());
          }
          if (parts.length === 2 && method === "POST") {
            return reply(201, createProfile({
              name: String(body.name ?? ""),
              template: typeof body.template === "string" && body.template.trim() ? body.template.trim() : undefined,
              apiPort: body.apiPort !== undefined && body.apiPort !== "" ? Number(body.apiPort) : undefined,
              injectPort: body.injectPort !== undefined && body.injectPort !== "" ? Number(body.injectPort) : undefined,
              start: body.start === true,
            }));
          }
          throw new HttpError(404, "用法：GET|POST /v1/profiles");
        }
        default:
          throw new HttpError(404, `没有这个接口：${url.pathname}`);
      }
    } catch (e) {
      const err = e as Error;
      const status = e instanceof HttpError ? e.status
        : e instanceof WorkerMismatchError || e instanceof ApprovalConflictError || e instanceof ProfileConflictError ? 409
        : 400;
      if (status >= 500) d.log.error(`api ${method} ${url.pathname} 失败`, e);
      return fail(status, err.message);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  apiBase = `http://127.0.0.1:${actualPort}`;
  d.log.info(`api: 监听 ${host}:${actualPort}（沙盒用 http://host.docker.internal:${actualPort}）`);
  if (host === "0.0.0.0") d.log.warn("api: 绑定 0.0.0.0，局域网可访问，全靠 Bearer token 挡着");
  return server;
}
