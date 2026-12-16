/**
 * Identifier, path and title rules for the session-trash Host.
 *
 * Session ids are validated against a strict whitelist and must encode to
 * themselves; every session directory is located exclusively from
 * `sessionPersistence.stat(id).location.path` and re-verified with `lstat` and
 * `realpath` to be exactly `<sessionsRoot>/<projectSlug>/<encodedId>`. Batch
 * journal paths (`slug`, `encoded`) are re-validated again on restore, so a
 * tampered batch.json can never direct a move or delete outside the roots.
 *
 * @module session-delete/host/paths
 */

import { randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isPathInside, samePath } from './config.js'
import { HostError } from './errors.js'
import { isMissing, lstatMaybe, realpathMaybe } from './fs-util.js'

/** Whitelist for session ids accepted from the wire or a batch journal. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** Windows reserved device names (also rejected with an extension). */
const WINDOWS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

/** Generated batch identity: `b_<UTC YYYYMMDD-HHmmss>_<6hex>`. */
export const BATCH_ID_RE = /^b_\d{8}-\d{6}_[a-f0-9]{6}$/

/**
 * Project directory names produced by the JSONL backend (`projectKey`):
 * `--<slug>--` with escaped units, or `_no-cwd` when the header has no cwd.
 * Bounded so a journal cannot inject an over-long component.
 */
export const SLUG_RE = /^(?:--[A-Za-z0-9._~-]{1,255}--|_no-cwd)$/

/** One canonical generation file (optionally zstd-compressed). */
const SESSION_LOG_RE = /^session(\.[A-Za-z0-9_.-]+)?\.jsonl(\.zstd)?$/

/** DSH-owned auxiliary files inside a session directory. */
const SESSION_LOCK = 'session.lock'

/**
 * Whether an id is a safe session id. Real ids (`<uuid>`, `session-<uuid>`,
 * `session-schedule-<hex>`) pass; path separators, dots-only ids, control
 * characters, trailing dots and Windows device names are refused.
 * @param {unknown} id - candidate id.
 * @returns {boolean} true when safe.
 */
export function isValidSessionId(id) {
  if (typeof id !== 'string') return false
  if (!SESSION_ID_RE.test(id)) return false
  if (id.endsWith('.')) return false
  if (WINDOWS_DEVICE_RE.test(id)) return false
  return true
}

/**
 * Encode one arbitrary string as a single safe path segment, mirroring the
 * JSONL backend's `encodeSegment`. Safe code units stay literal; everything
 * else becomes `~XXXX`; `.` and `..` are special-cased. For ids admitted by
 * {@link isValidSessionId} the encoding is always the identity, which is
 * asserted at every path boundary.
 * @param {string} raw - non-empty string.
 * @returns {string} encoded segment.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) out += char
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * @param {unknown} value - candidate batch id.
 * @returns {boolean} whether it matches the generated batch-id format.
 */
export function isValidBatchId(value) {
  return typeof value === 'string' && value.length <= 40 && BATCH_ID_RE.test(value)
}

/**
 * Generate a new batch id from a timestamp.
 * @param {number} [now] - epoch ms.
 * @returns {string} `b_<UTC YYYYMMDD-HHmmss>_<6hex>`.
 */
export function newBatchId(now = Date.now()) {
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  return `b_${stamp}_${randomBytes(3).toString('hex')}`
}

/**
 * @param {string} id - validated session id.
 * @returns {string} a short, display-safe fallback title.
 */
export function shortId(id) {
  if (typeof id !== 'string') return ''
  return id.length <= 12 ? id : `${id.slice(0, 8)}\u2026`
}

/**
 * Snapshot a user-visible title: strip control characters, trim, bound to 300
 * characters. Never used as a path or log format string.
 * @param {unknown} value - candidate title.
 * @param {number} [max] - maximum length.
 * @returns {string} sanitized title (may be empty).
 */
export function clipTitle(value, max = 300) {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned
}

/**
 * Whether a file name is a canonical session log generation.
 * @param {string} name - file name.
 * @returns {boolean} true for `session[.vN].jsonl[.zstd]`.
 */
export function isSessionLogName(name) {
  return typeof name === 'string' && SESSION_LOG_RE.test(name)
}

/**
 * Whether a file name is a DSH-owned auxiliary file (`session.lock`, `*.tmp`).
 * @param {string} name - file name.
 * @returns {boolean} true when allowed next to a log.
 */
export function isAuxSessionName(name) {
  if (typeof name !== 'string') return false
  if (name === SESSION_LOCK) return true
  if (name.endsWith('.tmp')) return true
  return false
}

/**
 * Whether a project slug is safe and shaped like a `projectKey` output.
 * @param {unknown} slug - directory name.
 * @returns {boolean} true when safe.
 */
