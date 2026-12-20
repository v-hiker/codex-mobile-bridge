# Agent Note: Antigravity 实时同步去重、流式尾步呈现与 Hook UTF-8 传输修复

Status: implemented

## Problem

在手机端停留于运行中的 Antigravity 会话界面时，同时存在三个独立缺陷：

1. **停留页面时出现重复回复（刷新后恢复）**：运行中 `model.py` 将助手回复标为 `phase: 'commentary'`，归入 `process_groups[P]`；回合完成时同一 `key` 提升为顶层 `phase: 'final_answer'`。但 `sync.py` 的 `process()` 用 `timeline.positions.keys()`（含顶层行）且受 `syncSourceComplete` 门控计算 `deleted`，导致提升后的 `key` 永不出现在 `deleted`；同时 `timeline-sync.js` 的 `accept()`、`project()` 和 `readProcess()` 未在权威尾部到达时剔除已移出的 `processPage` 或跨层重复 `key`，直到手动刷新整页才消失。
2. **回复无法实时流式显示（完成后才整段出现）**：Antigravity 的 `language_server` 会在 `PLANNER_RESPONSE` 运行期间更新内存中的 `response`/`modifiedResponse`/`thinking`，但 `sync_watch_probe()` 只比较 `(hook_state, db_row, (is_active, waiting_len, step_count))`，单步流式输出期间 `step_count` 不变且 `transcript.jsonl` 不落盘，推送永远不触发；`live_tail_steps()` 硬编码 1.0s 缓存；`manager.py` 的 `slice_read` 对 `process`/`body` 传入 `background=True` 导致 `adapter.py` 跳过 `live_tail_steps`；且 `model.py` 把无工具的在途尾部助手回复也标为 `commentary`，被折叠在过程组内并受 1200 字节预览限制。
3. **运行中排队/插话再次不可用（Hook 验证失败）**：Windows 上 `language_server` 启动 `codex-mobile-gateway.exe antigravity-hook` 时未设置 `PYTHONUTF8`，而 `desktop.py` 在 `reconfigure(encoding='utf-8')` 之前就分派了 `antigravity-hook`。`hook_client.py` 按默认 `cp936`（GBK）读写 `sys.stdin`/`sys.stdout`，遇到含中文标点或奇数字节的 UTF-8 `lastUserInput` 时抛出 `UnicodeDecodeError` 并静默返回 `{}`，含中文 `reason` 的 stdout 也因 GBK 编码被 Go `protojson` 拒绝，导致绝大多数会话无法写入 `verified-hooks.json`；此外 `hook_ipc.py` 未从 `common` / `*HookArgs` 嵌套对象解包字段，`adapter.py` 的 `_hook_payload_candidates` 缺少 `stopHookArgs` 与 `sessionStartHookArgs`，且 `setup.py` 的 `PostToolUse` matcher 为裸 `*`（非严格 RE2）。

## Decision

- **过程组与顶层实时同步去重（`bridge/features/sessions/sync.py`、`web/features/chat/timeline-sync.js`）**：
  - `sync.process()` 改按当前过程组自身的 `group_keys` 计算 `deleted`，只要不是 `syncPartialHead` 且命中首回合（`group[0]['turnId'] == timeline.rows[0]['turnId']`）即视为完整组并上报被移出/提升的 `key`；不修改 `sync.page()` 的 `recent`（维持 `deleted == []`）和 `range` 语义，以保留既有测试契约。
  - `timeline-sync.js` 在 `accept()` 收到权威非缓存 `recent` 页面（含 `page.index`）时，仅在覆盖的连续尾部窗口内剔除已消失的旧行（保留 `page.before` 之前的已加载历史）；在更新 `this.processes` 后、`paint()` 之前从所有 `group.rows` 立即移除已出现在顶层 `this.rows` 的 `key`；`project()` 按 `topLevelKeys` 与 `emitted` 去重；`readProcess()` 过滤 `topLevelKeys` 并在权威 `direction === 'recent'` 响应到达时清理尾部消失行。
- **Antigravity 实时流式尾步感知与顶层呈现（`bridge/clients/antigravity/{cli_session,adapter,model}.py`、`bridge/clients/manager.py`）**：
  - `AntigravityCli.live_tail_steps()` 增加可选参数 `max_age=1.0`，保持默认兼容。
  - `Antigravity.sync_watch_probe()` 空闲时仍保持零 LS RPC；活跃态以 0.6s 节流刷新 `waiting_state_by_cid(max_age=0.5)`，按 `transcript.jsonl` 文件戳缓存 `last_transcript_idx`，并以 0.3s 节流（`max_age=0.25`）读取 `live_tail_steps` 的 SHA-256 摘要放入 4 元组 `(ls_active, ls_waiting, ls_step_count, tail_digest)`，使同 `step_count` 下的流式文本增量立刻触发推送并复用缓存。
  - `DesktopSessions.history_sync()` 对 Antigravity `process`/`body` 切片读取在保留 `background=True` 的同时传递 `includeLiveTail=True`；`Antigravity.call('detail')` 在 `status == 'active' and (not background or body.get('includeLiveTail') is True)` 时使用 `live_tail_steps(..., max_age=0.25)`，避免在途切片读取丢失流式尾步并避免重复 RPC。
  - `model.normalize_steps()` 跟踪每个 `PLANNER_RESPONSE` 助手消息是否带 `tool_calls`（临时字段 `_hasToolCalls` 在退出前移除）：在 `is_active_tail` 且为最后一条助手消息、无工具调用、且为 `turn_msgs[-1]` 时省略 `phase`，让纯流式回复直接渲染在顶层（单次往返、6000 字节预览与自动分块、关闭过程也可见，同时 `forkable` 与 `chatFinalAnswer` 仍为 `False`）；一旦该步骤附加工具或后面新增步骤，自动退回 `commentary` 并由同步去重无缝迁移。
