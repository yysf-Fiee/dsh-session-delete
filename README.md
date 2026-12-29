# 会话回收站（Session trash）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

为 DeepSeek Harness（DSH）补上「删除会话」与可恢复的回收站。

仓库：<https://github.com/yysf-Fiee/dsh-session-delete>

- **会话菜单 / 右键菜单**：在「归档会话」之后新增红色危险项「删除会话」。
- **回收站**：删除默认移入本机回收站，保留 **7 天**，期间可恢复；也可彻底删除或清空。
- **工作区批量清理**：工作区右键菜单新增「清理本工作区会话…」，勾选多个会话一次移入回收站，带流式进度与失败重试。
- **撤销**：删除成功后弹出 6 秒 Toast，可「撤销」或「打开回收站」。
- **侧栏「回收站」面板**：与原生「插件」「自动化任务」同族的独立管理面板。

> 适用于 DSH `0.3.0-rc.2`（`engines.dsh: ^0.3.0-rc.2`）；在 Desktop profile 的 Web GUI 上设计与验证。真实 GUI 验收记录见 [`docs/GUI-ACCEPTANCE.md`](docs/GUI-ACCEPTANCE.md)。

## 侧栏多选（实验性 Web 扩展）

点击侧栏标题旁的多选按钮，或用 Ctrl / Cmd 单击会话。单击行或复选框切换选择；Shift 单击按当前已显示的行顺序跨组连续选择或取消选择。Esc、取消或打开搜索会退出多选。

工作区复选框支持全选、部分选中和取消全选。顶部全选覆盖当前归档筛选下的所有可选主会话，**包括折叠和未加载到列表中的行**，不局限于可见范围。顶部单独提示未展开的已选数。归档另行确认，不停止活动会话。删除先逐项预检，确认窗口中可再次调整，仅提交最后勾选且允许删除的会话。

这个入口依赖 Web 侧栏的树行标记和归档筛选存储格式，并非稳定的行插槽 API；缺少相应标记时请使用原有右键菜单。下方旧版截图不包含本扩展。

## 界面截图（真实 DSH Desktop）

以下截图来自 2026-12-16 在 DSH `0.3.0-rc.2` Desktop 中对 **GitHub 安装版 v0.1.0** 的实机验收（Windows，1924×1234 窗口）。测试会话均在验收后清理；涉及验收前既有回收站条目的两处已做马赛克处理。完整截图与逐项结果见 [`docs/GUI-ACCEPTANCE.md`](docs/GUI-ACCEPTANCE.md)。

| 会话菜单：删除会话 | 运行中会话：停止并删除 |
|---|---|
| ![会话菜单](docs/screenshots/01-session-menu.jpg) | ![运行中删除确认](docs/screenshots/04-delete-dialog-running.jpg) |

| 删除成功 Toast（可撤销） | 回收站面板 |
|---|---|
| ![撤销 Toast](docs/screenshots/05-toast-undo.jpg) | ![回收站](docs/screenshots/07-recycle-bin.jpg) |

| 工作区菜单：批量清理 | 批量选择（已选 2 项） |
|---|---|
| ![工作区菜单](docs/screenshots/10-workspace-menu.jpg) | ![批量选择](docs/screenshots/11-batch-select.jpg) |

| 浅色主题：删除确认 | 浅色主题：回收站 |
|---|---|
| ![浅色删除弹窗](docs/screenshots/13-light-delete-dialog.jpg) | ![浅色回收站](docs/screenshots/15-light-recycle-bin.jpg) |

## 安装

### 从 GitHub 安装（推荐）

在 DSH 的 **设置 → 插件 → 添加插件** 中粘贴仓库地址：

```
https://github.com/yysf-Fiee/dsh-session-delete
```

插件管理器会通过 pnpm 拉取仓库、校验 `engines.dsh`，并按包内 `cordis.patch.yml` 启用 bundle。安装/重载后刷新页面或等待 Client HMR；会话菜单项与侧栏「回收站」行即可出现。

