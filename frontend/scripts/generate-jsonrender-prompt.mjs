import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jsonRenderCatalog } from "../src/jsonrender/catalog.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "../../src/freehand/runtime/jsonrender_prompt.py");
const prompt = jsonRenderCatalog.prompt();
fs.writeFileSync(
  out,
  `"""Auto-generated from the json-render catalog (see frontend/scripts/generate-jsonrender-prompt.mjs)."""\n\n`
    + `JSONRENDER_PROMPT = ${JSON.stringify(prompt)}\n`,
);
console.log("wrote", out, "chars", prompt.length, "components", jsonRenderCatalog.componentNames.length);
