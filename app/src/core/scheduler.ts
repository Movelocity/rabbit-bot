/**
 * 调度器（纯代码）：
 * - tick：默认 3 分钟；活跃对话期间缩短为 activeTickMs，静默 activeWindowMs 后回到默认。
 *   tick 时有未读才唤醒（不调用 LLM 做判断），并检查计划时间表。
 * - 私聊新消息 / 群里被 @：进入去抖；最后一条后静默 debounceMs（且最长 debounceMaxWaitMs）再入队，不插队。
 * - 群里未被 @ 的消息：只在 tick 时被读到。
 * - 看门狗（watchdogMs>0）：按墙上时间检查去抖/tick 是否逾期未触发（定时器丢失、事件循环卡住、VM 被冻结后恢复），
 *   逾期就立即补触发；并比较墙上时间与单调时间，发现暂停/时钟跳变时记日志。
 * 调度与收发长连接完全无关：连接断开时照样唤醒、照样经 HTTP 发送。
 */
import type { Clock } from "./clock.ts";
import { makeWake, type RunQueue } from "./queue.ts";
import type { Schedule } from "../types.ts";

export interface SchedulerDeps {
  clock: Clock;
  queue: Pick<RunQueue, "enqueue">;
  isPaused: () => boolean;
  /** 有未读的池（tick 用） */
  poolsWithUnread: () => string[];
  /** 池的类型；不提供时一律按 group 处理（老测试/只读进程兼容） */
  poolKind?: (poolId: string) => "private" | "group" | "task" | "schedule" | undefined;
  /** 到点的日程（日程 tick 用） */
  dueSchedules?: (now: number) => Schedule[];
  /** 真正触发一条日程：由 App 推进 next_at，并把事件写进日程池 */
  fireSchedule?: (s: Schedule, now: number) => void;
  /** 日程 tick 内置钩子（如框架定时扫描）：若写入了日程池事件返回 true，合成同轮 schedule 唤醒 */
  onScheduleTick?: (now: number) => boolean;
  /** 共用日程池的 pool_id：一批日程触发后合成一次唤醒 */
  schedulePoolId?: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}
export interface SchedulerConfig {
  /** 群聊唤醒间隔；0 = 关闭群聊自动唤醒（群消息只入池，含被 @），私聊 / 任务 / 日程照常 */
  tickMs: number; activeTickMs: number; activeWindowMs: number; debounceMs: number; debounceMaxWaitMs: number;
  /** 私聊消息后的唤醒延迟；缺省沿用 debounceMs */
  privateWakeMs?: number;
  /** 任务事件 tick 周期；缺省沿用 tickMs */
  taskTickMs?: number;
  /** 日程轮询间隔，默认 30s；只影响发现到点的速度 */
  scheduleTickMs?: number;
  /** 看门狗间隔，0/缺省 = 关闭 */
  watchdogMs?: number;
  /** 逾期多少毫秒算“丢了”，默认 2000 */
  overdueGraceMs?: number;
  /**
   * 消息不单独叫醒，交给 tick 一起处理（默认关）。
   * 每次唤醒都接着同一个 session 的上下文，pi 会报 cacheRead，前缀缓存命中按 1/10 计价；
   * 比「一条消息一次唤醒、每次都重发一遍 system + 工具定义」便宜得多。
   */
  batchToTick?: boolean;
  /**
   * 私聊仍然立刻去抖唤醒（不等 tick）。默认开。
   * batchToTick 省的是 token（前缀缓存命中），省下来的时间是他盯着屏幕等 40 秒；
   * 私聊里这两个代价不对等，所以私聊走快路，群里继续攒给 tick。
   */
  directPrivate?: boolean;
}

interface Debounce { timer: unknown; firstAt: number; dueAt: number; count: number; reason: string }

export interface SchedulerStats { lastTickAt: number | null; nextTickAt: number | null; nextTaskAt?: number | null; nextScheduleAt?: number | null; debouncing: { pool: string; dueAt: number; count: number }[]; recovered: number; pausesDetected: number }

