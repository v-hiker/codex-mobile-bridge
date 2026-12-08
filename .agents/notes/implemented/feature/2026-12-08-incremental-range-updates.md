# Agent Note: 应用内 HTTP Range 文件级增量更新

Status: implemented

## Problem

Windows 与 macOS 桌面控制端的应用内热更新包（如 `Codex-Mobile-Bridge-<version>-Windows-x64.zip`，当前约 `55.28 MiB` / 解压 `132.23 MiB`）每次更新都要完整下载整个 `.zip` 归档，再全量校验与解包。但实际结构统计显示，约 `80%` 以上的体积由极少变动的运行时二进制（`cloudflared.exe` `52.80 MiB`、Python 运行时与 `cryptography`/`libcrypto`/`bridge-vnt.exe`/ConPTY `49.20 MiB`、静态资源库等）构成，在弱网或镜像通道下造成大量重复带宽浪费。

## Decision

在不改变原有便携 `.zip` 分发契约、不维护版本两两差分补丁矩阵的前提下，新增**基于 Ed25519 签名清单的 HTTP Range 文件级增量更新**：

- **签名增量清单生成与发布接入**：
  - 新增 [build-delta-manifest.cjs](../../../../scripts/build-delta-manifest.cjs)，直接解析已打包 `.zip` 的 Central Directory 与 Local File Header（精确计算各条目在归档中的压缩数据切片 `[offset, offset + compSize)`、解压方式 `method` 与未压缩内容 `sha256`），校验路径安全性与大小写唯一性后输出 `<zip>.delta.json.gz`（808 个条目仅 `45.3 KiB`）。
  - [sign-fork-update.cjs](../../../../scripts/sign-fork-update.cjs) 与 [sign-update.cjs](../../../../scripts/sign-update.cjs) 对真实 `.zip` 资产同步生成 `.delta.json.gz`，并将 `{ name, size, sha256 }` 写入已签名 `bridge-update.json` 的 `assets[key].delta`；非真实 ZIP 的测试夹具则自动跳过，保持旧测试完全兼容。
  - [.github/workflows/windows-build.yml](../../../../.github/workflows/windows-build.yml) 同步上传并随 Release 发布 `*.delta.json.gz`；[release-assets.cjs](../../../../scripts/release-assets.cjs) 保持 16 项发布资产强校验集合不变，增量元文件作为可选加速附件随 `bridge-update.json` 签名认证。
- **双端（Windows Tauri & Electron/macOS）Range 合并拼装与自动回退**：
  - Tauri [delta.rs](../../../../desktop-tauri/src/delta.rs) / [updater.rs](../../../../desktop-tauri/src/updater.rs) 与 Electron [updater.cjs](../../../../desktop/features/updates/updater.cjs) 在应用内直接 ZIP 升级且本地不存在整包缓存时：
    1. 下载 `.delta.json.gz` 并严格校验签名清单中的 `size` 与 `sha256`；
    2. 对比当前已安装目录的常规文件（校验非符号链接、精确文件大小与 SHA-256），仅将发生变更/新增的文件压缩区间按 `offset` 排序合并（最大间隔 `64 KiB`、单批上限 `8 MiB`）；
    3. 若本地复用率达标（复用字节 > 0 且预计拉取量 < 整包 `85%`），通过官方源与镜像源 `Range: bytes=start-end` 拉取分片，**强制校验 HTTP `206 Partial Content` 与 `Content-Range` 边界**，流式复制并二次校验本地复用文件哈希，解压变更条目并逐个校验 `sha256` 到独立暂存目录 `delta-*`；
    4. 若目标代理不支持 `206 Range`、复用率不足或任一校验失败，立即清理 `delta-*` 暂存目录并**无缝静默回退到原有完整 `.zip` 下载**。
  - 桌面控制台 [renderer.js](../../../../desktop/shell/renderer.js) 与 [i18n-en.js](../../../../web/shared/i18n-en.js) 支持 `incremental` 状态渲染（实时显示增量下载进度、复用文件数及节省体积）。
- **独立安全复核的 Python 事务准备器**：
  - [updates/gateway.py](../../../../bridge/features/updates/gateway.py) 新增 `extract_delta_staged()` 与 `prepare()` 的 `stagedDir` 分支，在独立助手进程中重新校验 `deltaManifest` 的 SHA-256、`schema == 1`、`archiveSha256`、路径合法性、符号链接逃逸，并扫描拒绝对方夹带的未声明额外文件，随后按清单逐文件复制并重算 `sha256` 进入 `.cmb-update-*` 事务目录，继续复用既有的停机备份、原位替换与失败回滚机制。

## Alternatives considered

- **预生成相邻版本二进制差分包（`zstd --patch-from` / `bsdiff`）**：可将可执行文件变化本身进一步压缩到数 MiB，但每次发版都必须维护“历史基线 → 新版”多版本补丁矩阵，跳版本升级仍要回退全量且显著抬高 CI 复杂度与存储管理成本；HTTP Range 文件级增量基于标准 `.zip` 即可对任意跨度版本生效。
- **拆分多个独立运行时与业务子包**：需要修改安装目录布局、热更新事务格式与历史兼容，无法像单 `.zip` + Range 方案一样天然兼容老客户端与手工便携包分发。

## Consequences

- **收益**：
  - 仅依赖原有 `.zip` 分发产物加一份 ~`45 KiB` 的 `.delta.json.gz` 清单，即可在跨任意版本更新时跳过未变动运行时文件，小版本应用内更新理论节省约 `70%~85%+` 流量；
  - 全部复用文件与远程分片均受 `bridge-update.json` 内 Ed25519 签名的双层 SHA-256（`.delta.json.gz` + 每文件哈希）保护，且失败无感回退整包下载，不影响更新可靠性。
- **代价**：
  - 每次发版需随 `bridge-update.json` 额外上传各个 `.zip` 平台对应的 `.delta.json.gz`（约 `45 KiB`/平台）；仅使用桌面壳代码小幅改动而网关 EXE/Tauri EXE 本身变大文件完全重构时仍会按单个二进制文件整块拉取（约 `8~9 MiB`）。

## Testing

- Python `unittest`（[test_updater.py](../../../../tests/test_updater.py) `DeltaStagingTests`）：验证 `extract_delta_staged` 正常多文件复核、篡改清单哈希拒绝、篡改暂存文件拒绝、夹带未声明文件拒绝与 `../` 路径穿越拒绝，全套 `38` 项通过（Windows 跳过 5 项 POSIX 用例）。
- Rust `cargo test`（[desktop-tauri/src/delta.rs](../../../../desktop-tauri/src/delta.rs)）：验证 `coalesce_batches` 合并阈值与本地 `TcpListener` HTTP `206` Range 真实端到端增量拉取，`16/16` 零告警通过。
- Node 测试（[delta-update.test.cjs](../../../../tests/delta-update.test.cjs)、[sign-fork-update.test.cjs](../../../../tests/sign-fork-update.test.cjs) 等）：验证标准 ZIP 头部解析签名、`Updater.install()` 复用 1.5 MiB 大文件经单次 `206` Range 拉取 `<5%` 流量完成拼装、以及遇 HTTP `200` / 篡改分片无缝回退整包下载。
- 实机压缩包实测：`build-delta-manifest.cjs` 对 808 个条目的 `Codex-Mobile-Bridge-2.2.3-preview.3-Windows-x64.zip` 输出 `.delta.json.gz` 共 `46,368` B（`45.3 KiB`）。
