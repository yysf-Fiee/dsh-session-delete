/**
 * Live-session observation, safe stopping and the capability-probed release.
 *
 * Stopping uses only official seams: `workspace/session-stop` (dispatched by
 * `workspaceRegistry.archiveSession(..., {stopActivity:true})` and directly for
 * already-archived roots and every subagent member), the
 * `workspace/session-activity` waterfall polled until empty (fail-closed on
 * provider errors), `agent.whenIdle()` and `sessions.flush(session)`.
 *
 * Release of a still-resident session has no public API in DSH 0.3.0-rc.2. The
 * adapter below follows the version-probed teardown order (cancel → whenIdle →
 * scope.dispose → close open handles → detach registry entries) and reports
 * `release-unsupported` / `release-failed` when the shapes do not match or any
 * step fails; callers abort and roll back instead of moving a held log.
 *
 * @module session-delete/host/live
 */

import { serviceOf } from './ctx.js'
import { clipTitle } from './paths.js'
import { sleep } from './fs-util.js'

const MAX_ACTIVITY_KINDS = 20
const MAX_ACTIVITY_ITEMS = 50
const POLL_INTERVAL_MS = 40

/**
 * Observe whether a session is resident in memory.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - validated session id.
 * @returns {{ agent: any, session: any, live: boolean, error: boolean }} live state.
 */
export function readLiveState(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents')
  const sessions = serviceOf(ctx, 'sessions')
  let agent
  let session
  let error = false
  try {
    if (typeof agents?.get === 'function') agent = agents.get(sessionId)
  } catch {
    error = true
  }
  try {
    if (typeof sessions?.get === 'function') session = sessions.get(sessionId)
  } catch {
    error = true
  }
  return {
    agent,
    session,
    live: agent !== undefined || session !== undefined || error,
    error,
  }
}

/**
 * Whether any considered member is still resident in memory.
 * @param {any} ctx - plugin context.
 * @param {string[]} ids - member ids.
 * @returns {boolean} true when any id is live (or the check threw).
 */
export function anyLive(ctx, ids) {
  for (const id of ids) {
    const state = readLiveState(ctx, id)
    if (state.live || state.error) return true
  }
  return false
}

/**
 * Whether a live agent reports a running turn.
 * @param {any} agent - agent object.
 * @returns {boolean} true when its public status is `running`.
 */
export function agentIsRunning(agent) {
  return agent !== undefined && agent !== null && agent.status === 'running'
}

/**
 * Sanitize activity families returned by providers into a bounded wire shape.
 * @param {unknown} raw - provider result.
 * @returns {Array<{ kind: string, items?: Array<{ id: string, label?: string }> }>} safe activity list.
 */
export function sanitizeActivities(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw.slice(0, MAX_ACTIVITY_KINDS)) {
    if (entry === null || typeof entry !== 'object') continue
    const rawKind = /** @type {any} */ (entry).kind
    const kind = typeof rawKind === 'string' && rawKind.length > 0 && rawKind.length <= 60 ? rawKind : 'other'
    const items = []
    if (Array.isArray(/** @type {any} */ (entry).items)) {
      for (const item of /** @type {any} */ (entry).items.slice(0, MAX_ACTIVITY_ITEMS)) {
        if (item === null || typeof item !== 'object') continue
        const rawId = item.id
        const record = { id: typeof rawId === 'string' && rawId.length > 0 ? rawId.slice(0, 200) : 'unknown' }
        if (typeof item.label === 'string' && item.label.length > 0) record.label = clipTitle(item.label, 120)
        items.push(record)
      }
    }
    out.push(items.length > 0 ? { kind, items } : { kind })
  }
  return out
}

/**
 * Ask the composed providers what runs for a session. A missing dispatcher, a
 * throwing provider or a non-array answer is reported as `ok: false`; callers
 * must treat that as "still active" (fail-closed).
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - validated session id.
 * @returns {Promise<{ ok: boolean, items: Array<{ kind: string, items?: Array<{ id: string, label?: string }> }> }>} activity.
 */
export async function readActivity(ctx, sessionId) {
  if (typeof ctx?.waterfall !== 'function') return { ok: false, items: [] }
  try {
    const result = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    if (!Array.isArray(result)) return { ok: false, items: [] }
    return { ok: true, items: sanitizeActivities(result) }
  } catch {
    return { ok: false, items: [] }
  }
}

