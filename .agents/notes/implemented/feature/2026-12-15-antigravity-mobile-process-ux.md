# Agent Note: Antigravity 移动端过程折叠、降噪与视觉排版优化

Status: implemented

## Problem

在手机端查看 Antigravity 会话时，存在两类直接破坏阅读与操控体验的问题：

1. **过程噪音铺陈、工具身份缺失与分阶段进度不可见**：Antigravity 转录中包含大量桌面原生窗口隐藏或轻量状态化的步骤（`SYSTEM_MESSAGE` 钩子/系统提示、`CHECKPOINT`、`update_focus`、`update_steps`），在 Web 端全部作为独立活动行展开；所有思考条目标题均写死为“思考摘要”缺乏首行线索；`find_by_name`、`grep_search`、`list_dir`、`call_mcp_tool`、`browser_subagent`、`mcp_*` 等工具在 `model.py` 与 `activity-icons.js` 中缺少映射，标题退化为裸工具名或拼接原始 JSON 文本。同时，运行中的多阶段回合会保持所有早先 `.chat-process-group` 默认展开，隐藏内部 `update_steps` 后也缺少桌面端那样的独立分阶段进度视图。
2. **折叠展开跳变与构建链路误判**：
   - `chatSetDisclosure` 先设 `details.open = true` 并同步读取 `scrollHeight`，而懒加载正文挂载（`__loadActivityBody`）绑定在异步 `toggle` 事件上，导致展开动画按收起高度锁定 200ms 后瞬间炸开。
   - 点击二级分组切换按钮 `.chat-process-group-toggle` 或含图片工具容器时未捕获阅读锚点，`ResizeObserver` 随 `following === true` 将视口拽回底部。
   - `DesktopSessionsView.renderMessages` 将 `sessionFiles` 放入全量 `contextStamp`，增量过程加载触发整页活动节点重建；而收起动画期间 `captureChatActivityState` 直接读取 `details.open`，导致正在收起的条目被还原为展开。
   - 过程组缺少左侧时间线引导、思考卡片混用等宽代码块字体且展开后在矮容器底部被裁切在可视区外。
   - Windows 打包仅运行 `npm run build:windows`（`scripts/build-windows-tauri.cjs`）时只重编 Tauri 外壳并直接复用既有 `dist/gateway/`，改动了 `bridge/` 或 `web/` 后必须先运行 `scripts/build-desktop.py` 重建后端网关包。

## Decision

- **补全 Antigravity 工具摘要与图标识别（`bridge/clients/antigravity/model.py`、`web/features/chat/activity-icons.js`）**：为 `find_by_name`、`grep_search`、`list_dir`、`view_file_outline`、`view_code_item`、`read_url_content`、`browser_subagent`、`generate_image`、`command_status`、`read_terminal`、`send_command_input`、`manage_subagents`、`define_subagent`、`call_mcp_tool`、`list_resources`、`read_resource` 与单下划线 `mcp_*` 补充可读标题、干净正文格式及图标映射；`mcp_*` 限定在 `provider === 'antigravity'`，不放宽其他客户端的通用工具匹配。
- **通过共享偏好默认收敛内部状态步骤（`web/features/settings/presentation.js`、`web/index.html`、`web/shared/i18n-en.js`、`web/features/chat/activity.js`、`web/features/chat/timeline.js`、`web/features/clients/desktop-sessions.js`）**：在网关外观设置中新增 `showSystemActivity`（默认 `false`），`chatIsInternalActivity` 识别 `activityType` 为 `context`/`checkpoint`/`focus`、`kind === 'context' && title === '系统消息'` 及 `update_focus`/`update_steps` 行并在前端默认隐藏；所有子项均被隐藏的 `.chat-process-group` 置为 `hidden`，避免空容器占用间距。
- **实时分阶段进度条与运行中多阶段自动收起（`bridge/clients/antigravity/{model,store,adapter}.py`、`web/features/chat/{activity,turn-presentation}.js`、`web/features/clients/desktop-sessions.{js,css}`、`web/shared/i18n-en.js`）**：
  - `extract_live_progress` 从最后一轮用户输入起扫描活跃回合的最新 `update_focus` 与 `update_steps`（`store.py` 的 `_load_cached_compact` 与 `_hydrate_truncated_steps` 按需水合当前回合被截断的 `tool_calls`，并在 Windows 上令 `_stat_sig` / `_fstat_sig` 忽略 `st_ctime_ns` 差异以保持 `_full_index_cache` 命中），仅在活跃非历史翻页详情中挂载为 `session.liveProgress`；`DesktopSessionsView.renderLiveProgress` 在输入栏上方渲染可展开的 `.ds-live-progress`（`liveProgressStrip`）进度条与分阶段清单，保留手动展开状态并在切离/完成后隐藏，同时 `presentation-content.css` 在 `liveProgressStrip` 可见时抑制底层重复的 `.working[data-state="working"]`；当 `liveProgressStrip.hidden` 时，`desktop-sessions.js` 与 `app.js` 经 `renderChatProgress` 传入 `latestActivity`（由 `chatLatestLiveActivity` 提取当前活跃回合焦点）及 `liveProgress`，让底部与过程组折叠头`.chat-process-group-hint`、现在进行时标签（`chatRowRunning` -> `"正在运行"`/`"正在编辑"`、`[data-step-status="running"]`）实时呈现当前动作；且移除 `activity.js` 中对失败原因误加 `.chat-process-collapsed` 的残留调用。
  - `AntigravityCli.live_tail_steps` / `_normalize_ls_live_step`（支持可配置 `max_age`，默认 `1.0`）在活跃会话读取尚未落盘 `transcript.jsonl` 的在途 `PLANNER_RESPONSE`（thinking/content/toolCalls）与 `RUN_COMMAND` 尾部步骤，供 `Antigravity.call('detail')` 在 `status == 'active' and (not background or body.get('includeLiveTail') is True)` 时以 `max_age=0.25` 补齐实时流式步骤呈现；`model.normalize_steps` 对活跃回合末尾且无工具调用的纯流式助手消息省略 `phase` 以直接置顶流式显示（详见[实时同步去重、流式尾步呈现与 Hook UTF-8 传输修复](../bug-fix/2026-12-20-antigravity-live-streaming-sync-dedup-and-hook-utf8.md)）。
  - 在窄屏且未开启 `expandProcessGroups` 时，若同一运行中回合存在多个可折叠 `.chat-process-group`（`__count >= 2`），`groupChatProcessNodes` 自动将早先已被后续阶段替代的过程组标记为 `group.__supersededCollapsed` 并通过 `group.__preferredOpen()` 折叠，仅保留最新进行中的过程组默认展开，且保留用户的手动开关状态。
  - 合入上游 `v2.2.4-preview.1` 后，`format_tool_call` 对 `call_mcp_tool` 统一采用 `MCP：{server}.{tool}` 标题前缀，`summarize_tool_title` 维持 `MCP {server}: {tool}`；`chatHasReasoning` 兼容惰性加载的思考条目，且 `desktop-sessions.js` 确保 `animateChatDisclosure(content)` 先于正文按需挂载的 `toggle` 监听注册。
