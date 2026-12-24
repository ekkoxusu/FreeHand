# Design tokens（Su 项目）

全部 token 来自 `frontend/src/styles.css`（Tailwind CSS v4，`@theme inline` 将 `--jr-*` 语义变量映射为 `bg-primary` / `text-muted-foreground` 等工具类）。新增颜色必须同时写入 `:root` 与 `html[data-theme="dark"]`，禁止在 TSX 或新 CSS 规则中散落硬编码颜色。

## 浅色 / 深色语义色

`frontend/src/styles.css:35-84`（`:root`）与 `frontend/src/styles.css:86-134`（`html[data-theme="dark"]`）：

| 变量 | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `--bg` | `#fafafa` | `#0b0b0c` | 页面/输入区背景，`body` |
| `--bg-sidebar` | `#f3f3f4` | `#111113` | 侧栏与次级面板底色 |
| `--bg-elev` | `#ffffff` | `#161618` | 抬升表面：卡片、弹窗、输入框 |
| `--bg-elev2` | `#f0f0f2` | `#1c1c20` | 次级抬升：新建按钮、选中行 |
| `--bg-hover` | `#eaeaed` | `#1e1e22` | hover 底色 |
| `--border` | `rgba(20, 20, 22, 0.08)` | `rgba(255, 255, 255, 0.08)` | 常规描边 |
| `--border-strong` | `rgba(20, 20, 22, 0.15)` | `rgba(255, 255, 255, 0.14)` | 强调描边、focus 与弹窗边框 |
| `--text` | `#141416` | `#ececef` | 主文本 |
| `--text-dim` | `#6e6e77` | `#8a8a93` | 次要文本、说明与占位 |
| `--accent` | `#1f2024` | `#f4f4f6` | 主操作底色、选中态描边、focus 轮廓 |
| `--accent-strong` | `#32343b` | `#ffffff` | 主操作 hover 底色 |
| `--accent-text` | `#ffffff` | `#0b0b0c` | 主操作前景色 |
| `--glow-start` | `#c97b36` | `#e5a95c` | 品牌暖色渐变起点 |
| `--glow-end` | `#d97757` | `#d97757` | 品牌暖色渐变终点 |
| `--danger` | `#dc2626` | `#f87171` | 错误/危险操作；由 `frontend/tests/styles.test.mjs` 锁定 |
| `--ok` | `#16a34a` | `#4ade80` | 成功状态与 `.ok-banner` / `.ok-inline` |
| `--diff-added` | `#16a34a` | `#4ade80` | 输出文件/变更文件逐文件 `+added` 行数 |
| `--diff-removed` | `#dc2626` | `#f87171` | 输出文件/变更文件逐文件 `−deleted` 行数 |
| `--listening` | `#2563eb`（苍穹蓝） | `#60a5fa`（苍穹蓝） | 麦克风 listening 图标、描边、浅底与脉冲；由 `frontend/tests/styles.test.mjs` 锁定 |
| `--user-bg` | `#f1f1f3` | `#18181b` | 用户气泡/消息底色 |
| `--code-bg` | `#f4f4f6` | `#0e0e10` | 代码块底色 |
| `--live` | `#c97b36` | `#e5a95c` | 实时状态暖色 |
| `--warm` | `#c97b36` | `#e5a95c` | 品牌暖色 |
| `--shadow` | `0 10px 30px rgba(20, 20, 22, 0.08)` | `0 14px 40px rgba(0, 0, 0, 0.45)` | 弹窗、浮层通用阴影 |
| `--composer-shadow` | `0 1px 2px rgba(20, 20, 22, 0.04), 0 8px 24px rgba(20, 20, 22, 0.06)` | `0 1px 2px rgba(0, 0, 0, 0.3), 0 8px 24px rgba(0, 0, 0, 0.36)` | 聊天输入框阴影 |

### json-render / shadcn 语义色（`@theme inline`）

`frontend/src/styles.css:8-33` 将 Tailwind 主题变量映射到 `--jr-*`，供生成式卡片（`frontend/src/jsonrender/registry.tsx`）使用：

