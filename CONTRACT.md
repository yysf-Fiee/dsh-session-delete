# 实现契约（Host ↔ Client）— v0.1.0

> 本文件是 Host 与 Client 两位实现者共同的接口契约。视觉/交互设计以 `../DESIGN.md` 与 `../research/*.md` 为准；本文件只规定**双方必须对齐的标识、数据形状、行为与文件归属**。若实现中发现契约不可行，先改本文件并通知 lead，不要单方面偏离。

## 1. 标识与路径

| 项 | 值 |
|---|---|
| 包名 | `@local/session-delete` |
| Bundle row id | `session-delete` |
| 面板 id / `main` key | `session-delete` |
| 路由 | `POST /api/session-delete`（`ctx.connection.fetch.register`，`requestBody:'buffered'`，owner-only） |
| 回收站根 | `<DSH_HOME>/data/session-delete/trash`（`DSH_HOME` = `process.env.DSH_HOME \|\| ~/.dsh`；`Config.trashRoot` 可覆盖） |
| 会话根 | `sessionPersistence.config?.root \|\| <DSH_HOME>/sessions` |
| 投影缓存 | `<DSH_HOME>/storages/session_projcache/sessions`（只在 purge 时 best-effort 清；删除/回收站阶段保留） |
| Client locale 命名空间 | `sessionDelete` |
| 菜单/图标 key | `sessionDelete.trash`（`contextMenu.icon` keyed slot） |
| CSS 前缀 | `dsh-sd-`（所有注入样式必须以此开头；卸载时移除注入的 `<style>`） |
| 插件显示名 | 会话回收站 / Session trash |
| 运行时依赖 | **零第三方依赖**。Host 只用 Node 内置模块；Client 只用 `require('react')`、`require('react-dom')`。不要 import/require 任何 `@deepseek-ai/*` 包。 |

## 2. 文件归属

| 路径 | 负责人 | 说明 |
|---|---|---|
| `index.js`、`host/**`、`test/host*` | host-dev | Host 入口、核心、路由、测试 |
| `client.js`、`test/client*` | client-dev | Client 单文件（`window.__ModuleLoader__.load`）、测试 |
| `package.json`、`cordis.patch.yml`、`CONTRACT.md`、`locale/**`、`icon.svg`、`docs/**`、`README.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md` | lead | 元数据、文档、安装与集成验证 |

- `client.js` 必须是单文件、无本地 import；`Host` 可以拆多个 `host/*.js` 文件（Node ESM 相对导入）。
- 不要修改对方文件；需要对方改动时通过 lead。

## 3. Host API（`POST /api/session-delete`）

请求：`application/json`，`{ "op": "...", ... }`。响应：`{ "ok": true, "value": {...} }` 或 `{ "ok": false, "error": { "code": "session-delete/<code>", "message": "<safe English>", "details": {...}? } }`。
业务失败也返回 **HTTP 200 + envelope**；仅坏 JSON / 未知 op 用 400。`deleteBatch` 在 `accept: application/x-ndjson` 时返回 NDJSON 流。

### 3.1 `plan`（只读预检）
请求：`{ "op":"plan", "sessionId":"...", "displayTitle"?: "..." }`
返回 `value`：
```jsonc
{
  "sessionId": "…",
  "title": "…",                       // displayTitle 快照；缺省用 sessionId 短写
  "workspace": { "workspaceId": "…", "title": "…" } | null,
  "live": false, "running": false,
  "activity": [ { "kind": "turn|subagent|job|schedule|…", "items": [{ "id": "…", "label": "…"? }] } ],
  "subagents": { "count": 0, "items": [{ "sessionId": "…", "title": "…", "running": false }] },
  "schedules": { "activeCount": 0, "otherCount": 0 },
  "retentionDays": 7,
  "canDelete": true,
  "blockers": [ { "code": "session-delete/live-session", "message": "…" } ],
  "warnings": [ { "code": "session-delete/…", "count": 0 } ],
  "policy": { "livePolicy": "auto", "stopTimeoutMs": 15000 }
}
```
- `canDelete=false` → 确认按钮禁用，弹窗显示 blocker 对应文案。
- `plan` 不得有任何副作用。`plan` 失败返回错误 envelope（`not-found` 等）。

