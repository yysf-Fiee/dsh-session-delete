/**
 * Host unit tests for the session-trash plugin (pure Node, no child processes,
 * no `node --test`). Every test builds a throwaway `DSH_HOME` under the OS temp
 * directory and a fake Cordis context; the real `~/.dsh` is never touched.
 *
 * Run: node test/host.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = resolve(HERE, '..')
const plugin = await import(pathToFileURL(join(PLUGIN_DIR, 'index.js')).href)
const { createService } = await import(pathToFileURL(join(PLUGIN_DIR, 'host/service.js')).href)
const { createFetchHandler } = await import(pathToFileURL(join(PLUGIN_DIR, 'host/routes.js')).href)
const { normalizeConfig, ConfigError } = await import(pathToFileURL(join(PLUGIN_DIR, 'host/config.js')).href)
const trashMod = await import(pathToFileURL(join(PLUGIN_DIR, 'host/trash.js')).href)
const { isValidSessionId, newBatchId } = await import(pathToFileURL(join(PLUGIN_DIR, 'host/paths.js')).href)
const { copyTreeVerified, removeTreeSafe } = await import(pathToFileURL(join(PLUGIN_DIR, 'host/fs-util.js')).href)

const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// Tiny test runner
// ---------------------------------------------------------------------------
let passed = 0
const failures = []
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`FAIL - ${name}`)
    console.error(error?.stack ?? error)
  }
}

// ---------------------------------------------------------------------------
// Fake Host world (temp DSH_HOME + fake Cordis services + real filesystem)
// ---------------------------------------------------------------------------
const worlds = []
async function makeWorld(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sd-host-'))
  const home = join(root, 'home')
  const sessionsRoot = join(home, 'sessions')
  const workspacePath = join(root, 'workspace')
  await mkdir(sessionsRoot, { recursive: true })
  await mkdir(workspacePath, { recursive: true })
  const clock = { value: Date.now() }
  const state = {
    sessions: new Map(), // id -> { snapshot, slug }
    liveSessions: new Map(), // id -> { session, detach }
    agents: new Map(), // id -> agent
    workspaces: [],
    archived: new Set(),
    pinned: new Set(),
    activity: new Map(),
    stops: [],
    cancels: [],
    removed: [],
    flushes: 0,
    logs: [],
    routes: new Map(),
    disposers: [],
    handles: new Set(),
    keepActivityOnStop: new Set(),
    failStop: new Set(),
    failFlush: false,
    stopDelayMs: 0,
    failList: false,
    listOverride: null,
    scheduleRows: null,
    sessionTitle: null,
    subagentsCatalog: null,
    emitted: [],
  }
  const services = {}

  function makeSessionHeader(id, { origin, parentSession, cwd = workspacePath, createdAt } = {}) {
    return {
      version: 4,
      id,
      createdAt: createdAt ?? clock.value,
      cwd,
      isSeeded: false,
      ...(origin === undefined ? {} : { origin }),
      ...(parentSession === undefined ? {} : { parentSession }),
    }
  }

  async function addSession(id, opts = {}) {
    const slug = opts.slug ?? '--test--'
    const dir = join(sessionsRoot, slug, id)
    await mkdir(dir, { recursive: true })
    const logName = opts.logName ?? 'session.v4.jsonl.zstd'
    const logPath = join(dir, logName)
    if (logName !== '') await writeFile(logPath, opts.content ?? 'stub-log')
    const snapshot = {
      header: opts.header ?? makeSessionHeader(id, opts),
      formatStatus: opts.formatStatus ?? 'current',
      revision: 'r1',
      eventCount: 1,
      sizeBytes: Buffer.byteLength(opts.content ?? 'stub-log'),
      location: { kind: 'jsonl', path: logPath },
    }
    state.sessions.set(id, { snapshot, slug, dir, logPath })
    return { dir, logPath, slug, snapshot }
  }

  function addWorkspace(id, title, sessionIds) {
    const registry = services.workspaceRegistry
    const record = {
      workspaceId: id,
      path: workspacePath,
      title,
      sessionIds: [...sessionIds],
      createdAt: new Date(clock.value).toISOString(),
      updatedAt: new Date(clock.value).toISOString(),
    }
    const ws = {
      record,
      get id() { return record.workspaceId },
      get path() { return record.path },
      get title() { return record.title },
      get sessionIds() {
        return record.sessionIds.filter(x => state.sessions.has(x) || state.agents.has(x) || state.liveSessions.has(x))
      },
      async detachSession(sessionId) {
        if (state.failDetach?.has(sessionId)) throw new Error('detach failed')
        record.sessionIds = record.sessionIds.filter(x => x !== sessionId)
      },
      async attachSession(sessionId) {
        if (!record.sessionIds.includes(sessionId)) record.sessionIds = [sessionId, ...record.sessionIds]
      },
      async insertSessionBefore(sessionId, beforeSessionId) {
        if (!record.sessionIds.includes(sessionId)) throw new Error('not accounted')
        if (beforeSessionId !== undefined && !record.sessionIds.includes(beforeSessionId)) throw new Error('anchor not accounted')
        if (beforeSessionId === sessionId) return
        const without = record.sessionIds.filter(x => x !== sessionId)
        const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId)
        record.sessionIds = [...without.slice(0, at), sessionId, ...without.slice(at)]
      },
    }
    state.workspaces.push(ws)
    void registry
    return ws
  }

  function addLive(id, opts = {}) {
    const header = opts.header ?? makeSessionHeader(id, opts)
    const agent = {
      id,
      status: opts.status ?? 'idle',
      cancel: async () => { state.cancels.push(id) },
      whenIdle: opts.whenIdle ?? (async () => {}),
      ...(opts.noScope ? {} : {
        scope: {
          dispose: async () => {
            if (opts.failDispose) throw new Error('dispose failed')
          },
        },
      }),
    }
    state.agents.set(id, agent)
    const entry = {
      id,
      session: { id, header },
      detach: () => { state.liveSessions.delete(id) },
    }
    state.liveSessions.set(id, entry)
    return { agent, entry }
  }

  function addHandle(id, opts = {}) {
    const handle = {
      id,
      closed: false,
      close: async () => {
        if (opts.failClose) throw new Error('close failed')
        handle.closed = true
        state.handles.delete(handle)
      },
    }
    state.handles.add(handle)
    return handle
  }

  function addSchedule(rows) {
    state.scheduleRows = rows.map(row => ({ ...row }))
  }

  // --- fake services ------------------------------------------------------
  services.sessionPersistence = {
    config: { root: sessionsRoot },
    tracker: { openHandles: state.handles },
    async stat(id) {
      if (state.statOverride?.has(id)) return state.statOverride.get(id)
      const record = state.sessions.get(id)
      if (record === undefined) return undefined
      const location = record.snapshot.location
      if (location?.path && !existsSync(dirname(location.path))) return undefined
      return record.snapshot
    },
    async list() {
      if (state.failList) throw new Error('list failed')
      if (typeof state.listOverride === 'function') return state.listOverride()
      const out = []
      for (const record of state.sessions.values()) {
        const location = record.snapshot.location
        if (location?.path && !existsSync(dirname(location.path))) continue
        out.push(record.snapshot)
      }
      return out
    },
    async flush() {},
    async open() { throw new Error('open not supported') },
  }

  services.sessions = {
    get: id => state.liveSessions.get(id),
    store: state.liveSessions,
    // Mirrors the private SessionStore.liveEntryFor reading `session.id`; callers
    // with the entry wrapper fall back to `store`.
    liveEntryFor: session => state.liveSessions.get(session?.id),
    async flush() {
      if (state.failFlush) throw new Error('flush failed')
      state.flushes += 1
    },
    list: () => [...state.liveSessions.values()],
  }

  services.agents = {
    get: id => state.agents.get(id),
    store: state.agents,
    detachEntered: (entry) => { if (entry?.id !== undefined) state.agents.delete(entry.id) },
    list: () => [...state.agents.values()],
  }

  services.workspaceRegistry = {
    known: id => state.sessions.has(id) || state.agents.has(id) || state.liveSessions.has(id),
    list: () => {
      if (state.failWorkspaceList) throw new Error('workspace list failed')
      return state.workspaces
    },
    get: id => state.workspaces.find(w => w.id === id),
    get archivedSessionIds() { return [...state.archived] },
    get pinnedSessionIds() { return [...state.pinned] },
    async archiveSession(id, options = {}) {
      if (state.archived.has(id)) return
      state.archived.add(id)
      state.pinned.delete(id)
      if (options.stopActivity === true) {
        state.stops.push(id)
        if (state.failStop.has(id)) throw new Error('stop failed')
      }
    },
    async unarchiveSession(id) { state.archived.delete(id) },
    async pinSession(id) {
      if (state.archived.has(id)) throw new Error('cannot pin archived')
      state.pinned.add(id)
    },
    async unpinSession(id) { state.pinned.delete(id) },
  }

  services.connection = {
    fetch: {
      register: (route) => {
        state.routes.set(route.path, route)
        return () => { state.routes.delete(route.path) }
      },
    },
  }

  function getService(name) {
    if (name === 'schedule') return state.scheduleRows === null ? undefined : scheduleService
    if (name === 'sessionTitle') return state.sessionTitle ? { get: state.sessionTitle } : undefined
    if (name === 'subagents') return state.subagentsCatalog === null ? undefined : {
      listDescendants: async () => state.subagentsCatalog,
    }
    return services[name]
  }

  const scheduleService = {
    async catalog() {
      if (state.failCatalog) throw new Error('catalog failed')
      return state.scheduleRows.map(row => ({ id: row.id, title: row.title, status: row.status, target: row.target, involvedSessionIds: row.target?.sessionId ? [row.target.sessionId] : [] }))
    },
    async edit(request) {
      if (state.failEdit) throw new Error('edit failed')
      if (request.action !== 'delete') return { id: request.id, code: 'bad-request' }
      const index = state.scheduleRows.findIndex(row => row.id === request.id)
      if (index < 0) return { id: request.id, code: 'schedule_not_found' }
      state.scheduleRows.splice(index, 1)
      return { id: request.id, deleted: true }
    },
  }

  const ctx = {
    logger: {
      info: message => state.logs.push(String(message)),
      warn: message => state.logs.push(String(message)),
      debug: message => state.logs.push(String(message)),
      error: message => state.logs.push(String(message)),
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') state.disposers.push(dispose)
      return () => {}
    },
    get: getService,
    emit: (name, ...args) => {
      if (state.failEmit) throw new Error('emit failed')
      state.emitted.push([name, ...args])
      if (name === 'api-session/removed') state.removed.push(args[0])
    },
    waterfall: async (name, request, fallback) => {
      if (name === 'workspace/session-activity') {
        if (state.activityFail) throw new Error('activity provider failed')
        const list = state.activity.get(request.sessionId)
        return Array.isArray(list) ? list : fallback()
      }
      return fallback()
    },
    parallel: async (name, request) => {
      if (name !== 'workspace/session-stop') return
      state.stops.push(request.sessionId)
      if (state.stopDelayMs > 0) await sleep(state.stopDelayMs)
      if (state.failStop.has(request.sessionId)) throw new Error('stop failed')
      // The real schedule provider removes active tasks targeting the session.
      if (state.scheduleRows !== null) {
        state.scheduleRows = state.scheduleRows.filter(row => !(row.status === 'active' && row.target?.sessionId === request.sessionId))
      }
      // The fake stop hook clears the session's activity unless it is pinned.
      if (!state.keepActivityOnStop.has(request.sessionId) && state.activity.get(request.sessionId)?.length) {
        state.activity.set(request.sessionId, [])
      }
    },
    connection: services.connection,
    ...services,
  }

  function makeService(config = {}, serviceOptions = {}) {
    return createService(ctx, config, { env: { DSH_HOME: home }, now: () => clock.value, ...serviceOptions })
  }

  const world = {
    root, home, sessionsRoot, workspacePath, clock, state, ctx, services,
    trashRoot: join(home, 'data', 'session-delete', 'trash'),
    cacheDir: join(home, 'storages', 'session_projcache', 'sessions'),
    makeSessionHeader,
    addSession,
    addWorkspace,
    addLive,
    addHandle,
    addSchedule,
    makeService,
    service: null,
    async cleanup() {
      try { if (world.service) await world.service.dispose() } catch {}
      for (const dispose of state.disposers) { try { await dispose() } catch {} }
      // Node's recursive rm can answer ENOTEMPTY for a Windows junction; strip
      // links first (rmdir removes a junction without touching its target),
      // then remove the remaining tree.
      try {
        const stack = [root]
        while (stack.length > 0) {
          const current = stack.pop()
          let entries
          try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
          for (const entry of entries) {
            const full = join(current, entry.name)
            if (entry.isSymbolicLink()) {
              try { await rmdir(full) } catch { try { await unlink(full) } catch { /* ignore */ } }
            } else if (entry.isDirectory()) {
              stack.push(full)
            }
          }
        }
      } catch { /* best effort */ }
      await rm(root, { recursive: true, force: true })
    },
    batchDir(batchId) { return join(world.trashRoot, batchId) },
    batchJson(batchId) { return join(world.trashRoot, batchId, 'batch.json') },
    async readBatch(batchId) {
      return JSON.parse(await readFile(world.batchJson(batchId), 'utf8'))
    },
    async call(body, opts = {}) {
      if (world.service === null) world.service = makeService(opts.config ?? {})
      const handler = createFetchHandler(world.service)
      const headers = { 'content-type': 'application/json' }
      if (opts.ndjson) headers.accept = 'application/x-ndjson'
      const request = new Request('http://local.test/api/session-delete', {
        method: 'POST',
        headers,
        body: opts.rawBody ?? JSON.stringify(body),
        signal: opts.signal,
      })
      const response = await handler(request)
      if (opts.ndjson) {
        const text = await response.text()
        const contentType = response.headers.get('content-type') ?? ''
        if (!contentType.includes('application/x-ndjson')) {
          // Invalid envelopes are answered with a plain JSON error, never a stream.
          return { status: response.status, envelope: JSON.parse(text), headers: response.headers }
        }
        const lines = text.split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line))
        return { status: response.status, lines, headers: response.headers }
      }
      const text = await response.text()
      return { status: response.status, envelope: JSON.parse(text) }
    },
  }
  worlds.push(world)
  return world
}

