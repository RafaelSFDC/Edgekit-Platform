import { drizzle as drizzleD1 } from 'drizzle-orm/d1'
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core'
import type Database from 'better-sqlite3'
import type { D1Database } from '@cloudflare/workers-types'
import { nanoid } from 'nanoid'

import { getBindings } from '../env'
import { bundledMigrations } from './d1-dev-migrations.generated'
import { getD1Session } from './d1-session'
import { coalesceD1 } from './coalescing-d1'
import * as schema from './schema'

export type AppDatabase = BaseSQLiteDatabase<
  'sync' | 'async',
  unknown,
  typeof schema
>

let sqliteDb: AppDatabase | undefined
let sqliteDatabasePath: string | undefined
let sqliteConnection: Database.Database | undefined

let d1DbInstance: AppDatabase | undefined
let d1DatabaseBinding: unknown | undefined

export type DatabaseRuntime =
  | {
      kind: 'd1'
      provider: 'sqlite'
      db: AppDatabase
    }
  | {
      kind: 'sqlite'
      provider: 'sqlite'
      db: AppDatabase
      path: string
    }

const MIGRATION_LOCK_TTL_MS = 60_000

/**
 * Aplica migrações pendentes no D1 de forma atômica e com lock entre instâncias.
 * Cada migração roda em um único batch (transação) junto com a marcação da tag:
 * ou aplica tudo, ou nada. Falhas propagam em vez de serem engolidas.
 */
async function applyD1Migrations(d1: D1Database): Promise<void> {
  await d1.prepare('CREATE TABLE IF NOT EXISTS _ek_migrations (tag text PRIMARY KEY)').run()

  const appliedRows = await d1.prepare('SELECT tag FROM _ek_migrations').all<{ tag: string }>()
  const applied = new Set((appliedRows.results ?? []).map((row) => String(row.tag)))
  const pending = bundledMigrations.filter((migration) => migration.sql && !applied.has(migration.tag))

  if (pending.length === 0) {
    return
  }

  const holder = nanoid()
  const now = Date.now()

  await d1
    .prepare(
      'CREATE TABLE IF NOT EXISTS _ek_migration_lock (id integer PRIMARY KEY, holder text NOT NULL, expires_at integer NOT NULL)',
    )
    .run()

  // CAS: adquire o lock se estiver expirado ou se já for nosso
  const lock = await d1
    .prepare(
      'INSERT INTO _ek_migration_lock (id, holder, expires_at) VALUES (1, ?, ?) ' +
        'ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at ' +
        'WHERE _ek_migration_lock.expires_at < ? OR _ek_migration_lock.holder = ? RETURNING holder',
    )
    .bind(holder, now + MIGRATION_LOCK_TTL_MS, now, holder)
    .all()

  if (!lock.results?.length) {
    // Outra instância está migrando. Não marcamos como pronto: espera curta
    // até o schema ficar consistente, senão falha alto (em vez de servir schema incompleto).
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const rows = await d1.prepare('SELECT tag FROM _ek_migrations').all<{ tag: string }>()
      const appliedNow = new Set((rows.results ?? []).map((row) => String(row.tag)))
      if (pending.every((migration) => appliedNow.has(migration.tag))) {
        return
      }
    }
    throw new Error(
      'Migrações em andamento por outra instância e não concluídas a tempo; tente novamente.',
    )
  }

  try {
    // Re-checa após adquirir o lock: outra instância pode ter aplicado migrações
    // enquanto esta esperava.
    const freshRows = await d1.prepare('SELECT tag FROM _ek_migrations').all<{ tag: string }>()
    const freshApplied = new Set((freshRows.results ?? []).map((row) => String(row.tag)))

    for (const migration of pending) {
      if (freshApplied.has(migration.tag)) {
        continue
      }

      // Renova o lease antes de cada batch (migrações grandes podem passar do TTL)
      const renewed = await d1
        .prepare('UPDATE _ek_migration_lock SET expires_at = ? WHERE id = 1 AND holder = ?')
        .bind(Date.now() + MIGRATION_LOCK_TTL_MS, holder)
        .run()

      if (!renewed.meta.changes) {
        throw new Error('Lock de migração perdido; abortando para evitar execução concorrente.')
      }

      const statements = migration.sql
        .split('--> statement-breakpoint')
        .map((statement) => statement.trim())
        .filter((statement) => statement && !statement.toUpperCase().startsWith('PRAGMA'))

      console.info(`[D1 Bootstrap] Executando migração: ${migration.tag}`)

      await d1.batch([
        ...statements.map((statement) => d1.prepare(statement)),
        d1.prepare('INSERT INTO _ek_migrations (tag) VALUES (?)').bind(migration.tag),
      ])

      console.info(`[D1 Bootstrap] Migração aplicada com sucesso: ${migration.tag}`)
    }
  } finally {
    try {
      await d1
        .prepare('DELETE FROM _ek_migration_lock WHERE id = 1 AND holder = ?')
        .bind(holder)
        .run()
    } catch {
      // O lock expira sozinho pelo TTL
    }
  }
}

