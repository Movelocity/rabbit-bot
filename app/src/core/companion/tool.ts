import { asksMind } from "./mind.ts";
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
  verify: () => Promise<boolean> = async () => false,
) {
  return defineTool({
    name: "companion",
    label: "私聊状态",
    description:
      "read/observe 必须给 seq。仅本人明确询问时，interests 查兴趣、thoughts 查想法、proposals 查讨论提议、search 用 query 查关键词、history 用 topic 查观点变化。没有发送、创建任务或持久化自由文本的能力。",
    parameters: Type.Object({
      action: Type.String(),
      seq: Type.Optional(Type.Integer()),
      query: Type.Optional(Type.String()),
      topic: Type.Optional(Type.Integer()),
      cue: Type.Optional(Type.String()),
      target: Type.Optional(Type.Integer()),
    }),
    async execute(_id, p) {
      const reply = (text: string, ok: boolean) => ({
        content: [{ type: "text" as const, text }],
        details: { ok },
      });
      if (["interests", "thoughts", "proposals", "search", "history"].includes(p.action)) {
        const request = () => batch().at(-1);
        const m = request();
        if (
          !m ||
          !c.owns(m) ||
          m.media_type !== "text" ||
          !asksMind(m.text) ||
          m.seq <= c.state().floor ||
          !(await verify()) ||
          request()?.seq !== m.seq ||
          m.seq <= c.state().floor
        )
          return reply("仅在已核验的主人本轮明确询问想法时查询", false);
        const result = c.mind.query(p.action, now(), p.query, p.topic);
        return reply(
          JSON.stringify({ result, guide: "仅作过去观点的参考。按当前语境自然回应，不照读，不把提议当作共识。" }),
          true,
        );
      }
      const seq = p.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)
        return reply("需要有效消息序号", false);
      if (p.action === "read") {
        const text = c.read(seq, now());
        return reply(text ? JSON.stringify({ seq, text }) : "没有有效来源", !!text);
      }
      if (
        p.action !== "observe" ||
        !cues.includes(p.cue as Cue) ||
        !batch().some((m) => c.owns(m) && m.seq === p.seq)
      )
        return reply("只接受本轮本人消息和已知信号", false);
      if (!pending().some((o) => o.seq === p.seq)) pending().push({ seq, cue: p.cue as Cue, target: p.target });
      return reply("本轮已暂存", true);
    },
  });
}