### 3.2 `delete`（单会话；默认连带 subagent 后代）
请求：`{ "op":"delete", "sessionId":"…", "requestId"?: "uuid", "displayTitle"?: "…", "stopActivity"?: true, "includeSubagents"?: true }`
返回 `value`：
```jsonc
{
  "sessionId": "…",
  "batchId": "b_20261216-123456_a1b2c3" | null,   // null = 无落盘日志（如尚未物化的空白会话），无回收站批次
  "expiresAt": 1797999492000 | null,
  "deleted": ["…"],                  // root + 实际级联的 subagent ids
  "subagents": ["…"],
  "stopped": true,
  "memoryResident": false,
  "filesRemaining": [],
  "scheduleRemoved": [{ "id": "…", "kind": "active|other" }],
  "warnings": []
}
```
- 运行中工作默认先停后删；停不下来 / 超时 → 整体中止、**一个文件不动**，返回 `stop-timeout`（`details.timeoutMs`）或 `stop-failed` / `active-work`。
- 热会话（`agents.get || sessions.get`）：
  - `livePolicy:'auto'`：先官方 stop；仍驻留则用能力探测的私有 teardown（见 `host` 参考 `research/delete-core.md §3.3`）；释放失败/不可用 → 回滚归档/置顶并返回 `release-unsupported` / `release-failed` / `live-session`，**不移动文件**。
  - `livePolicy:'refuse'`：`live||running` 直接返回 `live-session` / `active-work`（`plan` 应提前给出 blocker）。
  - `livePolicy:'archive-and-delete'`：stop 后不强求释放；保留归档位并移动文件，`memoryResident:true`。
- `includeSubagents:false` 且有后代 → 返回 `subagent-cascade-required`（或按不级联实现；默认 true）。
- 子代理级联只跟 `origin === 'subagent'` 的后代（`side`/`rewind`/fork 不连带）。
- 成功提交后：发 `ctx.emit('api-session/removed', id)`（每个成员）；去工作区记账（detach/pin/unarchive）；Client 刷新。
- 字段语义：`stopped` 表示「删除前是否确实停止了运行中工作」（空闲删除为 `false`，运行中为 `true`）；`batch.json` 以可选扩展字段 `stoppedWork` 记录，供 `requestId` 重放与 Client Toast 区分「已停止并移入回收站」与「会话已移入回收站」。
- 错误码：`not-found`、`invalid-session-id`、`unreadable-log`、`path-invalid`、`symlink-refused`、`live-session`、`active-work`、`stop-timeout`、`stop-failed`、`release-unsupported`、`release-failed`、`move-failed`、`rollback-failed`、`trash-write-failed`、`trash-busy`、`busy`、`bad-request`、`unsupported-version`、`internal`。

### 3.3 `workspacePlan`（工作区批量预检，只读）
请求：`{ "op":"workspacePlan", "workspaceId":"…", "titles"?: { "<sessionId>": "标题" } }`
返回 `value`：
```jsonc
{
  "workspace": { "workspaceId": "…", "title": "…", "path": "…" },
  "sessions": [ {
    "sessionId": "…", "title": "…", "archived": false, "pinned": false,
    "live": false, "running": false,
    "activity": [ … ], "subagentsCount": 0, "bytes": 0,
    "canDelete": true, "blockers": [ … ]
  } ]
}
```
- 成员来自工作区记账（`Workspace.record.sessionIds` / `sessionIds`），排除 `origin==='subagent'`，排除不存在的悬空 id；按工作区当前顺序；归档会话也列出。
- 标题优先用请求里的 `titles[id]`，其次 live `sessionTitle.get`，再次 `sessionId` 短写。
- Client 负责把 `ctx.sessions.list` 里的 `displayTitle` 作为 `titles` 传入。