export class Scheduler {
  private debounces = new Map<string, Debounce>();
  private tickTimer: unknown = null;
  private tickDueAt: number | null = null;
  private taskTimer: unknown = null;
  private taskDueAt: number | null = null;
  /** 上次任务事件 tick 真的唤醒了 UFA 的时刻；用来做 3 分钟节流 */
  private lastTaskWakeAt: number | null = null;
  private scheduleTimer: unknown = null;
  private scheduleDueAt: number | null = null;
  private lastTickAt: number | null = null;
  private lastActivity = -Infinity;
  private running = false;
  private wdTimer: unknown = null;
  private wdLast: { wall: number; mono: number } | null = null;
  private recovered = 0;
  private pausesDetected = 0;
  constructor(private cfg: SchedulerConfig, private d: SchedulerDeps) {}

  start() {
    if (this.running) return;
    this.running = true;
    this.scheduleTick();
    this.scheduleTaskTick();
    this.scheduleScheduleTick();
    if (this.cfg.watchdogMs && this.cfg.watchdogMs > 0) this.scheduleWatchdog();
  }
  stop() {
    this.running = false;
    if (this.tickTimer) this.d.clock.clearTimeout(this.tickTimer);
    this.tickTimer = null;
    this.tickDueAt = null;
    if (this.taskTimer) this.d.clock.clearTimeout(this.taskTimer);
    this.taskTimer = null;
    this.taskDueAt = null;
    if (this.scheduleTimer) this.d.clock.clearTimeout(this.scheduleTimer);
    this.scheduleTimer = null;
    this.scheduleDueAt = null;
    if (this.wdTimer) this.d.clock.clearTimeout(this.wdTimer);
    this.wdTimer = null;
    for (const db of this.debounces.values()) this.d.clock.clearTimeout(db.timer);
    this.debounces.clear();
  }

  /** Web 保存后立即生效：合并配置并按新间隔重新排期 */
  updateConfig(patch: Partial<SchedulerConfig>) {
    this.cfg = { ...this.cfg, ...patch };
    if (!this.running) return;
    this.scheduleTick();
    this.scheduleTaskTick();
    this.scheduleScheduleTick();
  }

  /** 群聊唤醒间隔 0 = 关闭群聊唤醒；tick 仍按活跃间隔跑，负责私聊兜底 */
  private baseTickMs(): number {
    return this.cfg.tickMs > 0 ? this.cfg.tickMs : Math.max(this.cfg.activeTickMs, 1000);
  }
  currentTickMs(): number {
    const now = this.d.clock.now();
    const base = this.baseTickMs();
    return now - this.lastActivity < this.cfg.activeWindowMs ? Math.min(this.cfg.activeTickMs, base) : base;
  }
  /** Agent 发送了消息 / 有人说话 → 视为活跃对话 */
  markActive() {
    const wasIdle = this.currentTickMs() === this.cfg.tickMs;
    this.lastActivity = this.d.clock.now();
    if (wasIdle && this.running && this.cfg.activeTickMs < this.cfg.tickMs) this.scheduleTick(); // 立即切换到短 tick
  }

  /** 新消息入池后调用。urgent = 私聊 / 群里 @我 / 群里主人说话；forceDirect = 别攒到 tick，立刻去抖唤醒 */
  onMessage(poolId: string, urgent: boolean, reason: string, kind?: "private" | "group", forceDirect = false) {
    this.markActive();
    const resolvedKind = kind ?? this.d.poolKind?.(poolId) ?? "group";
    // 群聊唤醒间隔 = 0：群消息只入池，不自动唤醒（被 @ 也一样）；私聊 / 任务 / 日程不受影响
    if (resolvedKind === "group" && this.cfg.tickMs <= 0) {
      this.d.log?.(`群聊唤醒已关闭，消息只入池 ${poolId}（${reason}）`);
      return;
    }
    if (!urgent) return; // 群里未 @：等 tick
    const now = this.d.clock.now();
    // 攒给 tick：不做单独唤醒。tick 会把未读一起读走，上下文还是同一个 session，
    // 前缀缓存命中（pi 报 cacheRead，按 1/10 计价）。
    const direct = forceDirect || (this.cfg.directPrivate !== false && resolvedKind === "private");
    if (this.cfg.batchToTick && !direct) {
      this.d.log?.(`message 攒着等 tick ${poolId}（${reason}）`);
      return;
    }
    const prev = this.debounces.get(poolId);
    if (prev) this.d.clock.clearTimeout(prev.timer);
    const firstAt = prev?.firstAt ?? now;
    // 私聊用自己的唤醒延迟，且最长等待必须覆盖它——否则用户设的 60s 会被 20s 的最长等待截断
    const isPrivate = resolvedKind === "private";
    const wakeMs = isPrivate ? (this.cfg.privateWakeMs ?? this.cfg.debounceMs) : this.cfg.debounceMs;
    const maxWait = isPrivate ? Math.max(this.cfg.debounceMaxWaitMs, wakeMs) : this.cfg.debounceMaxWaitMs;
    const remainingMax = firstAt + maxWait - now;
    const delay = Math.max(0, Math.min(wakeMs, remainingMax));
    const db: Debounce = { timer: null, firstAt, dueAt: now + delay, count: (prev?.count ?? 0) + 1, reason: prev?.reason ?? reason };
    db.timer = this.d.clock.setTimeout(() => { if (this.debounces.get(poolId) === db) this.fireDebounce(poolId, "timer"); }, delay);
    this.debounces.set(poolId, db);
  }
  isDebouncing(poolId: string) { return this.debounces.has(poolId); }

