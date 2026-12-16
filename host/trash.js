/**
 * Recycle-bin journal (batch.json) storage, validation and safe views.
 *
 * The batch directory is the single authority for a trashed session group:
 *
 *   <trashRoot>/<batchId>/batch.json
 *   <trashRoot>/<batchId>/sessions/<slug>/<encoded>/
 *
 * `batch.json` is written atomically (temp + fsync + rename) before any file
 * moves and after every state transition. On read it is validated strictly:
 * any malformed journal is reported as `invalid`, never used for a path
 * operation, and never auto-purged. Paths are never stored, only a validated
 * project slug plus the encoded session id.
 *
 * @module session-delete/host/trash
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PLUGIN_VERSION } from './config.js'
import { HostError } from './errors.js'
import { atomicWriteJson, isMissing, lstatMaybe, measureTree, readJsonFile } from './fs-util.js'
import {
  BATCH_ID_RE,
  SLUG_RE,
  clipTitle,
  encodeSegment,
  isSessionLogName,
  isValidBatchId,
  isValidSessionId,
} from './paths.js'

/** Journal schema version written by this plugin. */
export const BATCH_SCHEMA = 1

/** Every state a journal may legitimately record. */
export const BATCH_STATES = Object.freeze([
  'preparing', 'staging', 'moved', 'committing', 'committed',
  'restoring', 'purging', 'restore-conflict', 'purge-failed', 'restored',
])

/** States shown by `listTrash` (plus invalid journals flagged separately). */
export const LISTABLE_STATES = Object.freeze(['committed', 'restore-conflict', 'purge-failed'])

/** States that still own files/flags and must not be treated as orphaned. */
export const PROTECTING_STATES = Object.freeze([
  'preparing', 'staging', 'moved', 'committing', 'restoring', 'restore-conflict',
])