async function disposeAllWorlds() {
  for (const world of worlds.splice(0)) {
    await world.cleanup()
  }
}

/** Create a stored session + optional workspace membership, returning the key facts. */
async function seed(world, id, opts = {}) {
  const stored = await world.addSession(id, opts)
  return stored
}

async function batchDirs(world) {
  try {
    const entries = await readdir(world.trashRoot, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

// ===========================================================================
// 1. Config normalization and safety
// ===========================================================================
await test('config: defaults, clamping, enum fallback, unsafe trashRoot fails closed', async () => {
  const world = await makeWorld()
  try {
    const normalized = normalizeConfig({}, { env: { DSH_HOME: world.home }, sessionsRoot: world.sessionsRoot })
    assert.equal(normalized.config.retentionDays, 7)
    assert.equal(normalized.config.livePolicy, 'auto')
    assert.equal(normalized.config.stopTimeoutMs, 15000)
    assert.equal(normalized.config.maxBatchItems, 100)
    assert.equal(normalized.config.maintenanceIntervalMinutes, 60)
    assert.equal(normalized.config.cleanScheduleTasks, 'all-targeting')
    assert.equal(normalized.config.allowPermanentDelete, true)
    assert.equal(normalized.paths.trashRoot, join(world.home, 'data', 'session-delete', 'trash'))
    assert.equal(normalized.paths.sessionsRoot, world.sessionsRoot)
    assert.equal(normalized.paths.cacheDir, join(world.home, 'storages', 'session_projcache', 'sessions'))

    const clamped = normalizeConfig({
      retentionDays: 0,
      stopTimeoutMs: 99_999_999,
      maxBatchItems: 3.9,
      maintenanceIntervalMinutes: -5,
      livePolicy: 'nope',
      cleanScheduleTasks: 'sometimes',
      purgeOnStartup: 'yes',
      stopTimeoutPolicy: 'proceed',
      unknownKey: true,
    }, { env: { DSH_HOME: world.home }, sessionsRoot: world.sessionsRoot })
    assert.equal(clamped.config.retentionDays, 1)
    assert.equal(clamped.config.stopTimeoutMs, 120000)
    assert.equal(clamped.config.maxBatchItems, 3)
    assert.equal(clamped.config.maintenanceIntervalMinutes, 1)
    assert.equal(clamped.config.livePolicy, 'auto')
    assert.equal(clamped.config.cleanScheduleTasks, 'all-targeting')
    assert.equal(clamped.config.purgeOnStartup, true)
    assert.equal(clamped.config.stopTimeoutPolicy, 'abort')
    assert.ok(clamped.warnings.length >= 5, 'invalid scalars should warn')
    assert.equal('unknownKey' in clamped.config, false)

    assert.throws(() => normalizeConfig({ trashRoot: 'relative/trash' }, {
      env: { DSH_HOME: world.home }, sessionsRoot: world.sessionsRoot,
    }), ConfigError)
    assert.throws(() => normalizeConfig({ trashRoot: join(world.sessionsRoot, 'trash') }, {
      env: { DSH_HOME: world.home }, sessionsRoot: world.sessionsRoot,
    }), ConfigError)
    assert.throws(() => normalizeConfig({ trashRoot: world.sessionsRoot }, {
      env: { DSH_HOME: world.home }, sessionsRoot: world.sessionsRoot,
    }), ConfigError)

    // A custom absolute trash root outside the sessions root is accepted.
    const custom = join(world.root, 'custom-trash')
    const customNorm = normalizeConfig({ trashRoot: custom }, {
      env: { DSH_HOME: world.home }, sessionsRoot: world.sessionsRoot,
    })
    assert.equal(customNorm.config.trashRoot, custom)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 2. plan
// ===========================================================================
await test('plan: idle session with subagent/side/rewind/fork boundaries, workspace, policy', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-root')
    await seed(world, 'session-sub', { origin: 'subagent', parentSession: 'session-root' })
    await seed(world, 'session-grand', { origin: 'subagent', parentSession: 'session-sub' })
    await seed(world, 'session-side', { origin: 'side', parentSession: 'session-root' })
    await seed(world, 'session-rewind', { origin: 'rewind', parentSession: 'session-root' })
    // Ordinary fork: historical forks may keep parentSession but never origin=subagent.
    await seed(world, 'session-fork', { parentSession: 'session-root' })
    await seed(world, 'session-other')
    const ws = world.addWorkspace('ws-1', 'Test workspace', ['session-other', 'session-root', 'session-fork'])
    world.state.pinned.add('session-root')

    const { status, envelope } = await world.call({ op: 'plan', sessionId: 'session-root', displayTitle: 'My session' })
    assert.equal(status, 200)
    assert.equal(envelope.ok, true)
    const v = envelope.value
    assert.equal(v.sessionId, 'session-root')
    assert.equal(v.title, 'My session')
    assert.deepEqual(v.workspace, { workspaceId: 'ws-1', title: 'Test workspace' })
    assert.equal(v.live, false)
    assert.equal(v.running, false)
    assert.equal(v.canDelete, true)
    assert.deepEqual(v.blockers, [])
    assert.equal(v.retentionDays, 7)
    assert.deepEqual(v.policy, { livePolicy: 'auto', stopTimeoutMs: 15000 })
    assert.deepEqual(v.subagents.items.map(x => x.sessionId).sort(), ['session-grand', 'session-sub'])
    assert.equal(v.subagents.count, 2)
    assert.deepEqual(v.subagents.items.map(x => x.running), [false, false].sort())
    assert.equal(v.subagents.items.every(x => typeof x.title === 'string' && x.title.length > 0), true)
    assert.deepEqual(v.schedules, { activeCount: 0, otherCount: 0 })
    assert.equal(ws.record.sessionIds.includes('session-root'), true)

    // Title falls back to a short id for long ids.
    const longId = 'session-1234567890-abcdef'
    await seed(world, longId)
    const noTitle = await world.call({ op: 'plan', sessionId: longId })
    assert.equal(noTitle.envelope.ok, true)
    assert.equal(noTitle.envelope.value.title, 'session-\u2026')
    assert.ok(noTitle.envelope.value.title.length < longId.length)

    // A subagent root cannot be deleted on its own.
    const subPlan = await world.call({ op: 'plan', sessionId: 'session-sub' })
    assert.equal(subPlan.envelope.ok, true)
    assert.equal(subPlan.envelope.value.canDelete, false)
    assert.equal(subPlan.envelope.value.blockers[0].code, 'session-delete/subagent-not-root')

    // Side/rewind/fork roots are ordinary sessions and can be deleted.
    for (const id of ['session-side', 'session-rewind', 'session-fork']) {
      const res = await world.call({ op: 'plan', sessionId: id })
      assert.equal(res.envelope.ok, true, id)
      assert.equal(res.envelope.value.canDelete, true, id)
      assert.equal(res.envelope.value.subagents.count, 0, id)
    }

    // Errors: not found and invalid ids.
    const missing = await world.call({ op: 'plan', sessionId: 'session-missing' })
    assert.equal(missing.status, 200)
    assert.equal(missing.envelope.ok, false)
    assert.equal(missing.envelope.error.code, 'session-delete/not-found')
    for (const bad of ['../evil', 'a/b', 'a\\b', 'CON', 'abc.', '.', '..', '', 'x'.repeat(201), 'has space']) {
      const res = await world.call({ op: 'plan', sessionId: bad })
      assert.equal(res.status, 200, `status for ${JSON.stringify(bad)}`)
      assert.equal(res.envelope.ok, false, `ok for ${JSON.stringify(bad)}`)
      assert.equal(res.envelope.error.code, 'session-delete/invalid-session-id', `code for ${JSON.stringify(bad)}`)
    }
    assert.equal(isValidSessionId('session-123'), true)
    assert.equal(isValidSessionId('CON'), false)
    assert.equal(isValidSessionId('nul.txt'), false)
  } finally {
    await world.cleanup()
  }
})

await test('plan: running activity, fail-closed activity errors, schedules, refuse blocker', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-run')
    world.state.activity.set('session-run', [{ kind: 'turn', items: [{ id: 'turn-1', label: 'Turn' }] }])
    world.addSchedule([
      { id: 'sch-1', title: 'remind one', status: 'active', target: { kind: 'session', sessionId: 'session-run' } },
      { id: 'sch-2', title: 'remind two', status: 'paused', target: { kind: 'session', sessionId: 'session-run' } },
      { id: 'sch-3', title: 'other', status: 'active', target: { kind: 'session', sessionId: 'session-other' } },
    ])
    world.service = world.makeService({})
    const running = await world.call({ op: 'plan', sessionId: 'session-run' })
    assert.equal(running.envelope.value.running, true)
    assert.equal(running.envelope.value.activity[0].kind, 'turn')
    assert.deepEqual(running.envelope.value.schedules, { activeCount: 1, otherCount: 1 })
    assert.equal(running.envelope.value.canDelete, true)
    assert.equal(running.envelope.value.warnings.some(w => w.code === 'session-delete/schedule-will-remove' && w.count === 2), true)

    // A throwing activity provider is fail-closed: running=true, still a warning.
    world.state.activityFail = true
    const unreadable = await world.call({ op: 'plan', sessionId: 'session-run' })
    assert.equal(unreadable.envelope.ok, true)
    assert.equal(unreadable.envelope.value.running, true)
    assert.equal(unreadable.envelope.value.warnings.some(w => w.code === 'session-delete/activity-unreadable'), true)
    world.state.activityFail = false

    // refuse policy: a live or running session is blocked in plan.
    const world2 = await makeWorld()
    try {
      await seed(world2, 'session-live')
      world2.addLive('session-live')
      world2.service = world2.makeService({ livePolicy: 'refuse' })
      const blocked = await world2.call({ op: 'plan', sessionId: 'session-live' })
      assert.equal(blocked.envelope.value.canDelete, false)
      assert.equal(blocked.envelope.value.blockers[0].code, 'session-delete/live-session')
      assert.deepEqual(blocked.envelope.value.policy, { livePolicy: 'refuse', stopTimeoutMs: 15000 })
    } finally {
      await world2.cleanup()
    }
  } finally {
    await world.cleanup()
  }
})

await test('plan/delete: subagent catalog union covers a listing gap; diagnostics warn; total failure is fail-closed', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-root')
    await seed(world, 'session-cat', { origin: 'subagent', parentSession: 'session-root' })
    const rootRecord = world.state.sessions.get('session-root')
    // Simulate a stored listing that hides the child branch; the subagent
    // catalog still names it plus one unreadable diagnostic branch.
    world.state.listOverride = () => [rootRecord.snapshot]
    world.state.subagentsCatalog = [
      { kind: 'child', id: 'session-cat', parentId: 'session-root', depth: 1, mode: 'one-shot', activity: 'inactive', hasChildren: false },
      { kind: 'diagnostic', id: 'session-bad', parentId: 'session-root', depth: 1, reason: 'corrupt' },
    ]
    world.service = world.makeService({})
    const plan = await world.call({ op: 'plan', sessionId: 'session-root' })
    assert.equal(plan.envelope.ok, true, JSON.stringify(plan.envelope))
    assert.deepEqual(plan.envelope.value.subagents.items.map(x => x.sessionId), ['session-cat'])
    assert.equal(plan.envelope.value.subagents.count, 1)
    assert.equal(plan.envelope.value.warnings.some(w => w.code === 'session-delete/subagent-diagnostics' && w.count === 1), true)

    const del = await world.call({ op: 'delete', sessionId: 'session-root' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    assert.deepEqual([...del.envelope.value.deleted].sort(), ['session-cat', 'session-root'])
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-cat')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-root')), false)
  } finally {
    await world.cleanup()
  }

  // Listing fails and no subagent catalog is available: fail closed, nothing moves.
  const world2 = await makeWorld()
  try {
    await seed(world2, 'session-root2')
    world2.state.failList = true
    world2.service = world2.makeService({})
    const res = await world2.call({ op: 'delete', sessionId: 'session-root2' })
    assert.equal(res.envelope.ok, false)
    assert.equal(res.envelope.error.code, 'session-delete/unreadable-log')
    assert.equal(existsSync(join(world2.sessionsRoot, '--test--', 'session-root2')), true)
    assert.deepEqual(await batchDirs(world2), [])
  } finally {
    await world2.cleanup()
  }
})

