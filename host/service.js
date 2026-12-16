/**
 * Core Host service for the session-trash plugin.
 *
 * One serialized mutation queue covers delete / deleteBatch items / restore /
 * purge / empty / cleanup; read-only plan, workspacePlan and listTrash run
 * concurrently. Every delete follows the journaled pipeline:
 *
 *   preflight → batch(preparing) → stop → flush → release(auto) →
 *   staging (move dirs) → committing (detach/unpin/unarchive) →
 *   committed (commit point) → schedule cleanup + notify.
 *
 * Failures before the commit point roll back files and archive/pin flags;
 * failures at or after the commit point leave the `committing` journal for the
 * idempotent roll-forward performed by the next cleanup/startup.
 *
 * @module session-delete/host/service
 */

import { mkdir, rmdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  assertDisjointRoots,
  normalizeConfig,
  resolveDshHome,
  samePath,
} from './config.js'
import { createLog, emitRemoved, safeId, serviceOf } from './ctx.js'
import { HostError, toWireError } from './errors.js'
import {
  lstatMaybe,
  measureTree,
  movePath,
  realpathMaybe,
  removeTreeSafe,
  sleep,
} from './fs-util.js'
import {
  dispatchStop,
  flushMembers,
  probeReleaseFor,
  readActivity,
  readLiveState,
  releaseLiveSession,
  stopMembers,
  agentIsRunning,
  anyLive,
} from './live.js'
import {
  clipTitle,
  isValidBatchId,
  isValidSessionId,
  newBatchId,
  resolveRestoreTarget,
  shortId,
  verifySessionDir,
} from './paths.js'
import { cleanupSchedules, countSchedules, readScheduleSnapshot } from './schedule.js'
import {
  LISTABLE_STATES,
  MAX_MEMBERS,
  PROTECTING_STATES,
  batchDirPath,
  batchSubagentIds,
  batchView,
  buildBatch,
  buildMember,
  findBatchByRequestId,
  invalidBatchView,
  memberSessionIds,
  minimalHeader,
  readBatchJournal,
  scanBatches,
  trashedSessionDir,
  writeBatchJournal,
} from './trash.js'

const DAY_MS = 86_400_000
// Batch items derive `<batch requestId>#<sessionId>` so each root keeps its own
// idempotency key; `#` and `@` are therefore accepted in stored keys.
const REQUEST_ID_RE = /^[A-Za-z0-9._:@#-]{1,512}$/
const MAX_TITLE_LENGTH = 300

/**
 * Create the Host service around a plugin context and raw config.
 * @param {any} ctx - Host plugin context.
 * @param {unknown} rawConfig - Cordis `config` value.
 * @param {{ env?: Record<string, string | undefined>, now?: () => number, startupDelayMs?: number }} [options] - test seams.
 * @returns {any} service object consumed by routes and index.js.
 */
export function createService(ctx, rawConfig, options = {}) {
  const env = options.env ?? process.env
  const persistence = serviceOf(ctx, 'sessionPersistence')
  let configuredRoot
  try {
    configuredRoot = persistence?.config?.root ?? persistence?.root
  } catch {
    configuredRoot = undefined
  }
  const dshHome = resolveDshHome(env)
  const sessionsRoot = typeof configuredRoot === 'string' && configuredRoot.length > 0
    ? configuredRoot
    : join(dshHome, 'sessions')
  const normalized = normalizeConfig(rawConfig, { env, sessionsRoot })
  const log = createLog(ctx)
  for (const warning of normalized.warnings) log.warn(warning)

  const service = {
    ctx,
    log,
    config: normalized.config,
    paths: {
      dshHome: normalized.dshHome,
      sessionsRoot: normalized.paths.sessionsRoot,
      trashRoot: normalized.paths.trashRoot,
      cacheDir: normalized.paths.cacheDir,
    },
    now: typeof options.now === 'function' ? options.now : () => Date.now(),
    startupDelayMs: typeof options.startupDelayMs === 'number' && Number.isFinite(options.startupDelayMs)
      ? Math.max(0, options.startupDelayMs)
      : 3500,
    busy: { sessions: new Map(), batches: new Map(), empty: false },
    tail: Promise.resolve(),
    inFlight: new Set(),
    timers: { startup: undefined, interval: undefined },
    disposed: false,
  }

  // Public operations (routes call these; tests may too).
  service.plan = payload => plan(service, payload)
  service.workspacePlan = payload => workspacePlan(service, payload)
  service.listTrash = () => listTrash(service)
  service.deleteOne = (payload, opts) => deleteOne(service, payload, opts)
  service.deleteBatch = payload => deleteBatch(service, payload)
  service.restore = payload => restoreOp(service, payload)
  service.purge = payload => purgeOp(service, payload)
  service.empty = payload => emptyOp(service, payload)
  service.cleanup = payload => cleanupOp(service, payload)
  service.runMaintenance = (flags, opts) => runMaintenance(service, flags, opts)
  service.startMaintenance = () => startMaintenance(service)
  service.dispose = () => dispose(service)
  return service
}

// ---------------------------------------------------------------------------
// Queue, busy markers and small helpers
// ---------------------------------------------------------------------------

/** @param {any} service @param {() => Promise<any>} fn @returns {Promise<any>} */
function enqueueMutation(service, fn) {
  if (service.disposed) return Promise.reject(new HostError('busy', { reason: 'disposed' }))
  const run = service.tail.then(() => fn())
  service.tail = run.then(() => undefined, () => undefined)
  service.inFlight.add(run)
  run.then(() => service.inFlight.delete(run), () => service.inFlight.delete(run))
  return run
}

/** @param {any} service @returns {Promise<void>} resolves when in-flight work settles or 5s passes. */
async function waitForIdle(service, boundMs = 5000) {
  const pending = [...service.inFlight]
  if (service.tail !== undefined) pending.push(service.tail)
  if (pending.length === 0) return
  await Promise.race([
    Promise.allSettled(pending).then(() => undefined),
    sleep(boundMs),
  ])
}

/** @param {any[]} codes @returns {Array<{ code: string }>} unique warning objects. */
function toWarningObjects(codes) {
  const out = []
  const seen = new Set()
  for (const code of codes ?? []) {
    if (typeof code !== 'string' || code.length === 0 || seen.has(code)) continue
    seen.add(code)
    out.push({ code: code.slice(0, 200) })
  }
  return out
}

/** @param {any} err @returns {any} error code (unprefixed). */
function errorCode(err) {
  return err instanceof HostError ? err.code : undefined
}

/**
 * Read all workspaces from the registry.
 * @param {any} service - service.
 * @returns {{ ok: boolean, workspaces: any[], registry: any }} result.
 */
function listWorkspaces(service) {
  const registry = serviceOf(service.ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null || typeof registry.list !== 'function') {
    return { ok: false, workspaces: [], registry }
  }
  try {
    const workspaces = registry.list()
    if (!Array.isArray(workspaces)) return { ok: false, workspaces: [], registry }
    return { ok: true, workspaces, registry }
  } catch {
    return { ok: false, workspaces: [], registry }
  }
}

/**
 * Raw accounted session ids of a workspace (`record.sessionIds` first, since
 * the public `sessionIds` getter filters candidates by header/cwd).
 * @param {any} workspace - Workspace entity.
 * @returns {string[]} accounted ids.
 */
function rawSessionIds(workspace) {
  if (workspace === null || workspace === undefined || typeof workspace !== 'object') return []
  try {
    const raw = workspace.record?.sessionIds
    if (Array.isArray(raw)) return raw.filter(id => typeof id === 'string')
  } catch {
    /* fall through to the filtered getter */
  }
  try {
    const visible = workspace.sessionIds
    if (Array.isArray(visible)) return visible.filter(id => typeof id === 'string')
  } catch {
    /* ignore */
  }
  return []
}

/** @param {any} service @returns {{ archived: Set<string>, pinned: Set<string> }} registry-global sets. */
function readRegistrySets(service) {
  const registry = serviceOf(service.ctx, 'workspaceRegistry')
  const archived = new Set()
  const pinned = new Set()
  try {
    for (const id of registry?.archivedSessionIds ?? []) if (typeof id === 'string') archived.add(id)
  } catch { /* ignore */ }
  try {
    for (const id of registry?.pinnedSessionIds ?? []) if (typeof id === 'string') pinned.add(id)
  } catch { /* ignore */ }
  return { archived, pinned }
}

// ---------------------------------------------------------------------------
// Persistence observation
// ---------------------------------------------------------------------------

/**
 * Observe one session through `sessionPersistence.stat`; serialize stable
 * failure classes instead of leaking backend errors.
 * @param {any} service - service.
 * @param {string} sessionId - validated id.
 * @returns {Promise<{ kind: 'ok', snapshot: any } | { kind: 'missing' | 'unsupported' | 'unreadable' }>} observation.
 */
async function statSession(service, sessionId) {
  const persistence = serviceOf(service.ctx, 'sessionPersistence')
  if (persistence === undefined || typeof persistence.stat !== 'function') return { kind: 'unreadable' }
  try {
    const snapshot = await persistence.stat(sessionId)
    if (snapshot === undefined || snapshot === null) return { kind: 'missing' }
    return { kind: 'ok', snapshot }
  } catch (error) {
    const name = String(error?.name ?? '')
    const code = String(error?.code ?? '')
    if (/Unsupported/i.test(name) || /unsupported/i.test(code)) return { kind: 'unsupported' }
    if (/NotFound/i.test(name) || code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unreadable' }
  }
}

/**
 * Read a live session's header snapshot (Session's `header` field or the
 * session object itself).
 * @param {any} session - live session or fake entry.
 * @param {string} sessionId - expected id.
 * @returns {any} header-like object or undefined.
 */
function headerOfLive(session, sessionId) {
  if (session === null || session === undefined || typeof session !== 'object') return undefined
  const candidates = [session.header, session.session?.header, session.session, session]
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && typeof candidate === 'object' && candidate.id === sessionId) {
      return candidate
    }
  }
  return undefined
}

/**
 * Read every stored snapshot for header-based descendant discovery.
 * @param {any} service - service.
 * @returns {Promise<{ ok: boolean, snapshots: any[], headers: Map<string, any> }>} listing.
 */
async function readStoredSnapshots(service) {
  const persistence = serviceOf(service.ctx, 'sessionPersistence')
  const headers = new Map()
  let snapshots = []
  let ok = false
  try {
    const list = typeof persistence?.list === 'function' ? await persistence.list() : undefined
    if (Array.isArray(list)) {
      snapshots = list
      ok = true
      for (const snapshot of list) {
        const header = snapshot?.header
        if (header !== null && typeof header === 'object' && isValidSessionId(header.id)) headers.set(header.id, header)
      }
    }
  } catch {
    ok = false
  }
  return { ok, snapshots, headers }
}

// ---------------------------------------------------------------------------
// Family discovery (subagent cascade)
// ---------------------------------------------------------------------------

/**
 * Discover the root session and its `origin === 'subagent'` descendants from
 * the stored-header graph, unioned with `subagents.listDescendants` when that
 * service is available. `side`, `rewind` and fork children never match because
 * they do not carry `origin: 'subagent'`.
 *
 * @param {any} service - service.
 * @param {string} rootId - root session id.
 * @param {any} rootHeader - root header snapshot (if known).
 * @param {Map<string, any>} headers - stored headers.
 * @param {boolean} listOk - whether the stored listing succeeded.
 * @returns {Promise<{ family: Array<{ sessionId: string, parentSessionId: string|null, depth: number, header: any, fromCatalog: boolean }>, diagnostics: number, catalogOk: boolean }>} family facts.
 */
