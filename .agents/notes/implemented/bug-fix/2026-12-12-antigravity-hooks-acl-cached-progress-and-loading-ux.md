# Agent Note: Antigravity Hook ACL、Windows 锁文件覆盖、缓存过程预水合与加载进度反馈

Status: implemented

## Problem

在 Windows 桌面端、Antigravity 会话与移动端 WebView 联调中，同时存在四类互相叠加的体验与连接缺陷：

1. **Antigravity 运行中排队与插话长期不可用**：管理员安装器通过 `ShellExecuteW` 以提权令牌拉起桌面主程序后，网关进程同处于高完整性级别（High IL）。`hook_ipc.py`、`adapter.py` 与 `setup.py` 直接写入普通权限文件时继承受保护目录的受限 DACL（仅 `SYSTEM` / `Administrators` / `OWNER RIGHTS` 可读），导致非提权的 `Antigravity.exe` Hook 子进程读取 `hook-endpoint.json` 时遇到 `Access is denied`。Hook 心跳无法注册，会话 `capabilities.queue` 与 `capabilities.steer` 退化为 `false`，但输入框占位符仍按偏好回退显示 `完成后发送`。
2. **Windows 安装包遇到外部进程锁定的 `VCRUNTIME140.dll` 直接中止**：机器上正在运行的其他 MCP 服务或原生工具映射到同一安装目录下的 DLL 时，`File::create` 触发共享冲突（OS error 32）导致升级中途失败，网关停摆。
3. **重进会话时已加载的思考/执行过程消失且历史翻页慢**：缓存首屏只恢复主消息行，不预水合已缓存在 `BridgeChatSyncCache` / IndexedDB / `OfflineArchive` 中的 `process` 过程组；在 `mergeRecent` 执行 `clearWindow()` 时也直接清空已展开的过程预览；同时 `detail` 带 `historyBefore` 翻页仍重复执行 `account_scope()`、`waiting_state()` 与完整模型列表探测，且 `_load_reconciled_steps` 在连续批次中重复全文解析同一 `transcript.jsonl`。
4. **连接中状态缺少动画与进度反馈、移动端选路重入受阻**：连接阶段 `.chat-head` 与 `.status` 没有不确定的进度条/旋转指示，`renderChatProgress` 在未完成首屏同步时直接回落成 `运行状态暂不可用`；Android 端在后台切回或手动切换通道卡住时缺乏重续与取消入口。

## Decision

1. **非提权桌面拉起、升级属主修复与 Windows 共享会话文件 ACL 统一**：
   - `desktop-installer/src/win.rs` 的 `launch_installed_app` 在当前安装器进程处于提权态（`is_process_elevated()`）时，通过 Explorer 桌面窗口（`GetShellWindow`）获取当前交互用户的未提权主令牌并以 `CreateProcessWithTokenW` 拉起 `Codex Mobile Bridge.exe`，失败时再回退 `ShellExecuteW`。
   - `desktop-installer/src/win.rs` 的 `repair_gateway_data_ownership`（由 `main.rs` 在提权安装收尾阶段调用）在确认无符号链接/重解析点（`FILE_ATTRIBUTE_REPARSE_POINT`）后，将旧版提权运行遗留在交互用户 `%APPDATA%\codex-mobile-bridge-desktop\{gateway,webview2}` 下仅含 `SYSTEM`/`Administrators` 或 `(IO) OWNER RIGHTS` 受限 DACL 的目录与文件属主及完全控制权收敛回当前交互用户的 `TokenUser` SID，避免降权启动后因 `sqlite3.OperationalError` 或 `Access is denied` 无法打开 `requests.sqlite`、`transfer.sqlite` 或 `hook-endpoint.json`。
   - `bridge/clients/antigravity/hook_ipc.py`（`HookIPCServer._save_json`）、`adapter.py`（`_update_session_settings`）与 `setup.py`（`_atomic_write_json`）统一调用 `bridge/features/auth/auth.py` 的 `replace_session_file`，确保 Windows 下继承当前交互账号的读写权限。`hook_client.py` 的本地回环建连超时 `CONNECT_TIMEOUT` 从 `0.05` 秒放宽到 `0.25` 秒，避免高负载或冷启动误判未挂载。
