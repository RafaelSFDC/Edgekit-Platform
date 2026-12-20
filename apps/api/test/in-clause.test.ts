import { describe, it, expect } from 'vitest'
import { sql } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import Database from 'better-sqlite3'
import { buildInClause } from '../src/server/data/in-clause'

const dialect = new SQLiteSyncDialect()
const column = sql.raw('`id`')

describe('buildInClause', () => {
  it('lista pequena vira parâmetros individuais', () => {
    const query = dialect.sqlToQuery(buildInClause(column, [1, 2, 3])!)
    expect(query.params).toEqual([1, 2, 3])
    expect(query.sql).toContain('IN (')
  })

  it('lista vazia não gera cláusula', () => {
    expect(buildInClause(column, [])).toBeNull()
  })

  it('lista grande usa um único parâmetro JSON (limite de 100 do D1)', () => {
    const values = Array.from({ length: 500 }, (_, i) => i)
    const query = dialect.sqlToQuery(buildInClause(column, values)!)
    // O limite do D1 é por statement: quebrar em vários IN não reduziria nada.
    expect(query.params.length).toBe(1)
    expect(query.sql).toContain('json_each')
  })

  it('executa corretamente em SQLite com 500 valores (IN e NOT IN)', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE t (id INTEGER)')
    const insert = db.prepare('INSERT INTO t (id) VALUES (?)')
    for (let i = 0; i < 600; i++) insert.run(i)

    const values = Array.from({ length: 500 }, (_, i) => i)

    const inQuery = dialect.sqlToQuery(buildInClause(column, values)!)
    expect(db.prepare(`SELECT count(*) AS n FROM t WHERE ${inQuery.sql}`).get(...inQuery.params)).toEqual({
      n: 500,
    })

    const notInQuery = dialect.sqlToQuery(buildInClause(column, values, { negate: true })!)
    expect(
      db.prepare(`SELECT count(*) AS n FROM t WHERE ${notInQuery.sql}`).get(...notInQuery.params),
    ).toEqual({ n: 100 })
  })
})
