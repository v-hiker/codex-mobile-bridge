# Agent Note: 分步骤按需聊天加载与 Web/Windows 体验优化

Status: implemented

## Problem

在合入上游 `v2.2.3-preview.3`（`05a3ba2d`）后，聊天切换、宿主机文件交互与 Windows 端网络/更新体验仍存在几类可感知短板：

1. **聊天打开时存在与首屏无关的急迫请求**：每次进入 Codex 或桌面端（Claude / DeepSeek / Antigravity / ZCode）聊天时，页面会在时间线渲染后立即并发拉取策略接口 `/notifications` 以及完整 200 条 `/catalog?kind=skills`（即便用户未选 Skill 且未打开通知弹窗）；已有新鲜模型目录缓存也会重拉 `/catalog?kind=models`；原生列表预取默认按完整 `recent` 页大小请求，切换进聊天后 `prefetchLists()` 仍在每 30 秒后台轮询其他平台列表。
2. **宿主机文件引用与窄屏弹窗交互断层**：[file-actions.js](../../../../web/features/workspace/file-actions.js) 点击项目外文件链接（`info.locatable === false`）仅提示无法在项目内定位，没有“引用到消息”或“浏览宿主机文件”的就地闭环；文件预览顶栏缺少快捷引用入口；窄屏弹窗与文件摘要行工具过多导致文件列表视口偏小。
3. **自定义筛选下拉框触控/聚焦分叉与离线重连反馈不足**：[client-navigation.js](../../../../web/features/clients/client-navigation.js) 对原生 `<select>` 设置 `aria-hidden="true"` 与 `tabIndex=-1`，导致触控点击（`.tap()`）及焦点回退行为不一致；离线状态条重连与多附件失败重试缺少阶段 feedback。
4. **Windows 运行中热切局域网开关与更新/网卡识别边界不完整**：[network_runtime.py](../../../../bridge/app/network_runtime.py) 支持不重启热切换 `lan`，但 [run.py](../../../../run.py) 中的 `LanDiscoveryResponder` 只在启动时按参数构造一次，未随开关动态启停；Windows 更新前检对孤儿工作进程缺乏强制清理路径且失败缺少镜像来源标注与一键重试；Windows 虚拟适配器（Hyper-V/WSL/代理 TUN）常以标准 `IfType=6` 上报且依赖 `Description` 区分。

## Decision

- **分步骤按需聊天加载与传输减量**：
  - [app.js](../../../../web/shell/app.js) 与 [desktop-sessions.js](../../../../web/features/clients/desktop-sessions.js) 移除打开聊天时的急迫 `/notifications` 预拉取（仅在用户打开通知设置弹窗时按需加载）；保留 `async loadNotificationPolicy()` 方法定义以维持现有静态扫描测试契约。
  - `startCatalog()` 优先复用同账号非陈旧的 `BridgeModelCatalogCache` 缓存并跳过无效请求；仅当 `selectedSkills.size > 0` 时在打开聊天时拉取 Skill 目录，否则推迟至用户打开 Skill 选择器时再加载。
  - 保留 [timeline.js](../../../../web/features/chat/timeline.js) 对纯活动页的自动前翻，但将每次回填数量从 `100` 收敛为 `20`；[sync-transport.js](../../../../web/features/chat/sync-transport.js) 为 `source === 'prefetch'` 限制 `limit=8`、在浏览器 `navigator.connection.saveData === true` 下使用 `limit=12`，同时保持常规 `manual` 首屏页参数与本地缓存键结构不变以兼容跨页面游标复用；`desktop-sessions.js` 在 `isChatOpen` 或 `saveData` 状态下暂停跨平台 `prefetchLists()`，空闲冷却期由 30 秒提高到 120 秒。