// ===========================================================================
// 3. Delete success + batch journal + listTrash
// ===========================================================================
await test('delete: moves root + subagent descendants only, commits journal and bookkeeping', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-s1', { content: 'root-log' })
    await seed(world, 'session-s2', { origin: 'subagent', parentSession: 'session-s1', content: 'sub' })
    await seed(world, 'session-s3', { origin: 'subagent', parentSession: 'session-s2', content: 'grand' })
    await seed(world, 'session-side', { origin: 'side', parentSession: 'session-s1' })
    await seed(world, 'session-fork', { parentSession: 'session-s1' })
    await seed(world, 'session-keep')
    const ws = world.addWorkspace('ws-1', 'My workspace', ['session-keep', 'session-s1', 'session-side', 'session-fork'])
    world.state.pinned.add('session-s1')
    world.state.archived.add('session-keep')
    world.service = world.makeService({})

    const { status, envelope } = await world.call({
      op: 'delete', sessionId: 'session-s1', displayTitle: 'My session', requestId: 'req-001',
    })
    assert.equal(status, 200)
    assert.equal(envelope.ok, true, JSON.stringify(envelope))
    const v = envelope.value
    assert.match(v.batchId, /^b_\d{8}-\d{6}_[a-f0-9]{6}$/)
    assert.equal(v.sessionId, 'session-s1')
    assert.equal(v.expiresAt > world.clock.value, true)
    assert.deepEqual([...v.deleted].sort(), ['session-s1', 'session-s2', 'session-s3'])
    assert.deepEqual([...v.subagents].sort(), ['session-s2', 'session-s3'])
    assert.equal(v.stopped, false, 'idle delete did not stop any work')
    assert.equal(v.memoryResident, false)
    assert.deepEqual(v.filesRemaining, [])
    assert.deepEqual(v.scheduleRemoved, [])

    // Files: root + subagent descendants are in trash; side/fork/keep remain.
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-s1')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-s2')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-s3')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-side')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-fork')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-keep')), true)
    const trashedRoot = join(world.batchDir(v.batchId), 'sessions', '--test--')
    assert.equal(await readFile(join(trashedRoot, 'session-s1', 'session.v4.jsonl.zstd'), 'utf8'), 'root-log')
    assert.equal(await readFile(join(trashedRoot, 'session-s3', 'session.v4.jsonl.zstd'), 'utf8'), 'grand')

    // Journal.
    const batch = await world.readBatch(v.batchId)
    assert.equal(batch.schema, 1)
    assert.equal(batch.state, 'committed')
    assert.equal(batch.batchId, v.batchId)
    assert.equal(batch.rootSessionId, 'session-s1')
    assert.equal(batch.title, 'My session')
    assert.equal(batch.requestId, 'req-001')
    assert.equal(batch.retentionDays, 7)
    assert.equal(batch.committedAt, batch.deletedAt)
    assert.equal(batch.expiresAt, batch.committedAt + 7 * 86400_000)
    assert.deepEqual(batch.counts, { members: 3, subagents: 2, bytes: batch.counts.bytes })
    assert.equal(batch.members.length, 3)
    assert.deepEqual(batch.members.map(m => [m.sessionId, m.role, m.order]), [
      ['session-s1', 'root', 0],
      ['session-s2', 'subagent', 1],
      ['session-s3', 'subagent', 2],
    ])
    assert.deepEqual(batch.members[0].workspace, {
      workspaceId: 'ws-1', workspaceTitle: 'My workspace', nextSessionId: 'session-side',
    })
    assert.deepEqual(batch.members[0].prior, { archived: false, pinned: true })
    assert.equal(batch.members[1].prior.pinned, false)
    assert.equal(batch.members[0].header.id, 'session-s1')
    assert.equal(batch.members[1].header.origin, 'subagent')
    assert.equal(batch.members[0].dir.state, 'moved')
    assert.equal(batch.members[0].dir.slug, '--test--')
    assert.equal(JSON.stringify(batch).includes(world.home), false, 'journal must not store absolute home paths')

    // Workspace bookkeeping, pin/archive flags, notifications.
    assert.equal(ws.record.sessionIds.includes('session-s1'), false)
    assert.equal(ws.record.sessionIds.includes('session-keep'), true)
    assert.equal(ws.record.sessionIds.includes('session-side'), true)
    assert.equal(world.state.pinned.has('session-s1'), false)
    assert.equal(world.state.archived.has('session-s1'), false, 'temporary archive cleared at commit')
    assert.equal(world.state.archived.has('session-keep'), true, 'other archive untouched')
    assert.deepEqual([...world.state.removed].sort(), ['session-s1', 'session-s2', 'session-s3'])

    // listTrash view: sorted, safe, counts.
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.status, 200)
    assert.equal(listed.envelope.ok, true)
    assert.equal(listed.envelope.value.total, 1)
    assert.equal(listed.envelope.value.retentionDays, 7)
    const view = listed.envelope.value.batches[0]
    assert.equal(view.batchId, v.batchId)
    assert.equal(view.title, 'My session')
    assert.equal(view.workspaceId, 'ws-1')
    assert.equal(view.workspaceTitle, 'My workspace')
    assert.equal(view.sessionCount, 3)
    assert.equal(view.subagentCount, 2)
    assert.equal(view.bytes > 0, true)
    assert.equal(view.invalid, false)
    assert.deepEqual(view.warnings, [])
    assert.equal(view.expiresAt, v.expiresAt)
    assert.equal(JSON.stringify(listed.envelope).includes(world.home), false, 'no home path leaks')
    assert.equal(JSON.stringify(listed.envelope).includes(world.sessionsRoot), false, 'no sessions path leaks')
  } finally {
    await world.cleanup()
  }
})

await test('delete: includeSubagents=false, stopActivity=false and subagent roots are refused', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-root')
    await seed(world, 'session-child', { origin: 'subagent', parentSession: 'session-root' })
    await seed(world, 'session-other')
    world.state.activity.set('session-root', [{ kind: 'turn' }])
    world.service = world.makeService({})

    const noCascade = await world.call({ op: 'delete', sessionId: 'session-root', includeSubagents: false })
    assert.equal(noCascade.envelope.ok, false)
    assert.equal(noCascade.envelope.error.code, 'session-delete/subagent-cascade-required')
    assert.equal(noCascade.envelope.error.details.count, 1)

    const noStop = await world.call({ op: 'delete', sessionId: 'session-root', stopActivity: false })
    assert.equal(noStop.envelope.ok, false)
    assert.equal(noStop.envelope.error.code, 'session-delete/active-work')

    const subRoot = await world.call({ op: 'delete', sessionId: 'session-child' })
    assert.equal(subRoot.envelope.ok, false)
    assert.equal(subRoot.envelope.error.code, 'session-delete/subagent-not-root')

    const badFlag = await world.call({ op: 'delete', sessionId: 'session-root', stopActivity: 'no' })
    assert.equal(badFlag.envelope.ok, false)
    assert.equal(badFlag.envelope.error.code, 'session-delete/bad-request')
    const badRequestId = await world.call({ op: 'delete', sessionId: 'session-root', requestId: 'has space' })
    assert.equal(badRequestId.envelope.error.code, 'session-delete/bad-request')

    // Nothing moved, no batch created, no archive/pin side effects.
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-root')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-child')), true)
    assert.deepEqual(await batchDirs(world), [])
    assert.deepEqual(world.state.archived.size, 0)
    assert.equal(world.state.stops.length, 0)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 4. Running work: stop first, timeout rollback
// ===========================================================================
await test('delete: running work is stopped before any file moves', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-run')
    world.addWorkspace('ws-run', 'Run', ['session-run'])
    world.state.activity.set('session-run', [{ kind: 'turn', items: [{ id: 'turn-1', label: 'Turn' }] }])
    world.service = world.makeService({ stopTimeoutMs: 1000 })
    world.state.stops.length = 0

    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-run' })
    assert.equal(envelope.ok, true, JSON.stringify(envelope))
    assert.equal(envelope.value.stopped, true, 'running work was stopped')
    assert.equal(world.state.stops.includes('session-run'), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-run')), false)
    assert.equal(world.state.archived.has('session-run'), false)
    assert.deepEqual(world.state.removed, ['session-run'])
  } finally {
    await world.cleanup()
  }
})

await test('delete: stop timeout aborts with zero file moves and restores archive/pin', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-stuck')
    const ws = world.addWorkspace('ws-stuck', 'Stuck', ['session-stuck'])
    world.state.pinned.add('session-stuck')
    // Stop never clears this activity -> timeout.
    world.state.activity.set('session-stuck', [{ kind: 'turn', items: [] }])
    world.state.keepActivityOnStop.add('session-stuck')
    world.service = world.makeService({ stopTimeoutMs: 1000 })

    const started = Date.now()
    const { status, envelope } = await world.call({ op: 'delete', sessionId: 'session-stuck' })
    const elapsed = Date.now() - started
    assert.equal(status, 200)
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'session-delete/stop-timeout')
    assert.equal(envelope.error.details.timeoutMs, 1000)
    assert.equal(envelope.error.details.sessionId, 'session-stuck')
    assert.equal(elapsed >= 900, true, 'honored the stop timeout')
    // One file moves: directory intact, nothing in the trash.
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-stuck')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-stuck', 'session.v4.jsonl.zstd')), true)
    assert.deepEqual(await batchDirs(world), [])
    // Bookkeeping rolled back: membership kept, pin restored, temporary archive cleared.
    assert.equal(ws.record.sessionIds.includes('session-stuck'), true)
    assert.equal(world.state.pinned.has('session-stuck'), true)
    assert.equal(world.state.archived.has('session-stuck'), false)
    assert.deepEqual(world.state.removed, [])
    assert.equal(JSON.stringify(envelope).includes(world.home), false)
    assert.equal(JSON.stringify(envelope).includes(world.sessionsRoot), false)
  } finally {
    await world.cleanup()
  }
})

await test('delete: stop timeout on a subagent member resets a formerly archived root', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-root')
    await seed(world, 'session-child', { origin: 'subagent', parentSession: 'session-root' })
    world.state.archived.add('session-root')
    world.state.activity.set('session-child', [{ kind: 'turn' }])
    world.state.keepActivityOnStop.add('session-child')
    world.service = world.makeService({ stopTimeoutMs: 1000 })
    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-root' })
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'session-delete/stop-timeout')
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-root')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-child')), true)
    assert.equal(world.state.archived.has('session-root'), true, 'prior archived state kept')
    assert.deepEqual(await batchDirs(world), [])
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 5. Live sessions: auto release, refusal, archive-and-delete
// ===========================================================================
await test('delete: livePolicy auto releases agent + session + open handles, then deletes', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-live')
    world.addWorkspace('ws-live', 'Live', ['session-live'])
    world.addLive('session-live')
    const handle = world.addHandle('session-live')
    world.addHandle('session-other')
    world.service = world.makeService({ livePolicy: 'auto', stopTimeoutMs: 1000 })

    const plan = await world.call({ op: 'plan', sessionId: 'session-live' })
    assert.equal(plan.envelope.value.live, true)
    assert.equal(plan.envelope.value.canDelete, true, 'auto policy probes release capability')

    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-live' })
    assert.equal(envelope.ok, true, JSON.stringify(envelope))
    assert.equal(envelope.value.memoryResident, false)
    assert.equal(world.state.agents.has('session-live'), false, 'agent detached')
    assert.equal(world.state.liveSessions.has('session-live'), false, 'session detached')
    assert.equal(handle.closed, true, 'open handle closed')
    assert.equal(world.state.handles.size, 1, 'unrelated handle untouched')
    assert.equal(world.state.cancels.includes('session-live'), true, 'agent cancelled with disposed')
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-live')), false)
    assert.equal(world.state.cancels.includes('session-other'), false)
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.value.total, 1)
    assert.equal(listed.envelope.value.batches[0].title.startsWith('session-'), true)
  } finally {
    await world.cleanup()
  }
})

