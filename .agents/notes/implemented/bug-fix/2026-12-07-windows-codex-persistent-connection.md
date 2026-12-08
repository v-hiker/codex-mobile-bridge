# Agent Note: 修复 Windows Codex 桌面连接断开与反复重启

Status: implemented

## Problem

在 Windows 启用 [独立版本目录](../../../../bridge/clients/codex/desktop_runtime_bundle.py) 与 [Windows 普通 GUI 启动](../../../../bridge/clients/codex/desktop_runtime_windows.py) 后，真实机器上的 Codex 原生接入仍频繁陷入 `Shared runtime owner mismatch`、`桌面连接已断开`、`preparation.state = pending` 与反复要求重启 Codex 的循环，具体原因分为五处断点：

1. **命名管道跨目录互认拒绝连接（根因）**：[desktop_host.py](../../../../bridge/clients/codex/desktop_host.py) 与 [desktop_runtime_windows.py](../../../../bridge/clients/codex/desktop_runtime_windows.py) 接入的适配器已运行在独立副本 `bundles/<sha256>/codex-mobile-gateway.exe` 中，而桌面网关本体从安装目录运行；服务端接收命名管道连接时调用 [local_service.py](../../../../bridge/platforms/windows/local_service.py) 的 `require_peer(conn, server=True)`，其严格比对 `peer['image'] == identity(os.getpid())['image']`，直接拒绝安装目录网关连接命名管道，导致 `wait_ready()` 35 秒超时并把 `preparation.json` 卡在 `pending`。
2. **`repair_ordinary_launch()` 与 `launchRegistration` 仅对 macOS 生效**：[desktop_runtime.py](../../../../bridge/clients/codex/desktop_runtime.py) 与 [accounts.py](../../../../bridge/features/accounts/accounts.py) 将后台 30 秒普通启动修复、状态上报以及停机时的 `wait_stopped()` 限制在 `darwin`，Windows 缺失 `HKCU\Environment\CODEX_CLI_PATH`、旧哈希分派器或 `takeover.json` 时无法自动补齐。
3. **Store MSIX 升级路径与缓存 CLI 路径精确字符串失配**：MSIX 安装更新包路径后，或网关从下载缓存 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` 与安装包内置 `resources/codex.exe` 之间切换 CLI 时，`repair_ordinary_launch()` 和 `connect()` 仍做严格路径等值比对，触发 `DesktopRuntimeOutdated` 或 `Shared runtime owner mismatch`。
4. **`ordinary_run` 未同步 `settings.json['command']` 与 `enable_ordinary_launch` 未重发布新 bundle**：适配器切换到新版本 bundle 后仅重写了 `launcher` 未更新 `command`，且 Windows 的 `enable_ordinary_launch()` 没有像 macOS 那样在冻结模式下调用 `_runtime_command(home)`，导致后续启动被 `_windows_runtime_command()` 判定参数不一致。
5. **幂等性写盘缺失**：`codex_launch.install()` 与 `_record_environment()` 每次检查均重复写盘或重发 `WM_SETTINGCHANGE` 广播。

## Decision

- **同系列网关命名管道互认**：在 [local_service.py](../../../../bridge/platforms/windows/local_service.py) 新增 `_same_gateway_family()`；当两端均为 `codex-mobile-gateway.exe` 时允许跨目录互连（同用户 SID、同交互桌面会话、私有管道 DACL、64 位十六进制 `controlToken`/`token` 及 `expected` 进程代次核验均完整保留，拒绝任何其他可执行映像）。
- **Windows 普通启动后台自愈与幂等写盘**：
  - [desktop_runtime.py](../../../../bridge/clients/codex/desktop_runtime.py) 的 `repair_ordinary_launch()` 开放至 `('darwin', 'win32')`；[accounts.py](../../../../bridge/features/accounts/accounts.py) 的 `desktop_runtime_status()`、`prepare_desktop_runtime()` 与 `_initialize_desktop_runtime()` 同步对 Windows 启用独立登记修复和 `launchRegistration` 状态持久化，`wait_stopped()` 同步纳入 `win32`。
  - Windows `enable_ordinary_launch()` 在冻结环境下调用 `_runtime_command(home)` 发布最新 `bundles/<digest>/` 命令、仅当环境变量变化时调用 `codex_launch.set_environment()`；[codex_launch.py](../../../../bridge/platforms/windows/codex_launch.py) 的 `install()` 与 `_record_environment()` 仅在内容变更时原子写盘。
  - [desktop_runtime_windows.py](../../../../bridge/clients/codex/desktop_runtime_windows.py) 的 `ordinary_run()` 在更新 `launcher` 时同步更新 `command`。
- **同 AUMID MSIX 与缓存/内置原生 CLI 匹配**：在 [desktop_runtime.py](../../../../bridge/clients/codex/desktop_runtime.py) 新增 `_application_matches()` 与 `_cli_matches()`。当 Windows App 规范路径变化但已登记同 `applicationUserModelId` 时通过 `codex_launch.selected_application()` 识别；当 `value['cli']` 与当前解析的 `cli` 均为同应用内置 `codex.exe` 或 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` 时在 `connect()` 与 `repair_ordinary_launch()` 中视为一致，遇到第三方目录立即拒绝。

## Alternatives considered

- **通过额外启动一个网关安装目录代理把 `active.json` 中的适配器身份改写为安装路径**：违反适配器由 `ChatGPT.exe` / `codex-launcher.exe` 唯一持有的进程祖先契约，且会在桌面更新替换安装目录时再次造成文件锁定。
- **在 `require_peer()` 直接去掉映像路径检查，只保留 SID 和 Session 检查**：会把同一用户会话下的任意脚本（如 `python.exe`、`powershell.exe`）放行到命名管道连接层；限定为双方均为 `codex-mobile-gateway.exe` 既支持多版本 `bundles/<digest>/` 又保持映像白名单收敛。

## Consequences

- **收益**：Windows 上从独立副本启动的 Codex 适配器可被安装目录网关正常握手并长时复用，不再因升级目录分离、`pending` 回执卡死、MSIX 更新或官方下载新版 `codex.exe` 缓存而频繁要求重启 Codex；任务未知时也可在后台独立修复普通启动登记。
- **边界**：对首次过渡前仍从旧安装目录运行旧版本代码启动的 Codex 进程，需用户或初始化流程完成最后一次切换重开后，此后长驻连接即可持续复用并跨越后续网关升级。

## Testing

- 通过 `tests/test_local_rpc.py`、`tests/test_codex_windows_ordinary_launch.py`、`tests/test_codex_ordinary_launch.py`、`tests/test_codex_runtime_bundle.py`、`tests/test_codex_desktop_runtime.py`、`tests/test_hosted_desktop.py`、`tests/test_desktop_runtime_accounts.py`、`tests/test_accounts.py` 与 `tests/test_updater.py` 全部单元测试。
- 通过 `scripts/check-boundaries.py` 与 `verify-agent-note-format.ts`，并重新构建冻结网关 `dist/gateway/codex-mobile-gateway.exe` 完成离线 `snapshot` 冒烟校验。