/**
 * Run a promise-returning function with a hard time bound; resolves false when
 * the function rejects or the budget expires. The timer is cleared on settle so
 * no handle lingers after the operation completes.
 * @param {number} ms - budget.
 * @param {() => unknown} fn - work.
 * @returns {Promise<boolean>} true when it fulfilled within budget.
 */
export function waitAtMost(ms, fn) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), Math.max(1, ms))
  })
  const work = Promise.resolve()
    .then(fn)
    .then(() => true, () => false)
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/**
 * Fail-closed activity probe for one member: any provider error, running agent
 * status or non-empty family counts as active.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - validated session id.
 * @returns {Promise<boolean>} true when work may still be running.
 */
export async function memberIsActive(ctx, sessionId) {
  const state = readLiveState(ctx, sessionId)
  if (state.error) return true
  if (agentIsRunning(state.agent)) return true
  const activity = await readActivity(ctx, sessionId)
  if (!activity.ok || activity.items.length > 0) return true
  return false
}

/**
 * Request every provider to stop one session's work. Dispatch failures are
 * contained; the activity poll that follows decides whether the stop worked.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - validated session id.
 * @returns {Promise<boolean>} whether the dispatch itself succeeded.
 */
export async function dispatchStop(ctx, sessionId) {
  if (typeof ctx?.parallel !== 'function') return false
  try {
    await ctx.parallel('workspace/session-stop', { sessionId })
    return true
  } catch {
    // A provider rejection is logged by the registry in production; the poll
    // below still has to prove the session idle before anything moves.
    return false
  }
}

/**
 * Wait until every member is idle: no activity family, no running agent, and
 * every live agent's `whenIdle()` resolved within the shared timeout budget.
 * @param {any} ctx - plugin context.
 * @param {string[]} ids - member ids.
 * @param {{ timeoutMs: number }} options - stop budget.
 * @returns {Promise<{ ok: true } | { ok: false, code: 'stop-timeout', timeoutMs: number }>} outcome.
 */
export async function stopMembers(ctx, ids, { timeoutMs }) {
  const deadline = Date.now() + Math.max(1, timeoutMs)
  /** @type {string[]} */
  const unique = [...new Set(ids)]
  for (;;) {
    let active = false
    for (const id of unique) {
      if (await memberIsActive(ctx, id)) {
        active = true
        break
      }
    }
    if (!active) {
      let drained = true
      for (const id of unique) {
        const state = readLiveState(ctx, id)
        if (state.error) {
          drained = false
          break
        }
        if (state.agent !== undefined && typeof state.agent.whenIdle === 'function') {
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            drained = false
            break
          }
          if (!(await waitAtMost(remaining, () => state.agent.whenIdle()))) {
            drained = false
            break
          }
        }
      }
      if (drained) {
        // Re-check once after whenIdle resolved: replacement work may have
        // been admitted while the previous driver drained.
        let stillActive = false
        for (const id of unique) {
          if (await memberIsActive(ctx, id)) {
            stillActive = true
            break
          }
        }
        if (!stillActive) return { ok: true }
      }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ok: false, code: 'stop-timeout', timeoutMs }
    await sleep(Math.min(POLL_INTERVAL_MS, remaining))
  }
}

/**
 * Flush every live member session through the durable `sessions.flush` seam.
 * @param {any} ctx - plugin context.
 * @param {string[]} ids - member ids.
 * @returns {Promise<boolean>} true when every present live session flushed.
 */
export async function flushMembers(ctx, ids) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.flush !== 'function') return true
  for (const id of ids) {
    let session
    try {
      session = typeof sessions.get === 'function' ? sessions.get(id) : undefined
    } catch {
      return false
    }
    if (session === undefined || session === null) continue
    try {
      await sessions.flush(session)
    } catch {
      return false
    }
  }
  return true
}

