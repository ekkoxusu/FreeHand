---
name: su-ui
description: Su 项目前端/UI 改动必须遵循的项目级 UI skill：组件与 token 契约、交互状态、可访问性与防漂移校验。
---

# Su 项目 UI skill

本 skill 是 Su 项目（`frontend/`）所有前端/UI 改动的唯一入口。组织方式参考 OpenUI 官方 Agent Skill：短索引 + 按需加载的 references + 组件库作为唯一契约 + 自动校验防漂移。

## 何时使用

任何涉及 `frontend/src/**/*.tsx`、`frontend/src/styles.css` 或 UI 交互的改动，动手前必须先读本文件，再按需读取 references。

## 硬规则（不可绕过）

1. **先查现有组件目录再写代码**：先在 [references/components.md](references/components.md)
   查现有组件与 CSS 原语；没有再在 `frontend/src/components/ui/` 实现并登记目录，最后使用。
   禁止静默手写一次性按钮、输入框、弹窗、图标或错误条。
2. **复用共享组件与设计 token**：颜色、阴影、圆角、字体、间距、动效只用
   [references/tokens.md](references/tokens.md) 中列出的真实变量；禁止散落硬编码颜色值。
   SVG 品牌渐变、上下文图表色板等既有授权例外见 [check-config.json](check-config.json)，
   新增例外需写明理由并登记。
3. **交互状态齐全**：hover / focus-visible / active / disabled / loading / empty / error
   按 [references/patterns.md](references/patterns.md) 补齐。
4. **可复用组件必须抽到共享 UI 组件库**：出现第二处同类 UI 或抽离页面私有组件时，
   抽到 `frontend/src/components/ui/`，保持既有视觉与行为不变，并回写
   [references/components.md](references/components.md)（路径、导出、props、场景、正反例、
   可访问性与响应式注意点）。
5. **修改已有 props 保持兼容**：只能新增可选字段或保持原签名；不擅自重命名/删除既有导出、
   组件名与 CSS 类名。
6. **生成式卡片契约**：`frontend/src/jsonrender/catalog.ts` 是 `render_ui` 的唯一组件契约；
   改 catalog 必须同步 `frontend/src/jsonrender/registry.tsx` 和 components.md 的 catalog 表，
   并运行 `npm run generate:jsonrender-prompt`。
7. **完成前运行校验并按清单做真实页面验收**：`cd frontend && npm run ui:check`、
   `npm test`、`npm run build`，再按 [references/checklist.md](references/checklist.md)
   完成桌面 + 390px、浅色/深色真实页面验收。

## 找不到现成组件时的默认路径

先在 `frontend/src/components/ui/` 实现共享组件 → 在 components.md 登记目录 → 再在页面引用；
缺 token 时在 `frontend/src/styles.css` 的 `:root` 与 `html[data-theme="dark"]` 同时补语义变量
并登记 tokens.md。不静默手写一次性控件，不因缺 token 改用硬编码色。

## References（按需读取）

- [references/tokens.md](references/tokens.md) — 浅/深色语义色、字体、间距、圆角、阴影、动效、z-index
- [references/components.md](references/components.md) — 共享组件、页面组件、CSS 原语与 json-render catalog 目录
- [references/patterns.md](references/patterns.md) — 聊天页/设置页布局、交互状态、弹窗、图标、响应式与浅深色规则
- [references/checklist.md](references/checklist.md) — 交付前检查清单与 headless 验收步骤
- [check-config.json](check-config.json) — 校验规则与既有合法例外清单

## 校验命令

```bash
cd frontend && npm run ui:check
```

失败时按输出的 `文件:行` 与修复提示处理。脚本只依赖 Node 标准库，不调用真实模型 API，也不产生临时文件。
