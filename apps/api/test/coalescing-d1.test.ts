import { describe, it, expect } from 'vitest'
import { coalesceD1 } from '../src/server/db/coalescing-d1'

class FakeStatement {
  constructor(
    public db: FakeD1,
    public sql: string,
    public values: unknown[] = [],
  ) {}

  bind(...values: unknown[]) {
    return new FakeStatement(this.db, this.sql, values)
  }

  async all() {
    return this.db.execute(this) as Promise<{ results: any[] }>
  }

  async run() {
    return this.db.execute(this)
  }

  async raw<T = unknown[]>() {
    const result = await this.db.execute(this)
    return result.results.map((row) => Object.values(row as Record<string, unknown>)) as T[]
  }
}

class FakeD1 {
  operations: string[] = []
  failNextMultiStatementBatch = false

  prepare(sql: string) {
    return new FakeStatement(this, sql)
  }

  async batch(statements: FakeStatement[]) {
    this.operations.push(`batch:${statements.map((statement) => statement.sql).join('|')}`)

    if (statements.length > 1 && this.failNextMultiStatementBatch) {
      this.failNextMultiStatementBatch = false
      throw new Error('batch failed')
    }

    return statements.map((statement) => {
      if (statement.sql.includes('boom')) {
        throw new Error('boom')
      }
      return { results: [{ sql: statement.sql, values: statement.values }] }
    })
  }

  async execute(statement: FakeStatement) {
    this.operations.push(`direct:${statement.sql}`)
    return { results: [{ sql: statement.sql, values: statement.values }] }
  }
}

describe('CoalescingD1', () => {
  it('agrupa SELECTs concorrentes em um único batch preservando a ordem', async () => {
    const d1 = new FakeD1()
    const client = coalesceD1(d1)

    const [first, second] = await Promise.all([
      client.prepare('SELECT 1').bind('x').all(),
      client.prepare('SELECT 2').all(),
    ])

    expect(d1.operations).toEqual(['batch:SELECT 1|SELECT 2'])
    expect(first.results).toEqual([{ sql: 'SELECT 1', values: ['x'] }])
    expect(second.results).toEqual([{ sql: 'SELECT 2', values: [] }])
  })

  it('mantém a ordem read -> write (o write não fura a fila)', async () => {
    const d1 = new FakeD1()
    const client = coalesceD1(d1)

    const readPromise = client.prepare('SELECT 1').all()
    const writePromise = client.prepare('INSERT INTO t VALUES (1)').run()
    await Promise.all([readPromise, writePromise])

    expect(d1.operations).toEqual(['batch:SELECT 1', 'direct:INSERT INTO t VALUES (1)'])
  })

  it('não coalesce writes nem WITH', async () => {
    const d1 = new FakeD1()
    const client = coalesceD1(d1)

    await client.prepare('INSERT INTO t VALUES (1)').run()
    await client.prepare('WITH x AS (SELECT 1) SELECT * FROM x').all()

    expect(d1.operations).toEqual([
      'direct:INSERT INTO t VALUES (1)',
      'direct:WITH x AS (SELECT 1) SELECT * FROM x',
    ])
  })

  it('raw() executa direto (batch não preserva colunas duplicadas)', async () => {
    const d1 = new FakeD1()
    const client = coalesceD1(d1)

    const rows = await client.prepare('SELECT 1').raw()
    expect(d1.operations).toEqual(['direct:SELECT 1'])
    expect(rows).toEqual([['SELECT 1', []]])
  })

  it('em falha do batch, reexecuta individualmente e isola o statement inválido', async () => {
    const d1 = new FakeD1()
    d1.failNextMultiStatementBatch = true
    const client = coalesceD1(d1)

    const results = await Promise.allSettled([
      client.prepare('SELECT 1').all(),
      client.prepare('SELECT boom').all(),
    ])

    expect(results[0].status).toBe('fulfilled')
    expect(results[1].status).toBe('rejected')
    expect(d1.operations).toEqual([
      'batch:SELECT 1|SELECT boom',
      'batch:SELECT 1',
      'batch:SELECT boom',
    ])
  })

  it('batch() explícito faz unwrap dos statements e preserva a ordem da fila', async () => {
    const d1 = new FakeD1()
    const client = coalesceD1(d1)

    const pendingRead = client.prepare('SELECT 0').all()
    const results = await client.batch([client.prepare('SELECT 1').bind('x')])
    await pendingRead

    expect(d1.operations).toEqual(['batch:SELECT 0', 'batch:SELECT 1'])
    expect(results).toEqual([{ results: [{ sql: 'SELECT 1', values: ['x'] }] }])
  })
})