const MEMBER_DIR_STATES = new Set(['pending', 'moved', 'restored', 'missing'])
const ORIGINS = new Set(['subagent', 'side', 'rewind'])
const REQUEST_ID_RE = /^[A-Za-z0-9._:@#-]{1,512}$/
/** Hard cap on members in one batch journal (must match `validateBatch`). */
export const MAX_MEMBERS = 1000
const MAX_FILES_PER_MEMBER = 500

/** @param {unknown} value - candidate. @returns {boolean} plain object check. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value - candidate. @returns {boolean} safe non-negative integer. */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** @param {unknown} value - candidate. @returns {boolean} safe timestamp or null. */
function isTimestampOrNull(value) {
  if (value === null || value === undefined) return true
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * @param {string} trashRoot - recycle-bin root.
 * @param {string} batchId - validated batch id.
 * @returns {string} batch directory.
 */
export function batchDirPath(trashRoot, batchId) {
  return join(trashRoot, batchId)
}

/**
 * @param {string} trashRoot - recycle-bin root.
 * @param {string} batchId - validated batch id.
 * @returns {string} batch.json path.
 */
export function batchJsonPath(trashRoot, batchId) {
  return join(trashRoot, batchId, 'batch.json')
}

/**
 * @param {string} trashRoot - recycle-bin root.
 * @param {string} batchId - validated batch id.
 * @param {string} slug - validated project slug.
 * @param {string} encoded - validated encoded id.
 * @returns {string} location of a trashed session directory.
 */
export function trashedSessionDir(trashRoot, batchId, slug, encoded) {
  return join(trashRoot, batchId, 'sessions', slug, encoded)
}

/**
 * Build a fresh `preparing` journal for a delete request.
 * @param {object} input - journal input.
 * @returns {object} batch journal.
 */
export function buildBatch({
  batchId,
  now,
  retentionDays,
  requestId = null,
  title,
  rootSessionId,
  workspace = null,
  members,
  schedule = { removedActive: [], removedOther: [] },
  warnings = [],
  stoppedWork = false,
}) {
  const subagents = members.filter(member => member.role === 'subagent').length
  const bytes = members.reduce((sum, member) => sum + (Number.isFinite(member.dir?.bytes) ? member.dir.bytes : 0), 0)
  return {
    schema: BATCH_SCHEMA,
    batchId,
    state: 'preparing',
    createdAt: now,
    committedAt: null,
    expiresAt: null,
    deletedAt: null,
    retentionDays,
    requestId,
    pluginVersion: PLUGIN_VERSION,
    dshVersion: null,
    title: clipTitle(title, 300),
    rootSessionId,
    workspace,
    counts: { members: members.length, subagents, bytes },
    members,
    schedule,
    // Whether running work was actually stopped for this delete; the Client
    // uses this to choose between the "stopped and trashed" and plain toast.
    stoppedWork: stoppedWork === true,
    warnings: [...warnings],
  }
}

/**
 * Build one journal member from preflight facts.
 * @param {object} input - member facts.
 * @returns {object} journal member.
 */
export function buildMember({
  sessionId,
  role,
  parentSessionId = null,
  depth = 0,
  order = 0,
  header = {},
  dir,
  workspace = null,
  prior = { archived: false, pinned: false },
}) {
  return {
    sessionId,
    role,
    parentSessionId,
    depth,
    order,
    header,
    dir,
    workspace,
    prior: { archived: prior.archived === true, pinned: prior.pinned === true },
    spill: null,
  }
}

/**
 * Reduce a persistence header to the minimal snapshot kept in the journal.
 * @param {unknown} header - SessionHeader.
 * @param {string} sessionId - expected id.
 * @returns {{ ok: true, value: object } | { ok: false }} sanitized header.
 */
export function minimalHeader(header, sessionId) {
  if (!isRecord(header) || header.id !== sessionId) return { ok: false }
  const out = { id: sessionId }
  if (typeof header.cwd === 'string' && header.cwd.length <= 4096) out.cwd = header.cwd
  if (typeof header.createdAt === 'number' && Number.isFinite(header.createdAt)) out.createdAt = header.createdAt
  if (typeof header.origin === 'string' && ORIGINS.has(header.origin)) out.origin = header.origin
  if (typeof header.parentSession === 'string' && isValidSessionId(header.parentSession)) {
    out.parentSession = header.parentSession
  }
  if (typeof header.isSeeded === 'boolean') out.isSeeded = header.isSeeded
  if (typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth)) {
    out.delegationDepth = header.delegationDepth
  }
  if (typeof header.agentPreset === 'string' && header.agentPreset.length <= 200) {
    out.agentPreset = header.agentPreset
  }
  return { ok: true, value: out }
}

/** Validate a member header snapshot. @param {unknown} header @param {string} sessionId @returns {boolean} */
function validHeader(header, sessionId) {
  if (!isRecord(header) || header.id !== sessionId) return false
  if (header.cwd !== undefined && (typeof header.cwd !== 'string' || header.cwd.length > 4096)) return false
  if (header.createdAt !== undefined && !(typeof header.createdAt === 'number' && Number.isFinite(header.createdAt))) return false
  if (header.origin !== undefined && !ORIGINS.has(header.origin)) return false
  if (header.parentSession !== undefined && !isValidSessionId(header.parentSession)) return false
  if (header.isSeeded !== undefined && typeof header.isSeeded !== 'boolean') return false
  if (header.delegationDepth !== undefined && !(typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth))) return false
  if (header.agentPreset !== undefined && (typeof header.agentPreset !== 'string' || header.agentPreset.length > 200)) return false
  return true
}

/** Validate a nullable workspace reference. @param {unknown} workspace @returns {boolean} */
function validWorkspaceRef(workspace) {
  if (workspace === null || workspace === undefined) return true
  if (!isRecord(workspace)) return false
  if (workspace.workspaceId !== null && workspace.workspaceId !== undefined) {
    if (typeof workspace.workspaceId !== 'string' || workspace.workspaceId.length === 0 || workspace.workspaceId.length > 200) return false
  }
  if (workspace.workspaceTitle !== null && workspace.workspaceTitle !== undefined) {
    if (typeof workspace.workspaceTitle !== 'string' || workspace.workspaceTitle.length > 300) return false
  }
  if (workspace.nextSessionId !== null && workspace.nextSessionId !== undefined) {
    if (!isValidSessionId(workspace.nextSessionId)) return false
  }
  return true
}

