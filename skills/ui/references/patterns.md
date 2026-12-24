# UI patterns（Su 项目）

所有布局与状态写法基于 `frontend/src/styles.css` 与现有页面实现。先查 [components.md](components.md) 复用组件，再按本文件补齐状态与响应式。

## 页面布局

- **整体骨架**（`frontend/src/App.tsx`、`.app-shell` `:225`）：`display: flex; height: 100%; overflow: hidden`；左侧 `.sidebar`（`272px`，`z-index: 30`）+ 右侧 `.main-area`。移动端 `≤820px` 侧栏改为固定抽屉，`.mobile-menu-btn`（`z-index: 40`）打开并配 `.sidebar-backdrop`（`z-index: 25`）。
- **聊天页**（`frontend/src/components/Chat.tsx`）：顶部 `.topbar` / `.session-toolbar` → `.messages`（`flex: 1; overflow-y: auto`，消息最大宽 `min(880px, 100%)`，生成式卡片 `.ui-msg` 最大宽 `min(920px, 100%)`）→ `.composer-wrap` + `.composer`（圆角 `22px`，`:focus-within` 显示 `--accent` 描边与光晕）。用户消息 `.msg.user` 右对齐，助手消息左对齐；`.reasoning` 折叠块位于正文上方。
- **设置页**（`frontend/src/components/Settings.tsx`）：`.settings-panel` 可滚动 → `.panel-head`（返回聊天 + 关闭）→ `.settings-layout`（`max-width: 1120px`，左 `.settings-nav` 粘顶 `190px`，右 `.settings-pane` `min-width: 0`）→ 多个 `.setting-card` 或 `.settings-card`。`≤820px` 时布局转纵向、导航变横向可滚动标签条。
- **工作台 / Bot 面板**：`.workbench-panel` / `.bot-panel` 均 `flex: 1; min-height: 0; overflow-y: auto`，内部使用 `.files-split` / `.bot-tabs` 等既有布局类，不新增顶层滚动容器。

## 交互状态（每次改动逐项核对）

| 状态 | 标准实现 |
| --- | --- |
| hover | 用 `--bg-hover` / `--border-strong` / `--accent`；按钮 hover 用 `:hover:not(:disabled)`，避免禁用态仍高亮（`.primary` `:582`、`.mini-btn` `:1774`、`.tool-btn` `:1019`） |
| focus / focus-visible | 输入框用 `--accent` 描边（`.search-box input:focus` `:335`、`.composer:focus-within` `:968`）；按钮用 `outline: 2px solid var(--accent); outline-offset: 2px`（`:990-994`）；禁止 `outline: none` 且不补焦点态 |
| active / selected | `.session-row.active` 用 `--bg-elev2` + `inset 2px 0 0 var(--accent)`；`.chip.active` / `.mini-btn.active` / `.settings-nav button.on` 用 `--accent` 描边与文字 |
| disabled | `opacity: 0.45`（`.primary:disabled`、`.mini-btn:disabled`）或 `0.4`（`.tool-btn:disabled`），`cursor: not-allowed`；必须传 HTML `disabled` 属性 |
| loading | 小指示器用 `.spinner`（`@keyframes spin`），文本用 `.muted`；列表首屏加载聊天页用 `.empty-hint` |
| empty | 用 `.empty-hint`（可加 `.small`），配 `.suggestion-chips` / `.chip` 引导；不留下空白容器 |
| error | 统一用 `ErrorBanner`（`role="alert"`），可传 `onDismiss`；聊天行内错误用 `.error-box`；生成式卡片异常用 `CardFallback` 且保留原始 spec |

## 确认弹窗与浮层

- **所有模态框统一用 `Modal`**（`frontend/src/components/Modal.tsx`），包含 Esc 关闭、点击遮罩关闭、`role="dialog"`、`aria-modal="true"`。操作区统一用 `.modal-actions`（右对齐、换行）。
- 破坏性操作（撤销、回退、删除、恢复配置）需二次确认：可沿用现有 `window.confirm`（如 `ChangesModal` `revert`）或 `Modal` 内确认步骤（如 `RewindModal` 的 `rewind-confirm-box`），禁止新增无 Esc/无焦点管理的自写遮罩。
- 非模态浮层（`.usage-popover`、`.slash-menu`、`.row-menu`）沿用既有 z-index 阶梯（[tokens.md](tokens.md)），Escape 处理需 `stopPropagation()` 避免影响聊天输入。

## 图标规范

- 仓库无第三方图标包；图标为内联 SVG / 字符（`✕`、`＋`、`▲`、`▼`），用 `currentColor` 或 `var(--*)` 上色。
- 装饰性 SVG 加 `aria-hidden="true"`；独立功能图标按钮必须提供 `aria-label`（如 `Modal` 的 `aria-label="Close"`）。
- SVG 渐变 `id` 用 `useId()` 生成（参见 `SuLogo.tsx`、`Chat.tsx` 的 `ModelSpark`），避免同页多实例冲突；品牌渐变色属于已登记授权例外。

## 桌面与 390px 移动端

- 断点（实测）：`≤820px`（平板/窄栏）、`≤600px`（手机，含 390px）。
- 390px 下：侧栏折叠为抽屉，`.mobile-menu-btn` 显示；`.composer-bar` 允许 `flex-wrap: wrap`，`.model-pill` 占满可用宽度；`.settings-layout` 纵向排列，`.settings-nav` 横向滚动；`.modal` 宽 `min(560px, 100%)` 且外层 `.modal-backdrop` 有 `padding: 20px`；生成式卡片网格列 `minmax(140px, 1fr)`。
- 验收标准：`document.documentElement.scrollWidth <= window.innerWidth`，弹窗与长代码块在容器内滚动，不出现横向溢出或元素重叠。

## 浅色 / 深色规则

- 主题由 `frontend/src/App.tsx` 的 `applyTheme()` 写到 `data-theme` 与 `data-openui-theme`；`light` / `dark` 显式覆盖，`system` 跟随系统。
- 任何新增颜色必须同时定义 `:root` 与 `html[data-theme="dark"]` 语义变量（[tokens.md](tokens.md)），并用 `var(--*)` 或 `color-mix(in srgb, var(--*) …)` 引用。
- 语义色不得混用：苍穹蓝 `--listening`（浅 `#2563eb` / 深 `#60a5fa`）只用于麦克风 listening 态；`--danger`（浅 `#dc2626` / 深 `#f87171`）只用于错误/危险操作；`--ok` 用于成功；`--accent` 用于主操作与选中态。
- `frontend/tests/styles.test.mjs` 已锁定 `--listening` / `--danger` / `.mic-btn.listening` 规则，改动这些变量前先核对测试。
