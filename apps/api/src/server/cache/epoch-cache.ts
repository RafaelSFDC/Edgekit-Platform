/**
 * Cache em memória invalidado por epoch compartilhado entre isolates.
 *
 * O epoch é lido de uma fonte externa (ex: uma linha em _ek_settings) no
 * máximo a cada `epochTtlMs`; quando muda, todas as entradas antigas são
 * descartadas logicamente (comparação de epoch por entrada) sem scan de
 * prefixo. Um TTL por entrada serve de backstop caso a fonte falhe.
 */
import { recordCacheHit, recordCacheMiss } from '../metrics/request-metrics'
import type { PersistentCache } from './persistent-cache'

export interface EpochCacheOptions {
  /** Prefixo das chaves no L2 (evita colisão entre caches). */
  namespace?: string
  defaultTtlMs?: number
  epochTtlMs?: number
  /** L2 persistente opcional (ex.: Cache API). Sem ele, só L1 em memória. */
  backend?: PersistentCache | null
  readEpoch: () => Promise<number>
}

interface CacheEntry {
  value: unknown
  expiresAt: number
  epoch: number
}

export class EpochCache {
  #entries = new Map<string, CacheEntry>()
  #inflight = new Map<string, Promise<unknown>>()
  #localEpoch = -1
  #localEpochExpiresAt = 0
  #generation = 0
  #options: EpochCacheOptions

  constructor(options: EpochCacheOptions) {
    this.#options = options
  }

  async #currentEpoch(): Promise<number> {
    const now = Date.now()
    if (this.#localEpoch >= 0 && now < this.#localEpochExpiresAt) {
      return this.#localEpoch
    }

    try {
      this.#localEpoch = await this.#options.readEpoch()
    } catch {
      // Sem fonte de epoch: mantém o último conhecido (ou 0) e tenta de novo depois
      this.#localEpoch = Math.max(this.#localEpoch, 0)
    }
    this.#localEpochExpiresAt = Date.now() + (this.#options.epochTtlMs ?? 5000)
    return this.#localEpoch
  }

  async get<T>(key: string, loader: () => Promise<T>): Promise<T> {
    // Captura a geração ANTES de qualquer await: um invalidate() concorrente
    // (inclusive durante a leitura do epoch) impede a repopulação do cache.
    const generation = this.#generation
    const epoch = await this.#currentEpoch()
    const cached = this.#entries.get(key)

    if (cached && cached.epoch === epoch && cached.expiresAt > Date.now()) {
      recordCacheHit()
      return cached.value as T
    }

    const ttlMs = this.#options.defaultTtlMs ?? 60_000
    const backend = this.#options.backend
    const l2Key = `${this.#options.namespace ?? 'default'}:${key}`

    // L2 persistente: um acerto repopula o L1 respeitando a expiração original.
    if (backend) {
      try {
        const entry = asPersistedEntry(await backend.get(l2Key))
        if (entry && entry.epoch === epoch && entry.expiresAt > Date.now()) {
          if (generation === this.#generation) {
            this.#entries.set(key, entry)
            recordCacheHit()
            return entry.value as T
          }
        }
      } catch {
        // L2 indisponível: segue para o loader
      }
    }

    recordCacheMiss()

    // Single-flight: chamadas concorrentes para a mesma chave compartilham um
    // único loader (evita N leituras idênticas do D1 no mesmo isolate).
    const inflight = this.#inflight.get(key)
    if (inflight) {
      recordCacheHit()
      return inflight as Promise<T>
    }

    const promise = this.#load(key, epoch, generation, ttlMs, backend, l2Key, loader)
    this.#inflight.set(key, promise)
    try {
      return await promise
    } finally {
      if (this.#inflight.get(key) === promise) this.#inflight.delete(key)
    }
  }

  async #load<T>(
    key: string,
    epoch: number,
    generation: number,
    ttlMs: number,
    backend: PersistentCache | null | undefined,
    l2Key: string,
    loader: () => Promise<T>,
  ): Promise<T> {
    const value = await loader()

    // Se houve invalidate() durante o load, não repopula com dado potencialmente velho
    if (generation === this.#generation) {
      const expiresAt = Date.now() + ttlMs
      this.#entries.set(key, { value, epoch, expiresAt })
      if (backend && value !== undefined) {
        try {
          await backend.set(l2Key, { epoch, expiresAt, value }, ttlMs)
          // invalidate() pode ter apagado esta chave durante o set: sem isso a
          // entrada antiga ressuscitaria no L2 depois da invalidação.
          if (generation !== this.#generation && backend.delete) {
            await backend.delete(l2Key)
          }
        } catch {
          // Falha de escrita no L2 não afeta a resposta
        }
      }
    }

    return value
  }

  /** Invalida localmente (imediato neste isolate) e esquece o epoch conhecido. */
  invalidate(key?: string): void {
    if (key) {
      this.#entries.delete(key)
      // Não deixa novos chamadores entrarem num load iniciado antes da invalidação.
      this.#inflight.delete(key)
      // Remove também o L2 desta chave: se o bump do epoch falhar, não ressuscita.
      const backend = this.#options.backend
      if (backend?.delete) {
        void backend.delete(`${this.#options.namespace ?? 'default'}:${key}`).catch(() => {})
      }
    } else {
      this.#entries.clear()
      this.#inflight.clear()
    }
    this.#generation++
    this.#localEpoch = -1
    this.#localEpochExpiresAt = 0
  }
}

interface PersistedEntry extends CacheEntry {}

function asPersistedEntry(raw: unknown): PersistedEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const candidate = raw as Partial<PersistedEntry>
  if (typeof candidate.epoch !== 'number' || typeof candidate.expiresAt !== 'number') {
    return undefined
  }
  return { epoch: candidate.epoch, expiresAt: candidate.expiresAt, value: candidate.value }
}