async function discoverFamily(service, rootId, rootHeader, headers, listOk) {
  if (rootHeader !== undefined && rootHeader !== null && typeof rootHeader === 'object') headers.set(rootId, rootHeader)
  /** @type {Map<string, any>} */
  const byId = new Map()
  const family = []
  const add = (entry) => {
    if (byId.has(entry.sessionId)) return
    byId.set(entry.sessionId, entry)
    family.push(entry)
  }
  add({ sessionId: rootId, parentSessionId: null, depth: 0, header: headers.get(rootId) ?? rootHeader, fromCatalog: false })

  // 1. Header graph: children only when origin === 'subagent'.
  let grew = true
  while (grew) {
    grew = false
    for (const [id, header] of headers) {
      if (byId.has(id)) continue
      if (header?.origin !== 'subagent') continue
      const parent = header.parentSession
      if (typeof parent !== 'string' || !byId.has(parent)) continue
      const parentEntry = byId.get(parent)
      add({
        sessionId: id,
        parentSessionId: parent,
        depth: Math.min(50, parentEntry.depth + 1),
        header,
        fromCatalog: false,
      })
      grew = true
    }
  }

  // 2. Subagent catalog union (covers children whose header is corrupt/missing
  //    from the listing). Entries are only admitted when their parent chain
  //    reaches the root and their known header (if any) says `subagent`.
  let diagnostics = 0
  let catalogOk = false
  const subagents = serviceOf(service.ctx, 'subagents')
  if (typeof subagents?.listDescendants === 'function') {
    try {
      const entries = await subagents.listDescendants(rootId)
      if (Array.isArray(entries)) {
        catalogOk = true
        /** @type {Array<{ id: string, parentId?: string, depth?: number }>} */
        let pending = []
        for (const entry of entries) {
          if (entry === null || typeof entry !== 'object') {
            diagnostics += 1
            continue
          }
          const id = entry.id ?? entry.sessionId
          if (!isValidSessionId(id)) {
            diagnostics += 1
            continue
          }
          if (entry.diagnostic !== undefined || entry.reason !== undefined || entry.kind === 'diagnostic') {
            diagnostics += 1
            continue
          }
          if (entry.mode === 'diagnostic') {
            diagnostics += 1
            continue
          }
          const parentId = typeof entry.parentId === 'string' && isValidSessionId(entry.parentId) ? entry.parentId : undefined
          pending.push({ id, parentId, depth: typeof entry.depth === 'number' ? entry.depth : undefined })
        }
        for (let pass = 0; pass < 4 && pending.length > 0; pass += 1) {
          const next = []
          for (const item of pending) {
            if (byId.has(item.id)) continue
            const header = headers.get(item.id)
            if (header !== undefined && header.origin !== 'subagent') continue
            const parentId = header?.parentSession ?? item.parentId
            if (typeof parentId !== 'string' || !byId.has(parentId)) {
              next.push(item)
              continue
            }
            const parentEntry = byId.get(parentId)
            add({
              sessionId: item.id,
              parentSessionId: parentId,
              depth: Math.min(50, parentEntry.depth + 1),
              header: header ?? undefined,
              fromCatalog: true,
            })
          }
          pending = next
        }
        diagnostics += pending.length
      }
    } catch {
      catalogOk = false
    }
  }
  if (!listOk && !catalogOk) {
    throw new HostError('unreadable-log', { reason: 'list-unavailable' })
  }
  family.sort((a, b) => a.depth - b.depth
    || (a.header?.createdAt ?? 0) - (b.header?.createdAt ?? 0)
    || a.sessionId.localeCompare(b.sessionId))
  return { family, diagnostics, catalogOk }
}

// ---------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------

/**
 * Resolve a display title: explicit snapshot → live `sessionTitle.get` →
 * short id. Never reads the projection cache or log content.
 * @param {any} service - service.
 * @param {string} sessionId - session id.
 * @param {Record<string, unknown> | undefined} titles - optional request title map.
 * @param {{ session?: any, agent?: any }} [live] - live session/agent hints.
 * @returns {string} display title.
 */
function resolveTitle(service, sessionId, titles, live) {
  if (titles !== undefined && titles !== null && typeof titles === 'object') {
    const explicit = titles[sessionId]
    if (typeof explicit === 'string' && explicit.trim() !== '') return clipTitle(explicit, MAX_TITLE_LENGTH)
  }
  try {
    const sessions = serviceOf(service.ctx, 'sessions')
    let session = live?.session
    if (session === undefined) session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    const titleService = serviceOf(service.ctx, 'sessionTitle')
    if (session !== undefined && session !== null && typeof titleService?.get === 'function') {
      const snapshot = titleService.get(session)
      const title = typeof snapshot === 'string' ? snapshot : snapshot?.title
      if (typeof title === 'string' && title.trim() !== '') return clipTitle(title, MAX_TITLE_LENGTH)
    }
  } catch {
    /* fall through to the short id */
  }
  return shortId(sessionId)
}

// ---------------------------------------------------------------------------
// Preflight (read-only)
// ---------------------------------------------------------------------------

/**
 * Gather every read-only fact needed by `plan` and `delete`.
 * @param {any} service - service.
 * @param {string} sessionId - validated root id.
 * @returns {Promise<any>} preflight facts.
 */
