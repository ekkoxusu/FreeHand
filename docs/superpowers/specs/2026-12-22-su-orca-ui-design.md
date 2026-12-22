# Su Web UI 重构与首次启动手写动画设计文档

- **日期**：2026-12-22
- **仓库**：`/Users/su/work/me/FreeHand`
- **范围**：仅前端体验层（`frontend/`），保持后端 Python 服务、CLI、API 与持久化键名完全兼容。

---

## 1. 目标与边界

### 1.1 目标
1. **参考 Orca 桌面端 UI 风格重塑 Web 前端**：引入极简中性色阶、1px 细腻边框、高密度紧凑导航、极简顶栏与可折叠右侧 Workbench 分栏。
2. **默认浅色模式**：首次访问默认启用 `light` 主题（仍保留暗色模式切换支持）；`Su` 品牌 Logo 固定以浅色模式为基准设计，不随主题反色切换。
3. **品牌更名为 `Su`**：所有前端可见的品牌标识、页面标题、Favicon、提示文案与导出文件名统一更新为 `Su`。
4. **首次启动一笔手写 `Su` 动画**：参考原版 `src/freehand/web-legacy/splash.js` 的体验，在 React 前端中实现一笔连写手写签名体 `Su` 的绘制与精准飞入侧边栏 Logo 动画。

### 1.2 明确不改动（向后兼容边界）
- 不修改 `src/freehand/` 后端代码、HTTP/SSE API 协议、CLI 命令名（`freehand`）及配置目录。
- 保留全部 `localStorage` 与 `sessionStorage` 键名（如 `freehand.token`、`freehand.session`、`freehand.lastSession`、`freehand.bot`、`freehand.appearance`、`freehand.language`、`freehand.drafts`、`freehand.editor`、`freehand.previewURLs`、`freehand.previewPhone`、`freehand.splashed`），保证现有登录态、草稿和偏好无缝继承。
- 保留内部自定义 DOM 事件名（`freehand-open-file`、`freehand-new-chat`）。
- 保留 i18n 文案中指向真实 CLI 命令的片段（如 `freehand -c`、`freehand --resume`、`freehand mcp`），避免误导终端操作。

---

## 2. 视觉系统（Orca 极简工业风 + 笔迹微光）

### 2.1 主题默认与色板
- **默认主题**：`App.tsx` 中主题初始值改为 `"light"`；若后端配置或本地偏好未显式指定主题，默认渲染浅色主题。
- **浅色模式（主推默认）**：
  - `--bg: #fafafa`（主画布）
  - `--bg-sidebar: #f3f3f4`（左侧导航栏）
  - `--bg-elev: #ffffff`（卡片、输入框、浮层）
  - `--bg-elev2: #f0f0f2`（次级表面）
  - `--bg-hover: #eaeaed`（行项悬停）
  - `--border: rgba(20, 20, 22, 0.08)`（标准 1px 细边）
  - `--border-strong: rgba(20, 20, 22, 0.15)`（强调边框与分割线）
  - `--text: #141416`（主文本）
  - `--text-dim: #6e6e77`（次级与元信息文本）
  - `--user-bg: #f1f1f3`（用户消息容器，取代原偏青绿底色）
  - `--code-bg: #f4f4f6`（代码块底色）
- **暗色模式（同步适配）**：
  - `--bg: #0b0b0c`
  - `--bg-sidebar: #111113`
  - `--bg-elev: #161618`
  - `--bg-elev2: #1c1c20`
  - `--bg-hover: #1e1e22`
  - `--border: rgba(255, 255, 255, 0.08)`
  - `--border-strong: rgba(255, 255, 255, 0.14)`
  - `--text: #ececef`
  - `--text-dim: #8a8a93`
  - `--user-bg: #18181b`
  - `--code-bg: #0e0e10`
- **强调色与微光策略**：
  - 主按钮与常规激活态采用高对比单色：浅色下 `#141416` 背景 + `#ffffff` 文字；暗色下 `#f4f4f6` 背景 + `#0b0b0c` 文字。
  - 克制的笔迹微光强调色仅用于 `Su` 手写笔迹收锋高光、输入框聚焦微光、运行中脉冲点（`busy-dot`）与未读提示徽章：`--glow-start: #c97b36`、`--glow-end: #d97757`。
- **`@json-render/shadcn` 语义同步**：
  - 浅色与暗色下同步映射 `--jr-background`、`--jr-foreground`、`--jr-card`、`--jr-popover`、`--jr-primary`、`--jr-secondary`、`--jr-muted`、`--jr-accent`、`--jr-border`、`--jr-input`、`--jr-ring`，使 AI 渲染卡片与主界面视觉一致。

