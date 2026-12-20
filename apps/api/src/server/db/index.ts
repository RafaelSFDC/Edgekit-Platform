import { drizzle as drizzleD1 } from 'drizzle-orm/d1'
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core'
import type Database from 'better-sqlite3'
import type { D1Database } from '@cloudflare/workers-types'
import { nanoid } from 'nanoid'

import { getBindings } from '../env'
import { isProductionEnvironment } from '../errors'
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

// Cache do drizzle por wrapper D1 (sessão do request). WeakMap mantém a instância
// estável mesmo com requests concorrentes, sem prender sessões antigas na memória.
const d1DrizzleCache = new WeakMap<object, AppDatabase>()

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
 * Une as tags já aplicadas pelos dois ledgers possíveis: `_ek_migrations`
 * (bootstrap do Worker) e `d1_migrations` (wrangler d1 migrations apply).
 * Sem isso, alternar entre os dois pipelines reaplicaria migrações já executadas.
 */
export function mergeAppliedTags(
  ekTags: Iterable<string>,
  wranglerTags: Iterable<string>,
): Set<string> {
  const applied = new Set<string>()
  for (const tag of ekTags) applied.add(String(tag))
  for (const tag of wranglerTags) applied.add(String(tag))
  return applied
}

async function hasWranglerMigrationsTable(d1: D1Database): Promise<boolean> {
  try {
    const table = await d1
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")
      .first<{ name: string }>()
    if (!table) return false
    // Só usamos o ledger do wrangler se o formato esperado existir.
    const columns = await d1.prepare('PRAGMA table_info(d1_migrations)').all<{ name: string }>()
    return (columns.results ?? []).some((column) => column.name === 'name')
  } catch {
    return false
  }
}

async function syncAppliedTags(d1: D1Database, hasWranglerTable: boolean): Promise<Set<string>> {
  const ekRows = await d1.prepare('SELECT tag FROM _ek_migrations').all<{ tag: string }>()
  const ekTags = (ekRows.results ?? []).map((row) => String(row.tag))

  let wranglerNames: string[] = []
  if (hasWranglerTable) {
    const wrRows = await d1.prepare('SELECT name FROM d1_migrations').all<{ name: string }>()
    wranglerNames = (wrRows.results ?? []).map((row) => String(row.name))

    // O wrangler grava o nome do arquivo com extensão (.sql). Tags aplicadas apenas
    // pelo bootstrap são espelhadas no ledger dele para não serem reaplicadas depois.
    const known = new Set(wranglerNames)
    for (const tag of ekTags) {
      const wranglerName = `${tag}.sql`
      if (!known.has(wranglerName)) {
        await d1.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').bind(wranglerName).run()
        known.add(wranglerName)
      }
    }
  }

  return mergeAppliedTags(
    ekTags,
    wranglerNames.map((name) => name.replace(/\.sql$/i, '')),
  )
}

/**
 * Aplica migrações pendentes no D1 de forma atômica e com lock entre instâncias.
 * Cada migração roda em um único batch (transação) junto com a marcação da tag:
 * ou aplica tudo, ou nada. Falhas propagam em vez de serem engolidas.
 */
export async function applyD1Migrations(d1: D1Database): Promise<void> {
  await d1.prepare('CREATE TABLE IF NOT EXISTS _ek_migrations (tag text PRIMARY KEY)').run()

  const hasWranglerTable = await hasWranglerMigrationsTable(d1)
  const applied = await syncAppliedTags(d1, hasWranglerTable)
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
      const appliedNow = await syncAppliedTags(d1, hasWranglerTable)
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
    const freshApplied = await syncAppliedTags(d1, hasWranglerTable)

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

      // A tag é gravada nos dois ledgers para que o wrangler não reaplique depois.
      const trackerStatements = [
        d1.prepare('INSERT INTO _ek_migrations (tag) VALUES (?)').bind(migration.tag),
      ]
      if (hasWranglerTable) {
        trackerStatements.push(d1.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(`${migration.tag}.sql`))
      }

      await d1.batch([
        ...statements.map((statement) => d1.prepare(statement)),
        ...trackerStatements,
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
  const isProduction = isProductionEnvironment(bindings.ENVIRONMENT)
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

    let db = d1DrizzleCache.get(d1Binding as object)
    if (!db) {
      db = drizzleD1(d1Binding as any, { schema })
      d1DrizzleCache.set(d1Binding as object, db)
    }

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
