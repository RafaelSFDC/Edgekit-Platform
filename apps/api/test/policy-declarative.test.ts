import { describe, it, expect } from 'vitest'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import Database from 'better-sqlite3'
import {
  compileDeclarativeCheck,
  compileDeclarativeConditions,
  evaluateDeclarativeRecord,
  resolveDeclarativeConditions,
  type DeclarativeCheck,
} from '../src/server/policies/engine'
import type { AppVariables } from '../src/server/types'

const dialect = new SQLiteSyncDialect()

const context = (overrides: Partial<AppVariables> = {}): AppVariables =>
  ({
    user: { id: 'user-1', name: 'Ana', email: 'ana@example.com', emailVerified: true },
    role: 'user',
    ...overrides,
  }) as AppVariables

describe('Policy engine declarativo', () => {
  it('resolveDeclarativeConditions substitui tokens @auth.*', () => {
    const resolved = resolveDeclarativeConditions(
      [
        { field: 'user_id', op: 'eq', value: '@auth.id' },
        { field: 'organization_id', op: 'eq', value: '@auth.org_id' },
      ],
      context({ session: { activeOrganizationId: 'org-9' } as any }),
    )

    expect(resolved).toEqual([
      { field: 'user_id', op: 'eq', value: 'user-1' },
      { field: 'organization_id', op: 'eq', value: 'org-9' },
    ])
  })

  it('resolveDeclarativeConditions rejeita condições inválidas (fail closed)', () => {
    expect(resolveDeclarativeConditions([], context())).toBeNull()
    expect(
      resolveDeclarativeConditions([{ field: 'user id', op: 'eq', value: 1 }], context()),
    ).toBeNull()
    expect(
      resolveDeclarativeConditions([{ field: 'user_id', op: 'drop' as any, value: 1 }], context()),
    ).toBeNull()
  })

  it('compileDeclarativeCheck troca colunas gravadas pelos novos valores', () => {
    const check: DeclarativeCheck = {
      operator: 'and',
      conditions: [
        { field: 'user_id', op: 'eq', value: '' },
        { field: 'title', op: 'eq', value: 'ok' },
      ],
    }

    const query = dialect.sqlToQuery(compileDeclarativeCheck(check, { title: 'novo' })!)
    // user_id não foi alterado: continua referenciando a coluna existente
    expect(query.sql).toContain('`user_id`')
    // title foi alterado: vira parâmetro com o novo valor, não a coluna antiga
    expect(query.params).toContain('novo')
    expect(query.sql).not.toContain('`title`')
  })

  it('compileDeclarativeConditions usa a coluna real no USING', () => {
    const query = dialect.sqlToQuery(
      compileDeclarativeConditions(
        [{ field: 'user_id', op: 'eq', value: '@auth.id' }],
        'and',
        context(),
      )!,
    )
    expect(query.sql).toContain('`user_id`')
    expect(query.params).toContain('user-1')
  })

  it('evaluateDeclarativeRecord espelha os operadores do compilador SQL', () => {
    const check = (conditions: DeclarativeCheck['conditions'], operator: 'and' | 'or' = 'and') => ({
      operator,
      conditions,
    })

    expect(
      evaluateDeclarativeRecord(check([{ field: 'user_id', op: 'eq', value: 'u1' }]), {
        user_id: 'u1',
      }),
    ).toEqual({ ok: true })

    expect(
      evaluateDeclarativeRecord(check([{ field: 'age', op: 'gte', value: 18 }]), { age: '21' }),
    ).toEqual({ ok: true })

    expect(
      evaluateDeclarativeRecord(check([{ field: 'title', op: 'like', value: 'pub%' }]), {
        title: 'Published',
      }),
    ).toEqual({ ok: true })

    expect(
      evaluateDeclarativeRecord(check([{ field: 'status', op: 'in', value: ['a', 'b'] }]), {
        status: 'b',
      }),
    ).toEqual({ ok: true })

    expect(
      evaluateDeclarativeRecord(check([{ field: 'deleted_at', op: 'is_null' }]), {
        deleted_at: null,
      }),
    ).toEqual({ ok: true })

    // OR: uma condição verdadeira basta
    expect(
      evaluateDeclarativeRecord(
        check(
          [
            { field: 'a', op: 'eq', value: 1 },
            { field: 'b', op: 'eq', value: 2 },
          ],
          'or',
        ),
        { a: 9, b: 2 },
      ),
    ).toEqual({ ok: true })

    // AND: uma falha derruba a regra
    const failed = evaluateDeclarativeRecord(
      check([
        { field: 'a', op: 'eq', value: 1 },
        { field: 'b', op: 'eq', value: 2 },
      ]),
      { a: 9, b: 2 },
    )
    expect(failed.ok).toBe(false)
  })

  it('evaluateDeclarativeRecord falha fechado quando o campo não foi informado', () => {
    const verdict = evaluateDeclarativeRecord(
      { operator: 'and', conditions: [{ field: 'title', op: 'eq', value: 'ok' }] },
      { user_id: 'u1' },
    )
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.message).toContain('title')
  })
})

