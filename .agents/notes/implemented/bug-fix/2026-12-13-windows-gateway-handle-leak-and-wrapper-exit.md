# Agent Note: 修复 Windows 网关通知会话信号量泄漏、包装器退出崩溃与轮询慢扫描

Status: implemented

## Problem

Windows 真实环境排查确认网关同时存在三类相互叠加的稳定性缺陷：

1. **~7,435 Win32 `Semaphore` 句柄泄漏**：[store.py](../../../../bridge/features/sessions/store.py) 的 `notification_changes(0)` 在网关初始 `cursor = 0` 时返回数据库中的全部历史会话（桌面 + `codex_exec` CLI 共 779 条）。[service.py](../../../../bridge/app/service.py) 的 `notification_session()` 在未知 `origins` 时先将全部条目放入 `self.live` 创建 `LiveSession`（每个实例分配 6 把锁/条件变量，即 6 个 Win32 信号量句柄）并标为 `watched = True`；当后台探测发现某条实为 CLI 会话后，`notification_session()` 转而在 `self.cli_notifications` 重复创建第二个 `LiveSession`，而 [channels.py](../../../../bridge/features/notifications/channels.py) 用新对象覆盖 `self.attached` 后再也不会释放 `self.live` 中的旧占位，导致 `self.live` 中的 CLI 占位永远保持 `watched = True` 且无法被 `_maintain_session()` 回收；同时 `self.cli_notifications` 自身也缺少释放/驱逐机制，实测稳态句柄卡死在 7,375–7,435 左右。
2. **`codex-desktop-launch` 退出时 `0xc0000005`（及 WER 队列重传）**：[desktop.py](../../../../desktop.py) 在 `codex-desktop-launch` 与 Windows 托管入口通过 `raise SystemExit(code)` 结束包装进程；当仍有守护线程阻塞在匿名/命名管道读操作上时，Windows 下 CPython `Py_FinalizeEx` 析构锁与活动线程发生竞态并偶发触发 `python312.dll` / `python313.dll` 访问冲突（`0xc0000005`）。历史残留的 3 份报告留在系统 WER `ReportQueue` 中每 4 小时重传一次，在检测工具统计窗口内累计放大为百余次 `Event ID 1001`。
3. **每 10 秒重复拉起 PowerShell 的 2–4 秒慢扫描**：[desktop.py](../../../../bridge/platforms/windows/desktop.py) 的 `_rows(commands=False)` 无条件拉起 `powershell.exe Get-CimInstance Win32_Process`，单次耗时约 630 ms；通知线程每 10 秒扫描 Antigravity 桌面进程时会固定穿透 2–3 秒的端点缓存，导致整轮 `notification stage=scan` 持续 2–4 秒告警。

## Decision

1. **源头预判来源、分批受限探测并即时驱逐空闲观察对象**：
   - `SessionStore.notification_changes()` 按 `changed_at DESC` 返回，同时挑选轻量的 `originator` / `source` / `thread_source` 列并直接附带归一化后的 `origin`；`Bridge.notification_candidates()` 将已知 `origin` 预填充进 `source.origins`，避免 CLI 会话在首轮误建 `self.live` 占位。
   - `Notifications` 定义 `MAX_PROBE_BATCH = 16`，`scan()` 每轮只允许最多 16 个未连接探测（同时统计 `activity_only` 与 `cli-observer` 未连接项）新进入 `attached`；同一 `(host, id)` 若切换为新会话对象，必须先释放旧 `previous` 对象。
   - `Bridge.notification_session()` 在切换到 `_cli_notification_session()` 前释放并清理 `self.live` 中的 `activity_only` 旧占位；`release_notification_session()` 及 `follow()` / `observe()` 的 `finally` 块在 `not session.watched and not session.notification_connecting` 且无活跃查看者/排队任务/连接时，将空闲 `activity_only` 从 `self.live`、将空闲 `cli-observer` 从 `self.cli_notifications` 即时弹出（严格维持 `attach_lock -> submit_lock -> self.lock -> session.condition` 锁序）。
2. **显式关闭子进程输出管道并以进程级快速退出收尾**：
   - [desktop_host.py](../../../../bridge/clients/codex/desktop_host.py) 与 [desktop_runtime_windows.py](../../../../bridge/clients/codex/desktop_runtime_windows.py) 在等待子进程结束（含超时分支）的 `finally` 中安全关闭 `child.stdout`。
   - [desktop.py](../../../../desktop.py) 在包装入口提供 `_exit_wrapper(code)`：仅当 `__name__ == '__main__' and sys.platform == 'win32'` 时，先关闭日志处理器并刷新 `stdout` / `stderr`，再调用 `os._exit(code)` 跳过阻塞管道线程的 `Py_FinalizeEx` 析构竞态；在模块导入或单测进程中继续抛出 `SystemExit(code)`。
3. **无命令行枚举场景改用原生 Win32 快照**：
   - [bridge/platforms/windows/desktop.py](../../../../bridge/platforms/windows/desktop.py) 新增 `_native_rows()`，通过 `CreateToolhelp32Snapshot` + `ProcessIdToSessionId` + `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `QueryFullProcessImageNameW` 枚举当前会话进程并在 `finally` 中逐个 `CloseHandle`；`_rows(commands=False)` 在 Windows 上默认走 `_native_rows()`，`commands=True` 保留 CIM PowerShell 路径与跨平台兼容。

关联决策见[通知投递隔离](2026-10-28-notification-delivery-isolation.md)与[Windows Codex 桌面长驻连接](2026-12-07-windows-codex-persistent-connection.md)。

## Alternatives considered

- **在 `LiveSession` 中延迟分配锁或复用全局大锁**：需要重构所有会话状态等待、条件通知与后台探测线程之间的细粒度锁假设，风险高于直接在生命周期出口按规范驱逐未使用的历史会话对象。
- **在退出前强制 `TerminateThread` 杀掉阻塞管道的守护线程**：在 Windows 上直接终止正在等待系统调用的线程同样可能破坏堆锁或 CRT 状态；在 `active.json` 和子进程完成收尾后调用 `os._exit(code)` 由操作系统统一回收内核句柄最稳妥，且已在 `hosted_desktop` 契约范围内限定到最外层 Windows CLI 包装出口。
- **将 Antigravity 端点缓存 TTL 大幅延长到 30 秒以上以减少 PowerShell 调用**：只掩盖未命中频次，且会延迟对 Antigravity 重启的感知；改用原生 Win32 快照后单次枚举降至毫秒级、不新建子进程，无需牺牲状态新鲜度。

## Consequences

- **收益**：冷启动与稳态下的通知扫描不再把数百条历史会话永久留在 `self.live` / `self.cli_notifications`，进程信号量句柄收敛到数十至数百量级；Antigravity 与桌面进程扫描消除每 10 秒拉起 PowerShell 的开销；`codex-desktop-launch` 退出不再受阻塞管道线程析构引发的 `0xc0000005` 影响。
- **代价与边界**：超过 `MAX_PROBE_BATCH`（16）的极早期历史未活跃会话不在网关冷启动首轮立即建立本地探测对象，会在最新活跃变更推进或前一批探测过期后分批轮转，仍保证最新变更会话优先进入前 16 名；`_exit_wrapper` 依赖 `atexit` 不承担关键文件写入（`active.json` 与日志刷盘均已在退出前显式完成）。
