import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Métricas por request (ALS) para o header Server-Timing.
 * Registradas por middleware e alimentadas pelo coalescing D1 e pelo EpochCache.
 */
export interface RequestMetrics {
  dbDurationMs: number
  dbCount: number
  cacheHits: number
  cacheMisses: number
}

const storage = new AsyncLocalStorage<RequestMetrics>()

export function createRequestMetrics(): RequestMetrics {
  return { dbDurationMs: 0, dbCount: 0, cacheHits: 0, cacheMisses: 0 }
}

export function runWithRequestMetrics<T>(metrics: RequestMetrics, fn: () => T): T {
  return storage.run(metrics, fn)
}

export function getRequestMetrics(): RequestMetrics | undefined {
  return storage.getStore()
}

export function recordDbOperation(durationMs: number): void {
  const metrics = storage.getStore()
  if (!metrics) return
  metrics.dbDurationMs += durationMs
  metrics.dbCount++
}

/** Registra numa instância capturada previamente (nunca cai no contexto atual). */
export function recordDbOperationFor(
  metrics: RequestMetrics | undefined,
  durationMs: number,
): void {
  if (!metrics) return
  metrics.dbDurationMs += durationMs
  metrics.dbCount++
}

export function recordCacheHit(): void {
  const metrics = storage.getStore()
  if (metrics) metrics.cacheHits++
}

export function recordCacheMiss(): void {
  const metrics = storage.getStore()
  if (metrics) metrics.cacheMisses++
}

/** Formata o header Server-Timing (puro, testável). */
export function formatServerTiming(metrics: RequestMetrics, totalMs: number): string {
  return [
    `app;dur=${totalMs.toFixed(1)}`,
    `db;dur=${metrics.dbDurationMs.toFixed(1)};desc="${metrics.dbCount} queries"`,
    `cache;desc="${metrics.cacheHits} hits, ${metrics.cacheMisses} misses"`,
  ].join(', ')
}