/**
 * Strictly validate a parsed batch journal.
 * @param {unknown} raw - parsed JSON.
 * @param {string} expectedBatchId - directory name the journal was read from.
 * @returns {{ ok: true, batch: object } | { ok: false, reason: string }} result.
 */
export function validateBatch(raw, expectedBatchId) {
  if (!isRecord(raw)) return { ok: false, reason: 'not-object' }
  if (raw.schema !== BATCH_SCHEMA) return { ok: false, reason: 'schema' }
  if (raw.batchId !== expectedBatchId || !isValidBatchId(raw.batchId)) return { ok: false, reason: 'batch-id' }
  if (typeof raw.state !== 'string' || !BATCH_STATES.includes(raw.state)) return { ok: false, reason: 'state' }
  if (!(typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt >= 0)) {
    return { ok: false, reason: 'created-at' }
  }
  if (!isTimestampOrNull(raw.committedAt) || !isTimestampOrNull(raw.expiresAt) || !isTimestampOrNull(raw.deletedAt)) {
    return { ok: false, reason: 'timestamps' }
  }
  if (!(typeof raw.retentionDays === 'number' && Number.isSafeInteger(raw.retentionDays) && raw.retentionDays >= 1 && raw.retentionDays <= 3650)) {
    return { ok: false, reason: 'retention' }
  }
  if (raw.requestId !== null && raw.requestId !== undefined) {
    if (typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)) return { ok: false, reason: 'request-id' }
  }
  if (typeof raw.pluginVersion !== 'string' || raw.pluginVersion.length > 40) return { ok: false, reason: 'plugin-version' }
  if (raw.dshVersion !== null && raw.dshVersion !== undefined) {
    if (typeof raw.dshVersion !== 'string' || raw.dshVersion.length > 60) return { ok: false, reason: 'dsh-version' }
  }
  if (typeof raw.title !== 'string' || raw.title.length > 300) return { ok: false, reason: 'title' }
  if (raw.stoppedWork !== undefined && typeof raw.stoppedWork !== 'boolean') return { ok: false, reason: 'stopped-work' }
  if (!isValidSessionId(raw.rootSessionId)) return { ok: false, reason: 'root-session-id' }
  if (!validWorkspaceRef(raw.workspace)) return { ok: false, reason: 'workspace' }

  if (!Array.isArray(raw.members) || raw.members.length === 0 || raw.members.length > MAX_MEMBERS) {
    return { ok: false, reason: 'members' }
  }
  /** @type {Map<string, any>} */
  const byId = new Map()
  /** @type {Set<number>} */
  const orders = new Set()
  let rootCount = 0
  let subagentCount = 0
  let memberBytes = 0
  for (const member of raw.members) {
    if (!isRecord(member)) return { ok: false, reason: 'member' }
    if (!isValidSessionId(member.sessionId)) return { ok: false, reason: 'member-id' }
    if (byId.has(member.sessionId)) return { ok: false, reason: 'member-duplicate' }
    if (member.role !== 'root' && member.role !== 'subagent') return { ok: false, reason: 'member-role' }
    if (member.role === 'root') {
      rootCount += 1
      if (member.sessionId !== raw.rootSessionId) return { ok: false, reason: 'root-mismatch' }
      if (member.parentSessionId !== null && member.parentSessionId !== undefined) return { ok: false, reason: 'root-parent' }
      if (member.depth !== 0) return { ok: false, reason: 'root-depth' }
    } else {
      subagentCount += 1
      if (!isValidSessionId(member.parentSessionId)) return { ok: false, reason: 'subagent-parent' }
    }
    if (typeof member.order !== 'number' || !Number.isSafeInteger(member.order) || member.order < 0 || member.order >= raw.members.length) {
      return { ok: false, reason: 'member-order' }
    }
    if (orders.has(member.order)) return { ok: false, reason: 'order-duplicate' }
    orders.add(member.order)
    if (typeof member.depth !== 'number' || !Number.isSafeInteger(member.depth) || member.depth < 0 || member.depth > 50) {
      return { ok: false, reason: 'member-depth' }
    }
    if (!isRecord(member.header) || !validHeader(member.header, member.sessionId)) return { ok: false, reason: 'header' }
    if (member.role === 'subagent' && member.header.origin !== 'subagent') return { ok: false, reason: 'subagent-origin' }
    if (!isRecord(member.dir)) return { ok: false, reason: 'dir' }
    if (typeof member.dir.slug !== 'string' || !SLUG_RE.test(member.dir.slug)) return { ok: false, reason: 'dir-slug' }
    let expectedEncoded
    try {
      expectedEncoded = encodeSegment(member.sessionId)
    } catch {
      return { ok: false, reason: 'dir-encoded' }
    }
    if (member.dir.encoded !== expectedEncoded || member.dir.encoded !== member.sessionId) {
      return { ok: false, reason: 'dir-encoded' }
    }
    if (!MEMBER_DIR_STATES.has(member.dir.state)) return { ok: false, reason: 'dir-state' }
    if (!isCount(member.dir.bytes)) return { ok: false, reason: 'dir-bytes' }
    memberBytes += member.dir.bytes
    if (!Array.isArray(member.dir.generations) || member.dir.generations.length > MAX_FILES_PER_MEMBER) {
      return { ok: false, reason: 'dir-generations' }
    }
    for (const name of member.dir.generations) {
      if (!isSessionLogName(name)) return { ok: false, reason: 'dir-generation' }
    }
    if (!validWorkspaceRef(member.workspace)) return { ok: false, reason: 'member-workspace' }
    if (!isRecord(member.prior) || typeof member.prior.archived !== 'boolean' || typeof member.prior.pinned !== 'boolean') {
      return { ok: false, reason: 'member-prior' }
    }
    byId.set(member.sessionId, member)
  }
  if (orders.size !== raw.members.length) return { ok: false, reason: 'member-order' }
  if (rootCount > 1) return { ok: false, reason: 'root-count' }
  // Order must be unique and contiguous from 0.
  for (let index = 0; index < raw.members.length; index += 1) {
    if (!orders.has(index)) return { ok: false, reason: 'member-order' }
  }
  // Subagent parents must resolve to the root or another member.
  for (const member of raw.members) {
    if (member.role !== 'subagent') continue
    if (member.parentSessionId !== raw.rootSessionId && !byId.has(member.parentSessionId)) {
      return { ok: false, reason: 'subagent-parent' }
    }
  }
  if (raw.members[0].role !== 'root' && raw.members.some(member => member.role === 'root')) {
    return { ok: false, reason: 'root-order' }
  }
  if (raw.members.some(member => member.role === 'root') && raw.members[0].sessionId !== raw.rootSessionId) {
    return { ok: false, reason: 'root-order' }
  }

  if (!isRecord(raw.counts) || !isCount(raw.counts.members) || !isCount(raw.counts.subagents) || !isCount(raw.counts.bytes)) {
    return { ok: false, reason: 'counts' }
  }
  if (raw.counts.members !== raw.members.length || raw.counts.subagents !== subagentCount) {
    return { ok: false, reason: 'counts-mismatch' }
  }

  // schedule: optional audit snapshot.
  const schedule = raw.schedule ?? { removedActive: [], removedOther: [] }
  if (!isRecord(schedule) || !Array.isArray(schedule.removedActive) || !Array.isArray(schedule.removedOther)) {
    return { ok: false, reason: 'schedule' }
  }
  for (const entry of [...schedule.removedActive, ...schedule.removedOther]) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 200) {
      return { ok: false, reason: 'schedule-entry' }
    }
    if (entry.title !== undefined && (typeof entry.title !== 'string' || entry.title.length > 300)) {
      return { ok: false, reason: 'schedule-entry' }
    }
    if (entry.status !== undefined && typeof entry.status !== 'string') return { ok: false, reason: 'schedule-entry' }
  }

  const warnings = raw.warnings ?? []
  if (!Array.isArray(warnings) || warnings.length > 50 || warnings.some(item => typeof item !== 'string' || item.length > 200)) {
    return { ok: false, reason: 'warnings' }
  }

  return {
    ok: true,
    batch: {
      ...raw,
      requestId: raw.requestId ?? null,
      dshVersion: raw.dshVersion ?? null,
      workspace: raw.workspace ?? null,
      stoppedWork: raw.stoppedWork === true,
      schedule,
      warnings: [...warnings],
      counts: {
        members: raw.members.length,
        subagents: subagentCount,
        bytes: raw.counts.bytes,
      },
      // Keep the computed member-file total available for views.
      _memberBytes: memberBytes,
    },
  }
}