- **Web 宿主机文件、筛选下拉与重连体验**：
  - `pickReference(workbench, initialPath)` 支持从项目外文件所在父目录直接打开宿主机文件选择器；`choose()` 为项目外文件提供「复制绝对路径」「引用到消息」「浏览宿主机文件」；[workbench.js](../../../../web/features/workspace/workbench.js) 在预览顶栏补充快捷「引用到消息」；[workbench.css](../../../../web/features/workspace/workbench.css) 收敛窄屏表单间距并在 `<=720px` 换行排布 `.wb-file-summary`。
  - `bindChatListToolbar` 保留原生 `<select>` 为唯一可聚焦/可点按的语义控件，通过绝对定位透明覆盖在 `.filter-dropdown-trigger` 之上接管点击与键盘菜单导航，使焦点始终停留在 `<select>` 且保持 `outline: none` / `box-shadow: none` 无残留。
  - [app.js](../../../../web/shell/app.js) 为离线重连抽取统一防并发控制器 `triggerOfflineReconnect()` 与阶段提示；[attachments.js](../../../../web/features/chat/attachments.js) 提供多失败附件 `全部重试` 并在移除草稿附件时主动释放 `objectUrl`。
- **Windows 网关与局域网发现/更新体验**：
  - [lan_discovery.py](../../../../bridge/features/network/lan_discovery.py) 新增 `set_enabled(bool)` 与统一 `_stop_responder()`，关停时发出 mDNS bye（`ttl=0`）、退组并关闭套接字（在锁外 `join` 线程），重新开启时保留已绑定地址即时恢复响应；[network_runtime.py](../../../../bridge/app/network_runtime.py) 与 [run.py](../../../../run.py) 将 `on_lan_changed` 与其绑定，配置回滚时同步恢复发现状态。
  - [updates.py](../../../../bridge/platforms/windows/updates.py) 在保留原前缀报错的前提下附带占用进程角色与 PID 摘要，并在 `force=True` 时通过 `_terminate_verified_blockers()` 清理经路径、会话和命令行角色双重核验的孤儿进程；[updater.cjs](../../../../desktop/features/updates/updater.cjs) 与 [renderer.js](../../../../desktop/shell/renderer.js) 记录下载失败通道 `source` 并保留一键重试入口。
  - [interfaces.py](../../../../bridge/platforms/windows/interfaces.py) 过滤非 `OperStatus in (0, 1)` 断开适配器并透传 `Description`，由共享 [interfaces.py](../../../../bridge/features/network/interfaces.py) 识别虚拟描述并将默认路由对应物理网卡 IP 排在 `eligible_lan_addresses()` 首位；桌面端 [network.cjs](../../../../desktop/features/connections/network.cjs) 同步屏蔽 `169.254.*` 并优先展示物理网卡。

## Alternatives considered

- **在窄屏上对所有 `manual` 首屏请求强制 `limit=12`**：可进一步减小窄屏首包，但会与已有前端增量页键及跨视口缓存一致性假设耦合，改为仅针对后台 `prefetch`（`limit=8`）与 `saveData`（`limit=12`）收敛，保留原有默认分页契约。
- **在 `bindChatListToolbar` 中彻底用普通按钮替换原生 `<select>`**：放弃原因在于 `chat-list-toolbar`、`client-navigation` 及跨端焦点契约仍依赖原生 `<select>` 的值与 `selectOption` 语义，采用原生 `<select>` 覆盖视觉触发器的单焦点方案可同时兼顾触控与无障碍键盘流。
- **关联笔记核对**：已对照 [网络入口配置在原网关内局部生效](../bug-fix/2026-12-07-live-network-entries.md) 与 [Codex 聊天列表按主机渐进显示](../bug-fix/2026-10-16-codex-list-first-paint.md)，两者规则继续有效且无冲突。

## Consequences

- **收益**：进入聊天不再并发触发无用的策略和全量 Skill 请求；宿主机文件预览、项目外引用和窄屏操作链路闭环；局域网发现开关与热切换配置一致；Windows 孤儿锁文件进程可受控清理，虚拟/链路本地网卡干扰降低。
- **代价**：当用户在会话内预先选中 Skill（草稿恢复 `selectedSkills.size > 0`）或首次点击「Skill」/「通知」弹窗时才会各自按需请求一次对应接口。

## Testing

- 通过 `scripts/check-boundaries.py`、Python 后端单测（`test_lan_discovery`、`test_network_runtime`、`test_network_interfaces`、`test_windows_update_preflight`、`test_web_assets`）、Node 桌面与前端单测，以及本地 Chrome Playwright（宽窄屏覆盖 `critical.spec.cjs`、`send-feedback.spec.cjs`、`desktop-overview.spec.cjs`）验证。
