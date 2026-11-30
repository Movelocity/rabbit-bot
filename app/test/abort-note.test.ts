/** 中止接续说明：程序按工具记录整理进度，按中止原因给不同的接着做的办法。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAbortNote } from "../src/agent/abort-note.ts";

const o = { reason: "turn-timeout", idleMs: 300_000, maxMs: 1_800_000 };

test("什么都没做：不生成说明，原样重试", () => {
  assert.equal(buildAbortNote({ toolCalls: [], assistantText: "" }, o), "");
});

test("idle 卡在工具上：列出已完成步骤和卡住的调用，叫它别原样再调", () => {
  const note = buildAbortNote({
    toolCalls: [
      { name: "read_file", args: { path: "/work/a.md" }, result: "内容", isError: false },
      { name: "write_file", args: { path: "/work/b.md" }, result: "写入失败", isError: true },
    ],
    pendingTools: [{ name: "terminal", args: { cmd: "make all" } }],
    assistantText: "", timeoutKind: "idle", elapsedMs: 420_000,
  }, o);
  assert.match(note, /共 2 次/);
  assert.match(note, /1\. read_file .*→ 成功：内容/);
  assert.match(note, /2\. write_file .*→ 失败：写入失败/);
  assert.match(note, /卡住没返回的调用：terminal .*make all/);
  assert.match(note, /卡在「terminal」上，5 分钟 没有任何进展/);
  assert.match(note, /不要用同样的参数原样再调/);
  assert.match(note, /跑了约 7 分钟/);
});

test("超过单轮上限：叫它先回用户、拆小或交给后台任务", () => {
  const note = buildAbortNote({
    toolCalls: [{ name: "knowledge", args: {}, result: "x", isError: false }],
    assistantText: "写到一半的回复", timeoutKind: "ceiling",
  }, o);
  assert.match(note, /单轮 30 分钟 的上限/);
  assert.match(note, /task create/);
  assert.match(note, /草稿：写到一半的回复/);
});

test("非超时的中止不说「多久没进展」", () => {
  const note = buildAbortNote({
    toolCalls: [{ name: "memory", args: {}, result: "x", isError: false }], assistantText: "",
  }, { ...o, reason: "aborted" });
  assert.match(note, /意外中断/);
  assert.doesNotMatch(note, /没有任何进展/);
});

test("步骤太多只列最近的，参数和结果都截断", () => {
  const calls = Array.from({ length: 40 }, (_, i) => ({
    name: "read_file", args: { path: `/f${i}`, pad: "x".repeat(500) }, result: "y".repeat(500), isError: false,
  }));
  const note = buildAbortNote({ toolCalls: calls, assistantText: "" }, o);
  assert.match(note, /共 40 次，只列最近 15 次/);
  assert.match(note, /^26\. read_file/m);
  assert.doesNotMatch(note, /\/f24"/);
  assert.ok(note.length < 7000, `说明不能太长：${note.length}`);
});
