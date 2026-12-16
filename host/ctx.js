/**
 * Defensive access to optional Cordis services and the redacted logger.
 *
 * Log lines only ever contain truncated session ids, batch ids, counts and
 * stable error codes: never absolute paths, session titles or log content.
 *
 * @module session-delete/host/ctx
 */

/**
 * Read a service by key without letting a missing or throwing accessor break
 * the caller. Falls back to a plain property for minimal contexts.
 * @param {any} ctx - plugin or fake context.
 * @param {string} name - service key (`sessions`, `agents`, `schedule`, ...).
 * @returns {any} service or undefined.
 */
export function serviceOf(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch {
    /* a throwing accessor is treated as absent */
  }
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {
    /* ignore */
  }
  return undefined
}

/** @param {unknown} id - session id. @returns {string} short, log-safe id. */
export function safeId(id) {
  if (typeof id !== 'string') return '?'
  return id.length <= 24 ? id : `${id.slice(0, 12)}\u2026`
}

/**
 * A tiny logger that swallows logger failures and never formats paths.
 * @param {any} ctx - plugin context.
 * @returns {{ warn: (message: string) => void, info: (message: string) => void, debug: (message: string) => void }} logger.
 */
export function createLog(ctx) {
  const write = (level, message) => {
    try {
      const logger = ctx?.logger
      const fn = logger?.[level]
      if (typeof fn === 'function') fn.call(logger, `session-delete: ${message}`)
    } catch {
      /* logging must never fail an operation */
    }
  }
  return {
    warn: message => write('warn', message),
    info: message => write('info', message),
    debug: message => write('debug', message),
  }
}

/**
 * Emit `api-session/removed` for one session; listener failures are contained.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - session whose row should disappear.
 * @param {{ warn: (message: string) => void }} log - redacted logger.
 * @returns {boolean} whether the emit call was accepted.
 */
export function emitRemoved(ctx, sessionId, log) {
  try {
    if (typeof ctx?.emit !== 'function') return false
    ctx.emit('api-session/removed', sessionId)
    return true
  } catch {
    log?.warn?.(`could not publish the removal of session ${safeId(sessionId)}`)
    return false
  }
}
