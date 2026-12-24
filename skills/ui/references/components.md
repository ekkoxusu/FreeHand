# 组件目录（Su 项目）

本文件是 Su 项目 UI 组件的唯一目录契约，`skills/ui/check-config.json` 与 `frontend/scripts/ui-check.mjs` 会核对每条 `path` / `export` 是否真实存在，以及共享库导出与 json-render catalog 是否漏登记。新增组件必须先实现、再回写本文件、最后在页面使用。

目录结构：`frontend/src/components/ui/` 为共享 UI 组件库；`frontend/src/components/` 其余文件为既有共享组件与页面组件；`frontend/src/jsonrender/` 为生成式卡片契约。

## 共享 UI 组件库（`frontend/src/components/ui/`）

### ErrorBanner
- path: `frontend/src/components/ui/ErrorBanner.tsx`
- export: `ErrorBanner`
- props: `children: ReactNode`; `onDismiss?: () => void`; `className?: string`; `role?: "alert" | "status"`（默认 `"alert"`）; `dismissLabel?: string`（默认 `"Dismiss"`）
- 场景: 页面或弹窗内错误信息；带 `onDismiss` 时渲染既有 `.mini-btn` `✕` 关闭按钮。已统一替换 Chat / Workbench / App / Settings / ChatModals / BotPanel 中的 `.error-banner` 写法。
- 正例: `<ErrorBanner onDismiss={() => setError("")}>{error}</ErrorBanner>`，需要额外操作按钮时放入 `children`。
- 反例: `<div className="error-banner" style={{ color: "#dc2626" }}>{error}</div>` 或手写 `✕` 按钮。
- 可访问性与响应式: 默认 `role="alert"`；关闭按钮是 `type="button"` 且有 `aria-label`；允许通过 `className` 复用 `.chat-error` / `.app-error` / `.bot-panel-error` 的布局覆盖，窄屏下 `.error-banner` 与 `.mini-btn` 自动换行。

### ItemsBoard
- path: `frontend/src/components/ui/ItemsBoard.tsx`
- export: `ItemsBoard`
- props: 无（读取 `/api/items` 与 `/api/bots`，供 BotPanel 的 Items tab 使用）
- 场景: Items（任务板）列表按状态分组、状态/负责人筛选、显示终态开关、刷新；点击条目复用 `Modal` 打开详情查看 done_means/ask/options、评论历史、状态切换按钮、负责人选择与添加评论表单，操作后保持当前筛选、选择与折叠状态并即时刷新。
- 正例: `<ItemsBoard />` 放入 `BotPanel` 的 `items` tab；状态徽标复用 `StatBadge`，错误复用 `ErrorBanner`，弹窗复用 `Modal`。
- 反例: 在 `BotPanel` 内手写列表、筛选控件与自写遮罩弹窗，或绕过 `/api/items` 直接读写条目 JSON。
- 可访问性与响应式: 条目为原生 `button` 且带 `data-item/data-status`；筛选下拉与评论框有可见 focus-visible 轮廓；空状态用 `.empty-hint`、加载用 `.spinner + muted`、错误用 `ErrorBanner`；`≤600px` 工具栏与行内元信息换行不横向溢出；颜色全部引用既有语义变量。

### Toggle
- path: `frontend/src/components/ui/Toggle.tsx`
- export: `Toggle`
- props: `checked: boolean`; `onChange: (next: boolean) => void`; `label?: string`; `disabled?: boolean`
- 场景: 设置页布尔开关；从 `Settings.tsx` 页面私有组件抽离，视觉与行为完全一致。
- 正例: `<Toggle checked={enabled} onChange={setEnabled} label={t("Show thinking")} />`。
- 反例: 在页面内重写 `<button role="switch">` 或手写 `.switch` 滑块。
- 可访问性与响应式: `role="switch"`、`aria-checked={checked}`、`aria-label={label}`、`disabled` 透传；`40px` 级点击热区由 `.switch-btn` 提供，桌面与 390px 同尺寸。

