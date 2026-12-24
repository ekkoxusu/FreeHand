import assert from "node:assert/strict";
import test from "node:test";
import { DeltaCoalescer, COALESCE_WINDOW_MS } from "../src/chat/coalescer.ts";
import {
  applyDeltaBatch,
  appendAssistantDelta,
  appendToolArgs,
  buildTimelineIndex,
  closeAssistantStream,
  finishToolByCallId,
  startToolItem,
} from "../src/chat/timeline.ts";

test("coalescer accumulates by (kind, id) in arrival order and emits one batch", async () => {
  const batches = [];
  const c = new DeltaCoalescer((b) => batches.push(b), 20);
  c.push("reasoning", "r1", "think ");
  c.push("text", "a1", "Hello");
  c.push("reasoning", "r1", "more");
  c.push("text", "a1", ", world");
  c.push("text", "a2", "!");
  assert.equal(batches.length, 0);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [
    { kind: "reasoning", id: "r1", delta: "think more" },
    { kind: "text", id: "a1", delta: "Hello, world" },
    { kind: "text", id: "a2", delta: "!" },
  ]);
  assert.equal(COALESCE_WINDOW_MS, 48);
});

test("flush preserves order and never drops the tail delta", () => {
  const batches = [];
  const c = new DeltaCoalescer((b) => batches.push(b), 1000);
  c.push("text", "a1", "start ");
  c.push("text", "a1", "middle ");
  c.flush();
  c.push("text", "a1", "tail");
  c.flush();
  assert.deepEqual(batches.map((b) => b[0].delta), ["start middle ", "tail"]);
  const items = batches.flat().reduce((acc, d) =>
    applyDeltaBatch(acc, [d]).items, [{ kind: "user", id: "u1", text: "q" }]);
  assert.equal(items[1].text, "start middle tail");
  c.cancel();
});

test("applyDeltaBatch revises one slot per frame and keeps untouched item identity", () => {
  const base = [
    { kind: "user", id: "u1", text: "q" },
    { kind: "assistant", id: "a1", text: "A", streaming: true },
    { kind: "reasoning", id: "r1", text: "R", streaming: true },
  ];
  const index = buildTimelineIndex(base);
  const { items, index: nextIndex } = applyDeltaBatch(base, [
    { kind: "text", id: "a1", delta: "a" },
    { kind: "text", id: "a1", delta: "b" },
    { kind: "reasoning", id: "r1", delta: "!" },
  ], index);
  assert.equal(items[0], base[0]);
  assert.equal(items[1].text, "Aab");
  assert.equal(items[2].text, "R!");
  assert.equal(nextIndex.byId.get("assistant:a1"), 1);
  assert.equal(nextIndex.byId.get("reasoning:r1"), 2);

  const closed = closeAssistantStream(items, "a1", nextIndex);
  assert.equal(closed[1].streaming, false);
  assert.equal(closed[0], base[0]);
});

test("indexed tool reducers pair by callId without full-table copies", () => {
  let items = [{ kind: "user", id: "u1", text: "q" }];
  let index = buildTimelineIndex(items);
  const apply = (next) => {
    items = next;
    index = buildTimelineIndex(items);
  };
  apply(startToolItem(items, { callId: "c1", name: "bash" }));
  apply(appendToolArgs(items, "c1", '{"command":', index));
  apply(appendToolArgs(items, "c1", '"echo ok"}', index));
  apply(finishToolByCallId(items, "c1", { output: "ok", ok: true }, index));
  assert.equal(items[1].argsText, '{"command":"echo ok"}');
  assert.equal(items[1].args.command, "echo ok");
  assert.equal(items[1].done, true);
  assert.equal(items[1].output, "ok");
});

test("appending deltas in arrival order never loses characters", () => {
  let items = [];
  const chunks = "The quick brown fox jumps over the lazy dog.".match(/.{1,3}/g);
  for (const chunk of chunks) items = appendAssistantDelta(items, "a1", chunk);
  assert.equal(items[0].text, "The quick brown fox jumps over the lazy dog.");
});
