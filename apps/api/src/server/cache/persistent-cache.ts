/**
 * Backend persistente opcional para o EpochCache (L2).
 *
 * Usa a Cache API nativa do Workers (`caches.default`), que não exige binding
 * nem configuração de deploy e é compartilhada entre isolates do mesmo PoP.
 * Fora do Workers (dev local sem Miniflare/testes) fica indisponível e o
 * EpochCache segue funcionando só com o L1 em memória.
 *
 * O valor guardado carrega o epoch e a expiração absoluta (ver EpochCache), então
 * um epoch novo invalida logicamente as entradas antigas e o TTL é respeitado.
 */
import { getBindings } from '../env'

export interface PersistentCache {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown, ttlMs: number): Promise<void>
  delete?(key: string): Promise<void>
}

// Host sintético reservado (.invalid) só para formar a chave da Cache API.
const CACHE_ORIGIN = 'https://edgekit-object-cache.invalid'
const CACHE_OP_TIMEOUT_MS = 2000

function defaultCache(): any {
  try {
    return (globalThis as any).caches?.default
  } catch {
    return undefined
  }
}

/** Resolve `undefined` em timeout/falha: a cache nunca pode pendurar o request. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(undefined)
      },
    )
  })
}

// `caches.default` é escopado ao domínio, não ao Worker: a identidade do
// deployment entra na chave para que duas instalações no mesmo domínio nunca
// compartilhem entradas (inclusive o security config).
let saltPromise: Promise<string | null> | undefined

async function computeSalt(): Promise<string | null> {
  try {
    const bindings = await getBindings()
    const material = [bindings.APP_URL, bindings.APP_NAME, bindings.EDGEKIT_ANON_KEY]
      .filter(Boolean)
      .join('|')
    if (!material) return null

    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material))
      return Array.from(new Uint8Array(digest))
        .slice(0, 12)
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
    } catch {
      return material
    }
  } catch {
    return null
  }
}

function cacheSalt(): Promise<string | null> {
  saltPromise ??= computeSalt()
  return saltPromise
}

async function cacheRequest(key: string): Promise<Request> {
  const salt = await cacheSalt()
  // Sem identidade confiável, é melhor não usar o L2 do que arriscar colisão.
  if (!salt) throw new Error('L2 cache sem identidade de deployment')
  return new Request(`${CACHE_ORIGIN}/${encodeURIComponent(salt)}/${encodeURIComponent(key)}`)
}

export function createCacheApiBackend(): PersistentCache | null {
  if (!defaultCache()) return null

  return {
    async get(key) {
      const cache = defaultCache()
      if (!cache) return undefined
      const response = await withTimeout(
        cache.match(await cacheRequest(key)) as Promise<Response | undefined>,
        CACHE_OP_TIMEOUT_MS,
      )
      if (!response) return undefined
      return await withTimeout(response.json() as Promise<unknown>, CACHE_OP_TIMEOUT_MS)
    },

    async set(key, value, ttlMs) {
      const cache = defaultCache()
      if (!cache) return
      const maxAge = Math.max(1, Math.ceil(ttlMs / 1000))
      const response = new Response(JSON.stringify(value), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `max-age=${maxAge}`,
        },
      })
      await withTimeout(cache.put(await cacheRequest(key), response) as Promise<void>, CACHE_OP_TIMEOUT_MS)
    },

    async delete(key) {
      const cache = defaultCache()
      if (!cache) return
      await withTimeout(cache.delete(await cacheRequest(key)) as Promise<boolean>, CACHE_OP_TIMEOUT_MS)
    },
  }
}