await test('delete: auto release failure aborts and rolls back; unsupported release refused before stop', async () => {
  // (a) scope.dispose throws -> release-failed, files untouched, flags restored.
  const world = await makeWorld()
  try {
    await seed(world, 'session-live')
    world.addWorkspace('ws-live', 'Live', ['session-live'])
    world.state.pinned.add('session-live')
    world.addLive('session-live', { failDispose: true })
    world.service = world.makeService({ livePolicy: 'auto', stopTimeoutMs: 1000 })
    const started = Date.now()
    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-live' })
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'session-delete/release-failed')
    assert.equal(envelope.error.details.sessionId, 'session-live')
    assert.equal(Date.now() - started < 900, true, 'does not wait for the stop timeout')
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-live')), true)
    assert.equal(world.state.agents.has('session-live'), true)
    assert.equal(world.state.liveSessions.has('session-live'), true)
    assert.equal(world.state.pinned.has('session-live'), true, 'prior pin restored')
    assert.equal(world.state.archived.has('session-live'), false, 'temporary archive cleared')
    assert.equal(world.state.workspaces[0].record.sessionIds.includes('session-live'), true)
    assert.deepEqual(await batchDirs(world), [])
    assert.deepEqual(world.state.removed, [])
  } finally {
    await world.cleanup()
  }

  // (b) live agent without scope.dispose -> unsupported; plan blocks; no stop/archive attempted.
  const world2 = await makeWorld()
  try {
    await seed(world2, 'session-noscope')
    world2.addLive('session-noscope', { noScope: true })
    world2.service = world2.makeService({ livePolicy: 'auto', stopTimeoutMs: 1000 })
    const plan = await world2.call({ op: 'plan', sessionId: 'session-noscope' })
    assert.equal(plan.envelope.value.canDelete, false)
    assert.equal(plan.envelope.value.blockers[0].code, 'session-delete/release-unsupported')
    const { envelope } = await world2.call({ op: 'delete', sessionId: 'session-noscope' })
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'session-delete/release-unsupported')
    assert.equal(existsSync(join(world2.sessionsRoot, '--test--', 'session-noscope')), true)
    assert.deepEqual(world2.state.archived.size, 0)
    assert.equal(world2.state.stops.length, 0, 'no work cancelled when release is unsupported')
    assert.equal(world2.state.agents.has('session-noscope'), true)
    assert.deepEqual(await batchDirs(world2), [])
  } finally {
    await world2.cleanup()
  }
})

await test('delete: livePolicy refuse rejects resident session; nothing stopped or moved', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-live')
    world.addWorkspace('ws-live', 'Live', ['session-live'])
    world.addLive('session-live')
    world.service = world.makeService({ livePolicy: 'refuse' })
    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-live' })
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'session-delete/live-session')
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-live')), true)
    assert.equal(world.state.stops.length, 0)
    assert.equal(world.state.agents.has('session-live'), true)
    assert.equal(world.state.workspaces[0].record.sessionIds.includes('session-live'), true)
    assert.deepEqual(await batchDirs(world), [])
  } finally {
    await world.cleanup()
  }
})

await test('delete: livePolicy archive-and-delete keeps archive bit and reports memoryResident', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-ghost')
    world.addWorkspace('ws-ghost', 'Ghost', ['session-ghost'])
    world.addLive('session-ghost')
    world.service = world.makeService({ livePolicy: 'archive-and-delete', stopTimeoutMs: 1000 })

    const plan = await world.call({ op: 'plan', sessionId: 'session-ghost' })
    assert.equal(plan.envelope.value.canDelete, true)

    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-ghost' })
    assert.equal(envelope.ok, true, JSON.stringify(envelope))
    assert.equal(envelope.value.memoryResident, true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-ghost')), false)
    assert.equal(world.state.agents.has('session-ghost'), true, 'memory copy intentionally kept')
    assert.equal(world.state.archived.has('session-ghost'), true, 'archive bit kept to hide the ghost row')
    assert.equal(world.state.workspaces[0].record.sessionIds.includes('session-ghost'), false)
    assert.deepEqual(world.state.removed, ['session-ghost'])
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.value.total, 1)

    // A batch whose session is still resident cannot be restored (conflict).
    const batchId = envelope.value.batchId
    const restore = await world.call({ op: 'restore', batchId })
    assert.equal(restore.envelope.ok, false)
    assert.equal(restore.envelope.error.code, 'session-delete/restore-conflict')
    assert.deepEqual(restore.envelope.error.details.conflictingSessionIds, ['session-ghost'])
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-ghost')), false)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 6. Unmaterialized live sessions
// ===========================================================================
await test('delete: unmaterialized live session yields batchId:null and cleans bookkeeping', async () => {
  const world = await makeWorld()
  try {
    world.addWorkspace('ws-blank', 'Blank', ['session-blank'])
    world.addLive('session-blank')
    world.state.pinned.add('session-blank')
    world.service = world.makeService({ livePolicy: 'auto', stopTimeoutMs: 1000 })

    const plan = await world.call({ op: 'plan', sessionId: 'session-blank' })
    assert.equal(plan.envelope.ok, true, JSON.stringify(plan.envelope))
    assert.equal(plan.envelope.value.live, true)
    assert.equal(plan.envelope.value.subagents.count, 0)

    const { envelope } = await world.call({ op: 'delete', sessionId: 'session-blank' })
    assert.equal(envelope.ok, true, JSON.stringify(envelope))
    assert.equal(envelope.value.batchId, null)
    assert.equal(envelope.value.expiresAt, null)
    assert.deepEqual(envelope.value.deleted, ['session-blank'])
    assert.deepEqual(envelope.value.subagents, [])
    assert.equal(envelope.value.stopped, false, 'blank idle session had no work to stop')
    assert.equal(envelope.value.memoryResident, false)
    assert.equal(world.state.agents.has('session-blank'), false)
    assert.equal(world.state.liveSessions.has('session-blank'), false)
    assert.equal(world.state.pinned.has('session-blank'), false)
    assert.equal(world.state.archived.has('session-blank'), false)
    assert.equal(world.state.workspaces[0].record.sessionIds.includes('session-blank'), false)
    assert.deepEqual(world.state.removed, ['session-blank'])
    assert.deepEqual(await batchDirs(world), [], 'no batch for a never-materialized session')
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.value.total, 0)

    // Unmaterialized and not live -> not found.
    const ghost = await world.call({ op: 'delete', sessionId: 'session-never' })
    assert.equal(ghost.envelope.ok, false)
    assert.equal(ghost.envelope.error.code, 'session-delete/not-found')
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 7. Restore
// ===========================================================================
await test('restore: moves dirs back, reattaches in position, restores prior pin/archive, deletes batch', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-a')
    await seed(world, 'session-b')
    await seed(world, 'session-b-sub', { origin: 'subagent', parentSession: 'session-b' })
    await seed(world, 'session-c')
    const ws = world.addWorkspace('ws-1', 'Ordered', ['session-a', 'session-b', 'session-c'])
    world.state.pinned.add('session-b')
    world.service = world.makeService({})

    const del = await world.call({ op: 'delete', sessionId: 'session-b' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    const batchId = del.envelope.value.batchId
    assert.deepEqual(ws.record.sessionIds, ['session-a', 'session-c'])
    const batch = await world.readBatch(batchId)
    assert.equal(batch.members[0].workspace.nextSessionId, 'session-c')
    assert.equal(batch.members[0].prior.pinned, true)

    const restore = await world.call({ op: 'restore', batchId })
    assert.equal(restore.envelope.ok, true, JSON.stringify(restore.envelope))
    const rv = restore.envelope.value
    assert.equal(rv.batchId, batchId)
    assert.deepEqual(rv.restored, ['session-b', 'session-b-sub'])
    assert.equal(rv.workspaceRestored, true)
    assert.equal(rv.archived, false)
    assert.equal(rv.pinned, true)
    assert.equal(rv.scheduleNotRestored, 0)
    assert.deepEqual(rv.warnings, [])
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-b')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-b-sub')), true)
    assert.deepEqual(ws.record.sessionIds, ['session-a', 'session-b', 'session-c'], 'original position restored')
    assert.equal(world.state.pinned.has('session-b'), true, 'prior pin restored')
    assert.equal(world.state.archived.has('session-b'), false)
    assert.deepEqual(await batchDirs(world), [], 'batch directory removed')
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.value.total, 0)

    // The restored session is immediately usable again (stored stat + delete).
    const again = await world.call({ op: 'plan', sessionId: 'session-b' })
    assert.equal(again.envelope.ok, true)
    assert.equal(again.envelope.value.canDelete, true)
  } finally {
    await world.cleanup()
  }
})

await test('restore: prior archived flag is restored; missing anchor appends to the end', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-x')
    await seed(world, 'session-y')
    const ws = world.addWorkspace('ws-1', 'Archived', ['session-x', 'session-y'])
    world.state.archived.add('session-x')
    world.service = world.makeService({})

    const del = await world.call({ op: 'delete', sessionId: 'session-x' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    assert.equal(world.state.archived.has('session-x'), false)
    // Remove the anchor before restore: x should be attached at the end.
    await world.call({ op: 'delete', sessionId: 'session-y' })
    assert.deepEqual(ws.record.sessionIds, [])

    const restore = await world.call({ op: 'restore', batchId: del.envelope.value.batchId })
    assert.equal(restore.envelope.ok, true, JSON.stringify(restore.envelope))
    assert.equal(restore.envelope.value.archived, true)
    assert.equal(restore.envelope.value.pinned, false)
    assert.equal(world.state.archived.has('session-x'), true, 'prior archived restored')
    assert.deepEqual(ws.record.sessionIds, ['session-x'], 'attached despite missing anchor')
  } finally {
    await world.cleanup()
  }
})

