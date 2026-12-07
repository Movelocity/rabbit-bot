/**
 * Antigravity / 终端本地 UFA 命令行入口。
 *
 * 与 UFA 工具集（task / approval / pm / memory / knowledge / chat 只读）同源共用 core/* 与 ops/*，
 * 不改动现有守护进程与 API 路由。默认对 Antigravity 内部任务同步任务池游标，避免惊醒后台飞书进程；
 * 需要让后台守护进程接手外部执行器时用 `ufa task dispatch <id>`，需要触发转述时加 `--relay`。
 *
 * 用法（在仓库根或 app/ 下）：
 *   npm --prefix app run ufa -- board
 *   npm --prefix app run ufa -- task list --status running
 *   npm --prefix app run ufa -- task create --name "#示例任务" --goal "..." --acceptance "..." --work-dir /abs/path
 *   npm --prefix app run ufa -- task claim 12
 *   npm --prefix app run ufa -- task complete 12 --result "..." --artifact "..."
 */
import "../src/env-defaults.ts";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import { Store } from "../src/core/db.ts";
import {
  TASK_STATUSES, appendNote, cancelTask, createTask, ensureTaskPool, getTask, isTaskStatus,
  listTasks, markPendingTick, normalizeTaskName, taskDisplayName, taskProjectSlugs, updateTask,
  type Task, type TaskStatus,
} from "../src/core/tasks.ts";
import { appendTaskEvent, listTaskEvents } from "../src/core/task-events.ts";
import { appendTaskAudit, buildAuditLine, quoteArg } from "../src/core/task-audit.ts";
import { logTask } from "../src/core/task-controls.ts";
import { retryTask } from "../src/core/task-retry.ts";
import { EXECUTORS, executorChoices, isExecutor } from "../src/core/executor.ts";
import { formatEta, parseEtaMs } from "../src/core/eta.ts";
import { DEFAULT_CAPTURE_MS, runnerAlive, startTask, stopTask, writeTaskDoc } from "../src/core/dispatch.ts";
import { resolveApiToken } from "../src/api-token.ts";
import { businessDir, sharedDir } from "../src/core/runtime.ts";
import { formatTask, getTaskView, listTaskViews } from "../src/ops/tasks.ts";
import { APPROVAL_STATUSES, decideApproval, getApproval, isApprovalStatus } from "../src/core/approvals.ts";
import { getApprovalView, listApprovalViews } from "../src/ops/approvals.ts";
import { auditTasks, type PmTaskRow } from "../src/core/pm.ts";
import { loadBusinessMap } from "../src/ops/business-map.ts";
import { addMemory, closeMemory, listMemoriesGlobal, updateMemory } from "../src/ops/memories.ts";
import { addKnowledge, archiveKnowledge, getKnowledge, searchKnowledge, updateKnowledge } from "../src/ops/knowledge.ts";
import { listPools, readPool, searchPool } from "../src/ops/pools.ts";
import { resolvePool } from "../src/ops/common.ts";
import { mainPoolId } from "../src/ops/send-review-settings.ts";
import {
  addWorkingMemory, readWorkingMemory, removeWorkingMemory, replaceWorkingMemory,
} from "../src/core/working-memory.ts";
import { fmtLocal } from "../src/core/time.ts";

const AGY_PLATFORM = "antigravity";
const AGY_EXTERNAL_ID = "ufa";
const AGY_POOL_ID = `${AGY_PLATFORM}:${AGY_EXTERNAL_ID}`;
const AGY_SENDER = "agy-ufa";
const AGY_SENDER_NAME = "Antigravity UFA";

interface ParsedArgs {
  pos: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const body = a.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[body] = next;
      i++;
    } else {
      flags[body] = true;
    }
  }
  return { pos, flags };
}

function strFlag(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function boolFlag(flags: Record<string, string | boolean>, ...keys: string[]): boolean {
  return keys.some((k) => flags[k] === true || flags[k] === "true" || flags[k] === "1");
}

function intFlag(flags: Record<string, string | boolean>, ...keys: string[]): number | undefined {
  const raw = strFlag(flags, ...keys);
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`参数 --${keys[0]} 需要数字，收到：${raw}`);
  return Math.floor(n);
}

function csvList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error("JSON 列表格式不正确");
    return parsed.map((x) => String(x ?? "").trim()).filter(Boolean);
  }
  return trimmed.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
}

function parseTimeExpr(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const s = raw.trim();
  if (/^\d{10,}$/.test(s)) return Number(s);
  const rel = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|day)s?$/i.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const u = rel[2].toLowerCase();
    const ms = u.startsWith("d") ? 86400_000 : u.startsWith("h") ? 3600_000 : 60_000;
    return Date.now() - Math.round(n * ms);
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`看不懂的时间：${raw}（可用 ISO 时间、毫秒时间戳或相对时长如 24h / 7d）`);
  return t;
}

function parseStartAt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const s = raw.trim();
  if (/^\d{10,}$/.test(s)) return Number(s);
  const plus = /^\+(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|day)s?$/i.exec(s);
  if (plus) {
    const n = Number(plus[1]);
    const u = plus[2].toLowerCase();
    const ms = u.startsWith("d") ? 86400_000 : u.startsWith("h") ? 3600_000 : 60_000;
    return Date.now() + Math.round(n * ms);
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`看不懂的 start-at：${raw}（可用 ISO 时间、毫秒时间戳或 +30m / +2h）`);
  return t;
}

/** 确保 Antigravity 专属发起池存在且归档，不干扰后台飞书会话轮询。 */
function ensureAgyOriginPool(store: Store): string {
  const existing = store.getPool(AGY_POOL_ID);
  if (!existing) {
    const created = store.upsertPool(AGY_PLATFORM, AGY_EXTERNAL_ID, "private", "Antigravity UFA");
    store.archivePool(created.pool_id, true);
    return created.pool_id;
  }
  if (!existing.archived) store.archivePool(existing.pool_id, true);
  return existing.pool_id;
}

/** 自动推断默认 user_id：优先主人身份映射，其次最近一条真实任务的 user_id，兜底 ufa。 */
function inferDefaultUserId(store: Store, cfg: Config): string {
  const ownerCandidates = [
    ...(cfg.taskApproval?.ownerIds ?? []),
    ...(cfg.approval?.ownerIds ?? []),
  ];
  for (const pid of ownerCandidates) {
    const hit = store.db.prepare(
      "SELECT user_id FROM identities WHERE platform_user_id=? LIMIT 1",
    ).get(pid) as { user_id: string } | undefined;
    if (hit?.user_id) return hit.user_id;
  }
  const recent = store.db.prepare(
    "SELECT user_id FROM tasks WHERE user_id<>'' AND user_id<>'ufa' ORDER BY id DESC LIMIT 1",
  ).get() as { user_id: string } | undefined;
  return recent?.user_id || "ufa";
}

/**
 * 选择可写的任务文档根目录：
 * - 优先使用配置的 runtimeDir（宿主机打通时与守护进程同目录）；
 * - 在沙盒内若家目录不可写，自动回退到仓库内已 gitignore 的 `data/ufa`。
 */
function resolveWritableDocRoot(cfg: Config, explicitDir?: string): { runtimeRoot: string; sharedRoot: string } {
  const candidates = explicitDir
    ? [path.resolve(explicitDir)]
    : [cfg.runtimeDir, path.join(cfg.dataDir, "ufa")];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(path.join(dir, ".ufa", "tasks"), { recursive: true });
      const sharedCandidate = dir === cfg.runtimeDir ? sharedDir(cfg) : path.join(cfg.dataDir);
      return { runtimeRoot: dir, sharedRoot: sharedCandidate };
    } catch {
      // 沙盒内家目录可能受限，继续试仓库内 data/ufa
    }
  }
  const fallback = path.join(cfg.dataDir, "ufa");
  fs.mkdirSync(path.join(fallback, ".ufa", "tasks"), { recursive: true });
  return { runtimeRoot: fallback, sharedRoot: cfg.dataDir };
}

function handoffPathFor(cfg: Config, taskId: number): string {
  return path.join(cfg.dataDir, "handoffs", `task-${taskId}.md`);
}

