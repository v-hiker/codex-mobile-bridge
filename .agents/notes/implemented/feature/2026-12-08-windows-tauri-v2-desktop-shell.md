# Agent Note: Windows 桌面壳迁移至 Tauri v2（Rust + Edge WebView2）

Status: implemented

## Problem

原 Windows 桌面控制端基于 Electron 44（Chromium + Node.js）封装：

1. **包体与内存冗余**：桌面端全部 UI 已经在前端页面（`desktop/` 与 `web/`）及独立 Python 网关（`codex-mobile-gateway.exe`）中完成，但携带 Chromium 导致单壳可执行文件达 `234.37 MiB`、便携 `.zip` 达 `186.28 MiB`、Inno Setup 6 安装包达 `141.49 MiB`，常驻托盘与开关面板成本高。
2. **双系统维护边界**：macOS / Linux 仍依赖 `desktop/main.cjs` 既有实现，需要一种仅替换 Windows 桌面容器层、零改动复用第 3 阶段重设前端界面与第 1 阶段 Inno Setup 6 安装器的方案，同时保持应用内 ZIP 热更新及旧版数据目录无缝继承。

## Decision

在 `desktop-tauri/` 新增基于 **Tauri v2**（Rust + Windows 系统 WebView2）的原生 Windows 桌面壳，并在前端构建期注入统一桥接层：

- **100% 复用现有前端与网关契约**：
  - [stage-tauri-frontend.cjs](../../../../scripts/stage-tauri-frontend.cjs) 仅把 `desktop/`（跳过 `.cjs` 与 `inno/`）与 `package.json` `build.files` 中声明的 `web/` 资源复制到 `.gitignore` 忽略的 `desktop-tauri/dist-frontend/`，并**仅在暂存副本中**将 `desktop/index.html` 的 `connect-src 'none'` 放宽为 `connect-src ipc: http://ipc.localhost`，不修改源码文件。
  - 通过 `WebviewWindowBuilder::initialization_script` 注入 [bridge-shim.js](../../../../desktop-tauri/bridge-shim.js)，完整提供与 [preload.cjs](../../../../desktop/preload.cjs) 一致的 42 个 `window.bridgeDesktop.*` 方法与 `onEvents` 订阅通道，经单一白名单命令 `bridge_invoke` 路由到 [ipc.rs](../../../../desktop-tauri/src/ipc.rs)（涵盖 `bridge:copy-logs`、网关生命周期、Ed25519 签名校验更新器、Cloudflare/Tailscale 隧道、QR 码生成与系统托盘联动）。
- **延续既有安装器、热更新布局与用户目录**：
  - [stage-tauri-frontend.cjs](../../../../scripts/stage-tauri-frontend.cjs) 跳过 `.cjs` 与废弃文件后，[build-windows-tauri.cjs](../../../../scripts/build-windows-tauri.cjs) 构建 `codex-mobile-bridge.exe` 后（在 GNU 工具链下同目录分发 `WebView2Loader.dll`，在 MSVC 工具链下静态链接并经 PE 导入表校验跳过外置 DLL），将之与 `Codex Mobile Bridge.exe`、`resources/gateway`、`resources/update-version.json`、`resources/installer/stop-instances.ps1` 默认组装进 `dist/desktop/win-unpacked/`（可通过 `CMB_WIN_OUTPUT_DIR` 覆盖），经 Python `zipfile` 生成严格 `/` 路径的便携 `.zip`，并调用 [build-windows-installer.cjs](../../../../scripts/build-windows-installer.cjs) 生成[原生单文件 Rust + WebView2 安装包](../process/2026-12-08-windows-rust-webview2-installer.md)。
  - [state.rs](../../../../desktop-tauri/src/state.rs) 与 [main.rs](../../../../desktop-tauri/src/main.rs) 将默认 `user_data_dir` 统一解析为 `%APPDATA%\codex-mobile-bridge-desktop`（优先响应 `CMB_DATA_DIR` 隔离环境变量），并将 Win32 单实例互斥量与唤醒命名管道按 `sha256(user_data_dir)` 隔离，确保从 Electron 升级的用户无缝保留 `bridge-location.json`、`language.json`、`skipped-update.json` 与 `gateway/`。
- **保留跨平台与回退入口**：`desktop/main.cjs` 保持原样继续服务 macOS / Linux，[package.json](../../../../package.json) 的 `build:windows` 默认指向 `build-windows-tauri.cjs`，同时保留 `build:windows:electron` 作为对照与回退脚本。

## Alternatives considered

- **继续在 Windows 上裁剪 Electron（如移除部分 locale）**：仍必须携带完整的 Chromium 与 Node 运行时，安装包体积仍在 `140 MiB` 量级，无法根本消除常驻壳内存与体积开销。
- **使用 Go + WebView2 / Win32 原生重写整个前端界面**：需要重写 `desktop/` 与 `web/` 的全部前端页面与交互状态机，维护双份 UI 成本不可接受；Tauri v2 则直接复用已有前端资源并复用第 3 阶段统一界面工作成果。

## Consequences

- **收益**：
  - 体积显著下降：Shell EXE 从 `234.37 MiB` 降至 `7.94 MiB`（另含 `WebView2Loader.dll` `0.15 MiB`），便携 `.zip` 从 `186.28 MiB` 降至 `55.24 MiB`，Inno Setup 6 `Setup.exe` 从 `141.49 MiB` 降至 `43.39 MiB`。
  - 常驻开销降低：`--login-startup` 托盘静默常驻态主进程实测 `WorkingSet` 仅 `16.27 MiB`（`PrivateMemorySize` `3.92 MiB`）。
  - 安全与升级保持完整：单实例锁、WebView2 导航白名单、Ed25519 + SHA-256 更新清单校验与 Python `updates/gateway.py` 解包布局全部保持兼容。
- **代价**：
  - Windows 本地或 CI 构建需要具备 Rust 工具链与 Inno Setup 6（本机实测 `x86_64-pc-windows-gnu` 工具链直接可用，无需额外安装 MSVC Build Tools）。
  - 桌面端新增 IPC 通道时，需同步维护 Electron（`main.cjs`/`preload.cjs`）与 Windows Tauri（`ipc.rs`/`bridge-shim.js`）。

## Testing

- Rust 单元测试：`cargo test` 在 `desktop-tauri/` 0 告警通过 14/14 项测试（涵盖更新公钥解码、版本与白名单校验、WebView 导航限制、云起源校验、二维码生成、Win32 虚拟网卡过滤等）。
- 构建与更新包验证：`node scripts/build-windows-tauri.cjs` 成功产出 EXE/ZIP/Setup；`bridge.features.updates.gateway.extract()` + `locations()` 验证通过。
- 隔离实机冒烟测试：`CMB_DATA_DIR=.tmp/tauri-smoke-data` 下 `--login-startup` 托盘常驻、双实例互斥（第二实例 0 退出）与 `WorkingSet=16.27 MiB` 实测通过。
- 回归与架构边界：`tests/desktop.test.cjs`、`tests/localization.test.cjs`、`tests/uninstaller-scope.test.cjs`、`tests/nsis-stop-instances.test.cjs` 与 `scripts/check-boundaries.py` 全部通过。
