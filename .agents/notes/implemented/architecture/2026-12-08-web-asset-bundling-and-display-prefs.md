# Agent Note: Web 核心资源整合、按需英文词典与跨域名展示偏好同步

Status: implemented

## Problem

在跨网络与移动端日常使用中存在三类叠加问题：

1. **外网 Tailscale 首屏等待久且跨域名重复下载**：
   - 原本的 `web/shared/i18n.js` 内嵌约 4,693 条英文字典（~332 KB 原始文本），中文界面每次首屏加载都必须下载、解析并持有该字典。
   - [web/index.html](../../../../web/index.html) 首屏仍同步请求二十余个独立 JS/CSS 模块；高 RTT（如 Tailscale 远端中继/直连）下并发与队头延迟显著。
   - 浏览器与移动端 WebView 的 HTTP 缓存与 `localStorage` 均按 Origin 严格隔离：在家通过局域网 `http://192.168.x.x:8787` 缓存过的静态资源，出门通过 Tailscale HTTPS 域名访问时会重新下载。
2. **「按项目」等列表展示偏好在端间与客户端间丢失**：
   - [desktop-sessions.js](../../../../web/features/clients/desktop-sessions.js) 中 DSH / Claude / Antigravity / ZCode 的 `listMode` 下拉从未持久化，刷新或切换即重置为「最近交互」。
   - Codex 仅在当前 Origin 的 `localStorage['list-mode']` 落盘，无法跨越局域网 / Tailscale / 云接入域名；且 Android [DisplayStorage.java](../../../../mobile/android/src/io/github/try2love/codexbridge/DisplayStorage.java) 白名单遗漏了 `list-mode` 同步项。

## Decision

在**不破坏既有公开资产 URL 白名单与既有测试脚本全局变量契约**的前提下分四层落地：

1. **按需拆分英文字典与打包核心资源**：
   - 将完整英文词典抽离为 [i18n-en.js](../../../../web/shared/i18n-en.js)（通过 `BridgeFeatures.load('i18n-en')` / `BridgeI18n.ensureEnglish()` 按需载入，并触发 `bridge-i18n-loaded` 事件）；精简后的 [i18n.js](../../../../web/shared/i18n.js) 在 Node 环境同步加载 `./i18n-en.js`，浏览器端仅当当前语言为英文（`bootstrap.js` 启动前判断或后续用户切换）时才下载 `/i18n-en.js`。
   - 在 [web/assets.json](../../../../web/assets.json) 与 [assets.py](../../../../bridge/api/assets.py) 中注册 `/i18n-en.js`、`/core-views.css` 与 `/core-runtime.js`，保留原有所有单个模块 URL 不变（保障既有测试与外部脚本引用兼容）；`assets._assembled` 对 JS 捆绑使用 `b'\n;\n'` 分隔符防止跨文件语法拼接冲突，对 CSS 保留 `b''` 原字节拼接。
   - [web/index.html](../../../../web/index.html) 保留 `/style.css`（`#bridge-shell-style`）、`/account.css`（启动测试 `css-once` 依赖）与 `/message-actions.js`（`#bridge-clipboard-script`），其余非惰性视图样式与非惰性核心运行时收拢为 `/core-views.css` 与 `/core-runtime.js`，使中文首屏代码/样式请求降为 10 次且 `/i18n-en.js` 请求数为 0。
   - 将 [client-navigation.js](../../../../web/features/clients/client-navigation.js) 与 `desktop-sessions.js` 中的客户端图标路径改为静态字面量映射 + `loading="lazy"` / `decoding="async"`，由 `assets.py` 自动注入 64 位 SHA-256 `?v=` 指纹。
2. **网关统一展示偏好同步承载与 Android 离线镜像（含 `v2.2.3` 合流后事实）**：
   - 合并上游 `v2.2.3` 后，列表偏好复用 [display_preferences.py](../../../../bridge/features/sessions/display_preferences.py) 的 `DisplayPreferences`（扩展 `KEYS` 收纳 `'list-preferences'`）及 `/api/auth` 的 `{version: 1, gatewayId, sync: true}` 与 `/api/display-preferences` 订阅同步链路，不再单独保留独立的旧列表偏好路由；`DisplayPreferences.__init__` 在启动读盘时自动将旧版扁平 `{"listMode", "sourceFilter"}` 的 `display-preferences.json` 原子迁移写回为 `{"revision": 1, "values": {"list-preferences": ...}}`，对其余损坏或非法格式仍严格拒绝。
   - 在 [app.js](../../../../web/shell/app.js) 保留 `window.BridgeListPreferences` 作为 Codex 与桌面客户端共用存储入口（通过 `bridge-list-preferences-change` / `bridge-list-preferences-restored` 经 `BridgeDisplayPreferences` 自动防重入回填与持久化），同时扩展 [mobile-ui.js](../../../../mobile/shared/web/mobile-ui.js) 与 [DisplayStorage.java](../../../../mobile/android/src/io/github/try2love/codexbridge/DisplayStorage.java) 白名单支持 `list-preferences`。
   - `/core-views.css` 与 `/core-runtime.js` 同步纳入上游 `v2.2.3` 新增的 `turn-presentation.{js,css}`、`reading-state.js`、`activity-icons.js`、`chat-customization.css` 与 `splitter.js`。