let d1ReadyState: 'idle' | 'bootstrapping' | 'ready' = 'idle'
let bootstrapPromise: Promise<void> | null = null

async function ensureD1Ready(d1: D1Database): Promise<void> {
  if (d1ReadyState === 'ready') {
    return Promise.resolve()
  }

  // Otimização de Cold Start: Em produção na Cloudflare, as migrações DDL são gerenciadas
  // pelo pipeline de deploy/CI (wrangler d1 migrations apply).
  // Desonera o Worker de inspecionar tabelas e executar DDL a cada cold start.
  const bindings = await getBindings()
  const isProduction = bindings.ENVIRONMENT === 'production'
  const autoMigrate = bindings.AUTO_MIGRATE === 'true'

  if (isProduction && !autoMigrate) {
    d1ReadyState = 'ready'
    return Promise.resolve()
  }

  if (d1ReadyState === 'bootstrapping' && bootstrapPromise) {
    return bootstrapPromise
  }

  d1ReadyState = 'bootstrapping'

  bootstrapPromise = applyD1Migrations(d1)
    .then(() => {
      d1ReadyState = 'ready'
    })
    .catch((error) => {
      // Falha alto: melhor um erro claro do que seguir com schema inconsistente
      console.error('[D1 Bootstrap] Falha crítica no bootstrap:', error)
      d1ReadyState = 'idle'
      bootstrapPromise = null
      throw error
    })

  return bootstrapPromise
}

export async function getDatabaseRuntime(): Promise<DatabaseRuntime> {
  const bindings = await getBindings()

  if (bindings.DB) {
    // Quando há uma sessão D1 do request (Sessions API), as queries passam por ela
    // para garantir read-your-writes; o bootstrap de migrações usa o binding direto.
    // O wrapper coalesce SELECTs concorrentes em um único batch().
    const session = getD1Session()
    const d1Binding: unknown = coalesceD1((session?.db ?? bindings.DB) as any)

    if (!d1DbInstance || d1DatabaseBinding !== d1Binding) {
      d1DbInstance = drizzleD1(d1Binding as any, { schema })
      d1DatabaseBinding = d1Binding
    }

    const db = d1DbInstance
    await ensureD1Ready(bindings.DB)

    return {
      kind: 'd1',
      provider: 'sqlite',
      db,
    }
  }

  const rawPath = bindings.DATABASE_URL || 'dev.db'
  let currentPath = rawPath
  if (typeof process !== 'undefined') {
    const { existsSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    if (!existsSync(currentPath)) {
      for (const parent of [resolve(process.cwd(), '..'), resolve(process.cwd(), '../..')]) {
        const candidate = resolve(parent, rawPath)
        if (existsSync(candidate)) {
          currentPath = candidate
          break
        }
      }
    }
  }

  if (!sqliteDb || sqliteDatabasePath !== currentPath) {
    sqliteConnection?.close()
    const [{ default: Database }, { drizzle: drizzleSqlite }, { migrate }] = await Promise.all([
      import('better-sqlite3'),
      import('drizzle-orm/better-sqlite3'),
      import('drizzle-orm/better-sqlite3/migrator'),
    ])

    sqliteDatabasePath = currentPath
    sqliteConnection = new Database(sqliteDatabasePath)
    sqliteConnection.pragma('journal_mode = WAL')
    // Mesma semântica do D1 (FKs sempre habilitadas). Defensivo: alguns builds do
    // SQLite (incluindo o do better-sqlite3) já vêm com foreign_keys ligado por padrão.
    sqliteConnection.pragma('foreign_keys = ON')
    sqliteDb = drizzleSqlite(sqliteConnection, { schema })

    const { existsSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    let migrationsFolder = './drizzle'
    for (const dir of [process.cwd(), resolve(process.cwd(), '..'), resolve(process.cwd(), '../..')]) {
      const candidate = resolve(dir, 'drizzle')
      if (existsSync(candidate)) {
        migrationsFolder = candidate
        break
      }
    }

    if (existsSync(migrationsFolder)) {
      migrate(sqliteDb as any, {
        migrationsFolder,
      })
    }
  }

  return {
    kind: 'sqlite',
    provider: 'sqlite',
    db: sqliteDb,
    path: sqliteDatabasePath || currentPath,
  }
}

export async function getDb(): Promise<AppDatabase> {
  const runtime = await getDatabaseRuntime()
  return runtime.db
}

export { schema }
