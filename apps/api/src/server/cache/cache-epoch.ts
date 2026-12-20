import { eq, sql } from 'drizzle-orm'
import { getDb } from '../db'
import { ekSettings } from '../db/schema'

const epochKey = (namespace: string) => `cache_epoch:${namespace}`

/** Lê o epoch compartilhado de um namespace (0 se ainda não existir). */
export async function readCacheEpoch(namespace: string): Promise<number> {
  const db = await getDb()
  const row = await db
    .select()
    .from(ekSettings)
    .where(eq(ekSettings.key, epochKey(namespace)))
    .get()

  return row ? Number(row.value) || 0 : 0
}

/** Incrementa o epoch compartilhado atomicamente, invalidando caches em todos os isolates. */
export async function bumpCacheEpoch(namespace: string): Promise<void> {
  const db = await getDb()
  const key = epochKey(namespace)
  const now = new Date()

  await db
    .insert(ekSettings)
    .values({ key, value: '1', createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: ekSettings.key,
      set: {
        value: sql`CAST(CAST(${ekSettings.value} AS INTEGER) + 1 AS TEXT)`,
        updatedAt: now,
      },
    })
}
