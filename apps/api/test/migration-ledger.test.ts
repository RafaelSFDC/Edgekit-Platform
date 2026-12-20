import { describe, it, expect } from 'vitest'
import { applyD1Migrations, mergeAppliedTags } from '../src/server/db'
import { bundledMigrations } from '../src/server/db/d1-dev-migrations.generated'

interface FakeD1State {
  ek: Set<string>
  wr: Set<string>
  hasWrangler: boolean
  batches: number
}

function createFakeD1(state: FakeD1State) {
  const statement = (query: string, args: any[] = []): any => ({
    _query: query,
    _args: args,
    bind(...bound: any[]) {
      return statement(query, bound)
    },
    async run() {
      if (query.includes('INSERT OR IGNORE INTO d1_migrations')) {
        state.wr.add(args[0])
        return { meta: { changes: 1 } }
      }
      if (query.includes('UPDATE _ek_migration_lock')) return { meta: { changes: 1 } }
      return { meta: { changes: 0 } }
    },
    async all() {
      if (query.startsWith('PRAGMA table_info')) {
        return { results: state.hasWrangler ? [{ name: 'name' }] : [] }
      }
      if (query.includes('INSERT INTO _ek_migration_lock')) {
        return { results: [{ holder: 'test' }] }
      }
      if (query.includes('SELECT tag FROM _ek_migrations')) {
        return { results: [...state.ek].map((tag) => ({ tag })) }
      }
      if (query.includes('SELECT name FROM d1_migrations')) {
        return { results: [...state.wr].map((name) => ({ name })) }
      }
      return { results: [] }
    },
    async first() {
      if (query.includes('sqlite_master')) {
        return state.hasWrangler ? { name: 'd1_migrations' } : null
      }
      return null
    },
  })

  return {
    prepare(query: string) {
      return statement(query)
    },
    async batch(statements: any[]) {
      state.batches++
      for (const stmt of statements) {
        if (stmt._query.includes('INSERT INTO _ek_migrations')) state.ek.add(stmt._args[0])
        if (stmt._query.includes('INSERT INTO d1_migrations')) state.wr.add(stmt._args[0])
      }
      return statements.map(() => [])
    },
  }
}

describe('ledger unificado de migrações D1', () => {
  const tags = bundledMigrations.map((migration) => migration.tag).filter(Boolean)

  it('mergeAppliedTags une os dois ledgers sem duplicar', () => {
    const merged = mergeAppliedTags(['0000_a', '0001_b'], ['0001_b', '0002_c'])
    expect([...merged].sort()).toEqual(['0000_a', '0001_b', '0002_c'])
    expect(mergeAppliedTags([], []).size).toBe(0)
  })

  it('não reaplica migrações já registradas pelo wrangler e grava nos dois ledgers', async () => {
    const state: FakeD1State = {
      ek: new Set(),
      wr: new Set([`${tags[0]}.sql`]),
      hasWrangler: true,
      batches: 0,
    }

    await applyD1Migrations(createFakeD1(state) as any)

    // 0000 já estava no ledger do wrangler (nome do arquivo com .sql): não é reaplicada.
    expect(state.ek).toEqual(new Set(tags.slice(1)))
    expect(state.wr).toEqual(new Set(tags.map((tag) => `${tag}.sql`)))
    expect(state.batches).toBe(tags.length - 1)
  })

  it('espelha no wrangler as tags que só existem no ledger do bootstrap', async () => {
    const state: FakeD1State = {
      ek: new Set(tags),
      wr: new Set(),
      hasWrangler: true,
      batches: 0,
    }

    await applyD1Migrations(createFakeD1(state) as any)

    expect(state.wr).toEqual(new Set(tags.map((tag) => `${tag}.sql`)))
    expect(state.batches).toBe(0)
  })

  it('segunda execução não aplica nada', async () => {
    const state: FakeD1State = { ek: new Set(), wr: new Set(), hasWrangler: true, batches: 0 }

    await applyD1Migrations(createFakeD1(state) as any)
    expect(state.batches).toBe(tags.length)

    state.batches = 0
    await applyD1Migrations(createFakeD1(state) as any)
    expect(state.batches).toBe(0)
  })

  it('sem a tabela do wrangler, mantém apenas o ledger do bootstrap', async () => {
    const state: FakeD1State = { ek: new Set(), wr: new Set(), hasWrangler: false, batches: 0 }

    await applyD1Migrations(createFakeD1(state) as any)

    expect(state.ek).toEqual(new Set(tags))
    expect(state.wr.size).toBe(0)
  })
})