### SettingCard
- path: `frontend/src/components/ui/SettingCard.tsx`
- export: `SettingCard`
- props: `title: ReactNode`; `detail?: ReactNode`; `children?: ReactNode`; `className?: string`
- 场景: 设置页分组卡片（左标题/说明，右控件）；从 `Settings.tsx` 本地 `Card` 抽离，避免与 json-render `Card` 重名。
- 正例: `<SettingCard title={t("Theme")} detail={...}><Toggle ... /></SettingCard>`。
- 反例: 在页面里直接拼 `<div className="setting-card">` 且自写 `.setting-label` / `.setting-desc`。
- 可访问性与响应式: 标题与说明为可读文本；`.setting-card-controls` 使用 `flex-wrap: wrap`，窄屏下控件自动换行不溢出。

### StatBadge
- path: `frontend/src/components/ui/StatBadge.tsx`
- export: `StatBadge`
- props: `label: string`; `tone?: "neutral" | "danger" | "warn" | "ok"`（默认 `"neutral"`）; `title?: string`; `className?: string`
- 场景: 会话轮次头部的工具次数/失败/中断/文件数徽标，以及工具明细失败提示；统一 `tabular-nums`，避免秒级时钟跳动导致布局抖动。
- 正例: `<StatBadge tone="danger" label={t("{n} failed", { n: n })} />`。
- 反例: 在页面内手写 `<span style={{ color: "#dc2626" }}>` 计数标签。
- 可访问性与响应式: 使用语义色 token（`--danger` / `--live` / `--text-dim`），`shrink-0` 不随长文案截断；窄屏下整行自动换行。

### TurnStatusHeader
- path: `frontend/src/components/ui/TurnStatusHeader.tsx`
- export: `TurnStatusHeader`
- props: `stats: TurnStats`; `expanded: boolean`; `onToggle: () => void`; `runningSince?: number | null`; `stopping?: boolean`
- 场景: 每轮 turn 头部摘要（运行中「已工作 X 分 Y 秒」/ 完成「工作了 X 分 Y 秒」/「X 后失败」/「X 后中断」）及统计徽标；点击展开/折叠该轮明细。内部调用共享 `useNow(1000, running)` 可见性门控秒时钟，仅本组件每秒刷新，不放大整页重渲染。
- 正例: `<TurnStatusHeader stats={stats} expanded={!collapsed} onToggle={() => toggle(turn.key)} runningSince={runningSince} />`。
- 反例: 在 Chat 页面内直接写定时器和 `Date.now()` 状态来驱动整页每秒 re-render。
- 可访问性与响应式: 按钮有 `aria-expanded`；运行中带 `.spinner`；时长 `tabular-nums`，徽标 `shrink-0`；390px 下摘要与徽标分行不溢出。

### ChangesRollup
- path: `frontend/src/components/ui/ChangesRollup.tsx`
- export: `ChangesRollup`
- props: `files: ChangeFile[]`; `onOpen: () => void`; `maxShown?: number`（默认 5）
- 场景: 时间线内联展示 `changes` 项逐文件 `+added / −deleted`（与 `ChangesModal` / `/api/sessions/:id/changes` 同源），默认显示前 5 个文件，可展开并打开 Revert/Undo 弹窗。
- 正例: `<ChangesRollup files={changeFilesOf(turn.body)} onOpen={() => setChangesOpen(true)} />`。
- 反例: 在消息列表里手写文件增删行表格或直接拼接裸 `<button>`。
- 可访问性与响应式: 展开按钮有 `aria-expanded` / `aria-label`，增删数字 `aria-hidden` 并配 `.sr-only` 朗读文案；长路径 `text-overflow: ellipsis` + `title`，窄屏不横向溢出。

## 既有共享组件（不重命名既有导出）

### Modal
- path: `frontend/src/components/Modal.tsx`
- export: `Modal`
- props: `title?: ReactNode`; `onClose: () => void`; `children: ReactNode`; `wide?: boolean`; `className?: string`
- 场景: 全站唯一弹窗外壳；`ModelPicker` / `ContextModal` / `ChangesModal` / `RewindModal` / `VoiceProvider` / `Settings.tsx` 均复用。
- 正例: `<Modal title={t("Changes")} onClose={onClose} wide>{...}</Modal>`。
- 反例: 自写 `<div className="modal-backdrop">` 或 `role="dialog"` 浮层（校验脚本会拦截）。
- 可访问性与响应式: `role="dialog"`、`aria-modal="true"`、Esc 关闭、点击遮罩关闭；`.modal` 宽 `min(560px, 100%)`、`.modal.wide` 宽 `min(900px, 100%)`，高 `min(86vh, 860px)`，`z-index: 100`。

