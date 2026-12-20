import { describe, it, expect } from 'vitest'
import { EpochCache } from '../src/server/cache/epoch-cache'

describe('EpochCache', () => {
  it('reutiliza o valor enquanto o epoch e o TTL forem válidos', async () => {
    let loads = 0
    const cache = new EpochCache({
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })
    const loader = async () => {
      loads++
      return `v${loads}`
    }

    expect(await cache.get('k', loader)).toBe('v1')
    expect(await cache.get('k', loader)).toBe('v1')
    expect(loads).toBe(1)
  })

  it('recarrega quando o epoch compartilhado muda', async () => {
    let epoch = 1
    let loads = 0
    const cache = new EpochCache({
      readEpoch: async () => epoch,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })
    const loader = async () => ++loads

    expect(await cache.get('k', loader)).toBe(1)
    epoch = 2
    expect(await cache.get('k', loader)).toBe(2)
  })

  it('invalidate descarta entradas locais e o epoch conhecido', async () => {
    let epoch = 1
    let loads = 0
    const cache = new EpochCache({
      readEpoch: async () => epoch,
      epochTtlMs: 60_000,
      defaultTtlMs: 60_000,
    })
    const loader = async () => ++loads

    await cache.get('k', loader)
    await cache.get('k', loader)
    expect(loads).toBe(1)

    cache.invalidate()
    epoch = 2
    await cache.get('k', loader)
    expect(loads).toBe(2)
  })

  it('não repopula o cache se invalidado durante o load', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let loads = 0
    const cache = new EpochCache({
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })
    const loader = async () => {
      loads++
      await gate
      return loads
    }

    const pending = cache.get('k', loader)
    cache.invalidate()
    release()

    expect(await pending).toBe(1)
    expect(await cache.get('k', loader)).toBe(2)
  })

  it('TTL por entrada funciona como backstop se a fonte de epoch falhar', async () => {
    let loads = 0
    const cache = new EpochCache({
      readEpoch: async () => {
        throw new Error('epoch unavailable')
      },
      epochTtlMs: 0,
      defaultTtlMs: -1, // sempre expirado
    })
    const loader = async () => ++loads

    expect(await cache.get('k', loader)).toBe(1)
    expect(await cache.get('k', loader)).toBe(2)
  })
})