async function collectPreflight(service, sessionId) {
  const { ctx, log } = service
  const stat = await statSession(service, sessionId)
  if (stat.kind === 'unsupported') throw new HostError('unsupported-version', { sessionId })
  if (stat.kind === 'unreadable') throw new HostError('unreadable-log', { sessionId })

  const listing = await readStoredSnapshots(service)
  const snapshotById = new Map()
  for (const snapshot of listing.snapshots) {
    const id = snapshot?.header?.id
    if (isValidSessionId(id)) snapshotById.set(id, snapshot)
  }
  const rootLive = readLiveState(ctx, sessionId)
  if (rootLive.error) throw new HostError('internal', { sessionId, reason: 'registry-unreadable' })
  if (stat.kind === 'missing' && !rootLive.live) {
    if (snapshotById.has(sessionId)) throw new HostError('unreadable-log', { sessionId })
    throw new HostError('not-found', { sessionId })
  }
  let rootSnapshot
  if (stat.kind === 'ok') {
    rootSnapshot = stat.snapshot
    if (rootSnapshot?.header?.id !== sessionId) throw new HostError('unreadable-log', { sessionId })
    if (rootSnapshot?.location !== undefined) {
      const kind = rootSnapshot.location?.kind
      if (kind !== undefined && kind !== 'jsonl') {
        throw new HostError('path-invalid', { sessionId, reason: 'unsupported-location' })
      }
      if (typeof rootSnapshot.location?.path !== 'string' || rootSnapshot.location.path.length === 0) {
        throw new HostError('path-invalid', { sessionId, reason: 'missing-location' })
      }
    }
  }
  let rootHeader = rootSnapshot?.header ?? snapshotById.get(sessionId)?.header
  if (rootHeader === undefined) rootHeader = headerOfLive(rootLive.session, sessionId) ?? headerOfLive(rootLive.agent?.session, sessionId)

  const { family, diagnostics } = await discoverFamily(
    service, sessionId, rootHeader, listing.headers, listing.ok,
  )

  const warnings = {
    unknownEntries: 0,
    subagentDiagnostics: diagnostics,
    subagentMissing: 0,
    activityUnreadable: 0,
  }

  /** @type {any[]} */
  const members = []
  for (let index = 0; index < family.length; index += 1) {
    const item = family[index]
    const id = item.sessionId
    const isRoot = id === sessionId
    let snapshot = isRoot ? rootSnapshot : snapshotById.get(id)
    if (!isRoot && snapshot === undefined) {
      const childStat = await statSession(service, id)
      if (childStat.kind === 'unsupported') throw new HostError('unsupported-version', { sessionId: id })
      if (childStat.kind === 'unreadable') throw new HostError('unreadable-log', { sessionId: id })
      if (childStat.kind === 'ok') snapshot = childStat.snapshot
    }
    const liveState = readLiveState(ctx, id)
    if (liveState.error) throw new HostError('internal', { sessionId: id, reason: 'registry-unreadable' })
    if (!isRoot && snapshot === undefined && !liveState.live && !item.fromCatalog) {
      warnings.subagentMissing += 1
      continue
    }
    const header = snapshot?.header
      ?? item.header
      ?? headerOfLive(liveState.session, id)
      ?? headerOfLive(liveState.agent?.session, id)
    if (!isRoot) {
      if (header !== undefined && header.origin !== 'subagent') continue
      if (header === undefined && !item.fromCatalog) {
        warnings.subagentMissing += 1
        continue
      }
    }
    // A materialized member must resolve to a verified session directory.
    let dirInfo = null
    const locationPath = snapshot?.location?.path
    if (typeof locationPath === 'string' && locationPath.length > 0) {
      if (snapshot?.location?.kind !== undefined && snapshot.location.kind !== 'jsonl') {
        throw new HostError('path-invalid', { sessionId: id, reason: 'unsupported-location' })
      }
      dirInfo = await verifySessionDir({ sessionId: id, locationPath, sessionsRoot: service.paths.sessionsRoot })
      warnings.unknownEntries += dirInfo.unknownEntries
    } else if (!isRoot && snapshot === undefined && !liveState.live) {
      warnings.subagentMissing += 1
      continue
    }
    const activity = await readActivity(ctx, id)
    if (!activity.ok) warnings.activityUnreadable += 1
    const running = !activity.ok || activity.items.length > 0 || agentIsRunning(liveState.agent)
    const headerSnap = header !== undefined ? minimalHeader(header, id) : { ok: false }
    members.push({
      sessionId: id,
      role: isRoot ? 'root' : 'subagent',
      parentSessionId: item.parentSessionId,
      depth: item.depth,
      order: members.length,
      header: headerSnap.ok ? headerSnap.value : { id },
      headerKnown: headerSnap.ok,
      snapshot,
      dirInfo,
      live: liveState.live,
      agent: liveState.agent,
      session: liveState.session,
      activity,
      running,
    })
  }

  // A subagent root cannot be deleted on its own.
  const rootMember = members.find(member => member.sessionId === sessionId)
  if (rootMember === undefined) throw new HostError('not-found', { sessionId })
  const rootOrigin = rootHeader?.origin
  const isSubagentRoot = rootOrigin === 'subagent' || rootMember.role === 'subagent'

  // Workspace accounting + prior archive/pin flags.
  const listed = listWorkspaces(service)
  const sets = readRegistrySets(service)
  const memberIds = members.map(member => member.sessionId)
  const memberSet = new Set(memberIds)
  let rootWorkspace = null
  if (listed.ok) {
    for (const workspace of listed.workspaces) {
      const raw = rawSessionIds(workspace)
      const index = raw.indexOf(sessionId)
      if (index < 0) continue
      const workspaceId = typeof workspace.id === 'string' && workspace.id.length > 0 ? workspace.id : null
      if (workspaceId === null) continue
      let nextSessionId = null
      for (let cursor = index + 1; cursor < raw.length; cursor += 1) {
        const candidate = raw[cursor]
        if (isValidSessionId(candidate) && !memberSet.has(candidate)) {
          nextSessionId = candidate
          break
        }
      }
      rootWorkspace = {
        workspaceId,
        workspaceTitle: typeof workspace.title === 'string' ? clipTitle(workspace.title, MAX_TITLE_LENGTH) : null,
        nextSessionId,
      }
      break
    }
  }
  for (const member of members) {
    member.prior = {
      archived: sets.archived.has(member.sessionId),
      pinned: sets.pinned.has(member.sessionId),
    }
  }

  const schedule = await countSchedules(ctx, memberIds)
  const rows = schedule.ok ? (await readScheduleSnapshot(ctx, memberIds)).rows ?? [] : []
  const movableMembers = members.filter(member => member.dirInfo !== null)

  return {
    sessionId,
    members,
    movableMembers,
    rootMember,
    rootHeader,
    isSubagentRoot,
    live: rootMember.live,
    running: rootMember.running,
    activity: rootMember.activity,
    anyLive: members.some(member => member.live),
    anyRunning: members.some(member => member.running),
    workspace: rootWorkspace,
    listingOk: listed.ok,
    schedule: { ok: schedule.ok, absent: schedule.absent === true, activeCount: schedule.activeCount, otherCount: schedule.otherCount, rows },
    warnings,
  }
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

/**
 * @param {any} service - service.
 * @param {any} req - `{sessionId, displayTitle?}`.
 * @returns {Promise<object>} plan value.
 */
async function plan(service, req) {
  const sessionId = req?.sessionId
  if (!isValidSessionId(sessionId)) throw new HostError('invalid-session-id')
  if (req.displayTitle !== undefined && req.displayTitle !== null && typeof req.displayTitle !== 'string') {
    throw new HostError('bad-request', { field: 'displayTitle' })
  }
  const pre = await collectPreflight(service, sessionId)
  const policy = service.config.livePolicy
  const blockers = []
  if (pre.isSubagentRoot) {
    blockers.push({ code: 'session-delete/subagent-not-root', message: 'Subagent sessions are deleted together with their root session.' })
  }
  if (policy === 'refuse') {
    if (pre.anyLive) blockers.push({ code: 'session-delete/live-session', message: 'The session is still resident in memory.' })
    else if (pre.anyRunning) blockers.push({ code: 'session-delete/active-work', message: 'The session still has running work.' })
  } else if (policy === 'auto' && pre.anyLive) {
    for (const member of pre.members) {
      if (!member.live) continue
      const state = readLiveState(service.ctx, member.sessionId)
      const probe = probeReleaseFor(service.ctx, member.sessionId, state)
      if (!probe.ok) {
        blockers.push({ code: 'session-delete/release-unsupported', message: 'This DSH version does not expose a safe way to release a live session.' })
        break
      }
    }
  }
  const warnings = []
  const w = pre.warnings
  if (w.activityUnreadable > 0) warnings.push({ code: 'session-delete/activity-unreadable', count: w.activityUnreadable })
  if (w.subagentDiagnostics > 0) warnings.push({ code: 'session-delete/subagent-diagnostics', count: w.subagentDiagnostics })
  if (w.subagentMissing > 0) warnings.push({ code: 'session-delete/subagent-missing', count: w.subagentMissing })
  if (w.unknownEntries > 0) warnings.push({ code: 'session-delete/unknown-files', count: w.unknownEntries })
  if (pre.schedule.ok) {
    const total = pre.schedule.activeCount + pre.schedule.otherCount
    if (total > 0) warnings.push({ code: 'session-delete/schedule-will-remove', count: total })
  } else if (!pre.schedule.absent) {
    warnings.push({ code: 'session-delete/schedule-unavailable', count: 1 })
  }
  if (!pre.listingOk) warnings.push({ code: 'session-delete/list-partial', count: 1 })

  const title = clipTitle(req.displayTitle, MAX_TITLE_LENGTH) || shortId(sessionId)
  const rootActivity = pre.activity.ok
    ? pre.activity.items
    : [{ kind: 'other', items: [{ id: 'activity-unreadable' }] }]
  const subagentItems = pre.members
    .filter(member => member.role === 'subagent')
    .map(member => ({
      sessionId: member.sessionId,
      title: resolveTitle(service, member.sessionId, undefined, { session: member.session, agent: member.agent }),
      running: member.running,
    }))
  return {
    sessionId,
    title,
    workspace: pre.workspace === null ? null : { workspaceId: pre.workspace.workspaceId, title: pre.workspace.workspaceTitle },
    live: pre.live,
    running: pre.running || !pre.activity.ok,
    activity: rootActivity,
    subagents: { count: subagentItems.length, items: subagentItems },
    schedules: { activeCount: pre.schedule.ok ? pre.schedule.activeCount : 0, otherCount: pre.schedule.ok ? pre.schedule.otherCount : 0 },
    retentionDays: service.config.retentionDays,
    canDelete: blockers.length === 0,
    blockers,
    warnings,
    policy: { livePolicy: policy, stopTimeoutMs: service.config.stopTimeoutMs },
  }
}

// ---------------------------------------------------------------------------
// workspacePlan
// ---------------------------------------------------------------------------

/**
 * Build a parent → children map for `origin === 'subagent'` headers.
 * @param {any[]} snapshots - stored snapshots.
 * @param {any} ctx - plugin context (for live session headers).
 * @returns {Map<string, string[]>} children by parent.
 */
function buildSubagentChildren(snapshots, ctx) {
  const children = new Map()
  const addHeader = (header) => {
    if (header === null || typeof header !== 'object') return
    if (header.origin !== 'subagent') return
    const id = header.id
    const parent = header.parentSession
    if (!isValidSessionId(id) || !isValidSessionId(parent)) return
    const list = children.get(parent)
    if (list === undefined) children.set(parent, [id])
    else if (!list.includes(id)) list.push(id)
  }
  for (const snapshot of snapshots) addHeader(snapshot?.header)
  try {
    const sessions = serviceOf(ctx, 'sessions')
    const live = typeof sessions?.list === 'function' ? sessions.list() : []
    for (const session of Array.isArray(live) ? live : []) {
      addHeader(headerOfLive(session, session?.id ?? session?.session?.id))
    }
  } catch {
    /* live headers are optional for the count */
  }
  return children
}

/**
 * Count `origin === 'subagent'` descendants for a root.
 * @param {string} rootId - root id.
 * @param {Map<string, string[]>} children - children map.
 * @returns {number} descendant count.
 */
function countDescendants(rootId, children) {
  const seen = new Set()
  const stack = [...(children.get(rootId) ?? [])]
  while (stack.length > 0) {
    const id = stack.pop()
    if (seen.has(id) || id === rootId) continue
    seen.add(id)
    for (const child of children.get(id) ?? []) stack.push(child)
  }
  return seen.size
}

/**
 * Workspace batch preflight (read-only).
 * @param {any} service - service.
 * @param {any} req - `{workspaceId, titles?}`.
 * @returns {Promise<object>} workspacePlan value.
 */
async function workspacePlan(service, req) {
  const { ctx, config } = service
  const workspaceId = req?.workspaceId
  if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 200) {
    throw new HostError('bad-request', { field: 'workspaceId' })
  }
  let titles
  if (req.titles !== undefined && req.titles !== null) {
    if (typeof req.titles !== 'object' || Array.isArray(req.titles)) throw new HostError('bad-request', { field: 'titles' })
    titles = req.titles
  }
  const registry = serviceOf(ctx, 'workspaceRegistry')
  let workspace
  if (registry !== undefined && registry !== null) {
    try {
      if (typeof registry.get === 'function') workspace = registry.get(workspaceId)
    } catch {
      workspace = undefined
    }
    if (workspace === undefined) {
      const listed = listWorkspaces(service)
      if (listed.ok) workspace = listed.workspaces.find(candidate => candidate?.id === workspaceId)
    }
  }
  if (workspace === undefined || workspace === null) throw new HostError('not-found', { reason: 'workspace' })

  let candidateIds
  try {
    candidateIds = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : rawSessionIds(workspace)
  } catch {
    candidateIds = rawSessionIds(workspace)
  }
  if (candidateIds.length === 0) candidateIds = rawSessionIds(workspace)

  const listing = await readStoredSnapshots(service)
  const children = buildSubagentChildren(listing.snapshots, ctx)
  const sets = readRegistrySets(service)
  const sessions = []
  const seen = new Set()
  for (const rawId of candidateIds) {
    if (typeof rawId !== 'string' || !isValidSessionId(rawId) || seen.has(rawId)) continue
    seen.add(rawId)
    const liveState = readLiveState(ctx, rawId)
    if (liveState.error) continue
    let snapshot = listing.snapshots.find(item => item?.header?.id === rawId)
    let header = snapshot?.header
    if (snapshot === undefined && liveState.live) {
      header = headerOfLive(liveState.session, rawId) ?? headerOfLive(liveState.agent?.session, rawId)
    }
    if (snapshot === undefined && !liveState.live) continue // dangling account entry
    if (header?.origin === 'subagent') continue
    const activity = await readActivity(ctx, rawId)
    const running = !activity.ok || activity.items.length > 0 || agentIsRunning(liveState.agent)
    const blockers = []
    if (config.livePolicy === 'refuse') {
      if (liveState.live) blockers.push({ code: 'session-delete/live-session', message: 'The session is still resident in memory.' })
      else if (running) blockers.push({ code: 'session-delete/active-work', message: 'The session still has running work.' })
    } else if (config.livePolicy === 'auto' && liveState.live) {
      const probe = probeReleaseFor(ctx, rawId, liveState)
      if (!probe.ok) {
        blockers.push({ code: 'session-delete/release-unsupported', message: 'This DSH version does not expose a safe way to release a live session.' })
      }
    }
    sessions.push({
      sessionId: rawId,
      title: resolveTitle(service, rawId, titles, { session: liveState.session, agent: liveState.agent }),
      archived: sets.archived.has(rawId),
      pinned: sets.pinned.has(rawId),
      live: liveState.live,
      running,
      activity: activity.ok ? activity.items : [{ kind: 'other', items: [{ id: 'activity-unreadable' }] }],
      subagentsCount: countDescendants(rawId, children),
      bytes: typeof snapshot?.sizeBytes === 'number' && snapshot.sizeBytes >= 0 ? snapshot.sizeBytes : 0,
      canDelete: blockers.length === 0,
      blockers,
    })
  }
  return {
    workspace: {
      workspaceId: workspace.id,
      title: typeof workspace.title === 'string' ? workspace.title : '',
      path: typeof workspace.path === 'string' ? workspace.path : '',
    },
    sessions,
  }
}

// ---------------------------------------------------------------------------
// Registry flag helpers
// ---------------------------------------------------------------------------

/**
 * Restore the pre-delete archived/pinned flags for a set of members.
 * @param {any} service - service.
 * @param {Array<{ sessionId: string, prior: { archived: boolean, pinned: boolean } }>} entries - members.
 * @param {string[]} warnings - warning sink.
 * @returns {Promise<void>} resolves when attempted.
 */
async function restorePriorFlags(service, entries, warnings) {
  const registry = serviceOf(service.ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null) return
  for (const entry of entries ?? []) {
    const id = entry.sessionId
    const wantArchived = entry.prior?.archived === true
    const wantPinned = entry.prior?.pinned === true
    const sets = readRegistrySets(service)
    try {
      if (wantArchived) {
        if (!sets.archived.has(id) && typeof registry.archiveSession === 'function') {
          try {
            await registry.archiveSession(id, { stopActivity: false })
          } catch {
            warnings?.push('session-delete/registry-rollback-failed')
          }
        }
        if (sets.pinned.has(id) && typeof registry.unpinSession === 'function') {
          try { await registry.unpinSession(id) } catch { warnings?.push('session-delete/registry-rollback-failed') }
        }
        continue
      }
      if (sets.archived.has(id) && typeof registry.unarchiveSession === 'function') {
        try {
          await registry.unarchiveSession(id)
        } catch {
          warnings?.push('session-delete/registry-rollback-failed')
        }
      }
      if (wantPinned) {
        if (!sets.pinned.has(id) && typeof registry.pinSession === 'function') {
          try {
            await registry.pinSession(id)
          } catch {
            warnings?.push('session-delete/registry-rollback-failed')
          }
        }
      } else if (sets.pinned.has(id) && typeof registry.unpinSession === 'function') {
        try { await registry.unpinSession(id) } catch { warnings?.push('session-delete/registry-rollback-failed') }
      }
    } catch {
      warnings?.push('session-delete/registry-rollback-failed')
    }
  }
}

