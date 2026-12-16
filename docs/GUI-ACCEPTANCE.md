# 真实 GUI 验收记录（2026-12-16）

本记录是对 **从 GitHub 安装的 v0.1.0** 在真实 **DeepSeek Harness Desktop（0.3.0-rc.2）** 中进行的界面验收，以及随附的实机截图说明。

> 截图均为真实 DSH 窗口（1924×1234，Windows，150% 缩放），未使用设计稿或模拟图。
> 测试会话全部为本次验收临时创建，验收后已清理；截图中与本次验收无关的既有回收站条目已做马赛克处理。

## 1. 安装验证（GitHub 安装版）

1. 在插件管理器中移除本地链接安装（`link:E:\dsh_design\dsh-session-delete`），清理残留 junction 后，从 GitHub 安装固定 tag：

   ```
   https://github.com/yysf-Fiee/dsh-session-delete#v0.1.0
   ```

2. 安装结果：
   - profile 依赖：`"@local/session-delete": "github:yysf-Fiee/dsh-session-delete#v0.1.0"`
   - `node_modules/@local/session-delete` 为真实目录（非链接），共 21 个发布文件（`files` 白名单内的 `client.js`、`host/**`、`locale`、`docs`、`icon.svg`、`README`、`LICENSE` 等；不含测试与开发契约）。
   - `plugin_manager`：`@local/session-delete` 0.1.0 enabled/installed；Host row `include:session-delete` 为 `active`。
   - `cordis_inspect` Client Slots：`sidebar.panellist`（id `session-delete`，order 30）、`main`（key `session-delete`）、`shell.overlay`（id `session-delete.overlay`，order 40）、`contextMenu.icon`（key `sessionDelete.trash`）均为 `active`。

结论：**GitHub 安装版可正常安装、启用并加载 Client 界面**。

## 2. 验收数据

在 `dsh_design` 工作区临时创建并用于验收的会话：

| 标记 | 会话标题 | 用途 |
|---|---|---|
| A | GUI验收A就绪确认 | 当前会话删除；之后用于回收站恢复、批量清理 |
| B | GUI验收B就绪确认 | 空闲非当前会话删除、回收站彻底删除 |
| C | 界面验收C就绪确认 | 6 秒撤销；之后用于工作区批量 |
| D | 等待90秒休眠命令并回复D完成 | 运行中（后台 `Start-Sleep -Seconds 90`）删除 / 停止 |
| E | GUI验收E就绪确认 | 当前空闲会话删除 |
| Light | 浅色验收就绪确认 | 浅色主题下的删除弹窗 / Toast / 回收站 |

回收站中另有一条**验收开始前已存在**的批次（`目前我发现deepseekharness的工作（1）`，删除于 16:00），本次验收**未恢复、未删除**，并在截图 `07`、`15` 中对该行做了马赛克处理。

## 3. 验收结果

| # | 场景 | 结果 | 观察与证据 |
|---|---|---|---|
| 1 | 会话「…」/右键菜单 | ✅ 通过 | 菜单顺序：置顶会话、重命名、标为未读、分叉会话、复制 Session ID、在应用中打开、归档会话、**删除会话**（最后一项、红色、垃圾桶图标、位于归档之后并带分隔）。`01-session-menu.jpg` |
| 2 | 工作区右键菜单 | ✅ 通过 | 菜单：重命名、在文件夹显示、归档所有会话、删除工作区、**清理本工作区会话…**（最后一项）。`10-workspace-menu.jpg` |
| 3 | 空闲非当前会话删除 | ✅ 通过 | 标题「删除会话」；正文“GUI验收B就绪确认”将移入回收站，7 天内可恢复；按钮 取消 / 删除会话。确认后行消失，顶部 Toast：`会话已移入回收站，可 撤销 或 打开回收站`；回收站出现该批次。`02-delete-dialog-idle.jpg`、`05-toast-undo.jpg` |
| 4 | 当前会话删除 | ✅ 通过 | 标题「删除当前会话？」；额外说明“此会话当前已打开，删除后将返回新会话页面。”；确认后自动回到新会话页（探索未至之境）。分别用 A 与 E 验证两次。`03-delete-dialog-current.jpg` |
| 5 | 运行中会话删除（先停后删） | ✅ 通过 | 标题「停止并删除此会话？」；正文说明先停止工作、移入回收站、7 天内可恢复、被停止工作不会继续；活动列表显示「进行中的回合」「1 个后台任务：Start-Sleep -Seconds」；按钮 取消 / 停止并删除。确认后 Toast：`已停止并移入回收站，可 撤销 或 打开回收站`；后台 sleep 任务被停止（无残留进程），会话从侧栏消失并进入回收站。`04-delete-dialog-running.jpg`、`06-toast-stopped.jpg` |
| 6 | 6 秒撤销 Toast | ✅ 通过 | 删除 C 后在 6 秒内点击「撤销」：Toast 切换为「会话已恢复」，C 回到侧栏原位置，回收站不再含 C。 |
| 7 | 回收站面板（暗色） | ✅ 通过 | 侧栏「回收站」打开独立主面板；按删除时间倒序显示批次、会话数、原工作区、删除时间、剩余 7 天；操作 恢复 / 彻底删除；页头 清空回收站；底部说明卸载保留。`07-recycle-bin.jpg` |
| 8 | 回收站恢复 | ✅ 通过 | 对 A 点击「恢复」：该行从回收站移除，A 回到 `dsh_design` 工作区原位置（排序正确）；无错误提示。 |
| 9 | 彻底删除（warning 确认） | ✅ 通过 | 点击「彻底删除」→ 弹窗标题「彻底删除会话？」（警告图标），“……及其全部消息记录将被永久删除”，按钮 取消 / 彻底删除。确认后批次从列表消失；对 B、A、C、D、E、Light 均执行成功。`08-purge-dialog.jpg` |
| 10 | 清空回收站弹窗 | ⚠️ 仅验证弹窗 | 点击「清空回收站」→ 标题「清空回收站？」+ “回收站中的 4 个会话将被永久删除，无法恢复。”+ 取消 / 清空回收站。**未点击最终确认**：当时回收站含一条与验收无关的既有批次，为避免误删用户数据而取消。清空的实际执行由 Host/组件测试覆盖。`09-empty-dialog.jpg` |
| 11 | 工作区批量清理 | ✅ 通过 | 工作区右键 →「清理本工作区会话…」→ 弹窗列出 6 个会话（标题、大小、运行中/已归档/含 7 个子智能体徽标、复选框）；初始「已选 0 项」；点选 C、A 两行后「已选 2 项」；点击「移入回收站（2）」→ 弹窗关闭、Toast `会话已移入回收站，可 撤销 或 打开回收站`、C/A 从侧栏消失。两个小会话执行过快，未捕获中间进度帧（进度 UI 由渲染测试覆盖）。`11-batch-select.jpg`、`12-batch-toast.jpg` |
| 12 | 键盘 / 取消 | ✅ 基本通过 | 弹窗内「取消」按钮正常关闭；对工作区批量弹窗按 `Esc` 成功关闭并回到会话页。焦点陷阱 / 初始焦点 / Tab 循环 / 回焦由组件渲染测试覆盖，本次未用读屏逐项验证。 |
| 13 | 浅色 / 深色主题 | ✅ 通过 | 用户菜单 → 设置 → 通用设置 → 外观，切换「浅色」：删除弹窗、Toast、回收站均正常渲染；随后切回「深色」。截图亮度校验：暗色约 21，浅色约 250。`13-light-delete-dialog.jpg`、`14-light-toast.jpg`、`15-light-recycle-bin.jpg` |
| 14 | 清理与收尾 | ✅ 完成 | 所有测试会话与测试批次已删除/彻底删除；回收站仅保留验收前既有批次；DSH 恢复为深色主题并停留在当前会话。 |