function writeTaskDocSafe(store: Store, cfg: Config, task: Task, docDir?: string): Task {
  const { runtimeRoot, sharedRoot } = resolveWritableDocRoot(cfg, docDir);
  const apiBase = `http://127.0.0.1:${cfg.api?.port ?? 3738}`;
  let sharedWritable = "";
  try {
    fs.accessSync(sharedRoot, fs.constants.R_OK);
    sharedWritable = sharedRoot;
  } catch {
    sharedWritable = "";
  }
  writeTaskDoc(store, task, {
    apiBase,
    runtimeDir: runtimeRoot,
    sharedDir: sharedWritable,
    businessDir: businessDir(cfg),
  });
  return getTask(store, task.id) ?? task;
}

/** 写任务池事件；默认推进游标避免惊醒后台飞书进程，传 relay=true 时保留未读并置位 pending tick。 */
function recordEvent(
  store: Store,
  taskId: number,
  text: string,
  opts: { sender?: string; senderName?: string; relay?: boolean } = {},
) {
  const ev = appendTaskEvent(store, taskId, {
    text,
    sender: opts.sender || AGY_SENDER,
    senderName: opts.senderName || AGY_SENDER_NAME,
    notify: !!opts.relay,
  });
  const task = ensureTaskPool(store, taskId);
  if (!opts.relay) {
    store.advanceCursor(task.task_pool_id, ev.seq);
  } else {
    markPendingTick(store, Date.now());
  }
  return ev;
}

function recordAudit(
  store: Store,
  taskId: number,
  action: string,
  detail: string,
  args?: Record<string, unknown>,
  result?: string,
) {
  appendTaskAudit(store, {
    taskId,
    action,
    text: buildAuditLine(action, taskId, detail),
    source: "tool",
    args: args ?? null,
    result: result ?? null,
    sender: AGY_SENDER,
    senderName: AGY_SENDER_NAME,
  });
}

function requirePositiveId(raw: string | undefined, label = "id"): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`需要正整数 ${label}，收到：${raw ?? "（空）"}`);
  return n;
}

function renderWaBrief(task: Task, cfg: Config): string {
  const handoff = handoffPathFor(cfg, task.id);
  let files: string[] = [];
  try { files = JSON.parse(task.files || "[]"); } catch { files = []; }
  const projects = taskProjectSlugs(task);
  return [
    `=== WA 派单简报（Task #${task.id} ${taskDisplayName(task)}）===`,
    `- 任务 ID：${task.id}`,
    `- Worker ID：${task.worker_id || `agy-wa-${task.id}`}`,
    `- 工作目录：${task.work_dir}`,
    ...(projects.length ? [`- 关联项目：${projects.join(", ")}`] : []),
    ...(task.doc_path ? [`- 任务文档：${task.doc_path}`] : []),
    `- 交接落点：${handoff}`,
    "",
    "【目标】",
    task.goal || "（未填）",
    "",
    "【产出物】",
    task.deliverable || "（按仓库约定）",
    "",
    "【约束】",
    task.constraints || "（遵守仓库 AGENTS.md，代码和测试不得出现真实人名）",
    "",
    "【验收标准】",
    task.acceptance || "（未填——请先与 UFA 确认验收标准再动工！）",
    "",
    "【关联文件】",
    ...(files.length ? files.map((f) => `- ${f}`) : ["- （自行按需定位）"]),
    ...(task.note.trim() ? ["", "【历史备注 / 补充说明】", task.note.trim()] : []),
    "",
    "【WA 回传命令（在仓库根执行）】",
    `1) 阶段进度：npm --prefix app run ufa -- task progress ${task.id} --stage "<阶段>" --note "<进展>"`,
    `2) 卡住待决：npm --prefix app run ufa -- task block ${task.id} --note "卡在 X，需要确认 Y（选项 A / B）"`,
    `3) 写交接单：把改动摘要、验证命令与结果、风险写入 ${handoff}`,
    `4) 验收结单：npm --prefix app run ufa -- task complete ${task.id} --result "<结论与验证结果>" --artifact "${handoff}"`,
    `5) 执行失败：npm --prefix app run ufa -- task fail ${task.id} --error "<原因>"`,
  ].join("\n");
}

const HELP = [
  "UFA 命令行工具（增量接入 rabbit-bot 任务池 / 审批 / PM 体检 / 记忆 / 知识库）",
  "",
  "用法：npm --prefix app run ufa -- <group> [action] [参数] [--db <path>] [--json]",
  "",
  "1. 看板总览（开场/巡检首选）",
  "   board [--project <slug>] [--limit <n>] [--json]",
  "",
  "2. 任务生命周期（task）",
  "   task list [--status <st>] [--project <slug>] [--since <24h|ISO>] [--limit <n>]",
  "   task get <id> [--events <n>]",
  "   task updates <id> [--limit <n>]",
  "   task log <id> [--lines <n>]",
  "   task create --goal <text> --work-dir <absPath> [--name <#短名>] [--acceptance <...>]",
  "               [--deliverable <...>] [--constraints <...>] [--files <a,b>]",
  "               [--objects <id1,id2>] [--relations <...>] [--forbidden <...>]",
  "               [--executor <opencode|mimo|codex|claude|agy>] [--eta <30m>] [--status <pending_approval|pending>]",
  "   task update <id> [--name <...>] [--goal <...>] [--acceptance <...>] [--deliverable <...>] [--constraints <...>]",
  "   task claim <id> [--worker <agy-wa-id>]       # Antigravity Subagent 领单并生成 WA 简报",
  "   task progress <id> --stage <st> [--note <...>]",
  "   task block <id> --note <卡点与待拍板选项>",
  "   task complete <id> --result <结论与验收证据> [--artifact <path>] [--note <...>]",
  "   task fail <id> --error <原因> [--retryable]",
  "   task note <id> <补充说明>",
  "   task retry <id> [--ready]",
  "   task cancel <id>",
  "   task dispatch <id> [--by <who>]              # 交给本机外部执行器（opencode/mimo/codex/claude/agy）后台跑",
  "",
  "3. 权限审批（approval）",
  "   approval list [--status <pending|approved|rejected|timeout>] [--task-id <id>] [--limit <n>]",
  "   approval get <id>",
  "   approval decide <id> <approved|rejected> --by <who>",
  "",
  "4. 记忆与知识（memory / knowledge）",
  "   memory list [--q <词>] [--kind <fact|plan|alias|topic>] [--status <valid|expired>] [--limit <n>]",
  "   memory add --content <事实> [--kind <fact|plan|alias|topic>] [--from <ISO>] [--until <ISO>] [--supersede <id>]",
  "   memory update <id> [--content <正文>] [--from <ISO>]",
  "   memory expire <id> [--at <ISO>]",
  "   knowledge search [--q <词>] [--tag <标签>] [--limit <n>] [--all]",
  "   knowledge get <id>",
  "   knowledge add --title <标题> --body <正文> [--tags <a,b>] [--object-id <oid>]",
  "   knowledge update <id> [--title <...>] [--body <...>] [--tags <...>] [--object-id <...>]",
  "   knowledge archive <id>",
  "",
  "5. 会话未读巡检与主动同步（chat）",
  "   chat pools [--archived]",
  "   chat unread [--kinds private,task] [--limit <n>] [--ack]   # 默认只看私聊与任务池，忽略群聊",
  "   chat ack [<pool>] [--seq <seq>] [--all] [--kinds private,task]",
  "   chat send [<pool>] --text <内容>                           # 经守护进程 API 向用户发消息（默认主私聊）",
  "   chat recent <pool> [--limit <n>] [--before-seq <seq>]",
  "   chat search <关键词> [--pool <pool>] [--only <self|other>] [--limit <n>]",
  "",
  "6. UFA 工作记忆与内置开关（working-memory / builtin-ufa）",
  "   working-memory [show]",
  "   working-memory add --content <条目>",
  "   working-memory replace --old <原片段> --content <新片段>",
  "   working-memory remove --old <原片段>",
  "   builtin-ufa [status|on|off]                                # 在线查看或启停内置 UFA 自动唤醒",
  "",
  "配套只读地图：npm --prefix app run map -- <index|graphs|show|resolve|path|impact|lint>",
  "配套项目体检：npm --prefix app run pm",
].join("\n");

function printOut(data: unknown, asJson: boolean, human?: () => string): void {
  if (asJson || !human) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(human());
}

