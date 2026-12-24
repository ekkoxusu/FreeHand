import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("ItemsBoard is a shared component used by BotPanel with all six statuses and API routes", () => {
  const board = read("../src/components/ui/ItemsBoard.tsx");
  const panel = read("../src/components/BotPanel.tsx");
  assert.match(board, /export function ItemsBoard\(/);
  for (const status of ["planned", "in_progress", "waiting", "needs_you", "done", "canceled"]) {
    assert.ok(board.includes(`"${status}"`), status);
  }
  assert.ok(board.includes("/api/items"));
  assert.ok(board.includes("/api/bots"));
  assert.ok(board.includes("apiPatch"));
  assert.ok(board.includes("apiPost"));
  assert.ok(board.includes('from "../Modal"'));
  assert.ok(board.includes('import { StatBadge } from "./StatBadge"'));
  assert.ok(board.includes('import { ErrorBanner } from "./ErrorBanner"'));
  assert.ok(board.includes("No items yet"));
  assert.doesNotMatch(board, /#[0-9a-fA-F]{3,8}\b/);
  assert.match(panel, /const TABS = \[.*"items"\]/);
  assert.ok(panel.includes("<ItemsBoard />"));
});

test("Items styles use semantic tokens, focus states and a narrow-screen breakpoint", () => {
  const css = read("../src/styles.css");
  const board = css.match(/\.items-board\s*\{([^}]*)\}/);
  assert.ok(board, "missing .items-board");
  const row = css.match(/\.item-row\s*\{([^}]*)\}/);
  assert.ok(row && /var\(--border\)/.test(row[1]) && /var\(--bg-elev\)/.test(row[1]));
  assert.match(css, /\.item-row:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
  assert.match(css, /\.item-row:hover:not\(:disabled\)\s*\{[^}]*var\(--bg-hover\)/);
  assert.match(css, /@media \(max-width: 600px\)\s*\{[^}]*\.items-toolbar/s);
  assert.doesNotMatch(board[1], /#[0-9a-fA-F]{3,8}\b/);
});

test("i18n keeps the owner's Items/任务板 and needs_you wording", () => {
  const i18n = read("../src/i18n.tsx");
  assert.match(i18n, /"Items":\s*"Items \/ 任务板"/);
  assert.match(i18n, /"needs_you":\s*"待拍板"/);
  assert.match(i18n, /"planned":\s*"计划中"/);
  assert.match(i18n, /"in_progress":\s*"进行中"/);
  assert.match(i18n, /"waiting":\s*"等待中"/);
  assert.match(i18n, /"done":\s*"已完成"/);
  assert.match(i18n, /"canceled":\s*"已取消"/);
});