### 3.4 `deleteBatch`（工作区批量）
请求：`{ "op":"deleteBatch", "sessionIds":["…"], "requestId"?: "…", "stopActivity"?: true, "titles"?: {…} }`
- 信封整体校验：非空数组、全为合法 id、≤ `maxBatchItems`、去重；非法 → 整包拒绝（`bad-request`），0 项执行。
- 每个 root 独立执行 `delete` 流程、各成一个 batch；一个失败不影响其余；子代理只随 root 级联，若 `sessionIds` 含 subagent 则跳过/拒绝该项（`subagent-not-root`）。
- 无 `accept: application/x-ndjson`：返回 `{ ok:true, value:{ results: [{sessionId, ok:true, batchId, expiresAt} | {sessionId, ok:false, error:{code,message}}], deleted:n, failed:m } }`。
- `accept: application/x-ndjson`：`content-type: application/x-ndjson`，逐行 JSON：
  - `{ "type":"item", "sessionId":"…", "ok":true, "batchId":"…"|null, "expiresAt":…|null }`
  - `{ "type":"item", "sessionId":"…", "ok":false, "error":{ "code":"session-delete/<code>", "message":"…" } }`
  - 最后一行 `{ "type":"done", "deleted":n, "failed":m }`
  - 客户端断开 → 停止开始下一项；当前项按正常中止/回滚或前滚收尾。
- `request.signal` abort 需处理（停止后续项，关闭流）。

### 3.5 `listTrash`
请求：`{ "op":"listTrash" }`（可忽略 cursor/limit；v1 一次返回全部，按 `deletedAt` 倒序）
返回 `value`：
```jsonc
{ "retentionDays": 7, "total": 2, "batches": [ {
  "batchId": "b_…", "state": "committed", "title": "…", "workspaceId": "…"|null, "workspaceTitle": "…"|null,
  "deletedAt": 1797394691165, "expiresAt": 1797999492000, "retentionDays": 7,
  "sessionCount": 1, "subagentCount": 2, "bytes": 123456,
  "invalid": false, "warnings": []
} ] }
```
- 列出 `committed` / `restore-conflict` / `purge-failed`，也会列出 `invalid:true` 的损坏条目（`state:'invalid'`，仅用于提示与计数；不可恢复/彻底删除，`empty` 跳过并在 `warnings` 报告）；不暴露绝对路径。`state` 供 Client 区分 `purge-failed`（禁用恢复、可重试彻底删除）与 `restore-conflict`（保留恢复重试）。
- `sessionCount` 含 root + subagent 成员总数；`subagentCount` 为 subagent 数。

### 3.6 `restore`
请求：`{ "op":"restore", "batchId":"…", "requestId"?: "…" }`
返回 `value`：`{ "batchId":"…", "restored":["…"], "workspaceRestored":true, "archived":false, "pinned":false, "scheduleNotRestored":0, "warnings":[] }`
- 先校验 batch 状态（`committed` / `restore-conflict` 可重试）、成员路径与 `batch.json` 合法性、目标路径与会话 `stat(id)` 不存在、非 live；再搬回、`attachSession` + `insertSessionBefore`、恢复 prior 归档/置顶（不重建 schedule）；删除批次。失败反向回滚。
- 原工作区已被删除时**不重建工作区**：文件仍搬回、`workspaceRestored:false`、`warnings` 含 `session-delete/workspace-missing`，Client 以 warning Toast 提示会话进入「未分组」。
- 冲突 → `restore-conflict`（`details.conflictingSessionIds`），不覆盖、不删批次。
- 其他错误：`restore-not-found`、`restore-unavailable`、`move-failed`、`internal`。
- 成功后 Host 可发 `api-session/removed` 反向？不需要；Client 调 `ctx.sessions.refresh()`。

### 3.7 `purge` / `empty`
- `purge`：`{ "op":"purge", "batchId":"…", "confirm":true }` → `value: { "batchId":"…", "purged":true, "freedBytes":0, "projcacheRemoved":0 }`；`allowPermanentDelete:false` 时返回 `forbidden`。失败：`purge-failed`、`restore-not-found`。
- `empty`：`{ "op":"empty", "confirm":true }` → 永久删除全部 `committed` 批次（跳过 invalid / 非 committed，或按实现安全处理并列入 warnings） → `value: { "purgedBatches":n, "purgedSessions":n, "freedBytes":0, "failed":[{batchId,error}], "warnings":[] }`。`allowPermanentDelete:false` → `forbidden`。
- `allowPermanentDelete:false` 还会暂停 `cleanup` / 启动 / 周期维护中的**到期自动清理**（回收站只增不减）；`purge`/`empty` 仍返回 `forbidden`。
- `cleanup`：`{ "op":"cleanup", "purgeExpired"?:true, "recoverIncomplete"?:true, "reconcileOrphans"?:boolean }` → `{recovered, rollbacks, purged, failed, orphans:{archived,pinned}}`（也可只由 Host 内部调用；保留给诊断/测试）。

