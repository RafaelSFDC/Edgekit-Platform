/**
 * Cache em memória invalidado por epoch compartilhado entre isolates.
 *
 * O epoch é lido de uma fonte externa (ex: uma linha em _ek_settings) no
 * máximo a cada `epochTtlMs`; quando muda, todas as entradas antigas são
 * descartadas logicamente (comparação de epoch por entrada) sem scan de
 * prefixo. Um TTL por entrada serve de backstop caso a fonte falhe.
 */
import { recordCacheHit, recordCacheMiss } from '../metrics/request-metrics'

export interface EpochCacheOptions {
  defaultTtlMs?: number
  epochTtlMs?: number
  readEpoch: () => Promise<number>
}

interface CacheEntry {
  value: unknown
  expiresAt: number
  epoch: number
}

export class EpochCache {
  #entries = new Map<string, CacheEntry>()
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
    this.#localEpochExpiresAt = now + (this.#options.epochTtlMs ?? 5000)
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

    recordCacheMiss()
    const value = await loader()

    // Se houve invalidate() durante o load, não repopula com dado potencialmente velho
    if (generation === this.#generation) {
      this.#entries.set(key, {
        value,
        epoch,
        expiresAt: Date.now() + (this.#options.defaultTtlMs ?? 60_000),
      })
    }

    return value
  }

  /** Invalida localmente (imediato neste isolate) e esquece o epoch conhecido. */
  invalidate(key?: string): void {
    if (key) {
      this.#entries.delete(key)
    } else {
      this.#entries.clear()
    }
    this.#generation++
    this.#localEpoch = -1
    this.#localEpochExpiresAt = 0
  }
}
