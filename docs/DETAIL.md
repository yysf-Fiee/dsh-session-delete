# 会话回收站（Session trash）

把「删除会话」补回 DSH 的原生界面语义：会话菜单里一个红色危险项、一个原生风格确认弹窗、一条 6 秒可撤销 Toast，以及一个与「插件 / 自动化任务」同族的回收站面板。

## 功能

- **删除会话**：会话行「…」/ 右键菜单 →「删除会话」。默认移入本机回收站，保留 7 天；可恢复、彻底删除或清空。
- **运行中 / 当前会话**：运行中的会话先停止再做删除，停不下来整体中止、不移动任何文件；当前打开的会话删除后回到新会话页面。
- **工作区批量清理**：工作区右键 →「清理本工作区会话…」，弹窗勾选多个会话一次移入回收站，带流式进度、逐项结果与失败重试。
- **撤销**：删除成功后 6 秒 Toast：`撤销` 或 `打开回收站`。
- **回收站面板**：侧栏「回收站」，列出批次、原工作区、删除时间、剩余天数与子代理数量；支持恢复、彻底删除、清空。
- **子代理**：父会话连同其 `subagent` 后代作为同批移入/恢复；侧对话与 fork 保持独立。
- **定时提醒**：指向被删会话的提醒会随删除清理，恢复时不重建（弹窗会说明）。
- **安全**：仅 owner 可调用；路径只从会话持久层定位并做根/归属/符号链接校验；失败回滚，不半删除。

## 使用

1. 在会话行「…」/ 右键选择「删除会话」→ 确认弹窗（空闲：`删除会话`；运行中：`停止并删除`；当前会话：额外说明）。
2. 删除后出现 6 秒 Toast：点「撤销」恢复，或点「打开回收站」查看批次。
3. 回收站里可对单批 `恢复` / `彻底删除`，或页头 `清空回收站`（彻底删除与清空会先弹 warning 确认）。
4. 工作区右键「清理本工作区会话…」可批量选择并移入回收站。

## 数据与限制

- 回收站位于 `<DSH_HOME>/data/session-delete/trash/<batchId>/`（`batch.json` + 移入的会话目录）；日志明文保存在本机，不加密、不上传。
- 保留期默认 7 天（`retentionDays`，1–3650），到期由 Host 自动清理。
- **卸载/停用插件不会自动删除回收站数据**；需要时请先清空或手动删除上述目录。
- **不删除共享附件**；删除会话不释放附件占用（附件为内容寻址、跨会话共享）。
- 不迁移 spill 文件；不提供附件 GC、回收站导出/导入、agent 删除工具、原位侧栏多选。
- **原工作区已被删除时不重建工作区**：恢复会把会话文件搬回原位置并提示，但会话进入「未分组」；需要时请重新添加该工作区目录。计划任务不会随恢复重建。
- **损坏条目**（`batch.json` 校验失败）无法通过界面恢复或彻底删除；请按界面提示手动删除 DSH 数据目录下 `data/session-delete/trash/<batchId>` 文件夹，且不会被自动清理。
- 仅支持 DSH `0.3.0-rc.2`（`engines.dsh: ^0.3.0-rc.2`）；热会话释放、投影缓存路径等依赖半公开/私有形状，升级后能力不符时拒绝删除并给出原因，不会退化为直接删除目录。
- 热会话释放用到的内部形状（`agents.store`/`detachEntered`、`sessions.liveEntryFor`/`entry.detach`、`persistence.tracker.openHandles`、`agent.scope`、`Workspace.record`）在 `0.3.0-rc.2` 上核对；缺失时以 `release-unsupported` 中止并回滚，不移动仍被持有的日志。
- Windows 上若会话目录仍被其他句柄占用，移入回收站可能失败；此时删除中止并回滚。
- 仅支持单 Host 进程使用该 `DSH_HOME`。

## 配置

在 `cordis.patch.yml` 的 `session-delete` 行 `config` 中覆盖：

| 键 | 默认 | 说明 |
|---|---|---|
| `retentionDays` | `7` | 回收站保留天数（1–3650） |
| `trashRoot` | `<DSH_HOME>/data/session-delete/trash` | 回收站根目录 |
| `livePolicy` | `auto` | 驻留会话：`auto` / `refuse` / `archive-and-delete` |
| `stopTimeoutMs` | `15000` | 等待运行中工作停止的上限 |
| `maxBatchItems` | `100` | 工作区批量上限 |
| `purgeOnStartup` | `true` | 启动后清理过期批次 |
| `maintenanceIntervalMinutes` | `60` | 到期/孤儿维护周期 |
| `reconcileOrphans` | `true` | 清理无日志且非 live 的归档/置顶悬空 id |
| `cleanScheduleTasks` | `all-targeting` | 计划任务清理：`active-only` / `all-targeting` / `none` |
| `allowPermanentDelete` | `true` | 设为 `false` 时禁用彻底删除、清空与到期自动清理（回收站只增不减） |

## 验证范围

- Host 删除/回收站/恢复/批量/安全闸门由纯 Node 单测（临时 `DSH_HOME` + 假 ctx）覆盖。
- Client 注册、菜单解析、fetch/NDJSON、错误映射与中英文案 key 由 mock 测试覆盖。
- 真实 DSH 页面中的菜单、弹窗、Toast、回收站与工作区批量交互需在安装后由使用者在 Web GUI 中确认；当前插件不替代人工视觉/交互验收。