### 3.8 配置（`Config` 不导出；`apply(ctx, config)` 里手动校验/default）
`cordis.patch.yml` 默认 `config: {}`；所有键可省略：
```jsonc
{
  "retentionDays": 7,               // 1..3650
  "trashRoot": "<DSH_HOME>/data/session-delete/trash",
  "livePolicy": "auto",             // auto | refuse | archive-and-delete
  "stopTimeoutMs": 15000,           // 1000..120000
  "maxBatchItems": 100,             // 1..500
  "purgeOnStartup": true,
  "maintenanceIntervalMinutes": 60, // 1..1440
  "reconcileOrphans": true,
  "cleanScheduleTasks": "all-targeting", // active-only | all-targeting | none
  "allowPermanentDelete": true
}
```
（v1 不实现 `moveSpill`、`maxTrashBytes`、`agentTool`、`stopTimeoutPolicy:'proceed'`；未知键忽略。`stopTimeoutPolicy` 只接受缺省/`abort`。）

## 4. Client 契约

### 4.1 注册（`client.js`，`window.__ModuleLoader__.load({ id:'@local/session-delete', factory })`）
`factory(require)` 内 `const React = require('react'); const ReactDOM = require('react-dom');`（`ReactDOM.createPortal`）。
`apply(ctx)` 返回前完成注册；所有注册/定时器/样式用 `ctx.effect` 清理。
`inject = ['slots', 'locale', 'contextMenus', 'sessions', 'layout', 'uiWorkspace']`。

| 注册 | 位置 | 关键值 |
|---|---|---|
| 菜单 | `ctx.contextMenus.register` | `id:'session-delete.delete'`，`target:'session'`，`order:700`，`observe:()=>[ctx.locale, …权限源]`；action：`{ id:'delete', label:t('menu.deleteSession'), icon:{key:'sessionDelete.trash'}, danger:true, separatorBefore:true, afterContent:true, run:()=>openDeleteDialog({sessionId,displayTitle}) }` |
| 菜单图标 | `ctx.slots.inject('contextMenu.icon', …)` | `{ name:'contextMenu.icon', key:'sessionDelete.trash' }` → 14px `currentColor` 原生 trash 几何 |
| 工作区菜单 | `ctx.contextMenus.register` | `id:'session-delete.workspace-cleanup'`，`target:'workspace'`，`order:400`，`observe:()=>[ctx.locale]`；action：`{ id:'cleanup', label:t('menu.cleanupWorkspace'), icon:{key:'sessionDelete.trash'}, danger:true, separatorBefore:true, run:({workspaceId,displayTitle,path})=>openBatchDialog({workspaceId, workspaceTitle:displayTitle}) }` |
| 浮层 | `ctx.slots.inject('shell.overlay', …)` | 单个条目 `id:'session-delete.overlay'`，`order:40`，`locale:'sessionDelete'`；渲染确认弹窗 + 工作区批量弹窗 + Toast（无请求时返回 null）；使用 `createPortal(..., document.body)` |
| 主面板 | `ctx.slots.inject('main', …)` | `{ name:'main', key:'session-delete', locale:'sessionDelete' }` → 回收站页面组件 |
| 侧栏行 | `ctx.slots.inject('sidebar.panellist', …)` | `{ name:'sidebar.panellist', id:'session-delete', order:30, locale:'sessionDelete', label:()=>t('trash.nav') }` → 图标组件 `({size})` 返回 16/18px `currentColor` trash SVG |
| 语言 | `ctx.effect(()=>ctx.locale.register('sessionDelete', { zh, en }))` | 中文为 key 基准、英文完整；缺 key 时回退 en/原 key |
| 样式 | `ctx.effect` 注入 `<style>` | 全部选择器以 `dsh-sd-` 开头；卸载移除 |