describe('Semântica do WITH CHECK', () => {
  it('lista in vazia falha fechado no SQL e no avaliador', () => {
    const check: DeclarativeCheck = {
      operator: 'and',
      conditions: [{ field: 'role', op: 'in', value: [] }],
    }
    expect(evaluateDeclarativeRecord(check, { role: 'admin' }).ok).toBe(false)
    expect(dialect.sqlToQuery(compileDeclarativeCheck(check)!).sql).toContain('1 = 0')
  })

  it('comparação com NULL nunca é verdadeira (lógica de três valores)', () => {
    expect(
      evaluateDeclarativeRecord(
        { operator: 'and', conditions: [{ field: 'deleted_at', op: 'eq', value: null }] },
        { deleted_at: null },
      ).ok,
    ).toBe(false)
    expect(
      evaluateDeclarativeRecord(
        { operator: 'and', conditions: [{ field: 'deleted_at', op: 'is_null' }] },
        { deleted_at: null },
      ).ok,
    ).toBe(true)
  })

  it('override de coluna ignora a caixa do nome', () => {
    const query = dialect.sqlToQuery(
      compileDeclarativeCheck(
        { operator: 'and', conditions: [{ field: 'title', op: 'eq', value: 'ok' }] },
        { TITLE: 'novo' },
      )!,
    )
    expect(query.params).toContain('novo')
    expect(query.sql).not.toContain('`title`')
  })

  it('avaliador JS concorda com a execução SQL para o mesmo registro', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE t (title TEXT, deleted_at TEXT, age INTEGER)')
    db.prepare('INSERT INTO t (title, deleted_at, age) VALUES (?, ?, ?)').run('ok', null, 21)
    const record = { title: 'ok', deleted_at: null, age: 21 }

    const cases: Array<{ conditions: DeclarativeCheck['conditions']; operator?: 'and' | 'or' }> = [
      { conditions: [{ field: 'title', op: 'eq', value: 'ok' }] },
      { conditions: [{ field: 'title', op: 'eq', value: 'no' }] },
      { conditions: [{ field: 'deleted_at', op: 'is_null' }] },
      { conditions: [{ field: 'deleted_at', op: 'eq', value: null }] },
      { conditions: [{ field: 'age', op: 'gte', value: 18 }] },
      { conditions: [{ field: 'title', op: 'like', value: 'o%' }] },
      { conditions: [{ field: 'age', op: 'in', value: [20, 21] }] },
      { conditions: [{ field: 'title', op: 'in', value: [] }] },
      { conditions: [{ field: 'age', op: 'gt', value: 100 }] },
      {
        conditions: [
          { field: 'title', op: 'eq', value: 'no' },
          { field: 'age', op: 'eq', value: 21 },
        ],
        operator: 'or',
      },
    ]

    for (const item of cases) {
      const operator = item.operator ?? 'and'
      const check: DeclarativeCheck = { operator, conditions: item.conditions }
      const compiled = compileDeclarativeConditions(
        item.conditions,
        operator,
        {} as AppVariables,
      )!
      const query = dialect.sqlToQuery(compiled)
      const row = db.prepare(`SELECT 1 AS ok FROM t WHERE ${query.sql}`).get(...query.params)
      expect(evaluateDeclarativeRecord(check, record).ok).toBe(Boolean(row))
    }
  })
})
