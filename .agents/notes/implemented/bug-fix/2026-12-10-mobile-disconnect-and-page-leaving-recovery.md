# Agent Note: 移动端假断开、Page is leaving 锁死与订阅会话保活恢复

Status: implemented

## Problem

Android 与移动端浏览器在使用 `/api/updates` 订阅与实时聊天页时，会在网关本身仍可响应的情况下出现“莫名断开且退出重进才恢复”的假死状态，同时聊天列表顶部出现红色 `local：Page is leaving` 错误横幅：

1. `web/shell/app.js` 在 `beforeunload` 或 `pagehide` 触发后将 `api.leaving` 设为 `true`，且只在 `pageshow` 时复位。在 Android `WebView` 中，`shouldOverrideUrlLoading`、`setDownloadListener`、链接预览等被拦截但未离开当前文档的操作可触发 `beforeunload` 而不产生后续 `pageshow`；退后台触发 `pagehide` 而回到既有存活 `WebView` 时只触发 `visibilitychange`、`focus` 或原生 `bridge-chat-foreground`，同样不会触发 `pageshow`。此后除写入和 `/api/activity` 外的所有 `GET` 与列表/重连状态读取都会在客户端直接抛出 `AbortError('Page is leaving')`，点 `重试` 也无法发出网络请求，`loadList()` 还将该 `AbortError` 渲染为 `local：Page is leaving`。
2. `web/shared/updates.js` 同样只在 `pageshow` 时清除由 `pagehide` 置位的 `hidden = true`，缺失对 `visibilitychange`（`!document.hidden`）、`focus`、`bridge-chat-foreground`（`foreground: true`）以及 `bridge-channel-changed` 的恢复；切换到对端通道 WebView 时旧直连 WebSocket 必须等待 40 秒 watchdog 超时才会切换，处于连接退避计时器期间从后台或断网唤醒也无法立即重连。
3. `web/features/chat/timeline-sync.js` 在订阅报错或 `readChange()` 失败时将状态文案置为 `重新连接中`（并连带触发 `DesktopSessions.staleDetail()`）。当传输恢复但服务端 `sourceVersion === this.version` 没有新消息时，`readChange()` 跳过 `mergeRecent()`，导致界面长期停留在 `重新连接中` 与陈旧详情禁发状态；`hot-offline.js` 也未监听 `bridge-chat-foreground` 与 `bridge-channel-changed`。
4. 后端 `bridge/app/service.py` 与 `bridge/features/endpoints/wsl.py` 的 `sync_watch_source` 从未维护 `session.viewers` 与 `session.touched`。迁移到 `/api/updates` 后，原 `/poll`、`/changes`、`/stream` 上的 `viewers += 1` 保活不再生效；桌面/WSL 会话在 `session.watched == False` 且静默超过 300 秒后被 `_maintain_session()` 静默逐出 `self.live` 并取消跟随（WSL 超过 20 秒停止后台刷新），`UpdateBroker` 线程继续监控已被逐出的旧会话对象。

## Decision

在不削弱缓存隔离、认证/CSRF 与写入防重放约束的前提下，打通离开锁恢复、订阅通道切换、状态栏复原与后端会话观察租约：