- 菜单 `resolve` 同步、快速；`run` 只打开弹窗/设置 store，不直接 fetch。权限：若 `ctx.get('remoteAccess')?.source('session', sessionId, 'workspace/archiveSession')?.getSnapshot() === false` 可返回 `[]` 隐藏（`remoteAccess` 缺失时视为允许）。
- 工作区菜单 target 的形状为 `{ workspaceId, path, displayTitle }`（由原生提供）。`run` 收到该 target。
- 当前会话判定（命令式）：`(ctx.sessions.retainInfo(sessionId).getSnapshot().retainedBy?.mainView ?? 0) > 0`。删除/批量成功后若是当前会话：`ctx.uiWorkspace.startSession()`（失败则 `ctx.layout.selectPanel(null)`）。
- 打开回收站：`ctx.layout.selectPanel('session-delete')`；返回：`ctx.layout.selectPanel(null)`。
- 刷新：删除/恢复/批量成功后 `await ctx.sessions.refresh().catch(()=>{})`；Host 的 `api-session/removed` 与 workspace follow 负责即时行移除。
- 403/`forbidden`：显示无权限提示（不重试）。

### 4.2 交互与文案
遵循 `../DESIGN.md §4–§5` 与 `../mockup/ui-preview.html`：
- 单会话删除弹窗：标题/正文/活动列表/按钮按 plan 选择形态 A/B/C；`data` 对应 `DESIGN.md §4.1` 与 §5.8 文案表；`取消` 自动聚焦；进行中禁关；失败留在框内 `role="alert"`。
- 运行中：`活动列表` 用 `activity` 生成（`turn/subagent/job/schedule/other`：`进行中的回合`、`{n} 个运行中的子智能体：{names}`、…）；无 label 用 id。
- 当前会话：多一行 `此会话当前已打开，删除后将返回新会话页面。`。
- 彻底删除 / 清空：`tone="warning"`（18px 琥珀警告图标）、红字红描边按钮；单批确认与清空确认。
- Toast：复刻原生 Toast（`role="alert"`，body portal，z-index 1100，`pointer-events:none`，动作可点）；撤销 Toast `holdMs:6000`，文字 `会话已移入回收站，可` + `撤销` + `或` + `打开回收站`；`撤销` → `restore(batchId)`；`打开回收站` → 关 Toast + `selectPanel('session-delete')`；短提示 3000ms；warning 托特用于失败；同刻只显示最新一条。
- 回收站页：`DESIGN.md §5.6`：标题 `回收站`、说明（7 天）、`清空回收站` 头部按钮（32px、红字红描边）、行（40px 图标、标题+`N 个会话` 标签、meta、`恢复`/`彻底删除` sm 按钮）、空态（`回收站为空` + 说明 + `返回会话`）、骨架、错误通知条+重试、行内进行中/错误。列表数据来自 `listTrash`；操作后局部更新并刷新。
- 工作区批量弹窗（`openBatchDialog`）：
  - 标题：`清理本工作区会话`；说明：`选择要移入回收站的会话。运行中的会话会先停止其工作；子代理会话随父会话一并移入。`
  - 数据：`workspacePlan({workspaceId, titles})`；`titles` 从 `ctx.sessions.list.getSnapshot().byId` 取 `displayTitle`。
  - 列表：每行 checkbox + 标题 + 徽标（`运行中` / `已归档` / `含 N 个子智能体`）+ 大小（可选）；支持 `全选` / `取消全选`；默认全不选；`canDelete=false` 行禁用并显示原因；loading 骨架；错误 + 重试。
  - Footer：`取消` / `移入回收站（N）`（红字灰描边，A；N=选中数，0 或 loading 时禁用）。
  - 确认：`deleteBatch` NDJSON 流；弹窗切为进度态：`正在移入回收站… x/y`，逐项结果（成功/失败原因）；进行中禁关；全部完成后：若失败=0 → 关闭 + 6s 撤销 Toast（batch 可能多个；`撤销` 逐个 restore 或仅恢复最后？约定：多批成功时撤销动作恢复所有成功 batch，任一失败则提示）；若失败>0 → 留在弹窗显示失败行 + `重试失败项` + `完成`（成功项已生效）。当前会话被删同样在关闭后 `startSession()`。刷新 `sessions.refresh()`。
  - 若所有选中项成功且包含当前会话，先关弹窗再导航。
