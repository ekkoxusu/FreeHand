import assert from "node:assert/strict";
import test from "node:test";
import { mapHistory, reconcileHistory } from "../src/chat/timeline.ts";

test("reconcile transfers optimistic user id to confirmed history without duplicating", () => {
  const optimistic = [
    { kind: "user", id: "u-abc", text: "hello" },
    { kind: "assistant", id: "a1", text: "hi", streaming: true },
    { kind: "tool", id: "c1", callId: "c1", name: "bash", argsText: "{}", done: true },
  ];
  const history = mapHistory([
    { type: "user", text: "hello", at: 1000 },
    { type: "assistant", text: "hi", at: 1002 },
    { type: "tool", callId: "c1", name: "bash", args: {}, output: "ok", ok: true, done: true },
  ], "s", "t");
  const next = reconcileHistory(optimistic, history);
  assert.equal(next.length, 3);
  assert.equal(next[0].id, "u-abc");
  assert.equal(next[1].id, "a1");
  assert.notEqual(next[1].streaming, true);
  assert.equal(next[2].output, "ok");
  assert.equal(next[2].id, "c1");
});

test("reconcile keeps unchanged settled items and appends new tail only", () => {
  const prev = mapHistory([
    { type: "user", text: "one", n: 0 },
    { type: "assistant", text: "first" },
  ], "s", "t");
  const history = mapHistory([
    { type: "user", text: "one", n: 0 },
    { type: "assistant", text: "first" },
    { type: "user", text: "two", n: 1 },
    { type: "assistant", text: "second" },
  ], "s", "t");
  const next = reconcileHistory(prev, history);
  assert.equal(next.length, 4);
  assert.equal(next[0], prev[0]);
  assert.equal(next[1], prev[1]);
  assert.equal(next[2].text, "two");
  assert.equal(next[3].text, "second");
});

test("reconcile of a failed retry does not create a duplicate user item", () => {
  const prev = [
    { kind: "user", id: "u-retry", text: "again" },
    { kind: "error", id: "err-1", text: "boom" },
  ];
  const history = mapHistory([{ type: "user", text: "again" }], "s", "t");
  const next = reconcileHistory(prev, history);
  assert.equal(next.filter((x) => x.kind === "user").length, 1);
  assert.equal(next[0].id, "u-retry");
});