await test('restore: conflicts never overwrite and leave the batch retryable', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-c1')
    await seed(world, 'session-c2')
    const ws = world.addWorkspace('ws-1', 'Conflict', ['session-c1', 'session-c2'])
    world.service = world.makeService({})

    const del = await world.call({ op: 'delete', sessionId: 'session-c1' })
    const batchId = del.envelope.value.batchId
    assert.equal(del.envelope.ok, true)

    // Create a conflicting session directory at the original target.
    const conflictDir = join(world.sessionsRoot, '--test--', 'session-c2')
    assert.equal(existsSync(conflictDir), true, 'c2 still present (not the target)')
    const targetDir = join(world.sessionsRoot, '--test--', 'session-c1')
    await mkdir(targetDir, { recursive: true })
    await writeFile(join(targetDir, 'session.v4.jsonl.zstd'), 'existing')
    await writeFile(join(targetDir, 'marker.txt'), 'do-not-touch')

    const first = await world.call({ op: 'restore', batchId })
    assert.equal(first.envelope.ok, false)
    assert.equal(first.envelope.error.code, 'session-delete/restore-conflict')
    assert.deepEqual(first.envelope.error.details.conflictingSessionIds, ['session-c1'])
    assert.equal(await readFile(join(targetDir, 'marker.txt'), 'utf8'), 'do-not-touch', 'existing target untouched')
    // Batch is kept, flagged restore-conflict, still listed.
    const batch = await world.readBatch(batchId)
    assert.equal(batch.state, 'restore-conflict')
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.value.total, 1)
    assert.equal(listed.envelope.value.batches[0].batchId, batchId)
    assert.equal(listed.envelope.value.batches[0].warnings.some(w => w.code === 'session-delete/restore-conflict'), true)
    // Purge/empty are still possible for a conflict batch.
    // Resolve the conflict and retry restore.
    await rm(targetDir, { recursive: true, force: true })
    const retry = await world.call({ op: 'restore', batchId })
    assert.equal(retry.envelope.ok, true, JSON.stringify(retry.envelope))
    assert.deepEqual(retry.envelope.value.restored, ['session-c1'])
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-c1')), true)
    assert.equal(ws.record.sessionIds.includes('session-c1'), true)
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 0)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 8. Tampered / malformed journals
// ===========================================================================
await test('journals: malformed batch is listed invalid, never operated on, never auto-purged', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-t')
    world.service = world.makeService({})
    const del = await world.call({ op: 'delete', sessionId: 'session-t' })
    const batchId = del.envelope.value.batchId
    const original = await world.readBatch(batchId)

    // Tamper: slug traversal.
    const tampered = { ...original, members: original.members.map(m => ({ ...m, dir: { ...m.dir, slug: '../escape' } })) }
    await writeFile(world.batchJson(batchId), JSON.stringify(tampered, null, 2))

    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.ok, true)
    assert.equal(listed.envelope.value.total, 1)
    const view = listed.envelope.value.batches[0]
    assert.equal(view.invalid, true)
    assert.equal(view.batchId, batchId)
    assert.equal(view.warnings.some(w => w.code === 'session-delete/invalid-batch'), true)
    assert.equal(JSON.stringify(listed.envelope).includes(world.home), false)

    const restore = await world.call({ op: 'restore', batchId })
    assert.equal(restore.envelope.ok, false)
    assert.equal(restore.envelope.error.code, 'session-delete/restore-unavailable')
    const purge = await world.call({ op: 'purge', batchId, confirm: true })
    assert.equal(purge.envelope.ok, false)
    assert.equal(purge.envelope.error.code, 'session-delete/purge-failed')
    assert.equal(existsSync(world.batchDir(batchId)), true, 'invalid batch left alone')

    // cleanup skips invalid batches, and skips orphan reconciliation fail-closed.
    const cleanup = await world.call({ op: 'cleanup', purgeExpired: true, recoverIncomplete: true, reconcileOrphans: true })
    assert.equal(cleanup.envelope.ok, true)
    assert.equal(cleanup.envelope.value.failed, 0)
    assert.equal(existsSync(world.batchDir(batchId)), true)

    // empty skips invalid batches with a warning.
    const emptied = await world.call({ op: 'empty', confirm: true })
    assert.equal(emptied.envelope.ok, true, JSON.stringify(emptied.envelope))
    assert.equal(emptied.envelope.value.purgedBatches, 0)
    assert.equal(emptied.envelope.value.warnings.some(w => w.code === 'session-delete/skip-invalid-batch' && w.batchId === batchId), true)
    assert.equal(existsSync(world.batchDir(batchId)), true)

    // Tampered id/sessionId/encoded variants are also rejected as invalid.
    for (const mutate of [
      b => { b.members[0].sessionId = '../evil' },
      b => { b.members[0].dir.encoded = 'other-id' },
      b => { b.members[0].header.id = 'other-id' },
      b => { b.batchId = 'b_19700101-000000_000000' },
      b => { b.state = 'weird-state' },
    ]) {
      const copy = structuredClone(original)
      mutate(copy)
      await writeFile(world.batchJson(batchId), JSON.stringify(copy))
      const res = await world.call({ op: 'restore', batchId })
      assert.equal(res.envelope.ok, false)
      assert.equal(res.envelope.error.code, 'session-delete/restore-unavailable')
    }
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 9. Path / ID security
// ===========================================================================
await test('paths: symlinked dir, symlinked slug, out-of-root, flat layout, subdirs and unknown-only dirs refused', async () => {
  const world = await makeWorld()
  try {
    world.service = world.makeService({})
    const outside = join(world.root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'session.v4.jsonl.zstd'), 'outside-secret')

    // (a) Session directory itself is a junction -> symlink-refused.
    const linkTarget = join(world.sessionsRoot, '--test--', 'session-link')
    await mkdir(dirname(linkTarget), { recursive: true })
    let canLink = true
    try {
      await symlink(outside, linkTarget, 'junction')
    } catch {
      canLink = false
    }
    assert.equal(canLink, true, 'this platform must be able to create a junction/symlink for the security test')
    if (canLink) {
      world.state.statOverride = new Map()
      world.state.statOverride.set('session-link', {
        header: world.makeSessionHeader('session-link'),
        formatStatus: 'current',
        revision: 'r1',
        eventCount: 1,
        sizeBytes: 4,
        location: { kind: 'jsonl', path: join(linkTarget, 'session.v4.jsonl.zstd') },
      })
      const res = await world.call({ op: 'delete', sessionId: 'session-link' })
      assert.equal(res.envelope.ok, false)
      assert.match(res.envelope.error.code, /session-delete\/(symlink-refused|path-invalid)/)
      assert.equal(existsSync(join(outside, 'session.v4.jsonl.zstd')), true, 'outside file untouched')
    }

    // (b) Project slug directory is a junction -> refused.
    const outsideSlug = join(outside, 'slug-target')
    const slugTargetDir = join(outsideSlug, 'session-sluglink')
    await mkdir(slugTargetDir, { recursive: true })
    await writeFile(join(slugTargetDir, 'session.v4.jsonl.zstd'), 'secret')
    const slugLink = join(world.sessionsRoot, '--evil--')
    if (canLink) {
      try {
        await symlink(outsideSlug, slugLink, 'junction')
        world.state.statOverride.set('session-sluglink', {
          header: world.makeSessionHeader('session-sluglink'),
          formatStatus: 'current',
          revision: 'r1',
          eventCount: 1,
          sizeBytes: 6,
          location: { kind: 'jsonl', path: join(slugLink, 'session-sluglink', 'session.v4.jsonl.zstd') },
        })
        const res = await world.call({ op: 'delete', sessionId: 'session-sluglink' })
        assert.equal(res.envelope.ok, false)
        assert.match(res.envelope.error.code, /session-delete\/(symlink-refused|path-invalid)/)
        assert.equal(existsSync(join(slugTargetDir, 'session.v4.jsonl.zstd')), true)
      } catch {
        canLink = false
      }
    }

    // (c) Location outside the sessions root.
    const outsideDir = join(world.root, 'elsewhere', 'session-out')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'session.v4.jsonl.zstd'), 'x')
    world.state.statOverride.set('session-out', {
      header: world.makeSessionHeader('session-out'),
      formatStatus: 'current',
      revision: 'r1',
      eventCount: 1,
      sizeBytes: 1,
      location: { kind: 'jsonl', path: join(outsideDir, 'session.v4.jsonl.zstd') },
    })
    let res = await world.call({ op: 'delete', sessionId: 'session-out' })
    assert.equal(res.envelope.ok, false)
    assert.equal(res.envelope.error.code, 'session-delete/path-invalid')
    assert.equal(existsSync(join(outsideDir, 'session.v4.jsonl.zstd')), true)

    // (d) Flat layout: <root>/<id>/session.jsonl.
    const flatDir = join(world.sessionsRoot, 'session-flat')
    await mkdir(flatDir, { recursive: true })
    await writeFile(join(flatDir, 'session.v4.jsonl.zstd'), 'x')
    world.state.statOverride.set('session-flat', {
      header: world.makeSessionHeader('session-flat'),
      formatStatus: 'current',
      revision: 'r1',
      eventCount: 1,
      sizeBytes: 1,
      location: { kind: 'jsonl', path: join(flatDir, 'session.v4.jsonl.zstd') },
    })
    res = await world.call({ op: 'delete', sessionId: 'session-flat' })
    assert.equal(res.envelope.ok, false)
    assert.equal(res.envelope.error.code, 'session-delete/path-invalid')
    assert.equal(existsSync(flatDir), true)

    // (e) Directory name does not match the session id.
    const mismatchDir = join(world.sessionsRoot, '--test--', 'session-other-name')
    await mkdir(mismatchDir, { recursive: true })
    await writeFile(join(mismatchDir, 'session.v4.jsonl.zstd'), 'x')
    world.state.statOverride.set('session-mismatch', {
      header: world.makeSessionHeader('session-mismatch'),
      formatStatus: 'current',
      revision: 'r1',
      eventCount: 1,
      sizeBytes: 1,
      location: { kind: 'jsonl', path: join(mismatchDir, 'session.v4.jsonl.zstd') },
    })
    res = await world.call({ op: 'delete', sessionId: 'session-mismatch' })
    assert.equal(res.envelope.ok, false)
    assert.equal(res.envelope.error.code, 'session-delete/path-invalid')

    // (f) A subdirectory inside the session directory.
    const subDir = join(world.sessionsRoot, '--test--', 'session-subdir')
    await mkdir(join(subDir, 'nested'), { recursive: true })
    await writeFile(join(subDir, 'session.v4.jsonl.zstd'), 'x')
    await writeFile(join(subDir, 'nested', 'cache.bin'), 'x')
    world.state.statOverride.set('session-subdir', {
      header: world.makeSessionHeader('session-subdir'),
      formatStatus: 'current',
      revision: 'r1',
      eventCount: 1,
      sizeBytes: 1,
      location: { kind: 'jsonl', path: join(subDir, 'session.v4.jsonl.zstd') },
    })
    res = await world.call({ op: 'delete', sessionId: 'session-subdir' })
    assert.equal(res.envelope.ok, false)
    assert.equal(res.envelope.error.code, 'session-delete/path-invalid')
    assert.equal(existsSync(subDir), true)

    // (g) Unknown-only directory with no session log.
    const junkDir = join(world.sessionsRoot, '--test--', 'session-junk')
    await mkdir(junkDir, { recursive: true })
    await writeFile(join(junkDir, 'notes.txt'), 'important')
    world.state.statOverride.set('session-junk', {
      header: world.makeSessionHeader('session-junk'),
      formatStatus: 'current',
      revision: 'r1',
      eventCount: 1,
      sizeBytes: 7,
      location: { kind: 'jsonl', path: join(junkDir, 'notes.txt') },
    })
    res = await world.call({ op: 'delete', sessionId: 'session-junk' })
    assert.equal(res.envelope.ok, false)
    assert.equal(res.envelope.error.code, 'session-delete/path-invalid')
    assert.equal(existsSync(join(junkDir, 'notes.txt')), true)

    // (h) A symlinked entry inside the session directory.
    if (canLink) {
      const entryLinkDir = join(world.sessionsRoot, '--test--', 'session-entrylink')
      await mkdir(entryLinkDir, { recursive: true })
      await writeFile(join(entryLinkDir, 'session.v4.jsonl.zstd'), 'x')
      try {
        await symlink(outside, join(entryLinkDir, 'linked'), 'junction')
        world.state.statOverride.set('session-entrylink', {
          header: world.makeSessionHeader('session-entrylink'),
          formatStatus: 'current',
          revision: 'r1',
          eventCount: 1,
          sizeBytes: 1,
          location: { kind: 'jsonl', path: join(entryLinkDir, 'session.v4.jsonl.zstd') },
        })
        res = await world.call({ op: 'delete', sessionId: 'session-entrylink' })
        assert.equal(res.envelope.ok, false)
        assert.equal(res.envelope.error.code, 'session-delete/symlink-refused')
        assert.equal(existsSync(entryLinkDir), true)
      } catch {
        /* symlink unsupported; covered by (a) when available */
      }
    }

    // (i) Unreadable/unsupported stat errors are refused with stable codes.
    world.state.statOverride.set('session-unsupported', { __throw: 'unsupported' })
    world.services.sessionPersistence.stat = async (id) => {
      const override = world.state.statOverride?.get(id)
      if (override?.__throw === 'unsupported') {
        const error = new Error('future format')
        error.name = 'SessionFormatUnsupportedError'
        throw error
      }
      if (override?.__throw === 'corrupt') {
        const error = new Error('bad log')
        error.name = 'SessionPersistenceCorruptionError'
        throw error
      }
      if (override !== undefined) return override
      const record = world.state.sessions.get(id)
      if (record === undefined) return undefined
      return record.snapshot
    }
    world.state.statOverride.set('session-corrupt', { __throw: 'corrupt' })
    res = await world.call({ op: 'delete', sessionId: 'session-unsupported' })
    assert.equal(res.envelope.error.code, 'session-delete/unsupported-version')
    res = await world.call({ op: 'delete', sessionId: 'session-corrupt' })
    assert.equal(res.envelope.error.code, 'session-delete/unreadable-log')

    // Nothing outside/inside was moved by any refused request.
    assert.deepEqual(await batchDirs(world), [])
  } finally {
    await world.cleanup()
  }
})

await test('paths: session dir with known log + unknown regular file moves with a warning; purge cleans it', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-extra')
    const dir = join(world.sessionsRoot, '--test--', 'session-extra')
    await writeFile(join(dir, 'notes.txt'), 'keep with session')
    await writeFile(join(dir, 'session.v4.jsonl.zstd.abc123.tmp'), 'tmp')
    world.service = world.makeService({})
    const del = await world.call({ op: 'delete', sessionId: 'session-extra' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    const batch = await world.readBatch(del.envelope.value.batchId)
    assert.equal(batch.warnings.includes('session-delete/unknown-files'), true)
    assert.equal(existsSync(join(world.batchDir(del.envelope.value.batchId), 'sessions', '--test--', 'session-extra', 'notes.txt')), true)
    assert.equal(del.envelope.value.warnings.some(w => w.code === 'session-delete/unknown-files'), true)
    const purge = await world.call({ op: 'purge', batchId: del.envelope.value.batchId, confirm: true })
    assert.equal(purge.envelope.ok, true, JSON.stringify(purge.envelope))
    assert.equal(existsSync(world.batchDir(del.envelope.value.batchId)), false)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 10. Purge / empty / forbidden
// ===========================================================================
await test('purge: removes batch + projection cache, reports freed bytes; empty skips invalid/incomplete', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-p1', { content: '0123456789' })
    await seed(world, 'session-p2')
    world.service = world.makeService({})
    const d1 = await world.call({ op: 'delete', sessionId: 'session-p1' })
    const d2 = await world.call({ op: 'delete', sessionId: 'session-p2' })
    assert.equal(d1.envelope.ok, true)
    assert.equal(d2.envelope.ok, true)

    // Projection-cache files survive the delete and are removed by purge.
    await mkdir(world.cacheDir, { recursive: true })
    const cache1 = join(world.cacheDir, 'session-p1.json')
    const cache2 = join(world.cacheDir, 'session-p2.json')
    await writeFile(cache1, '{"version":7}')
    await writeFile(cache2, '{"version":7}')
    assert.equal(existsSync(cache1), true, 'delete keeps projection cache')

    const purge = await world.call({ op: 'purge', batchId: d1.envelope.value.batchId, confirm: true })
    assert.equal(purge.envelope.ok, true, JSON.stringify(purge.envelope))
    assert.equal(purge.envelope.value.batchId, d1.envelope.value.batchId)
    assert.equal(purge.envelope.value.purged, true)
    assert.equal(purge.envelope.value.freedBytes >= 10, true)
    assert.equal(purge.envelope.value.projcacheRemoved, 1)
    assert.equal(existsSync(world.batchDir(d1.envelope.value.batchId)), false)
    assert.equal(existsSync(cache1), false)
    assert.equal(existsSync(cache2), true, 'other batch cache untouched')
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 1)

    // Add an incomplete (staging) batch that empty must skip.
    const stagedId = newBatchId(world.clock.value + 1)
    const staged = trashMod.buildBatch({
      batchId: stagedId,
      now: world.clock.value,
      retentionDays: 7,
      title: 'staged',
      rootSessionId: 'session-staged',
      members: [trashMod.buildMember({
        sessionId: 'session-staged',
        role: 'root',
        header: { id: 'session-staged' },
        dir: { slug: '--test--', encoded: 'session-staged', state: 'pending', bytes: 1, generations: [] },
      })],
    })
    staged.state = 'staging'
    await trashMod.writeBatchJournal(world.trashRoot, staged)

    const emptied = await world.call({ op: 'empty', confirm: true })
    assert.equal(emptied.envelope.ok, true, JSON.stringify(emptied.envelope))
    assert.equal(emptied.envelope.value.purgedBatches, 1)
    assert.equal(emptied.envelope.value.purgedSessions, 1)
    assert.equal(emptied.envelope.value.failed.length, 0)
    assert.equal(emptied.envelope.value.warnings.some(w => w.code === 'session-delete/skip-batch-state'), true)
    assert.equal(existsSync(world.batchDir(d2.envelope.value.batchId)), false)
    assert.equal(existsSync(world.batchDir(stagedId)), true, 'incomplete batch not purged')
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 0)

    // purge/empty protocol details.
    const noConfirm = await world.call({ op: 'empty' })
    assert.equal(noConfirm.envelope.ok, false)
    assert.equal(noConfirm.envelope.error.code, 'session-delete/bad-request')
    const unknownBatch = await world.call({ op: 'purge', batchId: 'b_20000101-000000_abcdef', confirm: true })
    assert.equal(unknownBatch.envelope.error.code, 'session-delete/restore-not-found')
    const badBatch = await world.call({ op: 'purge', batchId: '../escape', confirm: true })
    assert.equal(badBatch.envelope.error.code, 'session-delete/restore-not-found')
  } finally {
    await world.cleanup()
  }
})