- 图标：全部内联 SVG（`currentColor`，`aria-hidden`）；菜单用原生 `trash-outline` 几何；不引入图片资源。
- 样式：只引用 `--dsw-alias-*`、`--dsw-radius-*`、`--dsw-elevation-*`、`--dsw-shadow-*`、`--dsw-specific-sidebar-fill`、`--dsw-menu-surface-fill` 等原生 token（可加 fallback）；不硬编码颜色（透明/白色对勾等 artwork 除外）。Modal 尺寸、按钮、菜单、Toast 精确值见 `DESIGN.md §5`。
- 无障碍：dialog `role="dialog" aria-modal="true" aria-label`；遮罩 `aria-hidden`；Tab 圈定；Esc/遮罩关闭（busy 否）；关闭回焦；checkbox 用原生 `<input type="checkbox">` 或自绘 `role="checkbox"` + `aria-checked`；`aria-live` 状态。

### 4.3 Client 错误映射
`error.code` 去掉 `session-delete/` 前缀后映射；未识别 code 用 `删除失败：{error.message}`。至少覆盖：`not-found`、`invalid-session-id`、`unreadable-log`、`path-invalid`、`live-session`、`active-work`、`stop-timeout`、`stop-failed`、`release-unsupported`、`release-failed`、`move-failed`、`rollback-failed`、`trash-write-failed`、`trash-busy`、`busy`、`restore-not-found`、`restore-conflict`、`restore-unavailable`、`purge-failed`、`forbidden`。中文/英文各一份。

## 5. 测试与完成标准

- Host 单测（`node test/host.test.mjs`，纯 Node、无子进程、临时目录作为 DSH_HOME；不得触碰真实 `~/.dsh`）覆盖：
  1. 路径/ID 校验与越界拒绝；
  2. `plan`（空闲/运行中/有子代理/无落盘 live）；
  3. `delete` 成功：目录移入 trash、batch.json、workspace detach/pin/unarchive、`api-session/removed` 发出、`listTrash` 列出；
  4. 运行中：stop 后删除；stop 超时/失败整体中止且**无文件移动**、归档位回滚；
  5. 热会话 `livePolicy:'auto'` 释放路径（用形状匹配的 fake agents/sessions）与失败中止；`refuse` 拒绝；
  6. 子代理级联（只跟 subagent；side/fork 不跟）；
  7. `restore` 成功（目录搬回、workspace 重挂/位置、归档/置顶恢复、批次删除）与冲突拒绝；
  8. `purge` / `empty` 删除文件与 projcache，`allowPermanentDelete:false` 拒绝；
  9. `deleteBatch` 聚合/NDJSON、部分失败、信封非法整包拒绝；
  10. `workspacePlan` 成员/标题/排序/排除子代理；
  11. staging/启动恢复（制造 `preparing`/`staging`/`committing` 批次后调用 cleanup/启动逻辑，验证回滚/前滚）。
- Client 测试（`node test/client.test.mjs`，用 mock `window.__ModuleLoader__`、mock React/ReactDOM 或纯函数 + 注册断言；不依赖真实浏览器）覆盖：
  - `apply` 注册：contextMenus（session + workspace）、icon、overlay、main、sidebar.panellist、locale、style 清理；
  - 菜单 resolve 返回正确 action（danger/order/afterContent/label/icon）；
  - 工作区菜单 resolve；
  - fetch 封装：envelope 解析、NDJSON 解析、错误映射；
  - 文案表 zh/en key 完整性（同一 key 集）；纯函数（格式化剩余天数/日期、活动列表文案、错误映射）优先。
- 运行方式：纯 Node 脚本（`node test/xxx.test.mjs`），避免 `node --test` 子进程在受限环境下的 spawn 问题；测试结束必须清理临时目录、无挂起定时器。
- 完成后各自报告：文件、测试命令与结果、未验证项、与契约任何偏差。
