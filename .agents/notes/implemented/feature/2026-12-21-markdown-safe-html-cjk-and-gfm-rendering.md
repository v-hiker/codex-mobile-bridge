# Agent Note: Markdown 安全行内标签、中文标点强调与 GFM 扩展渲染

Status: implemented

## Problem

`web/shared/markdown.js` 为杜绝模型输出变为可执行 HTML，使用 `markdownit({html: false, linkify: true, breaks: true})` 并完全依赖 token 到 DOM 节点构建。这一安全基线本身必须保留，但在实际聊天回复中存在四类高频排版退化：

1. **表格与行内 `<br>` 失效**：模型在 Markdown 表格单元格内输出 `Codex / Antigravity<br>OpenCode<br>Pi` 或 `• 第一行<br>• 第二行` 时直接显示字面 `<br>`；同理 `<kbd>`、`<sub>`、`<sup>`、`<mark>`、`<u>`、`<ins>`、`<del>`、`<b>`、`<i>`、`<code>`、`<hr>` 及 `<details>`/`<summary>` 也被整段转义。
2. **中文标点邻接强调定界失败**：CommonMark 默认 flanking 规则要求标点邻接处满足严格空白/标点对称，导致 `**步骤 1：**开始执行`、`**重点（说明）**后续文字`、`**50%**提升`、`这是**“引号”**测试` 及 `~~旧方案（已废弃）~~新方案` 显示裸 `**` / `~~`。
3. **GFM 常用块缺失**：`- [x] 已完成` / `- [ ] 待办` 任务列表与 `> [!NOTE]`/`[!TIP]`/`[!IMPORTANT]`/`[!WARNING]`/`[!CAUTION]` 提示块均退化为普通文字或普通引用。
4. **移动端表格长词溢出**：`.markdown-body th, .markdown-body td` 缺少 `overflow-wrap: break-word`。

## Decision

在**不启用 `html: true`、不引入 `innerHTML`、不放行任何 HTML 属性及 `on*`/`style`** 的前提下，于 `web/shared/markdown.js` 增量接入受限解析规则与对应样式：

- **无属性安全行内标签（`safe_inline_html`）**：注册于 `markdown.inline.ruler.after('autolink', ...)`（位于 `escape` 和 `backticks` 之后，因此行内代码 `` `<br>` ``、代码块和转义 `\<br>` 始终保持字面文本）。
  - `<br>` / `<br/>` / `<br />` 转为 `hardbreak` token。
  - 成对零属性标签白名单限定为 `kbd`、`sub`、`sup`、`mark`、`u`、`ins`、`del`、`s`、`b`、`strong`、`i`、`em`、`code`。闭合扫描跳过反斜杠转义与等长反引号代码段，支持嵌套深度上限 `8` 与未闭合负缓存（避免流式场景 O(N²) 回溯）；`<code>...</code>` 内部保持字面代码；带属性、空标签或未闭合标签均原样保留文本。
- **块级无属性 `<hr>` 与 `<details>`/`<summary>`（`safe_html_hr`、`safe_html_details`）**：注册于 `markdown.block.ruler.before('html_block', ...)`。`<details>` 仅允许无属性或裸 `open` 属性，扫描闭合行时跳过围栏代码块并限制嵌套深度 `6`，未闭合时保持字面文本以兼容流式输出，内部正文复用标准安全 `block.tokenize`。
- **CJK 标点邻接强调修复（包装 `scanDelims`）**：仅对 `*` 与 `~` 放宽 CJK 字符或中文全角标点邻接时的 `can_open` / `can_close` 判定，绝不影响 `_`（保留 `foo_bar_baz`）与纯英文数学表达式（如 `a*(b+c)*d`）。
- **GFM 任务列表与提示块（`task_lists`、`gfm_alerts` core 规则）**：任务列表渲染为只读禁用的 `.markdown-task-checkbox` 并采用相对定位布局避免破坏嵌套子列表；五类提示块渲染为 `.markdown-alert.markdown-alert-<kind>` 并在 `web/shared/i18n-en.js` 补齐缺失英文词条；`web/shared/presentation-content.css` 将通用 `blockquote` 规则限定为 `:not(.markdown-alert)` 以免覆盖语义边框与底色。
- **表格单元格换行（`web/shell/content.css`）**：为 `th`/`td` 增加 `overflow-wrap: break-word`，保留 `min-width: 100px` 与 `.markdown-table { overflow-x: auto }` 以维持窄屏多列表横向滚动契约。

## Associated notes audit

- [只读源码视图](2026-10-13-source-code-view.md)：无关，沿用“不经过 HTML 解析”的同一安全原则。
- [Markdown 文件阅读与源码切换](2026-10-26-markdown-file-modes.md)：部分重叠，其阅读模式直接复用本模块 `renderMarkdown`，自动受益且不影响原文源码模式。
- [共享会话代码块语法高亮](2026-10-30-shared-code-block-syntax.md)：无关，围栏代码块继续走既有文本节点着色路径。

## Alternatives considered

- **直接开启 `markdownit({html: true})` 并接入 DOMPurify 清洗**：虽可兼容更多任意 HTML，但会引入新的第三方依赖、资源白名单与 `innerHTML` 解析面（易与既有纯 token 安全契约和 `no inline styles` 校验冲突）；当前只需安全排版子集，纯白名单 token 规则更小、更可审计。
- **仅在预处理阶段用正则将 `<br>` 替换成 `\n`**：无法处理表格单元格内的换行（GFM 表格按行分隔，裸 `\n` 会截断表格），且容易误改代码块、行内代码和转义文本中的 `<br>`。
- **使用 `display: flex` 渲染任务列表 `<li>`**：会使嵌套子列表被横向排在父项右侧，因此改用 `position: relative; padding-left: 24px` 配合绝对定位勾选框。

## Consequences

- **收益**：表格换行、常用无属性排版标签、中文标点邻接加粗/删除线、折叠块、只读任务列表与五类 GFM 提示块均在聊天与 Markdown 文件阅读模式下正常呈现，同时维持零 `innerHTML`、零任意属性与流式前缀安全。
- **代价与注意事项**：`web/shared/markdown.js` 增加了受限白名单解析逻辑与递归深度守卫；带属性的 HTML 标签（如 `<font color=...>`、`<div>`、`<span>`、`<a href=...>`）仍刻意保持字面文本以守住 XSS 边界。当前完成了 Node VM 单测（真实 `markdown-it` + `texmath`）、边界与笔记校验；尚未在真实浏览器 Playwright 夹具中运行 `tests/browser/markdown.browser.js`。
