#!/usr/bin/env node
// Su 项目 UI skill 防漂移校验：组件目录契约 + 共享库导出 + json-render catalog + 绕过共享组件的典型写法。
// 仅使用 Node 标准库，不读取凭据、不调用模型 API。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, "../..");

function parseArgs(argv) {
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) root = path.resolve(argv[++i]);
    else if (argv[i].startsWith("--root=")) root = path.resolve(argv[i].slice("--root=".length));
    else throw new Error(`Unknown argument: ${argv[i]} (usage: ui-check.mjs [--root <repo-root>])`);
  }
  return root;
}

function walk(dir, exts) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out.sort();
}

function linesOf(text) {
  return text.split(/\r?\n/);
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function parseCatalog(text, catalogRel) {
  const lines = linesOf(text);
  const entries = [];
  let current = null;
  lines.forEach((line, idx) => {
    const heading = line.match(/^###\s+(.+?)\s*$/);
    if (heading) {
      if (current) entries.push(current);
      current = {
        name: heading[1],
        line: idx + 1,
        catalogRel,
        path: null,
        pathLine: null,
        exports: [],
        exportLine: null,
      };
      return;
    }
    if (!current) return;
    const pathMatch = line.match(/^-\s*path:\s*`([^`]+)`/);
    if (pathMatch) {
      current.path = pathMatch[1];
      current.pathLine = idx + 1;
    }
    const exportMatch = line.match(/^-\s*export:\s*`([^`]+)`/);
    if (exportMatch) {
      current.exportLine = idx + 1;
      current.exports = exportMatch[1]
        .split(/[,;]/)
        .map((item) => item.trim())
        .filter(Boolean);
    }
  });
  if (current) entries.push(current);
  return entries;
}

function hasExport(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function|const|let|var|class|type|interface|enum)\\s+${escaped}\\b` +
      `|export\\s*\\{[^}]*\\b${escaped}\\b`,
  ).test(source);
}

function blockKeys(text, startPattern, endPattern, indent) {
  const lines = linesOf(text);
  const start = lines.findIndex((line) => startPattern.test(line));
  if (start < 0) return [];
  const keys = [];
  const keyRe = new RegExp(`^\\s{${indent}}([A-Z][A-Za-z0-9]*)\\s*[:,]`);
  for (let i = start + 1; i < lines.length; i++) {
    if (endPattern.test(lines[i])) break;
    const match = lines[i].match(keyRe);
    if (match) keys.push({ name: match[1], line: i + 1 });
  }
  return keys;
}

function run(root) {
  const issues = [];
  const warnings = [];
  const addIssue = (file, line, message, hint) => issues.push({ file, line, message, hint });

  const configPath = path.join(root, "skills/ui/check-config.json");
  if (!existsSync(configPath)) {
    addIssue("skills/ui/check-config.json", 1, "校验配置缺失", "从 Su 项目 UI skill 恢复 skills/ui/check-config.json");
    return { issues, warnings, stats: null };
  }
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const paths = config.paths;
  const catalogRel = paths.catalog;
  const catalogAbs = path.join(root, catalogRel);
  const skillAbs = path.join(root, paths.skill);
  const frontendAbs = path.join(root, paths.frontend);
  const frontendRel = paths.frontend;

  const requiredFiles = [
    catalogRel,
    paths.skill,
    `${frontendRel}/package.json`,
    `${frontendRel}/src/styles.css`,
    paths.jsonRenderCatalog,
    paths.jsonRenderRegistry,
  ];
  for (const file of requiredFiles) {
    if (!existsSync(path.join(root, file))) {
      addIssue(file, 1, "必需文件缺失", "确认当前位于 Su 项目仓库根目录，且 UI skill 文件齐全");
    }
  }
  if (issues.length) return { issues, warnings, stats: null };

  const pkg = JSON.parse(readFileSync(path.join(frontendAbs, "package.json"), "utf8"));
  if (!pkg.scripts || pkg.scripts["ui:check"] !== "node scripts/ui-check.mjs") {
    addIssue(
      `${frontendRel}/package.json`,
      1,
      "package.json 未暴露 ui:check 脚本",
      '添加 "ui:check": "node scripts/ui-check.mjs"',
    );
  }
  if (!existsSync(path.join(frontendAbs, "node_modules"))) {
    warnings.push(`WARN: ${frontendRel}/node_modules 缺失；先运行 cd ${frontendRel} && npm ci 再执行 npm test / npm run build`);
  }

  // SKILL.md 中的 references 链接必须真实存在
  const skillText = readFileSync(skillAbs, "utf8");
  linesOf(skillText).forEach((line, idx) => {
    for (const match of line.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = path.resolve(path.dirname(skillAbs), match[1]);
      if (!existsSync(target)) {
        addIssue(paths.skill, idx + 1, `SKILL.md 链接失效：${match[1]}`, "在 skills/ui 下创建对应文件并修正链接");
      }
    }
  });

  // 1. 组件目录登记项的路径与导出必须与源码一致
  const catalogText = readFileSync(catalogAbs, "utf8");
  const entries = parseCatalog(catalogText, catalogRel);
  const documentedExports = new Set();
  for (const entry of entries) {
    if (!entry.path || !entry.exports.length) {
      addIssue(
        catalogRel,
        entry.line,
        `目录条目 ${entry.name} 缺少 path 或 export 元数据`,
        "按 `- path: \\`...\\`` 与 `- export: \\`...\\`` 格式补全",
      );
      continue;
    }
    const abs = path.join(root, entry.path);
    if (!existsSync(abs)) {
      addIssue(catalogRel, entry.pathLine, `目录条目 ${entry.name} 的路径不存在：${entry.path}`, "修正 path 或把组件实现到该路径");
      continue;
    }
    const source = readFileSync(abs, "utf8");
    for (const name of entry.exports) {
      documentedExports.add(name);
      if (!hasExport(source, name)) {
        addIssue(
          catalogRel,
          entry.exportLine,
          `目录条目 ${entry.name} 声明的 export ${name} 在 ${entry.path} 中不存在`,
          "核对源码导出名并同步 components.md，或恢复该导出以保持兼容",
        );
      }
    }
  }

  // 2. 共享 UI 组件库导出的组件必须全部登记到目录（漏登记检查）
  const sharedDir = path.join(root, paths.sharedUiDir);
  const sharedFiles = walk(sharedDir, [".tsx"]);
  let sharedComponentCount = 0;
  for (const file of sharedFiles) {
    linesOf(readFileSync(file, "utf8")).forEach((line, idx) => {
      const match = line.match(/export\s+(?:function|const|class)\s+([A-Z][A-Za-z0-9]*)\b/);
      if (!match) return;
      sharedComponentCount++;
      if (!documentedExports.has(match[1])) {
        addIssue(
          rel(root, file),
          idx + 1,
          `共享 UI 组件 ${match[1]} 未在组件目录登记`,
          `在 ${catalogRel} 新增 ### ${match[1]} 条目并写明 path / export / props / 场景 / 正反例 / 可访问性`,
        );
      }
    });
  }

  // 3. json-render / OpenUI catalog 与 registry、文档表格三方一致
  const catalogSrc = readFileSync(path.join(root, paths.jsonRenderCatalog), "utf8");
  const registrySrc = readFileSync(path.join(root, paths.jsonRenderRegistry), "utf8");
  const catalogKeys = blockKeys(catalogSrc, /const componentDefinitions = \{/, /^\};/, 2);
  const registryKeys = blockKeys(registrySrc, /components: \{/, /^\s{2}\},/, 4);
  const catalogSectionIdx = linesOf(catalogText).findIndex((line) => line.startsWith("## 生成式卡片 catalog"));
  const documentedCatalogKeys = [];
  if (catalogSectionIdx >= 0) {
    linesOf(catalogText).slice(catalogSectionIdx).forEach((line, idx) => {
      const match = line.match(/^\|\s*([A-Z][A-Za-z0-9]*)\s*\|/);
      if (match) documentedCatalogKeys.push({ name: match[1], line: catalogSectionIdx + 1 + idx + 1 });
    });
  }
  const catalogSet = new Set(catalogKeys.map((k) => k.name));
  const registrySet = new Set(registryKeys.map((k) => k.name));
  const docSet = new Set(documentedCatalogKeys.map((k) => k.name));
  for (const key of catalogKeys) {
    if (!registrySet.has(key.name)) {
      addIssue(
        paths.jsonRenderRegistry,
        key.line,
        `catalog 组件 ${key.name} 在 registry 中缺少实现`,
        "在 registry.tsx 的 components 中登记该组件",
      );
    }
    if (!docSet.has(key.name)) {
      addIssue(
        catalogRel,
        catalogSectionIdx + 1,
        `生成式卡片 catalog 表漏登记 ${key.name}`,
        `在 ${catalogRel} 的 catalog 表新增 | ${key.name} | 行`,
      );
    }
  }
  for (const key of registryKeys) {
    if (!catalogSet.has(key.name)) {
      addIssue(
        paths.jsonRenderRegistry,
        key.line,
        `registry 组件 ${key.name} 未在 catalog.ts 声明`,
        "在 componentDefinitions 中声明其 props 契约",
      );
    }
  }
  for (const key of documentedCatalogKeys) {
    if (!catalogSet.has(key.name)) {
      addIssue(catalogRel, key.line, `catalog 表登记了不存在的组件 ${key.name}`, "删除该行或在 catalog.ts 中声明组件");
    }
  }

  // 4. TSX 扫描：硬编码颜色、裸控件增长、自写弹窗
  const srcFiles = walk(path.join(frontendAbs, "src"), [".tsx", ".ts"]);
  const hexRe = /(?<![A-Za-z0-9_])#[0-9a-fA-F]{3,8}\b/g;
  const rawControlRe = /<(button|input|textarea|select)\b/g;
  const modalRe = /modal-backdrop|aria-modal\s*=\s*["']true["']/g;
  const modalAllowed = config.modalAllowedPatterns || [];
  const colorAllowlist = config.colorAllowlist || {};
  const rawControlBudget = config.rawControlBudget || {};

  for (const file of srcFiles) {
    const fileRel = rel(root, file);
    const text = readFileSync(file, "utf8");
    const lines = linesOf(text);
    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      for (const match of line.matchAll(hexRe)) {
        const hex = match[0];
        if (!colorAllowlist[fileRel] || !colorAllowlist[fileRel][hex]) {
          addIssue(
            fileRel,
            lineNo,
            `检测到未授权硬编码颜色 ${hex}`,
            "改用 references/tokens.md 中的 var(--*) 语义色；若确属品牌 SVG/图表既有例外，" +
              "请在 skills/ui/check-config.json 的 colorAllowlist 登记理由",
          );
        }
      }
      if (!modalAllowed.some((p) => fileRel.startsWith(p))) {
        for (const match of line.matchAll(modalRe)) {
          addIssue(
            fileRel,
            lineNo,
            `检测到绕过共享 Modal 的自写弹窗/遮罩（${match[0]}）`,
            "复用 frontend/src/components/Modal.tsx 的 Modal 组件",
          );
        }
      }
    });

    const rawMatches = [];
    lines.forEach((line, idx) => {
      for (const match of line.matchAll(rawControlRe)) rawMatches.push({ line: idx + 1, tag: match[1] });
    });
    const budget = rawControlBudget[fileRel]?.count ?? 0;
    if (rawMatches.length > budget) {
      for (const item of rawMatches.slice(budget)) {
        addIssue(
          fileRel,
          item.line,
          `新增裸 <${item.tag}> 超出存量预算（当前 ${rawMatches.length}，允许 ${budget}）`,
          "先在 frontend/src/components/ui/ 实现或复用共享组件 / 共享 CSS 原语；" +
            "如为存量合法例外请更新 skills/ui/check-config.json 的 rawControlBudget 并写明理由",
        );
      }
    }
  }

  return {
    issues,
    warnings,
    stats: {
      entries: entries.length,
      sharedComponents: sharedComponentCount,
      jsonRender: catalogKeys.length,
      scanned: srcFiles.length,
    },
  };
}

try {
  const root = parseArgs(process.argv.slice(2));
  const { issues, warnings, stats } = run(root);
  for (const warning of warnings) console.log(warning);
  if (issues.length) {
    console.log(`FAIL: UI skill check found ${issues.length} issue(s)`);
    for (const issue of issues) {
      console.log(`  ${issue.file}:${issue.line} ${issue.message}`);
      console.log(`    hint: ${issue.hint}`);
    }
    process.exit(1);
  }
  console.log(
    `PASS: UI skill check (${stats.entries} catalog entries, ${stats.sharedComponents} shared UI exports, ` +
      `${stats.jsonRender} json-render components, ${stats.scanned} source files)`,
  );
} catch (error) {
  console.log(`FAIL: UI skill check could not run: ${error.message}`);
  console.log("    hint: 确认 Node.js 与 frontend/package.json 可用，或在 Su 项目根目录运行 cd frontend && npm run ui:check");
  process.exit(1);
}