| Tailwind 变量 | CSS 变量 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--color-background` | `--jr-background` | `#fafafa` | `#0b0b0c` |
| `--color-foreground` | `--jr-foreground` | `#141416` | `#ececef` |
| `--color-card` / `-foreground` | `--jr-card` / `--jr-card-foreground` | `#ffffff` / `#141416` | `#161618` / `#ececef` |
| `--color-popover` / `-foreground` | `--jr-popover` / `--jr-popover-foreground` | `#ffffff` / `#141416` | `#1a1a1e` / `#ececef` |
| `--color-primary` / `-foreground` | `--jr-primary` / `--jr-primary-foreground` | `#141416` / `#ffffff` | `#f4f4f6` / `#0b0b0c` |
| `--color-secondary` / `-foreground` | `--jr-secondary` / `--jr-secondary-foreground` | `#f0f0f2` / `#141416` | `#1c1c20` / `#ececef` |
| `--color-muted` / `-foreground` | `--jr-muted` / `--jr-muted-foreground` | `#f3f3f4` / `#6e6e77` | `#161618` / `#8a8a93` |
| `--color-accent` / `-foreground` | `--jr-accent` / `--jr-accent-foreground` | `#eaeaed` / `#141416` | `#1e1e22` / `#ececef` |
| `--color-destructive` / `-foreground` | `--jr-destructive` / `--jr-destructive-foreground` | `#dc2626` / `#ffffff` | `#f87171` / `#2a0909` |
| `--color-border` / `--color-input` / `--color-ring` | `--jr-border` / `--jr-input` / `--jr-ring` | `rgba(20,20,22,.1)` / `rgba(20,20,22,.14)` / `#c97b36` | `rgba(255,255,255,.09)` / `rgba(255,255,255,.14)` / `#e5a95c` |
| `--color-chart-1` … `--color-chart-5` | `--jr-chart-1` … `--jr-chart-5` | `#141416`, `#c97b36`, `#d97757`, `#6e6e77`, `#3f3f46` | `#ececef`, `#e5a95c`, `#d97757`, `#8a8a93`, `#52525b` |

`color-scheme: light` / `color-scheme: dark` 分别在 `:root` 与 `html[data-theme="dark"]` 声明；主题由 `frontend/src/App.tsx:21-24` 写入 `document.documentElement` 的 `data-theme` 与 `data-openui-theme`。浅色下对终端、遮罩和生成式卡片还有三处覆盖（`frontend/src/styles.css:3150-3159`）。

## 字体

- 正文字体（`frontend/src/styles.css:178-185`）：`-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`；`font-size: 14px`；`line-height: 1.55`。
- 等宽 `.mono`：`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`（`frontend/src/styles.css:198-200`）。
- 尺寸辅助类：`.small` = `12px`（`frontend/src/styles.css:202-204`）；`.section-head` = `11px` 大写 + `0.06em` 字距；`.modal-head h2` = `15px`；`.token-card h1` = `20px`。

## 间距与圆角（沿用现有 CSS 尺度）

- 常用间距：`4px`、`6px`、`8px`、`10px`、`12px`、`14px`、`16px`、`18px`、`24px`、`28px`；侧栏宽 `272px`，消息最大宽 `min(880px, 100%)`，生成式卡片最大宽 `min(920px, 100%)`，设置页布局最大宽 `1120px`（`.settings-grid` 为 `1040px`），标准弹窗 `min(560px, 100%)`、宽弹窗 `min(900px, 100%)`。
- 圆角尺度：`4px`（小标签）、`5px`、`6px`（`.icon-btn` / `.mini-btn`）、`7px`（`.ghost` / `.session-row` / `select`）、`8px`（`.primary` / `input` / `.brand-mark`）、`9px`（`.mini-btn` 系 / `.new-chat-btn` / `.error-box`）、`10px`（`.usage-popover` / `.settings-card`）、`12px`（`.settings-card`）、`14px`（`.modal`）、`16px`（`.token-card` / `.welcome-card`）、`22px`（`.composer`）、`999px`（`.chip` / `.switch-btn` / 圆形图标按钮）。

## 阴影与动效

- 阴影：`--shadow`、`--composer-shadow`（见上）；遮罩 `rgba(0, 0, 0, 0.5)`（`.modal-backdrop`，`frontend/src/styles.css:1939-1946`），移动端侧栏遮罩 `rgba(0, 0, 0, 0.45)`（`:1724`）。
- 过渡：`0.15s ease`（`.composer`、`.switch-btn`、`.slider`），`0.18s ease`（移动端侧栏 `transform`）。
- 关键帧：`@keyframes pulse`（`frontend/src/styles.css:429`，`1.2s ease-in-out infinite`）、`@keyframes mic-pulse`（`:1041`，`1.3s ease-in-out infinite`，使用 `--listening`）、`@keyframes spin`（`:2107`，`0.8s linear infinite`，用于 `.spinner`）。尊重 `prefers-reduced-motion` 时避免新增无必要长动画。

## z-index 阶梯（`frontend/src/styles.css` 实测值）

| 层级 | 值 | 用途 |
| --- | --- | --- |
| 基础层 | `1` | 内部定位元素（`:2228`） |
| 菜单层 | `10` | `.slash-menu` / `.row-menu`（`:1379`） |
| 浮层 | `20` | `.usage-popover`（`:1216`） |
| 移动端遮罩 | `25` | `.sidebar-backdrop`（`:1724`） |
| 侧栏 | `30` | `.sidebar`（`:271`） |
| 移动端菜单按钮 | `40` | `.mobile-menu-btn`（`:491`） |
| 行操作菜单 | `60` | `.row-menu`（`:1898`） |
| 弹窗 | `100` | `.modal-backdrop`（`:1945`） |
| 启动动画 | `9999` | `.su-splash`（`:3546`） |

新增浮层时从上述阶梯取值，不使用任意大数；弹窗始终高于侧栏与行菜单。
