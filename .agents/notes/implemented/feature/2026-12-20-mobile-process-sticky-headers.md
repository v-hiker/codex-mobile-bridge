# Agent Note: 移动端思考过程与过程组三层吸顶及收起回锚

Status: implemented

## Problem

在手机端（窄屏 `<= 720px`）查看长会话时，只有运行中回合定位条 `.chat-turn-locator` 具备吸顶能力。展开较长的思考过程（`<details class="activity" open>`，尤其单条 `.is-single` 或关闭高度限制的无限高模式）、多步骤分组 `.chat-process-group`（如“思考与执行 17”）或已完成/已停止回合的过程区后，继续下滑阅读会导致标题行滚出屏幕，用户无法随时就地收起。

同时存在三个布局与滚动约束：

1. `.chat-process-group-inner` 与 `.chat-process-group-region` 原先无条件设置 `overflow: clip`，会直接阻断内部 `position: sticky` 向外层 `.timeline` 吸顶。
2. 已完成回合按钮 `.chat-turn-completion` 与其过程组在 `#messages` 下为同级兄弟节点；若直接加纯 CSS `position: sticky`，会跨过最终答复与后续回合一直吸在顶部。
3. 在吸顶状态下直接收起并沿用既有高度动画或未调整 `scrollTop`，会让折叠后的标题行留在屏幕上方数百像素外，用户丢失当前阅读位置；在独立滚动的 `.chat-process-group-body` 内点击步骤时，外层锚点若绑定内层 `data-key` 也会导致外层滚动偏移失真。

## Decision

按容器宽度（`compact === true` / `.chat-compact-layout` / `.chat-process-group:not(.is-wide)`）启用三层吸顶与收起回锚，不引入 UA 或宿主判断：

- **过程高度模式联动（`web/features/settings/chat-customization.{js,css}`）**：`applySurface` 设置 `data-process-height="limited|full"` 与 `--process-body-overflow: auto|visible`，使默认限高（`35dvh`）保持内部滚动、无限高（`processHeight: 0`）直接开放 `overflow: visible` 让内部思考摘要吸顶到外层 `.timeline`。
- **仅在折叠与展开过渡期间使用 `overflow: clip`（`web/features/chat/turn-presentation.{js,css}`）**：常态展开时 `.chat-process-group-inner` 与 `.chat-process-group-region` 为 `overflow: visible`；仅在 `.chat-process-collapsed` / `.is-animating` / `.is-closed` / `.is-region-animating` 期间启用 `overflow: clip`（`transitionend` + 定时器清理），同时不增加 `.chat-process-group-body` 垂直内边距以维持既有折叠几何契约。
- **三层吸顶样式与让位（`web/features/chat/turn-presentation.css`、`web/features/chat/activity.js`、`web/layouts/compact/mobile-redesign.css`）**：
  - `details.activity[open] > summary`：默认限高多步骤盒内吸顶于 `.chat-process-group-body` 顶部（由 `refreshChatGroupBodySticky` 维护 `.is-stuck`）；单条 `.is-single` 或 `[data-process-height="full"]` 吸顶于外层 `.timeline`（无限高多步骤组内经 `--chat-group-sticky-top` 排在分组头下方）。
  - `.chat-process-group-toggle`：展开时吸顶于 `var(--chat-sticky-top, 0px)`，`z-index: 3`。
  - `.chat-compact-layout > .chat-turn-completion.is-open:not(.chat-turn-locator)`：在 `refreshChatStickyLocator` 内批量读取几何并仅在所属回合过程节点区间内启用吸顶；遇同回合内层吸顶分组头或外层步骤头逼近时平滑上推并置 `.is-yielded` 让位；滚过末条过程节点后置 `.is-sticky-released` 释放。
  - 既有运行中定位条 `.chat-turn-locator` 提升至 `z-index: 4`，吸顶时向视口写入 `--chat-sticky-top`，保持原位透明、吸顶毛玻璃底纹及点击回顶定位语义不变。`.chat-reading-feedback`（`z-index: 5`）同步避让三类 `.is-stuck` 标题；全部毛玻璃态提供 `prefers-reduced-transparency: reduce` 纯色回退与 `prefers-reduced-motion: reduce` 过渡降级。
- **吸顶收起瞬时回锚与点击锚点统一（`web/features/chat/{activity,turn-presentation,timeline}.js`、`web/features/clients/desktop-sessions.js`）**：
  - 新增 `chatStickyScrollParent`、`captureChatDisclosureAnchor` 与 `chatCollapseInstant`：当 `details > summary`、`.chat-process-group-toggle` 或已完成回合 `.chat-turn-completion` 处于吸顶态被点击收起时，跳过高度动画（避免 `overflow: hidden` 闪烁），同步折叠并按折叠前后顶部差值回拨所属滚动容器 `scrollTop`，使标题行停留在原点击位置。
  - `timeline.js` 与 `desktop-sessions.js` 的捕获阶段点击监听复用 `captureChatDisclosureAnchor`（独立滚动组体内的步骤点击将外层锚点归属到该组容器）。
  - `captureChatScrollAnchor` 同步避开吸顶中的 `.chat-turn-completion.is-stuck` 与 `.chat-process-group-toggle.is-stuck`。

## Associated notes audit

- [Antigravity 移动端过程折叠、降噪与视觉排版优化](2026-12-15-antigravity-mobile-process-ux.md)：部分重叠，本篇在其过程折叠与锚点基础之上补齐三层吸顶与收起回锚，已双向互链。
- [会话布局自定义](2026-12-08-chat-layout-customization.md)：部分重叠，保留其窄宽屏默认值与运行中 `.chat-turn-locator` 定位语义，仅在 `processHeight: 0` 时透出 `--process-body-overflow: visible`。
- [移动端口袋调度台重构](../architecture/2026-12-12-mobile-pocket-dispatch-redesign.md)：无关，仅沿用既有浅/深色表面令牌与无障碍降级约定。

## Alternatives considered

- **将每个回合的过程节点额外包裹为独立容器以用纯 CSS 限定已完成回合头吸顶**：会改变 `#messages` 下 `[data-key]` 子节点的扁平结构，影响 `syncChatMessageNodes` 与多项既有测试契约，因此改用 `refreshChatStickyLocator` 按 `__chatProcessNodes` 区间精确控制吸顶、让位与释放。
- **始终移除 `.chat-process-group-inner` / `.chat-process-group-region` 的 `overflow: clip`**：会导致折叠动画期间内容溢出覆盖相邻消息，并破坏 `turn-review.spec.cjs` 的折叠高度断言，因此改为仅在折叠与展开过渡期启用 `overflow: clip`。
- **把吸顶样式仅写入 `web/layouts/compact/mobile-redesign.css` 并按 UA 区分**：违背布局边界（`web/layouts/AGENTS.md`）且无法覆盖 `.chat-compact-layout` 与独立预览窗口，因此共享吸顶逻辑与基础规则留在 `web/features/chat/`，按宽度与状态类名驱动。

## Consequences

- **收益**：手机端展开长思考过程、长多步骤过程组或已完成回合过程后，可随时点击顶部吸顶行收起且视觉位置不跳动；默认限高与无限高两种配置都能自然工作，且不影响运行中定位条与刷新提示条的共存契约。
- **代价与注意事项**：展开的已完成回合过程区间及外层吸顶步骤会在 `scroll` 事件中触发一次批量几何读取（已将全部读操作与写操作分离以避免布局抖动）；当前尚未用 Playwright 在真实浏览器视口运行 `turn-review.spec.cjs` / `chat-reading.spec.cjs`，仅完成了 Node 单测与静态 CSS 契约验证。