/**
 * Detach the ids from every workspace whose raw account still holds them.
 * Retries transient failures; returns ok only when no workspace accounts any id.
 * @param {any} service - service.
 * @param {string[]} ids - session ids.
 * @returns {Promise<{ ok: boolean, failed?: string[] }>} outcome.
 */
async function detachFromWorkspaces(service, ids) {
  const registry = serviceOf(service.ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return { ok: true }
  let failed = []
  for (let attempt = 0; attempt < 3; attempt += 1) {
    failed = []
    let workspaces
    try {
      workspaces = registry.list()
    } catch {
      return { ok: false, failed: [...ids] }
    }
    if (!Array.isArray(workspaces)) return { ok: false, failed: [...ids] }
    for (const id of ids) {
      for (const workspace of workspaces) {
        if (typeof workspace?.detachSession !== 'function') continue
        if (!rawSessionIds(workspace).includes(id)) continue
        try {
          await workspace.detachSession(id)
        } catch {
          failed.push(id)
        }
      }
    }
    if (failed.length === 0) return { ok: true }
    await sleep(40 * (attempt + 1))
  }
  return { ok: false, failed: [...new Set(failed)] }
}

/**
 * Clear pin flags and archive flags after files moved (or keep archive for
 * live members under `archive-and-delete`). Best effort: failures are warnings.
 * @param {any} service - service.
 * @param {{ ids: string[], livePolicy: string, warnings: Set<string> }} input - work.
 * @returns {Promise<void>} resolves when attempted.
 */
async function finalizeRegistryFlags(service, { ids, livePolicy, warnings }) {
  const registry = serviceOf(service.ctx, 'workspaceRegistry')
  if (registry === undefined || registry === null) return
  const { ctx } = service
  for (const id of ids) {
    const live = readLiveState(ctx, id).live
    const sets = readRegistrySets(service)
    if (typeof registry.unpinSession === 'function' && sets.pinned.has(id)) {
      try {
        await registry.unpinSession(id)
      } catch {
        warnings.add('session-delete/registry-cleanup-failed')
      }
    }
    if (livePolicy === 'archive-and-delete' && live) {
      // Keep the archive gate set so a memory-resident ghost row stays hidden.
      if (!sets.archived.has(id) && typeof registry.archiveSession === 'function') {
        try {
          await registry.archiveSession(id, { stopActivity: true })
        } catch {
          warnings.add('session-delete/archive-preserve-failed')
        }
      }
      continue
    }
    if (typeof registry.unarchiveSession === 'function' && sets.archived.has(id)) {
      try {
        await registry.unarchiveSession(id)
      } catch {
        warnings.add('session-delete/registry-cleanup-failed')
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Delete: stop / rollback / memory-only / batch commit
// ---------------------------------------------------------------------------

/**
 * Stop every family member: archive the root (gate + stop), dispatch the stop
 * seam to every member, poll activity/whenIdle, flush live sessions, then
 * release resident sessions according to `livePolicy`.
 * @param {any} service - service.
 * @param {any} pre - preflight facts.
 * @returns {Promise<{ ok: true, memoryResident: boolean } | { ok: false, error: HostError }>} outcome.
 */
async function stopFamily(service, pre) {
  const { ctx, config, log } = service
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const ids = pre.members.map(member => member.sessionId)
  const rootId = pre.sessionId
  const setsBefore = readRegistrySets(service)

  if (registry !== undefined && registry !== null
    && typeof registry.archiveSession === 'function'
    && !setsBefore.archived.has(rootId)) {
    try {
      await registry.archiveSession(rootId, { stopActivity: true })
    } catch {
      // Fall through to the explicit stop dispatch below; the poll below is
      // the authority on whether the work actually stopped.
      log.warn(`archiving session ${safeId(rootId)} for stop reported an error; trying explicit stop`)
    }
  }
  // Always dispatch the official stop seam to every member: archiveSession is
  // a no-op for an already-archived root and does not cover subagent members.
  for (const id of ids) await dispatchStop(ctx, id)

  const stopped = await stopMembers(ctx, ids, { timeoutMs: config.stopTimeoutMs })
  if (!stopped.ok) {
    return { ok: false, error: new HostError('stop-timeout', { sessionId: rootId, timeoutMs: config.stopTimeoutMs }) }
  }
  const flushed = await flushMembers(ctx, ids)
  if (!flushed) return { ok: false, error: new HostError('stop-failed', { sessionId: rootId }) }

  if (config.livePolicy === 'refuse') {
    if (anyLive(ctx, ids)) return { ok: false, error: new HostError('live-session', { sessionId: rootId }) }
    return { ok: true, memoryResident: false }
  }
  if (config.livePolicy === 'auto') {
    // Release deepest-first: subagents, then the root.
    for (const member of [...pre.members].reverse()) {
      const state = readLiveState(ctx, member.sessionId)
      if (!state.live && !state.error) continue
      const released = await releaseLiveSession(ctx, member.sessionId, { timeoutMs: config.stopTimeoutMs, log })
      if (!released.ok) {
        return { ok: false, error: new HostError(released.code, { sessionId: member.sessionId, reason: released.reason }) }
      }
    }
    if (anyLive(ctx, ids)) {
      return { ok: false, error: new HostError('release-failed', { sessionId: rootId, reason: 'still-live' }) }
    }
    return { ok: true, memoryResident: false }
  }
  // archive-and-delete: keep the archive gate on resident members.
  return { ok: true, memoryResident: anyLive(ctx, ids) }
}

/**
 * Prepare the journal member list from preflight facts (contiguous order).
 * @param {any} pre - preflight facts.
 * @returns {any[]} journal members.
 */
function buildJournalMembers(pre) {
  const movable = [...pre.movableMembers].sort((a, b) => a.order - b.order)
  if (movable.length > MAX_MEMBERS) {
    throw new HostError('bad-request', { reason: 'too-many-members', count: movable.length, limit: MAX_MEMBERS })
  }
  const movableIds = new Set(movable.map(member => member.sessionId))
  const memberById = new Map(pre.members.map(member => [member.sessionId, member]))
  // A non-materialized intermediate member is not part of the journal; point
  // its materialized descendants at the nearest movable ancestor (or the root)
  // so the journal never fails its own parent-chain validation.
  const nearestMovableParent = (member) => {
    let parent = member.parentSessionId
    const seen = new Set()
    while (typeof parent === 'string' && parent !== '' && !seen.has(parent)) {
      if (movableIds.has(parent)) return parent
      seen.add(parent)
      const next = memberById.get(parent)
      if (next === undefined) break
      parent = next.parentSessionId
    }
    return pre.sessionId
  }
  return movable.map((member, index) => buildMember({
    sessionId: member.sessionId,
    role: member.role,
    parentSessionId: member.role === 'subagent' ? nearestMovableParent(member) : member.parentSessionId,
    depth: member.depth,
    order: index,
    header: member.header,
    dir: {
      slug: member.dirInfo.slug,
      encoded: member.dirInfo.encoded,
      state: 'pending',
      bytes: member.dirInfo.bytes,
      generations: member.dirInfo.generations,
    },
    workspace: member.sessionId === pre.sessionId ? pre.workspace : null,
    prior: member.prior,
  }))
}

/**
 * Restore archive/pin flags and delete an empty/preparing batch after a failed
 * stop or before any file moved.
 * @param {any} service - service.
 * @param {any} batch - journal.
 * @param {Array<{ sessionId: string, prior: any }>} priorEntries - original flags.
 * @returns {Promise<void>} resolves when attempted.
 */
async function rollbackAfterStopFailure(service, batch, priorEntries) {
  const warnings = []
  await restorePriorFlags(service, priorEntries ?? batch.members.map(member => ({ sessionId: member.sessionId, prior: member.prior })), warnings)
  try {
    await removeTreeSafe(batchDirPath(service.paths.trashRoot, batch.batchId))
  } catch {
    warnings.push('session-delete/batch-remove-failed')
  }
  for (const warning of new Set(warnings)) service.log.warn(`rollback warning ${warning}`)
}

/**
 * Allocate a batch id whose directory does not exist yet.
 * @param {any} service - service.
 * @param {number} now - epoch ms.
 * @returns {Promise<string>} batch id.
 */
async function allocateBatchId(service, now) {
  const { trashRoot } = service.paths
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const batchId = newBatchId(now + attempt)
    if ((await lstatMaybe(batchDirPath(trashRoot, batchId))) === undefined) return batchId
  }
  throw new HostError('trash-write-failed', { reason: 'batch-id' })
}

/**
 * Ensure the trash root exists, is a real directory, and does not overlap the
 * sessions root (re-checked with real paths at every mutation).
 * @param {any} service - service.
 * @returns {Promise<void>} resolves when safe.
 */
async function ensureTrashRoot(service) {
  const { sessionsRoot, trashRoot } = service.paths
  try {
    await mkdir(trashRoot, { recursive: true, mode: 0o700 })
  } catch {
    throw new HostError('trash-write-failed', { reason: 'mkdir' })
  }
  const rootReal = await realpathMaybe(sessionsRoot)
  const trashReal = await realpathMaybe(trashRoot)
  if (trashReal === undefined) throw new HostError('trash-write-failed', { reason: 'mkdir' })
  if (rootReal !== undefined) {
    try {
      assertDisjointRoots({ sessionsRoot: rootReal, trashRoot: trashReal })
    } catch {
      throw new HostError('path-invalid', { reason: 'trash-root' })
    }
  }
}

/**
 * Create the batch directory and write the initial `preparing` journal.
 * @param {any} service - service.
 * @param {any} batch - journal.
 * @returns {Promise<void>} resolves once durable.
 */
async function createBatchDir(service, batch) {
  await ensureTrashRoot(service)
  const dir = batchDirPath(service.paths.trashRoot, batch.batchId)
  try {
    await mkdir(join(dir, 'sessions'), { recursive: true, mode: 0o700 })
    await writeBatchJournal(service.paths.trashRoot, batch)
  } catch {
    try { await removeTreeSafe(dir) } catch { /* best effort */ }
    throw new HostError('trash-write-failed', { reason: 'create' })
  }
}

/**
 * Roll back a `preparing` batch: restore flags and remove the empty journal.
 * @param {any} service - service.
 * @param {any} batch - journal.
 * @returns {Promise<void>} resolves when attempted.
 */
async function rollbackPreparing(service, batch) {
  await rollbackAfterStopFailure(service, batch, batch.members.map(member => ({ sessionId: member.sessionId, prior: member.prior })))
}

/**
 * Roll back a `staging`/`moved` batch: move every trashed session directory
 * back to `<sessions>/<slug>/<encoded>` (reverse order), restore flags and
 * remove the batch directory once everything is back. On a partial failure the
 * journal is kept in `staging` with accurate member states for the next cleanup.
 *
 * @param {any} service - service.
 * @param {any} batch - journal.
 * @param {{ priorEntries?: Array<{ sessionId: string, prior: any }> }} [options] - extra prior flags.
 * @returns {Promise<{ ok: boolean, remaining: string[] }>} outcome.
 */
async function rollbackStaged(service, batch, options = {}) {
  const { paths: p, log } = service
  const remaining = []
  const members = [...batch.members].sort((a, b) => b.order - a.order)
  for (const member of members) {
    const source = trashedSessionDir(p.trashRoot, batch.batchId, member.dir.slug, member.dir.encoded)
    const target = join(p.sessionsRoot, member.dir.slug, member.dir.encoded)
    let sourceInfo
    let targetInfo
    try { sourceInfo = await lstatMaybe(source) } catch { sourceInfo = undefined }
    try { targetInfo = await lstatMaybe(target) } catch { targetInfo = undefined }
    if (sourceInfo !== undefined) {
      if (targetInfo !== undefined) {
        remaining.push(member.sessionId)
        continue
      }
      try {
        await movePath(source, target)
        member.dir.state = 'pending'
      } catch {
        remaining.push(member.sessionId)
      }
    } else if (targetInfo !== undefined) {
      member.dir.state = 'pending'
    } else {
      member.dir.state = 'missing'
      remaining.push(member.sessionId)
    }
  }
  if (remaining.length === 0) {
    const warnings = []
    const entries = options.priorEntries ?? batch.members.map(member => ({ sessionId: member.sessionId, prior: member.prior }))
    await restorePriorFlags(service, entries, warnings)
    try {
      await removeTreeSafe(batchDirPath(p.trashRoot, batch.batchId))
    } catch {
      warnings.push('session-delete/batch-remove-failed')
    }
    for (const warning of new Set(warnings)) log.warn(`rollback warning ${warning}`)
    return { ok: true, remaining: [] }
  }
  batch.state = 'staging'
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    log.warn(`could not persist rollback journal for batch ${batch.batchId}`)
  }
  return { ok: false, remaining }
}

/**
 * Commit a moved batch: detach workspaces, clear flags, durably write
 * `committed` (the commit point), then perform best-effort derived cleanup and
 * notifications. Used both by a live delete and by startup/cleanup roll-forward
 * of a `committing` journal.
 *
 * @param {any} service - service.
 * @param {any} batch - journal (mutated).
 * @param {{ livePolicy?: string, extraIds?: string[], orderedIds?: string[], scheduleBefore?: any[], fromRecovery?: boolean }} [options] - commit options.
 * @returns {Promise<any>} delete value.
 */
async function commitBatch(service, batch, options = {}) {
  const { ctx, config, paths: p, log } = service
  const livePolicy = options.livePolicy ?? config.livePolicy
  const extraIds = Array.isArray(options.extraIds) ? options.extraIds : []
  const batchIds = memberSessionIds(batch)
  const ids = [...new Set([...batchIds, ...extraIds])]
  const orderedIds = Array.isArray(options.orderedIds) ? options.orderedIds : ids
  const warnings = new Set(batch.warnings ?? [])
  const commitError = () => new HostError(
    'rollback-failed',
    { batchId: batch.batchId, retryable: true },
    'The delete could not be completed after the sessions were moved; the batch was kept in the trash for recovery.',
  )

  // 1. Remove workspace accounting (the part that cannot be left dangling).
  const detached = await detachFromWorkspaces(service, ids)
  if (!detached.ok) throw commitError()

  // 2. Clear pin/archive flags (archive-and-delete keeps live members archived).
  await finalizeRegistryFlags(service, { ids, livePolicy, warnings })

  // 3. Commit point: durable `committed` journal.
  const now = service.now()
  batch.state = 'committed'
  batch.committedAt = now
  batch.deletedAt = now
  batch.expiresAt = now + batch.retentionDays * DAY_MS
  batch.warnings = [...warnings]
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    try {
      await writeBatchJournal(p.trashRoot, batch)
    } catch {
      throw commitError()
    }
  }

  // 4. Post-commit derived cleanup: schedule rows that target the deleted ids.
  let removed = []
  try {
    const batchBefore = options.scheduleBefore
    const result = await cleanupSchedules(ctx, {
      before: batchBefore,
      policy: config.cleanScheduleTasks,
      memberIds: ids,
    })
    removed = result.removed
    for (const warning of result.warnings) warnings.add(warning)
    const beforeById = new Map((batchBefore ?? []).map(row => [row.id, row]))
    batch.schedule = {
      removedActive: removed.filter(row => row.kind === 'active').slice(0, 500).map(row => ({
        id: row.id,
        title: beforeById.get(row.id)?.title ?? '',
      })),
      removedOther: removed.filter(row => row.kind !== 'active').slice(0, 500).map(row => ({
        id: row.id,
        title: beforeById.get(row.id)?.title ?? '',
        status: beforeById.get(row.id)?.status ?? 'paused',
      })),
    }
  } catch {
    warnings.add('session-delete/schedule-cleanup-failed')
  }

  // 5. Notify every owner page.
  for (const id of ids) {
    if (!emitRemoved(ctx, id, log)) warnings.add('session-delete/emit-failed')
  }

  // 6. Verify no session directory was left behind at the source location.
  const filesRemaining = []
  for (const member of batch.members) {
    try {
      const leftover = await lstatMaybe(join(p.sessionsRoot, member.dir.slug, member.dir.encoded))
      if (leftover !== undefined) {
        filesRemaining.push(member.sessionId)
        warnings.add('session-delete/files-remaining')
      }
    } catch {
      /* cannot observe; leave as not remaining */
    }
  }

  // 7. Best-effort journal refresh with schedule audit + warnings.
  batch.warnings = [...warnings]
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    /* the committed journal from step 3 stays valid */
  }

  return {
    sessionId: batch.rootSessionId,
    batchId: batch.batchId,
    expiresAt: batch.expiresAt,
    deleted: orderedIds,
    subagents: orderedIds.filter(id => id !== batch.rootSessionId),
    stopped: batch.stoppedWork === true,
    memoryResident: livePolicy === 'archive-and-delete' ? anyLive(ctx, ids) : false,
    filesRemaining,
    scheduleRemoved: removed,
    warnings: toWarningObjects(batch.warnings),
  }
}

/**
 * Delete a live, never-materialized session: stop/release, clear workspace
 * accounting and flags, emit removed, and return `batchId: null` with no batch.
 * @param {any} service - service.
 * @param {any} pre - preflight facts.
 * @param {any} req - normalized request.
 * @returns {Promise<any>} delete value.
 */
async function runDeleteMemoryOnly(service, pre, req) {
  const { ctx, config, log } = service
  const ids = pre.members.map(member => member.sessionId)
  const priorEntries = pre.members.map(member => ({ sessionId: member.sessionId, prior: member.prior }))
  const stopRes = await stopFamily(service, pre)
  if (!stopRes.ok) {
    const warnings = []
    await restorePriorFlags(service, priorEntries, warnings)
    throw stopRes.error
  }
  const scheduleBefore = pre.schedule.ok ? pre.schedule.rows : undefined
  const schedResult = await cleanupSchedules(ctx, {
    before: scheduleBefore,
    policy: config.cleanScheduleTasks,
    memberIds: ids,
  })
  const warnings = new Set(schedResult.warnings)
  const detached = await detachFromWorkspaces(service, ids)
  if (!detached.ok) {
    const rollbackWarnings = []
    await restorePriorFlags(service, priorEntries, rollbackWarnings)
    throw new HostError('internal', { sessionId: req.sessionId, reason: 'detach-failed' })
  }
  await finalizeRegistryFlags(service, { ids, livePolicy: config.livePolicy, warnings })
  for (const id of ids) {
    if (!emitRemoved(ctx, id, log)) warnings.add('session-delete/emit-failed')
  }
  for (const warning of warnings) log.warn(`delete completed with warning ${warning}`)
  return {
    sessionId: req.sessionId,
    batchId: null,
    expiresAt: null,
    deleted: ids,
    subagents: ids.filter(id => id !== req.sessionId),
    stopped: pre.anyRunning,
    memoryResident: config.livePolicy === 'archive-and-delete' ? stopRes.memoryResident === true : false,
    filesRemaining: [],
    scheduleRemoved: schedResult.removed,
    warnings: toWarningObjects([...warnings]),
  }
}

/**
 * Core delete pipeline for one root session (queued).
 * @param {any} service - service.
 * @param {{ sessionId: string, requestId: string|null, displayTitle: string, stopActivity: boolean, includeSubagents: boolean }} req - normalized request.
 * @returns {Promise<any>} delete value.
 */
async function runDelete(service, req) {
  const { config, paths: p, log } = service

  // Idempotency: an earlier request with the same key wins.
  if (req.requestId !== null) {
    const found = await findBatchByRequestId(p.trashRoot, req.requestId)
    if (found !== undefined) {
      const previous = found.batch
      // A requestId identifies one delete request; reusing it for another
      // session must not replay the first session's committed result.
      if (previous.rootSessionId !== req.sessionId) {
        throw new HostError('bad-request', { field: 'requestId', reason: 'request-id-mismatch' })
      }
      if (previous.state === 'committed') {
        return {
          sessionId: previous.rootSessionId,
          batchId: previous.batchId,
          expiresAt: previous.expiresAt,
          deleted: memberSessionIds(previous),
          subagents: batchSubagentIds(previous),
          stopped: previous.stoppedWork === true,
          memoryResident: false,
          filesRemaining: [],
          scheduleRemoved: [],
          warnings: toWarningObjects(previous.warnings),
        }
      }
      if (previous.state === 'committing') {
        return await commitBatch(service, previous, { livePolicy: config.livePolicy, fromRecovery: true })
      }
      if (previous.state === 'preparing' || previous.state === 'staging' || previous.state === 'moved') {
        const rolled = await rollbackStaged(service, previous)
        if (!rolled.ok) throw new HostError('busy', { sessionId: req.sessionId, batchId: previous.batchId })
      } else {
        throw new HostError('busy', { sessionId: req.sessionId, batchId: previous.batchId })
      }
    }
  }

  // Preflight (read-only; may throw).
  const pre = await collectPreflight(service, req.sessionId)
  if (!pre.listingOk) {
    // Without a readable workspace registry, committing could leave dangling
    // membership; abort before any side effect.
    throw new HostError('internal', { sessionId: req.sessionId, reason: 'registry-unreadable' })
  }
  if (pre.isSubagentRoot) throw new HostError('subagent-not-root', { sessionId: req.sessionId })
  const subagentIds = pre.members.filter(member => member.role === 'subagent').map(member => member.sessionId)
  if (req.includeSubagents === false && subagentIds.length > 0) {
    throw new HostError('subagent-cascade-required', { count: subagentIds.length })
  }
  const ids = pre.members.map(member => member.sessionId)

  if (req.stopActivity === false && (pre.anyRunning || pre.anyLive)) {
    throw new HostError('active-work', { sessionId: req.sessionId })
  }
  if (config.livePolicy === 'refuse') {
    if (pre.anyLive) throw new HostError('live-session', { sessionId: req.sessionId })
    if (pre.anyRunning) throw new HostError('active-work', { sessionId: req.sessionId })
  }
  if (config.livePolicy === 'auto') {
    // Probe the release adapter before stopping anything: if a resident
    // session cannot be released on this DSH version, abort without cancelling
    // work or touching flags.
    for (const member of pre.members) {
      if (!member.live) continue
      const state = readLiveState(service.ctx, member.sessionId)
      const probe = probeReleaseFor(service.ctx, member.sessionId, state)
      if (!probe.ok) {
        throw new HostError('release-unsupported', { sessionId: member.sessionId, reason: probe.reason })
      }
    }
  }

  // Unmaterialized live sessions have no files to move and no batch to keep.
  if (pre.movableMembers.length === 0) return await runDeleteMemoryOnly(service, pre, req)

  // Journal metadata.
  const now = service.now()
  const retentionDays = config.retentionDays
  const title = clipTitle(req.displayTitle, MAX_TITLE_LENGTH) || shortId(req.sessionId)
  const priorEntries = pre.members.map(member => ({ sessionId: member.sessionId, prior: member.prior }))
  const members = buildJournalMembers(pre)
  const movableIds = new Set(members.map(member => member.sessionId))
  const batchWarnings = []
  if (pre.warnings.unknownEntries > 0) batchWarnings.push('session-delete/unknown-files')
  if (pre.warnings.subagentDiagnostics > 0) batchWarnings.push('session-delete/subagent-diagnostics')
  if (pre.warnings.subagentMissing > 0) batchWarnings.push('session-delete/subagent-missing')
  const batchId = await allocateBatchId(service, now)
  const batch = buildBatch({
    batchId,
    now,
    retentionDays,
    requestId: req.requestId,
    title,
    rootSessionId: req.sessionId,
    workspace: pre.workspace,
    members,
    schedule: { removedActive: [], removedOther: [] },
    warnings: batchWarnings,
    stoppedWork: pre.anyRunning,
  })

  // Phase 1: journal before any side effect.
  await createBatchDir(service, batch)

  // Phase 2: stop + flush + release.
  const stopRes = await stopFamily(service, pre)
  if (!stopRes.ok) {
    await rollbackAfterStopFailure(service, batch, priorEntries)
    throw stopRes.error
  }
  const scheduleBefore = pre.schedule.ok ? pre.schedule.rows : undefined

  // Phase 3: stage directories into the batch (state: staging).
  batch.state = 'staging'
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    await rollbackAfterStopFailure(service, batch, priorEntries)
    throw new HostError('trash-write-failed', { reason: 'journal' })
  }
  try {
    for (const member of members) {
      const expectedDir = join(p.sessionsRoot, member.dir.slug, member.dir.encoded)
      // Re-verify the source right before moving: stat still exists, the
      // location did not change, the directory is still not a link.
      const fresh = await statSession(service, member.sessionId)
      if (fresh.kind !== 'ok' || typeof fresh.snapshot?.location?.path !== 'string') {
        throw new HostError('move-failed', { sessionId: member.sessionId, reason: 'vanished' })
      }
      const verified = await verifySessionDir({
        sessionId: member.sessionId,
        locationPath: fresh.snapshot.location.path,
        sessionsRoot: p.sessionsRoot,
      })
      if (!samePath(verified.dir, expectedDir)) {
        throw new HostError('path-invalid', { sessionId: member.sessionId, reason: 'location-changed' })
      }
      const destination = trashedSessionDir(p.trashRoot, batch.batchId, member.dir.slug, member.dir.encoded)
      if ((await lstatMaybe(destination)) !== undefined) {
        throw new HostError('move-failed', { sessionId: member.sessionId, reason: 'destination-exists' })
      }
      try {
        await movePath(expectedDir, destination)
      } catch (error) {
        throw new HostError('move-failed', {
          sessionId: member.sessionId,
          reason: errorCode(error) === 'move-failed' ? error.details?.reason ?? 'copy' : 'rename',
        })
      }
      member.dir.state = 'moved'
      try {
        await writeBatchJournal(p.trashRoot, batch)
      } catch {
        throw new HostError('trash-write-failed', { sessionId: member.sessionId, reason: 'journal' })
      }
    }
  } catch (error) {
    const rolled = await rollbackStaged(service, batch, { priorEntries })
    if (rolled.ok) throw error instanceof HostError ? error : new HostError('move-failed', { sessionId: req.sessionId })
    throw new HostError('rollback-failed', { batchId: batch.batchId })
  }
  // Empty project directories are best-effort cleanup; never touch the root.
  for (const slug of new Set(members.map(member => member.dir.slug))) {
    try {
      await rmdir(join(p.sessionsRoot, slug))
    } catch {
      /* directory not empty or already gone */
    }
  }

  // Phase 4: commit intent then commit.
  batch.state = 'committing'
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    const rolled = await rollbackStaged(service, batch, { priorEntries })
    if (rolled.ok) throw new HostError('trash-write-failed', { reason: 'journal' })
    throw new HostError('rollback-failed', { batchId: batch.batchId })
  }
  try {
    return await commitBatch(service, batch, {
      livePolicy: config.livePolicy,
      extraIds: ids.filter(id => !movableIds.has(id)),
      orderedIds: ids,
      scheduleBefore,
    })
  } catch (error) {
    if (error instanceof HostError) throw error
    throw new HostError('rollback-failed', { batchId: batch.batchId, retryable: true })
  }
}