/**
 * Read and validate one journal.
 * @param {string} trashRoot - recycle-bin root.
 * @param {string} batchId - batch directory name.
 * @returns {Promise<{ exists: boolean, invalid: boolean, reason?: string, batch?: object, dirExists: boolean }>} read result.
 */
export async function readBatchJournal(trashRoot, batchId) {
  if (!isValidBatchId(batchId)) return { exists: false, invalid: false, dirExists: false }
  const dirInfo = await lstatMaybe(batchDirPath(trashRoot, batchId))
  if (dirInfo === undefined) return { exists: false, invalid: false, dirExists: false }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return { exists: true, invalid: true, reason: 'batch-dir-link', dirExists: false }
  }
  const parsed = await readJsonFile(batchJsonPath(trashRoot, batchId))
  if (!parsed.ok) {
    return { exists: true, invalid: true, reason: parsed.missing ? 'missing-journal' : 'unreadable-journal', dirExists: true }
  }
  const validated = validateBatch(parsed.value, batchId)
  if (!validated.ok) return { exists: true, invalid: true, reason: validated.reason, dirExists: true }
  return { exists: true, invalid: false, batch: validated.batch, dirExists: true }
}

/**
 * Atomically write a journal.
 * @param {string} trashRoot - recycle-bin root.
 * @param {object} batch - journal; its `batchId` must be valid.
 * @returns {Promise<void>} resolves once durable.
 */
