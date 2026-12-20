import { describe, it, expect } from 'vitest'
import {
  createRequestMetrics,
  formatServerTiming,
  recordCacheHit,
  recordCacheMiss,
  recordDbOperation,
  runWithRequestMetrics,
} from '../src/server/metrics/request-metrics'

describe('Request metrics (Server-Timing)', () => {
  it('formata app, db e cache', () => {
    const metrics = createRequestMetrics()
    metrics.dbCount = 3
    metrics.dbDurationMs = 12.34
    metrics.cacheHits = 2
    metrics.cacheMisses = 1

    const header = formatServerTiming(metrics, 45.67)
    expect(header).toContain('app;dur=45.7')
    expect(header).toContain('db;dur=12.3;desc="3 queries"')
    expect(header).toContain('cache;desc="2 hits, 1 misses"')
  })

  it('registra métricas apenas dentro do contexto do request', async () => {
    recordDbOperation(5)

    const metrics = createRequestMetrics()
    runWithRequestMetrics(metrics, () => {
      recordDbOperation(5)
      recordDbOperation(7)
      recordCacheHit()
      recordCacheMiss()
    })

    expect(metrics.dbCount).toBe(2)
    expect(metrics.dbDurationMs).toBe(12)
    expect(metrics.cacheHits).toBe(1)
    expect(metrics.cacheMisses).toBe(1)
  })

  it('isola métricas entre requests concorrentes', async () => {
    const first = createRequestMetrics()
    const second = createRequestMetrics()

    await Promise.all([
      runWithRequestMetrics(first, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        recordDbOperation(10)
      }),
      runWithRequestMetrics(second, async () => {
        recordDbOperation(2)
      }),
    ])

    expect(first.dbCount).toBe(1)
    expect(first.dbDurationMs).toBe(10)
    expect(second.dbCount).toBe(1)
    expect(second.dbDurationMs).toBe(2)
  })
})
