import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAssistantDelta,
  appendReasoningDelta,
  changeFilesOf,
  closeAssistantStream,
  closeReasoningStream,
  finishLatestToolByName,
  finishToolByCallId,
  formatTurnDuration,
  groupTurns,
  mapHistory,
  mapHistoryTurnFacts,
  startToolItem,
  summarizeChanges,
  summarizeToolRuns,
  summarizeTurn,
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

test("Chinese turn duration formats minutes, seconds and hours and never emits NaN", () => {
  assert.equal(formatTurnDuration(0, "zh"), "0 秒");
  assert.equal(formatTurnDuration(5, "zh"), "5 秒");
  assert.equal(formatTurnDuration(65, "zh"), "1 分 5 秒");
  assert.equal(formatTurnDuration(3661, "zh"), "1 小时 1 分 1 秒");
  assert.equal(formatTurnDuration(undefined, "zh"), "0 秒");
  assert.equal(formatTurnDuration(NaN, "zh"), "0 秒");
  assert.equal(formatTurnDuration(65, "en"), "1m 5s");
});

test("tool run outcome separates failed from interrupted with Orca's max formula", () => {
  const items = [
    { kind: "tool", id: "t1", callId: "c1", name: "bash", argsText: "{}", ok: true, status: "0.1s", done: true },
    { kind: "tool", id: "t2", callId: "c2", name: "bash", argsText: "{}", ok: false, status: "exit 1 · 0.2s", done: true },
    { kind: "tool", id: "t3", callId: "c3", name: "bash", argsText: "{}", ok: false, status: "interrupted", done: true },
    { kind: "tool", id: "t4", callId: "c4", name: "render_ui", argsText: "{}", ok: false, status: "failed", done: true },
  ];
  assert.deepEqual(summarizeToolRuns(items), {
    callCount: 4,
    failedCallCount: 2,     // max(failedState=1, isError=2)
    interruptedCallCount: 1,
    bashCalls: 3,
  });
});

test("parallel same-name tools pair by callId without crossing results", () => {
  let items = [
    { kind: "user", id: "u1", text: "run twice", n: 0 },
  ];
  items = startToolItem(items, { callId: "c1", name: "bash", args: { command: "echo one" } });
  items = startToolItem(items, { callId: "c2", name: "bash", args: { command: "echo two" } });
  items = finishToolByCallId(items, "c2", { output: "two", ok: false, status: "exit 1 · 0.1s" });
  items = finishToolByCallId(items, "c1", { output: "one", ok: true, status: "0.1s" });
  const [turn] = groupTurns(items);
  assert.equal(turn.body[0].output, "one");
  assert.equal(turn.body[0].ok, true);
  assert.equal(turn.body[1].output, "two");
  assert.equal(turn.body[1].ok, false);
  assert.equal(summarizeTurn(turn).failedCalls, 1);
});

test("legacy backend without callId still matches the latest tool by name", () => {
  let items = [{ kind: "tool", id: "sse-tool-1", callId: "sse-tool-1", name: "bash", argsText: "{}" }];
  items = finishLatestToolByName(items, "bash", { output: "old", ok: false, status: "exit 2" });
  assert.equal(items[0].output, "old");
  assert.equal(items[0].ok, false);
});

test("journal turn_end facts win over derived counts, and old history falls back cleanly", () => {
  const history = [
    { type: "user", text: "old", at: 1000 },
    { type: "thought", text: "thinking", at: 1001 },
    { type: "tool", name: "bash", ok: false, status: "exit 1 · 0.2s", args: { command: "false" }, done: true },
    { type: "changes", files: [{ path: "a.txt", status: "modified", added: 3, deleted: 1 }] },
    { type: "turn_end", status: "error", summary: "oops", at: 1065 },
  ];
  const items = mapHistory(history, "s", "ticket");
  const [derived] = groupTurns(items);
  const derivedStats = summarizeTurn(derived);
  assert.equal(derivedStats.status, "failed");
  assert.equal(derivedStats.toolCalls, 1);
  assert.equal(derivedStats.failedCalls, 1);
  assert.equal(derivedStats.elapsedSeconds, 65);
  assert.equal(derivedStats.source, "derived");
  assert.deepEqual(summarizeChanges(derived.body), { files: 1, added: 3, removed: 1 });

  const withFacts = groupTurns(items, mapHistoryTurnFacts(history));
  const stats = summarizeTurn(withFacts[0]);
  assert.equal(stats.status, "failed");
  assert.equal(stats.elapsedSeconds, 65);
  assert.equal(stats.source, "journal");
  assert.deepEqual(changeFilesOf(withFacts[0].body), [
    { path: "a.txt", status: "modified", added: 3, removed: 1 },
  ]);

  const journaled = [
    { type: "user", text: "new", at: 2000 },
    { type: "turn_end", status: "replied", elapsed_s: 12.4, model_calls: 2, tool_calls: 4,
      bash_calls: 3, failed_calls: 1, interrupted_calls: 0, at: 2012.5 },
  ];
  const [host] = groupTurns(mapHistory(journaled, "s", "ticket"), mapHistoryTurnFacts(journaled));
  const hostStats = summarizeTurn(host);
  assert.equal(hostStats.status, "completed");
  assert.equal(hostStats.elapsedSeconds, 12.4);
  assert.equal(hostStats.modelCalls, 2);
  assert.equal(hostStats.toolCalls, 4);
  assert.equal(hostStats.bashCalls, 3);
  assert.equal(hostStats.failedCalls, 1);
  assert.equal(hostStats.source, "journal");
});

test("thinking duration is computed only when timestamps exist", () => {
  const [turn] = groupTurns([
    { kind: "user", id: "u1", text: "q", n: 0 },
    { kind: "reasoning", id: "r1", text: "a", at: 100 },
    { kind: "reasoning", id: "r2", text: "b", at: 103 },
  ]);
  assert.equal(turn.thinking.startedAt, 100);
  assert.equal(turn.thinking.endedAt, 103);
  const [noTimes] = groupTurns([
    { kind: "user", id: "u2", text: "q", n: 0 },
    { kind: "reasoning", id: "r3", text: "a" },
  ]);
  assert.equal(noTimes.thinking.startedAt, undefined);
  assert.equal(noTimes.thinking.endedAt, undefined);
});

test("closing a reasoning stream keeps its start timestamp so the duration is shown", () => {
  let items = [{ kind: "user", id: "u1", text: "q", n: 0 }];
  items = appendReasoningDelta(items, "r1", "thinking");
  items = closeReasoningStream(items, "r1");
  const [turn] = groupTurns(items);
  assert.equal(turn.thinking.streaming, false);
  assert.equal(turn.thinking.startedAt, items[1].at);
  assert.equal(typeof turn.thinking.endedAt, "number");
  assert.equal(turn.thinking.endedAt, items[1].endedAt);
});