export async function writeBatchJournal(trashRoot, batch) {
  if (!isValidBatchId(batch?.batchId)) throw new HostError('trash-write-failed', { reason: 'batch-id' })
  // Strip internal helper fields before persisting.
  const { _memberBytes, ...persisted } = /** @type {any} */ (batch)
  await atomicWriteJson(batchJsonPath(trashRoot, batch.batchId), persisted)
}

/**
 * List batch directory names that match the generated batch-id format.
 * @param {string} trashRoot - recycle-bin root.
 * @returns {Promise<string[]>} directory names (unsorted).
 */
export async function listBatchIds(trashRoot) {
  let entries
  try {
    entries = await readdir(trashRoot, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const names = []
  for (const entry of entries) {
    if (!BATCH_ID_RE.test(entry.name)) continue
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    names.push(entry.name)
  }
  return names
}

/**
 * Scan every batch directory (valid or invalid), skipping anything that is
 * not a batch-id-named directory. Never throws for an absent trash root.
 * @param {string} trashRoot - recycle-bin root.
 * @returns {Promise<Array<{ batchId: string, dirMtime: number, exists: boolean, invalid: boolean, reason?: string, batch?: object }>>} scan results.
 */
export async function scanBatches(trashRoot) {
  const names = await listBatchIds(trashRoot)
  const out = []
  for (const batchId of names) {
    let dirMtime = 0
    try {
      const info = await lstatMaybe(batchDirPath(trashRoot, batchId))
      dirMtime = info?.mtimeMs ?? 0
    } catch {
      dirMtime = 0
    }
    try {
      const read = await readBatchJournal(trashRoot, batchId)
      if (!read.exists) continue
      out.push({ batchId, dirMtime, exists: true, invalid: read.invalid, reason: read.reason, batch: read.batch })
    } catch {
      out.push({ batchId, dirMtime, exists: true, invalid: true, reason: 'read-error' })
    }
  }
  return out
}

/**
 * Find a committed/committing batch recorded with the same idempotency key.
 * @param {string} trashRoot - recycle-bin root.
 * @param {string} requestId - idempotency key.
 * @returns {Promise<{ batch: object, dirMtime: number } | undefined>} matching batch.
 */
export async function findBatchByRequestId(trashRoot, requestId) {
  if (typeof requestId !== 'string' || requestId.length === 0) return undefined
  const scanned = await scanBatches(trashRoot)
  for (const entry of scanned) {
    if (entry.invalid || entry.batch === undefined) continue
    if (entry.batch.requestId === requestId) return { batch: entry.batch, dirMtime: entry.dirMtime }
  }
  return undefined
}

/**
 * Build the safe `listTrash` view for a valid batch (no paths).
 * @param {object} batch - validated journal.
 * @param {{ config?: object }} [options] - view options.
 * @returns {object} batch view.
 */
export function batchView(batch, options = {}) {
  const rootMember = batch.members.find(member => member.role === 'root')
  const workspace = batch.workspace ?? rootMember?.workspace ?? null
  const subagentCount = batch.members.filter(member => member.role === 'subagent').length
  const deletedAt = Number.isFinite(batch.deletedAt)
    ? batch.deletedAt
    : Number.isFinite(batch.committedAt)
      ? batch.committedAt
      : batch.createdAt
  const warnings = new Set(batch.warnings ?? [])
  if (batch.state === 'restore-conflict') warnings.add('session-delete/restore-conflict')
  if (batch.state === 'purge-failed') warnings.add('session-delete/purge-failed')
  return {
    batchId: batch.batchId,
    state: batch.state,
    title: batch.title.length > 0 ? batch.title : batch.batchId,
    workspaceId: workspace?.workspaceId ?? null,
    workspaceTitle: workspace?.workspaceTitle ?? null,
    deletedAt,
    expiresAt: Number.isFinite(batch.expiresAt) ? batch.expiresAt : null,
    retentionDays: batch.retentionDays,
    sessionCount: batch.members.length,
    subagentCount,
    bytes: Number.isFinite(batch.counts?.bytes) ? batch.counts.bytes : (batch._memberBytes ?? 0),
    invalid: false,
    warnings: [...warnings].map(code => ({ code })),
  }
}

/**
 * Build a safe view for a malformed batch directory (never exposes paths).
 * @param {object} input - fallback facts.
 * @returns {object} batch view flagged invalid.
 */
export function invalidBatchView({ batchId, dirMtime = 0, retentionDays = 7, reason = 'invalid' }) {
  const deletedAt = Number.isFinite(dirMtime) && dirMtime > 0 ? Math.floor(dirMtime) : 0
  return {
    batchId,
    state: 'invalid',
    title: batchId,
    workspaceId: null,
    workspaceTitle: null,
    deletedAt,
    expiresAt: deletedAt > 0 ? deletedAt + retentionDays * 86400_000 : null,
    retentionDays,
    sessionCount: 0,
    subagentCount: 0,
    bytes: 0,
    invalid: true,
    warnings: [{ code: 'session-delete/invalid-batch' }, { code: `session-delete/${reason}` }],
  }
}

/** @param {object} batch - validated journal. @returns {string[]} member session ids in order. */
export function memberSessionIds(batch) {
  return batch.members.map(member => member.sessionId)
}

/** @param {object} batch - validated journal. @returns {string[]} subagent ids in order. */
export function batchSubagentIds(batch) {
  return batch.members.filter(member => member.role === 'subagent').map(member => member.sessionId)
}

/**
 * Measure the on-disk size of a trashed session directory.
 * @param {string} trashRoot - recycle-bin root.
 * @param {object} member - journal member.
 * @returns {Promise<number>} bytes (0 when absent).
 */
export async function measureTrashedMember(trashRoot, batchId, member) {
  const dir = trashedSessionDir(trashRoot, batchId, member.dir.slug, member.dir.encoded)
  const measured = await measureTree(dir)
  return measured.bytes
}
