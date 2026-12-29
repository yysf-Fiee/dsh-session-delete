/**
 * 会话回收站 / Session trash — Client half.
 *
 * Registers (all through official extension points):
 *  - contextMenus: session "删除会话" (order 700, afterContent) + workspace "清理本工作区会话…" (order 400)
 *  - contextMenu.icon: keyed 14px trash glyph
 *  - shell.overlay: single-session confirm (A/B/C), purge/empty warnings, workspace batch dialog, native-style toast
 *  - main: recycle-bin page (key "session-delete")
 *  - sidebar.panellist: "回收站" nav row (id "session-delete", order 30)
 *  - locale: namespace "sessionDelete" (zh key baseline, complete en)
 *
 * Zero third-party dependencies; use the shell's Tooltip when available.
 *
 * Modal / Button / Toast markup, CSS values and focus behavior are adapted from
 * DSH 0.3.0-rc.2 `dsh-client-ui-primitives` (MIT), with `dsh-sd-` prefixed class names;
 * the trash glyph geometry is copied from the same version's `icons/artwork.ts`.
 * See THIRD_PARTY_NOTICES.md.
 */
window.__ModuleLoader__.load({
  id: '@local/session-delete',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    let Tooltip;
    try { Tooltip = require('@deepseek-ai/dsh-client-ui-primitives/client').Tooltip; }
    catch { /* Older shells still show the scope and expose the hint via aria-label. */ }
    const h = React.createElement;
    // The selection controls predate the React overlay. Forward only Tooltip's
    // anchor events to these owned elements, without a second root or wrappers.
    const SelectionAnchor = React.forwardRef(function SelectionAnchor(props, ref) {
      const el = props.element;
      React.useLayoutEffect(() => {
        const attach = node => {
          if (typeof ref === 'function') ref(node);
          else if (ref) ref.current = node;
        };
        attach(el);
        const events = ['PointerEnter','PointerLeave','PointerDown','Click','Focus','Blur'];
        for (const name of events) el.addEventListener(name.toLowerCase(), props['on'+name]);
        return () => {
          for (const name of events) el.removeEventListener(name.toLowerCase(), props['on'+name]);
          attach(null);
        };
      }, [el, props, ref]);
      return props.children || null;
    });
    const useIsoLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect;

    const NS = 'sessionDelete';
    const ENDPOINT = 'api/session-delete';
    const ICON_KEY = 'sessionDelete.trash';
    const PANEL_ID = 'session-delete';
    const OVERLAY_ID = 'session-delete.overlay';
    const HOLD_LONG = 6000;
    const HOLD_SHORT = 3000;
    const FADE_MS = 1000;
    const DEFAULT_RETENTION_DAYS = 7;
    const DAY_MS = 86400000;

    /* ------------------------------------------------------------------ *
     * Copy (zh is the key baseline; en mirrors every key)
     * ------------------------------------------------------------------ */

    const ZH = {
      'menu.deleteSession': '删除会话',
      'menu.cleanupWorkspace': '清理本工作区会话…',

      'dialog.close': '关闭',
      'dialog.cancel': '取消',
      'dialog.retry': '重试',
      'dialog.loading': '正在检查会话…',
      'dialog.delete.title': '删除会话',
      'dialog.delete.desc': '“{title}”将移入回收站，{days} 天内可恢复。',
      'dialog.delete.action': '删除会话',
      'dialog.running.title': '停止并删除此会话？',
      'dialog.running.desc': '“{title}”仍有正在进行的工作。删除会先停止这些工作；会话将移入回收站，可在 {days} 天内恢复，被停止的工作不会自动继续。',
      'dialog.running.action': '停止并删除',
      'dialog.current.title': '删除当前会话？',
      'dialog.current.note': '此会话当前已打开，删除后将返回新会话页面。',
      'dialog.subagentsNote': '子代理会话会随同一批移入回收站。',
      'dialog.schedulesNote': '指向该会话的 {n} 条定时提醒会被取消，恢复时不会自动重建。',
      'dialog.purge.title': '彻底删除会话？',
      'dialog.purge.desc': '“{title}”及其全部消息记录将被永久删除，无法恢复。',
      'dialog.purge.action': '彻底删除',
      'dialog.empty.title': '清空回收站？',
      'dialog.empty.desc': '回收站中的 {n} 个会话将被永久删除，无法恢复。',
      'dialog.empty.action': '清空回收站',
      'dialog.pendingDelete': '正在删除会话…',
      'dialog.pendingStop': '正在停止并删除…',
      'dialog.pendingPurge': '正在彻底删除会话…',
      'dialog.pendingEmpty': '正在清空回收站…',

      'activity.label': '将被停止的工作',
      'activity.turn': '进行中的回合',
      'activity.subagents.one': '{n} 个运行中的子智能体：{names}',
      'activity.subagents.other': '{n} 个运行中的子智能体：{names}',
      'activity.jobs.one': '{n} 个后台任务：{names}',
      'activity.jobs.other': '{n} 个后台任务：{names}',
      'activity.schedules.one': '{n} 条定时提醒：{names}',
      'activity.schedules.other': '{n} 条定时提醒：{names}',
      'activity.other.one': '{n} 项其他工作（{kind}）',
      'activity.other.other': '{n} 项其他工作（{kind}）',
      'activity.separator': '、',
      'activity.unnamed': '未命名',
      'activity.andMore': '等 {n} 个',
      'activity.unreadable': '无法读取正在运行的工作；删除前仍会尝试停止并确认。',
      'activity.otherGeneric.one': '{n} 项其他工作：{names}',
      'activity.otherGeneric.other': '{n} 项其他工作：{names}',

      'toast.trashed': '会话已移入回收站，可',
      'toast.stoppedAndTrashed': '已停止并移入回收站，可',
      'toast.deleted': '会话已删除',
      'toast.undo': '撤销',
      'toast.or': '或',
      'toast.openTrash': '打开回收站',
      'toast.restored': '会话已恢复',
      'toast.restoredUnattached': '会话已恢复，但未能重新挂回原工作区（已放入未分组）',
      'toast.purged': '已彻底删除会话',
      'toast.emptied': '回收站已清空',
      'toast.emptiedSkipped': '已清空可删除的条目，部分条目已跳过',
      'toast.emptyPartial': '部分会话未能删除，请重试',
      'toast.undoFailed': '恢复失败，请重试',
      'toast.deleteFailed': '删除失败：{message}',
      'toast.notFound': '会话已不存在',

      'trash.nav': '回收站',
      'trash.title': '回收站',
      'trash.desc': '已删除的会话会在这里保留 {days} 天，期间可以恢复；到期后自动永久删除。',
      'trash.clear': '清空回收站',
      'trash.restore': '恢复',
      'trash.purge': '彻底删除',
      'trash.sessions.one': '{n} 个会话',
      'trash.sessions.other': '{n} 个会话',
      'trash.subagents.one': '含 {n} 个子智能体会话',
      'trash.subagents.other': '含 {n} 个子智能体会话',
      'trash.meta': '原工作区 {workspace} · 删除于 {date} · 剩余 {days} 天',
      'trash.meta.workspace': '原工作区 {workspace}',
      'trash.meta.deletedAt': '删除于 {date}',
      'trash.meta.days': '剩余 {days} 天',
      'trash.expiringSoon': '剩余 {days} 天',
      'trash.partial': '部分文件未清理',
      'trash.invalid': '此条目已损坏，无法操作',
      'trash.invalidManual': '此条目已损坏，无法通过界面操作；请手动删除 DSH 数据目录下 data/session-delete/trash 中的对应批次文件夹。',
      'trash.state.restoreConflict': '恢复冲突：目标会话已存在或正在运行，处理后可重试',
      'trash.state.purgeFailed': '上次彻底删除未完成，可重试',
      'trash.retryPurge': '重试彻底删除',
      'trash.untitled': '未命名会话',
      'trash.unknownWorkspace': '未分组',
      'trash.foot': '彻底删除或清空后不可恢复。回收站保存在本机；卸载本插件不会自动清除其中的会话。',
      'trash.empty.title': '回收站为空',
      'trash.empty.sub': '在会话菜单里选择“删除会话”后，被删除的会话会出现在这里。',
      'trash.empty.back': '返回会话',
      'trash.error.load': '无法读取回收站，请重试。',
      'trash.error.restore': '恢复失败：{message}',
      'trash.error.purge': '彻底删除失败：{message}',
      'trash.error.empty': '清空回收站失败：{message}',
      'trash.retry': '重试',
      'trash.loading': '正在读取回收站…',
      'trash.restore.pending': '正在恢复…',
      'trash.purge.pending': '正在彻底删除…',
      'trash.list.label': '回收站条目',

      'batch.title': '清理本工作区会话',
      'batch.desc': '选择要移入回收站的会话。运行中的会话会先停止其工作；子代理会话随父会话一并移入。',
      'batch.workspace': '工作区：{workspace}',
      'batch.loading': '正在读取工作区会话…',
      'batch.error.load': '无法读取工作区会话，请重试。',
      'batch.empty': '这个工作区没有可清理的会话。',
      'batch.selectAll': '全选',
      'batch.clearAll': '取消全选',
      'batch.selected': '已选 {n} 项',
      'batch.selectLabel': '选择要移入回收站的会话',
      'batch.running': '运行中',
      'batch.archived': '已归档',
      'batch.subagents': '含 {n} 个子智能体',
      'batch.currentNote': '所选会话包含当前打开的会话，完成后将返回新会话页面。',
      'batch.action': '移入回收站（{n}）',
      'batch.retry': '重试失败项',
      'batch.done': '完成',
      'batch.progress': '正在移入回收站… {done}/{total}',
      'batch.item.pending': '等待中',
      'batch.item.success': '已移入回收站',
      'batch.item.failed': '失败：{message}',
      'batch.summary.partial': '已移入 {ok} 个会话，{failed} 个失败。',
      'batch.summary.allFailed': '没有会话被移入回收站。',

      'error.not-found': '会话不存在，可能已被删除。',
      'error.invalid-session-id': '会话 ID 无效。',
      'error.unreadable-log': '无法读取会话记录，未做任何更改。',
      'error.path-invalid': '会话路径校验失败，未做任何更改。',
      'error.symlink-refused': '会话目录是链接，出于安全考虑已拒绝。',
      'error.live-session': '会话仍在运行或被占用，暂时无法删除。',
      'error.active-work': '会话仍有进行中的工作，无法删除。',
      'error.stop-timeout': '停止会话超时（{seconds} 秒），未做任何更改。',
      'error.stop-timeout.plain': '停止会话超时，未做任何更改。',
      'error.stop-failed': '无法停止会话的工作，未做任何更改。',
      'error.release-unsupported': '当前版本无法安全释放仍在内存中的会话，已中止。',
      'error.release-failed': '无法释放仍在内存中的会话，已中止。',
      'error.move-failed': '移动会话文件失败，已回滚。',
      'error.rollback-failed': '操作失败且回滚未完成，请检查回收站。',
      'error.trash-write-failed': '写入回收站失败。',
      'error.trash-busy': '回收站正忙，请稍后重试。',
      'error.busy': '操作正忙，请稍后重试。',
      'error.restore-not-found': '回收站中找不到该条目。',
      'error.restore-conflict': '会话已存在或正在运行，无法恢复。',
      'error.restore-unavailable': '无法恢复该条目，文件可能已损坏。',
      'error.purge-failed': '彻底删除失败。',
      'error.forbidden': '没有权限执行此操作。',
      'error.bad-request': '请求无效。',
      'error.unsupported-version': '回收站条目版本不受支持。',
      'error.internal': '内部错误，请重试。',
      'error.subagent-cascade-required': '子代理会话需随父会话一并删除。',
      'error.subagent-not-root': '子代理会话不能单独清理。',
      'error.committing': '删除仍在进行中，请稍后重试。',
      'error.not-committed': '回收站条目尚未完成，请稍后重试。',
      'error.workspace-stale': '工作区已变化，请重试。',
      'error.network': '网络错误，请检查连接后重试。',
      'error.incomplete': '部分结果未能确认，请刷新后核对。',
      'error.invalid-response': '服务返回了无法识别的响应。',
      'error.unknown': '未知错误',
      'error.blocked': '当前无法删除此会话。',

      'meta.title': '会话回收站',
      'meta.description': '为会话列表补上可恢复的删除：删除的会话保留 7 天，可随时恢复，也可彻底删除或清空。',
    };

    const EN = {
      'menu.deleteSession': 'Delete session',
      'menu.cleanupWorkspace': 'Clean up sessions in this workspace…',

      'dialog.close': 'Close',
      'dialog.cancel': 'Cancel',
      'dialog.retry': 'Retry',
      'dialog.loading': 'Checking the session…',
      'dialog.delete.title': 'Delete session',
      'dialog.delete.desc': '“{title}” will be moved to the recycle bin and can be restored for {days} days.',
      'dialog.delete.action': 'Delete session',
      'dialog.running.title': 'Stop and delete this session?',
      'dialog.running.desc': '“{title}” still has work in progress. Deleting stops it first; the session goes to the recycle bin for {days} days, and stopped work will not resume on its own.',
      'dialog.running.action': 'Stop and delete',
      'dialog.current.title': 'Delete the open session?',
      'dialog.current.note': 'This session is open. After deleting it, you’ll return to the New session page.',
      'dialog.subagentsNote': 'Subagent sessions move to the recycle bin in the same batch.',
      'dialog.schedulesNote': '{n} scheduled reminders targeting this session will be removed and will not be restored.',
      'dialog.purge.title': 'Permanently delete session?',
      'dialog.purge.desc': '“{title}” and all its messages will be permanently deleted. This cannot be undone.',
      'dialog.purge.action': 'Delete permanently',
      'dialog.empty.title': 'Empty the recycle bin?',
      'dialog.empty.desc': 'The {n} sessions in the recycle bin will be permanently deleted. This cannot be undone.',
      'dialog.empty.action': 'Empty recycle bin',
      'dialog.pendingDelete': 'Deleting session…',
      'dialog.pendingStop': 'Stopping and deleting…',
      'dialog.pendingPurge': 'Permanently deleting session…',
      'dialog.pendingEmpty': 'Emptying the recycle bin…',

      'activity.label': 'Work that will be stopped',
      'activity.turn': 'The turn in progress',
      'activity.subagents.one': '{n} running subagent: {names}',
      'activity.subagents.other': '{n} running subagents: {names}',
      'activity.jobs.one': '{n} background job: {names}',
      'activity.jobs.other': '{n} background jobs: {names}',
      'activity.schedules.one': '{n} scheduled reminder: {names}',
      'activity.schedules.other': '{n} scheduled reminders: {names}',
      'activity.other.one': '{n} other item of work ({kind})',
      'activity.other.other': '{n} other items of work ({kind})',
      'activity.separator': ', ',
      'activity.unnamed': 'unnamed',
      'activity.andMore': 'and {n} more',
      'activity.unreadable': 'Running work couldn’t be read; deleting will still try to stop it first.',
      'activity.otherGeneric.one': '{n} other item of work: {names}',
      'activity.otherGeneric.other': '{n} other items of work: {names}',

      'toast.trashed': 'Session moved to the recycle bin. You can ',
      'toast.stoppedAndTrashed': 'Session stopped and moved to the recycle bin. You can ',
      'toast.deleted': 'Session deleted',
      'toast.undo': 'undo',
      'toast.or': 'or',
      'toast.openTrash': 'open trash',
      'toast.restored': 'Session restored',
      'toast.restoredUnattached': 'Session restored, but it couldn’t be re-attached to its original workspace (now ungrouped)',
      'toast.purged': 'Session permanently deleted',
      'toast.emptied': 'Recycle bin emptied',
      'toast.emptiedSkipped': 'Removable entries emptied; some entries were skipped',
      'toast.emptyPartial': 'Some sessions could not be deleted. Try again.',
      'toast.undoFailed': 'Restore failed. Try again.',
      'toast.deleteFailed': 'Delete failed: {message}',
      'toast.notFound': 'The session no longer exists',

      'trash.nav': 'Recycle bin',
      'trash.title': 'Recycle bin',
      'trash.desc': 'Deleted sessions are kept here for {days} days and can be restored during that time. They are permanently deleted when the period ends.',
      'trash.clear': 'Empty recycle bin',
      'trash.restore': 'Restore',
      'trash.purge': 'Delete permanently',
      'trash.sessions.one': '{n} session',
      'trash.sessions.other': '{n} sessions',
      'trash.subagents.one': 'incl. {n} subagent session',
      'trash.subagents.other': 'incl. {n} subagent sessions',
      'trash.meta': 'Original workspace: {workspace} · Deleted {date} · {days} days left',
      'trash.meta.workspace': 'Original workspace: {workspace}',
      'trash.meta.deletedAt': 'Deleted {date}',
      'trash.meta.days': '{days} days left',
      'trash.expiringSoon': '{days} days left',
      'trash.partial': 'Some files were not removed',
      'trash.invalid': 'This entry is damaged and can’t be used',
      'trash.invalidManual': 'This entry is damaged and can’t be operated from here; delete its batch folder under data/session-delete/trash in the DSH data directory manually.',
      'trash.state.restoreConflict': 'Restore conflict: a session with this ID already exists or is running. Retry after resolving it.',
      'trash.state.purgeFailed': 'The last permanent delete didn’t finish. You can retry.',
      'trash.retryPurge': 'Retry permanent delete',
      'trash.untitled': 'Untitled session',
      'trash.unknownWorkspace': 'Ungrouped',
      'trash.foot': 'Permanently deleted or emptied sessions cannot be recovered. The recycle bin is stored on this computer; uninstalling this plugin does not remove its sessions.',
      'trash.empty.title': 'The recycle bin is empty',
      'trash.empty.sub': 'Choose “Delete session” in a session’s menu, and it will appear here.',
      'trash.empty.back': 'Back to sessions',
      'trash.error.load': 'Couldn’t load the recycle bin. Try again.',
      'trash.error.restore': 'Restore failed: {message}',
      'trash.error.purge': 'Permanently delete failed: {message}',
      'trash.error.empty': 'Emptying the recycle bin failed: {message}',
      'trash.retry': 'Retry',
      'trash.loading': 'Loading the recycle bin…',
      'trash.restore.pending': 'Restoring…',
      'trash.purge.pending': 'Permanently deleting…',
      'trash.list.label': 'Recycle bin entries',

      'batch.title': 'Clean up sessions in this workspace',
      'batch.desc': 'Choose the sessions to move to the recycle bin. Running sessions are stopped first; subagent sessions move with their parent session.',
      'batch.workspace': 'Workspace: {workspace}',
      'batch.loading': 'Loading workspace sessions…',
      'batch.error.load': 'Couldn’t load the workspace sessions. Try again.',
      'batch.empty': 'This workspace has no sessions to clean up.',
      'batch.selectAll': 'Select all',
      'batch.clearAll': 'Clear selection',
      'batch.selected': '{n} selected',
      'batch.selectLabel': 'Choose sessions to move to the recycle bin',
      'batch.running': 'Running',
      'batch.archived': 'Archived',
      'batch.subagents': '{n} subagents',
      'batch.currentNote': 'The selection includes the open session. After it finishes, you’ll return to the New session page.',
      'batch.action': 'Move to recycle bin ({n})',
      'batch.retry': 'Retry failed',
      'batch.done': 'Done',
      'batch.progress': 'Moving to the recycle bin… {done}/{total}',
      'batch.item.pending': 'Waiting',
      'batch.item.success': 'Moved to the recycle bin',
      'batch.item.failed': 'Failed: {message}',
      'batch.summary.partial': '{ok} sessions moved to the recycle bin; {failed} failed.',
      'batch.summary.allFailed': 'No sessions were moved to the recycle bin.',

      'error.not-found': 'The session doesn’t exist; it may already have been deleted.',
      'error.invalid-session-id': 'The session ID is invalid.',
      'error.unreadable-log': 'Couldn’t read the session log; nothing was changed.',
      'error.path-invalid': 'The session path failed validation; nothing was changed.',
      'error.symlink-refused': 'The session folder is a link, so it was refused for safety.',
      'error.live-session': 'The session is still running or in use and can’t be deleted right now.',
      'error.active-work': 'The session still has work in progress and can’t be deleted.',
      'error.stop-timeout': 'Stopping the session timed out after {seconds}s; nothing was changed.',
      'error.stop-timeout.plain': 'Stopping the session timed out; nothing was changed.',
      'error.stop-failed': 'Couldn’t stop the session’s work; nothing was changed.',
      'error.release-unsupported': 'This version can’t safely release the in-memory session; the deletion was aborted.',
      'error.release-failed': 'Couldn’t release the in-memory session; the deletion was aborted.',
      'error.move-failed': 'Couldn’t move the session files; the change was rolled back.',
      'error.rollback-failed': 'The operation failed and rollback didn’t finish. Check the recycle bin.',
      'error.trash-write-failed': 'Couldn’t write to the recycle bin.',
      'error.trash-busy': 'The recycle bin is busy. Try again shortly.',
      'error.busy': 'Another operation is in progress. Try again shortly.',
      'error.restore-not-found': 'That entry isn’t in the recycle bin.',
      'error.restore-conflict': 'The session already exists or is running, so it can’t be restored.',
      'error.restore-unavailable': 'This entry can’t be restored; its files may be damaged.',
      'error.purge-failed': 'Permanent deletion failed.',
      'error.forbidden': 'You don’t have permission to do this.',
      'error.bad-request': 'The request is invalid.',
      'error.unsupported-version': 'This recycle bin entry uses an unsupported version.',
      'error.internal': 'Something went wrong. Try again.',
      'error.subagent-cascade-required': 'Subagent sessions must be deleted together with their parent session.',
      'error.subagent-not-root': 'A subagent session can’t be cleaned up on its own.',
      'error.committing': 'The deletion is still finishing. Try again shortly.',
      'error.not-committed': 'The recycle bin entry isn’t ready yet. Try again shortly.',
      'error.workspace-stale': 'The workspace changed. Try again.',
      'error.network': 'Network error. Check your connection and try again.',
      'error.incomplete': 'Some results could not be confirmed. Reload and check before retrying.',
      'error.invalid-response': 'The service returned an unrecognized response.',
      'error.unknown': 'Unknown error',
      'error.blocked': 'This session can’t be deleted right now.',

      'meta.title': 'Session trash',
      'meta.description': 'Adds a recoverable delete to the session list: deleted sessions are kept for 7 days, can be restored, or permanently removed.',
    };

    /* ------------------------------------------------------------------ *
     * Error mapping
     * ------------------------------------------------------------------ */

    const ERROR_KEYS = [
      'not-found', 'invalid-session-id', 'unreadable-log', 'path-invalid', 'symlink-refused',
      'live-session', 'active-work', 'stop-timeout', 'stop-failed', 'release-unsupported',
      'release-failed', 'move-failed', 'rollback-failed', 'trash-write-failed', 'trash-busy',
      'busy', 'restore-not-found', 'restore-conflict', 'restore-unavailable', 'purge-failed',
      'forbidden', 'bad-request', 'unsupported-version', 'internal', 'subagent-cascade-required',
      'subagent-not-root', 'committing', 'not-committed', 'workspace-stale', 'network',
      'incomplete', 'invalid-response',
    ];
    const ERROR_KEY_SET = new Set(ERROR_KEYS);

    function bareErrorCode(code) {
      if (typeof code !== 'string') return '';
      return code.indexOf('session-delete/') === 0 ? code.slice('session-delete/'.length) : code;
    }

    function errorBare(error) {
      if (typeof error === 'string') return bareErrorCode(error);
      if (error && typeof error === 'object') return bareErrorCode(error.code);
      return '';
    }

    function isForbidden(error) {
      return errorBare(error) === 'forbidden';
    }

    function isBareCode(error, bare) {
      return errorBare(error) === bare;
    }

    /** Restore warning codes that mean the session files are back but the workspace link is not. */
    const RESTORE_WORKSPACE_WARNING_CODES = ['session-delete/workspace-missing', 'session-delete/workspace-attach-failed'];

    /**
     * Whether a restore result reports that the original workspace could not be
     * re-attached (the Host does not rebuild a deleted workspace).
     */
    function restoreHasWorkspaceWarning(value) {
      if (!value || typeof value !== 'object' || !Array.isArray(value.warnings)) return false;
      return value.warnings.some(function (warning) {
        const code = typeof warning === 'string' ? warning : (warning && typeof warning.code === 'string' ? warning.code : '');
        return RESTORE_WORKSPACE_WARNING_CODES.indexOf(code) !== -1;
      });
    }

    /**
     * Map a wire error / blocker to localized copy.
     * Known codes use `error.<code>`; `stop-timeout` folds in `details.timeoutMs`.
     * Unknown codes use the caller's fallback template (`{message}`) or the raw message.
     */
    function describeError(t, error, fallbackKey) {
      const bare = errorBare(error);
      const object = error && typeof error === 'object' ? error : null;
      if (bare === 'stop-timeout') {
        const ms = object && object.details && typeof object.details.timeoutMs === 'number'
          ? object.details.timeoutMs : NaN;
        if (Number.isFinite(ms) && ms > 0) {
          return t('error.stop-timeout', { seconds: Math.max(1, Math.round(ms / 1000)) });
        }
        return t('error.stop-timeout.plain');
      }
      if (ERROR_KEY_SET.has(bare)) return t('error.' + bare);
      const message = object && typeof object.message === 'string' ? object.message.trim() : '';
      if (typeof fallbackKey === 'string' && fallbackKey !== '') {
        return t(fallbackKey, { message: message || t('error.unknown') });
      }
      return message || t('error.unknown');
    }

    function blockerText(blockers, t) {
      const list = Array.isArray(blockers) ? blockers.filter(Boolean) : [];
      const texts = [];
      for (const blocker of list) {
        const text = describeError(t, blocker, null);
        if (text && texts.indexOf(text) === -1) texts.push(text);
      }
      return texts.length > 0 ? texts.join(' ') : t('error.blocked');
    }

    /* ------------------------------------------------------------------ *
     * Pure formatting / view-model helpers (unit-tested)
     * ------------------------------------------------------------------ */

    function pluralKey(base, n) {
      return base + (n === 1 ? '.one' : '.other');
    }

    /**
     * Repair the handful of English plural phrases that embed a count without a
     * `.one/.other` pair (`1 days left`, `1 sessions`, `1 scheduled reminders`, …).
     * Only applied to the English locale; other languages are untouched.
     */
    function fixEnglishPlurals(value) {
      if (typeof value !== 'string') return value;
      return value
        .replace(/\b1 days\b/g, '1 day')
        .replace(/\b1 sessions\b/g, '1 session')
        .replace(/\b1 scheduled reminders\b/g, '1 scheduled reminder')
        .replace(/\b1 scheduled reminder\b/g, '1 scheduled reminder')
        .replace(/\b1 subagents\b/g, '1 subagent')
        .replace(/\b1 background jobs\b/g, '1 background job')
        .replace(/\b1 background tasks\b/g, '1 background task')
        .replace(/\b1 reminders\b/g, '1 reminder')
        .replace(/\b1 other items\b/g, '1 other item')
        .replace(/\b1 items\b/g, '1 item')
        .replace(/\b1 files\b/g, '1 file');
    }

    function pad2(value) {
      return value < 10 ? '0' + String(value) : String(value);
    }

    /** Local absolute short date `YYYY-MM-DD HH:mm`; empty string for an invalid stamp. */
    function formatDateTime(timestamp) {
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '';
      const date = new Date(timestamp);
      if (Number.isNaN(date.getTime())) return '';
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }

    /** Whole days left before expiry, rounded up and clamped at 0. */
    function computeRemainingDays(expiresAt, now) {
      const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
      if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return 0;
      return Math.max(0, Math.ceil((expiresAt - at) / DAY_MS));
    }

    /** Sized label for an optional batch row byte count; empty when unknown/zero. */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let value = bytes;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
      }
      const rounded = unit === 0
        ? String(Math.round(value))
        : (value >= 100 ? String(Math.round(value)) : (Math.round(value * 10) / 10).toFixed(1));
      return rounded + ' ' + units[unit];
    }

    /**
     * Classify the `empty` outcome for the toast: all purged, some failed
     * (`failed[]`), or clean-but-skipped entries (`warnings[]`: invalid/other states).
     */
    function emptyOutcomeKind(value) {
      const v = value && typeof value === 'object' ? value : {};
      const failed = Array.isArray(v.failed) ? v.failed.filter(Boolean) : [];
      if (failed.length > 0) return 'partial';
      const warnings = Array.isArray(v.warnings) ? v.warnings.filter(Boolean) : [];
      if (warnings.length > 0) return 'skipped';
      return 'clean';
    }

    /** Sum the sessions covered by trash batches (invalid batches skipped unless asked). */
    function countTrashSessions(batches, options) {
      const includeInvalid = Boolean(options && options.includeInvalid);
      if (!Array.isArray(batches)) return 0;
      let total = 0;
      for (const batch of batches) {
        if (!batch || typeof batch !== 'object') continue;
        if (!includeInvalid && batch.invalid === true) continue;
        total += Number.isFinite(batch.sessionCount) ? batch.sessionCount : 1;
      }
      return total;
    }

    function normalizeTrashData(value) {
      const raw = value && typeof value === 'object' ? value : {};
      const batches = Array.isArray(raw.batches)
        ? raw.batches.filter(function (batch) { return batch && typeof batch === 'object'; })
        : [];
      const retentionDays = Number.isFinite(raw.retentionDays) && raw.retentionDays > 0
        ? Math.floor(raw.retentionDays) : DEFAULT_RETENTION_DAYS;
      return {
        retentionDays,
        total: Number.isFinite(raw.total) ? raw.total : batches.length,
        batches,
      };
    }

    function collectTitles(byId) {
      const out = {};
      if (!byId || typeof byId !== 'object') return out;
      for (const id of Object.keys(byId)) {
        const row = byId[id];
        const title = row && typeof row.displayTitle === 'string' ? row.displayTitle : '';
        if (title !== '') out[id] = title;
      }
      return out;
    }

    /** Accept the documented target shape as well as a `{ kind, value }` wrapper. */
    function normalizeTarget(target) {
      if (target && typeof target === 'object') {
        if (target.value && typeof target.value === 'object'
          && target.sessionId === undefined && target.workspaceId === undefined) {
          return target.value;
        }
        return target;
      }
      return {};
    }

    function normalizeWorkspacePlan(value, titles) {
      const raw = value && typeof value === 'object' ? value : {};
      const list = Array.isArray(raw.sessions) ? raw.sessions : [];
      const titleMap = titles && typeof titles === 'object' ? titles : {};
      const sessions = [];
      for (const item of list) {
        if (!item || typeof item !== 'object' || typeof item.sessionId !== 'string') continue;
        const requestTitle = typeof item.title === 'string' && item.title !== '' ? item.title : '';
        sessions.push({
          sessionId: item.sessionId,
          title: requestTitle || (typeof titleMap[item.sessionId] === 'string' && titleMap[item.sessionId] !== ''
            ? titleMap[item.sessionId] : item.sessionId),
          archived: item.archived === true,
          pinned: item.pinned === true,
          live: item.live === true,
          running: item.running === true,
          subagentsCount: Number.isFinite(item.subagentsCount) ? item.subagentsCount : 0,
          bytes: Number.isFinite(item.bytes) ? item.bytes : 0,
          canDelete: item.canDelete !== false,
          blockers: Array.isArray(item.blockers) ? item.blockers.filter(Boolean) : [],
        });
      }
      return {
        workspace: raw.workspace && typeof raw.workspace === 'object' ? raw.workspace : null,
        sessions,
      };
    }

    function selectableIds(items) {
      if (!Array.isArray(items)) return [];
      const ids = [];
      for (const item of items) {
        if (item && typeof item.sessionId === 'string' && item.canDelete !== false) ids.push(item.sessionId);
      }
      return ids;
    }

    function toggleSelection(selected, id, selectable) {
      const set = new Set(Array.isArray(selected) ? selected : []);
      if (!Array.isArray(selectable) || selectable.indexOf(id) === -1) return Array.from(set);
      if (set.has(id)) set.delete(id);
      else set.add(id);
      return Array.from(set);
    }

    function computeSelectAll(selectable, selected) {
      const list = Array.isArray(selectable) ? selectable : [];
      const set = new Set(Array.isArray(selected) ? selected : []);
      let count = 0;
      for (const id of list) {
        if (set.has(id)) count += 1;
      }
      return {
        allSelected: list.length > 0 && count === list.length,
        someSelected: count > 0,
        count,
      };
    }

    /** Build the "will be stopped" activity lines from `plan.activity`. */
    function buildActivityItems(activity, t) {
      if (!Array.isArray(activity)) return [];
      const groups = new Map();
      const unknownOrder = [];
      let hasTurn = false;
      const labelOf = function (item) {
        if (item && typeof item === 'object') {
          if (typeof item.label === 'string' && item.label !== '') return item.label;
          if (typeof item.id === 'string' && item.id !== '') return item.id;
          return '';
        }
        return typeof item === 'string' ? item : '';
      };
      for (const entry of activity) {
        if (!entry || typeof entry !== 'object') continue;
        const kind = typeof entry.kind === 'string' && entry.kind !== '' ? entry.kind : 'other';
        const items = Array.isArray(entry.items) ? entry.items.filter(function (item) { return item !== null && item !== undefined; }) : [];
        if (kind === 'turn') {
          hasTurn = true;
          continue;
        }
        const bucket = groups.get(kind) || [];
        for (const item of items) bucket.push(item);
        groups.set(kind, bucket);
        if (kind !== 'subagent' && kind !== 'job' && kind !== 'schedule' && unknownOrder.indexOf(kind) === -1) {
          unknownOrder.push(kind);
        }
      }
      const isUnreadableItem = function (item) {
        return item !== null && typeof item === 'object' && item.id === 'activity-unreadable'
          && (typeof item.label !== 'string' || item.label === '');
      };
      const namesOf = function (list) {
        const names = [];
        for (const item of list) {
          if (isUnreadableItem(item)) continue;
          let label = labelOf(item);
          if (label === '') continue;
          if (label.length > 48) label = label.slice(0, 47) + '…';
          names.push(label);
        }
        if (names.length === 0) return t('activity.unnamed');
        const shown = names.slice(0, 4).join(t('activity.separator'));
        return names.length > 4
          ? shown + t('activity.separator') + t('activity.andMore', { n: names.length - 4 })
          : shown;
      };
      const lines = [];
      const addGroup = function (kind, baseKey) {
        const list = groups.get(kind);
        if (!list || list.length === 0) return;
        const n = list.length;
        lines.push(t(pluralKey(baseKey, n), { n, names: namesOf(list) }));
      };
      if (hasTurn) lines.push(t('activity.turn'));
      addGroup('subagent', 'activity.subagents');
      addGroup('job', 'activity.jobs');
      addGroup('schedule', 'activity.schedules');
      for (const kind of unknownOrder) {
        const list = groups.get(kind) || [];
        if (list.length === 0) continue;
        const unreadable = list.filter(isUnreadableItem);
        if (unreadable.length > 0) {
          // Host fail-closed activity probe: explain the gap instead of showing
          // the internal `activity-unreadable` id as if it were a task name.
          lines.push(t('activity.unreadable'));
          const rest = list.filter(function (item) { return !isUnreadableItem(item); });
          if (rest.length > 0) {
            lines.push(t(pluralKey('activity.otherGeneric', rest.length), { n: rest.length, names: namesOf(rest) }));
          }
          continue;
        }
        if (kind === 'other') {
          lines.push(t(pluralKey('activity.otherGeneric', list.length), { n: list.length, names: namesOf(list) }));
          continue;
        }
        lines.push(t(pluralKey('activity.other', list.length), { n: list.length, kind }));
      }
      return lines;
    }

    /**
     * Pure view model for the single-session confirmation dialog (forms A/B/C).
     * `current` is the current-session decision made by the caller.
     */
    function buildDeleteDialogModel(plan, options) {
      const opts = options && typeof options === 'object' ? options : {};
      const t = opts.t;
      const p = plan && typeof plan === 'object' ? plan : {};
      const activity = Array.isArray(p.activity) ? p.activity : [];
      const running = p.running === true || activity.length > 0;
      const isCurrent = opts.current === true;
      const fallbackTitle = typeof opts.fallbackTitle === 'string' && opts.fallbackTitle !== '' ? opts.fallbackTitle : '';
      const sessionTitle = typeof p.title === 'string' && p.title !== ''
        ? p.title : (fallbackTitle || (typeof p.sessionId === 'string' ? p.sessionId : ''));
      const days = Number.isFinite(p.retentionDays) && p.retentionDays > 0
        ? Math.floor(p.retentionDays) : DEFAULT_RETENTION_DAYS;
      const activityItems = running ? buildActivityItems(activity, t) : [];
      const title = isCurrent ? t('dialog.current.title') : (running ? t('dialog.running.title') : t('dialog.delete.title'));
      const description = running
        ? t('dialog.running.desc', { title: sessionTitle, days })
        : t('dialog.delete.desc', { title: sessionTitle, days });
      const actionLabel = running ? t('dialog.running.action') : t('dialog.delete.action');
      const pendingLabel = running ? t('dialog.pendingStop') : t('dialog.pendingDelete');
      const notes = [];
      const subagentCount = p.subagents && Number.isFinite(p.subagents.count) ? p.subagents.count : 0;
      if (subagentCount > 0) notes.push(t('dialog.subagentsNote'));
      const schedules = p.schedules && typeof p.schedules === 'object' ? p.schedules : {};
      const scheduleCount = (Number.isFinite(schedules.activeCount) ? schedules.activeCount : 0)
        + (Number.isFinite(schedules.otherCount) ? schedules.otherCount : 0);
      if (scheduleCount > 0) notes.push(t('dialog.schedulesNote', { n: scheduleCount }));
      if (isCurrent) notes.push(t('dialog.current.note'));
      const canDelete = p.canDelete !== false;
      return {
        form: isCurrent ? 'C' : (running ? 'B' : 'A'),
        running,
        isCurrent,
        sessionTitle,
        title,
        description,
        actionLabel,
        pendingLabel,
        activityLabel: t('activity.label'),
        activityItems,
        notes,
        canDelete,
        blockerText: canDelete ? '' : blockerText(p.blockers, t),
        days,
      };
    }

    /** Pure view model for one recycle-bin row. */
    function buildTrashRowView(batch, options) {
      const opts = options && typeof options === 'object' ? options : {};
      const t = opts.t;
      const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
      const b = batch && typeof batch === 'object' ? batch : {};
      const sessionCount = Number.isFinite(b.sessionCount) ? b.sessionCount : 1;
      const subagentCount = Number.isFinite(b.subagentCount) ? b.subagentCount : 0;
      const remainingDays = computeRemainingDays(b.expiresAt, now);
      const expiringSoon = remainingDays <= 2;
      const title = typeof b.title === 'string' && b.title.trim() !== '' ? b.title : t('trash.untitled');
      const workspace = typeof b.workspaceTitle === 'string' && b.workspaceTitle.trim() !== ''
        ? b.workspaceTitle : t('trash.unknownWorkspace');
      const metaParts = [
        { key: 'workspace', text: t('trash.meta.workspace', { workspace }) },
        { key: 'deletedAt', text: t('trash.meta.deletedAt', { date: formatDateTime(b.deletedAt) }) },
        { key: 'days', text: t('trash.meta.days', { days: remainingDays }), danger: expiringSoon },
      ];
      if (subagentCount > 0) {
        metaParts.push({ key: 'subagents', text: t(pluralKey('trash.subagents', subagentCount), { n: subagentCount }) });
      }
      const warnings = Array.isArray(b.warnings) ? b.warnings.filter(Boolean) : [];
      const invalid = b.invalid === true;
      const state = typeof b.state === 'string' && b.state !== '' ? b.state : (invalid ? 'invalid' : 'committed');
      const restoreConflict = !invalid && state === 'restore-conflict';
      const purgeFailed = !invalid && state === 'purge-failed';
      const shownMetaParts = invalid ? [] : metaParts;
      // The only row-level warning with dedicated copy is residual files ("部分文件未清理").
      // Other host warnings (registry cleanup, schedule audit, ...) must not be mislabeled as files.
      const partial = !invalid && warnings.some(function (warning) {
        const code = typeof warning === 'string' ? warning : (warning && typeof warning.code === 'string' ? warning.code : '');
        return code === 'session-delete/files-remaining' || code === 'files-remaining';
      });
      return {
        batchId: typeof b.batchId === 'string' ? b.batchId : '',
        title,
        state,
        restoreConflict,
        purgeFailed,
        sessionCount,
        subagentCount,
        sessionCountLabel: t(pluralKey('trash.sessions', sessionCount), { n: sessionCount }),
        metaParts: shownMetaParts,
        metaText: shownMetaParts.map(function (part) { return part.text; }).join(' · '),
        remainingDays,
        expiringSoon,
        invalid,
        partial,
        warnings,
        showTag: !invalid,
        stateNoteKey: invalid ? 'trash.invalidManual'
          : restoreConflict ? 'trash.state.restoreConflict'
            : purgeFailed ? 'trash.state.purgeFailed' : null,
        purgeLabelKey: purgeFailed ? 'trash.retryPurge' : 'trash.purge',
        canRestore: !invalid && !purgeFailed,
        canPurge: !invalid,
      };
    }

    /* ------------------------------------------------------------------ *
     * Icons — native 16-viewBox geometry, currentColor, non-scaling stroke
     * ------------------------------------------------------------------ */

    const TRASH_PATHS = [
      'M1.28149 3.88831H14.7187',
      'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833',
      'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831',
      'M6.44946 6.98926V11.1238',
      'M9.55054 6.98926V11.1238',
    ];
    const CLOSE_PATHS = ['M2.5 2.5L13.5 13.5', 'M13.5 2.5L2.5 13.5'];
    const WARNING_PATHS = [
      'M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z',
      'M8 4.29199V9.79199',
      'M8 10.708V11.708',
    ];
    const CHECK_PATHS = ['M4.5 8L7 10.5L11.5 6'];
    const CHECK_CIRCLE = { cx: 8, cy: 8, r: 6.5 };

    function strokePath(d, key) {
      return h('path', {
        key,
        d,
        stroke: 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        vectorEffect: 'non-scaling-stroke',
      });
    }

    function outlineSvg(size, className, children) {
      const props = {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      };
      if (className) props.className = className;
      return h.apply(null, ['svg', props].concat(children));
    }

    function trashSvg(size, className) {
      return outlineSvg(size, className, TRASH_PATHS.map(function (d, index) { return strokePath(d, 'p' + index); }));
    }

    function TrashGlyph(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16;
      return trashSvg(size, props && props.className);
    }

    function MenuTrashIcon() {
      return trashSvg(14);
    }

    function SidebarTrashIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16;
      return trashSvg(size);
    }

    function CloseIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 14;
      return outlineSvg(size, props && props.className, CLOSE_PATHS.map(function (d, index) { return strokePath(d, 'p' + index); }));
    }

    function WarningIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      return outlineSvg(size, props && props.className, WARNING_PATHS.map(function (d, index) { return strokePath(d, 'p' + index); }));
    }

    function CheckCircleIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16;
      const circle = h('circle', {
        key: 'c',
        cx: CHECK_CIRCLE.cx,
        cy: CHECK_CIRCLE.cy,
        r: CHECK_CIRCLE.r,
        stroke: 'currentColor',
        strokeWidth: 1,
        vectorEffect: 'non-scaling-stroke',
      });
      return outlineSvg(size, props && props.className, [circle].concat(CHECK_PATHS.map(function (d, index) { return strokePath(d, 'p' + index); })));
    }

    /* ------------------------------------------------------------------ *
     * Styles — every selector starts with `.dsh-sd-`; colors come from tokens
     * ------------------------------------------------------------------ */

    const CSS = `
.dsh-sd-inline-header { position:relative; }
.dsh-sd-inline-header > :not(.dsh-sd-multi-bar) { visibility:hidden!important; pointer-events:none!important; }
.dsh-sd-multi-bar { position:absolute; inset:0; display:flex; align-items:center; flex-wrap:nowrap; gap:3px; border-left:var(--dsh-sidebar-paint-inset,3px) solid transparent; padding:0 6px 0 calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px)); color:var(--dsw-alias-label-primary); font-size:12px; white-space:nowrap; overflow-x:auto; }
.dsh-sd-multi-bar button { padding:0 4px; flex:none; order:1; }
.dsh-sd-multi-bar strong { margin-left:3px; font-weight:500; }
.dsh-sd-multi-note { color:var(--dsw-alias-label-secondary); overflow:hidden; text-overflow:ellipsis; min-width:0; }
.dsh-sd-multi-bar button:first-of-type { margin-left:auto; }
.dsh-sd-multi-list [data-sd-pick] { cursor:pointer; user-select:none; }
.dsh-sd-multi-list input[data-sd-workspace] { flex:none; margin:0 6px 0 0; cursor:pointer; }
.dsh-sd-multi-list input[data-sd-workspace]:disabled { cursor:default; opacity:.45; }
.dsh-sd-multi-list [data-sd-pick] { position:relative; }
.dsh-sd-multi-list [data-sd-pick] > :first-child { position:static; }
.dsh-sd-multi-list [data-sd-pick] > :first-child > :not(.dsh-sd-checkbox) { visibility:hidden; }
.dsh-sd-multi-list input[data-sd-check] { position:absolute; top:50%; left:calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px) + var(--dsh-workspace-indent, 0px)); transform:translateY(-50%); pointer-events:none; }
.dsh-sd-multi-toggle { display:inline-flex; align-items:center; justify-content:center; flex:none; width:28px; height:28px; padding:0; border:0; border-radius:var(--dsw-radius-sm,8px); background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.dsh-sd-multi-toggle:hover,.dsh-sd-multi-toggle[aria-pressed=true] { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.dsh-sd-multi-list [data-sd-pick=yes] { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-sd-multi-list [data-sd-pick] [class*=rowActions] { display:none!important; }
.dsh-sd-multi-bar input.dsh-sd-checkbox { margin-right:4px; }
.dsh-sd-checkbox:indeterminate { background:var(--dsw-alias-button-primary-fill); }
.dsh-sd-checkbox:indeterminate::after { content:''; position:absolute; inset:7px 4px; background:var(--dsw-alias-label-primary-foreground); }

.dsh-sd-sr { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }

/* Modal chrome — values copied from DSH 0.3.0-rc.2 Modal.module.css */
.dsh-sd-modal-root { pointer-events:auto; position:fixed; inset:0; z-index:1000; display:flex; align-items:center; justify-content:center; padding:max(24px, var(--dsh-frame-overlay-top, 24px)) 24px; }
.dsh-sd-mask { position:absolute; inset:var(--dsh-frame-chrome-top, 0px) 0 0; backdrop-filter:var(--dsw-mask-blur, none); }
.dsh-sd-mask::after { content:""; position:absolute; inset:0; background:var(--dsw-alias-bg-mask-1); animation:dsh-sd-enter var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1)); }
.dsh-sd-dialog { box-sizing:border-box; position:relative; z-index:1; display:flex; flex-direction:column; gap:20px; width:min(380px, 100%); max-height:100%; padding:0 0 24px; overflow:hidden; border:0; border-radius:var(--dsw-radius-panel, 28px); background:var(--dsw-alias-bg-layer-2); box-shadow:var(--dsw-elevation-prominent); animation:dsh-sd-enter var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1)); outline:none; }
.dsh-sd-dialog:focus { outline:none; }
.dsh-sd-dialog-wide { width:min(460px, 100%); max-height:100%; }
.dsh-sd-content { display:flex; flex-direction:column; width:100%; min-width:0; }
.dsh-sd-dialog > .dsh-sd-content { flex:1 1 auto; min-height:0; overflow-y:auto; overscroll-behavior:contain; }
.dsh-sd-dialog-scroll { flex:1 1 auto; min-height:0; overflow-y:auto; overscroll-behavior:contain; }
.dsh-sd-header { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:22px 24px 12px; }
.dsh-sd-title { margin:0; font-size:16px; line-height:24px; font-weight:500; color:var(--dsw-alias-label-primary); }
.dsh-sd-warning .dsh-sd-title { display:flex; align-items:flex-start; gap:8px; }
.dsh-sd-warning-icon { flex:none; margin-top:3px; color:var(--dsw-alias-state-warn-primary); }
.dsh-sd-close { flex:none; display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; padding:0; border:none; border-radius:var(--dsw-radius-sm, 8px); background:transparent; cursor:pointer; color:var(--dsw-alias-label-secondary); }
.dsh-sd-desc { margin:0; padding:0 24px; font-size:14px; line-height:22px; font-weight:400; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-sd-body { display:flex; flex-direction:column; min-width:0; margin-top:20px; padding:0 24px; }
.dsh-sd-footer { flex:none; display:flex; align-items:center; justify-content:flex-end; flex-wrap:wrap; gap:8px; padding:0 24px; }

@keyframes dsh-sd-enter { from { opacity:0; } to { opacity:1; } }

/* Buttons — copied from DSH 0.3.0-rc.2 Button.module.css (outline / ghost + sm + header) */
.dsh-sd-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:4px; border:none; border-radius:var(--dsw-radius-md, 12px); cursor:pointer; font-family:inherit; font-size:14px; line-height:22px; color:var(--dsw-alias-label-primary); background:transparent; padding:0 14px; white-space:nowrap; }
.dsh-sd-btn:disabled { cursor:not-allowed; opacity:0.4; }
.dsh-sd-btn-md { height:36px; }
.dsh-sd-btn-sm { height:28px; font-size:12px; line-height:18px; padding:0 10px; border-radius:var(--dsw-radius-sm, 8px); }
.dsh-sd-btn-header { height:32px; font-size:13px; line-height:20px; padding:0 12px; border-radius:var(--dsw-radius-md, 12px); }
.dsh-sd-outline { border:0.5px solid transparent; background:transparent; box-shadow:inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }
.dsh-sd-ghost { background:transparent; }
.dsh-sd-btn-danger { color:var(--dsw-alias-state-error-primary); }
.dsh-sd-btn-danger-strong { color:var(--dsw-alias-state-error-primary); --dsh-button-outline-color:var(--dsw-alias-state-error-primary); }
@media (hover: hover) {
  .dsh-sd-outline:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
  .dsh-sd-ghost:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
  .dsh-sd-close:hover { background:var(--dsw-alias-interactive-bg-hover); }
}

/* Dialog body copy */
.dsh-sd-acts { margin:0 0 8px; padding-left:18px; font-size:13px; line-height:20px; color:var(--dsw-alias-label-primary); }
.dsh-sd-acts li { overflow-wrap:anywhere; }
.dsh-sd-note { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-sd-note + .dsh-sd-note { margin-top:6px; }
.dsh-sd-note + .dsh-sd-status { margin-top:8px; }
.dsh-sd-blocker { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary); overflow-wrap:anywhere; }
.dsh-sd-status { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-sd-error { margin-top:8px; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary); overflow-wrap:anywhere; }
.dsh-sd-body > .dsh-sd-error:first-child { margin-top:0; }
.dsh-sd-body > .dsh-sd-status:first-child { margin-top:0; }
.dsh-sd-inline-action { display:flex; margin-top:8px; }

/* Toast — copied from DSH 0.3.0-rc.2 Toast.module.css */
.dsh-sd-toast { position:fixed; top:40px; left:50%; z-index:1100; pointer-events:none; display:flex; align-items:center; gap:10px; width:max-content; max-width:min(640px, calc(100vw - 48px)); padding:12px 16px; border-radius:var(--dsw-radius-lg, 16px); background:var(--dsw-alias-toast-bg); color:var(--dsw-alias-toast-label); font-size:14px; line-height:22px; box-shadow:var(--dsw-shadow-lv3); transform:translateX(-50%); animation:dsh-sd-toast-in 160ms ease-out, dsh-sd-toast-fade 1000ms ease var(--dsh-sd-toast-hold, 3000ms) forwards; }
.dsh-sd-toast-icon { display:grid; place-items:center; flex:none; color:var(--dsw-alias-state-warn-label); }
.dsh-sd-toast-icon-ok { color:var(--dsw-alias-state-success-primary); }
.dsh-sd-toast-text { min-width:0; }
.dsh-sd-toast-action { display:inline; padding:0; border:0; background:none; color:var(--dsw-alias-toast-action); font:inherit; cursor:pointer; margin-inline:3px; pointer-events:auto; }
.dsh-sd-toast-or { color:var(--dsw-alias-toast-label); }
@media (hover: hover) { .dsh-sd-toast-action:hover { opacity:0.8; } }
@keyframes dsh-sd-toast-in { from { opacity:0; transform:translate(-50%, -6px); } to { opacity:1; transform:translate(-50%, 0); } }
@keyframes dsh-sd-toast-fade { to { opacity:0; visibility:hidden; } }

/* Recycle-bin main panel — management page skeleton (TaskManagerPage / PluginManagerPage) */
.dsh-sd-page { display:flex; width:100%; height:100%; min-width:0; min-height:0; overflow:hidden; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:14px; line-height:1.6; }
.dsh-sd-scroll { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable; }
.dsh-sd-content-wrap { max-width:calc(960px + 2 * clamp(24px, 4vw, 48px)); margin:0 auto; padding:0 clamp(24px, 4vw, 48px) 48px; display:flex; flex-direction:column; box-sizing:border-box; min-height:100%; }
@media (max-width: 767px) { .dsh-sd-content-wrap { padding-inline:20px; } }
.dsh-sd-heading { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:16px; padding-top:calc(28px + var(--dsh-frame-top-clearance, 0px)); margin-bottom:24px; }
.dsh-sd-h1 { margin:0; font-size:20px; line-height:28px; font-weight:500; color:var(--dsw-alias-label-primary); }
.dsh-sd-sub { margin:4px 0 0; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); }
.dsh-sd-heading-actions { flex:none; display:flex; align-items:center; gap:8px; }
.dsh-sd-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:2px; }
.dsh-sd-row { display:flex; align-items:center; gap:12px; padding:10px 8px; border-radius:var(--dsw-radius-lg, 16px); }
.dsh-sd-row-icon { flex:none; width:40px; height:40px; border-radius:var(--dsw-radius-md, 12px); background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-tertiary); display:flex; align-items:center; justify-content:center; }
.dsh-sd-row-main { flex:1; min-width:0; }
.dsh-sd-row-title { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsh-sd-row-name { min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:15px; line-height:23px; font-weight:500; color:var(--dsw-alias-label-primary); }
.dsh-sd-tag { flex:none; padding:1px 6px; border-radius:6px; background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:16px; font-weight:400; }
.dsh-sd-row-meta { margin-top:1px; font-size:13px; line-height:20px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-sd-expiring { color:var(--dsw-alias-state-error-primary); }
.dsh-sd-warn { color:var(--dsw-alias-state-warn-label); }
.dsh-sd-row-note { margin-top:2px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-sd-row-status { margin-top:2px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-sd-row-error { margin-top:2px; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary); overflow-wrap:anywhere; }
.dsh-sd-row-actions { flex:none; display:flex; align-items:center; gap:8px; }
@media (max-width: 600px) {
  .dsh-sd-row { flex-wrap:wrap; align-items:flex-start; }
  .dsh-sd-row-main { flex:1 1 calc(100% - 52px); }
  .dsh-sd-row-actions { flex:1 0 100%; justify-content:flex-end; margin-top:2px; }
}
@media (hover: hover) { .dsh-sd-row:hover { background:var(--dsw-alias-interactive-bg-hover); } }
.dsh-sd-empty { display:flex; flex-direction:column; align-items:center; text-align:center; gap:8px; padding:56px 20px; }
.dsh-sd-empty-icon { color:var(--dsw-alias-label-caption); display:inline-flex; }
.dsh-sd-empty-title { font-size:14px; line-height:22px; color:var(--dsw-alias-label-secondary); }
.dsh-sd-empty-sub { max-width:340px; font-size:13px; line-height:20px; color:var(--dsw-alias-label-tertiary); }
.dsh-sd-empty .dsh-sd-btn { margin-top:8px; }
.dsh-sd-byline { margin:22px 2px 0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); }
.dsh-sd-notice { display:flex; align-items:center; flex-wrap:wrap; gap:9px; margin:0 0 20px; padding:12px 14px; border-radius:var(--dsw-radius-lg, 16px); background:var(--dsw-specific-sidebar-fill); color:var(--dsw-alias-label-secondary); font-size:12px; line-height:20px; }
.dsh-sd-notice p { flex:1; min-width:0; margin:0; }
.dsh-sd-notice .dsh-sd-btn { margin-left:auto; }
.dsh-sd-skeleton { display:flex; flex-direction:column; gap:2px; }
.dsh-sd-skeleton-row { display:flex; align-items:center; gap:12px; padding:10px 8px; }
.dsh-sd-skel { display:block; background:var(--dsw-alias-bg-skeleton); border-radius:var(--dsw-radius-xs, 4px); animation:dsh-sd-pulse 2s cubic-bezier(0.36, 0, 0.64, 1) infinite; }
.dsh-sd-skel-icon { flex:none; width:40px; height:40px; border-radius:var(--dsw-radius-md, 12px); }
.dsh-sd-skel-lines { flex:1; display:flex; flex-direction:column; gap:8px; }
.dsh-sd-skel-title { width:42%; height:14px; border-radius:var(--dsw-radius-xs, 4px); }
.dsh-sd-skel-meta { width:70%; height:12px; border-radius:var(--dsw-radius-xs, 4px); }
@keyframes dsh-sd-pulse { 0%, 100% { opacity:1; } 50% { opacity:0.6; } }

/* Workspace batch dialog */
.dsh-sd-batch-ws { margin:0 0 8px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-sd-batch-toolbar { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:6px; }
.dsh-sd-batch-count { font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); }
.dsh-sd-batch-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:2px; }
.dsh-sd-batch-row { display:flex; align-items:flex-start; gap:10px; padding:8px; border-radius:var(--dsw-radius-md, 12px); }
@media (hover: hover) { .dsh-sd-batch-row:hover { background:var(--dsw-alias-interactive-bg-hover); } .dsh-sd-batch-row-deny:hover { background:transparent; } }
.dsh-sd-batch-label { flex:1; min-width:0; display:flex; align-items:flex-start; gap:10px; cursor:pointer; }
.dsh-sd-batch-row-deny .dsh-sd-batch-label { cursor:not-allowed; }
.dsh-sd-checkbox { box-sizing:border-box; flex:none; width:16px; height:16px; margin:0; padding:0; appearance:none; -webkit-appearance:none; position:relative; border-radius:var(--dsw-radius-xs, 4px); background:var(--dsw-alias-bg-layer-1); box-shadow:inset 0 0 0 0.5px var(--dsw-alias-border-l4); cursor:pointer; }
.dsh-sd-checkbox:checked { background:var(--dsw-alias-button-primary-fill); box-shadow:inset 0 0 0 0.5px var(--dsw-alias-button-primary-fill); }
.dsh-sd-checkbox:checked::after { content:""; position:absolute; left:5px; top:2px; width:4px; height:8px; border:solid var(--dsw-alias-label-primary-foreground); border-width:0 1.5px 1.5px 0; transform:rotate(45deg); }
.dsh-sd-checkbox:disabled { opacity:0.4; cursor:not-allowed; }
.dsh-sd-batch-check { margin-top:3px; }
.dsh-sd-batch-main { flex:1; min-width:0; }
.dsh-sd-batch-title { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.dsh-sd-batch-name { font-size:14px; line-height:22px; font-weight:500; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-sd-batch-row-deny .dsh-sd-batch-name { color:var(--dsw-alias-label-tertiary); }
.dsh-sd-badge { flex:none; padding:1px 6px; border-radius:6px; background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:16px; font-weight:400; }
.dsh-sd-batch-meta { margin-top:1px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-sd-batch-deny { margin-top:2px; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary); overflow-wrap:anywhere; }
.dsh-sd-batch-status { display:flex; align-items:center; gap:4px; margin-top:2px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-sd-batch-status-ok { color:var(--dsw-alias-state-success-primary); }
.dsh-sd-batch-status-fail { color:var(--dsw-alias-state-error-primary); }
.dsh-sd-batch-status-icon { flex:none; display:inline-flex; }
.dsh-sd-batch-note { margin-top:8px; }

@media (prefers-reduced-motion: reduce) {
  .dsh-sd-mask::after, .dsh-sd-dialog, .dsh-sd-skel { animation:none; }
  .dsh-sd-toast { animation:dsh-sd-toast-fade 1000ms ease var(--dsh-sd-toast-hold, 3000ms) forwards; }
}
`;

    /* ------------------------------------------------------------------ *
     * Tiny observable store + hook
     * ------------------------------------------------------------------ */

    function createStore(initial) {
      let state = initial;
      const listeners = new Set();
      return {
        getSnapshot: function () { return state; },
        subscribe: function (listener) {
          listeners.add(listener);
          return function () { listeners.delete(listener); };
        },
        set: function (next) {
          const value = typeof next === 'function' ? next(state) : next;
          if (value === state) return;
          state = value;
          for (const listener of Array.from(listeners)) {
            try { listener(); } catch (error) {
              if (typeof console !== 'undefined' && typeof console.error === 'function') {
                console.error('[session-delete] store listener failed', error);
              }
            }
          }
        },
      };
    }

    function useObservable(source) {
      const pair = React.useState(function () { return source.getSnapshot(); });
      const value = pair[0];
      const setValue = pair[1];
      React.useEffect(function () {
        setValue(source.getSnapshot());
        return source.subscribe(function () { setValue(source.getSnapshot()); });
      }, [source]);
      return value;
    }

    /* ------------------------------------------------------------------ *
     * Presentational atoms (hook-free, unit-testable)
     * ------------------------------------------------------------------ */

    function SdButton(props) {
      const p = props || {};
      const size = p.size === 'sm' || p.size === 'header' ? p.size : 'md';
      const variant = p.variant === 'ghost' ? 'ghost' : 'outline';
      const classes = ['dsh-sd-btn', 'dsh-sd-btn-' + size, variant === 'ghost' ? 'dsh-sd-ghost' : 'dsh-sd-outline'];
      if (p.danger) classes.push('dsh-sd-btn-danger');
      if (p.strong) classes.push('dsh-sd-btn-danger-strong');
      if (typeof p.className === 'string' && p.className !== '') classes.push(p.className);
      const buttonProps = {
        type: 'button',
        className: classes.join(' '),
        disabled: p.disabled === true,
        onClick: p.onClick,
      };
      if (p.autofocus) buttonProps['data-modal-autofocus'] = '';
      if (typeof p.ariaLabel === 'string' && p.ariaLabel !== '') buttonProps['aria-label'] = p.ariaLabel;
      return h('button', buttonProps, p.children);
    }

    /**
     * Hook-free dialog chrome: root / mask / dialog / header / description / body / footer.
     * Focus ownership lives in SdModal.
     */
    function ModalChrome(props) {
      const p = props || {};
      const tone = p.tone === 'warning' ? 'warning' : null;
      const hasDescription = typeof p.description === 'string' && p.description !== '';
      // An empty children array must not reserve the body's 20px top margin.
      const hasChildren = Array.isArray(p.children)
        ? p.children.length > 0
        : (p.children !== undefined && p.children !== null);
      const dialogClass = 'dsh-sd-dialog' + (tone === 'warning' ? ' dsh-sd-warning' : '') + (p.wide ? ' dsh-sd-dialog-wide' : '');
      const contentClass = 'dsh-sd-content' + (p.wide ? ' dsh-sd-dialog-scroll' : '');
      const titleChildren = [];
      if (tone === 'warning') titleChildren.push(h(WarningIcon, { key: 'warn', size: 18, className: 'dsh-sd-warning-icon' }));
      titleChildren.push(p.title);
      const contentChildren = [
        h('div', { key: 'header', className: 'dsh-sd-header' },
          h('h2', { key: 'title', className: 'dsh-sd-title' }, titleChildren),
          h('button', {
            key: 'close',
            type: 'button',
            className: 'dsh-sd-close',
            'aria-label': p.closeLabel,
            onClick: p.requestClose,
          }, h(CloseIcon, { size: 14 })),
        ),
      ];
      if (hasDescription) contentChildren.push(h('p', { key: 'desc', className: 'dsh-sd-desc' }, p.description));
      if (hasChildren) contentChildren.push(h('div', { key: 'body', className: 'dsh-sd-body' }, p.children));
      return h('div', { className: 'dsh-sd-modal-root', role: 'presentation' },
        h('div', { className: 'dsh-sd-mask', 'aria-hidden': 'true', onClick: p.requestClose }),
        h('div', {
          ref: p.dialogRef,
          className: dialogClass,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': p.ariaLabel || p.title,
          tabIndex: -1,
        },
          h('div', { className: contentClass }, contentChildren),
          p.footer !== undefined && p.footer !== null ? h('div', { key: 'footer', className: 'dsh-sd-footer' }, p.footer) : null,
        ),
      );
    }

    /** Hook-free toast banner; the owner store keys it by `seq` and owns its timer. */
    function ToastView(props) {
      const toast = (props && props.toast) || {};
      const holdMs = typeof toast.holdMs === 'number' && toast.holdMs > 0 ? toast.holdMs : HOLD_SHORT;
      const children = [];
      if (toast.tone === 'success') {
        children.push(h('span', { key: 'icon', className: 'dsh-sd-toast-icon dsh-sd-toast-icon-ok', 'aria-hidden': 'true' }, h(CheckCircleIcon, { size: 16 })));
      } else if (toast.tone === 'warning') {
        children.push(h('span', { key: 'icon', className: 'dsh-sd-toast-icon', 'aria-hidden': 'true' }, h(WarningIcon, { size: 16 })));
      }
      const textChildren = [toast.text];
      const actions = Array.isArray(toast.actions) ? toast.actions : [];
      for (let index = 0; index < actions.length; index += 1) {
        const action = actions[index] || {};
        if (typeof action.prefix === 'string' && action.prefix !== '') {
          textChildren.push(h('span', { key: 'prefix-' + index, className: 'dsh-sd-toast-or' }, action.prefix));
        }
        textChildren.push(h('button', {
          key: 'action-' + index,
          type: 'button',
          className: 'dsh-sd-toast-action',
          onClick: action.onClick,
        }, action.label));
      }
      children.push(h('span', { key: 'text', className: 'dsh-sd-toast-text' }, textChildren));
      return h('div', {
        className: 'dsh-sd-toast',
        role: 'alert',
        'data-dsh-sd-toast': '',
        style: { '--dsh-sd-toast-hold': holdMs + 'ms' },
      }, children);
    }

    /* ------------------------------------------------------------------ *
     * Focus-trapping modal wrapper (mirrors DSH useModalLayer semantics)
     * ------------------------------------------------------------------ */

    const modalStack = [];
    let modalCounter = 0;
    const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';
    // Native menus own Escape/Tab while focus is inside them; our toast actions are pointer-only
    // helpers, so they are exempt from the focus pull-back but never from Escape.
    const MENU_SELECTOR = '[data-menu-popup], [role="menu"]';
    const NON_MODAL_SELECTOR = MENU_SELECTOR + ', [data-dsh-sd-toast]';

    function SdModal(props) {
      const p = props || {};
      const dialogRef = React.useRef(null);
      const idRef = React.useRef(null);
      if (idRef.current === null) {
        modalCounter += 1;
        idRef.current = modalCounter;
      }
      const closeRef = React.useRef(p.onClose);
      closeRef.current = p.onClose;
      const busyRef = React.useRef(p.busy === true);
      busyRef.current = p.busy === true;

      useIsoLayoutEffect(function () {
        const dialog = dialogRef.current;
        if (!dialog || typeof document === 'undefined') return undefined;
        const doc = document;
        const previous = doc.activeElement;
        const layer = {
          id: idRef.current,
          element: dialog,
          close: function () { if (!busyRef.current && typeof closeRef.current === 'function') closeRef.current(); },
        };
        modalStack.push(layer);
        const focusables = function () {
          const nodes = Array.prototype.slice.call(dialog.querySelectorAll(FOCUSABLE));
          return nodes.filter(function (node) {
            if (typeof node.closest === 'function' && node.closest('[inert], [hidden]')) return false;
            return true;
          });
        };
        const focusInitial = function () {
          const preferred = dialog.querySelector('[data-modal-autofocus]');
          const items = focusables();
          const preferredUsable = preferred && preferred.disabled !== true ? preferred : null;
          const target = preferredUsable || items[0] || dialog;
          try { target.focus({ preventScroll: true }); } catch (error) { try { target.focus(); } catch (ignored) { /* noop */ } }
        };
        if (!dialog.contains(doc.activeElement)) focusInitial();
        const onKeyDown = function (event) {
          if (event.defaultPrevented || event.isComposing) return;
          if (event.ctrlKey || event.altKey || event.metaKey) return;
          if (modalStack[modalStack.length - 1] !== layer) return;
          const active = doc.activeElement;
          const inMenu = active && typeof active.closest === 'function' && active.closest(MENU_SELECTOR);
          if (event.key === 'Escape' && !event.shiftKey) {
            if (inMenu) return;
            event.preventDefault();
            if (!event.repeat && !busyRef.current && typeof closeRef.current === 'function') closeRef.current();
            return;
          }
          if (event.key !== 'Tab') return;
          if (inMenu) return;
          const items = focusables();
          const first = items[0] || dialog;
          const last = items[items.length - 1] || dialog;
          const atEdge = event.shiftKey ? active === first : active === last;
          if (active === dialog || !dialog.contains(active) || atEdge) {
            event.preventDefault();
            const target = event.shiftKey ? last : first;
            try { target.focus({ preventScroll: true }); } catch (error) { try { target.focus(); } catch (ignored) { /* noop */ } }
          }
        };
        const onFocusIn = function (event) {
          if (modalStack[modalStack.length - 1] !== layer) return;
          const target = event.target;
          if (target === dialog || (target && dialog.contains(target))) return;
          if (target && typeof target.closest === 'function' && target.closest(NON_MODAL_SELECTOR)) return;
          focusInitial();
        };
        doc.addEventListener('keydown', onKeyDown);
        doc.addEventListener('focusin', onFocusIn);
        return function () {
          doc.removeEventListener('keydown', onKeyDown);
          doc.removeEventListener('focusin', onFocusIn);
          const index = modalStack.indexOf(layer);
          if (index !== -1) modalStack.splice(index, 1);
          const top = modalStack[modalStack.length - 1];
          if (top) {
            try { top.element.focus({ preventScroll: true }); } catch (error) { /* noop */ }
            return;
          }
          let target = null;
          if (p.restoreTo && p.restoreTo !== doc.body && p.restoreTo.isConnected !== false && typeof p.restoreTo.focus === 'function') {
            target = p.restoreTo;
          } else if (previous && previous !== doc.body && previous.isConnected !== false && typeof previous.focus === 'function') {
            target = previous;
          }
          if (!target && typeof doc.querySelector === 'function') {
            target = doc.querySelector('[role="treeitem"][aria-selected="true"]') || doc.querySelector('[role="treeitem"]');
          }
          if (target && typeof target.focus === 'function') {
            if (typeof target.closest === 'function' && target.closest('[inert], [hidden]')) return;
            try { target.focus({ preventScroll: true }); } catch (error) { try { target.focus(); } catch (ignored) { /* noop */ } }
          }
        };
      }, []);

      React.useEffect(function () {
        if (p.busy !== true) return;
        const dialog = dialogRef.current;
        if (dialog && typeof document !== 'undefined' && document.activeElement && !dialog.contains(document.activeElement)) {
          try { dialog.focus({ preventScroll: true }); } catch (error) { try { dialog.focus(); } catch (ignored) { /* noop */ } }
        }
      }, [p.busy]);

      const requestClose = function () {
        if (busyRef.current) return;
        if (typeof closeRef.current === 'function') closeRef.current();
      };
      return h(ModalChrome, {
        dialogRef: dialogRef,
        title: p.title,
        ariaLabel: p.ariaLabel,
        tone: p.tone,
        description: p.description,
        children: p.children,
        footer: p.footer,
        closeLabel: p.closeLabel,
        wide: p.wide === true,
        requestClose: requestClose,
      });
    }

    /* ------------------------------------------------------------------ *
     * Transport: POST api/session-delete, envelope + NDJSON, error mapping
     * ------------------------------------------------------------------ */

    function makeApiError(code, message, details, status) {
      const error = new Error(message || code || 'session-delete error');
      error.name = 'SessionDeleteError';
      error.code = code || 'session-delete/internal';
      if (details !== undefined) error.details = details;
      if (status !== undefined) error.status = status;
      return error;
    }

    function isPlainObject(value) {
      return value !== null && typeof value === 'object';
    }

    function createTransport(options) {
      const opts = options && typeof options === 'object' ? options : {};
      const fetchImpl = function (input, init) {
        if (typeof opts.fetchImpl === 'function') return opts.fetchImpl(input, init);
        const fn = typeof fetch === 'function' ? fetch : (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
        if (typeof fn !== 'function') return Promise.reject(new Error('fetch is unavailable'));
        return fn(input, init);
      };
      const getDocument = function () {
        if (opts.document) return opts.document;
        return typeof document !== 'undefined' ? document : undefined;
      };
      const baseURI = function () {
        if (typeof opts.baseURI === 'string' && opts.baseURI !== '') return opts.baseURI;
        const doc = getDocument();
        if (doc && typeof doc.baseURI === 'string' && doc.baseURI !== '') return doc.baseURI;
        if (typeof location !== 'undefined' && location && typeof location.href === 'string') return location.href;
        return 'http://localhost/';
      };
      const endpointUrl = function () {
        try { return new URL(ENDPOINT, baseURI()).href; } catch (error) { return ENDPOINT; }
      };

      async function rawPost(op, payload, extraHeaders) {
        const body = Object.assign({ op }, payload && typeof payload === 'object' ? payload : {});
        const headers = { 'content-type': 'application/json' };
        if (extraHeaders && typeof extraHeaders === 'object') Object.assign(headers, extraHeaders);
        let response;
        try {
          response = await fetchImpl(endpointUrl(), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            credentials: 'same-origin',
            cache: 'no-store',
          });
        } catch (error) {
          const message = error && typeof error.message === 'string' ? error.message : 'network error';
          throw makeApiError('session-delete/network', message);
        }
        if (!isPlainObject(response)) {
          throw makeApiError('session-delete/invalid-response', 'invalid response');
        }
        return response;
      }

      async function readJson(response) {
        try {
          if (typeof response.json === 'function') return await response.json();
        } catch (error) { /* fall through */ }
        return undefined;
      }

      function errorFromResponse(response, body) {
        const status = typeof response.status === 'number' ? response.status : 0;
        if (isPlainObject(body) && isPlainObject(body.error)) {
          const code = typeof body.error.code === 'string' && body.error.code !== '' ? body.error.code : 'session-delete/internal';
          const message = typeof body.error.message === 'string' ? body.error.message : '';
          return makeApiError(code, message, body.error.details, status);
        }
        if (status === 403) return makeApiError('session-delete/forbidden', 'forbidden', undefined, status);
        if (status === 400) return makeApiError('session-delete/bad-request', 'bad request', undefined, status);
        if (status === 404) return makeApiError('session-delete/not-found', 'not found', undefined, status);
        const message = typeof response.statusText === 'string' && response.statusText !== ''
          ? response.statusText : ('HTTP ' + String(status));
        return makeApiError('session-delete/internal', message, undefined, status);
      }

      async function post(op, payload) {
        const response = await rawPost(op, payload);
        const body = await readJson(response);
        if (!response.ok) throw errorFromResponse(response, body);
        if (!isPlainObject(body) || body.ok !== true) {
          if (isPlainObject(body) && body.ok === false) throw errorFromResponse(response, body);
          throw makeApiError('session-delete/invalid-response', 'invalid response', undefined, response.status);
        }
        return body.value;
      }

      /**
       * Send `deleteBatch` with `Accept: application/x-ndjson` and emit each parsed
       * line through `onEvent`. A non-NDJSON aggregate envelope is adapted into the
       * same item/done events so an older Host response still works.
       */
      async function streamNdjson(op, payload, handlers) {
        const onEvent = handlers && typeof handlers.onEvent === 'function' ? handlers.onEvent : null;
        const response = await rawPost(op, payload, { accept: 'application/x-ndjson' });
        if (!response.ok) {
          const body = await readJson(response);
          throw errorFromResponse(response, body);
        }
        const headers = response.headers;
        const contentType = headers && typeof headers.get === 'function' ? (headers.get('content-type') || '') : '';
        const events = [];
        const items = [];
        let doneEvent = null;
        let malformed = 0;
        let buffer = '';
        const emit = function (event) {
          if (!isPlainObject(event) || typeof event.type !== 'string') return;
          events.push(event);
          if (event.type === 'item') items.push(event);
          else if (event.type === 'done') doneEvent = event;
          if (onEvent) onEvent(event);
        };
        const consumeLine = function (rawLine) {
          const line = rawLine.replace(/\r$/, '');
          if (line.trim() === '') return;
          let parsed;
          try { parsed = JSON.parse(line); } catch (error) { malformed += 1; return; }
          emit(parsed);
        };

        if (contentType.toLowerCase().indexOf('application/x-ndjson') === -1) {
          const body = await readJson(response);
          if (!isPlainObject(body) || body.ok !== true) {
            if (isPlainObject(body) && body.ok === false) throw errorFromResponse(response, body);
            throw makeApiError('session-delete/invalid-response', 'invalid response', undefined, response.status);
          }
          const value = body.value;
          if (isPlainObject(value) && Array.isArray(value.results)) {
            for (const result of value.results) {
              if (!isPlainObject(result) || typeof result.sessionId !== 'string') continue;
              if (result.ok === true) {
                emit({
                  type: 'item',
                  sessionId: result.sessionId,
                  ok: true,
                  batchId: typeof result.batchId === 'string' ? result.batchId : null,
                  expiresAt: Number.isFinite(result.expiresAt) ? result.expiresAt : null,
                });
              } else {
                emit({
                  type: 'item',
                  sessionId: result.sessionId,
                  ok: false,
                  error: isPlainObject(result.error) ? result.error : { code: 'session-delete/internal', message: '' },
                });
              }
            }
            let deleted = 0;
            let failed = 0;
            for (const item of items) { if (item.ok === true) deleted += 1; else failed += 1; }
            emit({ type: 'done', deleted: Number.isFinite(value.deleted) ? value.deleted : deleted, failed: Number.isFinite(value.failed) ? value.failed : failed });
            return { events, items, done: doneEvent, malformed };
          }
          throw makeApiError('session-delete/invalid-response', 'invalid response', undefined, response.status);
        }

        const consumeText = function (text, flush) {
          buffer += text;
          let index;
          while ((index = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            consumeLine(line);
          }
          if (flush && buffer.trim() !== '') {
            const line = buffer;
            buffer = '';
            consumeLine(line);
          }
        };

        try {
          const body = response.body;
          if (body && typeof body.getReader === 'function') {
            const reader = body.getReader();
            const decoder = new TextDecoder();
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              if (chunk.value !== undefined && chunk.value !== null) {
                consumeText(decoder.decode(chunk.value, { stream: true }), false);
              }
            }
            consumeText(decoder.decode(), true);
          } else {
            const text = typeof response.text === 'function' ? await response.text() : '';
            consumeText(text, true);
          }
        } catch (error) {
          const message = error && typeof error.message === 'string' ? error.message : 'stream interrupted';
          throw makeApiError('session-delete/incomplete', message, { malformed });
        }
        return { events, items, done: doneEvent, malformed };
      }

      return {
        endpointUrl,
        post,
        streamNdjson,
        plan: function (request) {
          const body = { sessionId: request.sessionId };
          if (typeof request.displayTitle === 'string' && request.displayTitle !== '') body.displayTitle = request.displayTitle;
          return post('plan', body);
        },
        deleteSession: function (request) {
          return post('delete', {
            sessionId: request.sessionId,
            displayTitle: request.displayTitle,
            stopActivity: request.stopActivity === true ? true : undefined,
            includeSubagents: true,
          });
        },
        workspacePlan: function (request) {
          return post('workspacePlan', { workspaceId: request.workspaceId, titles: request.titles || {} });
        },
        deleteBatch: function (sessionIds, options) {
          const opts = options && typeof options === 'object' ? options : {};
          const payload = { sessionIds, stopActivity: true };
          if (opts.titles && typeof opts.titles === 'object') payload.titles = opts.titles;
          return streamNdjson('deleteBatch', payload, { onEvent: opts.onEvent });
        },
        listTrash: function () { return post('listTrash', {}); },
        restore: function (request) { return post('restore', { batchId: request.batchId }); },
        purge: function (request) { return post('purge', { batchId: request.batchId, confirm: true }); },
        empty: function () { return post('empty', { confirm: true }); },
      };
    }

    /* ------------------------------------------------------------------ *
     * apply(ctx)
     * ------------------------------------------------------------------ */

    function apply(ctx) {
      ctx.effect(function () { return ctx.locale.register(NS, { zh: ZH, en: EN }); }, 'session-delete: dictionaries');
      const rawTBound = ctx.locale.bind(NS);
      const isEnglishLocale = function () {
        try {
          const current = typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : undefined;
          const id = current && typeof current === 'object' ? current.active : current;
          return typeof id === 'string' && id.toLowerCase().indexOf('en') === 0;
        } catch (error) {
          return false;
        }
      };
      const tBound = function (key, params) {
        const value = rawTBound(key, params);
        return isEnglishLocale() ? fixEnglishPlurals(value) : value;
      };
      const wrapT = function (raw) {
        if (typeof raw !== 'function') return tBound;
        return function (key, params) {
          const value = raw(key, params);
          return isEnglishLocale() ? fixEnglishPlurals(value) : value;
        };
      };

      /* ---- styles: injected <style>, removed on unload ---- */
      ctx.effect(function () {
        if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
          return undefined;
        }
        const style = document.createElement('style');
        style.setAttribute('data-dsh-session-delete', '');
        style.textContent = CSS;
        document.head.appendChild(style);
        return function () {
          if (style.parentNode && typeof style.parentNode.removeChild === 'function') style.parentNode.removeChild(style);
          else if (typeof style.remove === 'function') style.remove();
        };
      }, 'session-delete: styles');

      /* ---- stores (per apply lifetime) ---- */
      let disposed = false;
      let dialogSeq = 0;
      let toastSeq = 0;
      let toastTimer = null;
      let undoInFlight = false;
      const dialogStore = createStore(null);
      const selectionTips = createStore([]);
      const toastStore = createStore(null);
      const trashRevision = createStore(0);

      ctx.effect(function () {
        return function () {
          disposed = true;
          if (toastTimer !== null) { clearTimeout(toastTimer); toastTimer = null; }
        };
      }, 'session-delete: lifetime');

      /* ---- context helpers ---- */
      const transport = createTransport({
        fetchImpl: function (input, init) {
          const fn = typeof fetch === 'function' ? fetch : (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
          if (typeof fn !== 'function') return Promise.reject(new Error('fetch is unavailable'));
          return fn(input, init);
        },
      });
      const api = transport;

      const activeElement = function () {
        if (typeof document === 'undefined' || !document) return null;
        return document.activeElement || null;
      };

      const permissionSource = function (sessionId) {
        try {
          const remoteAccess = typeof ctx.get === 'function' ? ctx.get('remoteAccess') : undefined;
          if (!remoteAccess || typeof remoteAccess.source !== 'function') return undefined;
          const source = remoteAccess.source('session', sessionId, 'workspace/archiveSession');
          if (!source || typeof source.getSnapshot !== 'function') return undefined;
          return source;
        } catch (error) {
          return undefined;
        }
      };

      const isCurrentSession = function (sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return false;
        try {
          const info = ctx.sessions.retainInfo(sessionId).getSnapshot();
          return ((info && info.retainedBy && info.retainedBy.mainView) || 0) > 0;
        } catch (error) {
          return false;
        }
      };

      const selectPanel = function (panelId) {
        try { ctx.layout.selectPanel(panelId); } catch (error) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn('[session-delete] selectPanel failed', error);
        }
      };

      const refreshSessions = async function () {
        try { await ctx.sessions.refresh(); } catch (error) { /* best effort */ }
      };

      const bumpTrash = function () {
        if (!disposed) trashRevision.set(function (value) { return value + 1; });
      };

      const navigateAway = function (sessionIds) {
        const ids = Array.isArray(sessionIds)
          ? sessionIds.filter(function (id) { return typeof id === 'string' && id !== ''; })
          : (typeof sessionIds === 'string' && sessionIds !== '' ? [sessionIds] : []);
        let fellBack = false;
        const fallback = function () {
          if (fellBack || disposed) return;
          fellBack = true;
          selectPanel(null);
        };
        try {
          const result = ctx.uiWorkspace.startSession();
          if (result && typeof result.catch === 'function') result.catch(fallback);
        } catch (error) {
          fallback();
          return;
        }
        // uiWorkspace.startSession is synchronous `void` in 0.3.0-rc.2: a refused
        // creation shows a Workspace notice and leaves the old selection in place.
        // Check on the next task and switch the panel away if the deleted session
        // is still the main view.
        if (ids.length > 0 && typeof setTimeout === 'function') {
          const timer = setTimeout(function () {
            if (disposed || fellBack) return;
            try {
              if (ids.some(function (id) { return isCurrentSession(id); })) fallback();
            } catch (error) { /* best effort */ }
          }, 0);
          if (timer && typeof timer.unref === 'function') timer.unref();
        }
      };

      const collectSessionTitles = function () {
        try {
          return collectTitles(ctx.sessions.list.getSnapshot().byId);
        } catch (error) {
          return {};
        }
      };

      /* ---- toast store actions ---- */
      const clearToastTimer = function () {
        if (toastTimer !== null) { clearTimeout(toastTimer); toastTimer = null; }
      };

      const dismissToast = function (seq) {
        if (typeof seq === 'number') {
          const current = toastStore.getSnapshot();
          if (current === null || current.seq !== seq) return;
        }
        clearToastTimer();
        if (!disposed) toastStore.set(null);
      };

      const showToast = function (spec) {
        if (disposed) return null;
        const s = spec && typeof spec === 'object' ? spec : {};
        clearToastTimer();
        toastSeq += 1;
        const seq = toastSeq;
        const holdMs = typeof s.holdMs === 'number' && s.holdMs > 0 ? s.holdMs : HOLD_SHORT;
        toastStore.set({
          seq,
          tone: s.tone === 'success' || s.tone === 'warning' ? s.tone : null,
          text: typeof s.text === 'string' ? s.text : '',
          actions: Array.isArray(s.actions) ? s.actions : [],
          holdMs,
        });
        let timer = null;
        timer = setTimeout(function () {
          // Only the current timer may clear the handle: a stale callback must not orphan a newer toast timer.
          if (toastTimer === timer) toastTimer = null;
          if (!disposed && toastStore.getSnapshot() && toastStore.getSnapshot().seq === seq) toastStore.set(null);
        }, holdMs + FADE_MS);
        toastTimer = timer;
        // A host-like timer object may expose unref (Node tests); never keep a process alive for a toast.
        if (toastTimer && typeof toastTimer.unref === 'function') toastTimer.unref();
        return seq;
      };

      const showUndoToast = function (spec) {
        const s = spec && typeof spec === 'object' ? spec : {};
        const batchIds = Array.isArray(s.batchIds)
          ? s.batchIds.filter(function (id) { return typeof id === 'string' && id !== ''; })
          : [];
        if (batchIds.length === 0) return null;
        return showToast({
          tone: 'success',
          text: tBound(s.stopped === true ? 'toast.stoppedAndTrashed' : 'toast.trashed'),
          holdMs: HOLD_LONG,
          actions: [
            {
              label: tBound('toast.undo'),
              onClick: function () { void undoBatches(batchIds); },
            },
            {
              label: tBound('toast.openTrash'),
              prefix: tBound('toast.or'),
              onClick: function () { dismissToast(); selectPanel(PANEL_ID); },
            },
          ],
        });
      };

      const restoreBatches = async function (batchIds) {
        let failed = 0;
        let warned = false;
        for (const batchId of batchIds) {
          try {
            const value = await api.restore({ batchId });
            if (restoreHasWorkspaceWarning(value)) warned = true;
          } catch (error) { failed += 1; }
        }
        await refreshSessions();
        bumpTrash();
        return { failed, warned };
      };

      const undoBatches = async function (batchIds) {
        if (undoInFlight || disposed || !Array.isArray(batchIds) || batchIds.length === 0) return;
        undoInFlight = true;
        try {
          dismissToast();
          const outcome = await restoreBatches(batchIds);
          const failed = outcome.failed;
          const warned = outcome.warned;
          if (disposed) return;
          if (failed > 0) showToast({ tone: 'warning', text: tBound('toast.undoFailed'), holdMs: HOLD_SHORT });
          else if (warned) showToast({ tone: 'warning', text: tBound('toast.restoredUnattached'), holdMs: HOLD_SHORT });
          else showToast({ tone: 'success', text: tBound('toast.restored'), holdMs: HOLD_SHORT });
        } finally {
          undoInFlight = false;
        }
      };

      const openTrash = function () {
        dismissToast();
        selectPanel(PANEL_ID);
      };

      /* ---- dialog store actions ---- */
      const closeDialog = function (seq) {
        const current = dialogStore.getSnapshot();
        if (current === null) return;
        if (typeof seq === 'number' && current.seq !== seq) return;
        dialogStore.set(null);
      };

      const openDeleteDialog = function (request) {
        if (disposed || !request || typeof request.sessionId !== 'string' || request.sessionId === '') return;
        // A pending undo toast sits above modals (z 1100 > 1000); close it so a
        // confirmation dialog never competes with a live undo action.
        dismissToast();
        const displayTitle = typeof request.displayTitle === 'string' && request.displayTitle !== ''
          ? request.displayTitle : request.sessionId;
        dialogSeq += 1;
        dialogStore.set({
          type: 'delete',
          seq: dialogSeq,
          request: {
            sessionId: request.sessionId,
            displayTitle,
            trigger: activeElement(),
            isCurrent: isCurrentSession(request.sessionId),
          },
        });
      };

      const openBatchDialog = function (request) {
        if (disposed || !request || typeof request.workspaceId !== 'string' || request.workspaceId === '') return;
        dismissToast();
        dialogSeq += 1;
        dialogStore.set({
          type: 'batch',
          seq: dialogSeq,
          request: {
            workspaceId: request.workspaceId,
            workspaceTitle: typeof request.workspaceTitle === 'string' ? request.workspaceTitle : '',
            path: typeof request.path === 'string' ? request.path : '',
            initialIds: Array.isArray(request.initialIds) ? [...new Set(request.initialIds)] : [],
            trigger: activeElement(),
          },
        });
      };

      const openPurgeDialog = function (request) {
        if (disposed || !request || !request.batch || typeof request.batch.batchId !== 'string') return;
        dismissToast();
        dialogSeq += 1;
        dialogStore.set({
          type: 'purge',
          seq: dialogSeq,
          request: {
            batch: request.batch,
            trigger: request.trigger || activeElement(),
          },
        });
      };

      const openEmptyDialog = function (request) {
        if (disposed) return;
        dismissToast();
        dialogSeq += 1;
        dialogStore.set({
          type: 'empty',
          seq: dialogSeq,
          request: {
            count: request && Number.isFinite(request.count) ? request.count : 0,
            trigger: (request && request.trigger) || activeElement(),
          },
        });
      };

      /* ---- components (closure over this apply's ctx / stores / api) ---- */

      function DeleteDialog(props) {
        const dialog = props.dialog;
        const t = props.t || tBound;
        const request = dialog.request;
        const tRef = React.useRef(t);
        tRef.current = t;
        const aliveRef = React.useRef(true);
        const pairPlan = React.useState(null);
        const plan = pairPlan[0];
        const setPlan = pairPlan[1];
        const pairPlanError = React.useState(null);
        const planError = pairPlanError[0];
        const setPlanError = pairPlanError[1];
        const pairPhase = React.useState('planning');
        const phase = pairPhase[0];
        const setPhase = pairPhase[1];
        const pairError = React.useState(null);
        const error = pairError[0];
        const setError = pairError[1];
        const pairTick = React.useState(0);
        const tick = pairTick[0];
        const setTick = pairTick[1];
        const submittingRef = React.useRef(false);

        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);

        React.useEffect(function () {
          let alive = true;
          setPhase('planning');
          setPlanError(null);
          setError(null);
          api.plan({ sessionId: request.sessionId, displayTitle: request.displayTitle }).then(function (value) {
            if (!alive) return;
            setPlan(value && typeof value === 'object' ? value : {});
            setPhase('ready');
          }).catch(function (reason) {
            if (!alive) return;
            if (isBareCode(reason, 'not-found')) {
              closeDialog(dialog.seq);
              void refreshSessions();
              showToast({ text: tRef.current('toast.notFound'), holdMs: HOLD_SHORT });
              return;
            }
            setPlanError(reason);
            setPhase('error');
          });
          return function () { alive = false; };
        }, [dialog.seq, tick]);

        const isCurrent = request.isCurrent === true || isCurrentSession(request.sessionId);
        const model = plan !== null ? buildDeleteDialogModel(plan, { current: isCurrent, t, fallbackTitle: request.displayTitle }) : null;
        const busy = phase === 'deleting';
        const fallbackTitle = isCurrent ? t('dialog.current.title') : t('dialog.delete.title');
        const title = model ? model.title : fallbackTitle;
        const description = model
          ? model.description
          : t('dialog.delete.desc', { title: request.displayTitle, days: DEFAULT_RETENTION_DAYS });

        const onClose = function () {
          if (phase === 'deleting') return;
          closeDialog(dialog.seq);
        };

        const confirmDelete = function () {
          if (phase !== 'ready' || !model || !model.canDelete || busy || !aliveRef.current) return;
          if (submittingRef.current) return;
          submittingRef.current = true;
          setPhase('deleting');
          setError(null);
          // Decide navigation from the live main-view binding right before the request;
          // once the Host releases the session this binding may be gone.
          const currentBefore = isCurrentSession(request.sessionId);
          const wasRunning = model.running;
          api.deleteSession({
            sessionId: request.sessionId,
            displayTitle: request.displayTitle,
            stopActivity: wasRunning ? true : undefined,
          }).then(function (result) {
            if (!aliveRef.current) return;
            const value = result && typeof result === 'object' ? result : {};
            closeDialog(dialog.seq);
            if (currentBefore) navigateAway(request.sessionId);
            void refreshSessions();
            bumpTrash();
            const stopped = value.stopped === true || wasRunning;
            if (typeof value.batchId === 'string' && value.batchId !== '') {
              showUndoToast({ batchIds: [value.batchId], stopped });
            } else {
              showToast({ tone: 'success', text: tRef.current('toast.deleted'), holdMs: HOLD_SHORT });
            }
          }).catch(function (reason) {
            submittingRef.current = false;
            if (!aliveRef.current) return;
            if (isBareCode(reason, 'not-found')) {
              closeDialog(dialog.seq);
              void refreshSessions();
              showToast({ text: tRef.current('toast.notFound'), holdMs: HOLD_SHORT });
              return;
            }
            setError(reason);
            setPhase('ready');
            const bare = errorBare(reason);
            if (bare === 'active-work' || bare === 'live-session' || bare === 'stop-timeout' || bare === 'stop-failed') {
              api.plan({ sessionId: request.sessionId, displayTitle: request.displayTitle }).then(function (next) {
                if (aliveRef.current && next && typeof next === 'object') setPlan(next);
              }).catch(function () { /* keep the previous plan */ });
            }
          });
        };

        const body = [];
        if (model && model.running && model.activityItems.length > 0) {
          body.push(h('ul', { key: 'acts', className: 'dsh-sd-acts', 'aria-label': model.activityLabel },
            model.activityItems.map(function (line, index) { return h('li', { key: index }, line); })));
        }
        if (model) {
          for (let index = 0; index < model.notes.length; index += 1) {
            body.push(h('p', { key: 'note-' + index, className: 'dsh-sd-note' }, model.notes[index]));
          }
          if (!model.canDelete) {
            body.push(h('p', { key: 'blocker', className: 'dsh-sd-blocker', role: 'status' }, model.blockerText));
          }
        }
        if (phase === 'planning') {
          body.push(h('div', { key: 'loading', className: 'dsh-sd-status', role: 'status' }, t('dialog.loading')));
        }
        if (busy) {
          body.push(h('div', { key: 'status', className: 'dsh-sd-status', role: 'status' }, model ? model.pendingLabel : t('dialog.pendingDelete')));
        }
        if (planError !== null) {
          body.push(h('div', { key: 'plan-error', className: 'dsh-sd-error', role: 'alert' }, describeError(t, planError, null)));
          body.push(h('div', { key: 'plan-retry', className: 'dsh-sd-inline-action' },
            h(SdButton, { size: 'sm', variant: 'outline', onClick: function () { setTick(function (value) { return value + 1; }); } }, t('dialog.retry'))));
        }
        if (error !== null) {
          body.push(h('div', { key: 'error', className: 'dsh-sd-error', role: 'alert' }, describeError(t, error, 'toast.deleteFailed')));
        }

        const confirmDisabled = busy || !model || !model.canDelete;
        return h(SdModal, {
          title,
          description,
          children: body,
          footer: [
            h(SdButton, { key: 'cancel', variant: 'outline', size: 'md', disabled: busy, autofocus: true, onClick: onClose }, t('dialog.cancel')),
            h(SdButton, { key: 'confirm', variant: 'outline', size: 'md', danger: true, disabled: confirmDisabled, onClick: confirmDelete },
              model ? model.actionLabel : t('dialog.delete.action')),
          ],
          closeLabel: t('dialog.close'),
          busy,
          restoreTo: request.trigger,
          onClose,
        });
      }

      function PurgeDialog(props) {
        const dialog = props.dialog;
        const t = props.t || tBound;
        const tRef = React.useRef(t);
        tRef.current = t;
        const batch = dialog.request.batch || {};
        const aliveRef = React.useRef(true);
        const pairBusy = React.useState(false);
        const busy = pairBusy[0];
        const setBusy = pairBusy[1];
        const pairError = React.useState(null);
        const error = pairError[0];
        const setError = pairError[1];
        const submittingRef = React.useRef(false);

        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);

        const onClose = function () {
          if (busy) return;
          closeDialog(dialog.seq);
        };
        const confirmPurge = function () {
          if (busy || submittingRef.current || !aliveRef.current) return;
          submittingRef.current = true;
          setBusy(true);
          setError(null);
          api.purge({ batchId: batch.batchId }).then(function () {
            if (!aliveRef.current) return;
            closeDialog(dialog.seq);
            bumpTrash();
            void refreshSessions();
            showToast({ tone: 'success', text: tRef.current('toast.purged'), holdMs: HOLD_SHORT });
          }).catch(function (reason) {
            submittingRef.current = false;
            if (!aliveRef.current) return;
            setBusy(false);
            setError(reason);
          });
        };
        const body = [];
        if (busy) body.push(h('div', { key: 'status', className: 'dsh-sd-status', role: 'status' }, t('dialog.pendingPurge')));
        if (error !== null) body.push(h('div', { key: 'error', className: 'dsh-sd-error', role: 'alert' }, describeError(t, error, 'trash.error.purge')));
        const title = typeof batch.title === 'string' && batch.title.trim() !== '' ? batch.title : t('trash.untitled');
        return h(SdModal, {
          title: t('dialog.purge.title'),
          tone: 'warning',
          description: t('dialog.purge.desc', { title }),
          children: body,
          footer: [
            h(SdButton, { key: 'cancel', variant: 'outline', size: 'md', disabled: busy, autofocus: true, onClick: onClose }, t('dialog.cancel')),
            h(SdButton, { key: 'confirm', variant: 'outline', size: 'md', danger: true, strong: true, disabled: busy, onClick: confirmPurge }, t('dialog.purge.action')),
          ],
          closeLabel: t('dialog.close'),
          busy,
          restoreTo: dialog.request.trigger,
          onClose,
        });
      }

      function EmptyDialog(props) {
        const dialog = props.dialog;
        const t = props.t || tBound;
        const tRef = React.useRef(t);
        tRef.current = t;
        const count = Number.isFinite(dialog.request.count) ? dialog.request.count : 0;
        const aliveRef = React.useRef(true);
        const pairBusy = React.useState(false);
        const busy = pairBusy[0];
        const setBusy = pairBusy[1];
        const pairError = React.useState(null);
        const error = pairError[0];
        const setError = pairError[1];
        const submittingRef = React.useRef(false);

        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);

        const onClose = function () {
          if (busy) return;
          closeDialog(dialog.seq);
        };
        const confirmEmpty = function () {
          if (busy || submittingRef.current || !aliveRef.current) return;
          submittingRef.current = true;
          setBusy(true);
          setError(null);
          api.empty().then(function (value) {
            if (!aliveRef.current) return;
            closeDialog(dialog.seq);
            bumpTrash();
            void refreshSessions();
            const kind = emptyOutcomeKind(value);
            if (kind === 'partial') {
              showToast({ tone: 'warning', text: tRef.current('toast.emptyPartial'), holdMs: HOLD_SHORT });
            } else if (kind === 'skipped') {
              showToast({ tone: 'warning', text: tRef.current('toast.emptiedSkipped'), holdMs: HOLD_SHORT });
            } else {
              showToast({ tone: 'success', text: tRef.current('toast.emptied'), holdMs: HOLD_SHORT });
            }
          }).catch(function (reason) {
            submittingRef.current = false;
            if (!aliveRef.current) return;
            setBusy(false);
            setError(reason);
          });
        };
        const body = [];
        if (busy) body.push(h('div', { key: 'status', className: 'dsh-sd-status', role: 'status' }, t('dialog.pendingEmpty')));
        if (error !== null) body.push(h('div', { key: 'error', className: 'dsh-sd-error', role: 'alert' }, describeError(t, error, 'trash.error.empty')));
        return h(SdModal, {
          title: t('dialog.empty.title'),
          tone: 'warning',
          description: t('dialog.empty.desc', { n: count }),
          children: body,
          footer: [
            h(SdButton, { key: 'cancel', variant: 'outline', size: 'md', disabled: busy, autofocus: true, onClick: onClose }, t('dialog.cancel')),
            h(SdButton, { key: 'confirm', variant: 'outline', size: 'md', danger: true, strong: true, disabled: busy, onClick: confirmEmpty }, t('dialog.empty.action')),
          ],
          closeLabel: t('dialog.close'),
          busy,
          restoreTo: dialog.request.trigger,
          onClose,
        });
      }

      function BatchDialog(props) {
        const dialog = props.dialog;
        const t = props.t || tBound;
        const tRef = React.useRef(t);
        tRef.current = t;
        const request = dialog.request || {};
        const aliveRef = React.useRef(true);

        const pairPhase = React.useState('loading');
        const phase = pairPhase[0];
        const setPhase = pairPhase[1];
        const pairPlan = React.useState(null);
        const plan = pairPlan[0];
        const setPlan = pairPlan[1];
        const pairPlanError = React.useState(null);
        const planError = pairPlanError[0];
        const setPlanError = pairPlanError[1];
        const pairTick = React.useState(0);
        const tick = pairTick[0];
        const setTick = pairTick[1];
        const pairSelected = React.useState([]);
        const selected = pairSelected[0];
        const setSelected = pairSelected[1];
        const pairOutcomes = React.useState({});
        const outcomes = pairOutcomes[0];
        const setOutcomes = pairOutcomes[1];
        const outcomesRef = React.useRef({});
        const pairRunIds = React.useState([]);
        const runIds = pairRunIds[0];
        const setRunIds = pairRunIds[1];
        const pairProgress = React.useState({ done: 0, total: 0 });
        const progress = pairProgress[0];
        const setProgress = pairProgress[1];
        const pairRunError = React.useState(null);
        const runError = pairRunError[0];
        const setRunError = pairRunError[1];
        const currentIdsRef = React.useRef(new Set());
        const runningRef = React.useRef(false);
        const finishedRef = React.useRef(false);

        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);

        React.useEffect(function () {
          let alive = true;
          setPhase('loading');
          setPlanError(null);
          const titles = collectSessionTitles();
          const loadPlan = async () => {
            if (!request.initialIds?.length)
              return api.workspacePlan({ workspaceId: request.workspaceId, titles });
            const sessions = [];
            for (let i = 0; i < request.initialIds.length && alive; i += 5) {
              const batch = await Promise.all(
                request.initialIds.slice(i, i + 5).map(async (sessionId) => {
                  const entry = await api.plan({ sessionId, displayTitle: titles[sessionId] });
                  if (entry.sessionId !== sessionId || typeof entry.canDelete !== 'boolean')
                    throw new Error('Invalid session plan');
                  return { ...entry, subagentsCount: entry.subagents?.count || 0 };
                }),
              );
              sessions.push(...batch);
            }
            return { sessions };
          };
          loadPlan().then(function (value) {
            if (!alive) return;
            const nextPlan = normalizeWorkspacePlan(value, titles);
            outcomesRef.current = {};
            currentIdsRef.current = new Set();
            setOutcomes({});
            const allowed = new Set(selectableIds(nextPlan.sessions));
            setSelected((request.initialIds || []).filter(id => allowed.has(id)));
            setRunIds([]);
            setProgress({ done: 0, total: 0 });
            setRunError(null);
            setPlan(nextPlan);
            setPhase('select');
          }).catch(function (reason) {
            if (!alive) return;
            setPlanError(reason);
            setPhase('error');
          });
          return function () { alive = false; };
        }, [dialog.seq, tick]);

        const updateOutcomes = function (updater) {
          const next = updater(outcomesRef.current);
          if (next === outcomesRef.current) return;
          outcomesRef.current = next;
          setOutcomes(next);
        };

        const successfulOutcomes = function () {
          const list = [];
          const snapshot = outcomesRef.current || {};
          for (const sessionId of Object.keys(snapshot)) {
            const outcome = snapshot[sessionId];
            if (outcome && outcome.status === 'success') {
              list.push({
                sessionId,
                batchId: typeof outcome.batchId === 'string' && outcome.batchId !== '' ? outcome.batchId : null,
              });
            }
          }
          return list;
        };

        const finishAndClose = function () {
          if (finishedRef.current) return;
          finishedRef.current = true;
          const successes = successfulOutcomes();
          // Only batches with a journal can be undone; a memory-only blank session has batchId null.
          const batchIds = successes
            .map(function (item) { return item.batchId; })
            .filter(function (id) { return typeof id === 'string' && id !== ''; });
          // Navigation must consider every deleted success, including a blank current session without a batch.
          const currentGone = successes.some(function (item) { return currentIdsRef.current.has(item.sessionId); });
          closeDialog(dialog.seq);
            if (currentGone) navigateAway(Array.from(currentIdsRef.current));
          void refreshSessions();
          bumpTrash();
          if (batchIds.length > 0) showUndoToast({ batchIds, stopped: false });
          else if (successes.length > 0) showToast({ tone: 'success', text: tRef.current('toast.deleted'), holdMs: HOLD_SHORT });
        };

        const onClose = function () {
          if (phase === 'running') return;
          if (phase === 'partial') { finishAndClose(); return; }
          closeDialog(dialog.seq);
        };

        const runBatch = function (ids) {
          const list = Array.isArray(ids) ? ids.filter(function (id) { return typeof id === 'string'; }) : [];
          if (list.length === 0 || !aliveRef.current || runningRef.current || finishedRef.current) return;
          runningRef.current = true;
          for (const id of list) {
            if (isCurrentSession(id)) currentIdsRef.current.add(id);
          }
          const requested = new Set(list);
          setPhase('running');
          setRunIds(list);
          setRunError(null);
          setProgress({ done: 0, total: list.length });
          updateOutcomes(function (prev) {
            const next = Object.assign({}, prev);
            for (const id of list) next[id] = { status: 'pending' };
            return next;
          });
          const onEvent = function (event) {
            if (!aliveRef.current || !event || event.type !== 'item') return;
            if (typeof event.sessionId !== 'string' || !requested.has(event.sessionId)) return;
            const outcome = event.ok === true
              ? {
                status: 'success',
                batchId: typeof event.batchId === 'string' ? event.batchId : null,
                expiresAt: Number.isFinite(event.expiresAt) ? event.expiresAt : null,
              }
              : {
                status: 'failed',
                error: event.error && typeof event.error === 'object' ? event.error : { code: 'session-delete/incomplete', message: '' },
              };
            updateOutcomes(function (prev) {
              const existing = prev[event.sessionId];
              if (existing && existing.status !== 'pending') return prev;
              const next = Object.assign({}, prev);
              next[event.sessionId] = outcome;
              return next;
            });
            const snapshot = outcomesRef.current || {};
            let doneCount = 0;
            for (const id of list) {
              if (snapshot[id] && snapshot[id].status !== 'pending') doneCount += 1;
            }
            setProgress({ done: doneCount, total: list.length });
          };
          api.deleteBatch(list, { titles: collectSessionTitles(), onEvent }).then(function () {
            runningRef.current = false;
            if (!aliveRef.current) return;
            updateOutcomes(function (prev) {
              const next = Object.assign({}, prev);
              for (const id of list) {
                const current = next[id];
                if (!current || current.status === 'pending') {
                  next[id] = { status: 'failed', error: { code: 'session-delete/incomplete', message: '' } };
                }
              }
              return next;
            });
            const snapshot = outcomesRef.current || {};
            const failed = list.filter(function (id) { return !snapshot[id] || snapshot[id].status !== 'success'; });
            setProgress({ done: list.length, total: list.length });
            if (failed.length === 0) finishAndClose();
            else setPhase('partial');
          }).catch(function (reason) {
            runningRef.current = false;
            if (!aliveRef.current) return;
            const failure = reason && typeof reason === 'object' ? reason : { code: 'session-delete/internal', message: '' };
            updateOutcomes(function (prev) {
              const next = Object.assign({}, prev);
              for (const id of list) {
                const current = next[id];
                if (!current || current.status === 'pending') next[id] = { status: 'failed', error: failure };
              }
              return next;
            });
            setRunError(failure);
            setPhase('partial');
          });
        };

        const selectable = plan ? selectableIds(plan.sessions) : [];
        const selectAllState = computeSelectAll(selectable, selected);
        const selectedCount = selectAllState.count;

        const toggle = function (sessionId) {
          if (phase !== 'select') return;
          setSelected(function (prev) { return toggleSelection(prev, sessionId, selectable); });
        };
        const toggleAll = function () {
          if (phase !== 'select') return;
          setSelected(selectAllState.allSelected ? [] : selectable.slice());
        };
        const confirmBatch = function () {
          if (phase !== 'select' || !plan) return;
          const ids = selectable.filter(function (id) { return selected.indexOf(id) !== -1; });
          if (ids.length === 0) return;
          runBatch(ids);
        };
        const retryFailed = function () {
          if (phase !== 'partial' || !plan) return;
          const failedIds = plan.sessions
            .map(function (session) { return session.sessionId; })
            .filter(function (id) { return outcomes[id] && outcomes[id].status === 'failed'; });
          if (failedIds.length === 0) return;
          runBatch(failedIds);
        };

        /* ---- footer ---- */
        let footer;
        if (phase === 'partial') {
          footer = [
            h(SdButton, { key: 'retry', variant: 'outline', size: 'md', danger: true, onClick: retryFailed }, t('batch.retry')),
            h(SdButton, { key: 'done', variant: 'outline', size: 'md', autofocus: true, onClick: finishAndClose }, t('batch.done')),
          ];
        } else {
          const totalForLabel = phase === 'running' ? (runIds.length || selectedCount) : selectedCount;
          footer = [
            h(SdButton, { key: 'cancel', variant: 'outline', size: 'md', disabled: phase === 'running', autofocus: phase !== 'running', onClick: onClose }, t('dialog.cancel')),
            h(SdButton, {
              key: 'confirm',
              variant: 'outline',
              size: 'md',
              danger: true,
              disabled: phase !== 'select' || selectedCount === 0,
              onClick: confirmBatch,
            }, t('batch.action', { n: totalForLabel })),
          ];
        }

        /* ---- body ---- */
        const workspaceLabel = request.workspaceTitle
          || (plan && plan.workspace && typeof plan.workspace.title === 'string' ? plan.workspace.title : '')
          || request.workspaceId || '';
        const body = [];
        if (workspaceLabel !== '' && !request.initialIds?.length) {
          body.push(h('p', { key: 'ws', className: 'dsh-sd-batch-ws' }, t('batch.workspace', { workspace: workspaceLabel })));
        }

        const renderRow = function (session, index) {
          const outcome = outcomes[session.sessionId];
          const checking = phase === 'select';
          const badges = [];
          if (session.running) badges.push(h('span', { key: 'running', className: 'dsh-sd-badge' }, t('batch.running')));
          if (session.archived) badges.push(h('span', { key: 'archived', className: 'dsh-sd-badge' }, t('batch.archived')));
          if (session.subagentsCount > 0) badges.push(h('span', { key: 'sub', className: 'dsh-sd-badge' }, t('batch.subagents', { n: session.subagentsCount })));
          const denyText = session.canDelete === false ? blockerText(session.blockers, t) : '';
          const sizeText = checking ? formatBytes(session.bytes) : '';
          const statusNodes = [];
          if (!checking) {
            if (!outcome || outcome.status === 'pending') {
              statusNodes.push(h('div', { key: 'status', className: 'dsh-sd-batch-status' }, t('batch.item.pending')));
            } else if (outcome.status === 'success') {
              statusNodes.push(h('div', { key: 'status', className: 'dsh-sd-batch-status dsh-sd-batch-status-ok' },
                h('span', { className: 'dsh-sd-batch-status-icon', 'aria-hidden': 'true' }, h(CheckCircleIcon, { size: 14 })),
                t('batch.item.success')));
            } else {
              statusNodes.push(h('div', { key: 'status', className: 'dsh-sd-batch-status dsh-sd-batch-status-fail' },
                t('batch.item.failed', { message: describeError(t, outcome.error, null) })));
            }
          }
          const checked = checking ? selected.indexOf(session.sessionId) !== -1 : outcome !== undefined;
          return h('li', {
            key: session.sessionId,
            className: 'dsh-sd-batch-row' + (session.canDelete === false ? ' dsh-sd-batch-row-deny' : ''),
          },
            h('label', { className: 'dsh-sd-batch-label' },
              h('input', {
                type: 'checkbox',
                className: 'dsh-sd-checkbox dsh-sd-batch-check',
                checked,
                disabled: !checking || session.canDelete === false,
                readOnly: !checking,
                'aria-describedby': denyText !== '' ? 'dsh-sd-deny-' + index : undefined,
                onChange: checking ? function () { toggle(session.sessionId); } : undefined,
              }),
              h('span', { className: 'dsh-sd-batch-main' },
                h('span', { className: 'dsh-sd-batch-title' },
                  h('span', { className: 'dsh-sd-batch-name' }, session.title),
                  badges,
                ),
                sizeText !== '' ? h('span', { className: 'dsh-sd-batch-meta' }, sizeText) : null,
                denyText !== '' ? h('span', { id: 'dsh-sd-deny-' + index, className: 'dsh-sd-batch-deny' }, denyText) : null,
                statusNodes,
              ),
            ),
          );
        };

        if (phase === 'loading') {
          const rows = [];
          for (let index = 0; index < 3; index += 1) {
            rows.push(h('div', { key: index, className: 'dsh-sd-skeleton-row', 'aria-hidden': 'true' },
              h('span', { className: 'dsh-sd-skel dsh-sd-skel-icon' }),
              h('span', { className: 'dsh-sd-skel-lines' },
                h('span', { className: 'dsh-sd-skel dsh-sd-skel-title' }),
                h('span', { className: 'dsh-sd-skel dsh-sd-skel-meta' }),
              ),
            ));
          }
          body.push(h('div', { key: 'loading', className: 'dsh-sd-skeleton', role: 'status', 'aria-label': t('batch.loading') },
            h('span', { className: 'dsh-sd-sr' }, t('batch.loading')),
            rows,
          ));
        } else if (phase === 'error') {
          body.push(h('div', { key: 'error', className: 'dsh-sd-notice', role: 'alert' },
            h('p', null, isForbidden(planError) ? t('error.forbidden') : t('batch.error.load')),
            h(SdButton, { size: 'sm', variant: 'outline', onClick: function () { setTick(function (value) { return value + 1; }); } }, t('trash.retry')),
          ));
        } else if (plan) {
          const showSelection = phase === 'select';
          const visible = showSelection
            ? plan.sessions
            : plan.sessions.filter(function (session) {
              return outcomes[session.sessionId] !== undefined || runIds.indexOf(session.sessionId) !== -1;
            });
          if (showSelection) {
            body.push(h('div', { key: 'toolbar', className: 'dsh-sd-batch-toolbar' },
              h('span', { className: 'dsh-sd-batch-count' }, t('batch.selected', { n: selectedCount })),
              h(SdButton, { size: 'sm', variant: 'ghost', disabled: selectable.length === 0, onClick: toggleAll },
                selectAllState.allSelected ? t('batch.clearAll') : t('batch.selectAll')),
            ));
            if (plan.sessions.length === 0) {
              body.push(h('p', { key: 'empty', className: 'dsh-sd-note' }, t('batch.empty')));
            } else {
              body.push(h('ul', { key: 'list', className: 'dsh-sd-batch-list', 'aria-label': t('batch.selectLabel') },
                plan.sessions.map(renderRow)));
            }
            const selectedHasCurrent = selected.some(function (id) { return isCurrentSession(id); });
            if (selectedHasCurrent) {
              body.push(h('p', { key: 'current', className: 'dsh-sd-note dsh-sd-batch-note' }, t('batch.currentNote')));
            }
          } else if (phase === 'running') {
            body.push(h('div', { key: 'progress', className: 'dsh-sd-status', role: 'status' }, t('batch.progress', { done: progress.done, total: progress.total })));
            body.push(h('ul', { key: 'list', className: 'dsh-sd-batch-list', 'aria-label': t('batch.selectLabel') },
              visible.map(renderRow)));
          } else if (phase === 'partial') {
            const all = Object.keys(outcomes).map(function (id) { return outcomes[id]; });
            const okCount = all.filter(function (item) { return item && item.status === 'success'; }).length;
            const failCount = all.filter(function (item) { return item && item.status === 'failed'; }).length;
            if (runError !== null) {
              body.push(h('div', { key: 'run-error', className: 'dsh-sd-error', role: 'alert' }, describeError(t, runError, 'toast.deleteFailed')));
            }
            body.push(h('p', { key: 'summary', className: 'dsh-sd-note' },
              okCount > 0 ? t('batch.summary.partial', { ok: okCount, failed: failCount }) : t('batch.summary.allFailed')));
            body.push(h('ul', { key: 'list', className: 'dsh-sd-batch-list', 'aria-label': t('batch.selectLabel') },
              visible.map(renderRow)));
          }
        }

        return h(SdModal, {
          title: request.initialIds?.length ? (isEnglishLocale()?'Delete selected sessions':'删除所选会话') : t('batch.title'),
          description: t('batch.desc'),
          children: body,
          footer,
          closeLabel: t('dialog.close'),
          busy: phase === 'running',
          wide: true,
          restoreTo: request.trigger,
          onClose,
        });
      }

      function Overlay(props) {
        const t = wrapT(props && props.t ? props.t : tBound);
        const currentDialog = useObservable(dialogStore);
        const currentToast = useObservable(toastStore);
        const tips = useObservable(selectionTips);
        const tip = ([element, label], nested) =>
          h(
            Tooltip,
            {
              key: element.dataset.groupKey || element.tagName,
              label,
              side: 'bottom',
              delayMs: 500,
              portal: true,
            },
            h(SelectionAnchor, { element }, nested),
          );
        const children =
          Tooltip && tips.length
            ? [
                tip(
                  tips[0],
                  tips.slice(1).map((item) => tip(item)),
                ),
              ]
            : [];
        if (currentDialog !== null) {
          let node = null;
          if (currentDialog.type === 'delete') node = h(DeleteDialog, { key: 'delete-' + currentDialog.seq, dialog: currentDialog, t });
          else if (currentDialog.type === 'purge') node = h(PurgeDialog, { key: 'purge-' + currentDialog.seq, dialog: currentDialog, t });
          else if (currentDialog.type === 'empty') node = h(EmptyDialog, { key: 'empty-' + currentDialog.seq, dialog: currentDialog, t });
          else if (currentDialog.type === 'batch') node = h(BatchDialog, { key: 'batch-' + currentDialog.seq, dialog: currentDialog, t });
          if (node !== null) children.push(node);
        }
        if (currentToast !== null) {
          children.push(h(ToastView, { key: 'toast-' + currentToast.seq, toast: currentToast }));
        }
        if (children.length === 0) return null;
        return ReactDOM.createPortal(h(React.Fragment, null, children), document.body);
      }

      function TrashPage(props) {
        const t = wrapT(props && props.t ? props.t : tBound);
        const tRef = React.useRef(t);
        tRef.current = t;
        const aliveRef = React.useRef(true);
        const pairState = React.useState({ status: 'loading', data: null, error: null });
        const state = pairState[0];
        const setState = pairState[1];
        const pairRowBusy = React.useState({});
        const rowBusy = pairRowBusy[0];
        const setRowBusy = pairRowBusy[1];
        const rowBusyRef = React.useRef({});
        const pairRowErrors = React.useState({});
        const rowErrors = pairRowErrors[0];
        const setRowErrors = pairRowErrors[1];
        const pairTick = React.useState(0);
        const tick = pairTick[0];
        const setTick = pairTick[1];
        const revision = useObservable(trashRevision);

        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);

        React.useEffect(function () {
          let alive = true;
          setState(function (prev) {
            return { status: prev.data ? 'refreshing' : 'loading', data: prev.data, error: null };
          });
          api.listTrash().then(function (value) {
            if (!alive) return;
            setState({ status: 'ready', data: normalizeTrashData(value), error: null });
          }).catch(function (reason) {
            if (!alive) return;
            setState(function (prev) {
              return { status: prev.data ? 'ready' : 'error', data: prev.data, error: reason };
            });
          });
          return function () { alive = false; };
        }, [revision, tick]);

        const reloadList = async function () {
          try {
            const value = await api.listTrash();
            if (!aliveRef.current) return;
            setState({ status: 'ready', data: normalizeTrashData(value), error: null });
          } catch (reason) {
            if (!aliveRef.current) return;
            setState(function (prev) {
              return { status: prev.data ? 'ready' : 'error', data: prev.data, error: reason };
            });
          }
        };

        const restoreBatch = async function (batch) {
          const batchId = batch && typeof batch.batchId === 'string' ? batch.batchId : '';
          if (batchId === '' || rowBusyRef.current[batchId]) return;
          rowBusyRef.current[batchId] = 'restore';
          setRowBusy(Object.assign({}, rowBusyRef.current));
          setRowErrors(function (prev) {
            if (!(batchId in prev)) return prev;
            const next = Object.assign({}, prev);
            delete next[batchId];
            return next;
          });
          try {
            const restoredValue = await api.restore({ batchId });
            await refreshSessions();
            if (!aliveRef.current) return;
            await reloadList();
            if (!aliveRef.current) return;
            if (restoreHasWorkspaceWarning(restoredValue)) {
              showToast({ tone: 'warning', text: tRef.current('toast.restoredUnattached'), holdMs: HOLD_SHORT });
            } else {
              showToast({ tone: 'success', text: tRef.current('toast.restored'), holdMs: HOLD_SHORT });
            }
          } catch (reason) {
            if (aliveRef.current) {
              setRowErrors(function (prev) {
                const next = Object.assign({}, prev);
                next[batchId] = reason;
                return next;
              });
            }
          } finally {
            if (aliveRef.current) {
              delete rowBusyRef.current[batchId];
              setRowBusy(Object.assign({}, rowBusyRef.current));
            }
          }
        };

        const data = state.data;
        const loading = state.status === 'loading';
        const loadError = state.error;
        const batches = data ? data.batches : [];
        const retentionDays = data ? data.retentionDays : DEFAULT_RETENTION_DAYS;
        const purgeableCount = countTrashSessions(batches);
        const anyRowBusy = Object.keys(rowBusy).length > 0;
        const clearDisabled = loading || !data || purgeableCount === 0 || anyRowBusy;

        const retryLoad = function () { setTick(function (value) { return value + 1; }); };

        const renderRow = function (batch, index) {
          const view = buildTrashRowView(batch, { now: Date.now(), t });
          const busy = rowBusy[view.batchId];
          const rowError = rowErrors[view.batchId];
          const metaChildren = [];
          for (let partIndex = 0; partIndex < view.metaParts.length; partIndex += 1) {
            const part = view.metaParts[partIndex];
            if (partIndex > 0) metaChildren.push(h('span', { key: 'sep-' + partIndex, 'aria-hidden': 'true' }, ' · '));
            metaChildren.push(h('span', { key: part.key, className: part.danger ? 'dsh-sd-expiring' : undefined }, part.text));
          }
          if (view.partial) {
            metaChildren.push(h('span', { key: 'sep-partial', 'aria-hidden': 'true' }, ' · '));
            metaChildren.push(h('span', { key: 'partial', className: 'dsh-sd-warn' }, t('trash.partial')));
          }
          return h('li', { key: view.batchId || index, className: 'dsh-sd-row' },
            h('span', { className: 'dsh-sd-row-icon', 'aria-hidden': 'true' }, h(TrashGlyph, { size: 20 })),
            h('div', { className: 'dsh-sd-row-main' },
              h('div', { className: 'dsh-sd-row-title' },
                h('span', { className: 'dsh-sd-row-name' }, view.title),
                view.showTag ? h('span', { className: 'dsh-sd-tag' }, view.sessionCountLabel) : null,
              ),
              view.metaParts.length > 0 ? h('div', { className: 'dsh-sd-row-meta' }, metaChildren) : null,
              view.stateNoteKey ? h('div', { className: 'dsh-sd-row-note' }, t(view.stateNoteKey)) : null,
              busy === 'restore' ? h('div', { className: 'dsh-sd-row-status', role: 'status' }, t('trash.restore.pending')) : null,
              rowError ? h('div', { className: 'dsh-sd-row-error', role: 'alert' },
                t('trash.error.restore', { message: describeError(t, rowError, null) })) : null,
            ),
            h('div', { className: 'dsh-sd-row-actions' },
              h(SdButton, {
                size: 'sm',
                variant: 'outline',
                disabled: Boolean(busy) || !view.canRestore,
                onClick: function () { void restoreBatch(batch); },
              }, t('trash.restore')),
              h(SdButton, {
                size: 'sm',
                variant: 'outline',
                danger: true,
                strong: true,
                disabled: Boolean(busy) || !view.canPurge,
                onClick: function () { openPurgeDialog({ batch, trigger: activeElement() }); },
              }, t(view.purgeLabelKey)),
            ),
          );
        };

        const skeletonRows = [];
        for (let index = 0; index < 3; index += 1) {
          skeletonRows.push(h('div', { key: index, className: 'dsh-sd-skeleton-row', 'aria-hidden': 'true' },
            h('span', { className: 'dsh-sd-skel dsh-sd-skel-icon' }),
            h('span', { className: 'dsh-sd-skel-lines' },
              h('span', { className: 'dsh-sd-skel dsh-sd-skel-title' }),
              h('span', { className: 'dsh-sd-skel dsh-sd-skel-meta' }),
            ),
          ));
        }

        const sections = [];
        if (loading) {
          sections.push(h('div', { key: 'skeleton', className: 'dsh-sd-skeleton', role: 'status', 'aria-label': t('trash.loading') },
            h('span', { className: 'dsh-sd-sr' }, t('trash.loading')),
            skeletonRows,
          ));
        }
        if (!loading && loadError !== null && loadError !== undefined) {
          sections.push(h('div', { key: 'notice', className: 'dsh-sd-notice', role: 'alert' },
            h('p', null, isForbidden(loadError) ? t('error.forbidden') : t('trash.error.load')),
            h(SdButton, { size: 'sm', variant: 'outline', onClick: retryLoad }, t('trash.retry')),
          ));
        }
        if (!loading && data && batches.length === 0) {
          sections.push(h('div', { key: 'empty', className: 'dsh-sd-empty' },
            h('span', { className: 'dsh-sd-empty-icon', 'aria-hidden': 'true' }, h(TrashGlyph, { size: 36 })),
            h('div', { className: 'dsh-sd-empty-title' }, t('trash.empty.title')),
            h('div', { className: 'dsh-sd-empty-sub' }, t('trash.empty.sub')),
            h(SdButton, { size: 'sm', variant: 'outline', onClick: function () { selectPanel(null); } }, t('trash.empty.back')),
          ));
        }
        if (!loading && data && batches.length > 0) {
          sections.push(h('ul', {
            key: 'list',
            className: 'dsh-sd-list',
            'aria-label': t('trash.list.label'),
            'aria-busy': state.status === 'refreshing' ? 'true' : undefined,
          }, batches.map(renderRow)));
        }

        return h('div', { className: 'dsh-sd-page' },
          h('div', { className: 'dsh-sd-scroll' },
            h('div', { className: 'dsh-sd-content-wrap' },
              h('div', { className: 'dsh-sd-heading' },
                h('div', null,
                  h('h1', { className: 'dsh-sd-h1' }, t('trash.title')),
                  h('p', { className: 'dsh-sd-sub' }, t('trash.desc', { days: retentionDays })),
                ),
                h('div', { className: 'dsh-sd-heading-actions' },
                  h(SdButton, {
                    size: 'header',
                    variant: 'outline',
                    danger: true,
                    strong: true,
                    disabled: clearDisabled,
                    onClick: function () { openEmptyDialog({ count: purgeableCount, trigger: activeElement() }); },
                  }, t('trash.clear')),
                ),
              ),
              sections,
              h('p', { className: 'dsh-sd-byline' }, t('trash.foot')),
            ),
          ),
        );
      }

      /* ---- registrations ---- */

      ctx.effect(function () {
        return ctx.slots.inject('contextMenu.icon', function* () {
          yield ctx.slots.register({ name: 'contextMenu.icon', key: ICON_KEY }, MenuTrashIcon);
        });
      }, 'session-delete: menu icon');

      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'session-delete.delete',
          target: 'session',
          order: 700,
          observe: function (target) {
            const value = normalizeTarget(target);
            const sessionId = typeof value.sessionId === 'string' ? value.sessionId : '';
            const source = sessionId !== '' ? permissionSource(sessionId) : undefined;
            return source ? [ctx.locale, source] : [ctx.locale];
          },
          resolve: function (target) {
            const value = normalizeTarget(target);
            const sessionId = typeof value.sessionId === 'string' ? value.sessionId : '';
            if (sessionId === '') return [];
            const source = permissionSource(sessionId);
            if (source && source.getSnapshot() === false) return [];
            const displayTitle = typeof value.displayTitle === 'string' && value.displayTitle !== ''
              ? value.displayTitle : sessionId;
            return [{
              id: 'delete',
              label: tBound('menu.deleteSession'),
              icon: { key: ICON_KEY },
              danger: true,
              separatorBefore: true,
              afterContent: true,
              run: function () { openDeleteDialog({ sessionId, displayTitle }); },
            }];
          },
        });
      }, 'session-delete: session menu');

      // Keep selection local to this sidebar. Never dispatch a
      // mutation on selection; deletion is handled by the existing plan dialog.
      ctx.effect(function () {
        if (
          typeof document === 'undefined' ||
          !document.querySelector ||
          typeof MutationObserver === 'undefined'
        )
          return;
        const ws = ctx.get?.('workspaces');
        if (!ws?.list?.subscribe || !ctx.sessions?.list?.subscribe || typeof ws.archiveSession !== 'function')
          return;
        const sel = '[data-sidebar-list-area] [role=treeitem][data-row-key^="session:"]';
        const key = (row) => row.dataset.rowKey.slice(8);
        const can = (id) => permissionSource(id)?.getSnapshot() !== false;
        const rows = () =>
          Array.from(document.querySelectorAll(sel)).filter((r) => r.getClientRects().length);
        let selecting = false,
          anchor = null,
          selected = new Set(),
          busy = false,
          message = '';
        const tr = (zh, en) => (isEnglishLocale() ? en : zh);
        function showTips(next) {
          const previous = selectionTips.getSnapshot();
          if (
            previous.length !== next.length ||
            next.some(([el, label], i) => el !== previous[i][0] || label !== previous[i][1])
          )
            selectionTips.set(next);
        }
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'dsh-sd-multi-toggle';
        toggle.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="15" height="15" rx="3.5"/><path d="m6 10 3 3 5-6"/></svg>';
        const searchOpen = () =>
          document.querySelector('[data-sidebar-workspace-header] input[type="text"]')?.tabIndex === 0;
        toggle.onclick = () => {
          if (busy || searchOpen() || dialogStore.getSnapshot()) return;
          if (selecting) {
            exit();
            return;
          }
          const eligible = rows().filter((r) => can(key(r)));
          const row = eligible.find((r) => r.getAttribute('aria-selected') === 'true') || eligible[0];
          selecting = true;
          anchor = row ? key(row) : null;
          paint();
        };
        function mountToggle() {
          const header = document.querySelector('[data-sidebar-workspace-header]');
          const search = header?.querySelector('input[type="text"]');
          const slot = Array.from(header?.children || []).find((el) => el.contains(search));
          if (!slot || searchOpen()) {
            toggle.remove();
            showTips([]);
            return;
          }
          if (slot.nextElementSibling !== toggle) slot.after(toggle);
          toggle.disabled = busy;
          const label = selecting ? tr('退出多选', 'Exit selection') : tr('多选会话', 'Select sessions');
          toggle.setAttribute('aria-label', label);
          toggle.setAttribute('aria-pressed', String(!!selecting));
          if (!selecting) showTips([[toggle, label]]);
        }
        const bar = document.createElement('div');
        bar.className = 'dsh-sd-multi-bar';
        bar.setAttribute('role', 'group');
        bar.setAttribute('aria-label', tr('会话多选', 'Select sessions'));
        const instructions = () =>
          tr(
            'Ctrl 单击切换选择，Shift 单击连续选择，Esc 退出',
            'Ctrl-click to toggle, Shift-click for range, Esc to exit',
          );
        const all = document.createElement('input');
        all.type = 'checkbox';
        all.className = 'dsh-sd-checkbox';
        const count = document.createElement('strong');
        count.setAttribute('aria-live', 'polite');
        bar.append(all, count);
        function button(label, fn, danger) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.className = 'dsh-sd-btn dsh-sd-btn-sm dsh-sd-ghost' + (danger ? ' dsh-sd-btn-danger' : '');
          b.onclick = fn;
          bar.append(b);
          return b;
        }
        // Both views page or unmount rows. Search results, unlike regular rows,
        // have no stable session key: never fall back to the full catalog there.
        const searching = () =>
          !!document.querySelector('[data-sidebar-workspace-header] input[type="text"]')?.value.trim();
        function members() {
          const eligible = new Set();
          if (searching() || !document.querySelector('[data-sidebar-list-area] [role=tree]')) return eligible;
          const archived = new Set(ws.list.getSnapshot().archivedSessionIds);
          const { ids, byId } = ctx.sessions.list.getSnapshot();
          let filter = 'default';
          try {
            filter = JSON.parse(localStorage.getItem('dsh.workspace.view.v5'))?.archivedFilter || 'default';
          } catch {
            return eligible;
          }
          for (const id of ids) {
            const item = byId[id];
            if (!item || item.blank || item.origin === 'subagent' || item.origin === 'side') continue;
            if (filter === 'only' ? !archived.has(id) : filter !== 'show' && archived.has(id)) continue;
            if (can(id)) eligible.add(id);
          }
          return eligible;
        }
        const groupSelector = '[data-sidebar-list-area] [role=treeitem][data-row-key^="workspace:"]';
        function workspaceGroups(scope) {
          const items = ws.list.getSnapshot().items;
          const groups = new Map();
          if (!Array.isArray(items)) return groups;
          const rest = new Set(scope);
          for (const item of items) {
            if (!item.workspaceId || !Array.isArray(item.sessionIds)) return new Map();
            const matches = new Set();
            for (const id of item.sessionIds) {
              rest.delete(id);
              if (scope.has(id)) matches.add(id);
            }
            groups.set(item.workspaceId, matches);
          }
          groups.set('', rest);
          return groups;
        }
        function paintWorkspaces(scope) {
          const tips = [];
          const groups = selecting ? workspaceGroups(scope) : new Map();
          const keep = new Set();
          if (selecting)
            for (const row of document.querySelectorAll(groupSelector)) {
              const group = row.dataset.rowKey.slice(10);
              const ids = groups.get(group);
              if (!ids) continue;
              let box = row.querySelector('[data-sd-workspace]');
              if (!box) {
                box = document.createElement('input');
                box.type = 'checkbox';
                box.dataset.sdWorkspace = '';
                box.className = 'dsh-sd-checkbox';
                box.onclick = box.onmousedown = box.onpointerdown = (e) => e.stopPropagation();
                box.onkeydown = (e) => {
                  if (e.key === ' ' || e.key === 'Enter') {
                    e.stopPropagation();
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (!e.repeat) box.click();
                    }
                  }
                };
                box.onchange = () => {
                  if (
                    !selecting ||
                    busy ||
                    dialogStore.getSnapshot() ||
                    !row.matches(groupSelector) ||
                    box.dataset.groupKey !== row.dataset.rowKey
                  ) {
                    paint();
                    return;
                  }
                  const current = workspaceGroups(members()).get(row.dataset.rowKey.slice(10));
                  if (current)
                    for (const id of current) {
                      if (box.checked) selected.add(id);
                      else selected.delete(id);
                    }
                  anchor = null;
                  message = '';
                  paint();
                };
                row.prepend(box);
              }
              keep.add(box);
              box.dataset.groupKey = row.dataset.rowKey;
              let n = 0;
              for (const id of ids) if (selected.has(id)) n++;
              box.disabled = busy || !ids.size;
              box.checked = !!ids.size && n === ids.size;
              box.indeterminate = n > 0 && n < ids.size;
              const label = box.checked
                ? tr(`取消选择此工作区的 ${n} 个会话`, `Deselect ${n} sessions in this workspace`)
                : tr(
                    `全选此工作区的 ${ids.size} 个会话（含未展开项）`,
                    `Select all ${ids.size} sessions in this workspace, including collapsed rows`,
                  );
              box.setAttribute('aria-label', label);
              tips.push([box, label]);
            }
          for (const box of document.querySelectorAll('[data-sd-workspace]'))
            if (!keep.has(box)) box.remove();
          return tips;
        }
        all.onchange = () => {
          if (!selecting || busy || dialogStore.getSnapshot()) {
            paint();
            return;
          }
          selected = all.checked ? members() : new Set();
          anchor = null;
          message = '';
          paint();
        };
        const selectedIds = () => {
          const scope = members();
          return [...selected].filter((id) => scope.has(id));
        };
        const archive = button(tr('归档', 'Archive'), async () => {
          const ids = selectedIds().filter((id) => !ws.list.getSnapshot().archivedSessionIds.includes(id));
          if (
            !ids.length ||
            busy ||
            dialogStore.getSnapshot() ||
            !window.confirm(
              tr(
                `归档所选的 ${ids.length} 个未归档会话？运行中的会话将跳过。`,
                `Archive ${ids.length} sessions? Active sessions will be skipped.`,
              ),
            )
          )
            return;
          busy = true;
          message = tr('归档中…', 'Archiving…');
          paint();
          let failures = 0;
          try {
            for (const id of ids) {
              if (disposed) break;
              try {
                if (!can(id)) throw Error();
                await ws.archiveSession(id, { stopActivity: false });
                selected.delete(id);
              } catch {
                failures++;
              }
            }
          } finally {
            busy = false;
            if (!failures) exit();
            else {
              message = tr(
                `${failures} 项未归档，请检查活动任务或权限`,
                `${failures} not archived. Check activity or access.`,
              );
              paint();
            }
          }
        });
        const del = button(
          tr('删除', 'Delete'),
          () => {
            const initialIds = selectedIds();
            if (!initialIds.length || busy || dialogStore.getSnapshot()) return;
            openBatchDialog({
              workspaceId: 'sidebar-selection',
              workspaceTitle: tr('侧栏所选会话', 'Selected sessions'),
              initialIds,
            });
          },
          true,
        );
        const cancel = button(tr('取消', 'Cancel'), () => exit());
        const note = document.createElement('span');
        note.className = 'dsh-sd-multi-note';
        note.setAttribute('role', 'status');
        bar.append(note);
        let mountedHeader = null;
        function exit() {
          const restore = bar.contains?.(document.activeElement);
          selecting = false;
          anchor = null;
          message = '';
          selected.clear();
          paint();
          if (restore && !disposed && !searchOpen()) toggle.focus({ preventScroll: true });
        }
        function paint() {
          if (selecting && !busy && searchOpen()) {
            selecting = false;
            anchor = null;
            message = '';
            selected.clear();
          }
          if (!disposed) mountToggle();
          const header = document.querySelector('[data-sidebar-workspace-header]');
          for (const tree of document.querySelectorAll('[data-sidebar-list-area] [role=tree]'))
            tree.classList.toggle('dsh-sd-multi-list', !!selecting);
          const list = selecting ? rows() : [];
          const scope = selecting ? members() : new Set();
          const workspaceTips = paintWorkspaces(scope);
          const ids = new Set(list.map(key).filter((id) => scope.has(id)));
          if (!busy) for (const id of selected) if (!scope.has(id)) selected.delete(id);
          const hidden = [...selected].filter((id) => !ids.has(id)).length;
          for (const el of document.querySelectorAll('[data-sd-pick]'))
            if (!list.includes(el) || !ids.has(key(el))) {
              el.querySelector('[data-sd-check]')?.remove();
              el.removeAttribute('data-sd-pick');
              el.removeAttribute('aria-checked');
            }
          if (mountedHeader && (!selecting || header !== mountedHeader)) {
            mountedHeader.classList.remove('dsh-sd-inline-header');
            mountedHeader = null;
          }
          if (!selecting || !header) {
            bar.remove();
            return;
          }
          for (const el of list)
            if (ids.has(key(el))) {
              const checked = selected.has(key(el));
              el.dataset.sdPick = checked ? 'yes' : 'no';
              el.setAttribute('aria-checked', String(checked));
              let box = el.querySelector('[data-sd-check]');
              if (!box && el.firstElementChild) {
                box = document.createElement('input');
                box.type = 'checkbox';
                box.className = 'dsh-sd-checkbox';
                box.dataset.sdCheck = '';
                box.tabIndex = -1;
                el.firstElementChild.append(box);
              }
              if (box) {
                box.checked = checked;
                box.disabled = busy;
                const id = key(el);
                box.setAttribute('aria-label', el.getAttribute('aria-label') || id);
                let range = false;
                box.onpointerdown = box.onmousedown = box.onkeydown = (e) => e.stopPropagation();
                box.onclick = (e) => {
                  e.stopPropagation();
                  range = e.shiftKey;
                };
                box.onchange = () => {
                  if (
                    !selecting ||
                    busy ||
                    dialogStore.getSnapshot() ||
                    key(el) !== id ||
                    !rows().includes(el) ||
                    !members().has(id)
                  ) {
                    paint();
                    return;
                  }
                  pick(id, range, box.checked);
                };
              }
            }
          mountedHeader = header;
          header.classList.add('dsh-sd-inline-header');
          if (bar.parentElement !== header) {
            header.append(bar);
            if (document.activeElement === toggle) all.focus?.({ preventScroll: true });
          }
          all.disabled = busy || !scope.size;
          all.checked = scope.size > 0 && selected.size === scope.size;
          all.indeterminate = selected.size > 0 && !all.checked;
          const allLabel = all.checked
            ? tBound('batch.clearAll')
            : tr(
                `全选 ${scope.size} 个会话（含未展开项）`,
                `Select all ${scope.size} sessions, including collapsed rows`,
              );
          all.setAttribute('aria-label', allLabel);
          const label =
            message && !busy
              ? tr(`未完成 ${selected.size}`, `Pending ${selected.size}`)
              : tr(`已选 ${selected.size}`, `${selected.size} selected`);
          if (count.textContent !== label) count.textContent = label;
          const hint =
            message ||
            (searching()
              ? tr('清除搜索后可多选', 'Clear search to select sessions')
              : hidden && !busy
                ? tr(`含 ${hidden} 项未展开`, `Includes ${hidden} collapsed`)
                : '');
          if (note.textContent !== hint) note.textContent = hint;
          note.hidden = !hint;
          showTips([
            [bar, instructions()],
            [all, allLabel],
            ...(hint
              ? [
                  [count, hint],
                  [note, hint],
                ]
              : []),
            ...workspaceTips,
          ]);
          for (const b of bar.querySelectorAll('button')) b.disabled = busy;
          cancel.disabled = busy;
          del.disabled = busy || !selected.size;
          archive.disabled =
            busy || ![...selected].some((id) => !ws.list.getSnapshot().archivedSessionIds.includes(id));
        }
        function pick(id, range = false, checked = !selected.has(id)) {
          if (busy) return;
          const scope = members();
          if (!scope.has(id)) return;
          if (!selecting && range)
            anchor =
              rows()
                .find((r) => r.getAttribute('aria-selected') === 'true')
                ?.dataset.rowKey.slice(8) || null;
          selecting = true;
          message = '';
          const ids = [
            ...new Set(
              rows()
                .map(key)
                .filter((k) => scope.has(k)),
            ),
          ];
          const a = ids.indexOf(anchor),
            b = ids.indexOf(id);
          const span = range && a >= 0 && b >= 0;
          for (const k of span ? ids.slice(Math.min(a, b), Math.max(a, b) + 1) : [id]) {
            if (checked) selected.add(k);
            else selected.delete(k);
          }
          if (!span) anchor = id;
          paint();
        }
        function intercept(e) {
          if (searchOpen()) return;
          // Checkbox input fires before change. Repainting here would undo the
          // browser's checked state before all.onchange can consume it.
          if (e.type === 'input') {
            if (selecting && e.target.type === 'text' && e.target.closest?.('[data-sidebar-workspace-header]'))
              paint();
            return;
          }
          if (
            e.key === 'Escape' &&
            selecting &&
            !busy &&
            !dialogStore.getSnapshot() &&
            !document.querySelector('[role=menu]')
          ) {
            e.preventDefault();
            e.stopPropagation();
            exit();
            return;
          }
          const row = e.target.closest?.(sel);
          if (
            !row ||
            (!selecting && !e.ctrlKey && !e.metaKey && !e.shiftKey) ||
            e.target.closest('button,input,a') ||
            dialogStore.getSnapshot()
          )
            return;
          if (e.type === 'keydown' && ![' ', 'Enter'].includes(e.key)) return;
          if (e.button != null && e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.type === 'click' || (e.type === 'keydown' && !e.repeat)) pick(key(row), e.shiftKey);
        }
        const events = ['click', 'mousedown', 'dragstart', 'dblclick', 'keydown', 'input'];
        for (const name of events) document.addEventListener(name, intercept, true);
        const observer = new MutationObserver((changes) => {
          if (
            !disposed &&
            changes.some(
              (c) =>
                c.target.closest?.('[data-sidebar-list-area],[data-sidebar-workspace-header]') ||
                [...c.addedNodes].some(
                  (n) =>
                    n.matches?.('[data-sidebar-workspace-header]') ||
                    n.querySelector?.('[data-sidebar-workspace-header]'),
                ),
            )
          )
            paint();
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-row-key', 'aria-expanded', 'tabindex'],
        });
        const refresh = () => {
          if (selecting && !disposed) paint();
        };
        const subscriptions = [ws.list, ctx.sessions.list].map((s) => s.subscribe(refresh));
        mountToggle();
        return () => {
          observer.disconnect();
          for (const off of subscriptions) off();
          for (const name of events) document.removeEventListener(name, intercept, true);
          exit();
          toggle.remove();
          showTips([]);
        };
      }, 'session-delete: sidebar selection');

      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'session-delete.workspace-cleanup',
          target: 'workspace',
          order: 400,
          observe: function () { return [ctx.locale]; },
          resolve: function (target) {
            const value = normalizeTarget(target);
            const workspaceId = typeof value.workspaceId === 'string' ? value.workspaceId : '';
            if (workspaceId === '') return [];
            const workspaceTitle = typeof value.displayTitle === 'string' ? value.displayTitle : '';
            const path = typeof value.path === 'string' ? value.path : '';
            return [{
              id: 'cleanup',
              label: tBound('menu.cleanupWorkspace'),
              icon: { key: ICON_KEY },
              danger: true,
              separatorBefore: true,
              run: function () { openBatchDialog({ workspaceId, workspaceTitle, path }); },
            }];
          },
        });
      }, 'session-delete: workspace menu');

      ctx.effect(function () {
        return ctx.slots.inject('shell.overlay', function* () {
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: OVERLAY_ID,
            order: 40,
            locale: NS,
          }, Overlay);
        });
      }, 'session-delete: overlay');

      ctx.effect(function () {
        return ctx.slots.inject('main', function* () {
          yield ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
          }, TrashPage);
        });
      }, 'session-delete: trash page');

      ctx.effect(function () {
        return ctx.slots.inject('sidebar.panellist', function* () {
          yield ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 30,
            locale: NS,
            label: function () { return tBound('trash.nav'); },
          }, SidebarTrashIcon);
        });
      }, 'session-delete: sidebar panel');

      /* ---- test seam (harmless in production; used by test/client.test.mjs) ---- */
      if (typeof globalThis !== 'undefined' && globalThis.__dshSessionDeleteTest) {
        globalThis.__dshSessionDeleteTest.instance = {
          stores: { dialog: dialogStore, toast: toastStore, trashRevision, selectionTips },
          api,
          openDeleteDialog,
          openBatchDialog,
          openPurgeDialog,
          openEmptyDialog,
          actions: {
            closeDialog,
            dismissToast,
            showToast,
            showUndoToast,
            undoBatches,
            restoreBatches,
            refreshSessions,
            openTrash,
            navigateAway,
            isCurrentSession,
            selectPanel,
            collectSessionTitles,
          },
        };
      }
    }

    const testExports = {
      NS,
      ENDPOINT,
      ICON_KEY,
      PANEL_ID,
      OVERLAY_ID,
      ERROR_KEYS,
      ZH,
      EN,
      CSS,
      createStore,
      createTransport,
      useObservable,
      pluralKey,
      bareErrorCode,
      errorBare,
      isForbidden,
      isBareCode,
      describeError,
      blockerText,
      formatDateTime,
      computeRemainingDays,
      formatBytes,
      emptyOutcomeKind,
      countTrashSessions,
      normalizeTrashData,
      normalizeWorkspacePlan,
      collectTitles,
      normalizeTarget,
      selectableIds,
      toggleSelection,
      computeSelectAll,
      buildActivityItems,
      buildDeleteDialogModel,
      buildTrashRowView,
      components: {
        SdButton,
        ModalChrome,
        ToastView,
        TrashGlyph,
        MenuTrashIcon,
        SidebarTrashIcon,
        CloseIcon,
        WarningIcon,
        CheckCircleIcon,
      },
      modalStack,
    };
    if (typeof globalThis !== 'undefined') {
      globalThis.__dshSessionDeleteTest = testExports;
    }

    return {
      inject: ['slots', 'locale', 'contextMenus', 'sessions', 'layout', 'uiWorkspace'],
      apply,
    };
  },
});
