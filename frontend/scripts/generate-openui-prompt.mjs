import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openuiChatLibrary, openuiChatPromptOptions } from "@openuidev/react-ui";
import { createLibrary } from "@openuidev/react-lang";

const here = path.dirname(fileURLToPath(import.meta.url));
const names = JSON.parse(fs.readFileSync(path.join(here, "../src/openui/library.json"), "utf8"));
const lib = createLibrary({
  components: names.map((n) => openuiChatLibrary.components[n]).filter(Boolean),
  root: "Card",
});
const spec = openuiChatLibrary.toSpec();
const lines = [];
for (const name of names) {
  const c = spec.components[name];
  if (!c) continue;
  let sig = c.signature;
  let desc = c.description || "";
  if (name === "Card") {
    sig = "Card(children: (any allowed component)[], sources?: {url?: string, title: string, sourceName: string}[])";
    desc = "Vertical container for all content in a card; root must be Card(...).";
  }
  if (name === "Tag") {
    sig = 'Tag(text: string, size?: "sm" | "md" | "lg", variant?: "neutral" | "info" | "success" | "warning" | "danger")';
  }
  lines.push(`- ${sig} — ${desc}`);
}
const prompt = [
  "Render an interactive UI card in the user's web chat.",
  "",
  "How to use:",
  "- Call the render_ui tool with the `openui` argument set to a valid openui-lang program (no markdown fences and no prose inside the argument); define `root = Card(...)` as the first line.",
  "- Use ONLY the exact component names listed below. Never invent names or pass named/colon arguments: all arguments are POSITIONAL in the order of each signature.",
  "- Do NOT use reactive $-variables or @Set/@Reset in v1; every prop must be a literal, array, object or defined component reference. The only button actions are @ToAssistant(\"message\", {key: \"value\"}) and @OpenUrl(\"https://...\").",
  "- Use a card when a visual, structured or interactive answer helps; otherwise reply in plain text. Never put secrets or credentials in a card.",
  '- Actions: Button(\"label\", @ToAssistant(\"message\", {key: \"value\"}), \"primary\") sends a follow-up message to this chat when clicked; @OpenUrl(\"https://...\") opens a link; @Set($var, value) / @Reset($var) change local card state.',
  "- You may call render_ui once per turn; after it returns, continue with a short text reply.",
  "",
  "openui-lang syntax:",
  "- Each statement is one line: `id = Expression`.",
  "- Strings use double quotes; arrays use [a, b, c]; booleans are true/false.",
  "- References may be hoisted, but every defined variable (except root) must be used by a parent.",
  "- Every action button needs a valid action expression or is omitted.",
  "",
  "Allowed components and exact signatures:",
  ...lines,
  "",
  "Examples:",
  'root = Card([header, txt, btns])',
  'header = CardHeader("Weekly report", "Summary")',
  'txt = TextContent("Revenue grew 12% this week.")',
  'btns = Buttons([ask, docs])',
  'ask = Button("Ask a follow-up", @ToAssistant("Tell me more about this week"), "primary")',
  'docs = Button("Open docs", @OpenUrl("https://example.com/docs"))',
  "",
  "# Form example with a text input:",
  'root = Card([header, form])',
  'header = CardHeader("Quick note", "Tell me what to do next")',
  'noteInput = Input("note", "Type a note...")',
  'noteField = FormControl("Note", noteInput, "Optional")',
  'submit = Button("Send note", @ToAssistant("Here is my note"), "primary")',
  'form = Form("noteForm", Buttons([submit]), [noteField])',
  "",
].join("\n");
const out = path.join(here, "../../src/freehand/runtime/openui_prompt.py");
fs.writeFileSync(out, `"""Auto-generated from @openuidev/react-ui openuiChatLibrary subset (see frontend/scripts/generate-openui-prompt.mjs)."""\n\nOPENUI_PROMPT = ${JSON.stringify(prompt)}\n`);
console.log("wrote", out, "chars", prompt.length, "components", Object.keys(lib.components).length);
