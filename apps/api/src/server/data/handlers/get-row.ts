import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import { policyAwareError, resolveTableAccessWithEngine } from '../access'
import { expandRelations } from '../relations'

// Obter registro único por ID com Policy Engine e Expansão de Relações
export async function getRowHandler(c: Context<AppEnv>) {
  const table = c.req.param('table') ?? ''
  const id = c.req.param('id') ?? ''
  const expandParam = c.req.query('expand')
  const runtime = await getDatabaseRuntime()
  const db = runtime.db

  try {
    const access = await resolveTableAccessWithEngine(db, table, c, 'select')

    const whereConditions: SQL[] = [sql`\`id\` = ${id}`]
    if (access.whereCondition) {
      whereConditions.push(access.whereCondition)
    }

    const whereClause = sql.join(whereConditions, sql.raw(' AND '))
    const query = sql`SELECT * FROM ${sql.raw(`\`${table}\``)} WHERE ${whereClause} LIMIT 1`

    const rawRows: any[] = await db.all(query)
    if (!rawRows || rawRows.length === 0) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_FOUND', message: `Registro não encontrado na tabela ${table}` },
        },
        404,
      )
    }

    const rows = await expandRelations(db, table, rawRows, expandParam, c)
    return c.json({ success: true, data: rows[0] })
  } catch (err: any) {
    return policyAwareError(c, err, 'DB_ERROR')
  }
}
