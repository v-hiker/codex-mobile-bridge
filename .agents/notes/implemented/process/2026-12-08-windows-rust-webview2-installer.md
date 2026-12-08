# Agent Note: Windows 安装器迁移至原生单文件 Rust + WebView2 实现

Status: implemented

## Problem

原基于 **Inno Setup 6** 的 Windows 安装程序（现已归档于 [2026-12-07-windows-inno-setup-6](../../archived/process/2026-12-07-windows-inno-setup-6.md)）在 Windows 11 Build 26300 上存在无法通过常规图标或窗口 API 修复的系统缺陷：

1. **运行时 `.tmp` 包装导致任务栏空白文档图标**：Inno Setup 6 `SetupLdr.dpr` 在释放后以 `%TEMP%\is-XXXXX.tmp\...-Setup.tmp` 进程启动向导窗体；Windows Shell `SHGetFileInfoW` 对相同 PE 字节的 `.exe` 返回自定义图标索引（`iIcon=50`），而对无 `HKCR\.tmp` 关联的 `.tmp` 进程返回 `iIcon=0`（空白白纸角文档图标），即使替换标准 BMP/DIB 多帧 ICO 并在向导窗口调用 `WM_SETICON` 仍无法改变任务栏分组图标。
2. **第三方向导视觉与构建链割裂**：桌面控制端已经迁移至原生 Rust + Edge WebView2（见 [2026-12-08-windows-tauri-v2-desktop-shell](../feature/2026-12-08-windows-tauri-v2-desktop-shell.md)），继续在打包链中保留独立的 Inno Setup 6（`ISCC.exe`）Pascal 向导既增加了视觉断层，也让 CI 与本机依赖第三方 Pascal 编译器。

## Decision

在 `desktop-installer/` 新增基于 **原生单文件 Rust + Edge WebView2（`tao` + `wry`）** 的自解压安装器与同源卸载器，替代 Inno Setup 6 作为 Windows 唯一 `Setup.exe` 产物生成器，并移除原 `desktop/inno/` 脚本与向导位图：

- **双模式单文件结构与载荷格式**：
  - [build-windows-installer.cjs](../../../../scripts/build-windows-installer.cjs) 编译 `desktop-installer/` Release 存根后，将 `win-unpacked/` 按字典序打包为单段 solid gzip 流（魔数 `CMBPKG1\0`），并追加 64 字节 `CMBINST1` 页脚（含 `payload_offset`、`payload_len`、`payload_sha256` 与 `unpacked_bytes`）。
  - 同一个二进制文件带 `CMBINST1` 页脚时作为**安装器**运行（SHA-256 完整性校验与防路径穿越检查由 [payload.rs](../../../../desktop-installer/src/payload.rs) 负责）；安装阶段将自身 `[0..payload_offset]` 的纯净 PE 存根（仅 `1.23 MiB`）写入 `<InstallDir>\Uninstall Codex Mobile Bridge.exe` 并记录 `resources\installer\install-manifest.json`，不带载荷页脚启动时自动作为**卸载器**运行，从而直接兼容 [updates/gateway.py](../../../../bridge/features/updates/gateway.py) 对 `Uninstall *.exe` 的保留与 `DisplayVersion` 同步机制。
- **双工具链零外置 `WebView2Loader.dll` 静态化加载**：
  - 在 `x86_64-pc-windows-msvc` 下由 `webview2-com-sys` 自动静态链接 `WebView2LoaderStatic.lib`。
  - 在 `x86_64-pc-windows-gnu` 下，[wv2_loader.rs](../../../../desktop-installer/src/wv2_loader.rs) 在本 crate 内完整提供 5 个 WebView2 C ABI 函数及其 `__imp_*` 函数指针符号（直接扫描注册表 `EdgeUpdate\Clients` 并兼容版本号字符串 `pv` 与磁盘子目录 `a.b.c.d\EBWebView\x64\EmbeddedBrowserWebView.dll` 不一致的场景，动态加载系统 Edge WebView2 运行时），并在 [build-windows-installer.cjs](../../../../scripts/build-windows-installer.cjs) 中检查存根 PE 导入表，确保 `Setup.exe` 仅依赖 Windows 系统 DLL，实现真正的单文件零依赖分发。
- **Windows Shell 图标、HiDPI 与设计语言统一**：
  - [build.rs](../../../../desktop-installer/build.rs) 将标准多帧 [icon.ico](../../../../desktop/assets/icon.ico) 编入 `#1` 资源，清单声明 `PerMonitorV2`、`level="asInvoker"` 与 `longPathAware`；[main.rs](../../../../desktop-installer/src/main.rs) 在窗体构建前绑定独立 `AppUserModelID`（`io.github.try2love.codexmobilebridge.installer`），加载资源 `#1` 同时设置窗口图标与任务栏图标，并以独立临时 `%TEMP%\cmb-installer-wv2-<pid>` 退出即清理，避免污染安装目录或原运行目录。
  - [ui/index.html](../../../../desktop-installer/ui/index.html) 对齐 [tokens.css](../../../../desktop/shared/tokens.css) 与 Apple HIG 质感，支持系统浅色/深色主题、`中文 / EN` 实时切换、升级/全新安装自动识别、非可写路径 UAC 权限徽标按需重拉起、`tabular-nums` 精确进度条、桌面/开始菜单快捷方式开关以及内嵌 `nsis-stop-instances.ps1` 宿主锁定确认卡片。