也可以固定到 tag（发布 tag 后可用）：

```
https://github.com/yysf-Fiee/dsh-session-delete#v0.1.0
```

> 本插件**未发布到 npm**；npm 上的 `dsh-session-delete` 是另一个项目，请不要用 `npm install dsh-session-delete` 安装本插件。

### 本地目录安装（开发）

```powershell
git clone https://github.com/yysf-Fiee/dsh-session-delete.git
```

然后在 **设置 → 插件 → 添加插件** 选择克隆下来的本地目录。也可以把该目录复制到任意位置后作为本地插件目录添加。

**卸载**：在插件页停用/移除本插件即可。回收站数据不会被自动删除（见「卸载与数据」）。

## 使用

### 删除单个会话

1. 在侧栏会话行点击「…」（或右键）→ **删除会话**。
2. 弹窗会说明将移入回收站、保留天数与随行内容（子代理、定时提醒等）：
   - 空闲会话：`删除会话` → `删除会话`；
   - 运行中的会话：列出将被停止的工作（回合 / 子智能体 / 后台任务 / 定时提醒），按钮为 `停止并删除`；
   - 当前打开的会话：多一行说明，删除后返回新会话页面。
3. 确认后会话立即从列表消失，顶部出现 6 秒 Toast：`会话已移入回收站，可 撤销 或 打开回收站`。

### 工作区批量清理

1. 在侧栏工作区行右键 → **清理本工作区会话…**。
2. 弹窗列出该工作区的会话（标题、运行中/已归档/子代理数量），勾选后可 `全选`；`移入回收站（N）`。
3. 执行时显示实时进度 `x/y` 与逐项结果；失败的项保留在列表里，可 `重试失败项`；成功的项已生效。
4. 批量成功同样提供 6 秒撤销（逐个恢复本批次的回收站批次）。

### 回收站

- 入口：侧栏「回收站」；或 Toast 的「打开回收站」。
- 每行：标题、会话数、原工作区、删除时间、剩余天数、子代理数量；操作 `恢复` / `彻底删除`。
- 页头 `清空回收站`；`彻底删除` 与 `清空` 都会先弹出 warning 确认（不可恢复）。
- 回收站为空时显示空态与「返回会话」。
- 到期批次由 Host 启动后及每小时自动清理（`maintenanceIntervalMinutes`）。

## 行为说明

| 项 | 行为 |
|---|---|
| 删除语义 | 移入 `<DSH_HOME>/data/session-delete/trash/<batchId>/`（本机）；默认保留 7 天（`retentionDays`，1–3650） |
| 运行中会话 | 先停止（官方 stop 接缝），停不下来整体中止、**一个文件不动**；已停止的工作不会自动恢复 |
| 当前打开的会话 | 允许删除；成功后回到新会话视图；撤销后会话回到列表（不自动重新打开） |
| 热会话 / 释放 | 0.3.0-rc.2 没有公开的按会话释放 API。默认 `livePolicy:'auto'`：先官方 stop；仍驻留时用能力探测的私有 teardown 释放，释放失败/不可用则**中止并回滚**（绝不移动仍被内存持有的日志目录）。`refuse` 最保守；`archive-and-delete` 为显式 opt-in 的社区策略（保留归档位隐藏、接受重启后消失） |
| 子代理 | 仅级联 `origin === 'subagent'` 的后代；侧对话（`side`）、`rewind`、普通 fork 不连带 |
| 定时提醒 | 活跃任务由停止流程删除；paused/ended 且指向该会话的按 `cleanScheduleTasks` 清理（默认 `all-targeting`）；**恢复时不重建**，弹窗会提前说明 |
| 附件 | 共享内容寻址、跨会话共享、无 GC API → **不自动删除**；删除会话不会释放附件占用 |
| 投影缓存 | 派生数据；回收站阶段保留，purge 时尽力删除；残留不会使会话复活 |
| 工作区 | 删除会话只移除工作区记账、归档与置顶位，**不删除工作区**，也不动项目文件 |
| 恢复 | 恢复时把目录搬回原位置并重新挂回原工作区、恢复归档/置顶状态；**原工作区已被删除时不重建工作区**：文件仍恢复并提示，会话进入「未分组」；计划任务不重建 |
| 刷新 | Host 发 `api-session/removed` + 工作区 follow 流 + 客户端 `sessions.refresh()`；不整页刷新 |
| 空白/未落盘会话 | 仍在内存、尚无落盘日志的空白会话：停止/释放后清理记账，不建回收站批次（无撤销） |
| 权限 | 操作走 `POST /api/session-delete` 精确路由，仅 owner Peer 可达；共享链接 / 非 owner 返回 403 |
| 数据位置 | 回收站：`<DSH_HOME>/data/session-delete/trash/`；日志原目录被整目录移入；`batch.json` 记录标题快照、成员、原工作区位置、归档/置顶状态、到期时间 |
| 卸载与数据 | **卸载/停用插件保留回收站数据**；需要在卸载前清空或手动删除 `data/session-delete/trash/`。重装后可继续看到旧批次（同一 `trashRoot` 下） |
| 多进程 | 仅支持单个 Host 进程使用该 `DSH_HOME`；多进程共享同一 home 的并发写不在支持范围 |