  /** 取消指定池正在等待的去抖唤醒（如用户发送 /stop 时）。返回是否确实有待发去抖被取消。 */
  cancelDebounce(poolId: string): boolean {
    const db = this.debounces.get(poolId);
    if (!db) return false;
    this.d.clock.clearTimeout(db.timer);
    this.debounces.delete(poolId);
    return true;
  }

  private fireDebounce(poolId: string, via: "timer" | "watchdog") {
    const db = this.debounces.get(poolId);
    this.debounces.delete(poolId);
    if (!db) return;
    this.d.clock.clearTimeout(db.timer);
    try {
      if (this.d.isPaused()) { this.d.log?.(`paused: skip message wake ${poolId}`); return; }
      const now = this.d.clock.now();
      const r = this.d.queue.enqueue(makeWake("message", [poolId], `${db.reason}（合并${db.count}条）`, [], now, db.firstAt));
      const late = now - db.dueAt;
      this.d.log?.(`message wake ${poolId} ${r}${via === "watchdog" || late > (this.cfg.overdueGraceMs ?? 2000) ? `（看门狗补触发，迟到 ${Math.round(late / 1000)}s）` : ""}`);
    } catch (e) {
      this.d.warn?.(`message wake ${poolId} 入队失败：${(e as Error).message}（下次 tick 兜底）`);
    }
  }

  private scheduleTick() {
    if (this.tickTimer) this.d.clock.clearTimeout(this.tickTimer);
    const ms = this.currentTickMs();
    this.tickDueAt = this.d.clock.now() + ms;
    const handle = this.d.clock.setTimeout(() => { if (this.tickTimer === handle) this.runTick("timer"); }, ms);
    this.tickTimer = handle;
  }
  /** 定时 tick：无论 tick 本身是否出错，都保证排下一次 */
  private runTick(via: "timer" | "watchdog") {
    this.tickTimer = null;
    try {
      if (via === "watchdog") this.d.log?.(`tick 逾期 ${Math.round((this.d.clock.now() - (this.tickDueAt ?? 0)) / 1000)}s，看门狗补触发`);
      this.tick();
    } catch (e) {
      this.d.warn?.(`tick 出错：${(e as Error).message}`);
    } finally {
      if (this.running) this.scheduleTick();
    }
  }

  /** 一次 tick（公开以便测试/手动触发）。返回是否入队。 */
  tick(): boolean {
    this.lastTickAt = this.d.clock.now();
    if (this.d.isPaused()) return false;
    const now = this.d.clock.now();
    let enqueued = false;
    // tickMs = 0 时群聊不参与 tick；其它池（私聊兜底）照常
    const groupOff = this.cfg.tickMs <= 0;
    const kindOf = (poolId: string) => this.d.poolKind?.(poolId) ?? "group";
    // 正在去抖的池交给去抖处理，tick 不重复唤醒；
    // 任务池走独立的任务事件 tick，不在这里逐条/逐池唤醒
    const pools = this.d.poolsWithUnread()
      .filter((p) => !this.debounces.has(p))
      .filter((p) => kindOf(p) !== "task")
      .filter((p) => !groupOff || kindOf(p) !== "group");
    if (pools.length) {
      this.d.queue.enqueue(makeWake("tick", pools, "tick: 有未读", [], now));
      enqueued = true;
    }
    return enqueued;
  }