async function runBoard(store: Store, _cfg: Config, parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const projectFilter = strFlag(parsed.flags, "project");
  const settledLimit = intFlag(parsed.flags, "limit") ?? 8;
  const allRows = store.db.prepare(
    "SELECT * FROM tasks ORDER BY id DESC LIMIT 300",
  ).all() as Task[];
  const filtered = projectFilter
    ? allRows.filter((t) => taskProjectSlugs(t).includes(projectFilter))
    : allRows;

  const activeStatuses = new Set<TaskStatus>(["pending_approval", "pending", "running", "blocked"]);
  const active = filtered.filter((t) => activeStatuses.has(t.status));
  const settled = filtered.filter((t) => !activeStatuses.has(t.status)).slice(0, Math.max(1, settledLimit));
  const pendingApprovals = listApprovalViews(store, { status: "pending", limit: 50 });

  const pmRows: PmTaskRow[] = filtered.slice(0, 200).map((t) => ({
    id: t.id,
    name: t.name,
    goal: t.goal,
    acceptance: t.acceptance,
    status: t.status,
    doc_path: t.doc_path,
    result: t.result,
    artifact: t.artifact,
    note: t.note,
    lease_until: t.lease_until,
    created_at: t.created_at,
    updated_at: t.updated_at,
    end_at: t.end_at,
  }));
  const pmReport = auditTasks(pmRows, { now: Date.now() });

  const payload = {
    at: new Date().toISOString(),
    project: projectFilter ?? null,
    pm: {
      headline: pmReport.headline,
      red: pmReport.red,
      yellow: pmReport.yellow,
      findings: pmReport.findings,
    },
    active: active.map(formatTask),
    pending_approvals: pendingApprovals,
    recent_settled: settled.map(formatTask),
  };

  printOut(payload, asJson, () => {
    const lines: string[] = [
      `# UFA 看板快照 · ${fmtLocal(Date.now())}${projectFilter ? `（项目：${projectFilter}）` : ""}`,
      "",
      `## 1. PM 体检：${pmReport.headline}`,
    ];
    if (pmReport.findings.length) {
      for (const f of pmReport.findings) {
        lines.push(`- [${f.level === "red" ? "红" : "黄"}] ${f.message} → ${f.action}`);
      }
    } else {
      lines.push("- 无异常项");
    }

    lines.push("", `## 2. 活跃任务（${active.length}）`);
    if (!active.length) {
      lines.push("- （当前无进行中 / 待办 / 阻塞任务）");
    } else {
      for (const t of active) {
        const projs = taskProjectSlugs(t);
        const projTag = projs.length ? ` [${projs.join(",")}]` : "";
        const workerTag = t.worker_id ? ` · worker=${t.worker_id}` : "";
        const stageTag = t.stage ? ` · stage=${t.stage}` : "";
        lines.push(`- #${t.id} [${t.status}]${projTag} ${taskDisplayName(t)}${workerTag}${stageTag}`);
        lines.push(`  目标：${t.goal.slice(0, 100)}${t.goal.length > 100 ? "…" : ""}`);
        if (t.status === "blocked" && t.note.trim()) {
          const lastNote = t.note.trim().split("\n").slice(-1)[0];
          lines.push(`  卡点：${lastNote}`);
        }
      }
    }

    lines.push("", `## 3. 待裁决权限申请（${pendingApprovals.length}）`);
    if (!pendingApprovals.length) {
      lines.push("- （无）");
    } else {
      for (const a of pendingApprovals) {
        lines.push(`- 审批 #${a.id}（任务 #${a.task_id} · ${a.worker_id || "worker"}）：${a.action} — ${a.why || a.detail || "无说明"}（到期 ${a.expires_at_local}）`);
      }
    }

    lines.push("", `## 4. 最近结单（前 ${settled.length} 条）`);
    for (const t of settled) {
      lines.push(`- #${t.id} [${t.status}] ${taskDisplayName(t)}（${fmtLocal(t.updated_at)}）`);
    }
    return lines.join("\n");
  });
}