## 配置

在 `cordis.patch.yml` 的插件行 `config` 里覆盖（全部可省略；未知键忽略）：

```yaml
- insert:
    - id: session-delete
      name: '@local/session-delete'
      config:
        retentionDays: 7
        # trashRoot: 'D:\path\to\trash'
        livePolicy: auto          # auto | refuse | archive-and-delete
        stopTimeoutMs: 15000
        maxBatchItems: 100
        purgeOnStartup: true
        maintenanceIntervalMinutes: 60
        reconcileOrphans: true
        cleanScheduleTasks: all-targeting  # active-only | all-targeting | none
        allowPermanentDelete: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `retentionDays` | `7` | 回收站保留天数（1–3650） |
| `trashRoot` | `<DSH_HOME>/data/session-delete/trash` | 回收站根目录；不得位于 sessions 根内或等于会话目录；改路径前先清空/迁移旧批次 |
| `livePolicy` | `'auto'` | 驻留会话处理策略（见上） |
| `stopTimeoutMs` | `15000` | 等待运行中工作停止的上限；超时中止 |
| `maxBatchItems` | `100` | 工作区批量一次最多 root 数（1–500） |
| `purgeOnStartup` | `true` | 启动后清理过期批次 |
| `maintenanceIntervalMinutes` | `60` | 到期/孤儿记账维护周期（1–1440） |
| `reconcileOrphans` | `true` | 清理“无日志且非 live”的归档/置顶悬空 id |
| `cleanScheduleTasks` | `'all-targeting'` | 计划任务清理策略 |
| `allowPermanentDelete` | `true` | 设为 `false` 时禁用「彻底删除 / 清空回收站」**以及到期自动清理**（回收站只增不减，需重新开启后才能释放空间） |

## 验证状态

- 自动化测试（Node 24，纯 Node、无第三方测试框架）：`node test/host.test.mjs` **35/35**、`node test/client.test.mjs` **49/49**；Host 测试使用临时 `DSH_HOME`，不触碰真实会话。
- **GitHub 安装版**（`github:yysf-Fiee/dsh-session-delete#v0.1.0`）已在 DSH `0.3.0-rc.2` Desktop profile 中安装并验证：Host row active、`main` / `sidebar.panellist` / `shell.overlay` / `contextMenu.icon` 四处注册 active。
- **真实 GUI 验收**（2026-12-16）：已实际点击验证会话菜单、空闲/当前/运行中删除弹窗、先停后删、6 秒撤销、回收站列表/恢复/彻底删除、清空弹窗、工作区批量选择与执行、Esc 关闭、明暗主题与当前会话导航；逐项结果与未覆盖项见 [`docs/GUI-ACCEPTANCE.md`](docs/GUI-ACCEPTANCE.md)。清空回收站的最终确认、批量部分失败/重试/撤销、子代理与定时任务清理等由 Host/组件测试覆盖，未在真实 GUI 中执行。

