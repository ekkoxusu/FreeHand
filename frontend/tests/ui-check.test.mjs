import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const script = path.join(root, "frontend/scripts/ui-check.mjs");

function fixture() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "su-ui-check-"));
  for (const rel of ["frontend/package.json", "frontend/src", "frontend/scripts", "skills/ui"]) {
    cpSync(path.join(root, rel), path.join(tmp, rel), { recursive: true });
  }
  return tmp;
}

function runCheck(tmp) {
  return spawnSync(process.execPath, [script, "--root", tmp], { encoding: "utf8" });
}

function appendLine(tmp, rel, extra) {
  const abs = path.join(tmp, rel);
  writeFileSync(abs, `${readFileSync(abs, "utf8")}\n${extra}\n`);
  return readFileSync(abs, "utf8").trimEnd().split("\n").length;
}

function replaceOnce(tmp, rel, from, to) {
  const abs = path.join(tmp, rel);
  const text = readFileSync(abs, "utf8");
  assert.ok(text.includes(from), `fixture missing ${from}`);
  writeFileSync(abs, text.replace(from, to));
}

test("ui-check passes on the current Su repository and fails on concrete drift fixtures", () => {
  const tmp = fixture();
  try {
    const clean = runCheck(tmp);
    assert.equal(clean.status, 0, clean.stdout);

    // 1. 硬编码颜色
    const colorLine = appendLine(tmp, "frontend/src/components/ui/ErrorBanner.tsx", 'const bad = "#123456";');
    let res = runCheck(tmp);
    assert.equal(res.status, 1);
    assert.match(res.stdout, new RegExp(`frontend/src/components/ui/ErrorBanner\\.tsx:${colorLine}.*#123456`));
    assert.match(res.stdout, /hint:.*var\(--\*\)/);
    replaceOnce(tmp, "frontend/src/components/ui/ErrorBanner.tsx", 'const bad = "#123456";\n', "");

    // 2. 新增裸控件超出存量预算
    const buttonLine = appendLine(
      tmp,
      "frontend/src/App.tsx",
      'export const driftButton = <button className="ghost">x</button>;',
    );
    res = runCheck(tmp);
    assert.equal(res.status, 1);
    assert.match(res.stdout, new RegExp(`frontend/src/App\\.tsx:${buttonLine}.*<button>`));
    assert.match(res.stdout, /hint:.*rawControlBudget/);
    replaceOnce(tmp, "frontend/src/App.tsx", 'export const driftButton = <button className="ghost">x</button>;\n', "");

    // 3. 自写弹窗
    const modalLine = appendLine(
      tmp,
      "frontend/src/App.tsx",
      'export const driftModal = <div className="modal-backdrop" />;',
    );
    res = runCheck(tmp);
    assert.equal(res.status, 1);
    assert.match(res.stdout, new RegExp(`frontend/src/App\\.tsx:${modalLine}.*modal-backdrop`));
    assert.match(res.stdout, /hint:.*Modal/);
    replaceOnce(tmp, "frontend/src/App.tsx", 'export const driftModal = <div className="modal-backdrop" />;\n', "");

    // 4. 共享库漏登记
    const exportLine = appendLine(
      tmp,
      "frontend/src/components/ui/ErrorBanner.tsx",
      "export function DriftWidget() { return null; }",
    );
    res = runCheck(tmp);
    assert.equal(res.status, 1);
    assert.match(res.stdout, new RegExp(`frontend/src/components/ui/ErrorBanner\\.tsx:${exportLine}.*DriftWidget`));
    assert.match(res.stdout, /hint:.*components\.md/);
    replaceOnce(
      tmp,
      "frontend/src/components/ui/ErrorBanner.tsx",
      "export function DriftWidget() { return null; }\n",
      "",
    );

    // 5. 组件目录路径失效
    replaceOnce(
      tmp,
      "skills/ui/references/components.md",
      "- path: `frontend/src/components/ui/ErrorBanner.tsx`",
      "- path: `frontend/src/components/ui/Missing.tsx`",
    );
    res = runCheck(tmp);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /skills\/ui\/references\/components\.md:\d+.*Missing\.tsx/);
    assert.match(res.stdout, /hint:.*修正 path/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
