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

  it('L2 persistente serve outro isolate (L1 vazio) e repopula o L1', async () => {
    const backend = jsonBackend()
    let loads = 0
    const loader = async () => {
      loads++
      return 'shared'
    }
    const options = {
      namespace: 'ns',
      backend,
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    }

    expect(await new EpochCache(options).get('k', loader)).toBe('shared')
    expect(loads).toBe(1)

    // Segundo "isolate": mesmo L2, L1 próprio e vazio.
    expect(await new EpochCache(options).get('k', loader)).toBe('shared')
    expect(loads).toBe(1)
    // O valor passou por JSON de verdade (não é a mesma referência).
    expect(backend.store.size).toBe(1)
  })

  it('epoch novo não reaproveita o valor antigo do L2', async () => {
    let epoch = 1
    let loads = 0
    const backend = jsonBackend()
    const cache = new EpochCache({
      namespace: 'ns',
      backend,
      readEpoch: async () => epoch,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })
    const loader = async () => ++loads

    expect(await cache.get('k', loader)).toBe(1)
    epoch = 2
    expect(await cache.get('k', loader)).toBe(2)
  })

  it('invalidate(key) remove a entrada do L2', async () => {
    const backend = jsonBackend()
    let loads = 0
    const options = {
      namespace: 'ns',
      backend,
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    }
    const cache = new EpochCache(options)
    await cache.get('k', async () => ++loads)
    cache.invalidate('k')
    await new EpochCache(options).get('k', async () => ++loads)
    expect(loads).toBe(2)
  })

  it('falha do L2 não quebra o loader', async () => {
    const cache = new EpochCache({
      namespace: 'ns',
      backend: {
        get: async () => {
          throw new Error('cache down')
        },
        set: async () => {
          throw new Error('cache down')
        },
      },
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })

    expect(await cache.get('k', async () => 'value')).toBe('value')
    expect(await cache.get('k2', async () => 'value2')).toBe('value2')
  })

  it('deduplica loads concorrentes da mesma chave (single-flight)', async () => {
    let loads = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cache = new EpochCache({
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })
    const loader = async () => {
      loads++
      await gate
      return 'v'
    }

    const first = cache.get('k', loader)
    const second = cache.get('k', loader)
    release()

    expect(await Promise.all([first, second])).toEqual(['v', 'v'])
    expect(loads).toBe(1)
  })

  it('invalidate durante o load impede novos chamadores de entrarem no load antigo', async () => {
    let loads = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cache = new EpochCache({
      readEpoch: async () => 1,
      epochTtlMs: 0,
      defaultTtlMs: 60_000,
    })
    const loader = async () => {
      loads++
      if (loads === 1) await gate
      return loads
    }

    const first = cache.get('k', loader)
    // Dá tempo do primeiro load registrar o in-flight.
    await new Promise((resolve) => setTimeout(resolve, 0))
    cache.invalidate('k')
    const second = cache.get('k', loader)

    release()

    expect(await first).toBe(1)
    expect(await second).toBe(2)
    // O load antigo não pode sobrescrever o valor do load novo
    expect(await cache.get('k', loader)).toBe(2)
    expect(loads).toBe(2)
  })
})

/** Backend fake que serializa como o L2 real (JSON), expondo perda de tipos. */
function jsonBackend() {
  const store = new Map<string, string>()
  return {
    store,
    get: async (key: string) => {
      const raw = store.get(key)
      return raw === undefined ? undefined : JSON.parse(raw)
    },
    set: async (key: string, value: unknown) => {
      store.set(key, JSON.stringify(value))
    },
    delete: async (key: string) => {
      store.delete(key)
    },
  }
}
