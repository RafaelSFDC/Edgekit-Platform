import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import {
  columnIssue,
  getTableColumns,
  policyAwareError,
  resolveTableAccessWithEngine,
  sanitizeIdentifier,
} from '../access'
import { broadcastDatabaseEvent } from '../cdc'

// Atualizar registro por ID com Anti-Hijack Guardrail, Policy Engine e CDC Broadcast
export async function updateRowHandler(c: Context<AppEnv>) {
  const table = c.req.param('table') ?? ''
  sanitizeIdentifier(table)
  const id = c.req.param('id') ?? ''
  const runtime = await getDatabaseRuntime()
  const db = runtime.db
  const validCols = await getTableColumns(db, table)

  try {
    const access = await resolveTableAccessWithEngine(db, table, c, 'update')
    const isPlatformAdmin = Boolean(access.bypass)

    const body = await c.req.json().catch(() => ({}))
    const data = { ...body }
    delete data.id

    // Anti-Hijacking Guardrail: Não permite que usuários comuns alterem o autor/organização
    if (!isPlatformAdmin) {
      delete data['user_id']
      delete data['organization_id']
      if (access.injectValues) {
        for (const k of Object.keys(access.injectValues)) {
          delete data[k]
        }
      }
    }

    const keys = Object.keys(data)
    if (keys.length === 0) {
      return c.json({ success: false, error: { message: 'Campos vazios para atualização.' } }, 400)
    }

    for (const k of keys) {
      sanitizeIdentifier(k)
      const issue = columnIssue(validCols, k, table, { column: `Coluna "${k}" não existe na tabela "${table}".` })
      if (issue) {
        return c.json({ success: false, error: issue }, 400)
      }
    }

    const setClauses = sql.join(
      keys.map((k) => sql`${sql.raw(`\`${k}\``)} = ${data[k]}`),
      sql.raw(', '),
    )

    const whereConditions: SQL[] = [sql`\`id\` = ${id}`]
    if (access.whereCondition) {
      whereConditions.push(access.whereCondition)
    }

    const whereClause = sql.join(whereConditions, sql.raw(' AND '))
    const updateQuery = sql`UPDATE ${sql.raw(`\`${table}\``)} SET ${setClauses} WHERE ${whereClause} RETURNING *`

    const updated: any[] = await db.all(updateQuery)
    if (!updated || updated.length === 0) {
      return c.json(
        {
          success: false,
          error: {
            message: 'Registro não encontrado ou você não possui permissão para atualizá-lo.',
            code: 'NOT_FOUND_OR_FORBIDDEN',
          },
        },
        404,
      )
    }

    const updatedRecord = updated[0]
    await broadcastDatabaseEvent(c, table, 'UPDATE', updatedRecord)

    return c.json({ success: true, data: updatedRecord })
  } catch (err: any) {
    return policyAwareError(c, err, 'DB_UPDATE_ERROR')
  }
}