async function runTaskCmd(store: Store, cfg: Config, parsed: ParsedArgs, asJson: boolean, relay: boolean): Promise<void> {
  const [sub = "help", ...rest] = parsed.pos.slice(1);
  const docDir = strFlag(parsed.flags, "doc-dir");

  switch (sub) {
    case "help":
      console.log(HELP);
      return;

    case "list": {
      const statusRaw = strFlag(parsed.flags, "status");
      if (statusRaw !== undefined && !isTaskStatus(statusRaw)) {
        throw new Error(`status 只能是 ${TASK_STATUSES.join(" / ")}`);
      }
      const project = strFlag(parsed.flags, "project");
      const since = parseTimeExpr(strFlag(parsed.flags, "since"));
      const limit = intFlag(parsed.flags, "limit") ?? 30;

      // listTasks 默认按 start_at 升序；UFA 查列表更常看最新任务，这里按 id DESC 取再过滤
      let rows = listTasks(store, { status: statusRaw as TaskStatus | undefined });
      rows.sort((a, b) => b.id - a.id);
      if (project) rows = rows.filter((t) => taskProjectSlugs(t).includes(project));
      if (since !== undefined) rows = rows.filter((t) => t.updated_at >= since);
      const views = rows.slice(0, Math.max(1, limit)).map(formatTask);

      printOut({ count: views.length, tasks: views }, asJson, () => {
        if (!views.length) return "（没有匹配的任务）";
        return views.map((t) => {
          const proj = t.projects.length ? ` [${t.projects.join(",")}]` : "";
          const ac = t.acceptance.trim() ? "有验收" : "无验收";
          return `#${t.id} [${t.status}]${proj} ${t.name} · ${ac} · 更新 ${t.updated_at_local}\n  目标：${t.goal.slice(0, 110)}${t.goal.length > 110 ? "…" : ""}`;
        }).join("\n");
      });
      return;
    }

    case "get": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const evLimit = intFlag(parsed.flags, "events") ?? 8;
      const view = getTaskView(store, id, { recentEvents: evLimit });
      if (!view) throw new Error(`没有任务 #${id}`);
      const handoff = handoffPathFor(cfg, id);
      const handoffExists = fs.existsSync(handoff);
      const docExists = view.doc_path ? fs.existsSync(view.doc_path) : false;
      const out = { ...view, doc_exists: docExists, handoff_path: handoff, handoff_exists: handoffExists };

      printOut(out, asJson, () => {
        const lines = [
          `# 任务 #${view.id} ${view.name} [${view.status}]`,
          `- 项目：${view.projects.join(", ") || "（未关联）"}`,
          `- 目录：${view.work_dir || "（未设）"}`,
          `- 执行：executor=${view.executor}${view.worker_id ? ` · worker=${view.worker_id}` : ""}${view.stage ? ` · stage=${view.stage}` : ""} · attempt=${view.attempt}`,
          `- 时间：创建/开始 ${view.start_at_local} · 更新 ${view.updated_at_local}${view.end_at_local ? ` · 结束 ${view.end_at_local}` : ""}`,
          `- 文档：${view.doc_path || "（未生成）"}${view.doc_path ? (docExists ? "（存在）" : "（未找到）") : ""}`,
          `- 交接：${handoff}${handoffExists ? "（已落盘）" : "（未落盘）"}`,
          "",
          `## 目标\n${view.goal || "（空）"}`,
          `## 产出物\n${view.deliverable || "（未填）"}`,
          `## 约束\n${view.constraints || "（未填）"}`,
          `## 验收\n${view.acceptance || "（未填）"}`,
        ];
        if (view.note.trim()) lines.push(`## 备注\n${view.note.trim()}`);
        if (view.result.trim()) lines.push(`## 结果\n${view.result.trim()}`);
        if (view.artifact.trim()) lines.push(`## 产物\n${view.artifact.trim()}`);
        if (view.recent_events?.length) {
          lines.push("", `## 最近事件（${view.recent_events.length}）`);
          for (const e of view.recent_events) {
            lines.push(`- [${e.seq}] ${e.local} ${e.sender}：${e.text}`);
          }
        }
        return lines.join("\n");
      });
      return;
    }

    case "updates": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      const limit = intFlag(parsed.flags, "limit") ?? 20;
      const events = listTaskEvents(store, id, { limit });
      printOut({ task_id: id, name: taskDisplayName(task), count: events.length, events }, asJson, () => {
        if (!events.length) return `任务 #${id}「${taskDisplayName(task)}」：暂无事件`;
        return [
          `任务 #${id}「${taskDisplayName(task)}」（最近 ${events.length} 条）`,
          ...events.map((e) => `[${e.seq}] ${e.local} ${e.sender}：${e.text}`),
        ].join("\n");
      });
      return;
    }

    case "log": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      const lines = intFlag(parsed.flags, "lines");
      const r = logTask(store, task, { dataDir: cfg.dataDir }, {
        now: Date.now(),
        lines,
        source: "tool",
        actorName: AGY_SENDER_NAME,
      });
      printOut({ task_id: id, digest: r.digest, text: r.text }, asJson, () => r.text);
      return;
    }

    case "create": {
      const goal = strFlag(parsed.flags, "goal")?.trim();
      if (!goal) throw new Error("create 需要 --goal");
      const workDirRaw = strFlag(parsed.flags, "work-dir", "work_dir")?.trim() || process.cwd();
      if (!path.isAbsolute(workDirRaw)) throw new Error(`work-dir 必须是绝对路径：${workDirRaw}`);

      const executor = strFlag(parsed.flags, "executor") ?? "opencode";
      if (!isExecutor(executor)) throw new Error(`executor 只能是 ${executorChoices()}`);

      const statusRaw = strFlag(parsed.flags, "status") ?? "pending_approval";
      if (!isTaskStatus(statusRaw)) throw new Error(`status 只能是 ${TASK_STATUSES.join(" / ")}`);

      const etaRaw = strFlag(parsed.flags, "eta");
      const etaMs = parseEtaMs(etaRaw);
      if (etaMs === null) throw new Error(`eta 看不懂：${etaRaw}（如 30m / 2h）`);
      const startAt = parseStartAt(strFlag(parsed.flags, "start-at", "start_at"));

      const objects = csvList(strFlag(parsed.flags, "objects"));
      const relations = csvList(strFlag(parsed.flags, "relations"));
      const forbidden = csvList(strFlag(parsed.flags, "forbidden"));
      if (objects.length || relations.length || forbidden.length) {
        const map = loadBusinessMap(store);
        if (!map) throw new Error("数据库里还没有业务地图，无法校验 --objects / --relations / --forbidden");
        const bad = [...new Set([...objects, ...relations, ...forbidden])]
          .filter((id) => !map.byId.has(id) && !map.relationsById.has(id));
        if (bad.length) throw new Error(`业务地图里没有这些 id：${bad.join(", ")}（先用 npm --prefix app run map -- resolve <词> 查）`);
      }

      const poolId = strFlag(parsed.flags, "pool") || ensureAgyOriginPool(store);
      const userId = strFlag(parsed.flags, "user") || inferDefaultUserId(store, cfg);
      const files = csvList(strFlag(parsed.flags, "files"));
      const acceptance = strFlag(parsed.flags, "acceptance") ?? "";
      const warnNoAcceptance = !acceptance.trim()
        ? "⚠ 提示：当前未填写 --acceptance（PM 体检会对开工无验收标准的任务亮红灯，建议开工前用 task update 补上）。"
        : "";

      // 未显式指定 --db / --doc-dir 且状态为 pending / pending_approval 时，优先走宿主机守护进程 API：
      // 1) 由无沙盒的守护进程校验跨仓 work_dir（避免定时侧车沙盒对其他仓库报 EPERM）；
      // 2) pending_approval 自动触发守护进程发送飞书任务审批卡。
      if (!strFlag(parsed.flags, "db") && !docDir && (statusRaw === "pending" || statusRaw === "pending_approval")) {
        let daemonView: ReturnType<typeof formatTask> | null = null;
        let apiTransportErr = false;
        try {
          daemonView = await callDaemonApi<ReturnType<typeof formatTask>>(cfg, parsed, "POST", "/v1/tasks", {
            user_id: userId,
            pool_id: poolId,
            name: strFlag(parsed.flags, "name") ?? "",
            goal,
            deliverable: strFlag(parsed.flags, "deliverable") ?? "",
            constraints: strFlag(parsed.flags, "constraints") ?? "",
            acceptance,
            files,
            context: { objects, relations, forbidden },
            status: statusRaw,
            start_at: startAt,
            work_dir: workDirRaw,
            executor,
            model: strFlag(parsed.flags, "model") ?? "",
            eta_ms: etaMs ?? undefined,
          });
        } catch (e) {
          const msg = (e as Error).message || "";
          // 网络不可达才回退直写本地库；若是参数/路径 400 错误则直接抛出
          if (/fetch failed|ECONNREFUSED|EPERM|EACCES/i.test(msg)) {
            apiTransportErr = true;
          } else {
            throw e;
          }
        }
        if (daemonView && !apiTransportErr) {
          recordEvent(store, daemonView.id, `已登记任务（status=${daemonView.status}${etaMs ? `，预计 ${formatEta(etaMs)}` : ""}）`, { relay });
          printOut({ task: daemonView, warning: warnNoAcceptance || undefined }, asJson, () => [
            `已创建任务 #${daemonView!.id} ${daemonView!.name} [${daemonView!.status}]`,
            `- 工作目录：${daemonView!.work_dir}`,
            `- 任务文档：${daemonView!.doc_path}`,
            ...(daemonView!.projects.length ? [`- 自动/显式关联项目：${daemonView!.projects.join(", ")}`] : []),
            ...(warnNoAcceptance ? [warnNoAcceptance] : []),
          ].join("\n"));
          return;
        }
      }

      let st: fs.Stats;
      try { st = fs.statSync(workDirRaw); } catch { throw new Error(`work-dir 不存在：${workDirRaw}`); }
      if (!st.isDirectory()) throw new Error(`work-dir 不是目录：${workDirRaw}`);

      const created = createTask(store, {
        userId,
        poolId,
        name: strFlag(parsed.flags, "name") ?? "",
        goal,
        deliverable: strFlag(parsed.flags, "deliverable") ?? "",
        constraints: strFlag(parsed.flags, "constraints") ?? "",
        acceptance,
        files,
        context: { objects, relations, forbidden },
        status: statusRaw,
        start_at: startAt,
        work_dir: workDirRaw,
        executor,
        model: strFlag(parsed.flags, "model") ?? "",
        eta_ms: etaMs ?? undefined,
      });

      const withDoc = writeTaskDocSafe(store, cfg, created, docDir);
      recordAudit(store, withDoc.id, "create", `work_dir=${quoteArg(withDoc.work_dir)} status=${withDoc.status}`, {
        work_dir: withDoc.work_dir,
        goal: withDoc.goal,
        status: withDoc.status,
      });
      recordEvent(store, withDoc.id, `已登记任务（status=${withDoc.status}${etaMs ? `，预计 ${formatEta(etaMs)}` : ""}）`, { relay });

      const view = formatTask(withDoc);
      printOut({ task: view, warning: warnNoAcceptance || undefined }, asJson, () => [
        `已创建任务 #${view.id} ${view.name} [${view.status}]`,
        `- 工作目录：${view.work_dir}`,
        `- 任务文档：${view.doc_path}`,
        ...(view.projects.length ? [`- 自动/显式关联项目：${view.projects.join(", ")}`] : []),
        ...(warnNoAcceptance ? [warnNoAcceptance] : []),
      ].join("\n"));
      return;
    }

    case "update": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
        throw new Error(`任务 #${id} 已是终态 ${task.status}，不能改需求`);
      }
      if (runnerAlive(task, cfg.dataDir)) {
        throw new Error(`任务 #${id} 正在由外部执行器运行（pid=${task.runner_pid}），不能直接改需求`);
      }

      const patch: Record<string, unknown> = {};
      const name = strFlag(parsed.flags, "name");
      if (name !== undefined) {
        if (!name.trim()) throw new Error("name 不能为空");
        patch.name = normalizeTaskName(name);
      }
      const goal = strFlag(parsed.flags, "goal");
      if (goal !== undefined) {
        if (!goal.trim()) throw new Error("goal 不能为空");
        patch.goal = goal;
      }
      for (const k of ["deliverable", "constraints", "acceptance", "model"] as const) {
        const v = strFlag(parsed.flags, k);
        if (v !== undefined) patch[k] = v;
      }
      const filesRaw = strFlag(parsed.flags, "files");
      if (filesRaw !== undefined) patch.files = JSON.stringify(csvList(filesRaw));
      const wd = strFlag(parsed.flags, "work-dir", "work_dir");
      if (wd !== undefined) {
        if (!path.isAbsolute(wd)) throw new Error(`work-dir 必须是绝对路径：${wd}`);
        if (!fs.existsSync(wd) || !fs.statSync(wd).isDirectory()) throw new Error(`work-dir 目录不存在：${wd}`);
        patch.work_dir = wd;
      }
      const executor = strFlag(parsed.flags, "executor");
      if (executor !== undefined) {
        if (!isExecutor(executor)) throw new Error(`executor 只能是 ${EXECUTORS.join(" / ")}`);
        patch.executor = executor;
      }
      const etaRaw = strFlag(parsed.flags, "eta");
      if (etaRaw !== undefined) {
        const etaMs = parseEtaMs(etaRaw);
        if (etaMs === null) throw new Error(`eta 看不懂：${etaRaw}`);
        patch.eta_ms = etaMs;
      }
      if (!Object.keys(patch).length) throw new Error("update 没有提供任何要修改的字段");

      const updated = updateTask(store, id, patch as any);
      const withDoc = writeTaskDocSafe(store, cfg, updated, docDir);
      const fields = Object.keys(patch).join(",");
      recordAudit(store, id, "update", `fields=${fields}`, { fields });
      printOut(formatTask(withDoc), asJson, () => `#${id} 已更新字段：${fields}`);
      return;
    }

    case "claim": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
        throw new Error(`任务 #${id} 已结束（${task.status}），如需重做先执行 task retry ${id}`);
      }
      if (runnerAlive(task, cfg.dataDir)) {
        throw new Error(`任务 #${id} 已有存活的外部执行器进程（pid=${task.runner_pid}）`);
      }
      const workerId = strFlag(parsed.flags, "worker")?.trim() || `agy-wa-${id}`;
      const now = Date.now();
      const claimed = updateTask(store, id, {
        status: "running",
        stage: "claimed",
        worker_id: workerId,
        claimed_at: now,
        lease_until: null,
        runner_pid: null,
        runner_started_at: now,
        attempt: (task.attempt ?? 0) + 1,
      });
      const withDoc = writeTaskDocSafe(store, cfg, claimed, docDir);
      recordAudit(store, id, "claim", `worker=${workerId} attempt=${withDoc.attempt}`, {
        worker_id: workerId,
        attempt: withDoc.attempt,
      });
      recordEvent(store, id, `Antigravity WA 已领单（worker=${workerId}，attempt=${withDoc.attempt}）`, {
        sender: workerId,
        senderName: workerId,
        relay,
      });
      const brief = renderWaBrief(withDoc, cfg);
      printOut({ task: formatTask(withDoc), brief, handoff_path: handoffPathFor(cfg, id) }, asJson, () => brief);
      return;
    }

    case "progress": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      const stage = strFlag(parsed.flags, "stage")?.trim();
      if (!stage) throw new Error("progress 需要 --stage");
      const noteLine = strFlag(parsed.flags, "note")?.trim();
      const workerId = strFlag(parsed.flags, "worker")?.trim() || task.worker_id || `agy-wa-${id}`;
      if (task.status !== "running") {
        throw new Error(`任务 #${id} 当前状态为 ${task.status}，只有 running 状态能报 progress（先 claim）`);
      }
      const updated = updateTask(store, id, { stage });
      if (noteLine) appendNote(store, id, `[${stage}] ${noteLine}`);
      const fresh = getTask(store, id) ?? updated;
      recordEvent(store, id, noteLine ? `阶段 ${stage}\n${noteLine}` : `阶段 ${stage}`, {
        sender: workerId,
        senderName: workerId,
        relay,
      });
      printOut(formatTask(fresh), asJson, () => `#${id} 进度已更新：stage=${stage}${noteLine ? ` · ${noteLine}` : ""}`);
      return;
    }

    case "block": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      const reason = (strFlag(parsed.flags, "note", "reason") ?? rest.slice(1).join(" ")).trim();
      if (!reason) throw new Error("block 需要 --note 写清卡在哪、需要确认什么");
      const workerId = strFlag(parsed.flags, "worker")?.trim() || task.worker_id || AGY_SENDER;
      updateTask(store, id, { status: "blocked", stage: "blocked", lease_until: null });
      const updated = appendNote(store, id, `卡住待决：${reason}`);
      recordAudit(store, id, "status", `blocked ${quoteArg(reason)}`, { status: "blocked", note: reason });
      recordEvent(store, id, `任务卡住：${reason}`, { sender: workerId, senderName: workerId, relay });
      printOut(formatTask(updated), asJson, () => `#${id} 已标记为 blocked：${reason}`);
      return;
    }

    case "complete": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      const result = strFlag(parsed.flags, "result")?.trim();
      if (!result) throw new Error("complete 需要 --result 写明结论与验收证据（空结果会被 PM 体检判黄牌）");
      const artifact = strFlag(parsed.flags, "artifact")?.trim() ?? task.artifact;
      const noteLine = strFlag(parsed.flags, "note")?.trim();
      const workerId = strFlag(parsed.flags, "worker")?.trim() || task.worker_id || `agy-wa-${id}`;
      const now = Date.now();
      const durationMs = task.runner_started_at ? Math.max(0, now - task.runner_started_at) : task.exec_duration_ms;

      updateTask(store, id, {
        status: "done",
        stage: "done",
        result,
        artifact,
        end_at: now,
        lease_until: null,
        runner_pid: null,
        exec_duration_ms: durationMs,
      });
      if (noteLine) appendNote(store, id, noteLine);
      const fresh = getTask(store, id)!;
      recordAudit(store, id, "complete", quoteArg(result), { result, artifact });
      recordEvent(
        store,
        id,
        artifact ? `任务完成：${result}\n产出：${artifact}` : `任务完成：${result}`,
        { sender: workerId, senderName: workerId, relay },
      );
      printOut(formatTask(fresh), asJson, () => [
        `#${id} 已完成结单 [done]`,
        `- 结论：${result}`,
        ...(artifact ? [`- 产物：${artifact}`] : []),
      ].join("\n"));
      return;
    }

    case "fail": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      const error = (strFlag(parsed.flags, "error", "reason") ?? rest.slice(1).join(" ")).trim();
      if (!error) throw new Error("fail 需要 --error 说明失败原因");
      const retryable = boolFlag(parsed.flags, "retryable");
      const workerId = strFlag(parsed.flags, "worker")?.trim() || task.worker_id || `agy-wa-${id}`;
      const now = Date.now();

      if (retryable) {
        updateTask(store, id, {
          status: "pending",
          stage: "",
          worker_id: null,
          claimed_at: null,
          lease_until: null,
          runner_pid: null,
        });
        appendNote(store, id, `可重试失败：${error}`);
        recordEvent(store, id, `任务失败（已回退 pending 可重试）：${error}`, { sender: workerId, senderName: workerId, relay });
      } else {
        updateTask(store, id, {
          status: "failed",
          stage: "failed",
          result: error,
          end_at: now,
          lease_until: null,
          runner_pid: null,
        });
        appendNote(store, id, `失败：${error}`);
        recordEvent(store, id, `任务失败：${error}`, { sender: workerId, senderName: workerId, relay });
      }
      const fresh = getTask(store, id)!;
      recordAudit(store, id, "fail", quoteArg(error), { error, retryable });
      printOut(formatTask(fresh), asJson, () => `#${id} 已记录失败 [${fresh.status}]：${error}`);
      return;
    }

    case "note": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const line = (strFlag(parsed.flags, "line", "note") ?? rest.slice(1).join(" ")).trim();
      if (!line) throw new Error("note 需要补充内容");
      const updated = appendNote(store, id, line);
      recordAudit(store, id, "note", quoteArg(line), { line });
      recordEvent(store, id, `补充说明：${line}`, { relay });
      printOut(formatTask(updated), asJson, () => `#${id} 已追加说明：${line}`);
      return;
    }

    case "retry": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      if (runnerAlive(task, cfg.dataDir)) throw new Error(`#${id} 正在运行，先 cancel 或 stop`);
      let retried = retryTask(store, id);
      if (boolFlag(parsed.flags, "ready")) {
        retried = updateTask(store, id, { status: "pending" });
      }
      recordAudit(store, id, "retry", `status=${retried.status}`, { status: retried.status });
      recordEvent(store, id, `任务已重派（status=${retried.status}）`, { relay });
      printOut(formatTask(retried), asJson, () => `#${id} 已重派，当前状态：${retried.status}`);
      return;
    }

    case "cancel": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      if (runnerAlive(task, cfg.dataDir)) {
        await stopTask(store, task, { dataDir: cfg.dataDir });
      }
      const updated = cancelTask(store, id);
      recordAudit(store, id, "cancel", "", { status: updated.status });
      recordEvent(store, id, "任务已取消", { relay });
      printOut(formatTask(updated), asJson, () => `#${id} 已取消`);
      return;
    }

    case "dispatch": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const task = getTask(store, id);
      if (!task) throw new Error(`没有任务 #${id}`);
      if (runnerAlive(task, cfg.dataDir)) throw new Error(`#${id} 已在外部执行器运行中（pid=${task.runner_pid}）`);
      if (!task.work_dir) throw new Error(`#${id} 缺少 work_dir，无法启动外部执行器`);
      const by = strFlag(parsed.flags, "by")?.trim() || AGY_SENDER;

      // 优先通过宿主机守护进程启动外部执行器（使 opencode 脱离侧车沙盒运行，并由守护进程 runnerWatch 接管探活）
      if (!strFlag(parsed.flags, "db") && !docDir) {
        try {
          const endpoint = task.status === "pending_approval"
            ? `/v1/tasks/${id}/approve`
            : `/v1/tasks/${id}/start`;
          const startedView = await callDaemonApi<ReturnType<typeof formatTask>>(
            cfg,
            parsed,
            "POST",
            endpoint,
            task.status === "pending_approval" ? { by } : {},
          );
          printOut(startedView, asJson, () =>
            `#${id} 已由守护进程启动外部执行器 ${startedView.executor}（pid=${startedView.runner_pid ?? "未知"}，session=${startedView.session_id || "捕获中"}）`,
          );
          return;
        } catch (e) {
          const msg = (e as Error).message || "";
          if (!/fetch failed|ECONNREFUSED|EPERM|EACCES/i.test(msg)) {
            throw e;
          }
        }
      }

      if (task.status === "pending_approval") {
        appendNote(store, id, `Antigravity 审批放行（by=${by}）`);
        updateTask(store, id, { status: "pending" });
      }
      const withDoc = writeTaskDocSafe(store, cfg, getTask(store, id)!, docDir);
      const { runtimeRoot, sharedRoot } = resolveWritableDocRoot(cfg, docDir);
      const started = await startTask(store, withDoc, {
        apiBase: `http://127.0.0.1:${cfg.api?.port ?? 3738}`,
        token: resolveApiToken(cfg),
        dataDir: cfg.dataDir,
        runtimeDir: runtimeRoot,
        sharedDir: sharedRoot,
        businessDir: businessDir(cfg),
        captureMs: DEFAULT_CAPTURE_MS,
      });
      recordAudit(store, id, "dispatch", `executor=${started.task.executor} pid=${started.pid ?? "null"}`, {
        by,
        executor: started.task.executor,
        pid: started.pid,
      });
      printOut(formatTask(started.task), asJson, () =>
        `#${id} 已交由外部执行器 ${started.task.executor} 启动（pid=${started.pid ?? "未知"}，session=${started.session_id || "捕获中"}）`,
      );
      return;
    }

    default:
      throw new Error(`未知的 task 子命令：${sub}\n\n${HELP}`);
  }
}