  /**
   * 按池类型触发一次 tick（测试/手动用）。任务池 tick 只碰 kind === "task" 的未读池；
   * 多个任务池的未读合并成一次唤醒，窗口内的多条事件由 handleWake 一次读走。
   */
  tickKind(kind: "private" | "group" | "task"): boolean {
    if (this.d.isPaused()) return false;
    if (kind === "group" && this.cfg.tickMs <= 0) return false;
    const now = this.d.clock.now();
    const pools = this.d.poolsWithUnread()
      .filter((p) => !this.debounces.has(p))
      .filter((p) => (this.d.poolKind?.(p) ?? "group") === kind);
    if (!pools.length) return false;
    const reason = kind === "task" ? "任务事件 batch: 有未读" : kind === "private" ? "私聊 tick: 有未读" : "tick: 有未读";
    this.d.queue.enqueue(makeWake("tick", pools, reason, [], now));
    return true;
  }

  private taskIntervalMs(): number {
    const ms = this.cfg.taskTickMs ?? this.cfg.tickMs;
    return ms > 0 ? ms : 1000;
  }
  private scheduleTaskTick(delayMs = this.taskIntervalMs()) {
    if (this.taskTimer) this.d.clock.clearTimeout(this.taskTimer);
    const ms = Math.max(0, delayMs);
    this.taskDueAt = this.d.clock.now() + ms;
    const handle = this.d.clock.setTimeout(() => { if (this.taskTimer === handle) this.runTaskTick("timer"); }, ms);
    this.taskTimer = handle;
  }

  /**
   * 任务事件写入时调用：3 分钟内没有任务唤醒就立刻 tick；有就等到窗口结束再检查一次。
   * 这样事件不用等固定周期，也不会连续刷醒 UFA。
   */
  notifyTaskEvent(): void {
    if (!this.running) return;
    const now = this.d.clock.now();
    const interval = this.taskIntervalMs();
    const last = this.lastTaskWakeAt;
    if (last === null || now - last >= interval) {
      this.runTaskTick("event");
      return;
    }
    const due = last + interval;
    if (this.taskDueAt === null || due < this.taskDueAt) this.scheduleTaskTick(due - now);
  }

  private runTaskTick(via: "timer" | "watchdog" | "event") {
    if (this.taskTimer) this.d.clock.clearTimeout(this.taskTimer);
    this.taskTimer = null;
    try {
      if (via === "watchdog") this.d.log?.(`任务事件 tick 逾期 ${Math.round((this.d.clock.now() - (this.taskDueAt ?? 0)) / 1000)}s，看门狗补触发`);
      if (this.tickKind("task")) this.lastTaskWakeAt = this.d.clock.now();
    } catch (e) {
      this.d.warn?.(`任务事件 tick 出错：${(e as Error).message}`);
    } finally {
      if (this.running) this.scheduleTaskTick();
    }
  }

  // ---------- 日程 tick ----------
  private scheduleIntervalMs(): number {
    const ms = this.cfg.scheduleTickMs ?? 30_000;
    return ms > 0 ? ms : 30_000;
  }
  /** Web/工具新建或取消日程后调用：马上重新看一眼，不用等下一轮轮询。 */
  notifyScheduleChange(): void {
    if (!this.running) return;
    this.scheduleScheduleTick(0);
  }

  private scheduleScheduleTick(delayMs = this.scheduleIntervalMs()) {
    if (this.scheduleTimer) this.d.clock.clearTimeout(this.scheduleTimer);
    const ms = Math.max(0, delayMs);
    this.scheduleDueAt = this.d.clock.now() + ms;
    const handle = this.d.clock.setTimeout(() => {
      if (this.scheduleTimer === handle) this.runScheduleTick("timer");
    }, ms);
    this.scheduleTimer = handle;
  }

  private runScheduleTick(via: "timer" | "watchdog") {
    this.scheduleTimer = null;
    let next = this.scheduleIntervalMs();
    try {
      if (via === "watchdog") {
        this.d.log?.(`日程 tick 逾期 ${Math.round((this.d.clock.now() - (this.scheduleDueAt ?? 0)) / 1000)}s，看门狗补触发`);
      }
      next = this.tickSchedules(via);
    } catch (e) {
      this.d.warn?.(`日程 tick 出错：${(e as Error).message}`);
    } finally {
      if (this.running) this.scheduleScheduleTick(next);
    }
  }

