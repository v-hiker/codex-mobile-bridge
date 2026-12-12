# Agent Note: Antigravity 新建会话原生项目绑定与零会话项目发现

Status: implemented

## Problem

在 Antigravity 2.x 桌面端，每个本地项目都以独立 JSON 配置文件保存在 `~/.gemini/config/projects/<uuid>.json`，且原生桌面端根据轨迹上的 `project_id` 将会话归属到对应项目视图或「独立会话」。此前手机端通过网关新建 Antigravity 会话存在两处缺口：

1. **新会话落入独立会话而非所选项目**：[`cli_session.py`](../../../../bridge/clients/antigravity/cli_session.py) 的 `start_cascade()` 仅传递 `{'source': 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT', 'workspace_uris': [path.as_uri()]}`（Windows 下 Python 生成 `file:///E:/...`），从未解析也未传入 `project_env_config`。实测本机 Antigravity `language_server` 将此类会话全部写入 `project_id = ""`，导致在桌面端全部呈现于独立会话中。
2. **尚无会话的原生项目无法从列表直接选择**：[`store.py`](../../../../bridge/clients/antigravity/store.py) 的 `discover_projects()` 只扫描 `conversation_summaries.db`，已经在 Antigravity 中建好但尚未开启过会话的本地项目不会出现在项目候选列表。

## Decision

1. **只读解析 `~/.gemini/config/projects/*.json` 并扩展项目发现与主列表推送**：
   - `AntigravityStore.read_config_projects()` 在校验 `.gemini`、`.gemini/config` 与 `.gemini/config/projects` 均非符号链接且单个配置非符号链接、大小不超过 256 KiB 后，仅接纳未归档、非 sidecar、非 `isWorkspaceOnly`、本地后端（空 / `BACKEND_TYPE_UNSPECIFIED` / `BACKEND_TYPE_LOCAL`）、且 `projectResources.resources` 恰好含 1 个本地目录（`folderUri` 或 `gitFolder.folderUri`）的 36 位 UUID 项目，并附带配置文件 `st_mtime` 作为 `updatedAt`。
   - `AntigravityStore.resolve_native_project_id(surface, cwd)` 仅对 `surface == 'app'` 解析并按 `os.path.normcase(Path(cwd).resolve())` 匹配；若同目录存在多个原生配置，仅在 `conversation_summaries.db` 最近顶层记录能明确裁决时返回对应 `project_id`，歧义或无配置时返回 `None`，绝不回退读取摘要库里可能已删除的历史 `project_id`。
   - `AntigravityStore.discover_projects(sessions=None)` 支持复用 `list` 已读取的 `rows`，按标准化路径键去重，并在 `app` 来源存在时追加来自 `read_config_projects()` 的本地零会话原生项目（含 `updatedAt`）；`_projects_db_stamp()` 同步纳入 `.gemini/config/projects/*.json` 状态签名以便 TTL 内即时失效缓存。
   - `adapter.py` 的 `action == 'list'` 在返回 `sessions` 的同时携带 `projects: self.store.discover_projects(sessions=rows)`；前端 [`desktop-sessions.js`](../../../../web/features/clients/desktop-sessions.js) 缓存并在「按项目」视图（非已归档筛选态）自动合并渲染服务器返回的零会话原生项目（与本地 `BridgeAddedProjects` 按规范化路径去重，按 `updatedAt` 排序，不显示手工项目才有的移除按钮 `×`）。
2. **互斥传参与全链路 `project_id` 核验**：
   - `adapter.py` 的 `create` 路径在调用 `self.cli.start_cascade(...)` 前解析 `native_project_id`；仅当解析到有效 UUID 时传入 `project_id`。
   - `cli_session.py` 的 `start_cascade()` 在提供 `project_id` 时严格校验 36 位 UUID，并按原生协议互斥约束改为提交 `'project_env_config': {'project_id': normalized_project_id, 'default_project_environment': {}}`，严禁同时携带 `workspace_uris`（语言服务明确拒绝同时指定二者）。
   - `_verify_cascade_workspace()`、`_summary_db_workspace()` 与 `GetCascadeTrajectory` 兜底路径在期望绑定 `project_id` 时同步核对 `projectId`/`project_id` 与单一工作目录一致，任何缺失或冲突均在发送首条消息前阻断。