function runApprovalCmd(store: Store, parsed: ParsedArgs, asJson: boolean, relay: boolean): void {
  const [sub = "list", ...rest] = parsed.pos.slice(1);
  switch (sub) {
    case "list": {
      const status = strFlag(parsed.flags, "status");
      if (status !== undefined && !isApprovalStatus(status)) {
        throw new Error(`status 只能是 ${APPROVAL_STATUSES.join(" / ")}`);
      }
      const taskId = intFlag(parsed.flags, "task-id", "task_id");
      const limit = intFlag(parsed.flags, "limit") ?? 30;
      const list = listApprovalViews(store, { status: status as any, taskId, limit });
      printOut({ count: list.length, approvals: list }, asJson, () => {
        if (!list.length) return "（没有匹配的权限申请）";
        return list.map((a) =>
          `#${a.id} [${a.status}] task=#${a.task_id} worker=${a.worker_id || "-"} · ${a.action}\n  原因：${a.why || a.detail || "（无）"} · 创建 ${a.created_at_local} · 到期 ${a.expires_at_local}`,
        ).join("\n");
      });
      return;
    }
    case "get": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const view = getApprovalView(store, id);
      if (!view) throw new Error(`没有审批 #${id}`);
      printOut(view, asJson);
      return;
    }
    case "decide": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const decision = (rest[1] ?? strFlag(parsed.flags, "decision") ?? "").trim();
      if (decision !== "approved" && decision !== "rejected") {
        throw new Error('decision 只能是 "approved" 或 "rejected"');
      }
      const by = strFlag(parsed.flags, "by")?.trim();
      if (!by) throw new Error("decide 需要 --by 说明裁决人");
      const row = getApproval(store, id);
      if (!row) throw new Error(`没有审批 #${id}`);
      if (row.worker_id === "host") {
        throw new Error(`审批 #${id} 是宿主机闸门，只能在 Web 管理台或飞书审批房由主人裁决`);
      }
      const decided = decideApproval(store, id, { decision, by });
      if (!relay && decided.task_id > 0) {
        const task = getTask(store, decided.task_id);
        if (task?.task_pool_id) {
          const span = store.poolSpan(task.task_pool_id);
          if (span.last?.seq) store.advanceCursor(task.task_pool_id, span.last.seq);
        }
      }
      printOut(decided, asJson, () => `审批 #${id} 已裁决为 ${decided.status}（by=${by}）`);
      return;
    }
    default:
      throw new Error(`未知的 approval 子命令：${sub}`);
  }
}

