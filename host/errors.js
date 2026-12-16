/**
 * Stable error codes and the wire envelope used by POST /api/session-delete.
 *
 * Responses only ever carry a stable code, a safe English summary and a small
 * set of non-sensitive details (session ids, counts, timeout budgets, batch
 * ids, conflicting ids). Absolute paths, stack traces and session content are
 * never placed in an error.
 *
 * @module session-delete/host/errors
 */

/** Error codes accepted by the Host (without the `session-delete/` prefix). */
export const ERROR_CODES = Object.freeze(new Set([
  'bad-request',
  'invalid-session-id',
  'not-found',
  'unreadable-log',
  'path-invalid',
  'symlink-refused',
  'live-session',
  'active-work',
  'stop-timeout',
  'stop-failed',
  'release-unsupported',
  'release-failed',
  'move-failed',
  'rollback-failed',
  'trash-write-failed',
  'trash-busy',
  'busy',
  'unsupported-version',
  'subagent-cascade-required',
  'subagent-not-root',
  'restore-not-found',
  'restore-conflict',
  'restore-unavailable',
  'purge-failed',
  'forbidden',
  'internal',
]))

const SAFE_MESSAGES = Object.freeze({
  'bad-request': 'The request is not valid.',
  'invalid-session-id': 'The session id is not valid.',
  'not-found': 'The session was not found.',
  'unreadable-log': 'The session log could not be read.',
  'path-invalid': 'The session directory could not be verified.',
  'symlink-refused': 'A link was found where a real directory or file is required.',
  'live-session': 'The session is still resident in memory.',
  'active-work': 'The session still has running work.',
  'stop-timeout': 'Running work did not stop in time; nothing was changed.',
  'stop-failed': 'Running work could not be stopped; nothing was changed.',
  'release-unsupported': 'This DSH version does not expose a safe way to release a live session; nothing was changed.',
  'release-failed': 'The live session could not be released; nothing was changed.',
  'move-failed': 'The session directory could not be moved; the delete was rolled back.',
  'rollback-failed': 'The delete could not be rolled back completely; the batch was kept for recovery.',
  'trash-write-failed': 'The trash batch could not be written; nothing was changed.',
  'trash-busy': 'The trash is busy; try again.',
  'busy': 'Another operation is already in progress; try again.',
  'unsupported-version': 'The session format is newer than this plugin supports.',
  'subagent-cascade-required': 'The session has subagent descendants; include them to delete it.',
  'subagent-not-root': 'A subagent session is deleted together with its root session.',
  'restore-not-found': 'The trash batch was not found or has already been restored.',
  'restore-conflict': 'One or more sessions already exist; nothing was overwritten.',
  'restore-unavailable': 'The trash batch cannot be restored in its current state.',
  'purge-failed': 'The trash batch could not be permanently deleted.',
  'forbidden': 'Permanent deletion is disabled by configuration.',
  'internal': 'An unexpected internal error occurred.',
})

/** Keys allowed inside `error.details`; everything else is dropped before sending. */
const SAFE_DETAIL_KEYS = Object.freeze(new Set([
  'sessionId',
  'sessionIds',
  'conflictingSessionIds',
  'batchId',
  'timeoutMs',
  'count',
  'reason',
  'state',
  'field',
  'retryable',
  'op',
  'livePolicy',
  'worker',
  'blocked',
]))

/** Prefix for every code on the wire. */
export const CODE_PREFIX = 'session-delete/'

/** A Host failure with a stable code and safe details. */
export class HostError extends Error {
  /**
   * @param {string} code - one of {@link ERROR_CODES}.
   * @param {Record<string, unknown>} [details] - safe detail fields.
   * @param {string} [message] - safe English override.
   */
  constructor(code, details, message) {
    const known = ERROR_CODES.has(code) ? code : 'internal'
    super(typeof message === 'string' && message.length > 0 ? message : SAFE_MESSAGES[known])
    this.name = 'HostError'
    this.code = known
    this.details = sanitizeDetails(details)
  }
}

/**
 * Create a {@link HostError}.
 * @param {string} code - error code without prefix.
 * @param {Record<string, unknown>} [details] - safe details.
 * @param {string} [message] - safe message override.
 * @returns {HostError} the error.
 */
export function hostError(code, details, message) {
  return new HostError(code, details, message)
}

/**
 * Keep only whitelisted, non-sensitive detail fields.
 * @param {unknown} details - candidate details.
 * @returns {Record<string, unknown> | undefined} sanitized details, or undefined.
 */
export function sanitizeDetails(details) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return undefined
  const out = {}
  for (const [key, value] of Object.entries(details)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue
    if (value === undefined || value === null) continue
    if (typeof value === 'string') {
      out[key] = value.slice(0, 240)
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    } else if (Array.isArray(value)) {
      out[key] = value.filter(item => typeof item === 'string').map(item => item.slice(0, 240)).slice(0, 200)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Convert any thrown value into the wire error object.
 * @param {unknown} error - thrown value.
 * @returns {{ code: string, message: string, details?: Record<string, unknown> }} wire error.
 */
export function toWireError(error) {
  if (error instanceof HostError) {
    const wire = { code: CODE_PREFIX + error.code, message: error.message }
    if (error.details !== undefined) wire.details = error.details
    return wire
  }
  return { code: CODE_PREFIX + 'internal', message: SAFE_MESSAGES.internal }
}

/**
 * Build a failure envelope.
 * @param {unknown} error - thrown value or HostError.
 * @param {string} [overrideCode] - force a safe code for protocol errors.
 * @returns {{ ok: false, error: object }} envelope.
 */
export function failureEnvelope(error, overrideCode) {
  const wire = toWireError(error)
  if (typeof overrideCode === 'string' && ERROR_CODES.has(overrideCode)) {
    wire.code = CODE_PREFIX + overrideCode
    if (wire.code === CODE_PREFIX + 'bad-request' && wire.message === SAFE_MESSAGES.internal) {
      wire.message = SAFE_MESSAGES['bad-request']
    }
  }
  return { ok: false, error: wire }
}

/**
 * Build a success envelope.
 * @param {unknown} value - operation value.
 * @returns {{ ok: true, value: unknown }} envelope.
 */
export function successEnvelope(value) {
  return { ok: true, value }
}

/**
 * JSON response with no-store caching.
 * @param {unknown} body - JSON-serializable envelope.
 * @param {number} [status] - HTTP status.
 * @returns {Response} fetch response.
 */
export function jsonResponse(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}
