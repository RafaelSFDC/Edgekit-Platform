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
import { executeBatchQueries } from '../sql-exec'

// Inserir registro(s) com Policy Engine, mutação atômica em lote e CDC Broadcast
export async function insertRowsHandler(c: Context<AppEnv>) {
  const table = c.req.param('table') ?? ''
  sanitizeIdentifier(table)

  const body = await c.req.json().catch(() => ({}))
  const records = Array.isArray(body) ? body : [body]

  if (records.length > 100) {
    return c.json(
      {
        success: false,
        error: {
          code: 'TOO_MANY_RECORDS',
          message: 'A inserção aceita no máximo 100 registros por requisição.',
        },
      },
      400,
    )
  }

  if (records.length === 0 || !records[0] || typeof records[0] !== 'object') {
    return c.json({ success: false, error: { message: 'Nenhum registro para inserir.' } }, 400)
  }

  const runtime = await getDatabaseRuntime()
  const db = runtime.db
  const validCols = await getTableColumns(db, table)

  try {
    const access = await resolveTableAccessWithEngine(db, table, c, 'insert')

    const queries: SQL[] = []
    const preparedRecords: any[] = []

    for (const record of records) {
      const row = { ...record }
      if (access.injectValues) {
        Object.assign(row, access.injectValues)
      }
      if (!row.id) {
        row.id = crypto.randomUUID()
      }

      const keys = Object.keys(row)
      for (const k of keys) {
        sanitizeIdentifier(k)
        const issue = columnIssue(validCols, k, table, { column: `Coluna "${k}" não existe na tabela "${table}".` })
        if (issue) {
          return c.json({ success: false, error: issue }, 400)
        }
      }

      const columnsSql = sql.raw(keys.map((k) => `\`${k}\``).join(', '))
      const valuesSql = sql.join(
        keys.map((k) => sql`${row[k]}`),
        sql.raw(', '),
      )

      queries.push(
        sql`INSERT INTO ${sql.raw(`\`${table}\``)} (${columnsSql}) VALUES (${valuesSql}) RETURNING *`,
      )
      preparedRecords.push(row)
    }

    const rawBatch = await executeBatchQueries(db, queries)
    const results = rawBatch.map((resArr, idx) => (Array.isArray(resArr) ? resArr[0] : resArr) || preparedRecords[idx])

    for (const item of results) {
      await broadcastDatabaseEvent(c, table, 'INSERT', item)
    }

    return c.json(
      {
        success: true,
        data: Array.isArray(body) ? results : results[0],
      },
      201,
    )
  } catch (err: any) {
    return policyAwareError(c, err, 'DB_INSERT_ERROR')
  }
}