/**
 * Public single delete: validate the request, mark the root busy, queue it.
 * @param {any} service - service.
 * @param {any} req - wire request.
 * @returns {Promise<any>} delete value.
 */
async function deleteOne(service, req, opts = {}) {
  const sessionId = req?.sessionId
  if (!isValidSessionId(sessionId)) throw new HostError('invalid-session-id')
  const stopActivity = req.stopActivity === undefined ? true : req.stopActivity
  if (typeof stopActivity !== 'boolean') throw new HostError('bad-request', { field: 'stopActivity' })
  const includeSubagents = req.includeSubagents === undefined ? true : req.includeSubagents
  if (typeof includeSubagents !== 'boolean') throw new HostError('bad-request', { field: 'includeSubagents' })
  let requestId = null
  if (req.requestId !== undefined && req.requestId !== null) {
    if (typeof req.requestId !== 'string' || !REQUEST_ID_RE.test(req.requestId)) {
      throw new HostError('bad-request', { field: 'requestId' })
    }
    requestId = req.requestId
  }
  if (req.displayTitle !== undefined && req.displayTitle !== null && typeof req.displayTitle !== 'string') {
    throw new HostError('bad-request', { field: 'displayTitle' })
  }
  const displayTitle = clipTitle(req.displayTitle, MAX_TITLE_LENGTH)
  if (service.busy.sessions.has(sessionId) || service.busy.empty) {
    throw new HostError('busy', { sessionId })
  }
  service.busy.sessions.set(sessionId, true)
  try {
    return await enqueueMutation(service, () => runDelete(service, {
      sessionId,
      requestId,
      displayTitle,
      stopActivity,
      includeSubagents,
      signal: opts?.signal,
    }))
  } finally {
    service.busy.sessions.delete(sessionId)
  }
}