### SuLogo
- path: `frontend/src/components/SuLogo.tsx`
- export: `SuLogo`
- props: `SuLogoProps` = `size?: number`(默认 28); `showBadge?: boolean`(默认 true); `className?: string`; `anchor?: string`
- 场景: 品牌标志，侧栏与启动动画复用；`SU_VIEWBOX` / `SU_CENTERLINE_PATH` / `SU_PRESSURE_ACCENTS` 同文件导出。
- 正例: `<SuLogo size={28} showBadge anchor="sidebar" />`。
- 反例: 复制 SVG 路径与渐变到新组件。
- 可访问性与响应式: `useId()` 保证多实例渐变 id 唯一；尺寸按 180:100 比例缩放。

### BotAvatar
- path: `frontend/src/components/BotAvatar.tsx`
- export: `BotAvatar`
- props: `{ bot: BotLike; size?: number }`（`size` 默认 28）
- 场景: Bot 头像，加载失败时回退为首字母色块。
- 正例: `<BotAvatar bot={bot} size={32} />`。
- 反例: 在列表里自写 `<img>` 且无 `onError` 回退。
- 可访问性与响应式: `alt` / `aria-label` / `title` 使用 bot 名称；回退 `<span role="img" aria-label={label}>`；尺寸通过 `size` 控制。

### Markdown
- path: `frontend/src/components/Markdown.tsx`
- export: `Markdown`
- props: `{ text: string; onFile?: (path: string) => void; resolveImage?: (path: string) => string | null }`
- 场景: 聊天消息与文件预览的 Markdown 渲染（`react-markdown` + `remark-gfm`）。
- 正例: `<Markdown text={content} onFile={openFile} resolveImage={resolveImage} />`。
- 反例: 直接 `dangerouslySetInnerHTML` 渲染模型输出。
- 可访问性与响应式: `urlTransform` 过滤 `javascript:` 与 `data:text/html`；代码块使用 `.code-block` / `.inline-code`，`pre` 内部横向滚动。

### UsagePopover
- path: `frontend/src/components/usage.tsx`
- export: `UsagePopover`
- props: `{ state: any; onClose: () => void }`
- 场景: 输入框上方的用量/上下文浮层；同文件导出 `pct` / `count` / `liveParts` / `contextSplit` 辅助函数。
- 正例: `<UsagePopover state={state} onClose={() => setShowUsage(false)} />`。
- 反例: 在聊天页内另写上下文统计浮层。
- 可访问性与响应式: Escape 捕获先于输入框、阻止冒泡；`z-index: 20`，`≤820px` 时改为 `left: 0; width: 100%`（`frontend/src/styles.css:1291-1317`）。

### SuSplash
- path: `frontend/src/components/SuSplash.tsx`
- export: `SuSplash`
- props: `SuSplashProps` = `runId?: number`; `onDone?: () => void`
- 场景: 首次进入/重播的品牌启动动画，全屏遮罩 `z-index: 9999`。
- 正例: `<SuSplash runId={splashRun} onDone={() => setSplashRun(0)} />`。
- 反例: 新建另一套全屏动画遮罩。
- 可访问性与响应式: 点击可跳过；品牌渐变 SVG 色值属于 `check-config.json` 已登记授权例外。

## 页面级组件（业务容器，复用上述共享组件）

