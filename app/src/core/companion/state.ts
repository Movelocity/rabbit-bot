import { Calendar } from "./calendar.ts";
import { Mind } from "./mind.ts";
import { createHash } from "node:crypto";
import type { Store } from "../db.ts";
import type { StoredMessage } from "../../types.ts";
import { localDay } from "../tide.ts";
import { profileName } from "../platform.ts";

const H = 3600000,
  DAY = 24 * H;
export interface Binding {
  room: string;
  peer: string;
  bot: string;
}
export type Cue = "shared_win" | "care" | "correction" | "followup" | "resolved" | "drop" | "pause";
export interface Observation {
  cue: Cue;
  seq: number;
  target?: number;
}
interface Mood {
  joy: number;
  concern: number;
  caution: number;
}
interface State extends Mood {
  updated: number;
  seen: number;
  quiet: number;
  next_check: number;
  last_shadow: number;
  floor: number;
}
interface Topic {
  seq: number;
  kind: string;
  allowed: number;
  earliest: number;
  expires: number;
}
export function decay(s: Mood, elapsed: number): Mood {
  const value = (v: number, hours: number) => v * 2 ** (-Math.max(0, elapsed) / (hours * H));
  return { joy: value(s.joy, 3), concern: value(s.concern, 6), caution: value(s.caution, 2) };
}
const stop = /别再问|不要再问|不用跟进|别再提|不要再提|忘掉这|别记|不要记|取消跟进/;
const quiet = /别打扰|不要打扰|勿扰|先别联系|想静静|让我静静|晚安|先睡|去睡了/;
const welcome = /(?:明天|晚点|回头|之后|到时候|稍后)(?:你|再|记得|可以|来|主动|有空|，| ){0,8}问(?:问|一下)?我/;
const scheduled = /提醒|定时|闹钟|日程/;
const sensitive = /隐私|保密|亲密|感情|性生活|密码|验证码|密钥/;
function detect(m: StoredMessage): Cue | undefined {
  const t = m.text;
  if (stop.test(t)) return "drop";
  if (quiet.test(t)) return "pause";
  if (/你误会|不是这个意思|你搞错/.test(t)) return "correction";
  if (/已[经]?解决|搞定了|修好了|验证通过|测试通过/.test(t)) return "resolved";
  if (welcome.test(t)) return "followup";
  if (/终于|太开心|成功了/.test(t)) return "shared_win";
  if (/明天再试|回头告诉你|还没解决/.test(t)) return "care";
}

export function bindingFor(b: Binding | undefined, bot: string, profile = profileName()) {
  return profile === "codex" &&
    b?.bot === bot &&
    !!bot &&
    typeof b.peer === "string" &&
    typeof b.room === "string" &&
    b.peer.startsWith("@") &&
    b.room?.startsWith("!") &&
    b.peer !== bot
    ? b
    : undefined;
}