// ---------------------------------------------------------------------------
// listTrash
// ---------------------------------------------------------------------------

/**
 * @param {any} service - service.
 * @returns {Promise<object>} listTrash value.
 */
async function listTrash(service) {
  const { paths: p, config } = service
  let scanned
  try {
    scanned = await scanBatches(p.trashRoot)
  } catch {
    throw new HostError('internal')
  }
  const batches = []
  for (const entry of scanned) {
    if (entry.invalid || entry.batch === undefined) {
      batches.push(invalidBatchView({
        batchId: entry.batchId,
        dirMtime: entry.dirMtime,
        retentionDays: config.retentionDays,
        reason: typeof entry.reason === 'string' ? entry.reason : 'invalid',
      }))
      continue
    }
    if (!LISTABLE_STATES.includes(entry.batch.state)) continue
    batches.push(batchView(entry.batch, { config }))
  }
  batches.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0) || b.batchId.localeCompare(a.batchId))
  return { retentionDays: config.retentionDays, total: batches.length, batches }
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/**
 * Whether a session currently has a materialized directory. Uses `stat` plus a
 * real `lstat` of its parent directory so a stale in-memory listing cannot
 * block a legitimate restore, while a genuinely existing session is a conflict.
 * @param {any} service - service.
 * @param {string} sessionId - id.
 * @returns {Promise<boolean>} true when the session is stored or unreadable.
 */
async function sessionMaterializedNow(service, sessionId) {
  const stat = await statSession(service, sessionId)
  if (stat.kind === 'missing') return false
  if (stat.kind !== 'ok') return true // corrupt/unsupported counts as existing
  const location = stat.snapshot?.location?.path
  if (typeof location !== 'string' || location.length === 0) return false // pending, not materialized
  try {
    const info = await lstatMaybe(dirname(location))
    return info !== undefined
  } catch {
    return true
  }
}

/**
 * Restore one batch (queued). Also used by cleanup to roll forward a crashed
 * `restoring` batch.
 * @param {any} service - service.
 * @param {string} batchId - batch id.
 * @param {{ fromRecovery?: boolean }} [options] - recovery flag.
 * @returns {Promise<any>} restore value.
 */
