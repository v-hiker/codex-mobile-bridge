# v-hiker Android 安装与更新身份

独立构建使用 `--fork`，应用标识为 `io.github.vhiker.codexbridge`，桌面名称为 `Codex Bridge (v-hiker)`。应用与上游版各自保存配对和草稿，首次安装时需添加电脑。Android 实现类继续使用原 Java 包，文件分享 authority 和 UU 回调跟随各自的安装包名。

fork 的手机更新源为 `v-hiker/codex-mobile-bridge`。Actions 中的 APK 可用于手动安装。后续通过应用内更新分发时，需发布带同名 APK 资产的新版本，并提高产品版本与 Android versionCode，沿用本应用标识和签名证书。

GitHub Actions 的 `android-signing` 环境仅允许 `main`，保存 `ANDROID_KEYSTORE_BASE64` 和 `ANDROID_KEYSTORE_PASSWORD`。构建逐包核验签名、证书 SHA-256、包名和版本。私钥恢复需另外保管加密的 PKCS#12 和可恢复的密码。当前证书 SHA-256 为 `97fc6fe2bdf3b6fb1b39f813fcde0b053ac6329a992dcafe7fb7da334d8dc76c`。
