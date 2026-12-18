# Agent Note: 移动端「Pocket Dispatch / 口袋调度台」全量体验重构

Status: implemented

## Problem

既有移动端虽已通过 [shared-client-shell](./2026-11-02-shared-client-shell.md) 合并多客户端入口并在 [custom-composer-toolbars](../feature/2026-11-14-custom-composer-toolbars.md) 提供可配置输入栏，但在 390px 窄屏与单手操控场景仍存在五类结构性瓶颈：

1. **视觉与对比度混杂**：高饱和系统蓝同时承担主按钮、未读状态、选中边条、FAB 与发送键六种职责；暗色模式下未覆盖 `--accent`/`--green` 对比度，且存在多处 9–10.5px 蚁字与 <44pt 触控热区，以及单侧 `inset 3px 0 0` 色条与 64px 蓝色圆形 FAB 遮挡列表右下角信息。
2. **多 Agent 状态割裂与审批易漏**：Codex、WSL、Claude、DeepSeek 与 ZCode 各自展示会话列表，用户无法在一屏直接看到跨客户端“待确认 / 运行中 / 刚完成”任务；审批框沉在消息流底部且缺乏高危命令警示。
3. **软键盘下阅读空间窒息**：常驻 `.workbench-tabs`（36px）叠加双层输入框（约 180px）与 310px 软键盘后，对话可用视口不足 200px，且缺少统一的 `visualViewport` 预算与键盘态收折策略。
4. **工作台与对话强互斥**：移动端打开文件、Git Diff 或终端时整页聊天被 `display: none` 隐藏，无法对照回复修改；原生终端也缺少适合触屏键盘的 `Ctrl` / `Esc` / `Tab` / 方向键快捷栏。
5. **原生交互质感缺失**：全端缺少左边缘右滑返回手势、统一物理按压缩放（多套 `.94`–`.985` 混用）、Sheet 退场曲线倒挂（`ease-in`）、长对话大纲导航以及原生壳 Haptics 触觉反馈。

## Decision

1. **单色操作墨 + 校准信号灯令牌系统（`web/shell/style.css`, `web/features/settings/presentation.js`, `web/shared/presentation-content.css`）**
   - 确立 Mineral Paper（`#F6F7F9`/`#FFFFFF`）与 Obsidian Ink（`#08090C`/`#0E1014`）双色盘，默认操作墨改为 `#14161A`（浅）/ `#F2F4F8`（深），并与四类语义硬件信号灯（`--signal-live`、`--signal-action`、`--signal-info`、`--signal-danger`）严格分离；所有色对保持 AA/AAA（≥4.5:1，正文 ≥7.0:1）。
   - `ChatAppearance.colors(accent, dark)` 对选定强调色在暗/浅背景下执行步进亮度校正，确保链接与气泡对比度 ≥4.5:1；`presentation-content.css` 为 5 颗预设色块 `.accent-swatch[data-accent=...]`（含暗色模式下 `#14161a` 反转）补充显式背景色规则；切换主题时加 `html.theme-switching` 抑制瞬态过渡涂抹。
   - 取消选中项左侧 `3px` 单侧色条，统一 `:active` 按压缩放 `--motion-press: 0.96`，Sheet 退场采用比进场更短的 `150ms cubic-bezier(.2,0,0,1)`；移动端 `.toast` 置于顶栏 `.chat-head` 下方安全间距处，避免遮挡对话标题/状态徽章、底栏与输入区。

2. **首页跨 Agent「此刻调度条」与双岛底栏（`web/features/clients/mobile-dispatch.js`, `web/layouts/compact/`, `web/hosts/mobile-header.css`）**
   - `MobileDispatch` 聚合 Codex/WSL 与桌面 CLI 客户端（Claude / DeepSeek / ZCode / Antigravity）的活跃态，严格按 `awaiting → running → completed` 排序渲染平铺轻量的 `.mobile-now-strip`；列表行保留 `.session-status-pill` 展示 `awaiting`/`running` 态，不再在已完结会话（`completed`）上重复渲染 `"刚完成"` 胶囊，避免与圆点叠加挤占标题宽度（通过既有状态事件刷新，不新增轮询）。
   - 去掉 64px 右下角蓝球 FAB，改为同层「左侧 Liquid Glass 客户端切换胶囊 + 右侧 52px 单色圆钮 `#new-chat`」双岛底栏，并收紧列表底部保留间距；同时在 `web/hosts/mobile-header.css` 通过 `.bridge-mobile #app .list-heading #new-chat` 维持原生移动壳顶栏内联新建按钮不被 `shell.css` 重定位，去除 `.connected-computer` 厚重胶囊边框与孤立绿点（改用单色主机图标与 `@container (max-width:52px)` 窄轨隐藏防挤碎成圆点），并在 `web/hosts/mobile-navigation-compact.css` 放宽 `.bridge-mobile` 底部切换栏右边距至 `14px` 防宽标题被截断。

