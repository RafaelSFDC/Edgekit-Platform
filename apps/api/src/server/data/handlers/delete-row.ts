import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import { policyAwareError, resolveTableAccessWithEngine } from '../access'
import { broadcastDatabaseEvent } from '../cdc'

// Deletar registro por ID com Policy Engine e CDC Broadcast
export async function deleteRowHandler(c: Context<AppEnv>) {
  const table = c.req.param('table') ?? ''
  const id = c.req.param('id') ?? ''
  const runtime = await getDatabaseRuntime()
  const db = runtime.db

  try {
    const access = await resolveTableAccessWithEngine(db, table, c, 'delete')

    const whereConditions: SQL[] = [sql`\`id\` = ${id}`]
    if (access.whereCondition) {
      whereConditions.push(access.whereCondition)
    }

    const whereClause = sql.join(whereConditions, sql.raw(' AND '))
    const deleted: any[] = await db.all(
      sql`DELETE FROM ${sql.raw(`\`${table}\``)} WHERE ${whereClause} RETURNING *`,
    )

    if (!deleted || deleted.length === 0) {
      return c.json(
        {
          success: false,
          error: {
            message: 'Registro não encontrado ou você não possui permissão para removê-lo.',
            code: 'NOT_FOUND_OR_FORBIDDEN',
          },
        },
        404,
      )
    }

    await broadcastDatabaseEvent(c, table, 'DELETE', deleted[0])

    return c.json({ success: true, message: `Registro removido com sucesso de ${table}`, id })
  } catch (err: any) {
    return policyAwareError(c, err, 'DB_DELETE_ERROR')
  }
}
