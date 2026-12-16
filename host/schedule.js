/**
 * Best-effort schedule-task cleanup around a delete.
 *
 * Active tasks that target a deleted session are removed by the official
 * `workspace/session-stop` provider (the Schedule service's own stop hook).
 * This module only covers what that hook leaves behind: `paused` / `ended`
 * rows that target the session, per `cleanScheduleTasks`:
 *
 *   - `all-targeting` (default): remove every targeting row (active or not);
 *   - `active-only`: rely on the stop hook, remove nothing else;
 *   - `none`: leave everything; only observe which active rows the stop removed.
 *
 * The Schedule service is optional and its catalog/edit shapes are probed at
 * runtime. Any failure is a warning and never blocks or rolls back a delete.
 *
 * @module session-delete/host/schedule
 */

import { serviceOf } from './ctx.js'
import { clipTitle } from './paths.js'

/**
 * Extract the targeting session id of a catalog entry, or undefined for tasks
 * that do not target an existing session (`kind:'new'`).
 * @param {any} entry - schedule catalog entry.
 * @returns {string | undefined} target session id.
 */
function targetSessionId(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  const target = entry.target
  if (target !== null && typeof target === 'object') {
    if (target.kind === 'new') return undefined
    if (typeof target.sessionId === 'string' && target.sessionId.length > 0) return target.sessionId
  }
  if (typeof entry.sessionId === 'string' && entry.sessionId.length > 0) return entry.sessionId
  return undefined
}

/** @param {any} entry @returns {string} task id ('' when unknown). */
function taskIdOf(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  if (typeof entry.id === 'string') return entry.id
  if (typeof entry.record?.id === 'string') return entry.record.id
  return ''
}

/** @param {any} entry @returns {string} snapshot title (bounded). */
function titleOf(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  const title = typeof entry.title === 'string' ? entry.title : entry.record?.title
  return clipTitle(title, 300)
}

/** @param {any} entry @returns {'active' | 'other'} classification. */
function kindOf(entry) {
  return entry?.status === 'active' ? 'active' : 'other'
}

/**
 * Snapshot targeting schedule rows for a set of session ids.
 * @param {any} ctx - plugin context.
 * @param {Iterable<string>} memberIds - session ids being deleted.
 * @returns {Promise<{ ok: true, rows: Array<{ id: string, title: string, status: string, kind: 'active'|'other' }> } | { ok: false }>} snapshot.
 */
export async function readScheduleSnapshot(ctx, memberIds) {
  const schedule = serviceOf(ctx, 'schedule')
  if (schedule === undefined || schedule === null) return { ok: false, absent: true }
  if (typeof schedule.catalog !== 'function') return { ok: false }
  let rows
  try {
    rows = await schedule.catalog()
  } catch {
    return { ok: false }
  }
  if (!Array.isArray(rows)) return { ok: false }
  const wanted = new Set(memberIds)
  const out = []
  for (const entry of rows) {
    const targetId = targetSessionId(entry)
    if (targetId === undefined || !wanted.has(targetId)) continue
    const id = taskIdOf(entry)
    if (id.length === 0) continue
    out.push({
      id: id.slice(0, 200),
      title: titleOf(entry),
      status: typeof entry.status === 'string' ? entry.status : 'active',
      kind: kindOf(entry),
    })
  }
  return { ok: true, rows: out }
}

/**
 * Count active vs other targeting tasks (read-only, for `plan`).
 * @param {any} ctx - plugin context.
 * @param {Iterable<string>} memberIds - session ids.
 * @returns {Promise<{ ok: boolean, activeCount: number, otherCount: number }>} counts.
 */
export async function countSchedules(ctx, memberIds) {
  const snapshot = await readScheduleSnapshot(ctx, memberIds)
  if (!snapshot.ok) return { ok: false, absent: snapshot.absent === true, activeCount: 0, otherCount: 0 }
  let activeCount = 0
  let otherCount = 0
  for (const row of snapshot.rows) {
    if (row.kind === 'active') activeCount += 1
    else otherCount += 1
  }
  return { ok: true, activeCount, otherCount }
}