### 2.2 排版、密度与圆角
- 统一收敛圆角层级：面板/卡片 `10px`、行项/按钮 `6px`、输入区 `12px`。
- Token 用量、时间、代码行号与文件路径统一开启 `font-variant-numeric: tabular-nums`。
- 阴影克制化：浅色模式下以 1px 细边框区分层级，仅在悬浮输入区和弹窗使用极轻柔投影（`0 1px 2px rgba(0,0,0,0.04), 0 8px 24px rgba(0,0,0,0.06)`）。

---

## 3. Orca 式三栏与可折叠分栏布局

### 3.1 左侧导航栏（`Sidebar.tsx`）
- 桌面端固定宽度 `256px`，支持顶部按钮一键折叠/展开（组件内状态，默认展开）。
- 顶部品牌行放置固定浅色基准的 `SuLogo`（带有 `data-su-brand-anchor="sidebar"` 属性供开屏动画飞入定位），右侧收拢为紧凑图标按钮（语言切换、刷新、折叠）。
- 新建对话按钮、搜索框、Bots 列表、当前 Bot 快捷入口（Schedules / Inbox / Bot settings）与按 Project 分组的会话列表采用紧凑行高（`30px`–`32px`）、左侧细微激活指示条与 hover 显露的二级菜单，去除多余重边框。

### 3.2 顶部极简状态栏（`App.tsx`）
- 高度 `40px`，替代原有占空间的 `.view-tabs` 居中按钮栏。
- 左侧区域：侧边栏展开按钮（折叠时显示）+ 当前上下文标题（当前 Bot 头像 + 会话标题，或在 Bot/Settings 视图时显示对应视图标题）。
- 右侧区域：高频切换控件——**Workbench 分栏开关**（桌面端控制右侧分栏显隐，窄屏切换整页视图）与 **Settings** 按钮。

### 3.3 可折叠右侧 Workbench 分栏
- **宽屏模式（`window.innerWidth >= 1100px`）**：
  - 在 `view === "chat"` 时，打开 Workbench 不再替换整个主区域，而是以右侧分栏形式与 `Chat` 并排显示。
  - 默认宽度为 `42%`（通过 CSS 变量 `--workbench-width` 控制），中间提供 4px 透明热区 + 1px 视觉分隔线的可拖拽手柄，允许在 `320px` 到主区域 `58%` 之间自由调节。
  - 当对话区触发 `freehand-open-file` 事件时，自动展开右侧分栏并将文件传递给 `WorkbenchPanel`，同时保持左侧对话滚动位置不丢失。
- **窄屏与移动端（`< 1100px`）**：
  - 自动降级为单栏互斥视图切换（Chat / Workbench / Settings / BotPanel），保留原有移动端侧边栏抽屉交互。

### 3.4 主对话区与输入区（`Chat.tsx`）
- 消息流居中且最大宽度 `780px`，保留足够留白。
- 用户消息改为柔和中性色描边气泡；工具调用与思考过程折叠块统一采用 1px 细边框 + 等宽标签 + 清晰展开态。
- 底部输入区升级为 Orca 风格的贴底精炼圆角容器（1px 细边、聚焦时柔和暖琥珀微光描边），模型选择器、实时用量、语音输入与发送按钮排列在单行紧凑底栏。

---

## 4. `Su` 品牌标识与首次启动动画

### 4.1 固定浅色基准 `SuLogo` 组件（`frontend/src/components/SuLogo.tsx`）
- **字形设计**：一笔连写手写签名体 `Su`——从 `S` 右上轻起笔，经流畅上弧、斜腰与下圆弧后不抬笔，顺势轻挑连入小写 `u` 的左竖、圆底与右竖，最后微挑收锋。
- **钢笔笔锋实现**：
  - 使用手工调校的变宽矢量轮廓路径（表现起笔细、转折顿笔略粗、连笔游丝细、收锋轻盈的自然笔锋）；
  - 配合一条连续的单笔中心骨骼路径（供开屏动画 `<mask>` 沿路径推进揭示轮廓）。
- **固定配色（不随主题变化）**：
  - 签名本体固定为深碳墨 `#141416` 并在收锋处叠加极克制的暖琥珀微光渐变（`#141416` → `#2b2724` → `#c97b36`）；
  - `SuLogo` 统一带固定的浅色暖白圆角底标（`#fafafa` 背景 + `1px solid rgba(20, 20, 22, 0.08)` 细边），在浅色模式下自然融于界面，在暗色模式下呈现清晰的浅色徽章，彻底无需维护主题反色逻辑。
- **Favicon（`frontend/public/favicon.svg`）**：
  - `viewBox="0 0 512 512"`，暖白圆角方底（`#fafafa` + 细描边 `#e4e4e7`）+ 居中的一笔连写 `Su` 签名。

### 4.2 首次启动手写飞入动画（`frontend/src/components/SuSplash.tsx`）
参考原版 `web-legacy/splash.js` 的交互与容错设计，以独立 React 组件挂载在 `App.tsx` 顶层：