- **无缝兼容静默参数、停机顺序与卸载安全边界**：
  - 支持 `/VERYSILENT`、`/SILENT`、`--silent`、`/DIR=<path>`、`/CURRENTUSER`、`/ALLUSERS`、`/NOICONS`、`--no-system-registration`（隔离测试专用）等命令行参数；无头静默模式不初始化 WebView2，静默卸载永不触碰用户数据。
  - [win.rs](../../../../desktop-installer/src/win.rs) 通过内置 [nsis-stop-instances.ps1](../../../../desktop/nsis-stop-instances.ps1)（映射退出码 `20/21/22`）安全处理 Codex Desktop / ZCode 进程占用；探测既有安装时同时枚举 `HKCU`、`HKLM` 与 `WOW6432Node` 的 Uninstall 子键（显式兼容 Inno Setup `AppId={{GUID}}` 产生的双右括号 `}}_is1` 键名与 `Inno Setup: App Path`），优先命中磁盘上存在主程序 `Codex Mobile Bridge.exe` 的路径并继承其 `AllUsers`/`CurrentUser` 作用域；使用 COM `IShellLinkW` + `IPropertyStore` 为开始菜单与桌面快捷方式写入 `io.github.try2love.codexmobilebridge` 后调用 `SHChangeNotify(SHCNE_ASSOCCHANGED)` 立即刷新 Shell；覆盖安装后清理同目录遗留 `unins000.*` 与旧 Inno（含 `}}_is1`）/NSIS 注册表项；交互卸载可选清理 `%APPDATA%\codex-mobile-bridge-desktop` 时延续全量安全校验（拒绝存在 `gateway/gateway-control.json`、`FILE_ATTRIBUTE_REPARSE_POINT` 或 `claude-accounts`，且永不触碰 `%APPDATA%\Codex`），最后通过 `%TEMP%` 自删除 `.cmd` 脚本完成自清理。

## Alternatives considered

- **继续排查并二开重编译 Inno Setup `SetupLdr.dpr` 以 `.exe` 运行向导**：需要自行维护 Delphi / Inno Setup 编译器定制分支，引入非标准安全与签名审计风险，且界面仍受限于传统 Win32/Delphi 控件与固定排版。
- **使用 NSIS 3.x 或 WiX / MSI Toolset**：NSIS 同样面临传统 DPI 渲染发虚与透明重绘闪烁问题（已在上一轮淘汰）；WiX / MSI 在自定义安全停机（Codex/ZCode 宿主检测）、每用户与每机器目录切换及现代交互式进度反馈上实现复杂、包体与定制成本高。

## Consequences

- **收益**：
  - `Setup.exe` 直接以 `.exe` 原生进程运行，彻底根除 Windows 11 Build 26300 任务栏空白文档图标；PE 导入表仅含系统 DLL，`SHGetFileInfoW` 自定义图标索引校验正常（`iIcon=50`）。
  - 消除构建与 CI 对 `ISCC.exe`（`choco install innosetup`）的依赖，与 `desktop-tauri/` 统一全 Rust 构建栈；安装器与桌面端视觉体验保持一致。
  - 纯净存根仅 `1.23 MiB`（1,290,240 字节），`Setup.exe` 与卸载器共享同一实现，应用内 ZIP 热更新保留机制完全复用。
- **代价**：
  - 安装包打包与校验需在具备 Rust 工具链的 Windows 环境完成；依赖目标机器具备系统自带或已安装的 Edge WebView2 Runtime（不可用时向导弹窗提示并保持静默参数可无 WebView2 独立运行）。
  - GNU 工具链下通过显式实现 WebView2 C ABI 与 `__imp_*` 符号指针绕开 `WebView2Loader.dll` 导入，后续升级 `webview2-com-sys` 需核对导出函数签名是否新增。

## Testing

- Rust 单元测试：`desktop-installer/` 下 `cargo test -- --nocapture` 零告警通过 `11/11`（涵盖 `CMBINST1`/`CMBPKG1` 打包解包校验、路径穿越拒绝、目录规范化、安全数据目录守卫、`CompareBrowserVersions`、本地 WebView2 运行时发现及无头 `CreateCoreWebView2EnvironmentWithOptions`）。
- 完整构建与 PE 审计：`node scripts/build-windows-tauri.cjs` 与 `scripts/build-windows-installer.cjs` 构建 `Codex-Mobile-Bridge-2.2.3-preview.3-Windows-x64-Setup.exe`（`56.70 MiB`）成功，PE 导入表 29 项全为系统 DLL，`PerMonitorV2`/`asInvoker`/`CMBINST1` 与 `SHGetFileInfoW`（`iIcon=50`）核验通过。
- 隔离端到端静默安装与卸载验证：以 `/VERYSILENT ... --no-system-registration /DIR=.tmp\installer-e2e-test` 安装全部 `808` 个文件并逐一比对 SHA-256、`install-manifest.json` 与去载荷 `Uninstall Codex Mobile Bridge.exe`（`1.23 MiB`），随后运行 `--uninstall --silent --no-system-registration` 完成全文件及自删除目录清空。
- 仓库回归与边界测试：`node --test tests/uninstaller-scope.test.cjs tests/nsis-stop-instances.test.cjs` 通过 `7/7`；`tests/test_updater.py` 通过 `35` 项（Windows 跳过 5 项 POSIX 用例）；`scripts/check-boundaries.py` 通过；`verify-notes` 三项检查脚本全部通过。
