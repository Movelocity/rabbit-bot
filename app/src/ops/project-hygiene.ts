/**
 * 项目定期整理检查（确定性扫描，零 LLM 成本）：
 * 工作日晚上 8 点由框架扫描各项目文档体量（plan.md / context.md）与未整理任务跨度，
 * 达标时向常驻日程池（schedule）写一条系统建议，点名推荐技能与高质量 worker，
 * 让 UFA 走 `task create`（pending_approval）推审批单，用户审批通过后再派高质量 worker 执行。
 */
import fs from "node:fs";
import path from "node:path";
import { APP_ROOT, type Config } from "../config.ts";
import type { Store } from "../core/db.ts";
import { isExecutor, type Executor } from "../core/executor.ts";
import { matchProjectSlugByWorkDir, projectPathEntries } from "../core/project-match.ts";
import { projectsDir, runtimeDir, runtimePath } from "../core/runtime.ts";
import { appendScheduleSystemMessage } from "../core/schedules.ts";
import { listTasks, PROJECT_OBJECT_PREFIX, taskProjectSlugs, type Task } from "../core/tasks.ts";
import { dayKey } from "../core/time.ts";
import { DEFAULT_AGY_WORKER_MODEL } from "./agy.ts";
import { loadBusinessMap } from "./business-map.ts";
import { listExecutors, type ExecutorInfo } from "./executors.ts";
import { parseProjectIndex } from "./projects.ts";
import { skillsRoot } from "./skills.ts";
import { readWorkingMemory, WORKING_MEMORY_MAX_CHARS } from "../core/working-memory.ts";

export interface ProjectHygieneSettings {
  /** 总开关（默认关，需手动开启） */
  enabled: boolean;
  /** 仅在工作日（周一~周五）定时触发，默认 true */
  workdaysOnly: boolean;
  /** 触发时刻（本地时区，默认 20:00） */
  hour: number;
  minute: number;
  /** 触发时间窗宽度（分钟，默认 120：20:00~21:59 内未扫过会补扫） */
  windowMinutes: number;
  /** plan.md 触发阈值 */
  planMaxBytes: number;
  planMaxLines: number;
  /** context.md 触发阈值 */
  contextMaxBytes: number;
  contextMaxLines: number;
  /** 主 Agent 工作记忆 memory.md 触发阈值（字数；系统提示词默认只注入前 4000 字） */
  workingMemoryMaxChars: number;
  /** 未整理任务：同时满足「至少 N 条 + 跨度 ≥ D 天」，或单项目积压达硬上限 */
  taskMinCount: number;
  taskMinSpanDays: number;
  taskHardCount: number;
  /** 同一项目两次提醒冷却天数（若期间文档又明显增长 ≥2KB 或新增任务 ≥taskMinCount 会提前解除） */
  cooldownDays: number;
  /** 单次日程推荐最多列几个最需要整理的项目（防审批单刷屏） */
  maxProjectsPerNotify: number;
  /** 推荐读取的技能名 */
  skillName: string;
  /** 可选显式指定推荐的高质量执行器与模型；留空按可用执行器自动优选 */
  recommendedExecutor: string;
  recommendedModel: string;
}

export interface ProjectHygieneProjectState {
  lastNotifiedAt: number;
  planBytes: number;
  contextBytes: number;
  maxTaskId: number;
}

export interface ProjectHygieneState {
  lastScanDay: string;
  lastScanAt: number;
  lastNotifyAt: number;
  lastOutcome: string;
  projects: Record<string, ProjectHygieneProjectState>;
  workingMemory?: {
    lastNotifiedAt: number;
    chars: number;
  };
}

export interface WorkingMemoryHygieneFinding {
  path: string;
  chars: number;
  bytes: number;
  lines: number;
  limit: number;
  systemLimit: number;
  truncated: boolean;
  pendingTaskId: number | null;
  triggered: boolean;
  suppressed: "active-task" | "cooldown" | null;
  notify: boolean;
  reason: string | null;
}

export interface ProjectHygieneFinding {
  slug: string;
  title: string;
  status: string;
  hasMapObject: boolean;
  planBytes: number;
  planLines: number;
  planDoneCount: number;
  contextBytes: number;
  contextLines: number;
  historyExists: boolean;
  historyBytes: number;
  watermarkTaskId: number | null;
  extraDocCount: number;
  extraDocBytes: number;
  totalTaskCount: number;
  unorganizedTaskCount: number;
  settledTaskCount: number;
  activeTaskCount: number;
  minTaskAt: number | null;
  maxTaskAt: number | null;
  taskSpanDays: number;
  maxTaskId: number;
  pendingHygieneTaskId: number | null;
  triggered: boolean;
  suppressed: "active-task" | "cooldown" | null;
  notify: boolean;
  score: number;
  reasons: string[];
}

