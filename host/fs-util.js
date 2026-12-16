/**
 * Filesystem helpers shared by the deletion pipeline and the trash store.
 *
 * Only Node built-ins are used. Every recursive operation is written by hand
 * with `lstat` so a symbolic link or junction is never followed: links are
 * either refused (permanent removal) or reported as errors (cross-volume copy).
 * Same-volume moves use `rename`; `EXDEV` falls back to a verified copy and
 * remove. Short retries absorb transient Windows handle-release windows.
 *
 * @module session-delete/host/fs-util
 */

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  copyFile,
} from 'node:fs/promises'
import { dirname, join, toNamespacedPath } from 'node:path'
import { HostError } from './errors.js'

const IS_WIN = process.platform === 'win32'

/** Transient codes worth a short retry around a rename/unlink. */
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EMFILE', 'ENFILE'])

/** @param {number} ms - delay. @returns {Promise<void>} resolves after the delay. */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

/**
 * Windows long-path wrapper: Node handles most long paths, but wrapping paths
 * over 240 characters keeps rename/unlink reliable on older builds.
 * @param {string} target - absolute path.
 * @returns {string} usable filesystem path.
 */
export function fsPath(target) {
  if (!IS_WIN) return target
  return target.length > 240 ? toNamespacedPath(target) : target
}

/** @param {unknown} error - thrown value. @returns {boolean} whether it means "absent". */
export function isMissing(error) {
  return error instanceof Error && /** @type {any} */ (error).code === 'ENOENT'
}

/** @param {unknown} error - thrown value. @returns {string | undefined} error code. */
export function errorCode(error) {
  return error instanceof Error ? /** @type {any} */ (error).code : undefined
}

/** @returns {string} 6 random hex bytes (12 characters). */
export function randomHex(bytes = 6) {
  return randomBytes(bytes).toString('hex')
}

/**
 * `lstat` that returns undefined for ENOENT and rethrows everything else.
 * @param {string} target - path.
 * @returns {Promise<import('node:fs').Stats | undefined>} stats or undefined.
 */
export async function lstatMaybe(target) {
  try {
    return await lstat(fsPath(target))
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/**
 * `stat` that returns undefined for ENOENT and rethrows everything else.
 * @param {string} target - path.
 * @returns {Promise<import('node:fs').Stats | undefined>} stats or undefined.
 */
export async function statMaybe(target) {
  try {
    return await stat(fsPath(target))
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/**
 * `realpath` that returns undefined for ENOENT and rethrows everything else.
 * @param {string} target - path.
 * @returns {Promise<string | undefined>} canonical path or undefined.
 */
export async function realpathMaybe(target) {
  try {
    return await realpath(target)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/**
 * Retry a filesystem operation on transient sharing violations.
 * @template T
 * @param {() => Promise<T>} operation - operation to attempt.
 * @param {{ attempts?: number, delayMs?: number }} [options] - retry budget.
 * @returns {Promise<T>} operation result.
 */
export async function withRetry(operation, options = {}) {
  const attempts = Math.max(1, options.attempts ?? 5)
  const delayMs = options.delayMs ?? 60
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      const code = errorCode(error)
      if (attempt >= attempts - 1 || code === undefined || !RETRY_CODES.has(code)) throw error
      await sleep(delayMs * (attempt + 1))
    }
  }
  throw lastError
}

/**
 * Rename with short retries for transient Windows handle-release windows.
 * @param {string} source - current path.
 * @param {string} destination - target path.
 * @param {{ attempts?: number, delayMs?: number }} [options] - retry budget.
 * @returns {Promise<void>} resolves when renamed.
 */
export async function renameWithRetry(source, destination, options = {}) {
  await withRetry(() => rename(fsPath(source), fsPath(destination)), options)
}

/**
 * Atomic JSON write: temp file in the same directory, fsync, close, rename,
 * and a best-effort parent-directory fsync on POSIX.
 * @param {string} target - destination file.
 * @param {unknown} value - JSON-serializable value.
 * @returns {Promise<void>} resolves once durable.
 */
export async function atomicWriteJson(target, value) {
  const directory = dirname(target)
  await mkdir(fsPath(directory), { recursive: true, mode: 0o700 })
  const tmp = `${target}.${randomHex(4)}.tmp`
  let handle
  try {
    handle = await open(fsPath(tmp), 'wx', 0o600)
    await handle.writeFile(JSON.stringify(value, null, 2), 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await renameWithRetry(tmp, target)
  } catch (error) {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* ignore */ }
    }
    try { await rm(fsPath(tmp), { force: true }) } catch { /* ignore */ }
    throw error
  }
  await syncDirBestEffort(directory)
}

/**
 * Best-effort directory fsync (POSIX only; Windows has no directory fsync).
 * @param {string} directory - directory to sync.
 * @returns {Promise<void>} always resolves.
 */
export async function syncDirBestEffort(directory) {
  if (IS_WIN) return
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch {
    /* durability best effort */
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* ignore */ }
    }
  }
}

/**
 * Read and parse a JSON file; returns undefined when absent or unreadable.
 * @param {string} target - file path.
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, missing: boolean }>} parse result.
 */
export async function readJsonFile(target) {
  let text
  try {
    text = await readFile(fsPath(target), 'utf8')
  } catch (error) {
    return { ok: false, missing: isMissing(error) }
  }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, missing: false }
  }
}

/**
 * Sum the regular-file sizes below a directory without following links.
 * @param {string} directory - root to measure.
 * @returns {Promise<{ bytes: number, files: number }>} totals.
 */
