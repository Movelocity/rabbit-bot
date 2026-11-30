/**
 * 中止接续说明：一轮被中止（超时等）后回滚重试时，把上一轮已经做到哪一步交给重试轮。
 *
 * 为什么要有：中止轮会丢弃会话、也不写交接（半句话不能当交接），重试轮原本从零开始，
 * 同样的大活、同样卡住的命令，大概率再撞同一面墙，token 白烧一遍。
 *
 * 为什么由程序写而不是让模型总结：中止时模型已经不可用/不可信，
 * 这里只从工具调用记录机械整理，不会有「半句话」问题。
 */
import type { RunResult } from "./engine.ts";

export interface AbortNoteOpts {
  reason: string;
  /** 空转超时窗口（毫秒），用于在说明里写「多久没进展」 */
  idleMs: number;
  /** 单轮绝对上限（毫秒） */
  maxMs: number;
  /** 最多列多少条已完成的工具调用（取最近的） */
  maxSteps?: number;
}

const ARG_CHARS = 160;
const RESULT_CHARS = 160;
const DRAFT_CHARS = 300;

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

function argText(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    return clip(typeof args === "string" ? args : JSON.stringify(args), ARG_CHARS);
  } catch {
    return "";
  }
}

function minutes(ms: number): string {
  const m = ms / 60_000;
  return m >= 1 ? `${Math.round(m * 10) / 10} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

/** 生成重试轮要附加的接续说明；上一轮什么都没做（也没卡在工具上）就返回空串，原样重试即可。 */
export function buildAbortNote(res: Pick<RunResult, "toolCalls" | "pendingTools" | "assistantText" | "timeoutKind" | "elapsedMs">, o: AbortNoteOpts): string {
  const done = res.toolCalls ?? [];
  const pending = res.pendingTools ?? [];
  const draft = (res.assistantText ?? "").trim();
  if (!done.length && !pending.length && !draft) return "";

  const lines: string[] = [];
  const took = res.elapsedMs ? `，跑了约 ${minutes(res.elapsedMs)}` : "";
  lines.push("【接续：上一轮被中止】");
  lines.push(`上一轮处理这批消息时被系统中止（${o.reason}${took}），一条消息都没发出去，所以这批消息又交给你。`
    + "下面是程序按上一轮的工具记录整理的进度（不是你写的总结）：");

  if (done.length) {
    const max = Math.max(1, o.maxSteps ?? 15);
    const shown = done.slice(-max);
    const skipped = done.length - shown.length;
    lines.push(`已完成的工具调用（共 ${done.length} 次${skipped ? `，只列最近 ${shown.length} 次` : ""}）：`);
    shown.forEach((c, i) => {
      const status = c.isError || c.ok === false ? "失败" : "成功";
      const result = clip(c.result ?? "", RESULT_CHARS);
      lines.push(`${skipped + i + 1}. ${c.name} ${argText(c.args)} → ${status}${result ? `：${result}` : ""}`);
    });
  }
  for (const p of pending) {
    lines.push(`卡住没返回的调用：${p.name} ${argText(p.args)}`);
  }
  if (draft) lines.push(`上一轮写到一半、没发出去的草稿：${clip(draft, DRAFT_CHARS)}`);

  lines.push("接着做的规矩：");
  lines.push("- 上面成功的步骤不要重做。写文件、建任务、改记忆这类有副作用的已经生效，别再执行一遍；只读查询的结果上面有摘要，确实要细节再查。");
  if (res.timeoutKind === "ceiling") {
    lines.push(`- 上一轮一直在干活，但超过了单轮 ${minutes(o.maxMs)} 的上限：这活一轮做不完。`
      + "先用 chat 给用户回一句进度和打算；剩下的拆成小步分几轮做，或者用 task create 交给后台执行器，不要再在一轮里硬做完。");
  } else if (pending.length) {
    const stall = res.timeoutKind === "idle" ? `，${minutes(o.idleMs)} 没有任何进展` : "没返回";
    lines.push(`- 上一轮卡在「${pending.map((p) => p.name).join("、")}」上${stall}。`
      + "不要用同样的参数原样再调一次：缩小范围、换个方法，或者先跳过它，把能给的结果先回给用户。");
  } else if (res.timeoutKind === "idle") {
    lines.push(`- 上一轮有 ${minutes(o.idleMs)} 没有任何进展（多半是上游模型卡住）。直接从上面的进度接着做。`);
  } else {
    lines.push("- 上一轮被意外中断。直接从上面的进度接着做。");
  }
  lines.push("- 如果剩下的活还要很久，先用 chat 给用户发一句简短进展，再继续。");
  return lines.join("\n");
}