export function isValidSlug(slug) {
  if (typeof slug !== 'string') return false
  if (slug === '.' || slug === '..') return false
  if (slug.includes('/') || slug.includes('\\') || slug.includes('\u0000')) return false
  return SLUG_RE.test(slug)
}

/**
 * Compare a path component to a validated id using the platform's case rules.
 * @param {string} actual - path component on disk.
 * @param {string} expected - validated id.
 * @param {string} [platform] - platform id.
 * @returns {boolean} whether they match.
 */
function sameComponent(actual, expected, platform = process.platform) {
  if (platform === 'win32') return actual.toLowerCase() === expected.toLowerCase()
  return actual === expected
}

/**
 * Verify that a session's materialized directory is genuinely its own:
 * exactly two levels below the sessions root, the encoded id matches, the
 * directory is not a link, and its real path stays under the real root.
 *
 * @param {object} input - verification input.
 * @param {string} input.sessionId - validated session id.
 * @param {string} input.locationPath - `stat(id).location.path`.
 * @param {string} input.sessionsRoot - configured sessions root (absolute).
 * @param {string} [input.platform] - platform id (tests may override).
 * @returns {Promise<{ dir: string, parent: string, slug: string, encoded: string, bytes: number, generations: string[], unknownFiles: number, unknownEntries: number }>} verified directory facts.
 * @throws {HostError} `path-invalid`, `symlink-refused` or `not-found`.
 */
export async function verifySessionDir({ sessionId, locationPath, sessionsRoot, platform = process.platform }) {
  if (!isValidSessionId(sessionId)) throw new HostError('invalid-session-id')
  if (typeof locationPath !== 'string' || locationPath.length === 0) {
    throw new HostError('path-invalid', { reason: 'missing-location' })
  }
  const rootRaw = resolve(sessionsRoot)
  const rootReal = await realpathMaybe(rootRaw)
  if (rootReal === undefined) throw new HostError('path-invalid', { reason: 'root-missing' })

  const logPath = resolve(locationPath)
  const dir = dirname(logPath)
  // Layout must be exactly <root>/<slug>/<encoded>: reject flat layouts, the
  // root itself, and anything deeper.
  const slugDir = dirname(dir)
  const rootDir = dirname(slugDir)
  if (!samePath(rootDir, rootRaw, platform)) {
    throw new HostError('path-invalid', { reason: 'outside-root' })
  }
  const slug = basename(slugDir)
  const encoded = basename(dir)
  if (!isValidSlug(slug)) throw new HostError('path-invalid', { reason: 'bad-slug' })
  let expectedEncoded
  try {
    expectedEncoded = encodeSegment(sessionId)
  } catch {
    throw new HostError('path-invalid', { reason: 'bad-id' })
  }
  if (expectedEncoded !== sessionId || !sameComponent(encoded, sessionId, platform)) {
    throw new HostError('path-invalid', { reason: 'id-mismatch' })
  }
  if (!isSessionLogName(basename(logPath))) {
    throw new HostError('path-invalid', { reason: 'bad-log-name' })
  }

  // The project directory must be a real directory under the root, never a
  // link that redirects the session directory elsewhere.
  const slugInfo = await lstatMaybe(slugDir)
  if (slugInfo === undefined) throw new HostError('path-invalid', { reason: 'slug-missing' })
  if (slugInfo.isSymbolicLink()) throw new HostError('symlink-refused', { sessionId, reason: 'slug-link' })
  if (!slugInfo.isDirectory()) throw new HostError('path-invalid', { reason: 'slug-not-directory' })

  const info = await lstatMaybe(dir)
  if (info === undefined) throw new HostError('not-found', { sessionId })
  if (info.isSymbolicLink()) throw new HostError('symlink-refused', { sessionId })
  if (!info.isDirectory()) throw new HostError('path-invalid', { reason: 'not-directory' })

  const slugReal = await realpathMaybe(slugDir)
  if (slugReal === undefined || !samePath(slugReal, join(rootReal, slug), platform)) {
    throw new HostError('path-invalid', { reason: 'parent-outside-root' })
  }
  const dirReal = await realpathMaybe(dir)
  const expectedReal = join(rootReal, slug, encoded)
  if (dirReal === undefined || !samePath(dirReal, expectedReal, platform)) {
    throw new HostError('path-invalid', { reason: 'escaped-root' })
  }

  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) throw new HostError('not-found', { sessionId })
    throw new HostError('path-invalid', { reason: 'unreadable-dir' })
  }
  let bytes = 0
  /** @type {string[]} */
  const generations = []
  let unknownFiles = 0
  let unknownEntries = 0
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      // A link inside the session directory would be moved as a link (safe for
      // rename) but makes any later permanent delete ambiguous: refuse early.
      throw new HostError('symlink-refused', { sessionId, reason: 'entry-link' })
    }
    if (entry.isDirectory()) throw new HostError('path-invalid', { sessionId, reason: 'subdirectory' })
    if (!entry.isFile()) throw new HostError('path-invalid', { sessionId, reason: 'special-entry' })
    let size = 0
    try {
      size = (await lstatMaybe(full))?.size ?? 0
    } catch {
      /* a file that vanished contributes nothing */
    }
    bytes += size
    if (isSessionLogName(entry.name)) generations.push(entry.name)
    else if (!isAuxSessionName(entry.name)) {
      unknownFiles += 1
      unknownEntries += 1
    }
  }
  if (generations.length === 0 && unknownFiles > 0) {
    throw new HostError('path-invalid', { sessionId, reason: 'no-session-log' })
  }
  generations.sort()
  return { dir, parent: slugDir, slug, encoded, bytes, generations, unknownFiles, unknownEntries }
}

