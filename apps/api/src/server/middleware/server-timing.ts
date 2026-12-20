import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../types'
import {
  createRequestMetrics,
  formatServerTiming,
  runWithRequestMetrics,
} from '../metrics/request-metrics'

/**
 * Expõe métricas da requisição no header Server-Timing (app total, D1 e cache).
 * O tempo de banco só é coletado quando as queries passam pelo wrapper de
 * coalescing (caminho D1); no runtime better-sqlite3 local apenas o total e o
 * cache são reportados, e o bootstrap de migrações não é contabilizado.
 */
export function serverTimingMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const startedAt = performance.now()
    const metrics = createRequestMetrics()

    try {
      await runWithRequestMetrics(metrics, async () => {
        await next()
      })
    } finally {
      const totalMs = performance.now() - startedAt
      c.header('Server-Timing', formatServerTiming(metrics, totalMs))
    }
  }
}