async function restoreBatch(service, batchId, options = {}) {
  const { ctx, config, paths: p, log } = service
  const fromRecovery = options.fromRecovery === true
  if (!isValidBatchId(batchId)) throw new HostError('restore-not-found')
  const read = await readBatchJournal(p.trashRoot, batchId)
  if (!read.exists) throw new HostError('restore-not-found')
  if (read.invalid || read.batch === undefined) throw new HostError('restore-unavailable', { batchId, reason: 'invalid-batch' })
  const batch = read.batch
  const originalState = batch.state
  const allowed = fromRecovery
    ? ['committed', 'restoring', 'restore-conflict']
    : ['committed', 'restoring', 'restore-conflict']
  if (!allowed.includes(originalState)) {
    if (originalState === 'purging' || originalState === 'purge-failed' || originalState === 'restored') {
      throw new HostError('restore-not-found')
    }
    throw new HostError('restore-unavailable', { batchId, state: originalState })
  }
  const resuming = originalState === 'restoring'
  const members = [...batch.members].sort((a, b) => a.order - b.order)
  const batchDir = batchDirPath(p.trashRoot, batchId)
  const dirInfo = await lstatMaybe(batchDir)
  if (dirInfo === undefined) throw new HostError('restore-not-found')
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new HostError('restore-unavailable', { batchId, reason: 'batch-dir' })
  const sessionsDir = join(batchDir, 'sessions')
  const sessionsDirInfo = await lstatMaybe(sessionsDir)
  if (sessionsDirInfo !== undefined && (sessionsDirInfo.isSymbolicLink() || !sessionsDirInfo.isDirectory())) {
    throw new HostError('restore-unavailable', { batchId, reason: 'sessions-dir' })
  }
  try {
    await mkdir(p.sessionsRoot, { recursive: true, mode: 0o700 })
  } catch {
    throw new HostError('restore-unavailable', { batchId, reason: 'sessions-root' })
  }

  // Plan every member move and collect conflicts before touching anything.
  const plan = []
  const conflicts = []
  for (const member of members) {
    const target = await resolveRestoreTarget({
      sessionId: member.sessionId,
      slug: member.dir.slug,
      encoded: member.dir.encoded,
      sessionsRoot: p.sessionsRoot,
    })
    const source = trashedSessionDir(p.trashRoot, batchId, member.dir.slug, member.dir.encoded)
    let sourceInfo
    try { sourceInfo = await lstatMaybe(source) } catch { sourceInfo = undefined }
    if (sourceInfo !== undefined && (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory())) {
      throw new HostError('restore-unavailable', { batchId, sessionId: member.sessionId, reason: 'source-not-directory' })
    }
    const sourceSlugInfo = await lstatMaybe(join(sessionsDir, member.dir.slug))
    if (sourceSlugInfo !== undefined && (sourceSlugInfo.isSymbolicLink() || !sourceSlugInfo.isDirectory())) {
      throw new HostError('restore-unavailable', { batchId, sessionId: member.sessionId, reason: 'source-slug-link' })
    }
    const alreadyRestored = resuming && sourceInfo === undefined && target.conflict === true
    if (sourceInfo === undefined && !alreadyRestored) {
      throw new HostError('restore-unavailable', { batchId, sessionId: member.sessionId, reason: 'member-missing' })
    }
    const liveState = readLiveState(ctx, member.sessionId)
    let conflict = false
    if (liveState.live || liveState.error) conflict = true
    if (!alreadyRestored) {
      // A member already moved back by a crashed restore is expected to exist
      // at its target; any other pre-existing target or stored session is a
      // conflict and nothing is overwritten.
      if (target.conflict) conflict = true
      if (await sessionMaterializedNow(service, member.sessionId)) conflict = true
    }
    if (conflict) conflicts.push(member.sessionId)
    plan.push({ member, target: target.target, source, sourceExists: sourceInfo !== undefined, alreadyRestored })
  }
  if (conflicts.length > 0) {
    batch.state = 'restore-conflict'
    try { await writeBatchJournal(p.trashRoot, batch) } catch { /* best effort */ }
    throw new HostError('restore-conflict', { batchId, conflictingSessionIds: conflicts })
  }

  // Enter `restoring`, then move directories back one at a time, journaling.
  batch.state = 'restoring'
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    throw new HostError('restore-unavailable', { batchId, reason: 'journal' })
  }
  const moved = []
  try {
    for (const item of plan) {
      if (item.alreadyRestored) {
        item.member.dir.state = 'restored'
        continue
      }
      try {
        await mkdir(dirname(item.target), { recursive: true, mode: 0o700 })
      } catch {
        throw new HostError('move-failed', { sessionId: item.member.sessionId })
      }
      const parentInfo = await lstatMaybe(dirname(item.target))
      if (parentInfo === undefined || parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
        throw new HostError('restore-unavailable', { batchId, sessionId: item.member.sessionId, reason: 'target-parent' })
      }
      if ((await lstatMaybe(item.target)) !== undefined) {
        throw new HostError('restore-conflict', { batchId, conflictingSessionIds: [item.member.sessionId] })
      }
      try {
        await movePath(item.source, item.target)
      } catch {
        throw new HostError('move-failed', { sessionId: item.member.sessionId })
      }
      moved.push(item)
      item.member.dir.state = 'restored'
      try { await writeBatchJournal(p.trashRoot, batch) } catch { /* journal best effort */ }
    }
  } catch (error) {
    // Reverse the moves made in this attempt.
    let rollbackOk = true
    for (const item of [...moved].reverse()) {
      try {
        if ((await lstatMaybe(item.source)) !== undefined) {
          rollbackOk = false
          continue
        }
        await mkdir(dirname(item.source), { recursive: true, mode: 0o700 })
        await movePath(item.target, item.source)
        item.member.dir.state = 'moved'
      } catch {
        rollbackOk = false
      }
    }
    if (error instanceof HostError && error.code === 'restore-conflict') batch.state = 'restore-conflict'
    else batch.state = originalState
    try { await writeBatchJournal(p.trashRoot, batch) } catch { /* keep for recovery */ }
    if (!rollbackOk) throw new HostError('internal', { batchId, retryable: true })
    if (error instanceof HostError) throw error
    throw new HostError('move-failed', { batchId })
  }

  // Files are back. Re-attach the root to its recorded workspace (if it still
  // exists) and restore the prior position.
  const warnings = []
  const rootId = batch.rootSessionId
  const rootMember = members.find(member => member.sessionId === rootId)
  const workspaceRef = batch.workspace ?? rootMember?.workspace ?? null
  const registry = serviceOf(ctx, 'workspaceRegistry')
  let workspaceRestored = false
  if (workspaceRef !== null && workspaceRef !== undefined && typeof workspaceRef.workspaceId === 'string') {
    let workspace
    if (registry !== undefined && registry !== null) {
      try {
        if (typeof registry.get === 'function') workspace = registry.get(workspaceRef.workspaceId)
      } catch {
        workspace = undefined
      }
      if (workspace === undefined) {
        const listed = listWorkspaces(service)
        if (listed.ok) workspace = listed.workspaces.find(candidate => candidate?.id === workspaceRef.workspaceId)
      }
    }
    if (workspace === undefined || workspace === null) {
      warnings.push('session-delete/workspace-missing')
    } else if (typeof workspace.attachSession === 'function') {
      try {
        await workspace.attachSession(rootId)
        workspaceRestored = true
        if (typeof workspace.insertSessionBefore === 'function') {
          try {
            const raw = rawSessionIds(workspace)
            const anchor = typeof workspaceRef.nextSessionId === 'string'
              && workspaceRef.nextSessionId !== rootId
              && raw.includes(workspaceRef.nextSessionId)
              ? workspaceRef.nextSessionId
              : undefined
            await workspace.insertSessionBefore(rootId, anchor)
          } catch {
            warnings.push('session-delete/workspace-position')
          }
        }
      } catch {
        warnings.push('session-delete/workspace-attach-failed')
      }
    }
  }

  // Restore prior archive/pin flags.
  const priorEntries = members.map(member => ({ sessionId: member.sessionId, prior: member.prior }))
  await restorePriorFlags(service, priorEntries, warnings)

  // Mark restored and remove the batch directory.
  batch.state = 'restored'
  try { await writeBatchJournal(p.trashRoot, batch) } catch { /* best effort */ }
  try {
    await removeTreeSafe(batchDir)
  } catch {
    warnings.push('session-delete/batch-cleanup-failed')
  }
  for (const warning of new Set(warnings)) log.warn(`restore completed with warning ${warning}`)

  const rootPrior = rootMember?.prior ?? { archived: false, pinned: false }
  const scheduleNotRestored = (batch.schedule?.removedActive?.length ?? 0) + (batch.schedule?.removedOther?.length ?? 0)
  return {
    batchId,
    restored: members.map(member => member.sessionId),
    workspaceRestored,
    archived: rootPrior.archived === true,
    pinned: rootPrior.pinned === true && rootPrior.archived !== true,
    scheduleNotRestored,
    warnings: toWarningObjects(warnings),
  }
}

/**
 * Public restore: validate, mark batch busy, queue.
 * @param {any} service - service.
 * @param {any} req - `{batchId, requestId?}`.
 * @returns {Promise<any>} restore value.
 */
async function restoreOp(service, req) {
  const batchId = req?.batchId
  if (typeof batchId !== 'string') throw new HostError('bad-request', { field: 'batchId' })
  if (!isValidBatchId(batchId)) throw new HostError('restore-not-found')
  if (req.requestId !== undefined && req.requestId !== null
    && (typeof req.requestId !== 'string' || req.requestId.length > 200)) {
    throw new HostError('bad-request', { field: 'requestId' })
  }
  if (service.busy.batches.has(batchId) || service.busy.empty) throw new HostError('busy', { batchId })
  service.busy.batches.set(batchId, true)
  try {
    return await enqueueMutation(service, () => restoreBatch(service, batchId))
  } finally {
    service.busy.batches.delete(batchId)
  }
}

// ---------------------------------------------------------------------------
// Purge / empty
// ---------------------------------------------------------------------------

/**
 * Permanently delete one batch: set `purging`, best-effort remove projection
 * cache files, then remove the batch tree without following links.
 * @param {any} service - service.
 * @param {string} batchId - batch id.
 * @param {{ fromRecovery?: boolean }} [options] - recovery flag.
 * @returns {Promise<{ batchId: string, purged: true, freedBytes: number, projcacheRemoved: number }>} result.
 */
async function purgeOne(service, batchId, options = {}) {
  const { paths: p } = service
  if (!isValidBatchId(batchId)) throw new HostError('restore-not-found')
  const read = await readBatchJournal(p.trashRoot, batchId)
  if (!read.exists) throw new HostError('restore-not-found')
  if (read.invalid || read.batch === undefined) throw new HostError('purge-failed', { batchId, reason: 'invalid-batch' })
  const batch = read.batch
  const state = batch.state
  if (state === 'restored') {
    try {
      await removeTreeSafe(batchDirPath(p.trashRoot, batchId))
    } catch {
      throw new HostError('purge-failed', { batchId })
    }
    return { batchId, purged: true, freedBytes: 0, projcacheRemoved: 0 }
  }
  if (state !== 'committed' && state !== 'restore-conflict' && state !== 'purging' && state !== 'purge-failed') {
    throw new HostError('purge-failed', { batchId, reason: 'state', state })
  }

  // Measure before removal (fall back to the journal's recorded byte count).
  let freedBytes = 0
  try {
    const measured = await measureTree(join(batchDirPath(p.trashRoot, batchId), 'sessions'))
    freedBytes = measured.bytes
  } catch {
    freedBytes = 0
  }
  if (freedBytes === 0 && Number.isFinite(batch.counts?.bytes)) freedBytes = batch.counts.bytes

  batch.state = 'purging'
  try {
    await writeBatchJournal(p.trashRoot, batch)
  } catch {
    throw new HostError('purge-failed', { batchId, reason: 'journal' })
  }

  // Projection cache is derived data: best-effort removal, never authoritative.
  let projcacheRemoved = 0
  for (const member of batch.members) {
    const id = member.sessionId
    const candidates = new Set([join(p.cacheDir, `${id}.json`)])
    if (member.dir.encoded !== id) candidates.add(join(p.cacheDir, `${member.dir.encoded}.json`))
    for (const file of candidates) {
      try {
        const info = await lstatMaybe(file)
        if (info === undefined || !info.isFile()) continue
        await unlink(file)
        projcacheRemoved += 1
      } catch {
        /* best effort */
      }
    }
  }

  try {
    await removeTreeSafe(batchDirPath(p.trashRoot, batchId))
  } catch {
    batch.state = 'purge-failed'
    try { await writeBatchJournal(p.trashRoot, batch) } catch { /* keep for retry */ }
    throw new HostError('purge-failed', { batchId })
  }
  return { batchId, purged: true, freedBytes, projcacheRemoved }
}

/**
 * Public purge op.
 * @param {any} service - service.
 * @param {any} req - `{batchId, confirm}`.
 * @returns {Promise<object>} purge value.
 */
async function purgeOp(service, req) {
  if (service.config.allowPermanentDelete !== true) throw new HostError('forbidden', { op: 'purge' })
  const batchId = req?.batchId
  if (typeof batchId !== 'string') throw new HostError('bad-request', { field: 'batchId' })
  if (!isValidBatchId(batchId)) throw new HostError('restore-not-found')
  if (req.confirm !== true) throw new HostError('bad-request', { field: 'confirm' })
  if (service.busy.batches.has(batchId) || service.busy.empty) throw new HostError('busy', { batchId })
  service.busy.batches.set(batchId, true)
  try {
    return await enqueueMutation(service, async () => {
      const result = await purgeOne(service, batchId)
      return {
        batchId: result.batchId,
        purged: true,
        freedBytes: result.freedBytes,
        projcacheRemoved: result.projcacheRemoved,
      }
    })
  } finally {
    service.busy.batches.delete(batchId)
  }
}

/**
 * Public empty op: permanently delete every listable (committed / conflict /
 * purge-failed) batch; malformed or incomplete batches are skipped with warnings.
 * @param {any} service - service.
 * @param {any} req - `{confirm}`.
 * @returns {Promise<object>} empty value.
 */