  /**
   * 一次日程检查：把到点的日程一次性全部触发（事件写进共用日程池），再合成一次唤醒。
   * 不限制「两次日程之间至少隔 1 分钟」，也不等 agent 忙完；
   * 单条日程自己的周期仍由 cron 校验保证 ≥1 分钟。唤醒由运行队列串行处理。
   */
  private tickSchedules(via: "timer" | "watchdog"): number {
    if (this.d.isPaused()) return this.scheduleIntervalMs();
    const now = this.d.clock.now();
    const due = this.d.dueSchedules ? this.d.dueSchedules(now) : [];
    let hookTriggered = false;
    try {
      hookTriggered = this.d.onScheduleTick?.(now) === true;
    } catch (e) {
      this.d.warn?.(`日程扩展检查出错：${(e as Error).message}`);
    }
    if (!due.length && !hookTriggered) return this.scheduleIntervalMs();

    for (const s of due) this.d.fireSchedule?.(s, now);
    if (this.d.schedulePoolId) {
      const reasons: string[] = [];
      if (due.length) reasons.push(`日程到点 ${due.length} 条`);
      if (hookTriggered) reasons.push("项目整理检查触发");
      this.d.queue.enqueue(makeWake(
        "schedule", [this.d.schedulePoolId], reasons.join("；") || "日程到点", [], now,
      ));
    }
    if (due.length) {
      this.d.log?.(`日程触发 ${due.length} 条（${due.map((s) => `#${s.id}`).join(" ")}）${via === "watchdog" ? "（看门狗补触发）" : ""}`);
    }
    return this.scheduleIntervalMs();
  }

  // ---------- 看门狗 ----------
  private scheduleWatchdog() {
    this.wdTimer = this.d.clock.setTimeout(() => {
      try { this.watchdog(); } catch (e) { this.d.warn?.(`看门狗出错：${(e as Error).message}`); }
      if (this.running) this.scheduleWatchdog();
    }, this.cfg.watchdogMs!);
  }
  /** 公开以便测试 */
  watchdog() {
    const c = this.d.clock;
    const wall = c.now();
    const mono = c.mono ? c.mono() : wall;
    if (this.wdLast) {
      const gap = (wall - this.wdLast.wall) - (mono - this.wdLast.mono);
      if (Math.abs(gap) > 2000) {
        this.pausesDetected++;
        this.d.warn?.(`检测到时钟跳变/进程被冻结：墙上时间比单调时间多走了 ${Math.round(gap / 1000)}s（VM 暂停或系统对时），检查逾期定时器`);
      }
    }
    this.wdLast = { wall, mono };
    const grace = this.cfg.overdueGraceMs ?? 2000;
    // 先补 tick（它会跳过仍在去抖的池），再补去抖，避免同一池被唤醒两次
    if (this.running && this.tickDueAt !== null && wall - this.tickDueAt > grace) {
      this.recovered++;
      if (this.tickTimer) c.clearTimeout(this.tickTimer);
      this.runTick("watchdog");
    }
    if (this.running && this.taskDueAt !== null && wall - this.taskDueAt > grace) {
      this.recovered++;
      if (this.taskTimer) c.clearTimeout(this.taskTimer);
      this.runTaskTick("watchdog");
    }
    if (this.running && this.scheduleDueAt !== null && wall - this.scheduleDueAt > grace) {
      this.recovered++;
      if (this.scheduleTimer) c.clearTimeout(this.scheduleTimer);
      this.runScheduleTick("watchdog");
    }
    for (const [pool, db] of [...this.debounces]) {
      if (wall - db.dueAt > grace) { this.recovered++; this.fireDebounce(pool, "watchdog"); }
    }
  }

  stats(): SchedulerStats {
    return {
      lastTickAt: this.lastTickAt, nextTickAt: this.tickDueAt, nextTaskAt: this.taskDueAt, nextScheduleAt: this.scheduleDueAt,
      debouncing: [...this.debounces].map(([pool, d]) => ({ pool, dueAt: d.dueAt, count: d.count })),
      recovered: this.recovered, pausesDetected: this.pausesDetected,
    };
  }
}
