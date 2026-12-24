import assert from "node:assert/strict";
import test from "node:test";
import { openFenceOf, splitStableMarkdown, stabilizeStreamingMarkdown } from "../src/chat/markdownStream.ts";

test("unclosed triple-backtick fence is closed for rendering only", () => {
  const partial = "Intro\n\n```js\nconst a = 1;\nconst b = 2;";
  assert.deepEqual(openFenceOf(partial), { char: "`", len: 3 });
  assert.equal(stabilizeStreamingMarkdown(partial), "Intro\n\n```js\nconst a = 1;\nconst b = 2;\n```");
  assert.equal(openFenceOf(stabilizeStreamingMarkdown(partial)), null);
});

test("closed fence and plain text are untouched", () => {
  const done = "Hi\n\n```\ncode\n```\n\nAfter";
  assert.equal(stabilizeStreamingMarkdown(done), done);
  assert.equal(openFenceOf(done), null);
  assert.equal(stabilizeStreamingMarkdown("plain text"), "plain text");
});

test("stable prefix splits at the last blank line outside fences", () => {
  const text = "First paragraph\n\nSecond paragraph\n\n```py\nx = 1\n\nprint(x)";
  const parts = splitStableMarkdown(stabilizeStreamingMarkdown(text));
  assert.equal(parts.stable, "First paragraph\n\nSecond paragraph\n\n");
  assert.ok(parts.tail.startsWith("```py"));
  assert.ok(parts.tail.endsWith("```"));
  assert.equal(parts.stable + parts.tail, stabilizeStreamingMarkdown(text));
});

test("nothing splits while a fence is open or there is no blank line", () => {
  assert.deepEqual(splitStableMarkdown("```js\na = 1\n\n"), { stable: "", tail: "```js\na = 1\n\n" });
  assert.deepEqual(splitStableMarkdown("one long paragraph"), { stable: "", tail: "one long paragraph" });
});