function runMemoryCmd(store: Store, cfg: Config, parsed: ParsedArgs, asJson: boolean): void {
  const [sub = "list", ...rest] = parsed.pos.slice(1);
  switch (sub) {
    case "list":
    case "search": {
      const statusRaw = strFlag(parsed.flags, "status");
      if (statusRaw !== undefined && statusRaw !== "valid" && statusRaw !== "expired") {
        throw new Error("status 只能是 valid 或 expired");
      }
      const res = listMemoriesGlobal(store, {
        user: strFlag(parsed.flags, "user"),
        kind: strFlag(parsed.flags, "kind"),
        scope: strFlag(parsed.flags, "scope"),
        status: (statusRaw as "valid" | "expired" | undefined) ?? "valid",
        q: strFlag(parsed.flags, "q") ?? rest[0],
        limit: intFlag(parsed.flags, "limit") ?? 20,
        offset: intFlag(parsed.flags, "offset") ?? 0,
      });
      printOut(res, asJson, () => {
        if (!res.rows.length) return "（没有匹配的记忆）";
        return res.rows.map((m) =>
          `#${m.id} [${m.kind}/${m.scope}] user=${m.user_id} · ${m.content}${m.to ? `（已失效）` : ""}`,
        ).join("\n");
      });
      return;
    }
    case "add": {
      const content = strFlag(parsed.flags, "content")?.trim();
      if (!content) throw new Error("memory add 需要 --content");
      const pool = strFlag(parsed.flags, "pool") || ensureAgyOriginPool(store);
      const user = strFlag(parsed.flags, "user") || inferDefaultUserId(store, cfg);
      const r = addMemory(store, {
        user,
        content,
        pool,
        kind: strFlag(parsed.flags, "kind") ?? "fact",
        scope: (strFlag(parsed.flags, "scope") as any) ?? "private",
        from: strFlag(parsed.flags, "from"),
        until: strFlag(parsed.flags, "until"),
        supersede: strFlag(parsed.flags, "supersede"),
      });
      printOut(r, asJson, () =>
        r.duplicate ? `已存在相同记忆 #${r.id}（未重复写入）` : `已写入记忆 #${r.id}${r.superseded ? `（顶掉旧记忆 #${r.superseded}）` : ""}`,
      );
      return;
    }
    case "update": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const r = updateMemory(store, {
        id,
        content: strFlag(parsed.flags, "content"),
        from: strFlag(parsed.flags, "from"),
      });
      printOut(r, asJson, () => `记忆 #${r.id} 已更新：${r.content}`);
      return;
    }
    case "expire":
    case "close": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const r = closeMemory(store, { id, at: strFlag(parsed.flags, "at") });
      printOut(r, asJson, () => `记忆 #${r.id} 已设为失效`);
      return;
    }
    default:
      throw new Error(`未知的 memory 子命令：${sub}`);
  }
}

