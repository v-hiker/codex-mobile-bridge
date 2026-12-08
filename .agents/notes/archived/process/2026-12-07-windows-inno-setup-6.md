# Agent Note: Windows 安装器从 NSIS 切换至 Inno Setup 6

Status: implemented
Archived: 2026-12-08

## Problem

原 Windows 安装包依赖 `electron-builder` 内置的 NSIS 3.04 与自定义脚本 [installer.nsh](../../../../desktop/installer.nsh) 实现：

1. **高 DPI 渲染发虚与控件排版冲突**：NSIS 3.04 默认固定 `MS Shell Dlg`（8pt）对话框模板与旧版 Win32 目录选择树，在高分屏缩放下文字发虚，且动态进度页透明标签极易在重绘时发生文字重叠与按钮截断。
2. **自定义非标交互维护成本高**：为了补齐 `PerMonitorV2`、现代字体、`IFileOpenDialog` 现代文件夹选择框以及旧实例退出提示，需要在 NSIS 脚本里手写大量 `System::Call` COM/Win32 API 偏移量逻辑。

## Decision

保留 `electron-builder --win zip --x64 --publish never` 负责前置载荷校验、`finalize-desktop-package.cjs` 与便携 `.zip` 构建，并将 `Setup.exe` 安装器构建切换为开源标准工具 **Inno Setup 6**（与 VS Code 安装器同源方案）：

- **现代高分安装脚本与原生双模式**：新增 [installer.iss](../../../../desktop/inno/installer.iss) 与 [ChineseSimplified.isl](../../../../desktop/inno/ChineseSimplified.isl)（UTF-8 BOM，显式配置 `Microsoft YaHei UI`、`WizardStyle=modern`、`WizardImageFile` 2× 侧边图与 `WizardSmallImageFile` 110×110 头图），内置支持单用户安装 / `PrivilegesRequiredOverridesAllowed=dialog commandline` 双模式、现代 `IFileOpenDialog` 目录选择框，并为开始菜单与桌面快捷方式写入 `AppUserModelID: "io.github.try2love.codexmobilebridge"`。同时保持 [icon.ico](../../../../desktop/assets/icon.ico) 与 [icon-dark.ico](../../../../desktop/assets/icon-dark.ico) 符合标准 Windows ICO 布局（`16~128` 像素帧采用未压缩 32 位 BMP/DIB，仅 `256×256` 使用 PNG），并在 `InitializeWizard` 中通过 `LoadImageW` + `WM_SETICON` 显式为向导窗口设置 `ICON_BIG` / `ICON_SMALL`（`DeinitializeSetup` 释放句柄），避免 Windows 11 任务栏因运行时 `.tmp` 进程回退为空白文档图标。
- **复用并加固运行中实例停止流程**：安装与卸载前通过 [nsis-stop-instances.ps1](../../../../desktop/nsis-stop-instances.ps1)（由 [finalize-desktop-package.cjs](../../../../scripts/finalize-desktop-package.cjs) 随安装包复制至 `resources/installer/stop-instances.ps1`）检测锁定目标安装目录的进程；支持 `-Mode auto` 与 `-ExitCodeFile` 在单次 PowerShell 启动内完成探测并自动停止非宿主锁定进程（检测到 Codex Desktop / ZCode 宿主占用时返回特定退出码交由安装向导弹窗确认），前端向导通过 `CreateOutputMarqueeProgressPage`、`HasInstalledExecutables` 快速跳过无旧安装路径及 `ewNoWait` + `WinSleep(50)` 循环持续驱动动画，避免 `wpPreparing` 空白等待；Bridge / 网关进程自动按安全顺序停止，宿主占用则显式弹窗确认后一并停止。
- **平滑迁移旧版 NSIS 用户并保持卸载边界**：
  - 使用原 `APP_GUID`（`{36883bea-4af2-555e-ace9-54ede116018b}`）作为 `AppId`，安装前通过 `GetDefaultInstallDir` 自动读取旧版 NSIS 写入 `HKCU`/`HKLM` 的 `InstallLocation`（保持原有自定义安装目录如 `D:\Programs\Codex Mobile Bridge` 不变）；同时显式设置 `DisableDirPage=no` 配合 `UsePreviousAppDir=yes`，确保覆盖/重复安装时始终展示并允许调整已预填的「选择目标位置」页面；安装完成后清理同目录遗留的 `Uninstall Codex Mobile Bridge.exe` 及旧版 NSIS 卸载注册表项，避免系统“已安装的应用”出现重复条目。
  - [updates/gateway.py](../../../../bridge/features/updates/gateway.py) 与 [test_updater.py](../../../../tests/test_updater.py) 同步保留 `unins*.exe` / `unins*.dat` / `unins*.msg` 并兼容更新 `{GUID}_is1` 的 `DisplayVersion`，确保应用内 ZIP 覆盖更新不丢失卸载器。
  - 交互卸载可选清理本地数据时，仅在非静默卸载、不存在 `gateway\gateway-control.json` 且递归 `GetFileAttributesW` 校验无重解析点（`$00000400`）与 `claude-accounts` 时才删除 `%APPDATA%\codex-mobile-bridge-desktop`，绝不触碰 `%APPDATA%\Codex`。
- **构建与验收脚本衔接**：新增 [build-windows-installer.cjs](../../../../scripts/build-windows-installer.cjs)（通过 `package.json` `build:windows` 在 ZIP 构建完成后自动调用 `ISCC.exe` 输出 `Codex-Mobile-Bridge-<version>-Windows-x64-Setup.exe`），并更新 [verify-windows-install.py](../../../../scripts/verify-windows-install.py)、[smoke-published-upgrade.cjs](../../../../scripts/smoke-published-upgrade.cjs) 与 CI 工作流（支持识别 Inno Setup `/VERYSILENT /DIR=` 与历史 NSIS `/S /D=` 基线）。

## Alternatives considered

- **继续在 NSIS 3.04 上手写高 DPI 布局、透明重绘规避与原生 COM 文件夹对话框**：能够继续复用 `electron-builder` 单一步骤生成 `Setup.exe`，但仍无法消除 NSIS 字体度量与布局限制，且后续维护难度远高于标准 Inno Setup 6 脚本，已正式弃用并移除 `desktop/installer.nsh`。
- **采用 MSI / WiX Toolset**：需要额外引入 .NET / WiX 工具链且交互式自定义停机流程与非提权双模式不如 Inno Setup 6 简洁。

## Consequences

- **收益**：安装向导高分清晰、语言完备、原生系统目录选择器、内置单用户/管理员切换与标准 VS Code 风格流程；安装产物命名仍保持 `Codex-Mobile-Bridge-<version>-Windows-x64-Setup.exe` 与 `.zip`，与既有更新清单完全兼容。
- **代价**：Windows 打包依赖本机或 CI 中的 Inno Setup 6（`ISCC.exe`）；`build-windows-installer.cjs` 与 CI 工作流已提供自动定位与按需安装兜底。

## Testing

- 通过 `npm run build:windows` 完成端到端打包（ZIP + Inno Setup 6 `Setup.exe` 无报错构建），并验证生成安装包包含 `PerMonitorV2` 与 `Inno Setup Setup Data` 标识。
- 通过 `node --test tests/uninstaller-scope.test.cjs tests/nsis-stop-instances.test.cjs`、`python -B -m unittest tests/test_updater.py -v`、`python -B scripts/check-boundaries.py` 与 `npm run verify-notes`。