- **文件停写后的完成态实时同步、写后无闪断刷新与跨轮次排队能力（`bridge/clients/antigravity/{hook_ipc,adapter}.py`, `bridge/clients/manager.py`, `web/features/clients/desktop-sessions.js`, `web/features/chat/timeline-sync.js`）**：
  - `HookIPCServer` 通过 `_bump_version_locked` 与 `session_version(conversation_id)` 跟踪每次 Hook / 审批 / 队列 / Stop 变更的单调版本与心跳；同时以 `_verified_hooks`（持久化于 `verified-hooks.json` 并在停用插件时清理，`_verified_saved_at` 独立控制 300s 落盘节流以避免高频心跳延迟写盘）与 `supports_follow_up(conversation_id)` 将「当前正在活跃执行（`has_recent_heartbeat`，`Stop` 完成时清空以防伪活跃）」与「该会话已验证过实时 Hook IPC、支持排队与插话」解耦；`Antigravity._hook_session` 同时兼容顶层及 `common`/`preToolHookArgs`/`postToolHookArgs` 嵌套载荷，配合 `Antigravity._hooks_follow_up_ready` 使重启或开启下一轮后仍保留排队与插话能力（若运行中确实尚未验证 Hook 导致暂不支持后续发送，`composer-submit.js` 与 `composer-toolbar.js` 在菜单顶部、输入下方与粗指针禁用工具点击时提供明确引导，并在空闲队列条、消息管理弹窗及桌面插件说明中提示移回输入框/取消或重启 Antigravity 生效）。
  - `Antigravity.sync_watch_probe(sid)` 组合 Hook 状态版本、`conversation_summaries.db` 变更与仅在活跃态节流查询（0.6s 查 `waiting_state_by_cid`/`step_count_for`，0.3s 查 `live_tail_steps` 摘要）的 Language Server 状态。
  - `DesktopSessions.sync_watch_source` 对有 `extra_probe` 的客户端接入运行时状态变化侦测，对依赖文件停写后才晚一步转空闲的非空 `watch` 会话（DeepSeek / Claude / ZCode 等）在转录文件静默 1.0s 后按 1.5s 间隔调用 `history_sync(..., 'watch', {})`，且 `history_sync` 在 `'watch'` 分支同步清理从忙碌转回 `idle` 的陈旧视图以便结束后停止轮询；`_history_page_fingerprint` 纳入 `requests`、`liveProgress` 与 `queuedCount`；前端 `DesktopSessionsView.mutate()` 对已挂载的当前 `syncTimeline` 通过 `invalidateReads(provider, {stopTimeline: false})` 保留实时同步链路与 `detailRevision`（避免现有 `syncTimeline` 闭包失活）、写后以 `readChange()` 静默对齐并通过 `liveReconciling` 防止写入/对账窗口闪现「运行状态暂不可用」或「连接中」，`refreshList()` 在选中会话由 `active` 转为非活跃时触发细节对齐，且 `visibilitychange`/`pageshow` 回前台时若当前对话仍为 `active` 则主动刷新。