function runKnowledgeCmd(store: Store, parsed: ParsedArgs, asJson: boolean): void {
  const [sub = "search", ...rest] = parsed.pos.slice(1);
  switch (sub) {
    case "search":
    case "list": {
      const rows = searchKnowledge(store, {
        q: strFlag(parsed.flags, "q") ?? rest[0],
        tag: strFlag(parsed.flags, "tag"),
        limit: intFlag(parsed.flags, "limit") ?? 20,
        all: boolFlag(parsed.flags, "all"),
      });
      printOut({ count: rows.length, rows }, asJson, () => {
        if (!rows.length) return "（没有匹配的知识条目）";
        return rows.map((k) =>
          `#${k.id} ${k.title}${k.tags.length ? ` [${k.tags.join(",")}]` : ""}${k.object_id ? ` (${k.object_id})` : ""}${k.retired ? "（已归档）" : ""}\n  ${k.body.replace(/\s+/g, " ").slice(0, 120)}`,
        ).join("\n");
      });
      return;
    }
    case "get": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const k = getKnowledge(store, id);
      printOut(k, asJson, () => [
        `# 知识 #${k.id}：${k.title}`,
        `- 标签：${k.tags.join(", ") || "（无）"}`,
        `- 关联对象：${k.object_id || "（无）"}`,
        "",
        k.body,
      ].join("\n"));
      return;
    }
    case "add": {
      const k = addKnowledge(store, {
        title: strFlag(parsed.flags, "title"),
        body: strFlag(parsed.flags, "body"),
        tags: strFlag(parsed.flags, "tags"),
        object_id: strFlag(parsed.flags, "object-id", "object_id"),
        pool: strFlag(parsed.flags, "pool"),
      });
      printOut(k, asJson, () => `已新增知识 #${k.id}：${k.title}`);
      return;
    }
    case "update": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const k = updateKnowledge(store, {
        id,
        title: strFlag(parsed.flags, "title"),
        body: strFlag(parsed.flags, "body"),
        tags: strFlag(parsed.flags, "tags"),
        object_id: strFlag(parsed.flags, "object-id", "object_id"),
      });
      printOut(k, asJson, () => `已更新知识 #${k.id}：${k.title}`);
      return;
    }
    case "archive": {
      const id = requirePositiveId(rest[0] ?? strFlag(parsed.flags, "id"));
      const k = archiveKnowledge(store, { id });
      printOut(k, asJson, () => `知识 #${k.id} 已归档`);
      return;
    }
    default:
      throw new Error(`未知的 knowledge 子命令：${sub}`);
  }
}

function fallbackPrivatePoolId(store: Store): string | null {
  const candidates = store.listPools()
    .filter((p) => p.kind === "private" && p.pool_id !== AGY_POOL_ID)
    .sort((a, b) => (b.last_msg_at ?? 0) - (a.last_msg_at ?? 0));
  return candidates[0]?.pool_id ?? null;
}

function parsePoolKinds(raw: string | undefined): Set<string> {
  const ALLOWED = new Set(["private", "task", "group", "schedule"]);
  const items = csvList(raw ?? "private,task");
  if (!items.length) return new Set(["private", "task"]);
  for (const k of items) {
    if (!ALLOWED.has(k)) throw new Error(`未知的池类型 ${k}（可选：private, task, group, schedule）`);
  }
  return new Set(items);
}

async function callDaemonApi<T = any>(
  cfg: Config,
  parsed: ParsedArgs,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<T> {
  const apiBase = (strFlag(parsed.flags, "api-url", "api_url") || `http://127.0.0.1:${cfg.api?.port ?? 3738}`).replace(/\/+$/, "");
  const token = strFlag(parsed.flags, "api-token", "api_token") || resolveApiToken(cfg);
  const res = await fetch(`${apiBase}${routePath}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return json.data as T;
}

async function runChatCmd(store: Store, cfg: Config, parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const [sub = "pools", ...rest] = parsed.pos.slice(1);
  switch (sub) {
    case "pools": {
      const rows = listPools(store, {
        includeArchived: boolFlag(parsed.flags, "archived"),
        mainPoolId: mainPoolId(cfg),
      });
      printOut({ count: rows.length, pools: rows }, asJson, () => {
        if (!rows.length) return "（没有会话池）";
        return rows.map((p) =>
          `${p.alias} [${p.kind}/${p.platform}]${p.is_main ? " [主聊天]" : ""} ${p.title || p.pool_id} · 未读 ${p.unread} 条 · 共 ${p.total} 条 · 最后 ${p.last_msg_local || "-"}${p.archived ? "（归档）" : ""}`,
        ).join("\n");
      });
      return;
    }
    case "unread": {
      const kinds = parsePoolKinds(strFlag(parsed.flags, "kinds"));
      const limit = intFlag(parsed.flags, "limit") ?? 50;
      const ack = boolFlag(parsed.flags, "ack");
      const mainId = mainPoolId(cfg);
      const pools = listPools(store, {
        includeArchived: boolFlag(parsed.flags, "archived"),
        mainPoolId: mainId,
      }).filter((p) => p.pool_id !== AGY_POOL_ID && kinds.has(p.kind) && p.unread > 0);

      const items = pools.map((p) => {
        const msgs = store.unread(p.pool_id, Math.max(1, limit));
        const maxSeq = store.maxSeq(p.pool_id);
        const task = p.task_id ? getTask(store, p.task_id) : null;
        if (ack && maxSeq > 0) {
          store.advanceCursor(p.pool_id, maxSeq);
        }
        return {
          alias: p.alias,
          pool_id: p.pool_id,
          kind: p.kind,
          platform: p.platform,
          title: p.title,
          is_main: p.is_main,
          unread: p.unread,
          cursor_before: p.cursor,
          cursor_after: ack ? Math.max(p.cursor, maxSeq) : p.cursor,
          acked: ack,
          task_id: p.task_id,
          task_name: p.task_name,
          task_status: p.task_status,
          projects: task ? taskProjectSlugs(task) : [],
          messages: msgs.map((m) => ({
            seq: m.seq,
            ts: m.ts,
            local: fmtLocal(m.ts),
            from_self: !!m.from_self,
            sender: store.userDisplayName(m.platform, m.sender_id) || m.sender_name,
            sender_id: m.sender_id,
            user_id: m.user_id,
            text: m.text,
            meta: m.meta ?? null,
          })),
        };
      });

      const totalUnread = items.reduce((sum, x) => sum + x.unread, 0);
      printOut({ kinds: [...kinds], acked: ack, pool_count: items.length, total_unread: totalUnread, pools: items }, asJson, () => {
        if (!items.length) {
          return `（${[...kinds].join("+")} 无未读消息）`;
        }
        const lines: string[] = [
          `# 未读消息（范围：${[...kinds].join("+")} · ${items.length} 个池 · 共 ${totalUnread} 条${ack ? " · 已推进游标" : ""}）`,
        ];
        for (const p of items) {
          const projTag = p.projects.length ? ` · 项目=[${p.projects.join(",")}]` : "";
          const taskTag = p.task_id ? ` · 任务=#${p.task_id}(${p.task_status})` : "";
          lines.push("", `## ${p.alias} [${p.kind}/${p.platform}]${p.is_main ? " [主聊天]" : ""} ${p.title || p.pool_id}（未读 ${p.unread} 条${taskTag}${projTag}）`);
          for (const m of p.messages) {
            lines.push(`- [${m.seq}] ${m.local} ${m.sender}：${m.text}`);
          }
        }
        return lines.join("\n");
      });
      return;
    }
    case "ack": {
      if (boolFlag(parsed.flags, "all")) {
        const kinds = parsePoolKinds(strFlag(parsed.flags, "kinds"));
        const targets = listPools(store, { includeArchived: boolFlag(parsed.flags, "archived") })
          .filter((p) => p.pool_id !== AGY_POOL_ID && kinds.has(p.kind) && p.unread > 0);
        const acked = targets.map((p) => {
          const maxSeq = store.maxSeq(p.pool_id);
          if (maxSeq > 0) store.advanceCursor(p.pool_id, maxSeq);
          return { alias: p.alias, pool_id: p.pool_id, kind: p.kind, seq: maxSeq };
        });
        printOut({ count: acked.length, acked }, asJson, () =>
          acked.length
            ? `已推进 ${acked.length} 个池游标：${acked.map((x) => `${x.alias}->#${x.seq}`).join(", ")}`
            : "（没有需要推进游标的未读池）",
        );
        return;
      }
      const ref = rest[0] ?? strFlag(parsed.flags, "pool");
      const pool = resolvePool(store, ref);
      const maxSeq = store.maxSeq(pool.pool_id);
      const seq = intFlag(parsed.flags, "seq") ?? maxSeq;
      if (seq > 0) store.advanceCursor(pool.pool_id, seq);
      const alias = store.poolAlias(pool.pool_id);
      printOut({ pool: alias, pool_id: pool.pool_id, cursor: store.getCursor(pool.pool_id) }, asJson, () =>
        `已推进 ${alias}（${pool.pool_id}）游标到 #${store.getCursor(pool.pool_id)}`,
      );
      return;
    }
    case "send": {
      const text = (strFlag(parsed.flags, "text", "content") ?? "").trim();
      if (!text) throw new Error("chat send 需要 --text <消息正文>");
      const explicitPool = rest[0] ?? strFlag(parsed.flags, "pool");
      const targetRef = explicitPool || mainPoolId(cfg) || fallbackPrivatePoolId(store);
      if (!targetRef) throw new Error("未找到可发送的目标私聊池（请显式传 <pool> 或在管理台配置主聊天）");
      const pool = resolvePool(store, targetRef);
      const sent = await callDaemonApi<{
        pool: string;
        pool_id: string;
        queued_for_review: boolean;
        review_id: string | null;
        sent_parts: unknown[];
      }>(cfg, parsed, "POST", `/v1/pools/${encodeURIComponent(pool.pool_id)}/send`, { text });
      printOut(sent, asJson, () =>
        sent.queued_for_review
          ? `消息已提交出站审核 → ${sent.pool}（review=${sent.review_id}）`
          : `已发送消息 → ${sent.pool}（${sent.pool_id}，共 ${sent.sent_parts.length} 段）`,
      );
      return;
    }
    case "recent": {
      const pool = rest[0] ?? strFlag(parsed.flags, "pool");
      if (!pool) throw new Error("chat recent 需要指定 <pool>（先用 chat pools 看别名，如 p1）");
      const r = readPool(store, pool, {
        limit: intFlag(parsed.flags, "limit") ?? 15,
        beforeSeq: intFlag(parsed.flags, "before-seq", "before_seq"),
      });
      printOut(r, asJson, () => [
        `会话池 ${r.pool}（共 ${r.total} 条）`,
        ...r.messages.map((m) => `[${m.seq}] ${m.local} ${m.sender}：${m.text}`),
      ].join("\n"));
      return;
    }
    case "search": {
      const kw = rest[0] ?? strFlag(parsed.flags, "q");
      if (!kw) throw new Error("chat search 需要关键词");
      const pool = strFlag(parsed.flags, "pool") ?? rest[1];
      if (!pool) throw new Error("chat search 需要 --pool <池别名或 pool_id>");
      const only = strFlag(parsed.flags, "only") as "self" | "other" | undefined;
      const r = searchPool(store, kw, pool, intFlag(parsed.flags, "limit") ?? 20, only);
      printOut(r, asJson, () => [
        `检索 ${r.pool} 关键词「${r.keyword}」命中 ${r.hits} 条${r.hint ? `（${r.hint}）` : ""}`,
        ...r.messages.map((m) => `[${m.seq}] ${m.local} ${m.sender}：${m.text}`),
      ].join("\n"));
      return;
    }
    default:
      throw new Error(`未知的 chat 子命令：${sub}`);
  }
}

