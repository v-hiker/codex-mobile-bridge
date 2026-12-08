# Agent Note: 修复 Windows 装入点遍历报错与 DSH 旧版兼容校验

Status: implemented

## Problem

1. **Windows `ProcessRedirectionTrustPolicy` 下遍历会话进程触发 `[WinError 448]`**：当用户通过 Inno Setup 6 安装向导完成页启动网关，或父进程开启 `EnforceRedirectionTrust`（`0x1`）缓解策略时，进程对任意 NTFS 装入点调用 `Path.resolve()` 会抛出 `[WinError 448] ERROR_UNTRUSTED_MOUNT_POINT`。然而 [desktop_app.py](../../../../bridge/clients/desktop_app.py) 的 `DesktopApp.processes()`、`process_inventory()`，以及 [desktop.py](../../../../bridge/platforms/windows/desktop.py) 与 [claude.py](../../../../bridge/platforms/windows/claude.py) 会全量遍历当前 Windows 会话中的进程可执行路径并无保护调用 `.resolve()`；当会话里运行着无关的插件宿主（如 Codex 插件目录下的 `.codex\plugins\cache\openai-bundled\chrome\latest\...\extension-host.exe`，其中 `latest` 为 NTFS Junction）时，整个 Codex 初始化与桌面状态发现直接中断。
2. **DSH 官方提交 `069ba77eaa` 未加入 `COMPATIBLE_OFFICIAL_SOURCES`**：提交 `944d7c226e` 在 [host.mjs](../../../../bridge/clients/deepseek/host.mjs) 中补充了内部错误 500 分类（`BRIDGE_REVISION` 仍为 11），但未将紧邻前序提交 `069ba77eaa` 的 LF/CRLF SHA-256 摘要登记进 [setup.py](../../../../bridge/clients/deepseek/setup.py)，导致已安装该版本 DSH 插件的用户在扫描或切换时均报错 `已有 Harness 接入无法验证，请重新扫描`。

## Decision

1. **所有全量会话进程匹配对不可解析/受限路径安全跳过**：
   - 在 [desktop_app.py](../../../../bridge/clients/desktop_app.py) 新增 `_resolved_normcase(path)`，捕获 `(OSError, RuntimeError, ValueError)` 返回 `None`，使 `process_inventory()` 与 `DesktopApp.processes()` 仅忽略无法解析的无关进程而不影响目标 GUI 进程识别。
   - 在 [desktop.py](../../../../bridge/platforms/windows/desktop.py) 的 `inventory()`、`processes()` 与 [claude.py](../../../../bridge/platforms/windows/claude.py) 的 `main_pids()` 中同样对单条进程记录的回调或 `Path.resolve()` 捕获 `(KeyError, TypeError, ValueError, OSError)` 后 `continue`。
2. **补齐 DSH 官方 Revision 11 兼容白名单**：
   - 在 [setup.py](../../../../bridge/clients/deepseek/setup.py) 的 `COMPATIBLE_OFFICIAL_SOURCES` 末尾追加提交 `069ba77eaa` 对应的 LF（`09ee614a...`）与 CRLF（`b0109544...`）SHA-256 摘要，使既有的完全一致官方插件可直接通过 `verified_directory()` 复核并保持凭证与请求账本不断。

## Alternatives considered

- **通过启动器强行禁用网关进程的 `ProcessRedirectionTrustPolicy`**：尝试关闭系统安全缓解策略会扩大攻击面，且进程策略继承自外部启动器难以彻底覆盖所有入口；按目标匹配语义在枚举层安全跳过外部装入点路径更稳妥且不降低安全基线。
- **要求用户在 DSH 报错后手动移除再重装插件**：会打断已有接入配置并误伤正常使用相同官方插件的实例；维护 `COMPATIBLE_OFFICIAL_SOURCES` 符合仓库既有的版本兼容契约。

## Consequences

- **收益**：安装器完成页拉起或启用了重定向信任缓解的 Windows 会话下，外部插件装入点（如 `WinError 448`）不再破坏 Codex / Claude / DSH 进程发现；使用 `069ba77eaa` 官方 DSH 插件的桌面会话无需重装即可通过验证并连接。
- **约束**：后续每次改动 `bridge/clients/deepseek/host.mjs` 且仍保持兼容协议时，必须把前序提交的 LF 与 CRLF 摘要一并登记进 `COMPATIBLE_OFFICIAL_SOURCES`。

## Testing

- 新增 [test_desktop_core_regressions.py](../../../../tests/test_desktop_core_regressions.py) `WindowsMountPointTraversalTests` 覆盖 `WinError 448` 进程枚举容错，新增 [test_deepseek_migration.py](../../../../tests/test_deepseek_migration.py) 覆盖 `069ba77eaa` LF/CRLF 摘要复核。
- 通过 `python -B -m unittest`、`python -B scripts/check-boundaries.py`、`npm run verify-notes` 并完成冻结网关与桌面安装包重编。
