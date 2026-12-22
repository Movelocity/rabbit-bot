import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StoredMessage } from "../../types.ts";
import type { Companion, Cue, Observation } from "./state.ts";

const cues: Cue[] = ["shared_win", "care", "correction", "followup", "resolved", "drop", "pause"];
export function companionTool(
  c: Companion,
  batch: () => StoredMessage[],
  pending: () => Observation[],
  now: () => number,
) {
  return defineTool({
    name: "companion",
    label: "私聊状态",
    description:
      "read 按序号查证仍有效的同池话题，observe 标记本轮明确的互动信号。没有发送、创建任务或持久化自由文本的能力。",
    parameters: Type.Object({
      action: Type.String(),
      seq: Type.Integer(),
      cue: Type.Optional(Type.String()),
      target: Type.Optional(Type.Integer()),
    }),
    async execute(_id, p) {
      const reply = (text: string, ok: boolean) => ({ content: [{ type: "text" as const, text }], details: { ok } });
      if (p.action === "read") {
        const text = c.read(p.seq, now());
        return reply(text ? JSON.stringify({ seq: p.seq, text }) : "没有有效来源", !!text);
      }
      if (p.action !== "observe" || !cues.includes(p.cue as Cue) || !batch().some((m) => c.owns(m) && m.seq === p.seq))
        return reply("只接受本轮本人消息和已知信号", false);
      if (!pending().some((o) => o.seq === p.seq)) pending().push({ seq: p.seq, cue: p.cue as Cue, target: p.target });
      return reply("本轮已暂存", true);
    },
  });
}
