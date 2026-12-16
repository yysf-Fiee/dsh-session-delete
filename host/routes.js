/**
 * HTTP surface for the Host half: one exact `/api/session-delete` route,
 * `POST` only, buffered JSON bodies, owner-only by virtue of
 * `ctx.connection.fetch.register`.
 *
 * Envelope:
 *   { ok: true, value }
 *   { ok: false, error: { code: 'session-delete/<code>', message, details? } }
 *
 * Business failures are HTTP 200 envelopes; only malformed JSON, a non-object
 * body or an unknown `op` use HTTP 400. `deleteBatch` returns an NDJSON stream
 * when the client sends `accept: application/x-ndjson`.
 *
 * @module session-delete/host/routes
 */

import { CODE_PREFIX, HostError, failureEnvelope, jsonResponse, successEnvelope, toWireError } from './errors.js'
import { isValidSessionId } from './paths.js'

/** Route path and method. */
export const ROUTE_PATH = '/api/session-delete'
export const ROUTE_METHODS = Object.freeze(['POST'])

const SUPPORTED_OPS = new Set([
  'plan',
  'delete',
  'workspacePlan',
  'deleteBatch',
  'listTrash',
  'restore',
  'purge',
  'empty',
  'cleanup',
])

const BATCH_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/

/** @param {unknown} code - error code. @returns {string} prefixed code. */
function wireCode(code) {
  return CODE_PREFIX + code
}

/**
 * Create the fetch handler bound to a service instance.
 * @param {any} service - Host service from `createService`.
 * @returns {(request: Request) => Promise<Response>} Fetch handler.
 */
export function createFetchHandler(service) {
  return async function fetchHandler(request) {
    const method = typeof request?.method === 'string' ? request.method.toUpperCase() : 'POST'
    if (method !== 'POST') {
      return jsonResponse({
        ok: false,
        error: { code: wireCode('bad-request'), message: 'Only POST is supported.' },
      }, 405)
    }
    let payload
    try {
      payload = await request.json()
    } catch {
      return jsonResponse({
        ok: false,
        error: { code: wireCode('bad-request'), message: 'The request body is not valid JSON.' },
      }, 400)
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse({
        ok: false,
        error: { code: wireCode('bad-request'), message: 'The request body must be a JSON object.' },
      }, 400)
    }
    const op = payload.op
    if (typeof op !== 'string' || !SUPPORTED_OPS.has(op)) {
      return jsonResponse({
        ok: false,
        error: { code: wireCode('bad-request'), message: 'The requested operation is not supported.' },
      }, 400)
    }
    try {
      if (op === 'deleteBatch') return await handleDeleteBatch(service, payload, request)
      const value = await dispatchNonBatch(service, op, payload)
      return jsonResponse(successEnvelope(value))
    } catch (error) {
      // All business failures use HTTP 200 + envelope.
      return jsonResponse(failureEnvelope(error))
    }
  }
}

/**
 * Dispatch every non-batch operation to the service.
 * @param {any} service - Host service.
 * @param {string} op - validated op name.
 * @param {any} payload - request body.
 * @returns {Promise<any>} operation value.
 */
async function dispatchNonBatch(service, op, payload) {
  switch (op) {
    case 'plan':
      return await service.plan(payload)
    case 'delete':
      return await service.deleteOne(payload)
    case 'workspacePlan':
      return await service.workspacePlan(payload)
    case 'listTrash':
      return await service.listTrash()
    case 'restore':
      return await service.restore(payload)
    case 'purge':
      return await service.purge(payload)
    case 'empty':
      return await service.empty(payload)
    case 'cleanup':
      return await service.cleanup(payload)
    default:
      throw new HostError('bad-request', { reason: 'unknown-op' })
  }
}

/**
 * Validate the whole batch envelope up front so a malformed request never
 * executes a single item.
 * @param {any} service - Host service.
 * @param {any} payload - request body.
 * @returns {{ ok: true, sessionIds: string[], requestId: string|null, stopActivity: boolean|undefined, includeSubagents: boolean|undefined, titles: Record<string, unknown>|undefined } | { ok: false, error: HostError }} validation result.
 */
function validateBatchRequest(service, payload) {
  const raw = payload?.sessionIds
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: new HostError('bad-request', { field: 'sessionIds' }) }
  }
  if (raw.length > service.config.maxBatchItems) {
    return { ok: false, error: new HostError('bad-request', { field: 'sessionIds', count: raw.length }) }
  }
  const seen = new Set()
  const sessionIds = []
  for (const id of raw) {
    if (typeof id !== 'string' || !isValidSessionId(id)) {
      return { ok: false, error: new HostError('bad-request', { field: 'sessionIds' }) }
    }
    if (seen.has(id)) continue
    seen.add(id)
    sessionIds.push(id)
  }
  if (sessionIds.length === 0) {
    return { ok: false, error: new HostError('bad-request', { field: 'sessionIds' }) }
  }
  let requestId = null
  if (payload.requestId !== undefined && payload.requestId !== null) {
    if (typeof payload.requestId !== 'string' || !BATCH_REQUEST_ID_RE.test(payload.requestId)) {
      return { ok: false, error: new HostError('bad-request', { field: 'requestId' }) }
    }
    requestId = payload.requestId
  }
  if (payload.stopActivity !== undefined && typeof payload.stopActivity !== 'boolean') {
    return { ok: false, error: new HostError('bad-request', { field: 'stopActivity' }) }
  }
  if (payload.includeSubagents !== undefined && typeof payload.includeSubagents !== 'boolean') {
    return { ok: false, error: new HostError('bad-request', { field: 'includeSubagents' }) }
  }
  let titles
  if (payload.titles !== undefined && payload.titles !== null) {
    if (typeof payload.titles !== 'object' || Array.isArray(payload.titles)) {
      return { ok: false, error: new HostError('bad-request', { field: 'titles' }) }
    }
    titles = payload.titles
  }
  return {
    ok: true,
    sessionIds,
    requestId,
    stopActivity: payload.stopActivity,
    includeSubagents: payload.includeSubagents,
    titles,
  }
}