### Chat
- path: `frontend/src/components/Chat.tsx`
- export: `Chat`
- props: `Props` = `sessionId: string`; `bot?: any`; `sessionMeta?: any`; `onOpenPrimary?`, `sidebarCollapsed?`, `onExpandSidebar?`, `workbenchActive?`, `onToggleWorkbench?`, `isWide?`, `onSessionMetaChanged?`, `onBotsChanged?`, `onBusyChange?`, `onTitleChanged?`, `onSessionDeleted?`, `onOpenSettings?`, `settingsValues?`
- 场景: 聊天主页面：消息时间线、composer、语音输入、生成式卡片与弹窗入口。
- 正例: `<Chat sessionId={activeId} onOpenSettings={openSettings} />`。
- 反例: 在页面内自写错误条或模型图标渐变。
- 可访问性与响应式: 消息区 `aria-live="polite"`；`≤600px` 时 composer 控件换行、模型胶囊自动伸缩。

### SettingsPanel
- path: `frontend/src/components/Settings.tsx`
- export: `SettingsPanel`
- props: `Props` = `onClose: () => void`; `onThemeChange?: (theme: string) => void`; `onLanguageChange?: (lang: Lang) => void`; `lang: Lang`; `settingsValues?: any`; `onSettingsChange?: () => void`; `onReplaySplash?: () => void`
- 场景: 设置页（`general` / `models` / `appearance` / `mcp` / `skills` / `usage` / `workspaces` / `trash` / `about`），使用 `SettingCard`、`Toggle`、`ErrorBanner`、`Modal`。
- 正例: `<SettingsPanel lang={lang} onClose={close} onThemeChange={applyTheme} />`。
- 反例: 在设置页内新写局部 `Switch` 或 `Card` 组件。
- 可访问性与响应式: 分区 `<nav aria-label={t("Settings sections")}>`；`.settings-layout` 最大宽 `1120px`，`≤820px` 转为纵向布局且 `.settings-nav` 变为横向可滚动标签条（`frontend/src/styles.css:3171-3183`）。

### Sidebar
- path: `frontend/src/components/Sidebar.tsx`
- export: `Sidebar`
- props: `Props` = `overview: any`; `activeId: string | null`; `activeBot: string`; `collapsed?: boolean`; `onToggleCollapse?`; `onSelect: (id: string) => void`; `onSelectBot: (id: string) => void`; `onResetPrimary?`; `onNew: (cwd?: string | null) => void`; `onRefresh`; `onOpenSettings`; `onOpenBot`; `onBotCreated`; `onRename`; `onFlag`; `onDelete`; `onExport`; `onLanguage`（详见 `frontend/src/components/Sidebar.tsx:8`）
- 场景: 侧栏：会话列表、搜索、bot 入口与新建会话。
- 正例: `<Sidebar overview={overview} activeId={activeId} activeBot={activeBot} onSelect={...} .../>`。
- 反例: 在侧栏里手写新的行菜单浮层而不复用 `.row-menu` / `.modal-actions`。
- 可访问性与响应式: `≤820px` 变为固定抽屉 + `.sidebar-backdrop`（`z-index: 25`），`.sidebar.mobile-open` 控制显隐。

### WorkbenchPanel
- path: `frontend/src/components/Workbench.tsx`
- export: `WorkbenchPanel`
- props: `Props` = `sessionId: string | null`; `onClose: () => void`; `onSessionCreated?: (id: string) => void`; `pendingFile?: { sessionId: string; path: string } | null`; `onPendingFileHandled?: () => void`
- 场景: 工作台（文件 / git / 终端 / 预览 / 脚本），使用 `ErrorBanner`、`Markdown`。
- 正例: `<WorkbenchPanel sessionId={activeId} onClose={close} />`。
- 反例: 在工作台内新写错误条或按钮组而不复用 CSS 原语。
- 可访问性与响应式: `.files-split` 在窄屏折叠（见 `frontend/src/styles.css:1706`）。

### BotPanel
- path: `frontend/src/components/BotPanel.tsx`
- export: `BotPanel`
- props: `Props` = `botId: string`; `initialTab?: string`; `onClose: () => void`; `onChanged: () => void`; `onDeleted: (id: string) => void`
- 场景: Bot 详情与管理（general / soul / memory / skills / schedules / inbox），使用 `BotAvatar`、`ErrorBanner`。
- 正例: `<BotPanel botId={id} onClose={close} onChanged={reload} onDeleted={onDeleted} />`。
- 反例: 新增 tab 时自写 tab 高亮样式而不是 `.bot-tab` / `.bot-tabs`。
- 可访问性与响应式: 错误条由 `ErrorBanner` 提供 `role="alert"`；窄屏 `.bot-panel` 自适应宽度。