async function emptyOp(service, req) {
  if (service.config.allowPermanentDelete !== true) throw new HostError('forbidden', { op: 'empty' })
  if (req.confirm !== true) throw new HostError('bad-request', { field: 'confirm' })
  if (service.busy.empty || service.busy.batches.size > 0 || service.busy.sessions.size > 0) {
    throw new HostError('busy')
  }
  service.busy.empty = true
  try {
    return await enqueueMutation(service, async () => {
      const scanned = await scanBatches(service.paths.trashRoot)
      const warnings = []
      const failed = []
      let purgedBatches = 0
      let purgedSessions = 0
      let freedBytes = 0
      for (const entry of scanned) {
        if (entry.invalid || entry.batch === undefined) {
          warnings.push({ code: 'session-delete/skip-invalid-batch', batchId: entry.batchId })
          continue
        }
        if (!LISTABLE_STATES.includes(entry.batch.state)) {
          warnings.push({ code: 'session-delete/skip-batch-state', batchId: entry.batchId, state: entry.batch.state })
          continue
        }
        try {
          const result = await purgeOne(service, entry.batchId)
          purgedBatches += 1
          purgedSessions += entry.batch.members.length
          freedBytes += result.freedBytes
        } catch (error) {
          const wire = toWireError(error)
          failed.push({ batchId: entry.batchId, error: { code: wire.code, message: wire.message } })
        }
      }
      return { purgedBatches, purgedSessions, freedBytes, failed, warnings }
    })
  } finally {
    service.busy.empty = false
  }
}

// ---------------------------------------------------------------------------
// Cleanup / recovery / maintenance
// ---------------------------------------------------------------------------

/**
 * Remove archived/pinned ids that are neither stored nor live and not owned by
 * an incomplete or conflicting batch. Fail-closed: skips when the presence
 * listing fails or is empty, or when any journal is malformed.
 * @param {any} service - service.
 * @returns {Promise<{ ok: boolean, archived: number, pinned: number, failed: number }>} outcome.
 */
async function reconcileOrphansImpl(service) {
  const { ctx, paths: p } = service
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (registry === undefined || registry === null || persistence === undefined || persistence === null) {
    return { ok: false, archived: 0, pinned: 0, failed: 0 }
  }
  if (typeof persistence.list !== 'function' || typeof registry.list !== 'function') {
    return { ok: false, archived: 0, pinned: 0, failed: 0 }
  }
  const sets = readRegistrySets(service)
  if (sets.archived.size === 0 && sets.pinned.size === 0) return { ok: true, archived: 0, pinned: 0, failed: 0 }

  // Fail-closed presence check: an unreadable or empty listing proves nothing.
  let snapshots
  try {
    snapshots = await persistence.list()
  } catch {
    return { ok: false, archived: 0, pinned: 0, failed: 0 }
  }
  if (!Array.isArray(snapshots) || snapshots.length === 0) return { ok: true, archived: 0, pinned: 0, failed: 0 }
  const stored = new Set()
  for (const snapshot of snapshots) {
    const id = snapshot?.header?.id
    if (typeof id === 'string') stored.add(id)
  }
  // Protect members of incomplete/conflicting batches; skip entirely when any
  // journal is malformed because its member ids cannot be known.
  let scanned
  try {
    scanned = await scanBatches(p.trashRoot)
  } catch {
    return { ok: false, archived: 0, pinned: 0, failed: 0 }
  }
  const protectedIds = new Set()
  for (const entry of scanned) {
    if (entry.invalid) return { ok: false, archived: 0, pinned: 0, failed: 0 }
    if (entry.batch === undefined) continue
    if (PROTECTING_STATES.includes(entry.batch.state)) {
      for (const member of entry.batch.members) protectedIds.add(member.sessionId)
    }
  }
  let archivedCleaned = 0
  let pinnedCleaned = 0
  let failed = 0
  for (const id of [...sets.archived]) {
    if (stored.has(id) || protectedIds.has(id)) continue
    const state = readLiveState(ctx, id)
    if (state.live || state.error) continue
    try {
      await registry.unarchiveSession(id)
      archivedCleaned += 1
    } catch {
      failed += 1
    }
  }
  for (const id of [...sets.pinned]) {
    if (stored.has(id) || protectedIds.has(id)) continue
    const state = readLiveState(ctx, id)
    if (state.live || state.error) continue
    try {
      await registry.unpinSession(id)
      pinnedCleaned += 1
    } catch {
      failed += 1
    }
  }
  return { ok: true, archived: archivedCleaned, pinned: pinnedCleaned, failed }
}

/**
 * Run recovery, expiry purge and orphan reconciliation (queued).
 * @param {any} service - service.
 * @param {{ purgeExpired: boolean, recoverIncomplete: boolean, reconcileOrphans: boolean }} flags - work selection.
 * @returns {Promise<{ recovered: number, rollbacks: number, purged: number, failed: number, orphans: { archived: number, pinned: number } }>} summary.
 */
async function runCleanup(service, flags) {
  const { config, paths: p, log } = service
  let recoveredCount = 0
  let rollbacks = 0
  let purged = 0
  let failed = 0
  const orphans = { archived: 0, pinned: 0 }
  let scanned = []
  try {
    scanned = await scanBatches(p.trashRoot)
  } catch {
    return { recovered: 0, rollbacks: 0, purged: 0, failed: 1, orphans }
  }
  let hasInvalid = false
  for (const entry of scanned) {
    if (entry.invalid) hasInvalid = true
  }

  if (flags.recoverIncomplete) {
    for (const entry of scanned) {
      if (entry.invalid || entry.batch === undefined) continue
      const batch = entry.batch
      try {
        if (batch.state === 'preparing') {
          await rollbackPreparing(service, batch)
          rollbacks += 1
          recoveredCount += 1
        } else if (batch.state === 'staging' || batch.state === 'moved') {
          const rolled = await rollbackStaged(service, batch)
          if (rolled.ok) {
            rollbacks += 1
            recoveredCount += 1
          } else {
            failed += 1
          }
        } else if (batch.state === 'committing') {
          await commitBatch(service, batch, { livePolicy: config.livePolicy, fromRecovery: true })
          recoveredCount += 1
        } else if (batch.state === 'restoring') {
          try {
            await restoreBatch(service, batch.batchId, { fromRecovery: true })
            recoveredCount += 1
          } catch (error) {
            failed += 1
            if (errorCode(error) !== 'restore-conflict') log.warn(`could not finish restoring batch ${batch.batchId}`)
          }
        } else if (batch.state === 'purging') {
          try {
            await purgeOne(service, batch.batchId, { fromRecovery: true })
            recoveredCount += 1
          } catch {
            failed += 1
          }
        } else if (batch.state === 'restored') {
          try {
            await removeTreeSafe(batchDirPath(p.trashRoot, batch.batchId))
            recoveredCount += 1
          } catch {
            failed += 1
          }
        }
      } catch {
        failed += 1
        log.warn(`could not recover batch ${batch.batchId}`)
      }
    }
  }

  // `allowPermanentDelete:false` means nothing under the recycle bin is ever
  // permanently removed: expired batches wait until the user re-enables it
  // (manual purge/empty are refused in purgeOp/emptyOp as well).
  if (flags.purgeExpired && config.allowPermanentDelete === true) {
    const now = service.now()
    // Re-scan: a rolled-forward `committing` batch may now be committed.
    let after = []
    try {
      after = await scanBatches(p.trashRoot)
    } catch {
      after = []
    }
    for (const entry of after) {
      if (entry.invalid || entry.batch === undefined) continue
      const batch = entry.batch
      if (batch.state !== 'committed') continue
      if (!(Number.isFinite(batch.expiresAt) && batch.expiresAt <= now)) continue
      try {
        await purgeOne(service, batch.batchId)
        purged += 1
      } catch {
        failed += 1
        log.warn(`could not purge expired batch ${batch.batchId}`)
      }
    }
  }

  if (flags.reconcileOrphans && config.reconcileOrphans && !hasInvalid) {
    try {
      const result = await reconcileOrphansImpl(service)
      if (result.ok) {
        orphans.archived = result.archived
        orphans.pinned = result.pinned
        failed += result.failed
      }
    } catch {
      failed += 1
    }
  }
  return { recovered: recoveredCount, rollbacks, purged, failed, orphans }
}

/**
 * Public cleanup op.
 * @param {any} service - service.
 * @param {any} req - `{purgeExpired?, recoverIncomplete?, reconcileOrphans?}`.
 * @returns {Promise<object>} cleanup value.
 */
async function cleanupOp(service, req) {
  const flags = {
    purgeExpired: req?.purgeExpired === undefined ? true : req.purgeExpired,
    recoverIncomplete: req?.recoverIncomplete === undefined ? true : req.recoverIncomplete,
    reconcileOrphans: req?.reconcileOrphans === undefined ? service.config.reconcileOrphans : req.reconcileOrphans,
  }
  if (typeof flags.purgeExpired !== 'boolean') throw new HostError('bad-request', { field: 'purgeExpired' })
  if (typeof flags.recoverIncomplete !== 'boolean') throw new HostError('bad-request', { field: 'recoverIncomplete' })
  if (typeof flags.reconcileOrphans !== 'boolean') throw new HostError('bad-request', { field: 'reconcileOrphans' })
  return await enqueueMutation(service, () => runCleanup(service, flags))
}

/**
 * Run maintenance (startup / periodic). Startup honors `purgeOnStartup`;
 * periodic runs always purge expired batches.
 * @param {any} service - service.
 * @param {{ startup?: boolean }} [mode] - which invocation.
 * @returns {Promise<any>} cleanup summary or undefined when disposed.
 */
async function runMaintenance(service, mode = {}) {
  if (service.disposed) return undefined
  const startup = mode.startup === true
  return await enqueueMutation(service, async () => {
    if (service.disposed) return undefined
    return runCleanup(service, {
      purgeExpired: startup ? service.config.purgeOnStartup : true,
      recoverIncomplete: true,
      reconcileOrphans: service.config.reconcileOrphans,
    })
  })
}

/**
 * Schedule the post-startup cleanup and the periodic maintenance timer. Both
 * timers are unref'd; dispose() clears them.
 * @param {any} service - service.
 * @returns {void}
 */
function startMaintenance(service) {
  if (service.disposed) return
  if (service.timers.startup === undefined) {
    const startup = setTimeout(() => {
      service.timers.startup = undefined
      if (service.disposed) return
      runMaintenance(service, { startup: true }).catch(() => {})
    }, service.startupDelayMs)
    startup.unref?.()
    service.timers.startup = startup
  }
  if (service.timers.interval === undefined) {
    const intervalMs = Math.max(1, service.config.maintenanceIntervalMinutes) * 60_000
    const interval = setInterval(() => {
      if (service.disposed) return
      runMaintenance(service, { startup: false }).catch(() => {})
    }, intervalMs)
    interval.unref?.()
    service.timers.interval = interval
  }
}

/**
 * Stop timers and wait (bounded) for in-flight mutations to settle. The trash
 * directory and journals are deliberately left untouched.
 * @param {any} service - service.
 * @returns {Promise<void>} resolves when settled or after the bound.
 */
async function dispose(service) {
  if (service.disposed) return
  service.disposed = true
  if (service.timers.startup !== undefined) {
    clearTimeout(service.timers.startup)
    service.timers.startup = undefined
  }
  if (service.timers.interval !== undefined) {
    clearInterval(service.timers.interval)
    service.timers.interval = undefined
  }
  await waitForIdle(service, 5000)
}