function runWorkingMemoryCmd(cfg: Config, parsed: ParsedArgs, asJson: boolean): void {
  const [sub = "show"] = parsed.pos.slice(1);
  switch (sub) {
    case "show":
    case "read": {
      const state = readWorkingMemory(cfg);
      printOut(state, asJson, () => [
        `# UFA 工作记忆（${state.chars}/${state.limit} 字）· ${state.path}`,
        "",
        state.content || "（空）",
      ].join("\n"));
      return;
    }
    case "add": {
      const content = strFlag(parsed.flags, "content")?.trim();
      if (!content) throw new Error("working-memory add 需要 --content");
      const state = addWorkingMemory(cfg, content);
      printOut(state, asJson, () => `已追加工作记忆（当前 ${state.chars}/${state.limit} 字）`);
      return;
    }
    case "replace": {
      const oldText = strFlag(parsed.flags, "old")?.trim();
      const content = strFlag(parsed.flags, "content")?.trim();
      if (!oldText || !content) throw new Error("working-memory replace 需要 --old 与 --content");
      const state = replaceWorkingMemory(cfg, oldText, content);
      printOut(state, asJson, () => `已替换工作记忆条目（当前 ${state.chars}/${state.limit} 字）`);
      return;
    }
    case "remove": {
      const oldText = strFlag(parsed.flags, "old")?.trim();
      if (!oldText) throw new Error("working-memory remove 需要 --old");
      const r = removeWorkingMemory(cfg, oldText);
      printOut(r, asJson, () => `已删除 ${r.removed} 行工作记忆（当前 ${r.state.chars}/${r.state.limit} 字）`);
      return;
    }
    default:
      throw new Error(`未知的 working-memory 子命令：${sub}`);
  }
}

async function runBuiltinUfaCmd(store: Store, cfg: Config, parsed: ParsedArgs, asJson: boolean): Promise<void> {
  const [sub = "status"] = parsed.pos.slice(1);
  if (sub === "status") {
    const paused = store.isPaused();
    printOut({ paused, builtin_ufa_enabled: !paused }, asJson, () =>
      paused ? "内置 UFA：已关闭（仅收发入池，不自动唤醒）" : "内置 UFA：开启中（自动唤醒）",
    );
    return;
  }
  if (sub !== "on" && sub !== "off" && sub !== "pause" && sub !== "resume") {
    throw new Error('builtin-ufa 只支持 status / on / off');
  }
  const paused = sub === "off" || sub === "pause";
  let via = "db";
  // 若用户未显式覆盖 --db，优先走守护进程在线 API，确保运行日志同步留痕；API 未起时回退直写库
  if (!strFlag(parsed.flags, "db")) {
    try {
      await callDaemonApi(cfg, parsed, "PUT", "/v1/scheduler/paused", { paused });
      via = "api";
    } catch {
      store.setPaused(paused);
    }
  } else {
    store.setPaused(paused);
  }
  const current = store.isPaused();
  printOut({ paused: current, builtin_ufa_enabled: !current, via }, asJson, () =>
    current
      ? `内置 UFA 已关闭（via=${via}，消息与任务事件继续入池，不自动唤醒）`
      : `内置 UFA 已开启（via=${via}，恢复自动唤醒）`,
  );
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const [group = "help"] = parsed.pos;
  if (group === "help" || boolFlag(parsed.flags, "help") || parsed.pos[0] === "-h") {
    console.log(HELP);
    return;
  }

  const cfg = loadConfig();
  const dbPath = strFlag(parsed.flags, "db") || path.join(cfg.dataDir, "rabbit-bot.db");
  const asJson = boolFlag(parsed.flags, "json");
  const relay = boolFlag(parsed.flags, "relay");

  const store = new Store(dbPath);
  try {
    switch (group) {
      case "board":
      case "overview":
        await runBoard(store, cfg, parsed, asJson);
        return;
      case "task":
        await runTaskCmd(store, cfg, parsed, asJson, relay);
        return;
      case "approval":
        runApprovalCmd(store, parsed, asJson, relay);
        return;
      case "memory":
        runMemoryCmd(store, cfg, parsed, asJson);
        return;
      case "knowledge":
        runKnowledgeCmd(store, parsed, asJson);
        return;
      case "chat":
        await runChatCmd(store, cfg, parsed, asJson);
        return;
      case "working-memory":
        runWorkingMemoryCmd(cfg, parsed, asJson);
        return;
      case "builtin-ufa":
        await runBuiltinUfaCmd(store, cfg, parsed, asJson);
        return;
      default:
        throw new Error(`未知命令组：${group}\n\n${HELP}`);
    }
  } finally {
    store.close();
  }
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
