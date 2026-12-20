import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { claimInitialAdmin } from '../src/server/auth/admin-auth'

function createMemoryDb() {
  const sqlite = new Database(':memory:')
  sqlite.exec(`
    CREATE TABLE _ek_admins (
      id text PRIMARY KEY,
      email text NOT NULL UNIQUE,
      name text NOT NULL,
      password text NOT NULL,
      role text NOT NULL DEFAULT 'admin',
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    )
  `)
  return { sqlite, db: drizzle(sqlite) as any }
}

describe('claimInitialAdmin', () => {
  it('cria apenas um owner quando duas requisições de setup chegam juntas', async () => {
    const { sqlite, db } = createMemoryDb()
    const base = { name: 'Owner', password: 'hash', createdAt: new Date('2026-01-01T00:00:00Z') }

    const results = await Promise.all([
      claimInitialAdmin(db, { ...base, id: 'admin-a', email: 'a@edgekit.dev' }),
      claimInitialAdmin(db, { ...base, id: 'admin-b', email: 'b@edgekit.dev' }),
    ])

    expect(results.filter(Boolean)).toHaveLength(1)
    const row = sqlite.prepare('SELECT COUNT(*) as total FROM _ek_admins').get() as { total: number }
    expect(row.total).toBe(1)
    sqlite.close()
  })

  it('grava o proprietário com role owner e timestamps em segundos', async () => {
    const { sqlite, db } = createMemoryDb()
    const createdAt = new Date('2026-01-01T00:00:00Z')

    const claimed = await claimInitialAdmin(db, {
      id: 'admin-a',
      name: 'Owner',
      email: 'a@edgekit.dev',
      password: 'hash',
      createdAt,
    })

    expect(claimed).toBe(true)
    const row = sqlite.prepare('SELECT role, created_at, updated_at, name, email FROM _ek_admins').get() as {
      role: string
      created_at: number
      updated_at: number
      name: string
      email: string
    }
    expect(row.role).toBe('owner')
    expect(row.created_at).toBe(Math.floor(createdAt.getTime() / 1000))
    expect(row.updated_at).toBe(Math.floor(createdAt.getTime() / 1000))
    expect(row.name).toBe('Owner')
    expect(row.email).toBe('a@edgekit.dev')
    sqlite.close()
  })
})