2. **Windows 安装器锁定文件让位机制（`desktop-installer/src/payload.rs`）**：
   - 写入目标文件遇到共享冲突或权限拒绝（Windows OS error 5 / 32 / 33）且短重试 4 次（每次 50ms）仍被占用的，若文件已存在则清除只读位并通过 `displace_locked_file` 同目录重命名为 `<name>.stale.<pid>.<seq>`，登记 `MoveFileExW(..., MOVEFILE_DELAY_UNTIL_REBOOT)` 后在原路径新建目标文件；安装提取结束时调用 `cleanup_stale_files` 尽力清理已解锁的旧 `.stale.` 文件，且不得主动终止 `ChatGPT.exe`、`codex.exe`、`Antigravity.exe`、MCP 进程或共享 ADB 守护进程。
3. **过程缓存首屏预水合与 `detail` 增量加速**：
   - `web/features/chat/sync-cache.js` 新增 `processGroupKey` 与 `SessionCache.localPreviewProcess(scope, processKey)`，同时覆盖内存 `resident`、浏览器 `IndexedDB` 与原生端 `OfflineArchive`（`recordPage(..., mode='process')`），按未篡改校验结果返回只读缓存步骤。
   - `web/features/chat/timeline-sync.js` 新增 `hydrateCachedProcess(key)`，在缓存首屏和手动展开尚未拿到实时数据前先注入只读过程行；`mergeRecent` 在 `clearWindow()` 前暂存已加载的 `cachedProcessRows`，由 `accept()` 保留 `cachedPreview: true` 直至 `readProcess()` 实时响应将其整体替换，避免重进会话后进度闪烁清空。
   - `web/features/chat/sync-transport.js` 允许同一读取窗口最多 3 次 `scanReset`（间隔 120ms 且响应 `AbortSignal` 清理定时器）。
   - `bridge/clients/antigravity/adapter.py` 对 `action == 'detail' and bool(body.get('historyBefore'))` 跳过 `_waiting_state`、`account_scope()` 与强制刷新模型目录；初始 `detail` 仍保留强制 `account_scope()`。`store.py` 为 `_load_reconciled_steps` 增加基于文件 `(st_mtime_ns, st_size, st_ino)` 且 解析前后双重校验的短期缓存（最多 4 项、TTL `1.0s`），`revert_anchor` 显式传入 `use_cache=False` 强制重读磁盘。
4. **加载反馈、能力诚实展示与 Android 通道恢复**：
   - `web/features/chat/activity.js` 为 `renderChatProgress` 增加 `connecting` 参数，在 `!connected || !fresh` 且处于连接态时渲染 `正在同步最新进度…` 与旋转图标；`desktop-sessions.js`、`app.js`、`presentation.css` 与 `presentation-content.css` 统一通过 `.chat-head.is-loading::after` 顶部进度扫光、`.status.loading::before` 旋转指示灯、`.working[data-state="connecting"] i` 及 `.chat-loading-placeholder` 反馈连接进度（兼容 `prefers-reduced-motion: reduce`）。
   - `web/features/chat/composer-toolbar.js` 的 `syncPlaceholder()` 改为通过 `this.submitControl?.getState?.()?.running` 判断运行态并读取 `submitControl.action()?.followUpMode`：`queue` 显示 `完成后发送 · 输入 / 查看指令`，`steer` 沿用 `继续这条聊天 · 输入 / 查看指令`，若运行中且均未开放能力则明确提示 `运行中，当前暂不支持排队 · 输入 / 查看指令`。
   - `mobile/android/src/io/github/try2love/codexbridge/MainActivity.java` 在 `onResume()` 中恢复 `PendingEntry`，为连接进度条提供 `取消` 与 `openingChannelFailed` 回退。

## Audit of Related Notes