3. **对称式对话视野、置顶审批浮岛、设置分页去重与两段式工作台 Sheet（`web/layouts/mobile-experience.js`, `web/layouts/compact/mobile-redesign.css`, `web/features/clients/client-navigation.js`, `web/features/workspace/workbench.js`, `web/features/workspace/terminal-panel.js`）**
   - `BridgeMobileExperience` 在视口/指针层运行（不引入宿主或 User-Agent 分支，保持布局边界纯净，见 [web-asset-bundling-and-display-prefs](./2026-12-08-web-asset-bundling-and-display-prefs.md)）：监听 `visualViewport` 结合 `baselineHeight` 对照识别 Android `adjustResize` 并输出 `--vvh`、`--kb-inset` 与 `html[data-keyboard-open]`，键盘弹起时在 `mobile-redesign.css` 将 `.custom-composer .toolbar-top` 的 `min-height`/`padding`/`border` 一并归零以真正收折工具条（并保持 `textarea` `48px` 基线高度与 `composer-toolbar.js` 对齐）；提供高危命令正则识别（`data-risk="high"`）与置顶 sticky 审批岛；提供左 28px 边缘右滑返回与代码水平滚动区自动让位；长按回底浮钮打开轮次大纲 `.turn-navigator-sheet`；代码块增加软折行切换。
   - `ClientNavigation` 在设置面板「阅读与列表」收口 `[data-open-chat-customization]`，「连接与数据」移除与 `•••` 菜单及「通知与账号」重复的快捷按钮并将 `switchPreferences` 收至 `mobileSwitchRow` 内、开关关闭时正确隐藏 `footerSuboptions`；窄屏 `openMoreMenu()` 依据 `this.switchAvailable` 保留底部切换栏切换项。
   - 窄屏关闭工作台时隐藏 `.workbench-tabs`（若在自定义界面中设为 `pinned` 固定显示标签栏则保留展示），收紧 `.chat-head` 图标/状态尺寸（`.status:empty{display:none}`）并在顶栏设置按钮前挂载 `.wb-workspace-entry`（带实时 `.mobile-wb-badge` 标签计数）接入上游工作区/自定义界面弹出面板，同时在工具面板打开且非只读 `chat-review-sheet` 时继续以 `this.layout` 内同级节点 `.wb-sheet-scrim` + `.wb-sheet-chrome` 承接半屏/全屏（58dvh / 94dvh）拖拽与下拉关闭，维持 `panel.firstElementChild === activeTab.body` 既有结构不变；过程折叠 pill 与自定义排版对齐上游 `turn-presentation` / `chat-customization` 体系。
   - `TerminalPanel` 补充适配触屏的 `.wb-term-quickbar`（含粘滞 `Ctrl`、`Esc`、`Tab`、方向键与高亮 `Ctrl+C`），按钮全部阻止抢焦。

4. **原生壳触觉反馈桥与单一加载提示体系（`mobile/shared/web/mobile-ui.js`, `web/features/chat/{reading-state,list-sync,timeline}.js`, `web/features/clients/desktop-sessions.js`, `web/shared/presentation-content.css`, `web/features/chat/turn-presentation.css`）**
   - 在已有脚本 `mobile-ui.js` 内暴露 `window.BridgeHaptics`（保持 5 个注入脚本清单不变），限制顶层窗口、前台可见与 40ms 节流，通过带 `clipboardToken` 的 `window.prompt("codexbridge-haptic:" + token, style)` 触发 iOS `UIImpactFeedbackGenerator` / Android `HapticFeedbackConstants`，两端均校验主 Frame 与 `sameOrigin`。
   - 统一 `.list-sync[data-state="loading"]`、`#older[disabled][data-loading="true"]`、`.ds-history-older[disabled][data-loading="true"]` 的微调转圈指示；`ChatReadingFeedback` 在 `data-state="loading"` 时以 `.chat-reading-spinner`（遵循减弱动态偏好的内联 SVG `<animateTransform>`，不触发无限 CSS `@keyframes` 阻塞有限过渡动画等待）替代静态提示，同时在 `presentation-content.css` 去除 `.chat-loading-placeholder` 双重扫光/闪烁并在 `.chat-head.is-loading`、`.chat-reading-feedback.is-visible`、`.chat-loading-placeholder` 或 `.ds-live-progress:not([hidden])` 可见时隐藏并发重叠的底部 `.working[data-state="connecting|working"]` 提示。

