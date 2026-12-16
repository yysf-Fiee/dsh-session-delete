/**
 * Configuration resolution for the Host half of the session-trash plugin.
 *
 * The plugin deliberately has no schema library dependency: every key is
 * optional, invalid scalar values fall back to their documented defaults (with
 * a warning), and an unsafe `trashRoot` fails plugin startup closed instead of
 * silently pointing the recycle bin at an unexpected directory.
 *
 * @module session-delete/host/config
 */

import os from 'node:os'
import path from 'node:path'

/** Plugin version recorded in batch journals (keep in sync with package.json). */
export const PLUGIN_VERSION = '0.1.0'

/** Documented defaults (CONTRACT.md §3.8). */
export const DEFAULTS = Object.freeze({
  retentionDays: 7,
  livePolicy: 'auto',
  stopTimeoutMs: 15000,
  maxBatchItems: 100,
  purgeOnStartup: true,
  maintenanceIntervalMinutes: 60,
  reconcileOrphans: true,
  cleanScheduleTasks: 'all-targeting',
  allowPermanentDelete: true,
})

/** Numeric ranges, inclusive; values are floored and clamped. */
export const RANGES = Object.freeze({
  retentionDays: [1, 3650],
  stopTimeoutMs: [1000, 120000],
  maxBatchItems: [1, 500],
  maintenanceIntervalMinutes: [1, 1440],
})

export const LIVE_POLICIES = Object.freeze(['auto', 'refuse', 'archive-and-delete'])
export const CLEAN_SCHEDULE_POLICIES = Object.freeze(['active-only', 'all-targeting', 'none'])

/** Raised for an explicit, unsafe configuration; fails plugin startup (fail-closed). */
export class ConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
    this.code = 'session-delete/config-invalid'
  }
}

/**
 * Resolve the Harness home exactly like the launcher: `$DSH_HOME` when set and
 * non-blank, otherwise `~/.dsh`.
 * @param {Record<string, string | undefined>} [env] - environment source.
 * @returns {string} absolute home directory.
 */
export function resolveDshHome(env = process.env) {
  const configured = env !== null && typeof env === 'object' ? env.DSH_HOME : undefined
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return path.resolve(configured.trim())
  }
  return path.join(os.homedir(), '.dsh')
}

/** Default recycle-bin root for a home directory. */
export function defaultTrashRoot(dshHome) {
  return path.join(dshHome, 'data', 'session-delete', 'trash')
}

/** Projection-cache directory whose per-session files are cleaned on purge. */
export function projectionCacheDir(dshHome) {
  return path.join(dshHome, 'storages', 'session_projcache', 'sessions')
}

function normalizeInteger(raw, key, warnings) {
  const [min, max] = RANGES[key]
  if (raw === undefined || raw === null) return DEFAULTS[key]
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    warnings.push(`session-delete: config '${key}' is not a number; using default`)
    return DEFAULTS[key]
  }
  const floored = Math.floor(raw)
  const clamped = Math.min(max, Math.max(min, floored))
  if (clamped !== raw) {
    warnings.push(`session-delete: config '${key}' is out of range; clamped to ${clamped}`)
  }
  return clamped
}

function normalizeEnum(raw, key, allowed, warnings) {
  if (raw === undefined || raw === null) return DEFAULTS[key]
  if (typeof raw === 'string' && allowed.includes(raw)) return raw
  warnings.push(`session-delete: config '${key}' is not recognised; using default`)
  return DEFAULTS[key]
}

function normalizeBoolean(raw, key, warnings) {
  if (raw === undefined || raw === null) return DEFAULTS[key]
  if (typeof raw === 'boolean') return raw
  warnings.push(`session-delete: config '${key}' is not a boolean; using default`)
  return DEFAULTS[key]
}

/**
 * Manually validate and default the plugin configuration.
 *
 * Scalar mistakes never prevent the plugin from loading: they are replaced by
 * documented defaults and surfaced as warnings. An explicit `trashRoot` that is
 * relative or blank-but-set, and a `trashRoot` that lands inside the sessions
 * root, are configuration errors that throw (the plugin refuses to delete
 * rather than risk pointing the recycle bin at session data).
 *
 * @param {unknown} raw - value supplied by Cordis `config`.
 * @param {{ env?: Record<string, string | undefined>, sessionsRoot?: string }} [options]
 * @returns {{ config: object, warnings: string[], dshHome: string, paths: object }}
 */