- **Hook UTF-8 字节流 I/O、嵌套载荷解包与 RE2 matcher（`bridge/clients/antigravity/{hook_client,hook_ipc,adapter,setup}.py`、`desktop.py`）**：
  - `hook_client.py` 优先通过 `sys.stdin.buffer`/`sys.stdout.buffer` 直接读写 UTF-8 字节并 flush（无 `buffer` 时回退文本流以兼容单测 `StringIO`）；`desktop.py` 在分派 `antigravity-hook` 前先对存在 `reconfigure` 的标准输入输出强制 UTF-8，作为双保险。
  - `adapter._hook_payload_candidates()` 补齐 `stopHookArgs` 与 `sessionStartHookArgs`。
  - `hook_ipc.py` 增加 `_payload_candidates()` 与 `_payload_field()`，在 `_resolve_cid()`、`_extract_nonneg_int()`、`_dispatch_resolved()`、`_handle_pre_tool_use()`、`_handle_stop()` 统一解包顶层与嵌套载荷字段；同时将 `_handle_pre_invocation()` 的首调解锁判据对齐 Antigravity 官方 `hooks.md` 的 0-indexed 契约（`invocation_num == 0`），并保留 `initial_steps > stopped_at_steps` 严格单调检查。
  - `setup.build_hooks_manifest()` 将 `PostToolUse` matcher 从裸 `*` 改为严格合法的 RE2 正则 `.*`。

## Related decisions

- [Antigravity 移动端过程折叠、降噪与视觉排版优化](../feature/2026-12-15-antigravity-mobile-process-ux.md)：部分重叠，本篇在其实时尾步读取与 `sync_watch_probe` 基础上补齐流式文本摘要、`includeLiveTail` 切片透传与无 `phase` 尾部流式回复，并同步更新该笔记事实引用。
- [Antigravity Hooks ACL、缓存进度与加载体验](2026-12-12-antigravity-hooks-acl-cached-progress-and-loading-ux.md)：互补，延续其 Hook 持久化与状态探测链路，补齐 Windows UTF-8 编解码与嵌套载荷解包。
- [Antigravity 停止期间拒绝迟到工具并保留待发队列](2026-11-16-antigravity-late-hook-stop.md)：互补，继续保持停止期间的严格单调步数检查与显式发送解锁边界；`invocationNum == 0` 与[原生控制核验](../feature/2026-11-19-antigravity-native-controls-reviewed.md)及 `test_antigravity_pre_invocation.py` 同步更新。
- [增量区间更新](../feature/2026-12-08-incremental-range-updates.md)：互补，不改变 `sync.page()` 的 `recent`（空 `deleted`）与 `range` 覆盖约束。

## Alternatives considered

- **在 `sync.page(..., 'recent')` 中直接返回 `deleted`**：可以同时解决消失的 `processPage`，但会破坏 `test_session_sync.py` 既有的 `recent` 非完备分页契约（局部窗口不能证明历史行已删除），因此保留 `page()` 不变，只在 `process()` 中按组计算 `deleted`，并在前端 `accept()` 严格限定连续权威尾部窗口剪枝。
- **维持所有活跃助手消息为 `phase: 'commentary'`，仅靠 `sync_watch_probe` 推流**：虽然避免修改 `test_antigravity_context_window.py` 的既有断言，但流式正文仍需 `recent -> readProcess` 两次往返、被截断至 1200 字节、在 `showProcess === 'false'` 时不可见，并在完成时产生视觉跳变，因此改为仅对无工具且位于回合末尾的在途助手消息省略 `phase`。
- **将 `PreInvocation` 解锁判据放宽为 `invocation_num in (0, 1)`**：看似兼容两种约定，但在真实 Antigravity（0-indexed）中 `invocationNum == 1` 是同一回合工具结果返回后的第二次模型调用；一旦停止后步数已增长，会误将同回合续调判成新回合而错误解锁，因此拒绝 `in (0, 1)`，改为严格对齐官方契约的 `invocation_num == 0` 并同步更新测试与笔记。

## Consequences

- **收益**：停留于运行中界面时不再出现 `commentary -> final_answer` 跨层重复回复或残留空过程页；Antigravity 回复在生成期间可在 0.3s 级别流式推进至手机端顶层视图并复用缓存；Windows 下含中文 `lastUserInput` 或中文 `reason` 的 Hook IPC 稳定往返，排队与插话不再因 `cp936` 解码/编码崩溃而失效；`PostToolUse` matcher 通过严格 RE2 校验。
- **代价与注意事项**：活跃会话在途步骤存在时，`sync_watch_probe` 每 0.3s 调用一次 `live_tail_steps`（通过 0.25s 缓存与紧随的 `detail` 共享结果，空闲态仍为零 LS RPC）；`test_antigravity_context_window.py` 中对活跃尾步 `phase` 的断言更新为 `['commentary', None]`；`PreInvocation` 的解锁判据经用户确认后由历史 `invocationNum == 1` 对齐为官方 `0`-indexed（`invocationNum == 0`），`test_antigravity_pre_invocation.py` 与 `2026-11-19-antigravity-native-controls-reviewed.md` 已同步更新。
- **部署提示**：改动全部位于网关 Python 后端与共享 Web 资源，手机端无需重装 APK；需在用户授权后重建桌面网关并刷新插件 `hooks.json` 方可在运行中环境生效。