- **摘要降噪与思考首行线索（`web/features/chat/activity.js`）**：思考摘要在图标右侧以淡色内联预览展示首行去 Markdown 的思考焦点；非通用标题的具名工具不再追加裸正文首行，通用标题过滤 `<SYSTEM_MESSAGE>` 样板行与原始 JSON 起始行。
- **修复展开动画、锚点锁定与节点复用（`web/features/chat/turn-presentation.js`、`web/features/chat/activity.js`、`web/features/clients/desktop-sessions.js`、`web/features/chat/timeline.js`）**：`chatSetDisclosure` 在测量 `scrollHeight` 前同步调用 `details.__loadActivityBody?.()`，从当前视觉高度插值，展开完成后在仅溢出现有 `.chat-process-group-body` 且保持标题行可见的前提下轻微滚动揭示正文；`captureChatActivityState` 在动画期间优先读取 `__disclosureTarget`；点击锚点捕获覆盖 `.chat-process-group-toggle` 与包装后的 `.tool-images`；`renderMessages` 将 `sessionFiles` 变化隔离为独立依赖，仅对正文消息和带附件行生效。
- **视觉层次与移动端人体工学（`web/features/chat/turn-presentation.css`、`web/layouts/compact/mobile-redesign.css`）**：在不改动 `process-icons.js` 37 枚矢量路径的前提下按语义族为 `.chat-process-icon` 赋予校准浅/深色色调；为非单条过程组体增加仅水平内边距的左侧时间线引导线（保持无垂直内边距以维持短过程折叠高度几何契约）；思考卡片使用比例正文字体和紫调左边条；运行定位条吸附时采用毛玻璃胶囊与静态双环实时绿点（避免在可等待动画子树内引入无限关键帧）并尊重减少透明/动态偏好；粗指针环境放大折叠行与卡片操作触控热区。

## Related decisions

- [共享会话呈现与原生语义边界](../architecture/2026-12-09-shared-agent-conversation.md)：部分重叠，延续同一共用呈现与不按名称分叉的原则，本篇在其上补充 `showSystemActivity`、Antigravity 工具映射与折叠动画修复。
- [会话布局自定义](2026-12-08-chat-layout-customization.md)：部分重叠，保留窄宽屏 `processDefault`、`expandProcessGroups`、`processHeight` 及输入/输出默认状态不变，新增 `showSystemActivity` 接入同一外观配置通道。
- [Antigravity 工具排版与 Swarm 看板修复](../bug-fix/2026-12-06-antigravity-238-tools-and-swarm-ui.md)：互补，继续在 `model.py` 扩展新工具摘要与排版。
- [移动端口袋调度台重构](../architecture/2026-12-12-mobile-pocket-dispatch-redesign.md)：互补，复用校准语义色板、减少动态/透明降级与窄屏胶囊风格。
- [Antigravity 实时同步去重、流式尾步呈现与 Hook UTF-8 传输修复](../bug-fix/2026-12-20-antigravity-live-streaming-sync-dedup-and-hook-utf8.md)：后续增量修复，补齐过程组去重、同 `step_count` 流式尾步摘要、`includeLiveTail` 与 Windows Hook UTF-8 传输。
- [移动端思考过程与过程组三层吸顶及收起回锚](2026-12-20-mobile-process-sticky-headers.md)：后续增强，在保留既有折叠动画与运行定位条契约前提下新增三层吸顶与吸顶收起回锚。

## Alternatives considered

- **在后端 `model.py` 直接丢弃 `SYSTEM_MESSAGE`、`CHECKPOINT`、`update_focus` 与 `update_steps`**：改动最少，但会破坏后端历史接口既有契约，且使确实需要排查系统钩子或步进计划的用户无法找回记录，因此改为后端保留原始规范化数据、前端通过默认关闭的 `showSystemActivity` 开关控制呈现。
- **修改 `processHeight` 默认值或默认收起工具卡 `inputOpen`/`outputOpen`**：可以进一步压缩展开高度，但会改变既有全局布局默认值及跨客户端交互回归预期，因此维持 `ChatPreferences.defaults()` 不变，通过清理内部步骤与修正展开揭示解决实质体验问题。
- **在 `process-icons.js` 内直接硬编码多色填充 SVG**：视觉效果更固定，但会破坏 37 枚单色 `currentColor` 图元的导出与主题校验契约，因此通过 CSS `[data-process-icon="..."]` 选择器分别提供浅/深色配色。

## Consequences

- **收益**：Antigravity 手机端对话流默认不再被数十上百条内部系统消息、检查点和状态调用淹没；点击折叠条目与过程组时展开顺滑且不再发生卡顿炸开、跳回底部或误重新展开；图标与思考/工具卡片在浅深色模式下具备清晰的语义层次。
- **代价与注意事项**：新增 `showSystemActivity` 外观字段（默认 `false`）随网关外观设置同步；所有客户端的 `activityType === 'context'`（如 DSH 注入上下文）默认一并归入可开关的系统上下文，保留无 `activityType` 的显式上下文行测试兼容性。