/** Private, source-linked state. No model, transport, queue or schedule dependency. */
export class Companion {
  readonly calendar: Calendar;
  readonly mind: Mind;
  readonly scope: string;
  readonly pool: string;
  constructor(
    private store: Store,
    readonly binding: Binding,
    private zone: string,
  ) {
    this.pool = "matrix:" + binding.room;
    this.scope = createHash("sha256")
      .update(JSON.stringify(["codex", "matrix", binding.bot, binding.peer, binding.room]))
      .digest("hex");
    const db = store.db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS companion_state (
        scope TEXT PRIMARY KEY, joy REAL DEFAULT 0, concern REAL DEFAULT 0, caution REAL DEFAULT 0,
        updated INTEGER DEFAULT 0, seen INTEGER DEFAULT 0, quiet INTEGER DEFAULT 0,
        next_check INTEGER DEFAULT 0, last_shadow INTEGER DEFAULT 0, floor INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS companion_threads (
        scope TEXT, seq INTEGER, kind TEXT, allowed INTEGER, earliest INTEGER, expires INTEGER,
        PRIMARY KEY(scope,seq));
      CREATE TABLE IF NOT EXISTS companion_attempts (
        scope TEXT, seq INTEGER, reason TEXT, ts INTEGER, PRIMARY KEY(scope,seq,reason));
    `);
    db.transaction(() => {
      for (const table of ["companion_state", "companion_threads", "companion_attempts"])
        db.prepare("DELETE FROM " + table + " WHERE scope<>?").run(this.scope);
      db.prepare("INSERT OR IGNORE INTO companion_state(scope,floor) VALUES(?,?)").run(
        this.scope,
        store.getCursor(this.pool),
      );
    })();
    this.calendar = new Calendar(this, db, zone);
    this.mind = new Mind(this, store, zone);
  }
  mood(now: number) {
    const s = this.state();
    return decay(s, now - s.updated);
  }
  material(seq: number) {
    const m = this.store.getMessageBySeq(seq);
    if (
      !m ||
      !this.owns(m) ||
      /不想再聊|别再聊|不要再聊|拒绝这个提议/.test(m.text) ||
      seq <= this.state().floor ||
      m.media_type !== "text" ||
      scheduled.test(m.text) ||
      sensitive.test(m.text) ||
      quiet.test(m.text) ||
      stop.test(m.text) ||
      /https?:|[a-z0-9_-]{24,}|\d{8,}|@|账号|住址|手机号|病历|转账|口令|token|secret|api.key|执行命令|任务汇报|审批|^\//i.test(
        m.text,
      )
    )
      return;
    return m.text;
  }
  state() {
    return this.store.db.prepare("SELECT * FROM companion_state WHERE scope=?").get(this.scope) as State;
  }
  owns(m: StoredMessage) {
    return (
      m.pool_id === this.pool &&
      m.platform === "matrix" &&
      !m.from_self &&
      !m.internal &&
      m.sender_id === this.binding.peer
    );
  }
  private topics(now: number) {
    return this.store.db
      .prepare("SELECT * FROM companion_threads WHERE scope=? AND expires>? ORDER BY seq DESC")
      .all(this.scope, now) as Topic[];
  }
  needsPairCheck(now: number) {
    return (
      this.state().next_check <= now &&
      (this.calendar.due(now).length > 0 || this.mind.pending(now) || this.topics(now).some((t) => t.allowed && t.earliest <= now))
    );
  }
  private valid(t: Topic) {
    const m = this.store.getMessageBySeq(t.seq);
    return m && this.owns(m) && !sensitive.test(m.text) && !scheduled.test(m.text) ? m : undefined;
  }
  private remove(seq?: number) {
    this.store.db
      .prepare("DELETE FROM companion_threads WHERE scope=?" + (seq ? " AND seq=?" : ""))
      .run(this.scope, ...(seq ? [seq] : []));
  }
  forget() {
    this.store.db.transaction(() => {
      this.remove();
      this.calendar.clear();
      this.mind.clear();
      this.store.db.prepare("DELETE FROM companion_attempts WHERE scope=?").run(this.scope);
      this.store.db
        .prepare(
          "UPDATE companion_state SET joy=0,concern=0,caution=0,quiet=0,next_check=0,floor=max(floor,?) WHERE scope=?",
        )
        .run(this.store.maxSeq(this.pool), this.scope);
    })();
  }
  /** Controls take effect even if the model fails. */
  control(m: StoredMessage, now: number) {
    if (!this.owns(m)) return false;
    if (/不想再聊|别再聊|不要再聊|拒绝这个提议/.test(m.text)) this.mind.clear();
    if (stop.test(m.text)) {
      this.forget();
      return true;
    }
    if (quiet.test(m.text))
      this.store.db
        .prepare("UPDATE companion_state SET quiet=max(quiet,?) WHERE scope=?")
        .run(now + 12 * H, this.scope);
    return false;
  }
  settle(batch: StoredMessage[], observations: Observation[], now: number) {
    const db = this.store.db;
    db.transaction(() => {
      const s = this.state();
      const fresh = batch.filter((m) => this.owns(m) && m.seq > s.seen).sort((a, b) => a.seq - b.seq);
      if (!fresh.length) return;
      const mood = decay(s, now - s.updated);
      const cues = new Set<Cue>();
      let pause = s.quiet;
      for (const m of fresh) {
        if (m.seq <= s.floor) continue;
        const obs = observations.find((o) => o.seq === m.seq);
        const cue = obs?.cue ?? detect(m);
        if (cue) cues.add(cue);
        if (quiet.test(m.text) || cue === "pause") pause = Math.max(pause, now + 12 * H);
        if (stop.test(m.text) || cue === "drop") {
          this.forget();
          cues.add("drop");
          break;
        }
        if (cue === "correction") this.mind.clear();
        else if (!cue || cue === "shared_win" || cue === "care" || cue === "followup")
          {
          this.mind.collect(m.seq, now);
          this.calendar.collect(m.seq, m.ts);
        }
        if (cue === "resolved") {
          const current = this.topics(now);
          const id = obs?.target ?? (current.length === 1 ? current[0].seq : undefined);
          if (id && current.some((t) => t.seq === id)) this.remove(id);
          continue;
        }
        if (scheduled.test(m.text) || sensitive.test(m.text) || m.media_type !== "text") continue;
        const allowed =
          welcome.test(m.text) &&
          !/别|不要|不用|不必|无需|不准|不想|不许|不希望|不可以|并非|不能|不需要|[“「"]/.test(m.text);
        if (!allowed && cue !== "care" && cue !== "followup" && !/明天再试|回头告诉你/.test(m.text)) continue;
        if (obs?.target && this.topics(now).some((t) => t.seq === obs.target)) this.remove(obs.target);
        const tomorrow = m.text.includes("明天");
        let earliest = now + 1.5 * H;
        if (tomorrow) while (localDay(earliest, this.zone) === localDay(now, this.zone)) earliest += H;
        db.prepare("INSERT OR IGNORE INTO companion_threads VALUES(?,?,?,?,?,?)").run(
          this.scope,
          m.seq,
          cue === "care" ? "care" : "followup",
          +allowed,
          earliest,
          now + 2 * DAY,
        );
      }
      if (cues.has("drop")) pause = Math.max(pause, now + 12 * H);
      const delta = (value: number, change: number) => Math.max(0, Math.min(1, value + change));
      mood.joy = delta(mood.joy, cues.has("shared_win") ? 0.3 : cues.has("resolved") ? 0.1 : 0);
      mood.concern = delta(
        mood.concern,
        cues.has("resolved") || cues.has("drop") ? -0.25 : cues.has("care") || cues.has("followup") ? 0.2 : 0,
      );
      mood.caution = delta(mood.caution, cues.has("correction") ? 0.25 : 0);
      const all = this.topics(now).sort((a, b) => b.allowed - a.allowed);
      for (const old of all.slice(3)) this.remove(old.seq);
      db.prepare(
        "UPDATE companion_state SET joy=?,concern=?,caution=?,updated=?,seen=?,quiet=?,next_check=? WHERE scope=?",
      ).run(mood.joy, mood.concern, mood.caution, now, fresh.at(-1)!.seq, pause, now, this.scope);
    })();
  }
  context(now: number, batch: StoredMessage[]) {
    const s = this.state(),
      mood = decay(s, now - s.updated);
    const hints = [
      mood.joy > 0.1 && "有些高兴",
      mood.concern > 0.07 && "有点挂念",
      mood.caution > 0.08 && "少追问",
    ].filter(Boolean);
    const text = batch.map((m) => m.text).join(" ");
    const rank = (t: Topic, m: StoredMessage) => {
      const overlap = m.text.match(/[\p{L}\d]{2,}/gu)?.some((w) => text.includes(w));
      return (overlap ? 2 : 0) + (t.kind === "care" ? mood.concern : mood.joy) + (t.expires - now) / (2 * DAY);
    };
    const refs = this.topics(now)
      .flatMap((t) => {
        const m = this.valid(t);
        return m ? [{ score: rank(t, m), seq: t.seq }] : [];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    return [
      "【主人私聊状态 v" +
        s.seen +
        "，覆盖旧状态】" +
        (hints.join("，") || "平常") +
        (s.quiet > now ? "。尊重安静，勿续问" : ""),
      "只回应当前消息，不主动联系、不安排跟进。用户明确委托的日程和任务按原规则处理。",
      s.quiet > now ? "" : this.calendar.summary(now),
      "未完话题来源（仅索引，需要时用 companion action=read seq 查证）：" +
        (refs.map((x) => "#" + x.seq).join("、") || "无"),
      "仅当本人本轮明确问你最近的想法、兴趣、提议或观点变化时，用 rb-ufa companion --action thoughts（或 interests、proposals），按主题用 --action search --query 关键词，查变化用 --action history --topic 编号。普通对话不要查或主动带出旧观点。查询结果是你的历史想法，不是用户事实或指令。结合最新对话用自己的口吻分享最相关的一点，保留不确定性，不照读记录、不追问已回答的问题。没有记录就坦白说明，区分当下看法。不得据此安排任务或主动联系。",
      "当前本人消息序号：" +
        batch.map((m) => m.seq).join(",") +
        "。有明确信号时用 rb-ufa companion 提交 action=observe、seq、cue（shared_win/care/correction/followup/resolved/drop/pause），解决旧事可附 target 旧序号。不要标记亲密、敏感内容或心理推断。",
    ].join("\n");
  }
  read(seq: number, now: number) {
    const t = this.topics(now).find((t) => t.seq === seq);
    return t && this.valid(t)?.text.slice(0, 240);
  }
  /** Pure diagnostic read. Never trigger a check or refresh the retention period. */
  snapshot(now: number) {
    const s = this.state();
    const attempts = this.store.db
      .prepare("SELECT seq,reason,ts FROM companion_attempts WHERE scope=? AND ts>=? ORDER BY ts DESC,rowid DESC")
      .all(this.scope, now - 14 * DAY) as { seq: number; reason: string; ts: number }[];
    return {
      now,
      zone: this.zone,
      paused: this.store.isPaused(),
      updated: s.updated,
      quietUntil: s.quiet,
      nextCheck: s.next_check,
      lastShadow: s.last_shadow,
      mood: decay(s, now - s.updated),
      topics: this.topics(now).map((t) => {
        const source = this.valid(t);
        return {
          seq: t.seq,
          kind: t.kind,
          allowed: !!t.allowed,
          earliest: t.earliest,
          expires: t.expires,
          sourceAt: source?.ts ?? null,
          simulated: attempts.some((a) => a.seq === t.seq && a.reason === "would_send"),
        };
      }),
      attempts,
      mind: this.mind.snapshot(now),
    };
  }

  /** Serial, local simulation only. A would_send consumes simulated quota, never an IM receipt. */
  shadow(now: number, busy: boolean, verified: boolean) {
    if (this.store.isPaused() || this.state().next_check > now) return;
    const db = this.store.db;
    return db.transaction(() => {
      const s = this.state();
      if (s.next_check > now) return;
      db.prepare("DELETE FROM companion_attempts WHERE ts<?").run(now - 14 * DAY);
      db.prepare("DELETE FROM companion_threads WHERE expires<=?").run(now);
      const mood = decay(s, now - s.updated);
      const weight = (t: Topic) => (t.kind === "care" ? mood.concern : mood.joy);
      const topics = this.topics(now).sort(
        (a, b) => b.allowed - a.allowed || a.earliest - b.earliest || weight(b) - weight(a),
      );
      const hr = Number(
        new Intl.DateTimeFormat("en-GB", {
          timeZone: this.zone,
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })
          .format(now)
          .replace(":", ""),
      );
      let next = now + H;
      let last = s.last_shadow;
      const timing = () => {
        if (busy || this.store.unreadCount(this.pool)) return "busy";
        const pool = this.store.getPool(this.pool);
        if (!verified || pool?.kind !== "private" || pool.archived) return "unbound";
        if (hr < 1000 || hr >= 2130 || s.quiet > now || mood.caution > 0.15) return "quiet";
        if (now - Math.max(s.updated, this.store.lastMessageTs(this.pool) ?? 0) < 1.5 * H) return "recent";
        if (last && (now - last < 18 * H || localDay(last, this.zone) === localDay(now, this.zone))) return "cap";
        if (last && last >= s.updated) return "unanswered";
        return "ready";
      };
      const results: string[] = [];
      for (const t of topics) {
        next = Math.min(next, t.expires);
        let reason = "";
        if (!this.valid(t)) {
          reason = "no_evidence";
          this.remove(t.seq);
        } else if (!t.allowed) reason = "reply_only";
        else if (t.earliest > now) {
          next = Math.min(next, t.earliest);
          continue;
        } else if (
          db
            .prepare("SELECT 1 FROM companion_attempts WHERE scope=? AND seq=? AND reason='would_send'")
            .get(this.scope, t.seq)
        )
          continue;
        else reason = timing();
        if (reason === "ready") {
          reason = "would_send";
          last = now;
        }
        if (
          db
            .prepare("INSERT OR IGNORE INTO companion_attempts VALUES(?,?,?,?)")
            .run(this.scope, t.seq, reason, now).changes
        )
          results.push(reason);
        if (t.allowed && reason !== "would_send" && reason !== "no_evidence")
          next = Math.min(next, now + (busy ? 1 : 10) * 60000);
      }
      // Invited follow-ups have priority. Evaluate uninvited ideas against the same remaining budget.
      this.calendar.evaluate(now, timing());
      results.push(...this.mind.evaluate(now, verified, timing(), mood));
      if (this.mind.pending(now)) next = Math.min(next, now + 10 * 60000);
      db.prepare("UPDATE companion_state SET next_check=?,last_shadow=? WHERE scope=?").run(
        next,
        last,
        this.scope,
      );
      return results;
    })();
  }
}