## 兼容性与限制

- 仅针对 DSH `0.3.0-rc.2` 设计与测试；`engines.dsh: ^0.3.0-rc.2`（接受 0.3.0-rc.2 / 0.3.0 / 0.3.x，拒绝 0.4.0）。
- 依赖若干半公开/私有 Host 形状（尤其是热会话释放、投影缓存路径）；全部集中在 Host 适配层并做能力探测：形状不符时宁可拒绝并给出原因，不降级为直接 `rm -rf`。升级 DSH 后请先跑测试并核对 `CONTRACT.md` 与 `docs/DETAIL.md`。
- 回收站日志明文保存在本机（与原始会话日志同级）；不加密、不上传。
- v1 不包含：附件 GC、spill 文件迁移、回收站导出/导入、agent 删除工具、原位侧栏多选、搜索/筛选回收站、批量大小/容量上限（`maxTrashBytes`）。工作区批量使用弹窗勾选，不写侧栏 DOM。
- 仅支持单 Host 进程；同一 `DSH_HOME` 被多个 Host 同时写入的场景未支持。
- 原工作区已被删除时不会重建工作区；恢复的会话进入「未分组」，需要时请重新添加对应工作区目录。
- **热会话释放依赖当前版本未公开的内部形状**（`agents.store`/`detachEntered`、`sessions.liveEntryFor`/`entry.detach`、`persistence.tracker.openHandles`、`agent.scope`、`Workspace.record`）；全部经运行时能力探测，形状不符时删除会以 `release-unsupported` 中止并回滚，不会移动仍被内存/句柄持有的日志。仅在 `0.3.0-rc.2` 上核对与测试；DSH 升级后请先跑测试。
- 回收站里若出现**损坏条目**（`batch.json` 不可解析/校验失败），界面无法恢复或彻底删除它；请按界面提示手动删除 DSH 数据目录下 `data/session-delete/trash/<batchId>` 文件夹。损坏条目不会被自动清理。
- 极端失败（提交阶段连续写失败/去记账失败）可能让批次短暂停留在未完成状态；Host 的启动/周期维护会自动前滚或回滚，通常无需手动处理；必要时重启 DSH 触发恢复。
- Windows 上若会话目录仍被其他进程/句柄持有，整目录 `rename` 到回收站会失败；此时删除中止并回滚（不会半删除）。关闭占用后重试即可。

## 开发与测试

```powershell
git clone https://github.com/yysf-Fiee/dsh-session-delete.git
cd dsh-session-delete
node test/host.test.mjs
node test/client.test.mjs
```

- Host 测试：临时 `DSH_HOME` + 假 ctx + 真实文件系统；不触碰真实 `~/.dsh`。
- Client 测试：mock `window.__ModuleLoader__` 与 React/ReactDOM，验证注册、菜单 resolve、fetch/NDJSON、文案 key 完整性等。
- 接口契约与实现细节：[`CONTRACT.md`](CONTRACT.md)、[`docs/DETAIL.md`](docs/DETAIL.md)；真实 GUI 验收记录：[`docs/GUI-ACCEPTANCE.md`](docs/GUI-ACCEPTANCE.md)；第三方署名：[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- 当前包名为 `@local/session-delete`（本地/个人插件习惯）；如需发布 npm 或避免与其他社区插件重名，建议改为自己的 scope（例如 `@yysf-fiee/dsh-session-delete`）并同步 `cordis.patch.yml` 与 `client.js` 的模块 id。

## 许可

MIT。第三方署名与参考见 `THIRD_PARTY_NOTICES.md`。