await test('purge/empty: allowPermanentDelete:false returns forbidden', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-f')
    world.service = world.makeService({ allowPermanentDelete: false })
    const del = await world.call({ op: 'delete', sessionId: 'session-f' })
    const batchId = del.envelope.value.batchId
    const purge = await world.call({ op: 'purge', batchId, confirm: true })
    assert.equal(purge.envelope.ok, false)
    assert.equal(purge.envelope.error.code, 'session-delete/forbidden')
    const empty = await world.call({ op: 'empty', confirm: true })
    assert.equal(empty.envelope.ok, false)
    assert.equal(empty.envelope.error.code, 'session-delete/forbidden')
    assert.equal(existsSync(world.batchDir(batchId)), true)
    // Restore still works when permanent delete is disabled.
    const restore = await world.call({ op: 'restore', batchId })
    assert.equal(restore.envelope.ok, true)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 11. deleteBatch
// ===========================================================================
await test('deleteBatch: JSON aggregate continues past failures; invalid envelopes execute nothing', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-b1')
    await seed(world, 'session-b2')
    await seed(world, 'session-parent')
    await seed(world, 'session-child', { origin: 'subagent', parentSession: 'session-parent' })
    world.addWorkspace('ws-b', 'Batch', ['session-b1', 'session-b2', 'session-parent'])
    world.service = world.makeService({ maxBatchItems: 5 })

    const res = await world.call({
      op: 'deleteBatch',
      sessionIds: ['session-b1', 'session-child', 'session-missing', 'session-b2', 'session-b1'],
      titles: { 'session-b1': 'First' },
      requestId: 'batch-1',
    })
    assert.equal(res.status, 200)
    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope))
    const v = res.envelope.value
    assert.equal(v.results.length, 4, 'duplicates collapse before execution')
    assert.deepEqual(v.results.map(r => r.sessionId), ['session-b1', 'session-child', 'session-missing', 'session-b2'])
    assert.equal(v.results[0].ok, true, JSON.stringify(v.results[0]))
    assert.match(v.results[0].batchId, /^b_/)
    assert.equal(v.results[1].ok, false)
    assert.equal(v.results[1].error.code, 'session-delete/subagent-not-root')
    assert.equal(v.results[2].ok, false)
    assert.equal(v.results[2].error.code, 'session-delete/not-found')
    assert.equal(v.results[3].ok, true)
    assert.equal(v.deleted, 2)
    assert.equal(v.failed, 2)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-b1')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-b2')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-child')), true, 'subagent root item skipped untouched')
    const firstBatch = await world.readBatch(v.results[0].batchId)
    assert.equal(firstBatch.title, 'First')
    assert.equal(firstBatch.requestId, 'batch-1#session-b1')

    // Invalid envelopes reject the whole request with zero executions.
    await seed(world, 'session-b3')
    for (const bad of [
      { op: 'deleteBatch', sessionIds: [] },
      { op: 'deleteBatch', sessionIds: 'session-b3' },
      { op: 'deleteBatch', sessionIds: ['session-b3', '../evil'] },
      { op: 'deleteBatch', sessionIds: ['session-b3', 42] },
      // 6 raw entries exceed maxBatchItems: 5 (the whole envelope is rejected).
      { op: 'deleteBatch', sessionIds: ['session-b3', 'session-b1', 'session-b2', 'session-parent', 'session-child', 'session-extra'] },
      { op: 'deleteBatch', sessionIds: ['session-b3'], requestId: 'has space' },
      { op: 'deleteBatch', sessionIds: ['session-b3'], stopActivity: 'yes' },
      { op: 'deleteBatch', sessionIds: ['session-b3'], titles: [] },
    ]) {
      const r = await world.call(bad)
      assert.equal(r.status, 200, JSON.stringify(bad))
      assert.equal(r.envelope.ok, false, JSON.stringify(bad))
      assert.equal(r.envelope.error.code, 'session-delete/bad-request', JSON.stringify(bad))
    }
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-b3')), true, 'no item ran on invalid envelope')

    // An invalid envelope with NDJSON accept still returns a JSON error, not a stream.
    const ndjsonBad = await world.call({ op: 'deleteBatch', sessionIds: ['../evil'] }, { ndjson: true })
    assert.equal(ndjsonBad.status, 200)
    assert.equal(ndjsonBad.envelope?.ok, false)
    assert.equal(ndjsonBad.envelope?.error.code, 'session-delete/bad-request')
  } finally {
    await world.cleanup()
  }
})

await test('deleteBatch: NDJSON stream item/done lines, partial failure and abort handling', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-n1')
    await seed(world, 'session-n2')
    await seed(world, 'session-n3')
    world.service = world.makeService({})

    const res = await world.call(
      { op: 'deleteBatch', sessionIds: ['session-n1', 'session-missing', 'session-n2'], titles: { 'session-n1': 'N1' } },
      { ndjson: true },
    )
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /application\/x-ndjson/)
    const items = res.lines.filter(line => line.type === 'item')
    const done = res.lines.find(line => line.type === 'done')
    assert.equal(items.length, 3)
    assert.equal(items[0].ok, true)
    assert.equal(items[0].sessionId, 'session-n1')
    assert.equal(typeof items[0].batchId, 'string')
    assert.equal(items[1].ok, false)
    assert.equal(items[1].error.code, 'session-delete/not-found')
    assert.equal(items[2].ok, true)
    assert.equal(done.deleted, 2)
    assert.equal(done.failed, 1)
    assert.equal(res.lines[res.lines.length - 1].type, 'done')
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-n1')), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-n2')), false)

    // Abort before the request starts: no item is executed and no done line is sent.
    const preAborted = new AbortController()
    preAborted.abort()
    const aborted = await world.call(
      { op: 'deleteBatch', sessionIds: ['session-n3'] },
      { ndjson: true, signal: preAborted.signal },
    )
    assert.equal(aborted.lines.length, 0)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-n3')), true)

    // Abort while the stream is running: the current item settles, the next one
    // never starts, and no done line is emitted.
    await seed(world, 'session-c1')
    await seed(world, 'session-c2')
    await seed(world, 'session-c3')
    for (const id of ['session-c1', 'session-c2', 'session-c3']) {
      world.state.activity.set(id, [{ kind: 'turn' }])
    }
    world.state.stopDelayMs = 80
    const controller = new AbortController()
    const handler = createFetchHandler(world.service)
    const request = new Request('http://local.test/api/session-delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ op: 'deleteBatch', sessionIds: ['session-c1', 'session-c2', 'session-c3'] }),
      signal: controller.signal,
    })
    const response = await handler(request)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const first = await reader.read()
    buffer += decoder.decode(first.value, { stream: true })
    controller.abort()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
    }
    world.state.stopDelayMs = 0
    const lines = buffer.split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line))
    assert.equal(lines.filter(line => line.type === 'item').length, 1, `only the first settled item is sent: ${JSON.stringify(lines)}`)
    assert.equal(lines.some(line => line.type === 'done'), false)
    const remaining = ['session-c1', 'session-c2', 'session-c3'].filter(id => existsSync(join(world.sessionsRoot, '--test--', id)))
    assert.equal(remaining.length >= 1, true, 'at least one queued session was left untouched')
    assert.equal(remaining.length <= 2, true, 'at most the in-flight item completed')
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 12. workspacePlan
// ===========================================================================
await test('workspacePlan: order, titles, archived/pinned, subagent and dangling exclusion', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-w1')
    await seed(world, 'session-w1-sub', { origin: 'subagent', parentSession: 'session-w1' })
    await seed(world, 'session-w2')
    await seed(world, 'session-w3')
    const ws = world.addWorkspace('ws-plan', 'Plan workspace', ['session-w1', 'session-w1-sub', 'session-dangling', 'session-w2', 'session-w3'])
    world.state.archived.add('session-w2')
    world.state.pinned.add('session-w3')
    world.state.activity.set('session-w3', [{ kind: 'turn', items: [{ id: 't1' }] }])
    world.service = world.makeService({})

    const { envelope } = await world.call({
      op: 'workspacePlan',
      workspaceId: 'ws-plan',
      titles: { 'session-w2': 'Two', 'session-w1': 'One' },
    })
    assert.equal(envelope.ok, true, JSON.stringify(envelope))
    const v = envelope.value
    assert.equal(v.workspace.workspaceId, 'ws-plan')
    assert.equal(v.workspace.title, 'Plan workspace')
    assert.equal(v.workspace.path, world.workspacePath)
    assert.deepEqual(v.sessions.map(s => s.sessionId), ['session-w1', 'session-w2', 'session-w3'], 'raw order, subagent/dangling excluded')
    const [one, two, three] = v.sessions
    assert.equal(one.title, 'One')
    assert.equal(one.archived, false)
    assert.equal(one.pinned, false)
    assert.equal(one.subagentsCount, 1)
    assert.equal(one.bytes > 0, true)
    assert.equal(one.live, false)
    assert.equal(one.running, false)
    assert.equal(one.canDelete, true)
    assert.deepEqual(one.blockers, [])
    assert.equal(two.title, 'Two')
    assert.equal(two.archived, true)
    assert.equal(two.canDelete, true)
    assert.equal(three.title.startsWith('session-'), true, 'short-id fallback')
    assert.equal(three.running, true)
    assert.equal(three.pinned, true)
    assert.equal(three.activity[0].kind, 'turn')

    // Unknown workspace -> not-found; malformed request -> bad-request.
    const missing = await world.call({ op: 'workspacePlan', workspaceId: 'ws-missing' })
    assert.equal(missing.envelope.ok, false)
    assert.equal(missing.envelope.error.code, 'session-delete/not-found')
    const bad = await world.call({ op: 'workspacePlan', workspaceId: '' })
    assert.equal(bad.envelope.error.code, 'session-delete/bad-request')
    const badTitles = await world.call({ op: 'workspacePlan', workspaceId: 'ws-plan', titles: 'nope' })
    assert.equal(badTitles.envelope.error.code, 'session-delete/bad-request')

    // A live session's title comes from sessionTitle.get(session) when no title map is passed.
    await seed(world, 'session-w4')
    ws.record.sessionIds.push('session-w4')
    world.addLive('session-w4')
    world.state.sessionTitle = (session) => ({ title: `Live title ${session?.id ?? '?'}` })
    const withLive = await world.call({ op: 'workspacePlan', workspaceId: 'ws-plan' })
    const liveRow = withLive.envelope.value.sessions.find(s => s.sessionId === 'session-w4')
    assert.equal(liveRow.live, true)
    assert.equal(liveRow.title, 'Live title session-w4')
    assert.equal(liveRow.canDelete, true, 'auto policy probes release')

    // refuse policy marks live/running rows not deletable.
    const world2 = await makeWorld()
    try {
      await seed(world2, 'session-r1')
      await seed(world2, 'session-r2')
      world2.addWorkspace('ws-r', 'Refuse', ['session-r1', 'session-r2'])
      world2.addLive('session-r1')
      world2.state.activity.set('session-r2', [{ kind: 'job', items: [{ id: 'job-1' }] }])
      world2.service = world2.makeService({ livePolicy: 'refuse' })
      const r = await world2.call({ op: 'workspacePlan', workspaceId: 'ws-r' })
      const rows = r.envelope.value.sessions
      assert.equal(rows[0].canDelete, false)
      assert.equal(rows[0].blockers[0].code, 'session-delete/live-session')
      assert.equal(rows[1].canDelete, false)
      assert.equal(rows[1].blockers[0].code, 'session-delete/active-work')
    } finally {
      await world2.cleanup()
    }
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 13. Cleanup: crash recovery
// ===========================================================================
function journalMember(world, id, order, { role = 'root', parentSessionId = null, prior = { archived: false, pinned: false }, workspace = null } = {}) {
  return trashMod.buildMember({
    sessionId: id,
    role,
    parentSessionId,
    depth: role === 'root' ? 0 : 1,
    order,
    header: { id, cwd: world.workspacePath, isSeeded: false, ...(role === 'subagent' ? { origin: 'subagent', parentSession: parentSessionId } : {}) },
    dir: { slug: '--test--', encoded: id, state: 'moved', bytes: 8, generations: ['session.v4.jsonl.zstd'] },
    workspace,
    prior,
  })
}

async function plantBatch(world, batchId, state, members, { workspace = null, schedule = { removedActive: [], removedOther: [] } } = {}) {
  const batch = trashMod.buildBatch({
    batchId,
    now: world.clock.value,
    retentionDays: 7,
    title: 'planted',
    rootSessionId: members[0].sessionId,
    workspace,
    members,
    schedule,
  })
  batch.state = state
  if (state === 'committing') {
    batch.committedAt = null
    batch.expiresAt = null
  }
  await trashMod.writeBatchJournal(world.trashRoot, batch)
  return batch
}

await test('cleanup: rolls back preparing and staging batches (files, flags, journal)', async () => {
  const world = await makeWorld()
  try {
    world.service = world.makeService({})

    // --- preparing: root was archived + unpinned by the stop stage, then crashed.
    await seed(world, 'session-prep')
    world.state.archived.add('session-prep') // simulated archiveSession
    const prepId = newBatchId(world.clock.value + 100)
    const prepMember = journalMember(world, 'session-prep', 0, { prior: { archived: false, pinned: true } })
    prepMember.dir.state = 'pending'
    await plantBatch(world, prepId, 'preparing', [prepMember])

    // --- staging: root + subagent dirs already moved into trash, flags changed, ws intact.
    await seed(world, 'session-stage')
    await seed(world, 'session-stage-sub', { origin: 'subagent', parentSession: 'session-stage' })
    const ws = world.addWorkspace('ws-stage', 'Stage', ['session-stage'])
    world.state.archived.add('session-stage') // simulated archiveSession
    const stageId = newBatchId(world.clock.value + 200)
    const stageRoot = journalMember(world, 'session-stage', 0, {
      prior: { archived: false, pinned: true },
      workspace: { workspaceId: 'ws-stage', workspaceTitle: 'Stage', nextSessionId: null },
    })
    const stageSub = journalMember(world, 'session-stage-sub', 1, { role: 'subagent', parentSessionId: 'session-stage' })
    await plantBatch(world, stageId, 'staging', [stageRoot, stageSub], {
      workspace: { workspaceId: 'ws-stage', workspaceTitle: 'Stage', nextSessionId: null },
    })
    await mkdir(join(world.batchDir(stageId), 'sessions', '--test--'), { recursive: true })
    await rename(join(world.sessionsRoot, '--test--', 'session-stage'), join(world.batchDir(stageId), 'sessions', '--test--', 'session-stage'))
    await rename(join(world.sessionsRoot, '--test--', 'session-stage-sub'), join(world.batchDir(stageId), 'sessions', '--test--', 'session-stage-sub'))

    const res = await world.call({ op: 'cleanup', purgeExpired: false, recoverIncomplete: true, reconcileOrphans: false })
    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope))
    assert.equal(res.envelope.value.rollbacks >= 2, true, JSON.stringify(res.envelope.value))
    assert.equal(res.envelope.value.recovered >= 2, true)
    assert.equal(res.envelope.value.failed, 0)

    // preparing rolled back: file stayed, pin restored, archive cleared, batch gone.
    assert.equal(world.state.pinned.has('session-prep'), true)
    assert.equal(world.state.archived.has('session-prep'), false)
    assert.equal(existsSync(world.batchDir(prepId)), false)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-prep')), true)

    // staging rolled back: both dirs home, pin restored, ws membership untouched, batch gone.
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-stage')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-stage-sub')), true)
    assert.equal(world.state.pinned.has('session-stage'), true)
    assert.equal(world.state.archived.has('session-stage'), false)
    assert.equal(ws.record.sessionIds.includes('session-stage'), true)
    assert.equal(existsSync(world.batchDir(stageId)), false)
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 0)
    // Both sessions can be deleted normally afterwards.
    const plan = await world.call({ op: 'plan', sessionId: 'session-stage' })
    assert.equal(plan.envelope.value.canDelete, true)
  } finally {
    await world.cleanup()
  }
})

