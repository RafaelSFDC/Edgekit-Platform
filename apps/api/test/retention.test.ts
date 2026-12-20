import { describe, it, expect, beforeAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { getDb } from '../src/server/db'
import {
  ekAdmins,
  ekAdminSessions,
  ekAuditLogs,
  ekRateLimits,
  ekWebhookDeliveries,
  sessions,
  users,
  verifications,
} from '../src/server/db/schema'
import { pruneExpiredData } from '../src/server/maintenance/retention'

const NOW = new Date('2026-06-01T12:00:00Z')
const DAY = 24 * 60 * 60 * 1000

describe('Poda de dados operacionais expirados (retention)', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = ':memory:'
    const db = await getDb()
    // Os deletes abaixo limpam as tabelas reais: nunca rodar fora do banco isolado
    const databases: any[] = await db.all(sql`PRAGMA database_list`)
    const file = databases?.[0]?.file ?? ''
    if (file !== '') {
      throw new Error(`retention.test.ts exige banco em memória (recebeu "${file}")`)
    }
    try { await db.delete(ekAdminSessions) } catch {}
    try { await db.delete(ekAdmins) } catch {}
    try { await db.delete(ekAuditLogs) } catch {}
    try { await db.delete(ekWebhookDeliveries) } catch {}
    try { await db.delete(ekRateLimits) } catch {}
    try { await db.delete(sessions) } catch {}
    try { await db.delete(users) } catch {}
    try { await db.delete(verifications) } catch {}
  })

  it('remove apenas as linhas fora da janela de retenção', async () => {
    const db = await getDb()
    const old = new Date(NOW.getTime() - 100 * DAY)
    const recent = new Date(NOW.getTime() - 1 * DAY)

    await db.insert(ekAuditLogs).values([
      { id: 'audit_old', action: 'a', entity: 'e', actorType: 'system', createdAt: old },
      { id: 'audit_new', action: 'a', entity: 'e', actorType: 'system', createdAt: recent },
    ])
    await db.insert(ekWebhookDeliveries).values([
      { id: 'delivery_old', webhookId: 'w', event: 'e', url: 'u', createdAt: old },
      { id: 'delivery_new', webhookId: 'w', event: 'e', url: 'u', createdAt: recent },
    ])
    await db.insert(ekRateLimits).values([
      { key: 'old-window', windowStart: NOW.getTime() - 48 * 60 * 60 * 1000, count: 1 },
      { key: 'new-window', windowStart: NOW.getTime() - 60 * 1000, count: 1 },
    ])
    await db.insert(ekAdmins).values({
      id: 'admin_1',
      name: 'Admin',
      email: 'admin@retention.dev',
      password: 'x',
      role: 'owner',
      createdAt: recent,
      updatedAt: recent,
    })
    await db.insert(ekAdminSessions).values([
      { id: 'admin_session_old', token: 't1', adminId: 'admin_1', expiresAt: old, createdAt: old },
      { id: 'admin_session_new', token: 't2', adminId: 'admin_1', expiresAt: new Date(NOW.getTime() + DAY), createdAt: recent },
    ])
    await db.insert(users).values({
      id: 'user_1',
      name: 'User',
      email: 'user@retention.dev',
      createdAt: recent,
      updatedAt: recent,
    })
    await db.insert(sessions).values([
      { id: 'session_old', token: 's1', userId: 'user_1', expiresAt: old, createdAt: old, updatedAt: old },
      { id: 'session_new', token: 's2', userId: 'user_1', expiresAt: new Date(NOW.getTime() + DAY), createdAt: recent, updatedAt: recent },
    ])
    await db.insert(verifications).values([
      { id: 'verification_old', identifier: 'i', value: 'v', expiresAt: old },
      { id: 'verification_new', identifier: 'i', value: 'v', expiresAt: new Date(NOW.getTime() + DAY) },
    ])

    const result = await pruneExpiredData(undefined, NOW)

    expect(result).toEqual({
      auditLogs: 1,
      webhookDeliveries: 1,
      rateLimits: 1,
      expiredAdminSessions: 1,
      expiredSessions: 1,
      expiredVerifications: 1,
    })

    expect((await db.select().from(ekAuditLogs).all()).map((r) => r.id)).toEqual(['audit_new'])
    expect((await db.select().from(ekAdminSessions).all()).map((r) => r.id)).toEqual(['admin_session_new'])
    expect((await db.select().from(verifications).all()).map((r) => r.id)).toEqual(['verification_new'])
    expect((await db.select().from(sessions).all()).map((r) => r.id)).toEqual(['session_new'])
    expect((await db.select().from(ekWebhookDeliveries).all()).map((r) => r.id)).toEqual(['delivery_new'])
    expect((await db.select().from(ekRateLimits).all()).map((r) => r.key)).toEqual(['new-window'])
  })

  it('política com zero desativa a poda daquela categoria', async () => {
    const db = await getDb()
    await db.insert(ekAuditLogs).values({
      id: 'audit_kept',
      action: 'a',
      entity: 'e',
      actorType: 'system',
      createdAt: new Date(NOW.getTime() - 365 * DAY),
    })

    const result = await pruneExpiredData(
      { auditLogDays: 0, webhookDeliveryDays: 0, rateLimitHours: 0 },
      NOW,
    )

    expect(result.auditLogs).toBe(0)
    expect(result.webhookDeliveries).toBe(0)
    expect(result.rateLimits).toBe(0)
    const kept = await db.select().from(ekAuditLogs).where(eq(ekAuditLogs.id, 'audit_kept')).get()
    expect(kept).toBeDefined()
  })
})