export function normalizeConfig(raw, options = {}) {
  const env = options.env ?? process.env
  const dshHome = resolveDshHome(env)
  const warnings = []
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    warnings.push('session-delete: config is not an object; using defaults')
  }

  const config = {
    retentionDays: normalizeInteger(source.retentionDays, 'retentionDays', warnings),
    livePolicy: normalizeEnum(source.livePolicy, 'livePolicy', LIVE_POLICIES, warnings),
    stopTimeoutMs: normalizeInteger(source.stopTimeoutMs, 'stopTimeoutMs', warnings),
    maxBatchItems: normalizeInteger(source.maxBatchItems, 'maxBatchItems', warnings),
    purgeOnStartup: normalizeBoolean(source.purgeOnStartup, 'purgeOnStartup', warnings),
    maintenanceIntervalMinutes: normalizeInteger(
      source.maintenanceIntervalMinutes, 'maintenanceIntervalMinutes', warnings,
    ),
    reconcileOrphans: normalizeBoolean(source.reconcileOrphans, 'reconcileOrphans', warnings),
    cleanScheduleTasks: normalizeEnum(
      source.cleanScheduleTasks, 'cleanScheduleTasks', CLEAN_SCHEDULE_POLICIES, warnings,
    ),
    allowPermanentDelete: normalizeBoolean(source.allowPermanentDelete, 'allowPermanentDelete', warnings),
    // v1 only implements the default abort-on-timeout policy. `proceed` is not
    // supported and is always reduced to `abort`; the key is accepted for
    // forward-compatible config files.
    stopTimeoutPolicy: 'abort',
    trashRoot: undefined,
  }

  if (source.stopTimeoutPolicy !== undefined && source.stopTimeoutPolicy !== 'abort') {
    warnings.push("session-delete: config 'stopTimeoutPolicy' is not supported in v1; using 'abort'")
  }

  // Explicit trashRoot: absolute only, and never inside the sessions root.
  let trashRoot
  if (source.trashRoot !== undefined && source.trashRoot !== null && source.trashRoot !== '') {
    if (typeof source.trashRoot !== 'string' || source.trashRoot.trim().length === 0) {
      throw new ConfigError('session-delete: config trashRoot must be a non-empty absolute directory path')
    }
    trashRoot = path.resolve(source.trashRoot.trim())
    if (!path.isAbsolute(source.trashRoot.trim())) {
      throw new ConfigError('session-delete: config trashRoot must be an absolute directory path')
    }
    if (trashRoot.includes('\u0000')) {
      throw new ConfigError('session-delete: config trashRoot is not a valid directory path')
    }
  }

  const sessionsRoot = path.resolve(
    typeof options.sessionsRoot === 'string' && options.sessionsRoot.length > 0
      ? options.sessionsRoot
      : path.join(dshHome, 'sessions'),
  )

  const resolvedTrashRoot = trashRoot ?? defaultTrashRoot(dshHome)
  assertDisjointRoots({ sessionsRoot, trashRoot: resolvedTrashRoot, explicit: trashRoot !== undefined })
  config.trashRoot = resolvedTrashRoot

  return {
    config,
    warnings,
    dshHome,
    paths: {
      dshHome,
      sessionsRoot,
      trashRoot: resolvedTrashRoot,
      cacheDir: projectionCacheDir(dshHome),
    },
  }
}

/**
 * Compare two absolute paths using the platform's case rules.
 * @param {string} left - first path.
 * @param {string} right - second path.
 * @param {string} [platform] - platform id (defaults to the current one).
 * @returns {boolean} whether both name the same location.
 */
export function samePath(left, right, platform = process.platform) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  if (platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

/**
 * Whether `child` is strictly below `parent` (both absolute).
 * @param {string} parent - prospective ancestor.
 * @param {string} child - prospective descendant.
 * @param {string} [platform] - platform id.
 * @returns {boolean} true when `child` is inside `parent`.
 */
export function isPathInside(parent, child, platform = process.platform) {
  const rel = path.relative(parent, child)
  if (rel === '' || rel === '.' || rel === '..') return false
  if (rel.startsWith('..' + path.sep) || rel.startsWith('../')) return false
  if (path.isAbsolute(rel)) return false
  return platform === 'win32' ? rel.toLowerCase() !== '' : rel !== ''
}

/**
 * Fail closed when the recycle bin and the session store overlap. A root that
 * is a configured symlink is resolved when it already exists.
 * @param {{ sessionsRoot: string, trashRoot: string, explicit?: boolean }} roots - absolute roots.
 * @returns {void}
 * @throws {ConfigError} when the trash root sits inside (or equals) the sessions root.
 */
export function assertDisjointRoots({ sessionsRoot, trashRoot, explicit = false }) {
  const tag = explicit ? 'config trashRoot' : 'trash root'
  if (samePath(sessionsRoot, trashRoot)) {
    throw new ConfigError(`session-delete: ${tag} must not be the sessions root`)
  }
  if (isPathInside(sessionsRoot, trashRoot)) {
    throw new ConfigError(`session-delete: ${tag} must not be inside the sessions root`)
  }
}
