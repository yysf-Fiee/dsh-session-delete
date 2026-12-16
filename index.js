/**
 * Host entry of the session-trash plugin (`@local/session-delete`).
 *
 * Registers one owner-only exact Fetch route (`POST /api/session-delete`) on
 * the shared `/api` channel and schedules startup/periodic trash maintenance.
 * Every mutation is serialized through the Host service; the plugin keeps its
 * own recycle bin under `<DSH_HOME>/data/session-delete/trash` and never
 * touches the profile, workspace files, attachments or the real session store
 * except through the documented seams.
 *
 * Only Node built-in modules are used; no `@deepseek-ai/*` package is imported.
 * `Config` is intentionally not exported: values are validated manually in
 * `host/config.js`.
 *
 * @module @local/session-delete
 */

import { createFetchHandler, ROUTE_METHODS, ROUTE_PATH } from './host/routes.js'
import { createService } from './host/service.js'

/** Services the Host half needs from the Cordis context. */
export const inject = ['connection', 'sessionPersistence', 'workspaceRegistry']

/**
 * Apply the Host plugin.
 * @param {any} ctx - Cordis plugin context.
 * @param {unknown} [config] - user config (all keys optional).
 * @returns {any} the Host service (useful in-process; Cordis ignores return values).
 */
export function apply(ctx, config) {
  // Config/root validation happens here and throws (fail-closed) before any
  // route or timer is registered.
  const service = createService(ctx, config)

  ctx.effect(() => {
    const connection = ctx.connection
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return undefined
    const disposeRoute = register.call(connection.fetch, {
      path: ROUTE_PATH,
      methods: [...ROUTE_METHODS],
      requestBody: 'buffered',
      fetch: createFetchHandler(service),
    })
    return () => {
      try {
        if (typeof disposeRoute === 'function') disposeRoute()
      } catch {
        /* route already gone */
      }
    }
  }, 'session-delete: route')

  ctx.effect(() => {
    service.startMaintenance()
    return () => service.dispose()
  }, 'session-delete: maintenance')

  return service
}

export default { inject, apply }