await test('cleanup: rolls forward committing, restoring and purging batches', async () => {
  const world = await makeWorld()
  try {
    world.service = world.makeService({})

    // --- committing: dirs in trash, workspace still accounts, archive bit set.
    await seed(world, 'session-commit')
    const ws = world.addWorkspace('ws-commit', 'Commit', ['session-commit'])
    world.state.archived.add('session-commit')
    const commitId = newBatchId(world.clock.value + 300)
    const commitRoot = journalMember(world, 'session-commit', 0, {
      workspace: { workspaceId: 'ws-commit', workspaceTitle: 'Commit', nextSessionId: null },
    })
    await plantBatch(world, commitId, 'committing', [commitRoot], {
      workspace: { workspaceId: 'ws-commit', workspaceTitle: 'Commit', nextSessionId: null },
    })
    await mkdir(join(world.batchDir(commitId), 'sessions', '--test--'), { recursive: true })
    await rename(join(world.sessionsRoot, '--test--', 'session-commit'), join(world.batchDir(commitId), 'sessions', '--test--', 'session-commit'))
    world.state.removed.length = 0

    // --- restoring: one member already back, one still in trash, journal says restoring.
    await seed(world, 'session-rest')
    await seed(world, 'session-rest-sub', { origin: 'subagent', parentSession: 'session-rest' })
    const restId = newBatchId(world.clock.value + 400)
    const restRoot = journalMember(world, 'session-rest', 0, { prior: { archived: false, pinned: false } })
    const restSub = journalMember(world, 'session-rest-sub', 1, { role: 'subagent', parentSessionId: 'session-rest' })
    restRoot.dir.state = 'restored'
    await plantBatch(world, restId, 'restoring', [restRoot, restSub])
    await mkdir(join(world.batchDir(restId), 'sessions', '--test--'), { recursive: true })
    await rename(join(world.sessionsRoot, '--test--', 'session-rest-sub'), join(world.batchDir(restId), 'sessions', '--test--', 'session-rest-sub'))
    // session-rest was already moved back before the crash (its dir exists).

    // --- purging: journal says purging, dir still in trash.
    await seed(world, 'session-purge')
    const purgeId = newBatchId(world.clock.value + 500)
    const purgeRoot = journalMember(world, 'session-purge', 0)
    await plantBatch(world, purgeId, 'purging', [purgeRoot])
    await mkdir(join(world.batchDir(purgeId), 'sessions', '--test--'), { recursive: true })
    await rename(join(world.sessionsRoot, '--test--', 'session-purge'), join(world.batchDir(purgeId), 'sessions', '--test--', 'session-purge'))
    await mkdir(world.cacheDir, { recursive: true })
    await writeFile(join(world.cacheDir, 'session-purge.json'), '{}')

    const res = await world.call({ op: 'cleanup', purgeExpired: false, recoverIncomplete: true, reconcileOrphans: false })
    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope))
    assert.equal(res.envelope.value.failed, 0, JSON.stringify(res.envelope.value))
    assert.equal(res.envelope.value.recovered >= 3, true, JSON.stringify(res.envelope.value))

    // committing rolled forward to committed with bookkeeping + notifications.
    assert.equal(ws.record.sessionIds.includes('session-commit'), false)
    assert.equal(world.state.archived.has('session-commit'), false)
    const commitBatch = await world.readBatch(commitId)
    assert.equal(commitBatch.state, 'committed')
    assert.equal(Number.isFinite(commitBatch.committedAt), true)
    assert.equal(commitBatch.expiresAt, commitBatch.committedAt + 7 * 86400_000)
    assert.equal(world.state.removed.includes('session-commit'), true)
    const listed = await world.call({ op: 'listTrash' })
    assert.equal(listed.envelope.value.batches.some(b => b.batchId === commitId), true)

    // restoring rolled forward: both dirs home, batch removed.
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-rest')), true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-rest-sub')), true)
    assert.equal(existsSync(world.batchDir(restId)), false)

    // purging rolled forward: trash dir and projection cache removed.
    assert.equal(existsSync(world.batchDir(purgeId)), false)
    assert.equal(existsSync(join(world.cacheDir, 'session-purge.json')), false)
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.batches.some(b => b.batchId === purgeId), false)

    // The rolled-forward batch is restorable.
    const restore = await world.call({ op: 'restore', batchId: commitId })
    assert.equal(restore.envelope.ok, true, JSON.stringify(restore.envelope))
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-commit')), true)
    assert.equal(ws.record.sessionIds.includes('session-commit'), true)
  } finally {
    await world.cleanup()
  }
})

await test('cleanup: expiry purge by clock, startup timer honors purgeOnStartup, invalid journals not touched', async () => {
  const world = await makeWorld()
  try {
    world.service = world.makeService({ retentionDays: 7 })
    await seed(world, 'session-exp')
    const dExp = await world.call({ op: 'delete', sessionId: 'session-exp' })
    assert.equal(dExp.envelope.ok, true)
    const expBatchId = dExp.envelope.value.batchId
    // Make the batch recorded with 1-day retention by rewriting the journal.
    const expBatch = await world.readBatch(expBatchId)
    expBatch.retentionDays = 1
    expBatch.expiresAt = expBatch.committedAt + 86400_000
    await writeFile(world.batchJson(expBatchId), JSON.stringify(expBatch, null, 2))

    await seed(world, 'session-fresh')
    const dFresh = await world.call({ op: 'delete', sessionId: 'session-fresh' })
    const freshBatchId = dFresh.envelope.value.batchId

    // Not yet expired.
    let res = await world.call({ op: 'cleanup', purgeExpired: true, recoverIncomplete: false, reconcileOrphans: false })
    assert.equal(res.envelope.value.purged, 0)
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 2)

    // Advance beyond the 1-day expiry: only the expired batch is purged.
    world.clock.value += 2 * 86400_000
    res = await world.call({ op: 'cleanup', purgeExpired: true, recoverIncomplete: false, reconcileOrphans: false })
    assert.equal(res.envelope.value.purged, 1)
    assert.equal(existsSync(world.batchDir(expBatchId)), false)
    assert.equal(existsSync(world.batchDir(freshBatchId)), true)
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 1)

    // Startup timer: purgeOnStartup true purges expired batches shortly after start.
    const world2 = await makeWorld()
    try {
      world2.clock.value = Date.now() - 10 * 86400_000
      const svc = world2.makeService({ retentionDays: 1, purgeOnStartup: true, maintenanceIntervalMinutes: 1440 }, { startupDelayMs: 25 })
      world2.service = svc
      await seed(world2, 'session-startup')
      const del = await world2.call({ op: 'delete', sessionId: 'session-startup' })
      assert.equal(del.envelope.ok, true)
      const id = del.envelope.value.batchId
      world2.clock.value = Date.now() + 86400_000
      svc.startMaintenance()
      await sleep(160)
      assert.equal(existsSync(world2.batchDir(id)), false, 'expired batch purged by startup maintenance')
      await svc.dispose()
    } finally {
      await world2.cleanup()
    }

    // purgeOnStartup false: startup maintenance recovers but does not purge expired.
    const world3 = await makeWorld()
    try {
      world3.clock.value = Date.now() - 10 * 86400_000
      const svc = world3.makeService({ retentionDays: 1, purgeOnStartup: false, maintenanceIntervalMinutes: 1440 }, { startupDelayMs: 25 })
      world3.service = svc
      await seed(world3, 'session-nostart')
      const del = await world3.call({ op: 'delete', sessionId: 'session-nostart' })
      const id = del.envelope.value.batchId
      world3.clock.value = Date.now() + 86400_000
      svc.startMaintenance()
      await sleep(160)
      assert.equal(existsSync(world3.batchDir(id)), true, 'purgeOnStartup:false keeps expired batches at startup')
      await svc.dispose()
    } finally {
      await world3.cleanup()
    }
  } finally {
    await world.cleanup()
  }
})