/**
 * Re-validate a journal `slug`/`encoded` pair and compute the restore target
 * under the sessions root. Never trusts journal strings: the slug regex, the
 * encoded-id identity, the absence of a symlinked parent and a pre-existing
 * target are all checked here.
 *
 * @param {object} input - restore target input.
 * @param {string} input.sessionId - validated session id.
 * @param {string} input.slug - journal project slug.
 * @param {string} input.encoded - journal encoded id.
 * @param {string} input.sessionsRoot - configured sessions root.
 * @param {string} [input.platform] - platform id.
 * @returns {Promise<{ target: string, slugDir: string, conflict: boolean }>} resolved target facts.
 * @throws {HostError} `restore-unavailable` for any unsafe or invalid metadata.
 */
export async function resolveRestoreTarget({ sessionId, slug, encoded, sessionsRoot, platform = process.platform }) {
  if (!isValidSessionId(sessionId)) throw new HostError('restore-unavailable', { reason: 'invalid-member' })
  if (!isValidSlug(slug)) throw new HostError('restore-unavailable', { reason: 'invalid-slug' })
  let expected
  try {
    expected = encodeSegment(sessionId)
  } catch {
    throw new HostError('restore-unavailable', { reason: 'invalid-member' })
  }
  if (encoded !== expected || encoded !== sessionId) {
    throw new HostError('restore-unavailable', { reason: 'invalid-member' })
  }
  const rootRaw = resolve(sessionsRoot)
  const target = join(rootRaw, slug, encoded)
  // Ensure the target is exactly two levels below the root (defence in depth).
  if (!samePath(dirname(dirname(target)), rootRaw, platform) || !samePath(dirname(target), join(rootRaw, slug), platform)) {
    throw new HostError('restore-unavailable', { reason: 'target-outside-root' })
  }
  const slugDir = join(rootRaw, slug)
  const slugInfo = await lstatMaybe(slugDir)
  if (slugInfo !== undefined) {
    if (slugInfo.isSymbolicLink()) throw new HostError('restore-unavailable', { reason: 'target-link' })
    if (!slugInfo.isDirectory()) throw new HostError('restore-unavailable', { reason: 'target-not-directory' })
    const rootReal = (await realpathMaybe(rootRaw)) ?? rootRaw
    const slugReal = await realpathMaybe(slugDir)
    if (slugReal === undefined || !samePath(slugReal, join(rootReal, slug), platform)) {
      throw new HostError('restore-unavailable', { reason: 'target-escaped-root' })
    }
  }
  const targetInfo = await lstatMaybe(target)
  return { target, slugDir, conflict: targetInfo !== undefined }
}

/**
 * Validate a journal slug/encoded pair without touching the filesystem.
 * @param {{ sessionId?: unknown, slug?: unknown, encoded?: unknown }} member - journal member.
 * @returns {boolean} whether the pair is safe and self-consistent.
 */
export function isValidJournalDir(member) {
  if (member === null || typeof member !== 'object') return false
  const { sessionId, slug, encoded } = /** @type {any} */ (member)
  if (!isValidSessionId(sessionId) || !isValidSlug(slug)) return false
  if (encoded !== sessionId) return false
  try {
    return encodeSegment(sessionId) === encoded
  } catch {
    return false
  }
}

/**
 * @param {string} root - sessions root.
 * @param {string} slug - validated slug.
 * @param {string} encoded - validated encoded id.
 * @returns {string} session directory path.
 */
export function sessionDirPath(root, slug, encoded) {
  return join(root, slug, encoded)
}

/**
 * Whether an absolute path is safely inside the sessions root (raw or real).
 * @param {string} sessionsRoot - configured root.
 * @param {string} candidate - absolute candidate path.
 * @returns {Promise<boolean>} true when inside (and not equal).
 */
export async function isInsideSessionsRoot(sessionsRoot, candidate) {
  const rootReal = (await realpathMaybe(resolve(sessionsRoot))) ?? resolve(sessionsRoot)
  const candidateReal = (await realpathMaybe(candidate)) ?? resolve(candidate)
  if (samePath(rootReal, candidateReal)) return false
  return isPathInside(rootReal, candidateReal)
}