- `web/shell/app.js` 的 `beforeunload` 和 `pagehide` 仍立即将 `api.leaving` 置为 `true` 并中止在途只读请求，不提升 `BridgeChatSyncCache` 验证代次，也不取消或重放写入。`pageshow`、非隐藏状态下的 `visibilitychange` / `focus` / `pointerdown` / `keydown`、以及 `bridge-chat-foreground`（`detail.foreground === true`）清除 `api.leaving`；`beforeunload` 在未被 `pagehide` 接管且页面 1.5 秒后仍可见（`!document.hidden`）时自动复位 `api.leaving`。`loadList()`、`ChatTimeline` 与 `DesktopSessions` 对 `AbortError` 不再向错误横幅或状态栏输出 `Page is leaving`。
- `web/shared/updates.js` 将 `pagehide` 设为 `hidden = true`，在 `pageshow`、`!document.hidden` 时的 `visibilitychange` / `focus` / `bridge-hot-offline`、`online` 以及 `bridge-chat-foreground`（非明确 `foreground: false`）执行 `wake()`，清零 `hidden` 与退避计数并在无活跃连接时立即取消重连退避计时器后重启订阅；`online` 同时重置 `preferStream = false`。收到 `bridge-channel-changed` 时立即终止旧流、清除 `preferStream` 与 `desired` 并按当前活动链路重新建立 WebSocket 或 SSE 订阅。
- `web/features/chat/timeline-sync.js` 记录 `this.degraded`：当订阅 `failed` 回调触发或 `readChange()` 捕获非 `AbortError` 暂时错误设置 `重新连接中` 时置为 `true`；下一次 `readChange()` 成功读回 `page` 后，即使 `page.sourceVersion === this.version` 也执行一次 `mergeRecent(page, 'live')` 以通过 `renderMeta` / `applyDetail` 恢复正常状态并清理 `degraded`（随后稳态相同版本仍跳过重复渲染）。`web/features/chat/offline-reader/hot-offline.js` 增加 `bridge-chat-foreground` 与 `bridge-channel-changed` 监听以在回归前台或换线时立即探测在线恢复。
- `UpdateBroker` (`bridge/features/network/updates.py`)、`bridge/api/update_sources.py`、`bridge/features/sessions/sync.py` (`wait_for_watch`) 支持可选的 4 元组 `(probe, wait, interval, cleanup)` 返回形态并兼容既有 3 元组。`Source.run` 与 `wait_for_watch` 均在 `finally` 中调用 `cleanup()`，且 `Source.run` 必须在异常退避等待之前执行 `cleanup()`。`Bridge.sync_watch_source` 与 `WslBridge.sync_watch_source` 在创建订阅源时加锁持有 `session.viewers += 1` 与 `session.touched`（探测时刷新 `touched`，退出或异常时幂等递减 `viewers` 并刷新 `touched`）。沿用既有仅获取 `session.condition` 的加锁顺序，严禁先持 `self.lock` 再取 `session.condition`，避免与 `_attach`/广播回调形成 AB-BA 死锁。

## Alternatives considered

### 为什么不直接移除 `beforeunload` / `pagehide` 的 `api.leaving` 拦截？

彻底移除拦截最简单，但 [实时聊天展示与缓存持久化分离](2026-11-23-live-chat-cache-isolation.md) 已经证明：真实整页导航离开时，订阅回调与在途响应可能在 `beforeunload` / `pagehide` 后入队，WebKit 会将迟到读取视为 `TypeError: Load failed`，误触发断网归档并提升缓存代次。保留离开瞬间拦截并补齐非销毁回归复位，既保住 WebKit 隔离不变量，又消除 `WebView` 假离开锁死。

### 为什么不在每次 `readChange()` 时无条件调用 `mergeRecent()`？

无论 `sourceVersion` 是否变化都调用 `mergeRecent()` 只改两行代码，但会导致 `/api/updates` 每次重连、状态探针心跳校准或活动投影重读时重复重建行索引并触发前端重排。仅在存在降级标记 `this.degraded === true` 时强制合并一次，可在恢复 `重新连接中` / `staleDetail()` 的同时保持稳态零冗余渲染。

### 为什么不在 `timeline_read()` 或 `Bridge._maintain_session` 中放宽无观看者驱逐？

在 `timeline_read()` 内临时加减 `viewers` 在请求返回时即归零，订阅空闲期间仍会在 300 秒后被逐出；直接移除或延长 `self.live` 300 秒空闲逐出，则会在用户关闭聊天后长期占着桌面 IPC 跟随者与后台刷新线程。将 `viewers` 租约严格绑定到 `/api/updates` 的 `Source`（以及旧 `/sync?mode=watch` 的 `wait_for_watch`）生命周期，仅在确实存在订阅客户端时保活，最后一个客户端断开后本地 ≤0.2 秒、远端/WSL ≤2 秒释放。