export async function measureTree(directory) {
  let bytes = 0
  let files = 0
  /** @type {string[]} */
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(fsPath(current), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const info = await lstat(fsPath(full))
          bytes += info.size
          files += 1
        } catch {
          /* a vanished file contributes nothing */
        }
      }
    }
  }
  return { bytes, files }
}

/**
 * Reject any symlink inside a directory tree (used before permanent removal
 * and before a cross-volume copy).
 * @param {string} directory - root directory.
 * @returns {Promise<{ links: number, entries: number }>} scan summary.
 */
export async function scanTreeForLinks(directory) {
  let links = 0
  let entries = 0
  /** @type {string[]} */
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    let list
    try {
      list = await readdir(fsPath(current), { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    for (const entry of list) {
      entries += 1
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) {
        links += 1
        continue
      }
      if (entry.isDirectory()) stack.push(full)
    }
  }
  return { links, entries }
}

/** @param {string} file - absolute file path. @returns {Promise<string>} sha256 hex digest. */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(fsPath(file))
    stream.on('error', reject)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * Copy a directory tree without following links, then verify every copied file
 * (size + sha256).
 * @param {string} source - source directory.
 * @param {string} destination - destination directory (must not exist).
 * @returns {Promise<{ files: number, bytes: number }>} copied totals.
 */
export async function copyTreeVerified(source, destination) {
  /** @type {{ source: string, destination: string, relative: string }[]} */
  const files = []
  /** @type {string[]} */
  const directories = []
  const walk = async (srcDir, dstDir, relative) => {
    const entries = await readdir(fsPath(srcDir), { withFileTypes: true })
    for (const entry of entries) {
      const src = join(srcDir, entry.name)
      const dst = join(dstDir, entry.name)
      const rel = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isSymbolicLink()) {
        throw new HostError('move-failed', { reason: 'symlink-in-tree' })
      }
      if (entry.isDirectory()) {
        directories.push(dst)
        await mkdir(fsPath(dst), { recursive: true, mode: 0o700 })
        await walk(src, dst, rel)
      } else if (entry.isFile()) {
        files.push({ source: src, destination: dst, relative: rel })
      } else {
        throw new HostError('move-failed', { reason: 'special-entry' })
      }
    }
  }
  await mkdir(fsPath(destination), { recursive: true, mode: 0o700 })
  await walk(source, destination, '')
  let bytes = 0
  for (const entry of files) {
    await copyFile(fsPath(entry.source), fsPath(entry.destination))
    const [srcStat, dstStat] = await Promise.all([
      lstat(fsPath(entry.source)),
      lstat(fsPath(entry.destination)),
    ])
    if (srcStat.size !== dstStat.size) {
      throw new HostError('move-failed', { reason: 'copy-size-mismatch' })
    }
    // Session logs may be large; hash both sides with a streaming digest.
    const [srcHash, dstHash] = await Promise.all([
      hashFile(entry.source),
      hashFile(entry.destination),
    ])
    if (srcHash !== dstHash) {
      throw new HostError('move-failed', { reason: 'copy-hash-mismatch' })
    }
    bytes += dstStat.size
  }
  return { files: files.length, bytes }
}

/**
 * Remove a directory tree without following links. Any symbolic link in the
 * tree makes the removal fail closed (`ELINK`) so callers can leave the batch
 * for inspection instead of deleting an unknown target.
 * @param {string} target - directory or file to remove.
 * @returns {Promise<void>} resolves when removed; missing is a no-op.
 */
export async function removeTreeSafe(target) {
  const rootInfo = await lstatMaybe(target)
  if (rootInfo === undefined) return
  if (rootInfo.isSymbolicLink()) throw new HostError('purge-failed', { reason: 'symlink' })
  if (!rootInfo.isDirectory()) {
    await withRetry(() => unlink(fsPath(target)))
    return
  }
  const removeDir = async (directory) => {
    let entries
    try {
      entries = await readdir(fsPath(directory), { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new HostError('purge-failed', { reason: 'symlink' })
      if (entry.isDirectory()) {
        await removeDir(full)
      } else {
        try {
          await withRetry(() => unlink(fsPath(full)))
        } catch (error) {
          if (!isMissing(error)) throw error
        }
      }
    }
    try {
      await withRetry(() => rmdir(fsPath(directory)))
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  await removeDir(target)
}

/**
 * Move a path with `rename`, falling back to verified copy + remove only for
 * `EXDEV` (source and destination on different volumes). Any other error is
 * thrown after the retry budget; the source is left untouched when copy fails.
 * @param {string} source - existing path.
 * @param {string} destination - target path (parent directories are created).
 * @returns {Promise<{ copied: boolean }>} whether the cross-volume path was used.
 */
export async function movePath(source, destination) {
  await mkdir(fsPath(dirname(destination)), { recursive: true, mode: 0o700 })
  try {
    await renameWithRetry(source, destination)
    return { copied: false }
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error
  }
  // Cross-volume: copy, verify, then remove the source. Clean up a partial copy.
  try {
    await copyTreeVerified(source, destination)
  } catch (error) {
    try { await removeTreeSafe(destination) } catch { /* best effort */ }
    throw error
  }
  try {
    await removeTreeSafe(source)
  } catch (error) {
    // The verified copy is complete but the source could not be removed; the
    // caller must treat the move as failed and roll back the copy.
    try { await removeTreeSafe(destination) } catch { /* best effort */ }
    throw error
  }
  return { copied: true }
}