- [移动端断连与离开页面恢复](../../implemented/bug-fix/2026-12-10-mobile-disconnect-and-page-leaving-recovery.md)：部分重叠（互链）。前序工作修复了移动端从后台切回与 `pagehide` 后的恢复触发；本文补充 Android 通道切换恢复与 Web 过程缓存防闪烁及加载态表达，二者均保留并互补。
- [分级加载与 Windows 交互体验](../../implemented/feature/2026-12-07-staged-chat-loading-and-windows-ux.md)：部分重叠（互链）。沿用其分级加载、窗口滚动锚定与桌面端规范，补充首屏缓存 `process` 预水合及连接期 UI 动画。
- [实时聊天缓存隔离](../../implemented/bug-fix/2026-11-23-live-chat-cache-isolation.md)：部分重叠（互链）。遵循其版本校验与清除隔离规则，`localPreviewProcess` 严禁绕过 `bans` / `revision` 返回过期或已清理内容。
- [Antigravity 原生集成](../../implemented/feature/2026-11-10-antigravity-native-integration.md) 与 [Antigravity 原生控件审计](../../implemented/feature/2026-11-19-antigravity-native-controls-reviewed.md)：部分重叠（互链）。保持 `account_scope()` 在写入前与初始读取上的强制校验，仅向 `historyBefore` 纯历史分页放开跳过。
- [Antigravity 读取性能优化](../../implemented/bug-fix/2026-12-06-antigravity-read-performance.md)：部分重叠（互链）。延续按需加载与句柄缓存边界，`store._load_reconciled_steps` 短缓存使用前后 `stat` 双重校验并允许 `revert_anchor` 显式绕过。
- [Windows Rust WebView2 安装器](../../implemented/process/2026-12-08-windows-rust-webview2-installer.md)：部分重叠（互链）。保留安装清单与静默参数契约，新增锁定 DLL 重命名让位及以 Explorer 令牌降权拉起桌面主程序的运行时契约。

## Alternatives considered

### 仅在桌面网关目录放宽所有目录与文件权限而不降权启动
看似能掩盖 `hook-endpoint.json` 拒访，但高完整性级别进程写入的其他运行态与用户配置仍可能制造权限鸿沟，也会削弱跨用户隔离；因此同时修正安装器降权启动与 `replace_session_file` 双端边界。

### 安装期间强制结束占用 DLL 的外部 MCP / 工具进程
直接 kill 第三方或用户正在对话中的 MCP 服务（如 `dbx-mcp.exe`、`fastctx.exe`）会破坏用户活跃工作流；同目录 `.stale.` 改名让位是 Windows 原生支持且零业务中断的升级策略。

### 在 `mergeRecent` 中完全取消 `clearWindow()`
直接跨窗口保留所有旧状态在会话发生编辑、分叉或历史回滚时容易残留幽灵行；仅暂存并在有新描述符匹配时恢复 `cachedPreview` 行、再由实时 `readProcess()` 原子替换，更安全且不闪烁。

## Consequences

- 收益：
  - 非提权 Antigravity Hook 与桌面网关不再因高权限安装器拉起而互相拒访，移动端排队/插话状态恢复准确且输入提示如实反映实时能力。
  - Windows 更新遇到外部进程占用 DLL 时可平滑重命名让位继续完成安装。
  - 已访问过的长会话重入时立即可见历史思考与工具执行步骤，不再丢失过程或长久显示 `运行状态暂不可用`，连接等待具备明确动画和中断恢复。
- 代价与注意点：
  - 若升级时确有 `SEC_IMAGE` 锁定的 `.dll`，同目录会暂时多出一个 `<name>.stale.<pid>.<seq>` 文件，需待下次安装扫描或重启系统后自动清除。
  - 若宿主环境中不存在 Explorer 桌面 Shell 窗口（例如特殊无桌面会话），`launch_installed_app` 仍会安全回退 `ShellExecuteW`。

## Testing

- Python 模块边界与后端单元回归：`scripts/check-boundaries.py`、`tests/test_antigravity_hook_delivery.py`、`tests/test_antigravity_perf_store.py` 与 `tests/test_antigravity*.py`。
- 前端 / 同步 / 工具栏单元与浏览器回归：`tests/timeline-resync.test.cjs`、`tests/composer-toolbar.test.cjs`、`tests/sync-file-links.test.cjs`、`npm run test:desktop` 及 Chrome Playwright `tests/browser/composer-toolbar.spec.cjs`。
- Windows 安装器 Rust 测试：`cargo test --manifest-path desktop-installer/Cargo.toml`（含锁定 `VCRUNTIME140.dll` 让位替代单测）。
- Android 通道切换与入口单测：WSL 内 `test-mobile-channel-handoff.py` 与 `test-mobile-connection-entry.py`。
- Agent Note 树/格式/归档校验：`npm run verify-notes`。