## Consequences

- `beforeunload` 在未被 `pagehide` 接管的取消导航、下载拦截场景下，最晚 1.5 秒（或更早于用户点击/按键/聚焦）解除只读阻塞；在此 1.5 秒窗口内触发的延迟订阅读取仍会被安静忽略而不会误报断网。
- `BridgeUpdates` 在网络恢复（`online`）或路由切换（`bridge-channel-changed`）后会重新探测 WebSocket，而单次切后台返回（`visibilitychange` / `focus` / `bridge-chat-foreground`）仍保留同网络下已判定的 `preferStream` 缓存。
- 后端 `Source` 与 `wait_for_watch` 向后兼容现有只返回 3 元组的测试与非会话主题（如第三方客户端），但第三方 `DesktopSessions.sync_watch_source` 不对应 `LiveSession.viewers`，其桌面态延续既有 3 元组文件/游标探测。
- 验证暂未覆盖真实桌面安装包构建与真机 HyperOS 长时间挂起实测；源码回归在本地 Node 与 CPython 环境运行。

## Existing notes audit

- [实时聊天展示与缓存持久化分离](2026-11-23-live-chat-cache-isolation.md)（部分重叠，互链）：继续保持 `beforeunload` / `pagehide` 取消只读读取且不触发断网与写入重放的不变量；本篇补充 `beforeunload` 未实际离开及 `WebView` 无 `pageshow` 回归场景的解锁与错误展示过滤。
- [网关业务更新使用订阅](../architecture/2026-11-30-gateway-update-subscriptions.md)（部分重叠，互链）：继续沿用 `/api/updates` 单流多路复用与 `1/2/4/8/16/30` 秒消费端退避；本篇补充前后台/信道切换与退避唤醒、连接降级后的文案与详情恢复，以及 `session` 主题在后端的 `viewers` 生命周期租约。
- [云监听器共享变化采集与订阅](../architecture/2026-11-29-cloud-update-subscriptions.md)（部分重叠，互链）：`UpdateBroker` 共享来源模型与无订阅立即停止采集边界保持不变；本篇扩展 `Source.run` 的可选第 4 元素 `cleanup` 清理挂钩。

## Verification

- 定向 Node 回归（`tests/api-navigation-cache.test.cjs`、`tests/session-list-cache.test.cjs`、`tests/web-updates.test.cjs`、`tests/timeline-resync.test.cjs`、`tests/hot-offline-resume.test.cjs`）：66 项通过、0 失败。
- 定向 Python 回归（`tests/test_update_subscriptions.py` 11 项、`tests/test_wsl_codex_controls.py` 13 项、`tests/test_session_sync.py` 28 项、`tests/test_disabled_observers.py` 13 项）：65 项全数通过。
- 全量前端测试（`npm run test:desktop`，189 个文件共 2,382 项）：2,369 项通过、9 项跳过；仅 `tests/updater.test.cjs` 中 4 项因当前无提权 Windows 环境拒绝 `fs.symlink`（`EPERM`）而失败，其余所有新增及既有前端用例全部通过。
- 全量源码后端测试（`python -B scripts/test-backend.py --source-only`，5,348 项）：4,878 项通过、417 项按条件跳过；其余 53 项环境问题中 51 项为 Windows 无符号链接特权（`WinError 1314`）、1 项为当前 Python 3.14 环境缺少 `noise` 模块导致的 `test_cloud_notices.py` 预设依赖失败、1 项为 `test_client_lifecycle` 临时目录清理文件锁（单独重跑 `tests.test_client_lifecycle` 通过）。
- 模块依赖边界检查（`python -B scripts/check-boundaries.py`）：通过（0 新增违规）。
- Agent Note 结构、状态、格式、归档封印与全树相对链接校验（`npm run verify-notes`）：442 篇活跃笔记及 4 篇归档笔记全部通过。
- 实机 / 桌面构建未在本轮源码修复范围内执行；真机 HyperOS 长时间挂起与桌面构建恢复效果待用户授权构建安装后实测。
