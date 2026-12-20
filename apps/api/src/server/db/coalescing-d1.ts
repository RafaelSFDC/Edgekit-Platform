/**
 * Wrapper de D1 que agrupa SELECTs concorrentes em um único batch().
 *
 * Todas as operações passam por uma fila FIFO por request: o flush executa a
 * maior sequência de reads possível via um único batch(), e operações diretas
 * (writes, raw(), batch explícito) são executadas uma a uma na ordem em que
 * foram emitidas. Assim o batching nunca reordena reads e writes.
 *
 * Apenas SELECT simples é coalescido: WITH/EXPLAIN podem esconder mutações e
 * raw() não preserva colunas duplicadas em resultados de batch.
 */

import { getRequestMetrics, recordDbOperation, recordDbOperationFor, type RequestMetrics } from '../metrics/request-metrics'

interface D1ResultLike {
  results: unknown[]
  success?: boolean
  meta?: unknown
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike
  all<T = unknown>(): Promise<{ results: T[] }>
  run(): Promise<unknown>
  raw<T = unknown[]>(): Promise<T[]>
}

export interface D1DatabaseLike {
  prepare(sql: string): D1StatementLike
  batch(statements: D1StatementLike[]): Promise<D1ResultLike[]>
}

interface ReadEntry {
  kind: 'read'
  statement: D1StatementLike
  metrics?: RequestMetrics
  resolve: (result: D1ResultLike) => void
  reject: (error: unknown) => void
}

interface DirectEntry {
  kind: 'direct'
  metrics?: RequestMetrics
  execute: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

interface BatchEntry {
  kind: 'batch'
  statements: D1StatementLike[]
  metrics?: RequestMetrics
  resolve: (results: D1ResultLike[]) => void
  reject: (error: unknown) => void
}

type QueueEntry = ReadEntry | DirectEntry | BatchEntry

/** Apenas SELECT simples: WITH/EXPLAIN podem esconder mutações (ex: WITH ... INSERT). */
function isCoalescibleRead(sql: string): boolean {
  return /^\s*SELECT\b/i.test(sql)
}

class CoalescingStatement implements D1StatementLike {
  #db: CoalescingD1
  #statement: D1StatementLike
  #coalescible: boolean

  constructor(db: CoalescingD1, statement: D1StatementLike, coalescible: boolean) {
    this.#db = db
    this.#statement = statement
    this.#coalescible = coalescible
  }

  bind(...values: unknown[]): D1StatementLike {
    return new CoalescingStatement(this.#db, this.#statement.bind(...values), this.#coalescible)
  }

  async all<T = unknown>(): Promise<{ results: T[] }> {
    if (this.#coalescible) {
      const result = await this.#db.enqueueRead(this.#statement)
      return { results: (result.results ?? []) as T[] }
    }
    return (await this.#db.enqueueDirect(() => this.#statement.all())) as { results: T[] }
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    return (await this.#db.enqueueDirect(() => this.#statement.raw())) as T[]
  }

  async run(): Promise<unknown> {
    return this.#db.enqueueDirect(() => this.#statement.run())
  }

  /** Statement nativo por baixo do wrapper (usado pelo batch do Drizzle). */
  unwrap(): D1StatementLike {
    return this.#statement
  }
}

export class CoalescingD1 implements D1DatabaseLike {
  #db: D1DatabaseLike
  #queue: QueueEntry[] = []
  #flushScheduled = false
  #flushing = false
  #idleResolvers: Array<() => void> = []

  constructor(db: D1DatabaseLike) {
    this.#db = db
  }

  prepare(sql: string): D1StatementLike {
    return new CoalescingStatement(this, this.#db.prepare(sql), isCoalescibleRead(sql))
  }

  async batch(statements: D1StatementLike[]): Promise<D1ResultLike[]> {
    const nativeStatements = statements.map((statement) =>
      statement instanceof CoalescingStatement ? statement.unwrap() : statement,
    )

    return new Promise<D1ResultLike[]>((resolve, reject) => {
      this.#queue.push({ kind: 'batch', statements: nativeStatements, metrics: getRequestMetrics(), resolve, reject })
      this.#schedule()
    })
  }

  enqueueRead(statement: D1StatementLike): Promise<D1ResultLike> {
    return new Promise((resolve, reject) => {
      this.#queue.push({ kind: 'read', statement, metrics: getRequestMetrics(), resolve, reject })
      this.#schedule()
    })
  }

  enqueueDirect(execute: () => Promise<unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.#queue.push({ kind: 'direct', execute, metrics: getRequestMetrics(), resolve, reject })
      this.#schedule()
    })
  }

  /** Resolve quando a fila estiver vazia (usado em testes e no shutdown lógico). */
  drain(): Promise<void> {
    if (this.#queue.length === 0 && !this.#flushing) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.#idleResolvers.push(resolve)
    })
  }

  #schedule(): void {
    if (this.#flushScheduled || this.#flushing) return
    this.#flushScheduled = true
    queueMicrotask(() => {
      void this.#flush()
    })
  }

  async #flush(): Promise<void> {
    this.#flushing = true
    this.#flushScheduled = false

    try {
      while (this.#queue.length > 0) {
        if (this.#queue[0].kind === 'read') {
          const reads: ReadEntry[] = []
          while (this.#queue.length > 0 && this.#queue[0].kind === 'read') {
            reads.push(this.#queue.shift() as ReadEntry)
          }
          await this.#flushReads(reads)
          continue
        }

        const entry = this.#queue.shift()!
        const metrics = entry.metrics
        const startedAt = performance.now()

        try {
          if (entry.kind === 'direct') {
            entry.resolve(await entry.execute())
          } else if (entry.kind === 'batch') {
            entry.resolve(await this.#db.batch(entry.statements))
          }
        } catch (error) {
          entry.reject(error)
        } finally {
          recordDbOperationFor(metrics, performance.now() - startedAt)
        }
      }
    } finally {
      this.#flushing = false
      this.#notifyIdle()
    }
  }

  async #flushReads(reads: ReadEntry[]): Promise<void> {
    const startedAt = performance.now()
    try {
      const results = await this.#db.batch(reads.map((read) => read.statement))
      reads.forEach((read, index) => {
        read.resolve(results[index] ?? { results: [] })
      })
    } catch {
      // Um statement inválido derruba o batch inteiro: reexecuta individualmente
      for (const read of reads) {
        try {
          const [result] = await this.#db.batch([read.statement])
          read.resolve(result ?? { results: [] })
        } catch (error) {
          read.reject(error)
        }
      }
    } finally {
      // Divide a duração do batch entre as leituras: cada request registra a sua
      // parte (a soma continua igual ao total) mesmo se o flush rodar em outro ALS.
      const duration = performance.now() - startedAt
      const perRead = reads.length > 0 ? duration / reads.length : 0
      for (const read of reads) {
        recordDbOperationFor(read.metrics, perRead)
      }
    }
  }

  #notifyIdle(): void {
    if (this.#queue.length > 0 || this.#flushing) return
    for (const resolve of this.#idleResolvers.splice(0)) {
      resolve()
    }
  }
}

const coalescedByBinding = new WeakMap<object, CoalescingD1>()

/** Reaproveita o wrapper por binding/D1 session (o cache de drizzle depende disso). */
export function coalesceD1(db: D1DatabaseLike): CoalescingD1 {
  const existing = coalescedByBinding.get(db as object)
  if (existing) return existing

  const wrapper = new CoalescingD1(db)
  coalescedByBinding.set(db as object, wrapper)
  return wrapper
}