3. **本机历史独立会话的离线迁移工具（`.local/`）**：
   - 为退出 Antigravity 后的本机存量清理在 `.local/` 提供纯标准库工具 `.local/migrate-antigravity-standalone-sessions.py` 与双击入口 `.local/迁移Antigravity独立会话到项目.cmd`：仅在确认 `Antigravity.exe` 与 `language_server.exe` 完全退出后先全量备份，再通过无损 protobuf3 线格式编辑同时补齐 `conversations/<cid>.db`（`trajectory_metadata_blob` F18）、`conversation_summaries.db`（`project_id`、`workspace_uris`、`raw_summary` F17->F18）与 `agyhub_summaries_proto.pb`，并在任何完整性或回读核验异常时自动全量回滚。

## Audit of Related Notes

- [Antigravity 新会话项目绑定核验](../../implemented/bug-fix/2026-11-18-antigravity-cascade-workspace.md)：部分重叠（互链）。延续其 `projectEnvInfo` 权威优先、缺失时按本地摘要 DB 与单次轨迹 RPC 核验及共享进程身份、不盲目重放的契约，补充在解析到原生项目时优先传递 `project_env_config` 并核验 `project_id`。
- [Antigravity 原生集成](../../implemented/feature/2026-11-10-antigravity-native-integration.md)：部分重叠（互链）。沿用只读读取原生本地索引、不直写 Antigravity SQLite 数据库、以及所有创建/发送仅走 `LanguageServerService` 官方 RPC 的边界。

## Alternatives considered

### 创建时在线调用 `ListProjects` / `ReadProjects` RPC 解析项目
可行，但会在每次 `create` 前增加 1~2 次原生 RPC 往返，与现行「创建起点从 `StartCascade` 开始、进程世代切换时立即中止」的隔离测试及只读配置直读原则冲突；本机与远端校验表明 `~/.gemini/config/projects/*.json` 与 `ListProjects`/`ReadProjects` 返回 1:1 一致，因此改为只读解析本地项目配置。

### 直接改写已有会话的 `conversation_summaries.db` 与 `conversations/<cid>.db` 把历史 4 条独立会话移入项目
Antigravity 全量 `LanguageServerService` 接口不提供将既成会话重新绑定到项目的 RPC，且原生进程运行期持续持有 WAL 锁并在多处二进制 `raw_summary`/`trajectory_metadata_blob` 存储 `project_id`；直接篡改存活 SQLite 存在损坏数据库和与进程内存状态冲突风险，因此严禁改写存量数据，仅彻底修复后续新建会话路径。

## Consequences

- 收益：
  - 手机端新建 Antigravity 会话选择任意原生项目后，新会话会在 Antigravity 桌面端直接归入对应项目，不再掉入独立会话或 Playground。
  - 在 Antigravity 中新建但尚无聊天记录的本地项目现在会直接随 `list` 返回并渲染在手机端「按项目」列表（按最新建立/活跃置顶），也能直接在新建弹窗中选择。
  - 退出桌面端 Antigravity 后，可通过 `.local/` 离线迁移脚本将既有 4 条存量独立会话在全量备份保护下一次性迁回对应原生项目。
- 代价与限制：
  - 网关自身运行期仍严禁篡改存活中的 Antigravity SQLite/protobuf 文件；历史独立会话需由用户在关闭 Antigravity 后手动执行 `.local/迁移Antigravity独立会话到项目.cmd`。
  - 若同一本地目录对应多份有效的 `.gemini/config/projects/*.json` 且摘要库没有近期会话可区分，`resolve_native_project_id` 会保守返回 `None` 并沿用 `workspace_uris` 回退路径。

## Testing

- `scripts/check-boundaries.py` 模块边界检查通过。
- `tests/test_antigravity_adapter.py` 与 `tests/test_antigravity_perf_store.py` 覆盖单目录/Git 目录解析、非法与非本地项目过滤、歧义裁决、`list['projects']` 携带零会话项目及缓存失效、`project_env_config` 与 `workspace_uris` 互斥发送以及三路径 `project_id` 绑定核验。
- `tests/desktop-sessions-ui.test.cjs` 覆盖「按项目」列表渲染服务器返回的空原生项目、排序、去重、搜索/类型/归档筛选，以及点击「+ 在此项目新建聊天」预选对应项目。
- 全套 `test_antigravity*.py` 回归在 Windows 与 WSL 下验证（含符号链接防护用例），且在隔离快照副本上端到端验证离线迁移脚本与回读完整性。