5. **冷启动顶栏防重叠、统一 Lucide 0.468.0 图标体系与全链路骨架屏（`web/shared/composer-icons.js`, `web/features/clients/client-navigation.js`, `web/features/clients/desktop-sessions.js`, `web/features/workspace/workbench.js`, `web/shell/app.js`）**
   - `ClientNavigation.paint()` 仅在 `this.view?.container` 实际可见时才将 `.list-heading` 迁入 `.ds-list`，杜绝恢复非 Codex 客户端期间冷启动列表未展开导致的顶部搜索栏与 Android 原生右上角菜单按钮重叠；左右切应用拖拽预览同时处理底栏隐藏时的视口底边高度。
   - 基于既有 Lucide 0.468.0（ISC 许可）在 `ComposerIcons.lucide` 集中维护 `24×24` 矢量图元并供文件浏览器（柔色底块 `34×34px`）、顶栏、工作台、会话菜单、动态脉冲胶囊、回底按钮及运行胶囊共用，取代零散手画 SVG 与文字字形；移动端工作台 Sheet 预设标签移除冗余关闭叉。
   - `#sessions` 与 `.ds-list` 初始空列表接入 `4` 张 `.session-skeleton-card` 与顶部流光条（保留 Codex 首个文本节点 `正在读取…` 契约）；`.ds-list-status` 仅在 `.is-loading` 时旋转，错误态不误转；对话初载补上气泡骨架，桌面多客户端补齐 `.ds-jump-bottom` 与长按大纲。
   - 运行中过程胶囊过滤隐藏步骤计数；移动端放宽左缘手势起点至 `40px` 避让系统返回边，并采用纯透明度入场淡入过渡（避免 `transform` 引发窄屏水平溢出与 `fixed` 抽屉偏移）。

## Alternatives considered

- **直接改造 `Workbench.panel` 内部包裹 Chrome 节点**：做法更集中，但会改变 `.workbench-panel` 首个子节点契约，破坏现有布局断言与部分桌面插件文本选择器；改为 `wb-layout` 内同级 `.wb-sheet-chrome` + `--wb-sheet-h` 联动后，移动端体验完整且零破坏现有结构。
- **在 `mobile/shared/web/` 新增独立 `mobile-haptics.js`**：拆分文件更细，但原生壳脚本打包与资源完整性测试严格校验既定 5 文件清单与双向副本字节一致性；将其并入 `mobile-ui.js` 可直接复用到 iOS / Android 两端资源打包链路。
- **在列表层持续定时轮询跨客户端状态**：实现简单，但违背被动更新约束并增加后台耗电；改为订阅已有 `bridge-activity-updated` 与列表更新事件触发按帧合并渲染。
- **在消息节点（`.timeline-row`）启用 `content-visibility: auto` 与强制 `.markdown-body table` `display: block`**：实机浏览器回归证明，屏幕外历史行使用预设估算高度会破坏向上加载历史时的精确滚屏锚定，而改变内部 `<table>` 显示模型会阻断外层 `.markdown-table` 的横向溢出滚动容器，故保持 `.timeline-row` 实时几何测量并保留既有 `.markdown-table` 包装盒。

## Consequences

- **收益**：
  - 浅/深色全文本与信号灯达到 WCAG AA/AAA 对比度，触控热区与字体底线全面满足移动无障碍规格。
  - 跨 Agent 一屏直达待确认任务，高危命令直观标红；键盘态下可见对话高度显著提升，工作台与对话可在半屏并行协作。
  - 具备边缘返回、Sheet 两段拖拽、终端开发者快捷键与原生触觉反馈，桌面端与宽屏双栏保持零回退。
- **代价与注意事项**：
  - 所有窄屏交互增强集中在 `@media(max-width:720px)` 与 `@media(pointer:coarse)`，后续新增工作台或输入框功能须同步兼容 `.wb-mobile-sheet` 与 `html[data-keyboard-open]` 状态。
  - 每次修改 `mobile/shared/web/mobile-ui.js` 后须继续确保苹果/安卓构建资源测试通过。
