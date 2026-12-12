# Agent Note: DSH cordis.patch.yml 注释标记被剥离后的安全识别

Status: implemented

## Problem

外部工具（如 Magpie MCP 配置同步或 Harness 自身配置序列化器）在读写 `cordis.patch.yml` 后重新生成 YAML 时，会连带移除 `# codex-mobile-bridge desktop adapter` 注释标记并将紧凑单行插入重排为多行缩进 JSON 流（`- { ... }`）或纯 YAML 块序列（`- insert:`）。既有的 `setup.insertion()` 严格依赖该注释行定位配置块：注释消失后 `insertion()` 返回 `None`，而文件中仍存在 `id: codex-mobile-desktop`，导致 `DeepSeek` 适配器将其误判为冲突并报「已有 Harness 接入无法验证，请重新扫描」，使原本运行健康的 DSH 宿主掉线。

## Decision

在 `bridge/clients/deepseek/setup.py` 的 `insertion(text)` 中保留原 `# codex-mobile-bridge desktop adapter` 优先路径不变；当注释标记缺失时，在同样严格禁止任意 YAML 执行的前提下，回退检索顶层唯一的 `codex-mobile-desktop` 插入块：

1. **流式 JSON 块（`- { ... }`）**：复用 `_parse_flow_object()` 的双引号 YAML 反斜线续行、换行折叠与重复键拒绝检查，仅采纳结构为 `{"insert": [{"id": "codex-mobile-desktop", ...}]}` 的顶层插入块。
2. **缩进块式 YAML（`- insert:`）**：通过专用受限解析器 `_parse_block_insert()` 与 `_parse_block_scalar()` 仅解析含单个条目的序列，严格要求插件键集合精确为 `{"id", "name", "config"}`、`id == "codex-mobile-desktop"`、`config` 键集合精确为 `{"configPath"}`，对 `!!js` 标签、别名（`*alias`）、制表符缩进、多条目与重复键均 fail-closed 返回 `None`；若无标记匹配仍出现多处有效接入则抛出重复配置错误。
3. **不放松后续所有权校验**：无标记识别只负责定位条目与替换区间，所有权、路径约束及 `mobile-host.mjs` 摘要校验完全交由 `verified_directory()` 结合上游 `v2.2.3` 引入的 [provenance.py](../../../../bridge/clients/deepseek/provenance.py) 私密安装凭据（`~/.dsh/.codex-mobile-bridge/installations/<sha256>.json`）以及 [已删除接入目录修复](./2026-11-11-dsh-missing-connector-repair.md) 执行；若旧目录缺失仍要求显式确认恢复并重新写回规范注释标记。

## Alternatives considered

- **直接按 `"id": "codex-mobile-desktop"` 正则模糊截取或静默重新追加一条配置**：操作更简单，但会在同一文件中留下重复插件条目，或误把未知来源的额外字段当作官方接入。
- **仅靠用户发现掉线后手动补注释**：不改动代码风险最低，但外部工具每次重写 `cordis.patch.yml` 都会再次中断 DSH 连接。

## Consequences

- **收益**：Magpie 或 YAML 格式化器剥离注释标记并重排插入块格式后，健康运行中的 DSH 连接能够继续无感验证并复用原有凭证、账本与持久化目录；卸载与缺目录恢复也能精确清除或替换对应字节区间而不伤及前后用户与 Magpie 条目。
- **代价与注意**：若外部工具把我们的插件混入多插件共享的同一个 `- insert:` 列表里，`PLUGIN_ID` 与 `_parse_block_insert()` 仍按设计拒绝静默采用，需在配置中保持独立接入块边界。
