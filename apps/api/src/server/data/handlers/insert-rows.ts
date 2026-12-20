import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import {
  columnIssue,
  getTableColumns,
  normalizeRecordKeys,
  policyAwareError,
  resolveTableAccessWithEngine,
  sanitizeIdentifier,
} from '../access'
import { broadcastDatabaseEvents } from '../cdc'
import { executeBatchQueries } from '../sql-exec'
import { evaluateDeclarativeRecord } from '../../policies/engine'

function isPlainRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Inserir registro(s) com Policy Engine, mutação atômica em lote e CDC Broadcast
export async function insertRowsHandler(c: Context<AppEnv>) {
  const table = c.req.param('table') ?? ''
  sanitizeIdentifier(table)

  // JSON inválido (ou corpo vazio) é erro do cliente, nunca um registro vazio:
  // antes disso um parse falho virava {} e criava uma linha só com id gerado.
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json(
      { success: false, error: { code: 'INVALID_JSON', message: 'O corpo da requisição deve ser um JSON válido.' } },
      400,
    )
  }

  const records: unknown[] = Array.isArray(body) ? body : [body]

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

  if (records.length === 0) {
    return c.json({ success: false, error: { code: 'EMPTY_RECORD', message: 'Nenhum registro para inserir.' } }, 400)
  }

  if (!records.every(isPlainRecord)) {
    return c.json(
      {
        success: false,
        error: { code: 'INVALID_RECORD', message: 'Cada registro precisa ser um objeto JSON com campos.' },
      },
      400,
    )
  }

  const runtime = await getDatabaseRuntime()
  const db = runtime.db
  const validCols = await getTableColumns(db, table)

  try {
    const access = await resolveTableAccessWithEngine(db, table, c, 'insert')

    const queries: SQL[] = []
    const preparedRecords: any[] = []

    for (const record of records) {
      // Caixa normalizada antes de qualquer guardrail que compare nomes de coluna.
      const normalized = normalizeRecordKeys(record)
      if (!normalized.ok) {
        return c.json(
          {
            success: false,
            error: {
              code: 'DUPLICATE_COLUMN',
              message: `A coluna "${normalized.duplicate}" foi enviada mais de uma vez (variações de caixa).`,
            },
          },
          400,
        )
      }

      const row = { ...normalized.record }
      if (access.injectValues) {
        Object.assign(row, access.injectValues)
      }
      if (!row.id) {
        row.id = crypto.randomUUID()
      }

      // Só o id (explícito ou gerado) não é um registro útil: quase sempre é
      // payload malformado. {} com dono injetado pela política continua válido.
      if (Object.keys(row).every((k) => k === 'id')) {
        return c.json(
          {
            success: false,
            error: { code: 'EMPTY_RECORD', message: 'Registro vazio: informe ao menos um campo para inserir.' },
          },
          400,
        )
      }

      const keys = Object.keys(row)
      for (const k of keys) {
        sanitizeIdentifier(k)
        const issue = columnIssue(validCols, k, table, { column: `Coluna "${k}" não existe na tabela "${table}".` })
        if (issue) {
          return c.json({ success: false, error: issue }, 400)
        }
      }

      // WITH CHECK: a linha nova precisa satisfazer a política, não apenas existir.
      if (access.check) {
        const verdict = evaluateDeclarativeRecord(access.check, row)
        if (!verdict.ok) {
          return c.json(
            {
              success: false,
              error: { code: 'FORBIDDEN', message: `Acesso negado na tabela "${table}": ${verdict.message}` },
            },
            403,
          )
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

    await broadcastDatabaseEvents(c, table, 'INSERT', results)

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
