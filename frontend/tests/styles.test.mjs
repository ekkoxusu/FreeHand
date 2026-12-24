import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing CSS block for ${selector}`);
  return match[1];
}

test("listening theme tokens use sky blue in light and dark themes without changing danger", () => {
  const root = block(":root");
  const dark = block('html[data-theme="dark"]');
  assert.match(root, /--danger:\s*#dc2626;/);
  assert.match(dark, /--danger:\s*#f87171;/);
  assert.match(root, /--listening:\s*#2563eb;/);
  assert.match(dark, /--listening:\s*#60a5fa;/);
});

test("microphone listening state uses --listening for icon, border, tint and pulse", () => {
  const listening = block(".mic-btn.listening");
  assert.match(listening, /color:\s*var\(--listening\);/);
  assert.match(listening, /border-color:\s*var\(--listening\);/);
  assert.match(listening, /background:\s*color-mix\(in srgb, var\(--listening\) 9%, transparent\);/);
  assert.match(
    listening,
    /box-shadow:\s*0 0 0 4px color-mix\(in srgb, var\(--listening\) 18%, transparent\);/,
  );
  assert.match(listening, /animation:\s*mic-pulse 1\.3s ease-in-out infinite;/);

  const pulse = block("@keyframes mic-pulse");
  assert.match(pulse, /50%\s*\{[^}]*box-shadow:[^}]*var\(--listening\) 20%/);
});

test("hover and focus keep the listening state blue instead of accent hover", () => {
  const hover = block(".mic-btn.listening:hover:not(:disabled),\n.mic-btn.listening:focus-visible");
  assert.match(hover, /color:\s*var\(--listening\);/);
  assert.match(hover, /border-color:\s*var\(--listening\);/);
  assert.match(hover, /background:\s*color-mix\(in srgb, var\(--listening\) 9%, transparent\);/);
});