### ChatModals
- path: `frontend/src/components/ChatModals.tsx`
- export: `ModelPicker`; `ContextModal`; `ChangesModal`; `RewindModal`（另导出 `RewindHistoryEntry` 类型）
- props: 各组件以 `onClose` + 业务回调/driver 为主，详见 `frontend/src/components/ChatModals.tsx:13,110,206,291`。
- 场景: 聊天页四个专用弹窗，统一以 `Modal` 为外壳、`ErrorBanner` 展示错误。
- 正例: `<ModelPicker sessionId={id} current={model} effort={effort} efforts={[]} onClose={close} onPick={pick} onEffort={setEffort} />`。
- 反例: 在弹窗内新增自写遮罩或 `window.confirm` 之外的自定义确认弹层。
- 可访问性与响应式: `Modal` 提供 Esc / 遮罩关闭；`.modal-actions` 在窄屏自动换行；`ContextModal` 图表色板为登记例外。

### JsonRenderCard
- path: `frontend/src/jsonrender/JsonRenderCard.tsx`
- export: `JsonRenderCard`; `LegacyOpenUICard`（另导出 `isSafeHttpUrl`、`normalizeCardAction`、`CardActionEvent`）
- props: `JsonRenderCard({ spec: unknown; title?: string; onAction: (event: CardActionEvent) => void })`; `LegacyOpenUICard({ source: string; title?: string })`
- 场景: 聊天中 `render_ui` 生成式卡片渲染与降级展示（spec 无效或渲染异常时回退源码）。
- 正例: `<JsonRenderCard spec={spec} title={title} onAction={handleCardAction} />`。
- 反例: 绕过 `registry` 直接渲染不受信任的 spec。
- 可访问性与响应式: `CardBoundary` 错误边界；卡片操作状态 `role="alert"` / `role="status"`；`≤600px` 时网格列 `repeat(auto-fit, minmax(140px, 1fr))`。

## 共享 CSS 样式原语（`frontend/src/styles.css`）

这些类已是全站共享契约，新增 UI 优先组合它们，不新建一次性样式：

| 类名 | 位置 | 用途与状态 |
| --- | --- | --- |
| `.primary` / `.primary:hover:not(:disabled)` / `.primary:disabled` / `.primary.stop` | `:574-591` | 主操作按钮；禁用 `opacity: 0.45`、`cursor: not-allowed`；停止态用 `var(--danger)` |
| `.ghost` / `.ghost:hover` / `.ghost.danger:hover` / `.ghost.full` | `:552-571` | 次级按钮；hover 用 `--bg-hover`，危险 hover 用 `--danger` |
| `.mini-btn` / `.mini-btn:hover:not(:disabled)` / `.mini-btn.active` / `.mini-btn:disabled` | `:1765-1785` | 紧凑工具按钮与关闭按钮 |
| `.icon-btn` / `.icon-btn:hover` | `:307-317` | 图标按钮 |
| `.tool-btn` / `.attach-btn` | `:1001-1034` | 圆形 composer 工具按钮；含 `:disabled` 与 `.mic-btn.listening` 苍穹蓝态 |
| `.chip` / `.chip:hover` / `.chip.active` | `:640-650`, `:2279` | 胶囊选择项与建议提示 |
| `.link-btn` / `.link-btn:hover` | `:1787-1799` | 行内文字按钮 |
| `.spinner` + `@keyframes spin` | `:2099-2109` | 加载指示器 |
| `.empty-hint` / `.error-banner` / `.ok-banner` / `.error-box` / `.ok-inline` | `:593-630`, `:854-860`, `:1802-1805` | 空/错误/成功状态；错误条统一由 `ErrorBanner` 输出 |
| `.modal` / `.modal-backdrop` / `.modal-head` / `.modal-body` / `.modal-actions` | `:1939-1981` | 弹窗结构，统一由 `Modal` 输出 |
| `.switch-btn` / `.switch-btn.on` | `:2538-2565` | 开关，统一由 `Toggle` 输出 |
| `.setting-card` / `.settings-card` | `:2507-2536`, `:1424-1430` | 设置卡片，统一由 `SettingCard` 输出 |
| `.sr-only` | `:1752-1758` | 仅屏幕阅读器可见文本 |
| `.composer:focus-within` / `.composer-bar button:focus-visible` / `.search-box input:focus` | `:968-990`, `:333-337` | 焦点态：`outline: 2px solid var(--accent)` 或 `--accent` 描边 |

