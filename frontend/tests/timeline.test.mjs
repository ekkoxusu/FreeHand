import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAssistantDelta,
  appendReasoningDelta,
  closeAssistantStream,
  closeReasoningStream,
  groupTurns,
  mapHistory,
  startToolItem,
} from "../src/chat/timeline.ts";

test("one turn merges every reasoning step into a single block above the body", () => {
  const items = [
    { kind: "user", id: "u1", text: "question", n: 0 },
    { kind: "reasoning", id: "r1", text: "first thought" },
    { kind: "tool", id: "t1", callId: "t1", name: "bash", argsText: "{}", args: { command: "ls" }, done: true },
    { kind: "assistant", id: "a1", text: "partial answer" },
    { kind: "reasoning", id: "r2", text: "second thought" },
    { kind: "assistant", id: "a2", text: "final answer" },
    { kind: "reasoning", id: "r3", text: "third thought" },
  ];

  const turns = groupTurns(items);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].user.id, "u1");
  assert.deepEqual(turns[0].thinking, {
    id: "think-turn-u1",
    segments: ["first thought", "second thought", "third thought"],
    streaming: false,
  });
  assert.deepEqual(
    turns[0].body.map((it) => [it.kind, it.id]),
    [
      ["tool", "t1"],
      ["assistant", "a1"],
      ["assistant", "a2"],
    ],
  );
});

test("each user turn keeps its own thinking block", () => {
  const items = [
    { kind: "user", id: "u1", text: "one", n: 0 },
    { kind: "reasoning", id: "r1", text: "think one" },
    { kind: "assistant", id: "a1", text: "answer one" },
    { kind: "user", id: "u2", text: "two", n: 1 },
    { kind: "reasoning", id: "r2", text: "think two" },
    { kind: "assistant", id: "a2", text: "answer two" },
  ];

  const turns = groupTurns(items);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].thinking.segments, ["think one"]);
  assert.deepEqual(turns[1].thinking.segments, ["think two"]);
});

test("legacy history with multiple thought entries normalizes to one block", () => {
  const history = [
    { type: "user", text: "legacy", n: 0 },
    { type: "thought", text: "old thought one" },
    {
      type: "tool",
      name: "bash",
      args: { command: "pytest -q" },
      ok: true,
      done: true,
      output: "ok",
      status: "0.1s",
    },
    { type: "thought", text: "old thought two" },
    { type: "assistant", text: "first reply" },
    { type: "thought", text: "old thought three" },
    { type: "assistant", text: "second reply" },
  ];

  const turns = groupTurns(mapHistory(history, "session", "ticket"));
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].thinking.segments, ["old thought one", "old thought two", "old thought three"]);
  assert.equal(turns[0].thinking.streaming, false);
  assert.deepEqual(
    turns[0].body.map((it) => it.kind),
    ["tool", "assistant", "assistant"],
  );
});

test("streaming reasoning phases stay one block across text and tool events", () => {
  let items = [{ kind: "user", id: "u1", text: "go", n: 0 }];
  items = appendReasoningDelta(items, "r1", "thinking");
  items = appendReasoningDelta(items, "r1", " one");
  items = closeReasoningStream(items, "r1");
  items = appendAssistantDelta(items, "a1", "looking");
  items = closeAssistantStream(items, "a1");
  items = startToolItem(items, { callId: "call1", name: "bash", args: { command: "echo hi" } });
  items = appendReasoningDelta(items, "r2", "thinking two");
  items = appendAssistantDelta(items, "a2", "done");
  items = closeAssistantStream(items, "a2");

  let [turn] = groupTurns(items);
  assert.equal(turn.thinking.streaming, true);
  assert.deepEqual(turn.thinking.segments, ["thinking one", "thinking two"]);
  assert.deepEqual(turn.body.map((it) => it.kind), ["assistant", "tool", "assistant"]);

  items = closeReasoningStream(items);
  [turn] = groupTurns(items);
  assert.equal(turn.thinking.streaming, false);
});

test("empty reasoning entries do not create a block after they finish", () => {
  const empty = groupTurns([
    { kind: "user", id: "u1", text: "q", n: 0 },
    { kind: "reasoning", id: "r1", text: "" },
  ]);
  assert.equal(empty[0].thinking, null);

  const live = groupTurns([
    { kind: "user", id: "u1", text: "q", n: 0 },
    { kind: "reasoning", id: "r1", text: "", streaming: true },
  ]);
  assert.equal(live[0].thinking.streaming, true);
  assert.deepEqual(live[0].thinking.segments, []);
});
