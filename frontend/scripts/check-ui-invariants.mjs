import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const css = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
const chat = fs.readFileSync(path.join(root, "src/components/Chat.tsx"), "utf8");

const errors = [];

function checkRule(label, selectorPattern, requiredDeclarations) {
  const m = css.match(selectorPattern);
  if (!m) {
    errors.push(`Missing CSS guard rule for ${label}`);
    return;
  }
  const block = m[1];
  for (const [prop, re] of requiredDeclarations) {
    if (!re.test(block)) {
      errors.push(`${label}: expected ${prop} to match ${re} in src/styles.css`);
    }
  }
}

// 1. Prevent legacy `.bot-row { width: 100% }` from stretching top-dock bot pills (commit 5a28bb4).
checkRule(
  ".spatial-bot-pill.bot-row",
  /\.spatial-bot-pill\.bot-row\s*\{([^}]*)\}/,
  [
    ["width", /width\s*:\s*auto\b/],
    ["flex", /flex\s*:\s*0\s+0\s+auto\b/],
  ],
);

// 2. Prevent legacy `.bot-nav` borders from leaking onto left-island header icons (commit 538ab05).
checkRule(
  ".spatial-head-icons.bot-nav",
  /\.spatial-head-icons\.bot-nav\s*\{([^}]*)\}/,
  [
    ["border", /border\s*:\s*0\b/],
    ["padding", /padding\s*:\s*0\b/],
  ],
);

// 3. Ensure removed Full auto (Turbo) badge does not reappear in Chat composer.
if (/className=["'][^"']*auto-badge/.test(chat)) {
  errors.push("Chat.tsx must not render .auto-badge (removed per operator decision)");
}

// 4. Ensure dictation only snapshots draft base when starting (not when stopping).
if (/onClick=\{\(\)\s*=>\s*\{\s*heardBaseRef\.current\s*=\s*draft;/.test(chat)) {
  errors.push("Chat.tsx must guard `if (!dictation.listening) heardBaseRef.current = draft;` to prevent duplicate text on stop");
}

if (errors.length) {
  console.error("UI/CSS invariant check failed:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log("UI/CSS invariants OK");