图标规范：仓库不使用图标包，图标为内联 SVG 或字符（如 `✕`、`＋`、`▲`、`▼`）；装饰性 SVG 必须 `aria-hidden="true"`，新增 SVG 用 `useId()` 避免渐变 id 冲突，颜色用 `currentColor` 或 `var(--*)`。

## 生成式卡片 catalog（`render_ui` 唯一契约）

由 `frontend/src/jsonrender/catalog.ts` 的 `componentDefinitions` 声明 props（`shadcnComponentDefinitions` 来自 `@json-render/shadcn/catalog`，唯一自定义组件为 `Metric`），由 `frontend/src/jsonrender/registry.tsx` 的 `components` 提供渲染实现；`frontend/scripts/generate-jsonrender-prompt.mjs` 从 catalog 生成系统提示。修改任一侧必须同步另一侧和下表，`npm run ui:check` 会比对表名与 catalog 键。

| 组件 | 来源 | 说明 / 契约 |
| --- | --- | --- |
| Card | `@json-render/shadcn` | 卡片根容器；`Card.maxWidth` 留空以填满聊天宽度 |
| Stack | `@json-render/shadcn`（`registry.tsx` 包装） | 布局栈；vertical 默认 `stretch`，horizontal 默认 `start` |
| Grid | `@json-render/shadcn` | 网格；`≤600px` 回退 `minmax(140px, 1fr)` |
| Separator | `@json-render/shadcn` | 分隔线 |
| Heading | `@json-render/shadcn` | 标题层级 |
| Text | `@json-render/shadcn` | 正文，`variant` 控制语义 |
| Badge | `@json-render/shadcn` | 状态徽标 |
| Alert | `@json-render/shadcn` | 卡片内提示/告警 |
| Table | `@json-render/shadcn` | 表格 |
| Button | `@json-render/shadcn` | 操作按钮，`on.press` 绑定动作 |
| Link | `@json-render/shadcn` | 链接；`openUrl` 仅允许 http/https |
| Input | `@json-render/shadcn` | 单行输入，支持 `$bindState` |
| Textarea | `@json-render/shadcn` | 多行输入 |
| Select | `@json-render/shadcn` | 下拉选择 |
| Checkbox | `@json-render/shadcn` | 复选 |
| Radio | `@json-render/shadcn` | 单选 |
| Switch | `@json-render/shadcn` | 卡片内开关 |
| Slider | `@json-render/shadcn` | 滑块 |
| Progress | `@json-render/shadcn` | 进度 |
| Tabs | `@json-render/shadcn` | 标签页 |
| Accordion | `@json-render/shadcn` | 手风琴 |
| Collapsible | `@json-render/shadcn` | 折叠区 |
| Tooltip | `@json-render/shadcn` | 悬浮提示 |
| Popover | `@json-render/shadcn` | 浮层 |
| Skeleton | `@json-render/shadcn` | 骨架屏（loading 态） |
| Spinner | `@json-render/shadcn` | 加载指示 |
| Metric | `frontend/src/jsonrender/catalog.ts:6` / `registry.tsx:15` | 自定义 KPI 卡片；props `{ label: string; value: string; hint?: string | null; trend?: "up" | "down" | "neutral" | null }`；趋势箭头使用语义色 |

动作契约（`actionDefinitions`，`frontend/src/jsonrender/catalog.ts:48`）：`continueConversation`、`openUrl`、`createBot`，以及内置 `setState` / `pushState` / `removeState` / `validateForm`。事件绑定写在元素对象 `on` 上，不写在 `props` 内；`root` 与 `children` / `slots` 引用必须存在。
