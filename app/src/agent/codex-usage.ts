import fs from "node:fs";
import path from "node:path";
import { codexHome } from "../ops/codex.ts";

export interface CodexUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
}

// turn.completed 是线程累计值，缓存包含在输入中，推理包含在输出中。
export function turnUsage(now: CodexUsage, prev?: CodexUsage): CodexUsage {
  if (!prev || now.input_tokens < prev.input_tokens ||
      now.cached_input_tokens < prev.cached_input_tokens || now.output_tokens < prev.output_tokens) return now;
  return {
    input_tokens: now.input_tokens - prev.input_tokens,
    cached_input_tokens: now.cached_input_tokens - prev.cached_input_tokens,
    output_tokens: now.output_tokens - prev.output_tokens,
  };
}

// exec 不单独返回末次调用的上下文。只读本线程 rollout 尾部，累计值匹配才采用。
export function lastContext(thread: string, started: number, total: CodexUsage, home = codexHome()): number | null {
  if (!/^[a-f0-9-]+$/i.test(thread)) return null;
  const date = new Date(started);
  const local = new Date(started - date.getTimezoneOffset() * 60000);
  for (const day of new Set([local, date].map(d => d.toISOString().slice(0, 10)))) {
    const dir = path.join(home, "sessions", ...day.split("-"));
    try {
      const name = fs.readdirSync(dir).find(n => n.startsWith("rollout-") && n.endsWith(`-${thread}.jsonl`));
      if (!name) continue;
      const fd = fs.openSync(path.join(dir, name), "r");
      try {
        const size = fs.fstatSync(fd).size;
        const buf = Buffer.alloc(Math.min(size, 256 * 1024));
        fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        for (const line of buf.toString().split("\n").reverse()) {
          if (!line.startsWith("{") || !line.includes('"token_count"')) continue;
          const event = JSON.parse(line);
          if (event.type !== "event_msg" || event.payload?.type !== "token_count") continue;
          const info = event.payload.info;
          const sum = info?.total_token_usage;
          const last = info?.last_token_usage?.total_tokens;
          if (sum?.input_tokens === total.input_tokens && sum?.output_tokens === total.output_tokens &&
              Number.isSafeInteger(last) && last > 0) return last;
        }
      } finally { fs.closeSync(fd); }
    } catch { /* 未保存日志或格式变化时保持未知，不用累计用量代替上下文。 */ }
  }
  return null;
}