/**
 * Build the per-root delete request from a validated batch envelope.
 * @param {string} root - root session id.
 * @param {any} validated - validated batch request.
 * @returns {object} single-delete request.
 */
function batchItemRequest(root, validated) {
  const request = { sessionId: root }
  if (validated.requestId !== null) request.requestId = `${validated.requestId}#${root}`
  if (validated.stopActivity !== undefined) request.stopActivity = validated.stopActivity
  if (validated.includeSubagents !== undefined) request.includeSubagents = validated.includeSubagents
  const title = validated.titles?.[root]
  if (typeof title === 'string') request.displayTitle = title
  return request
}

/**
 * Run one batch item and convert its outcome into the wire result shape.
 * @param {any} service - Host service.
 * @param {string} root - root session id.
 * @param {any} validated - validated batch request.
 * @param {AbortSignal | undefined} signal - request abort signal (stops the next item only).
 * @returns {Promise<{ ok: true, batchId: string|null, expiresAt: number|null } | { ok: false, error: object }>} item result.
 */
async function runBatchItem(service, root, validated, signal) {
  try {
    const value = await service.deleteOne(batchItemRequest(root, validated), { signal })
    return { ok: true, batchId: value.batchId, expiresAt: value.expiresAt }
  } catch (error) {
    const wire = toWireError(error)
    return {
      ok: false,
      error: { code: wire.code, message: wire.message, ...(wire.details === undefined ? {} : { details: wire.details }) },
    }
  }
}

/**
 * Handle `deleteBatch`: validate once; stream NDJSON when requested, otherwise
 * aggregate results. Each root is independent; a failure never stops the rest.
 * @param {any} service - Host service.
 * @param {any} payload - request body.
 * @param {Request} request - Fetch request.
 * @returns {Promise<Response>} response.
 */
async function handleDeleteBatch(service, payload, request) {
  const validated = validateBatchRequest(service, payload)
  if (!validated.ok) return jsonResponse(failureEnvelope(validated.error))
  const accept = String(request?.headers?.get?.('accept') ?? '')
  if (accept.includes('application/x-ndjson')) return streamDeleteBatch(service, validated, request)

  const results = []
  let deleted = 0
  let failed = 0
  const signal = request?.signal
  for (const root of validated.sessionIds) {
    if (signal?.aborted) break
    const outcome = await runBatchItem(service, root, validated, signal)
    if (outcome.ok) {
      deleted += 1
      results.push({ sessionId: root, ok: true, batchId: outcome.batchId, expiresAt: outcome.expiresAt })
    } else {
      failed += 1
      results.push({ sessionId: root, ok: false, error: outcome.error })
    }
  }
  return jsonResponse(successEnvelope({ results, deleted, failed }))
}

/**
 * Stream one NDJSON line per settled item, then a final `done` line. A client
 * disconnect stops the loop before the next item; the in-flight item finishes
 * its normal commit/rollback.
 * @param {any} service - Host service.
 * @param {any} validated - validated batch request.
 * @param {Request} request - Fetch request (for `signal`).
 * @returns {Response} NDJSON response.
 */
function streamDeleteBatch(service, validated, request) {
  const encoder = new TextEncoder()
  const signal = request?.signal
  let cancelled = signal?.aborted === true
  const stop = () => { cancelled = true }
  if (!cancelled) signal?.addEventListener?.('abort', stop, { once: true })

  const stream = new ReadableStream({
    async start(controller) {
      let deleted = 0
      let failed = 0
      const send = (value) => {
        if (cancelled) return false
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`))
          return true
        } catch {
          cancelled = true
          return false
        }
      }
      for (const root of validated.sessionIds) {
        if (cancelled) break
        const outcome = await runBatchItem(service, root, validated, signal)
        if (cancelled) break
        let line
        if (outcome.ok) {
          deleted += 1
          line = { type: 'item', sessionId: root, ok: true, batchId: outcome.batchId, expiresAt: outcome.expiresAt }
        } else {
          failed += 1
          line = { type: 'item', sessionId: root, ok: false, error: outcome.error }
        }
        if (!send(line)) break
      }
      if (!cancelled) send({ type: 'done', deleted, failed })
      signal?.removeEventListener?.('abort', stop)
      try {
        controller.close()
      } catch {
        /* consumer already gone */
      }
    },
    cancel() {
      cancelled = true
      signal?.removeEventListener?.('abort', stop)
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}