/**
 * Remove one task through the public `schedule.edit({id, action:'delete'})`.
 * @param {any} schedule - schedule service.
 * @param {string} id - task id.
 * @returns {Promise<'deleted' | 'missing' | 'failed'>} outcome.
 */
async function editDelete(schedule, id) {
  if (typeof schedule?.edit !== 'function') return 'failed'
  try {
    const result = await schedule.edit({ id, action: 'delete' })
    if (result === null || typeof result !== 'object') return 'failed'
    if (result.deleted === true) return 'deleted'
    if (result.code === 'schedule_not_found') return 'missing'
    return 'failed'
  } catch {
    return 'failed'
  }
}

/**
 * Clean up targeting schedule rows after the stop stage succeeded and before
 * the delete response is built. Never throws.
 *
 * @param {any} ctx - plugin context.
 * @param {{ before: Array<{ id: string, title: string, status: string, kind: 'active'|'other' }> | undefined, policy: string, memberIds: Iterable<string> }} input - snapshot + policy.
 * @returns {Promise<{ removed: Array<{ id: string, kind: 'active'|'other' }>, warnings: string[] }>} outcome.
 */
export async function cleanupSchedules(ctx, { before, policy, memberIds }) {
  const warnings = []
  const removed = []
  const schedule = serviceOf(ctx, 'schedule')
  if (policy === 'none' && before === undefined) return { removed, warnings }
  if (policy === 'none' || policy === 'active-only') {
    // Observe which active rows the official stop hook removed.
    if (before === undefined) return { removed, warnings }
    const activeIds = new Set(before.filter(row => row.kind === 'active').map(row => row.id))
    if (activeIds.size === 0) return { removed, warnings }
    const after = await readScheduleSnapshot(ctx, memberIds)
    if (!after.ok) {
      warnings.push('session-delete/schedule-unavailable')
      return { removed, warnings }
    }
    const stillThere = new Set(after.rows.map(row => row.id))
    for (const id of activeIds) {
      if (!stillThere.has(id)) removed.push({ id, kind: 'active' })
    }
    if (policy === 'active-only' && typeof schedule?.edit === 'function') {
      // Normally stop already removed them; delete any active row that survived.
      for (const row of after.rows) {
        if (row.kind !== 'active') continue
        const outcome = await editDelete(schedule, row.id)
        if (outcome === 'deleted') removed.push({ id: row.id, kind: 'active' })
        else if (outcome === 'failed') warnings.push('session-delete/schedule-cleanup-failed')
      }
    }
    return { removed, warnings }
  }

  // policy === 'all-targeting'
  if (schedule === undefined || schedule === null) return { removed, warnings }
  if (typeof schedule.edit !== 'function') {
    warnings.push('session-delete/schedule-unavailable')
    return { removed, warnings }
  }
  /** @type {Map<string, { id: string, kind: 'active'|'other' }>} */
  const pending = new Map()
  for (const row of before ?? []) pending.set(row.id, { id: row.id, kind: row.kind })
  // Include any targeting row that appeared after the snapshot so a task
  // created while the delete ran cannot survive pointing at a dead session.
  const after = await readScheduleSnapshot(ctx, memberIds)
  if (after.ok) {
    for (const row of after.rows) {
      if (!pending.has(row.id)) pending.set(row.id, { id: row.id, kind: row.kind })
    }
  }
  for (const row of pending.values()) {
    const outcome = await editDelete(schedule, row.id)
    if (outcome === 'deleted') {
      removed.push({ id: row.id, kind: row.kind })
    } else if (outcome === 'missing') {
      // Already removed by the stop hook (active) or concurrently; an active
      // row disappearing is reported as removed by this delete.
      if (row.kind === 'active') removed.push({ id: row.id, kind: 'active' })
    } else {
      warnings.push('session-delete/schedule-cleanup-failed')
    }
  }
  return { removed, warnings }
}