3. **Android 内容寻址跨域名共享缓存与加载反馈**：
   - 新增 [AssetDiskCache.java](../../../../mobile/android/src/io/github/try2love/codexbridge/AssetDiskCache.java) 接入 [MainActivity.java](../../../../mobile/android/src/io/github/try2love/codexbridge/MainActivity.java) 的 `shouldInterceptRequest`（云托管浏览或离线阅读页除外）：仅拦截非回环且通过 `GatewayURL.sameOrigin` 校验的同源白名单静态后缀 `GET` 请求，要求查询参数 `v` 严格匹配 64 位小写十六进制 SHA-256，禁止重定向、排除 `/api/`、单文件上限 8 MiB、总容量上限 24 MiB（按最近访问淘汰），且命中回源写入磁盘前必须复算响应体 SHA-256 与 `v` 一致；任何校验或网络异常一律 fail-open 交回 WebView 原生栈。
   - 在 [MainActivity.java](../../../../mobile/android/src/io/github/try2love/codexbridge/MainActivity.java) 与 [DshMobileActivity.java](../../../../mobile/android/src/io/github/try2love/codexbridge/DshMobileActivity.java) 增加顶部 3dp `ProgressBar` 与刷新视觉反馈（`正在刷新…` 状态切换 / `reload` 图标 `ObjectAnimator` 旋转与 `onDestroy` 清理）。

## Alternatives considered

- **全部改用 HTTP/Service Worker 离线接管首屏资源**：Service Worker 仍按 Origin 隔离，无法跨越局域网 HTTP 与 Tailscale HTTPS 共享缓存，且在未受信任自签证书和移动原生 WebView 内稳定性较差；通过 `assets.py` 核心包聚合 + Android 按 SHA-256 内容寻址跨域名缓存可直接规避这些约束。
- **把客户端全部 `accounts` / `workbench` / `git-panel` 改为按点击懒加载**：既有全量同步 UI 单测与多组浏览器回归夹具直接假设 `AccountsPanel`、`Workbench`、`ClientNavigation` 等全局类随首屏同步就绪；保留同一执行序列并合并入单次 HTTP `/core-runtime.js` 请求即可在零回归的前提下大幅削减跨网 RTT。

## Consequences

- **收益**：
  - 中文首屏不再传输 ~332 KB 的英文翻译字典，代码/样式 HTTP 请求从 30+ 缩减至 ~10 次，同时客户端图标全部获得内容寻址长期缓存指纹。
  - 「按项目」等列表展示模式在 Codex 与所有桌面客户端、浏览器与安卓原生跨通道间保持一致。
  - 安卓端在家通过局域网加载过一次静态资源后，切外网 Tailscale 时所有带 `?v=<sha256>` 的核心包可直接命中本地磁盘校验返回。
- **代价与注意事项**：
  - 独立 `vm.runInContext` 测试若需在沙盒内执行英文翻译断言，需先加载 `web/shared/i18n-en.js`；异步语言切换测试需在断言前等待 `BridgeI18n.ensureEnglish?.()`。
  - Android 原生端源码变动受本地未配置 JDK/Android SDK 所限，本次通过 Node 正则/源码测试验证边界契约，实机/CI APK 仍需标准 Android 环境编译验证。

## Testing

- Python：`test_display_preferences.py`、`test_static_cache.py`、`test_web_assets.py`、`test_resource_layout.py`、`test_platform_architecture.py`、`test_bridge.py` 通过。
- Node：`desktop.test.cjs`、`localization.test.cjs`、`mobile/tests/*.test.cjs`（含 `display-storage.test.cjs`、`asset-cache.test.cjs`）及受影响 UI 套件全部通过。
- Playwright（Edge Chromium 宽/窄视口）：`desktop-overview` / `desktop-pages` / `desktop-theme`、`cloud-panel`、`critical` 重点回归与本地隔离服务器实测（验证首屏请求数、按项目跨刷新恢复及四象限截图）均通过。
