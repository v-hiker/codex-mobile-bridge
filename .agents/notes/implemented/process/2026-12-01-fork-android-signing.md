# Agent Note: v-hiker Android 安装与更新身份

Status: implemented

## Problem

fork 仓库（`v-hiker/codex-mobile-bridge`）需要独立的 Android 应用标识、桌面显示名称与可升级更新源，避免与上游安装包冲突并保证 CI 与本机恢复签名的证书一致性。

## Decision

- 独立构建使用 `--fork`（对应 CI 工作流 `fork-android.yml`），应用标识为 `io.github.vhiker.codexbridge`，桌面名称为 `Codex Bridge (v-hiker)`。
- 应用与上游版各自保存配对和草稿，首次安装时需添加电脑。Android 实现类继续使用原 Java 包，文件分享 authority 和 UU 回调跟随各自的安装包名。
- fork 的手机更新源为 `v-hiker/codex-mobile-bridge`。Actions 中的 APK 可用于手动安装；后续通过应用内更新分发时，需发布带同名 APK 资产的新版本，并提高产品版本与 Android `versionCode`，沿用本应用标识和签名证书。
- GitHub Actions 的 `android-signing` 环境仅允许 `main`，保存 `ANDROID_KEYSTORE_BASE64` 和 `ANDROID_KEYSTORE_PASSWORD`。构建逐包核验签名、证书 SHA-256、包名和版本。当前证书 SHA-256 为 `97fc6fe2bdf3b6fb1b39f813fcde0b053ac6329a992dcafe7fb7da334d8dc76c`。
- 本机恢复私钥与加密口令副本备份在项目根目录被 `.gitignore` 排除的 `.local/signing/`（严禁提交至 Git 仓库）。

## Alternatives considered

- 沿用上游包名与测试密钥：会与上游官方版安装覆盖冲突，且无法通过 GitHub Release 独立分发和校验 fork 应用更新。

## Consequences

- fork Android APK 可与上游版共存安装，独立指向 `v-hiker/codex-mobile-bridge` 接收更新，并由 CI 签名环境与本机 `.local/signing/` 双重保障可恢复性。
