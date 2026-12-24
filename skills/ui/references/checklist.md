# 交付前检查清单（Su 项目）

按 SKILL.md 完成改动后逐项执行；任一失败不得提交。

## 1. 静态校验与防漂移

```bash
cd frontend
npm run ui:check     # 组件目录路径/导出、共享库漏登记、json-render catalog 一致性、硬编码颜色/裸控件/自写弹窗
npm test             # 前端离线测试（含 styles.test.mjs 对苍穹蓝与 danger 的锁定）
npm run build        # tsc --noEmit && vite build（类型检查 + 构建）
```

- `ui:check` 首次必须 PASS；若失败，按输出的 `文件:行` 和修复提示处理，或按 `skills/ui/check-config.json` 的规则登记有理由的既有例外。
- 新增共享组件后，确认 `components.md` 已有对应 `###` 条目、`path` 与 `export` 与源码一致。
- 变更 `frontend/src/jsonrender/catalog.ts` 时同步 `registry.tsx`、components.md 的 catalog 表，并运行 `npm run generate:jsonrender-prompt`。
- 依赖缺失或命令不存在时，先 `cd frontend && npm ci`，不要绕过校验。

## 2. 组件复用与 token

- [ ] 先在 [components.md](components.md) 查过目录，能复用的全部复用；新可复用 UI 已抽到 `frontend/src/components/ui/` 并回写目录。
- [ ] 未散落硬编码颜色、一次性按钮/输入框/弹窗/图标；新增色值已在 `:root` 与 `html[data-theme="dark"]` 成对定义并登记 [tokens.md](tokens.md)。
- [ ] 未改动既有组件导出名、props 语义或 CSS 类名；新增 props 为可选且向后兼容。

## 3. 状态与可访问性

- [ ] hover / focus-visible / active / disabled / loading / empty / error 齐全（见 [patterns.md](patterns.md)）。
- [ ] 弹窗统一 `Modal`，有 Esc 与遮罩关闭；图标按钮有 `aria-label`；装饰 SVG 有 `aria-hidden="true"`；错误用 `ErrorBanner`（`role="alert"`）。

## 4. 真实页面 headless 验收

禁止打开可见浏览器窗口、`open` 或抢焦点；使用后台 headless 浏览器在同一构建产物上验证：

1. 后台启动静态服务（例如 `python3 -m http.server` 指向构建目录或 `frontend` 开发服务器，`127.0.0.1`），验收结束后停止进程。
2. 用 Playwright headless Chromium 分别以 `1280×800`（桌面）和 `390×844`（移动端）打开真实页面，分别设置 `data-theme="light"` 与 `data-theme="dark"`（或调用主题切换）。
3. 记录并断言：
   - `document.documentElement.scrollWidth <= window.innerWidth`（无横向溢出）；
   - 无 `console.error` / `pageerror`；
   - 无破图（`img` `complete && naturalWidth > 0`）；
   - 关键交互与改造点可见（如设置页/聊天页的错误条、开关、卡片）。
4. 截图落盘到仓库外临时目录（如 `/tmp/su-ui-check-*.png`），人工或视觉核对后清理临时文件；不要把截图或未清理的夹具提交到仓库。

## 5. 收尾

- [ ] 清理临时违规样例、测试夹具、后台服务与浏览器进程。
- [ ] `git status` 仅包含本次改动相关文件。