## 4. 截图索引（`docs/screenshots/`）

| 文件 | 内容 | 主题 |
|---|---|---|
| `01-session-menu.jpg` | 会话菜单：删除会话位于归档之后 | 暗 |
| `02-delete-dialog-idle.jpg` | 空闲非当前会话删除确认 | 暗 |
| `03-delete-dialog-current.jpg` | 当前会话删除确认（含返回新会话说明） | 暗 |
| `04-delete-dialog-running.jpg` | 运行中会话：停止并删除 + 活动列表 | 暗 |
| `05-toast-undo.jpg` | 6 秒撤销 Toast | 暗 |
| `06-toast-stopped.jpg` | 已停止并移入回收站 Toast | 暗 |
| `07-recycle-bin.jpg` | 回收站（多条测试批次） | 暗 |
| `08-purge-dialog.jpg` | 彻底删除 warning 弹窗 | 暗 |
| `09-empty-dialog.jpg` | 清空回收站 warning 弹窗（仅弹窗） | 暗 |
| `10-workspace-menu.jpg` | 工作区菜单：清理本工作区会话… | 暗 |
| `11-batch-select.jpg` | 批量弹窗：已选 2 项 | 暗 |
| `12-batch-toast.jpg` | 批量完成后的撤销 Toast | 暗 |
| `13-light-delete-dialog.jpg` | 浅色主题：删除确认弹窗 | 浅 |
| `14-light-toast.jpg` | 浅色主题：6 秒撤销 Toast | 浅 |
| `15-light-recycle-bin.jpg` | 浅色主题：回收站 | 浅 |

## 5. 本次未在真实 GUI 覆盖（由自动化测试 / 后续迭代覆盖）

- 清空回收站的**最终确认执行**（原因见 #10）。
- 工作区批量**部分失败 / 重试失败项 / 批量撤销**；本次仅验证成功路径（两个小会话执行过快，未捕获进度中间态）。
- 子代理级联（真实子代理会话随父删除/恢复）与定时提醒清理；本次未创建带子代理/定时任务的测试会话（现有 live 会话未被触碰）。Host 单测覆盖。
- 回收站 `restore-conflict` / `purge-failed` / 损坏条目等异常状态；Host 与组件测试覆盖。
- 长活动列表 / 弹窗滚动极端情况；渲染测试覆盖。
- 403 / 网络失败 / 损坏响应等错误路径；单元与契约测试覆盖。
- 375px 窄窗口布局、读屏、多标签页并发、Windows 文件占用、DSH 重启恢复与 GitHub 更新流程。
- 卸载后重装查看旧批次（数据路径与保留策略由 Host 测试与文档覆盖）。

## 6. 复现方式

```powershell
# 在 DSH 插件页添加 GitHub 安装地址（固定 tag）
# https://github.com/yysf-Fiee/dsh-session-delete#v0.1.0
# 然后按 README「验证状态」与 docs/DETAIL.md「验证范围」在真实 GUI 中复核。
```

自动化回归命令见仓库 README「验证状态」；本次验收同时复跑：Host **35/35**、Client **49/49**（Node 24，临时 `DSH_HOME`，不触碰真实会话）。