export interface RecommendedWorker {
  executor: Executor;
  model: string;
  alternatives: string[];
  reason: string;
}

export interface ProjectHygieneReport {
  scannedAt: number;
  day: string;
  projects: ProjectHygieneFinding[];
  workingMemory: WorkingMemoryHygieneFinding;
  triggeredCount: number;
  notifyProjects: ProjectHygieneFinding[];
  recommendedWorker: RecommendedWorker;
}

export interface ProjectHygieneRunResult {
  ran: boolean;
  notified: boolean;
  outcome: string;
  report: ProjectHygieneReport | null;
  messageText?: string;
}

export const DEFAULT_PROJECT_HYGIENE_SETTINGS: ProjectHygieneSettings = {
  enabled: false,
  workdaysOnly: true,
  hour: 20,
  minute: 0,
  windowMinutes: 120,
  planMaxBytes: 6144,
  planMaxLines: 80,
  contextMaxBytes: 10240,
  contextMaxLines: 120,
  workingMemoryMaxChars: WORKING_MEMORY_MAX_CHARS,
  taskMinCount: 20,
  taskMinSpanDays: 14,
  taskHardCount: 80,
  cooldownDays: 7,
  maxProjectsPerNotify: 3,
  skillName: "project-hygiene",
  recommendedExecutor: "",
  recommendedModel: "",
};

export const EMPTY_PROJECT_HYGIENE_STATE: ProjectHygieneState = {
  lastScanDay: "",
  lastScanAt: 0,
  lastNotifyAt: 0,
  lastOutcome: "",
  projects: {},
};

const ACTIVE_TASK_STATUSES = new Set(["pending_approval", "pending", "running", "claimed", "queued"]);
const SETTLED_TASK_STATUSES = new Set(["done", "failed", "cancelled"]);
const WORKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);
const QUALITY_WORKER_ORDER: Executor[] = ["agy", "claude", "codex", "opencode"];
const COOLDOWN_DOC_GROWTH_BYTES = 2048;
const COOLDOWN_WM_GROWTH_CHARS = 1000;

function settingsFile(cfg: Config): string {
  return runtimePath(cfg, "project-hygiene.json");
}