await test('cleanup: reconcileOrphans cleans only unwitnessed archive/pin ids and fails closed', async () => {
  // Normal case: one orphan archived id, one orphan pinned id, one stored id,
  // one id protected by an incomplete batch.
  const world = await makeWorld()
  try {
    await seed(world, 'session-keep')
    await seed(world, 'session-protected')
    world.state.archived.add('session-keep')
    world.state.archived.add('session-orphan-arch')
    world.state.archived.add('session-protected')
    world.state.pinned.add('session-orphan-pin')
    // Incomplete batch protects session-protected.
    const stagedId = newBatchId(world.clock.value + 700)
    const protectedMember = journalMember(world, 'session-protected', 0)
    protectedMember.dir.state = 'pending'
    await plantBatch(world, stagedId, 'preparing', [protectedMember])
    world.service = world.makeService({})

    const res = await world.call({ op: 'cleanup', purgeExpired: false, recoverIncomplete: false, reconcileOrphans: true })
    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope))
    assert.deepEqual(res.envelope.value.orphans, { archived: 1, pinned: 1 })
    assert.equal(world.state.archived.has('session-orphan-arch'), false)
    assert.equal(world.state.pinned.has('session-orphan-pin'), false)
    assert.equal(world.state.archived.has('session-keep'), true, 'stored session flag kept')
    assert.equal(world.state.archived.has('session-protected'), true, 'protected incomplete-batch id kept')

    // Empty presence listing: fail closed, nothing cleaned.
    world.state.sessions.clear()
    world.state.archived.add('session-orphan-arch2')
    const res2 = await world.call({ op: 'cleanup', purgeExpired: false, recoverIncomplete: false, reconcileOrphans: true })
    assert.deepEqual(res2.envelope.value.orphans, { archived: 0, pinned: 0 })
    assert.equal(world.state.archived.has('session-orphan-arch2'), true)
    assert.equal(world.state.archived.has('session-protected'), true)

    // Listing failure: fail closed.
    await seed(world, 'session-keep2')
    world.state.failList = true
    world.state.archived.add('session-orphan-arch3')
    const res3 = await world.call({ op: 'cleanup', purgeExpired: false, recoverIncomplete: false, reconcileOrphans: true })
    assert.deepEqual(res3.envelope.value.orphans, { archived: 0, pinned: 0 })
    assert.equal(world.state.archived.has('session-orphan-arch3'), true)
    world.state.failList = false
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 14. Idempotency, busy, concurrency
// ===========================================================================
await test('delete: requestId retries return the original batch; concurrent delete is busy', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-idem')
    world.service = world.makeService({})

    const first = await world.call({ op: 'delete', sessionId: 'session-idem', requestId: 'retry-key' })
    assert.equal(first.envelope.ok, true, JSON.stringify(first.envelope))
    const retry = await world.call({ op: 'delete', sessionId: 'session-idem', requestId: 'retry-key' })
    assert.equal(retry.envelope.ok, true, JSON.stringify(retry.envelope))
    assert.equal(retry.envelope.value.batchId, first.envelope.value.batchId)
    assert.equal(retry.envelope.value.expiresAt, first.envelope.value.expiresAt)
    assert.equal((await world.call({ op: 'listTrash' })).envelope.value.total, 1, 'no duplicate batch')

    // Busy: a second delete for the same root while the first is in flight.
    await seed(world, 'session-busy')
    world.state.activity.set('session-busy', [{ kind: 'turn' }])
    world.state.stopDelayMs = 100
    const pending = world.service.deleteOne({ sessionId: 'session-busy' })
    const busy = await world.call({ op: 'delete', sessionId: 'session-busy' })
    assert.equal(busy.envelope.ok, false)
    assert.equal(busy.envelope.error.code, 'session-delete/busy')
    const done = await pending
    world.state.stopDelayMs = 0
    assert.equal(done.batchId !== undefined, true)
    assert.equal(existsSync(join(world.sessionsRoot, '--test--', 'session-busy')), false)
    // After settling, the same root can be restored then deleted again.
    const restore = await world.call({ op: 'restore', batchId: done.batchId })
    assert.equal(restore.envelope.ok, true, JSON.stringify(restore.envelope))
    const again = await world.call({ op: 'delete', sessionId: 'session-busy' })
    assert.equal(again.envelope.ok, true)
  } finally {
    await world.cleanup()
  }
})

// ===========================================================================
// 15. Schedule cleanup
// ===========================================================================
await test('schedule: all-targeting removes active+other rows, audits batch, restore reports not restored', async () => {
  const world = await makeWorld()
  try {
    await seed(world, 'session-sched')
    world.addSchedule([
      { id: 'sch-active', title: 'Active reminder', status: 'active', target: { kind: 'session', sessionId: 'session-sched' } },
      { id: 'sch-paused', title: 'Paused reminder', status: 'paused', target: { kind: 'session', sessionId: 'session-sched' } },
      { id: 'sch-ended', title: 'Ended reminder', status: 'ended', target: { kind: 'session', sessionId: 'session-sched' } },
      { id: 'sch-other', title: 'Other', status: 'active', target: { kind: 'session', sessionId: 'session-other' } },
    ])
    world.service = world.makeService({ cleanScheduleTasks: 'all-targeting' })

    const plan = await world.call({ op: 'plan', sessionId: 'session-sched' })
    assert.deepEqual(plan.envelope.value.schedules, { activeCount: 1, otherCount: 2 })

    const del = await world.call({ op: 'delete', sessionId: 'session-sched' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    assert.deepEqual(del.envelope.value.scheduleRemoved.map(r => [r.id, r.kind]).sort(), [
      ['sch-active', 'active'],
      ['sch-ended', 'other'],
      ['sch-paused', 'other'],
    ])
    assert.deepEqual(world.state.scheduleRows.map(r => r.id), ['sch-other'], 'unrelated task untouched')
    const batch = await world.readBatch(del.envelope.value.batchId)
    assert.deepEqual(batch.schedule.removedActive.map(r => r.id), ['sch-active'])
    assert.deepEqual(batch.schedule.removedOther.map(r => r.id).sort(), ['sch-ended', 'sch-paused'])
    assert.equal(batch.schedule.removedActive[0].title, 'Active reminder')

    const restore = await world.call({ op: 'restore', batchId: del.envelope.value.batchId })
    assert.equal(restore.envelope.ok, true, JSON.stringify(restore.envelope))
    assert.equal(restore.envelope.value.scheduleNotRestored, 3)
    assert.deepEqual(world.state.scheduleRows.map(r => r.id), ['sch-other'], 'schedules are not recreated on restore')
  } finally {
    await world.cleanup()
  }
})

await test('schedule: active-only keeps paused/ended; none leaves non-active; edit failures are warnings only', async () => {
  // active-only
  const world = await makeWorld()
  try {
    await seed(world, 'session-a')
    world.addSchedule([
      { id: 'sch-a1', title: 'A1', status: 'active', target: { kind: 'session', sessionId: 'session-a' } },
      { id: 'sch-a2', title: 'A2', status: 'paused', target: { kind: 'session', sessionId: 'session-a' } },
    ])
    world.service = world.makeService({ cleanScheduleTasks: 'active-only' })
    const del = await world.call({ op: 'delete', sessionId: 'session-a' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    assert.deepEqual(del.envelope.value.scheduleRemoved, [{ id: 'sch-a1', kind: 'active' }])
    assert.deepEqual(world.state.scheduleRows.map(r => r.id), ['sch-a2'])
  } finally {
    await world.cleanup()
  }

  // none
  const world2 = await makeWorld()
  try {
    await seed(world2, 'session-n')
    world2.addSchedule([
      { id: 'sch-n1', title: 'N1', status: 'active', target: { kind: 'session', sessionId: 'session-n' } },
      { id: 'sch-n2', title: 'N2', status: 'paused', target: { kind: 'session', sessionId: 'session-n' } },
    ])
    world2.service = world2.makeService({ cleanScheduleTasks: 'none' })
    const del = await world2.call({ op: 'delete', sessionId: 'session-n' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    // The official stop hook still removed the active task; the paused one stays.
    assert.deepEqual(del.envelope.value.scheduleRemoved, [{ id: 'sch-n1', kind: 'active' }])
    assert.deepEqual(world2.state.scheduleRows.map(r => r.id), ['sch-n2'])
  } finally {
    await world2.cleanup()
  }

  // all-targeting with a failing schedule edit: delete still succeeds with a warning.
  const world3 = await makeWorld()
  try {
    await seed(world3, 'session-f')
    world3.addSchedule([
      { id: 'sch-f1', title: 'F1', status: 'paused', target: { kind: 'session', sessionId: 'session-f' } },
    ])
    world3.state.failEdit = true
    world3.service = world3.makeService({ cleanScheduleTasks: 'all-targeting' })
    const del = await world3.call({ op: 'delete', sessionId: 'session-f' })
    assert.equal(del.envelope.ok, true, JSON.stringify(del.envelope))
    assert.equal(del.envelope.value.warnings.some(w => w.code === 'session-delete/schedule-cleanup-failed'), true)
    assert.equal(existsSync(join(world3.sessionsRoot, '--test--', 'session-f')), false)
    assert.equal((await world3.call({ op: 'listTrash' })).envelope.value.total, 1)
  } finally {
    await world3.cleanup()
  }
})

// ===========================================================================
// 16. Protocol, apply registration, fs helpers
// ===========================================================================
await test('route protocol: malformed JSON / non-object / unknown op are 400; business failures are 200', async () => {
  const world = await makeWorld()
  try {
    world.service = world.makeService({})
    const handler = createFetchHandler(world.service)
    const post = async (body, headers = { 'content-type': 'application/json' }) => {
      const request = new Request('http://local.test/api/session-delete', { method: 'POST', headers, body })
      const response = await handler(request)
      return { status: response.status, body: await response.json() }
    }
    let res = await post('{not json')
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error.code, 'session-delete/bad-request')
    res = await post('[1,2,3]')
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'session-delete/bad-request')
    res = await post(JSON.stringify({ op: 'nope' }))
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'session-delete/bad-request')
    res = await post(JSON.stringify({}))
    assert.equal(res.status, 400)
    res = await post(JSON.stringify({ op: 'delete', sessionId: 'missing-id' }))
    assert.equal(res.status, 200, 'business failure uses HTTP 200')
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error.code, 'session-delete/not-found')
    res = await post(JSON.stringify({ op: 'listTrash' }))
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.value.total, 0)
    const getRequest = new Request('http://local.test/api/session-delete', { method: 'GET' })
    const getResponse = await handler(getRequest)
    assert.equal(getResponse.status, 405)
  } finally {
    await world.cleanup()
  }
})

await test('apply: exports inject/apply, registers the exact POST route, cleans up on dispose', async () => {
  const world = await makeWorld()
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = world.home
  try {
    assert.deepEqual(plugin.inject, ['connection', 'sessionPersistence', 'workspaceRegistry'])
    assert.equal(typeof plugin.apply, 'function')
    assert.equal('Config' in plugin, false, 'Config must not be exported')
    plugin.apply(world.ctx, { stopTimeoutMs: 1000, livePolicy: 'auto', maintenanceIntervalMinutes: 1 })
    const route = world.state.routes.get('/api/session-delete')
    assert.ok(route, 'route registered')
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
    assert.equal(typeof route.fetch, 'function')

    await seed(world, 'session-apply')
    const request = new Request('http://local.test/api/session-delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'plan', sessionId: 'session-apply' }),
    })
    const response = await route.fetch(request)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.value.sessionId, 'session-apply')

    // Disposers clear the route and timers without touching the trash.
    for (const dispose of world.state.disposers) await dispose()
    assert.equal(world.state.routes.has('/api/session-delete'), false, 'route removed on dispose')

    // An unsafe trashRoot fails plugin startup closed before any route registers.
    const world2 = await makeWorld()
    try {
      const count = world2.state.disposers.length
      assert.throws(() => plugin.apply(world2.ctx, { trashRoot: join(world2.sessionsRoot, 'nested') }), ConfigError)
      assert.equal(world2.state.routes.size, 0)
      assert.equal(world2.state.disposers.length, count)
    } finally {
      await world2.cleanup()
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await world.cleanup()
  }
})

await test('fs helpers: verified copy and link-safe removal', async () => {
  const world = await makeWorld()
  try {
    const source = join(world.root, 'src')
    await mkdir(join(source, 'nested'), { recursive: true })
    await writeFile(join(source, 'a.txt'), 'alpha')
    await writeFile(join(source, 'nested', 'b.bin'), 'beta')
    const destination = join(world.root, 'dst')
    const copied = await copyTreeVerified(source, destination)
    assert.equal(copied.files, 2)
    assert.equal(copied.bytes, 9)
    assert.equal(await readFile(join(destination, 'nested', 'b.bin'), 'utf8'), 'beta')

    // A symlink in a tree refuses verified copy (never followed).
    let canLink = true
    try {
      await symlink(world.root, join(source, 'junction'), 'junction')
    } catch {
      canLink = false
    }
    if (canLink) {
      await assert.rejects(() => copyTreeVerified(source, join(world.root, 'dst2')), err => err.code === 'move-failed')
      // removeTreeSafe refuses a tree containing a link and leaves the link target intact.
      await assert.rejects(() => removeTreeSafe(source), err => err.code === 'purge-failed')
      assert.equal(existsSync(join(world.root, 'dst')), true)
      // A Windows junction is removed with rmdir, not unlink.
      await rmdir(join(source, 'junction'))
    }
    await removeTreeSafe(source)
    assert.equal(existsSync(source), false)
    await removeTreeSafe(source) // idempotent
  } finally {
    await world.cleanup()
  }
})

// ---------------------------------------------------------------------------
await disposeAllWorlds()
if (failures.length > 0) {
  console.error(`\nFAILED (${failures.length} failed, ${passed} passed)`)
  for (const failure of failures) console.error(` - ${failure.name}`)
  process.exitCode = 1
} else {
  console.log(`\nOK (${passed} tests)`)
}
