import { Hono } from 'hono'
import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { AppEnv } from '../../types'
import { getDb } from '../../db'
import { ekAuditLogs } from '../../db/schema'
import { requireAdminRole } from '../../auth/middleware'

export const monitoringRoutes = new Hono<AppEnv>()

const AuditLogQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  action: z.string().trim().max(100).optional(),
  entity: z.string().trim().max(100).optional(),
})

// Ler a trilha de auditoria: antes ela era somente-escrita para os operadores.
monitoringRoutes.get('/audit-logs', requireAdminRole('viewer'), async (c) => {
  const parsed = AuditLogQuerySchema.safeParse(c.req.query())
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: { code: 'INVALID_QUERY', message: parsed.error.errors[0]?.message || 'Filtros inválidos.' },
      },
      400,
    )
  }

  const { limit, offset, action, entity } = parsed.data
  const conditions: SQL[] = []
  if (action) conditions.push(eq(ekAuditLogs.action, action))
  if (entity) conditions.push(eq(ekAuditLogs.entity, entity))
  const where = conditions.length > 0 ? and(...conditions) : undefined

  const db = await getDb()
  const rows = await db
    .select()
    .from(ekAuditLogs)
    .where(where)
    .orderBy(desc(ekAuditLogs.createdAt), desc(ekAuditLogs.id))
    .limit(limit)
    .offset(offset)
    .all()

  const totalRow = await db
    .select({ count: sql<number>`count(*)` })
    .from(ekAuditLogs)
    .where(where)
    .get()

  return c.json({
    success: true,
    data: {
      logs: rows.map((row) => {
        let details: unknown = row.details
        if (typeof row.details === 'string') {
          try {
            details = JSON.parse(row.details)
          } catch {
            details = row.details
          }
        }
        return { ...row, details }
      }),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    },
  })
})