/** @param {any} agents @param {string} id @returns {any} agent registry entry. */
function agentEntryOf(agents, id) {
  if (agents === undefined || agents === null) return undefined
  const store = agents.store
  if (store !== undefined && store !== null && typeof store.get === 'function') {
    try {
      return store.get(id)
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Find the live SessionStore entry for a session.
 * @param {any} sessions - sessions service.
 * @param {any} session - live session object.
 * @param {string} id - session id.
 * @returns {any} store entry or undefined.
 */
function sessionEntryOf(sessions, session, id) {
  if (sessions === undefined || sessions === null) return undefined
  if (session !== undefined && session !== null && typeof sessions.liveEntryFor === 'function') {
    try {
      const entry = sessions.liveEntryFor(session)
      if (entry !== undefined && entry !== null) return entry
    } catch {
      /* fall through to the store map */
    }
  }
  const store = sessions.store
  if (store !== undefined && store !== null && typeof store.get === 'function') {
    try {
      return store.get(id)
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Capability probe for the private release adapter. Read-only: no side effects.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - session id.
 * @param {{ agent: any, session: any, live: boolean, error: boolean }} state - live state.
 * @returns {{ ok: boolean, reason?: string }} probe result.
 */
export function probeReleaseFor(ctx, sessionId, state) {
  if (state.error) return { ok: false, reason: 'registry-unreadable' }
  if (!state.live) return { ok: true }
  // The teardown closes this session's open persistence handles through the
  // private tracker. If that shape is gone, fail closed instead of moving a
  // log that a writer may still hold.
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (persistence !== undefined && persistence !== null) {
    const raw = persistence.tracker?.openHandles
    const iterable = raw instanceof Set || raw instanceof Map || Array.isArray(raw)
      || (raw !== null && raw !== undefined && typeof raw[Symbol.iterator] === 'function')
    if (!iterable) return { ok: false, reason: 'tracker-unavailable' }
  }
  const agents = serviceOf(ctx, 'agents')
  const sessions = serviceOf(ctx, 'sessions')
  if (state.agent !== undefined) {
    const scope = state.agent?.scope
    if (scope === undefined || scope === null || typeof scope.dispose !== 'function') {
      return { ok: false, reason: 'agent-scope-unavailable' }
    }
    if (typeof agents?.detachEntered !== 'function' || agentEntryOf(agents, sessionId) === undefined) {
      return { ok: false, reason: 'agent-registry-unavailable' }
    }
  }
  if (state.session !== undefined) {
    const entry = sessionEntryOf(sessions, state.session, sessionId)
    if (entry === undefined) return { ok: false, reason: 'session-entry-unavailable' }
    if (typeof entry.detach !== 'function' && typeof sessions?.detachEntered !== 'function') {
      return { ok: false, reason: 'session-registry-unavailable' }
    }
  }
  return { ok: true }
}

/**
 * Whether a persistence tracker handle belongs to this session.
 * @param {any} handle - handle object.
 * @param {unknown} mapKey - key when the tracker stores a Map.
 * @param {string} sessionId - session id.
 * @returns {boolean} true when the handle is for the session.
 */
function handleBelongsTo(handle, mapKey, sessionId) {
  if (mapKey === sessionId) return true
  if (handle === null || typeof handle !== 'object') return false
  if (handle.id === sessionId || handle.sessionId === sessionId) return true
  if (handle.session !== undefined && handle.session !== null) {
    try {
      if (handle.session.id === sessionId || handle.session.header?.id === sessionId) return true
    } catch {
      /* ignore */
    }
  }
  return false
}

/**
 * Collect this session's open persistence handles from the private tracker.
 * @param {any} persistence - session persistence service.
 * @param {string} sessionId - session id.
 * @returns {any[]} matching handles.
 */
function openHandlesFor(persistence, sessionId) {
  const tracker = persistence?.tracker
  const raw = tracker?.openHandles
  if (raw === undefined || raw === null) return []
  const out = []
  try {
    if (raw instanceof Set) {
      for (const handle of raw) if (handleBelongsTo(handle, undefined, sessionId)) out.push(handle)
    } else if (raw instanceof Map) {
      for (const [key, handle] of raw) if (handleBelongsTo(handle, key, sessionId)) out.push(handle)
    } else if (Array.isArray(raw)) {
      for (const handle of raw) if (handleBelongsTo(handle, undefined, sessionId)) out.push(handle)
    } else if (typeof raw[Symbol.iterator] === 'function') {
      for (const handle of raw) if (handleBelongsTo(handle, undefined, sessionId)) out.push(handle)
    }
  } catch {
    return []
  }
  return out
}

/**
 * Release one still-resident session through the capability-probed private
 * teardown. Every step is guarded; the final read must show the session gone
 * from both `agents` and `sessions`, otherwise the release fails closed.
 *
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - validated session id.
 * @param {{ timeoutMs: number, log?: { warn: (message: string) => void } }} options - budget and logger.
 * @returns {Promise<{ ok: true, released: boolean } | { ok: false, code: 'release-unsupported' | 'release-failed', reason: string }>} outcome.
 */
export async function releaseLiveSession(ctx, sessionId, { timeoutMs, log }) {
  const initial = readLiveState(ctx, sessionId)
  if (!initial.live && !initial.error) return { ok: true, released: false }
  const probe = probeReleaseFor(ctx, sessionId, initial)
  if (!probe.ok) return { ok: false, code: 'release-unsupported', reason: probe.reason ?? 'unsupported' }

  const deadline = Date.now() + Math.max(1, timeoutMs)
  const agents = serviceOf(ctx, 'agents')
  const sessions = serviceOf(ctx, 'sessions')
  const persistence = serviceOf(ctx, 'sessionPersistence')

  // 1. Cancel and drain the agent, then dispose its scope. The factory's own
  //    teardown order is cancel(disposed) → whenIdle → scope.dispose.
  if (initial.agent !== undefined && initial.agent !== null) {
    const agent = initial.agent
    try {
      if (typeof agent.cancel === 'function') await agent.cancel({ kind: 'disposed' })
    } catch {
      log?.warn?.(`cancel(disposed) reported an error for session ${sessionId.slice(0, 24)}`)
    }
    if (typeof agent.whenIdle === 'function') {
      const remaining = deadline - Date.now()
      if (remaining <= 0 || !(await waitAtMost(remaining, () => agent.whenIdle()))) {
        return { ok: false, code: 'release-failed', reason: 'idle-timeout' }
      }
    }
    try {
      await agent.scope.dispose()
    } catch {
      return { ok: false, code: 'release-failed', reason: 'scope-dispose' }
    }
  }

  // 2. Close any open persistence handle for this session so Windows allows the
  //    directory rename and no writer remains.
  for (const handle of openHandlesFor(persistence, sessionId)) {
    try {
      if (typeof handle.close !== 'function') {
        return { ok: false, code: 'release-failed', reason: 'handle-close-unavailable' }
      }
      await handle.close()
    } catch {
      return { ok: false, code: 'release-failed', reason: 'handle-close' }
    }
  }

  // 3. Re-read the registries after disposal (the loop may already have
  //    detached) and remove any remaining entries, agent first then session.
  const afterDispose = readLiveState(ctx, sessionId)
  if (afterDispose.error) return { ok: false, code: 'release-failed', reason: 'registry-unreadable' }
  if (afterDispose.agent !== undefined) {
    const entry = agentEntryOf(agents, sessionId)
    if (entry !== undefined) {
      try {
        if (typeof agents?.detachEntered !== 'function') {
          return { ok: false, code: 'release-failed', reason: 'agent-detach-unavailable' }
        }
        agents.detachEntered(entry)
      } catch {
        return { ok: false, code: 'release-failed', reason: 'agent-detach' }
      }
    }
  }
  if (afterDispose.session !== undefined) {
    const entry = sessionEntryOf(sessions, afterDispose.session, sessionId)
    if (entry !== undefined) {
      try {
        if (typeof entry.detach === 'function') entry.detach()
        else if (typeof sessions?.detachEntered === 'function') sessions.detachEntered(entry)
        else return { ok: false, code: 'release-failed', reason: 'session-detach-unavailable' }
      } catch {
        return { ok: false, code: 'release-failed', reason: 'session-detach' }
      }
    }
  }

  // 4. Verify both registries really dropped the session.
  const final = readLiveState(ctx, sessionId)
  if (final.error) return { ok: false, code: 'release-failed', reason: 'registry-unreadable' }
  if (final.agent !== undefined || final.session !== undefined) {
    return { ok: false, code: 'release-failed', reason: 'still-live' }
  }
  return { ok: true, released: true }
}