function stateFile(cfg: Config): string {
  return runtimePath(cfg, "project-hygiene-state.json");
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function atomicWrite(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function pickInt(raw: Record<string, unknown>, key: string, min: number, max: number, fallback: number): number {
  const v = raw[key];
  if (v === undefined || v === null) return fallback;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} 必须是 ${min}~${max} 的整数`);
  return n;
}

function pickStr(raw: Record<string, unknown>, key: string, maxLen: number, fallback: string): string {
  const v = raw[key];
  if (v === undefined || v === null) return fallback;
  return String(v).trim().slice(0, maxLen);
}

export function effectiveProjectHygieneSettings(cfg: Config): ProjectHygieneSettings {
  const raw = readJson(settingsFile(cfg));
  const base = DEFAULT_PROJECT_HYGIENE_SETTINGS;
  if (!raw) return { ...base };
  try {
    const recExec = pickStr(raw, "recommendedExecutor", 40, base.recommendedExecutor);
    return {
      enabled: raw.enabled === undefined ? base.enabled : raw.enabled === true,
      workdaysOnly: raw.workdaysOnly === undefined ? base.workdaysOnly : raw.workdaysOnly === true,
      hour: pickInt(raw, "hour", 0, 23, base.hour),
      minute: pickInt(raw, "minute", 0, 59, base.minute),
      windowMinutes: pickInt(raw, "windowMinutes", 1, 720, base.windowMinutes),
      planMaxBytes: pickInt(raw, "planMaxBytes", 512, 1_048_576, base.planMaxBytes),
      planMaxLines: pickInt(raw, "planMaxLines", 10, 10_000, base.planMaxLines),
      contextMaxBytes: pickInt(raw, "contextMaxBytes", 512, 1_048_576, base.contextMaxBytes),
      contextMaxLines: pickInt(raw, "contextMaxLines", 10, 10_000, base.contextMaxLines),
      workingMemoryMaxChars: pickInt(raw, "workingMemoryMaxChars", 500, 200_000, base.workingMemoryMaxChars),
      taskMinCount: pickInt(raw, "taskMinCount", 1, 10_000, base.taskMinCount),
      taskMinSpanDays: pickInt(raw, "taskMinSpanDays", 0, 3650, base.taskMinSpanDays),
      taskHardCount: pickInt(raw, "taskHardCount", 1, 10_000, base.taskHardCount),
      cooldownDays: pickInt(raw, "cooldownDays", 0, 365, base.cooldownDays),
      maxProjectsPerNotify: pickInt(raw, "maxProjectsPerNotify", 1, 20, base.maxProjectsPerNotify),
      skillName: pickStr(raw, "skillName", 80, base.skillName) || base.skillName,
      recommendedExecutor: !recExec || isExecutor(recExec) ? recExec : "",
      recommendedModel: pickStr(raw, "recommendedModel", 120, base.recommendedModel),
    };
  } catch {
    return { ...base };
  }
}

export function validateProjectHygieneSettings(raw: unknown): ProjectHygieneSettings {
  if (!raw || typeof raw !== "object") throw new Error("设置要是一个对象");
  const x = raw as Record<string, unknown>;
  const base = DEFAULT_PROJECT_HYGIENE_SETTINGS;
  const skillName = pickStr(x, "skillName", 80, base.skillName);
  if (!skillName || !/^[a-z0-9][a-z0-9_-]*$/i.test(skillName)) {
    throw new Error("skillName 只能包含字母、数字、下划线或短横线");
  }
  const recExec = pickStr(x, "recommendedExecutor", 40, base.recommendedExecutor);
  if (recExec && !isExecutor(recExec)) {
    throw new Error("recommendedExecutor 无效");
  }
  return {
    enabled: x.enabled === undefined ? base.enabled : x.enabled === true,
    workdaysOnly: x.workdaysOnly === undefined ? base.workdaysOnly : x.workdaysOnly === true,
    hour: pickInt(x, "hour", 0, 23, base.hour),
    minute: pickInt(x, "minute", 0, 59, base.minute),
    windowMinutes: pickInt(x, "windowMinutes", 1, 720, base.windowMinutes),
    planMaxBytes: pickInt(x, "planMaxBytes", 512, 1_048_576, base.planMaxBytes),
    planMaxLines: pickInt(x, "planMaxLines", 10, 10_000, base.planMaxLines),
    contextMaxBytes: pickInt(x, "contextMaxBytes", 512, 1_048_576, base.contextMaxBytes),
    contextMaxLines: pickInt(x, "contextMaxLines", 10, 10_000, base.contextMaxLines),
    workingMemoryMaxChars: pickInt(x, "workingMemoryMaxChars", 500, 200_000, base.workingMemoryMaxChars),
    taskMinCount: pickInt(x, "taskMinCount", 1, 10_000, base.taskMinCount),
    taskMinSpanDays: pickInt(x, "taskMinSpanDays", 0, 3650, base.taskMinSpanDays),
    taskHardCount: pickInt(x, "taskHardCount", 1, 10_000, base.taskHardCount),
    cooldownDays: pickInt(x, "cooldownDays", 0, 365, base.cooldownDays),
    maxProjectsPerNotify: pickInt(x, "maxProjectsPerNotify", 1, 20, base.maxProjectsPerNotify),
    skillName,
    recommendedExecutor: recExec,
    recommendedModel: pickStr(x, "recommendedModel", 120, base.recommendedModel),
  };
}

export function saveProjectHygieneSettings(cfg: Config, s: ProjectHygieneSettings): void {
  atomicWrite(settingsFile(cfg), { ...s, updated_at: new Date().toISOString() });
}

export function loadProjectHygieneState(cfg: Config): ProjectHygieneState {
  const raw = readJson(stateFile(cfg));
  if (!raw) return { ...EMPTY_PROJECT_HYGIENE_STATE, projects: {} };
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const projects: Record<string, ProjectHygieneProjectState> = {};
  if (raw.projects && typeof raw.projects === "object") {
    for (const [slug, val] of Object.entries(raw.projects as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const p = val as Record<string, unknown>;
      projects[slug] = {
        lastNotifiedAt: num(p.lastNotifiedAt),
        planBytes: num(p.planBytes),
        contextBytes: num(p.contextBytes),
        maxTaskId: num(p.maxTaskId),
      };
    }
  }
  const wmRaw = raw.workingMemory && typeof raw.workingMemory === "object"
    ? (raw.workingMemory as Record<string, unknown>)
    : null;
  return {
    lastScanDay: typeof raw.lastScanDay === "string" ? raw.lastScanDay : "",
    lastScanAt: num(raw.lastScanAt),
    lastNotifyAt: num(raw.lastNotifyAt),
    lastOutcome: typeof raw.lastOutcome === "string" ? raw.lastOutcome : "",
    projects,
    ...(wmRaw ? { workingMemory: { lastNotifiedAt: num(wmRaw.lastNotifiedAt), chars: num(wmRaw.chars) } } : {}),
  };
}

export function saveProjectHygieneState(cfg: Config, s: ProjectHygieneState): void {
  atomicWrite(stateFile(cfg), s);
}

/** 启动时从仓库补齐内置 `project-hygiene` 技能（已有运行时版本时不覆盖）。 */
export function ensureProjectHygieneSkill(cfg: Config): string | null {
  const target = path.join(skillsRoot(cfg), "project-hygiene", "SKILL.md");
  if (fs.existsSync(target)) return null;
  const src = path.resolve(APP_ROOT, "..", "skills", "rabbit-bot", "project-hygiene", "SKILL.md");
  if (!fs.existsSync(src)) return null;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(src, target);
    return target;
  } catch {
    return null;
  }
}

export interface LocalTimeParts {
  day: string;
  weekday: string;
  hour: number;
  minute: number;
  isWorkday: boolean;
}

export function localTimeParts(now: number, tz = "Asia/Shanghai"): LocalTimeParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(now));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = Number(map.hour ?? 0) % 24;
  const minute = Number(map.minute ?? 0);
  const weekday = map.weekday ?? "";
  return {
    day: `${map.year}-${map.month}-${map.day}`,
    weekday,
    hour,
    minute,
    isWorkday: WORKDAYS.has(weekday),
  };
}

/** 纯函数：当前时刻是否到达定期项目整理检查窗口（且今天未检查过）。 */
export function projectHygieneDue(
  settings: ProjectHygieneSettings,
  state: Pick<ProjectHygieneState, "lastScanDay">,
  now: number,
  tz = "Asia/Shanghai",
): boolean {
  if (!settings.enabled) return false;
  const t = localTimeParts(now, tz);
  if (settings.workdaysOnly && !t.isWorkday) return false;
  if (state.lastScanDay === t.day) return false;
  const curMin = t.hour * 60 + t.minute;
  const startMin = settings.hour * 60 + settings.minute;
  const endMin = startMin + settings.windowMinutes;
  return curMin >= startMin && curMin < endMin;
}

function readTextSafe(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

function statSafe(file: string): fs.Stats | null {
  try { return fs.statSync(file); } catch { return null; }
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n?/g, "\n").split("\n").length;
}

function countDoneItems(planText: string): number {
  if (!planText) return 0;
  let inDone = false;
  let count = 0;
  for (const line of planText.replace(/\r\n?/g, "\n").split("\n")) {
    const s = line.trim();
    if (/^#{1,3}\s+/.test(s)) {
      inDone = /已完成|历史完成/.test(s);
      continue;
    }
    if (inDone && /^(?:\d+\.|[-*])\s+/.test(s)) count++;
  }
  return count;
}

/** 解析 `history.md` 中的整理水位：`<!-- project-hygiene: max_task_id=549 at=2026-12-10 -->`。 */
export function parseHygieneWatermarkTaskId(historyText: string): number | null {
  if (!historyText) return null;
  let maxId: number | null = null;
  const re = /<!--\s*project-hygiene:([^>]*?)-->/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(historyText)) !== null) {
    const inner = m[1];
    const idMatch = /(?:max_task_id|last_task_id)\s*=\s*(\d+)/i.exec(inner);
    if (idMatch) {
      const n = Number(idMatch[1]);
      if (Number.isInteger(n) && n >= 0) maxId = maxId === null ? n : Math.max(maxId, n);
    }
  }
  return maxId;
}

function headingTitle(raw: string): string {
  for (const line of String(raw ?? "").split("\n")) {
    const m = /^#\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    return m[1].trim().replace(/\s*·\s*(计划|项目上下文)\s*$/, "").trim();
  }
  return "";
}

function isHygieneTask(t: Pick<Task, "name" | "goal">, skillName: string): boolean {
  const hay = `${t.name ?? ""} ${t.goal ?? ""}`.toLowerCase();
  if (skillName && hay.includes(skillName.toLowerCase())) return true;
  return /整理.*项目|项目.*整理|项目数据整理|文档瘦身|冷热分层/.test(hay);
}

function isWorkingMemoryHygieneTask(t: Pick<Task, "name" | "goal" | "files">): boolean {
  const hay = `${t.name ?? ""} ${t.goal ?? ""} ${t.files ?? ""}`.toLowerCase();
  return /memory\.md|工作记忆/.test(hay) && /整理|清理|瘦身|压缩|归档|hygiene/.test(hay);
}

function fmtKb(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

/** 根据显式配置或本机可用执行器挑选推荐的高质量 worker。 */
export function pickRecommendedWorker(
  settings: ProjectHygieneSettings,
  executors: ExecutorInfo[] = listExecutors(),
): RecommendedWorker {
  const avail = new Map(executors.filter((e) => e.available).map((e) => [e.name, e]));
  if (settings.recommendedExecutor && isExecutor(settings.recommendedExecutor)) {
    const exec = settings.recommendedExecutor;
    const model = settings.recommendedModel || (exec === "agy" ? DEFAULT_AGY_WORKER_MODEL : "");
    const alts = QUALITY_WORKER_ORDER.filter((x) => x !== exec && avail.has(x));
    return {
      executor: exec,
      model,
      alternatives: alts,
      reason: "按项目整理配置指定的高质量执行器",
    };
  }
  for (const cand of QUALITY_WORKER_ORDER) {
    if (!avail.has(cand)) continue;
    const model = settings.recommendedModel || (cand === "agy" ? DEFAULT_AGY_WORKER_MODEL : "");
    const alts = QUALITY_WORKER_ORDER.filter((x) => x !== cand && avail.has(x));
    return {
      executor: cand,
      model,
      alternatives: alts,
      reason: cand === "opencode" ? "未探测到更高阶执行器，回退 opencode" : "探测到可用高质量执行器",
    };
  }
  return {
    executor: "claude",
    model: settings.recommendedModel || "",
    alternatives: ["agy", "codex"],
    reason: "执行器尚未完成冷启动探测，按高质量优先级默认推荐",
  };
}

/** 扫描 `shared/projects/` 文档体量与各项目未整理任务跨度，返回完整体检报告。 */
export function scanProjectHygiene(
  store: Store,
  cfg: Config,
  settings: ProjectHygieneSettings = effectiveProjectHygieneSettings(cfg),
  now = Date.now(),
  state: ProjectHygieneState = loadProjectHygieneState(cfg),
  opts: { executors?: ExecutorInfo[] } = {},
): ProjectHygieneReport {
  const tz = cfg.timezone || "Asia/Shanghai";
  const dir = projectsDir(cfg);
  const index = parseProjectIndex(readTextSafe(path.join(dir, "INDEX.md")));
  const map = loadBusinessMap(store);
  const pathEntries = map ? projectPathEntries([...map.byId.values()]) : [];

  const dirSlugs: string[] = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith(".")) dirSlugs.push(e.name);
    }
  } catch {
    // shared/projects 尚未创建时视为没有项目
  }

  const allTasks = listTasks(store);
  const tasksBySlug = new Map<string, Task[]>();
  let pendingWmTaskId: number | null = null;
  for (const t of allTasks) {
    if (ACTIVE_TASK_STATUSES.has(t.status) && isWorkingMemoryHygieneTask(t)) {
      pendingWmTaskId = t.id;
    }
    let slugs = taskProjectSlugs(t);
    if (!slugs.length && pathEntries.length && t.work_dir) {
      const matched = matchProjectSlugByWorkDir(t.work_dir, pathEntries);
      if (matched) slugs = [matched];
    }
    for (const slug of slugs) {
      const list = tasksBySlug.get(slug);
      if (list) list.push(t);
      else tasksBySlug.set(slug, [t]);
    }
  }

  const allSlugs = new Set<string>([...dirSlugs, ...tasksBySlug.keys()]);
  const findings: ProjectHygieneFinding[] = [];
  const cooldownMs = settings.cooldownDays * 86_400_000;

  for (const slug of [...allSlugs].sort()) {
    const projDir = path.join(dir, slug);
    const dirStat = statSafe(projDir);
    const hasDir = !!dirStat?.isDirectory();
    const planPath = path.join(projDir, "plan.md");
    const contextPath = path.join(projDir, "context.md");
    const historyPath = path.join(projDir, "history.md");

    const planText = hasDir ? readTextSafe(planPath) : "";
    const contextText = hasDir ? readTextSafe(contextPath) : "";
    const historyStat = hasDir ? statSafe(historyPath) : null;
    const historyText = historyStat?.isFile() ? readTextSafe(historyPath) : "";

    const planBytes = Buffer.byteLength(planText, "utf8");
    const planLines = countLines(planText);
    const planDoneCount = countDoneItems(planText);
    const contextBytes = Buffer.byteLength(contextText, "utf8");
    const contextLines = countLines(contextText);
    const historyExists = !!historyStat?.isFile();
    const historyBytes = historyExists ? historyStat!.size : 0;
    const historyMtimeMs = historyExists ? historyStat!.mtimeMs : 0;
    const watermarkTaskId = parseHygieneWatermarkTaskId(historyText);

    let extraDocCount = 0;
    let extraDocBytes = 0;
    if (hasDir) {
      try {
        for (const e of fs.readdirSync(projDir, { withFileTypes: true })) {
          if (!e.isFile()) continue;
          if (e.name === "plan.md" || e.name === "context.md" || e.name === "history.md") continue;
          if (!e.name.endsWith(".md")) continue;
          const st = statSafe(path.join(projDir, e.name));
          if (st?.isFile()) {
            extraDocCount++;
            extraDocBytes += st.size;
          }
        }
      } catch { /* ignore */ }
    }

    const matchedTasks = tasksBySlug.get(slug) ?? [];
    const unorganized = matchedTasks.filter((t) => {
      if (watermarkTaskId !== null) return t.id > watermarkTaskId;
      if (historyMtimeMs > 0) return (t.updated_at || t.created_at) > historyMtimeMs;
      return true;
    });

    let settledTaskCount = 0;
    let activeTaskCount = 0;
    let minTaskAt: number | null = null;
    let maxTaskAt: number | null = null;
    let maxTaskId = 0;
    let pendingHygieneTaskId: number | null = null;

    for (const t of matchedTasks) {
      if (t.id > maxTaskId) maxTaskId = t.id;
      if (ACTIVE_TASK_STATUSES.has(t.status) && isHygieneTask(t, settings.skillName)) {
        pendingHygieneTaskId = t.id;
      }
    }

    for (const t of unorganized) {
      if (SETTLED_TASK_STATUSES.has(t.status)) settledTaskCount++;
      else if (ACTIVE_TASK_STATUSES.has(t.status)) activeTaskCount++;
      const start = t.created_at || t.start_at || 0;
      const end = t.updated_at || t.end_at || start;
      if (start > 0) minTaskAt = minTaskAt === null ? start : Math.min(minTaskAt, start);
      if (end > 0) maxTaskAt = maxTaskAt === null ? end : Math.max(maxTaskAt, end);
    }

    const spanMs = minTaskAt !== null && maxTaskAt !== null && maxTaskAt > minTaskAt ? maxTaskAt - minTaskAt : 0;
    const taskSpanDays = Math.round((spanMs / 86_400_000) * 10) / 10;

    const reasons: string[] = [];
    if (planBytes >= settings.planMaxBytes || planLines >= settings.planMaxLines) {
      reasons.push(`plan.md ${fmtKb(planBytes)}/${planLines}行（阈值 ${fmtKb(settings.planMaxBytes)}/${settings.planMaxLines}行）`);
    }
    if (contextBytes >= settings.contextMaxBytes || contextLines >= settings.contextMaxLines) {
      reasons.push(`context.md ${fmtKb(contextBytes)}/${contextLines}行（阈值 ${fmtKb(settings.contextMaxBytes)}/${settings.contextMaxLines}行）`);
    }
    const taskCount = unorganized.length;
    if ((taskCount >= settings.taskMinCount && taskSpanDays >= settings.taskMinSpanDays) || taskCount >= settings.taskHardCount) {
      const spanRange = minTaskAt && maxTaskAt ? `${dayKey(minTaskAt, tz)} ~ ${dayKey(maxTaskAt, tz)}` : "-";
      reasons.push(`未整理任务 ${taskCount} 条、跨度 ${taskSpanDays} 天（${spanRange}）`);
    }

    const triggered = reasons.length > 0;
    let suppressed: ProjectHygieneFinding["suppressed"] = null;
    if (triggered) {
      if (pendingHygieneTaskId !== null) {
        suppressed = "active-task";
      } else {
        const prev = state.projects[slug];
        if (prev && cooldownMs > 0 && now - prev.lastNotifiedAt < cooldownMs) {
          const docGrew = planBytes >= prev.planBytes + COOLDOWN_DOC_GROWTH_BYTES
            || contextBytes >= prev.contextBytes + COOLDOWN_DOC_GROWTH_BYTES;
          const taskGrew = maxTaskId - prev.maxTaskId >= settings.taskMinCount;
          if (!docGrew && !taskGrew) suppressed = "cooldown";
        }
      }
    }

    const score = (planBytes / Math.max(1, settings.planMaxBytes)) * 100
      + (contextBytes / Math.max(1, settings.contextMaxBytes)) * 80
      + (taskCount / Math.max(1, settings.taskMinCount)) * 40
      + (taskSpanDays / Math.max(1, settings.taskMinSpanDays || 14)) * 20;

    const row = index.get(slug);
    const title = row?.title || headingTitle(contextText) || headingTitle(planText) || slug;
    const hasMapObject = map ? map.byId.has(`${PROJECT_OBJECT_PREFIX}${slug}`) : false;

    findings.push({
      slug,
      title,
      status: row?.status || "",
      hasMapObject,
      planBytes,
      planLines,
      planDoneCount,
      contextBytes,
      contextLines,
      historyExists,
      historyBytes,
      watermarkTaskId,
      extraDocCount,
      extraDocBytes,
      totalTaskCount: matchedTasks.length,
      unorganizedTaskCount: taskCount,
      settledTaskCount,
      activeTaskCount,
      minTaskAt,
      maxTaskAt,
      taskSpanDays,
      maxTaskId,
      pendingHygieneTaskId,
      triggered,
      suppressed,
      notify: triggered && suppressed === null,
      score: Math.round(score * 10) / 10,
      reasons,
    });
  }

  const wm = readWorkingMemory(cfg);
  const wmBytes = Buffer.byteLength(wm.content, "utf8");
  const wmLines = countLines(wm.content);
  const wmTriggered = wm.chars > settings.workingMemoryMaxChars;
  let wmSuppressed: WorkingMemoryHygieneFinding["suppressed"] = null;
  if (wmTriggered) {
    if (pendingWmTaskId !== null) {
      wmSuppressed = "active-task";
    } else if (
      state.workingMemory
      && cooldownMs > 0
      && now - state.workingMemory.lastNotifiedAt < cooldownMs
      && wm.chars < state.workingMemory.chars + COOLDOWN_WM_GROWTH_CHARS
    ) {
      wmSuppressed = "cooldown";
    }
  }
  const workingMemory: WorkingMemoryHygieneFinding = {
    path: wm.path,
    chars: wm.chars,
    bytes: wmBytes,
    lines: wmLines,
    limit: settings.workingMemoryMaxChars,
    systemLimit: wm.limit,
    truncated: wm.truncated,
    pendingTaskId: pendingWmTaskId,
    triggered: wmTriggered,
    suppressed: wmSuppressed,
    notify: wmTriggered && wmSuppressed === null,
    reason: wmTriggered
      ? `memory.md ${wm.chars} 字 / ${fmtKb(wmBytes)}（超过阈值 ${settings.workingMemoryMaxChars} 字${wm.truncated ? "，系统提示已截断后半段" : ""}）`
      : null,
  };

  const notifyProjects = findings
    .filter((f) => f.notify)
    .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
    .slice(0, settings.maxProjectsPerNotify);

  return {
    scannedAt: now,
    day: dayKey(now, tz),
    projects: findings.sort((a, b) => Number(b.triggered) - Number(a.triggered) || b.score - a.score || a.slug.localeCompare(b.slug)),
    workingMemory,
    triggeredCount: findings.filter((f) => f.triggered).length + (wmTriggered ? 1 : 0),
    notifyProjects,
    recommendedWorker: pickRecommendedWorker(settings, opts.executors),
  };
}

/** 生成放进日程池（schedule）的系统建议消息。 */
export function formatProjectHygieneScheduleMessage(
  report: ProjectHygieneReport,
  settings: ProjectHygieneSettings,
  cfg: Config,
): string {
  const rtDir = runtimeDir(cfg);
  const w = report.recommendedWorker;
  const workerLine = w.model
    ? `executor="${w.executor}"、model="${w.model}"`
    : `executor="${w.executor}"`;
  const altLine = w.alternatives.length ? `（备选高质量 worker：${w.alternatives.join(" / ")}；避免使用轻量快速模型）` : "";

  const lines: string[] = [
    `〔系统〕项目数据整理建议（${report.day} 例行扫描）：检测到以下工作记忆或项目数据达到整理条件：`,
    "",
  ];
  if (report.workingMemory.notify && report.workingMemory.reason) {
    lines.push(
      `- **主 Agent 工作记忆（memory.md）**：${report.workingMemory.reason}〔请单建任务清理：files=["memory.md"]，把单项目任务流水迁回对应 projects/<slug>/ 并压回 ${report.workingMemory.systemLimit} 字以内〕`,
    );
  }
  for (const p of report.notifyProjects) {
    const titlePart = p.title && p.title !== p.slug ? `（${p.title}）` : "";
    const mapNote = p.hasMapObject ? `objects=["project:${p.slug}"]` : `地图无 project:${p.slug}，请用 files 引用文档路径`;
    lines.push(`- **${p.slug}**${titlePart}：${p.reasons.join("；")}〔${mapNote}〕`);
  }
  lines.push(
    "",
    "处理要求（请通过建审批任务让主人审批后交由高质量 worker 执行，不要自己直接在沙盒大改）：",
    `1. 先读技能规范：\`skills/${settings.skillName}/SKILL.md\``,
    `2. 确认无重复待审/在跑整理任务后，逐项调 \`task\` \`action=create\`（\`work_dir\` 填 \`${rtDir}\`），系统会自动发送审批单给主人；建单完成后本轮 \`chat\` \`action=skip\` 即可。`,
    `3. **建议选用高质量 worker**：${workerLine}${altLine}，确保工作记忆拆分、三层冷热文档整理、遗忘过滤与旧任务提炼的准确性。`,
  );
  return lines.join("\n");
}