- **四阶段时间轴（总时长 2650ms）**：
  1. `0ms – 150ms`（铺底静待）：全屏浅色遮罩（`#fafafa`）就位，画布居中。
  2. `150ms – 1450ms`（一笔手写 `Su`）：使用 `requestAnimationFrame` + 缓动函数驱动 `<mask>` 中中心骨骼路径的 `stroke-dashoffset` 从 100% 降至 0%，流畅画出完整的变宽笔锋 `Su`；同时沿路径当前坐标（`getPointAtLength`）渲染一个极柔和的暖金笔尖微光点，收锋时平滑淡出。
  3. `1450ms – 1850ms`（停顿定格）：完整签名居中停留 400ms。
  4. `1850ms – 2650ms`（精准飞入侧边栏）：在进入该阶段时实时查询 `[data-su-brand-anchor="sidebar"]` 的 `getBoundingClientRect()`；同时将遮罩 `pointer-events` 设为 `none` 以立即恢复底层应用交互。
     - 若锚点可见：计算位移与缩放比，使用 `transform: translate(dx, dy) scale(s)` 将居中签名平滑飞入并精准重合到侧边栏 Logo，同时遮罩背景透明度淡出至 0，动画结束后卸载覆盖层。
     - 若锚点不可见（如侧边栏折叠、移动端或处于 `TokenGate` 页面）：平滑原地微缩（`scale(0.94)`）并淡出。

- **触发与容错规则**：
  - 通过 `sessionStorage`（键 `freehand.splashed`）控制同标签页仅首次播放一次；
  - 检测到 `navigator.webdriver` 或 `prefers-reduced-motion: reduce` 时直接跳过；
  - 动画期间点击任意位置或按任意键，立即快进至飞入收尾阶段（`t = 1850ms`）；
  - 内置 `6000ms` 强制兜底定时器，确保任何异常都不会阻碍主界面显示；
  - `App.tsx` 向 `SettingsPanel` 传递 `onReplaySplash` 回调，在 Settings 关于/外观区块提供「重播开屏动画」按钮，点击后忽略 `sessionStorage` 立即重播一次。

---

## 5. 品牌替换清单

| 文件 | 变更内容 |
| --- | --- |
| `frontend/index.html` | `<title>` 改为 `Su`，引用新 `/favicon.svg` |
| `frontend/public/favicon.svg` | 替换为浅色暖白底 + 手写 `Su` SVG |
| `frontend/src/components/SuLogo.tsx` | 新增：固定浅色基准的一笔连写 `Su` 矢量组件与中心骨骼路径导出 |
| `frontend/src/components/SuSplash.tsx` | 新增：首次启动一笔手写与精准飞入侧边栏动画组件 |
| `frontend/src/App.tsx` | 默认主题改为 `light`；挂载 `SuSplash`；重构顶栏与宽屏右侧 Workbench 分栏；`TokenGate`、欢迎页品牌与标语、信任目录提示与导出文件名改为 `Su` |
| `frontend/src/components/Sidebar.tsx` | 顶部品牌替换为 `SuLogo`（含 `data-su-brand-anchor`）；支持桌面端折叠；精简行高与视觉层级；Bot 模板说明品牌改为 `Su` |
| `frontend/src/components/Settings.tsx` | 关于页版本前缀改为 `Su`；增加「重播开屏动画」操作项 |
| `frontend/src/components/Chat.tsx` | 会话导出文件名改为 `su-<id>.<fmt>` |
| `frontend/src/i18n.tsx` | 面向用户的界面文案由 `FreeHand`/`Freehand` 统一替换为 `Su`（保留 CLI 命令示例） |
| `frontend/src/styles.css` | 重塑浅色/暗色 Orca 中性色板、`--jr-*` 语义映射、三栏与拖拽分栏样式、紧凑侧边栏、精简顶栏、输入区与 `SuSplash` 样式 |

---

## 6. 验证计划

1. **静态与构建验证**：
   - 在 `frontend/` 执行 `npm run build`，确保 TypeScript 类型检查与 Vite 打包零错误、零新增警告。
2. **功能与视觉实测**：
   - 清除 `sessionStorage` 首次打开页面：验证默认浅色模式、一笔手写 `Su` 流畅绘制、飞入侧边栏精准落点、点击/按键跳过，以及设置页「重播开屏动画」。
   - 切换暗色模式：验证整体碳黑工业风色阶、`json-render` 卡片对比度，以及 `SuLogo` 保持固定浅色基准且清晰可辨。
   - 桌面宽屏（`>= 1100px`）：验证左侧栏折叠/展开、右侧 Workbench 分栏开关、拖拽调宽，以及对话点击文件自动在右栏打开。
   - 窄屏（`< 1100px`）：验证自动退回单栏视图与移动端侧边栏抽屉。
   - 全页面品牌检查：确认标题、Favicon、TokenGate、侧边栏、欢迎页、关于页与导出文件名均已更新为 `Su`，且原有 `localStorage` 登录态与会话列表正常加载。