/**
 * 执行一次检查：
 * - `force=false`（日程 tick 定时调用）：仅在工作日到达时间窗且今日未扫过时执行；
 * - `force=true`（API 手动触发）：立即扫描，达标即写入日程池（可选 dryRun 仅预览不写消息）。
 */
export function runProjectHygieneScan(
  store: Store,
  cfg: Config,
  opts: {
    now?: number;
    force?: boolean;
    dryRun?: boolean;
    executors?: ExecutorInfo[];
  } = {},
): ProjectHygieneRunResult {
  const now = opts.now ?? Date.now();
  const tz = cfg.timezone || "Asia/Shanghai";
  const settings = effectiveProjectHygieneSettings(cfg);
  const state = loadProjectHygieneState(cfg);

  if (!opts.force && !projectHygieneDue(settings, state, now, tz)) {
    return { ran: false, notified: false, outcome: "not-due", report: null };
  }

  const report = scanProjectHygiene(store, cfg, settings, now, state, { executors: opts.executors });
  if (opts.dryRun) {
    return {
      ran: true,
      notified: false,
      outcome: report.notifyProjects.length ? `dry-run:${report.notifyProjects.length}` : "dry-run:clean",
      report,
    };
  }

  let notified = false;
  let messageText: string | undefined;
  let outcome = report.triggeredCount > 0 ? "suppressed" : "clean";
  const nextProjects = { ...state.projects };
  let nextWorkingMemory = state.workingMemory;
  const shouldNotify = report.notifyProjects.length > 0 || report.workingMemory.notify;

  if (shouldNotify) {
    messageText = formatProjectHygieneScheduleMessage(report, settings, cfg);
    const targets = [
      ...(report.workingMemory.notify ? ["working-memory"] : []),
      ...report.notifyProjects.map((p) => p.slug),
    ];
    appendScheduleSystemMessage(store, messageText, {
      ts: now,
      msgIdPrefix: "project-hygiene",
      meta: {
        kind: "project_hygiene",
        day: report.day,
        skill: settings.skillName,
        projects: report.notifyProjects.map((p) => p.slug),
        working_memory: report.workingMemory.notify,
        recommended_executor: report.recommendedWorker.executor,
        recommended_model: report.recommendedWorker.model,
      },
    });
    notified = true;
    outcome = `notified:${targets.join(",")}`;
    for (const p of report.notifyProjects) {
      nextProjects[p.slug] = {
        lastNotifiedAt: now,
        planBytes: p.planBytes,
        contextBytes: p.contextBytes,
        maxTaskId: p.maxTaskId,
      };
    }
    if (report.workingMemory.notify) {
      nextWorkingMemory = {
        lastNotifiedAt: now,
        chars: report.workingMemory.chars,
      };
    }
  }

  saveProjectHygieneState(cfg, {
    lastScanDay: report.day,
    lastScanAt: now,
    lastNotifyAt: notified ? now : state.lastNotifyAt,
    lastOutcome: outcome,
    projects: nextProjects,
    ...(nextWorkingMemory ? { workingMemory: nextWorkingMemory } : {}),
  });

  return { ran: true, notified, outcome, report, messageText };
}
