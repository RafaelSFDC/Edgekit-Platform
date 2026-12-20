import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../types'
import type { AppDatabase } from '../db'
import { publicErrorMessage } from '../errors'
import { expandRelations } from './relations'

/** Executa as queries em lote de forma atômica quando o driver suporta. */
export async function executeBatchQueries(db: AppDatabase, queries: SQL[]): Promise<any[]> {
  if (queries.length === 0) return []
  if (typeof (db as any).batch === 'function') {
    return await (db as any).batch(queries)
  }
  if (typeof (db as any).transaction === 'function') {
    return (db as any).transaction((tx: any) => {
      const results: any[] = []
      for (const q of queries) {
        try {
          results.push(tx.all(q))
        } catch (err) {
          // Só repete como escrita quando o erro é "não retorna dados": qualquer
          // outro erro pode ter vindo depois da execução e não deve ser reexecutado.
          if (!isNonReturningStatementError(err)) throw err
          results.push(tx.run(q))
        }
      }
      return results
    })
  }

  // Fallback atômico SQLite via BEGIN TRANSACTION / COMMIT / ROLLBACK
  await db.run(sql.raw('BEGIN TRANSACTION'))
  try {
    const results: any[] = []
    for (const q of queries) {
      try {
        results.push(await db.all(q))
      } catch (err) {
        if (!isNonReturningStatementError(err)) throw err
        results.push(await db.run(q))
      }
    }
    await db.run(sql.raw('COMMIT'))
    return results
  } catch (err) {
    try {
      await db.run(sql.raw('ROLLBACK'))
    } catch {}
    throw err
  }
}

/** Erro do driver indicando que o statement não produz linhas (ex.: INSERT sem RETURNING). */
function isNonReturningStatementError(err: unknown): boolean {
  return err instanceof Error && /does not return data/i.test(err.message)
}

export interface SelectQueryOptions {
  table: string
  selectClause: string
  whereConditions: SQL[]
  orderClause?: SQL
  limit: number
  offset: number
  expandParam?: string | string[]
  single?: boolean
}

/**
 * Executa SELECT + COUNT com limite/offset, expande relações e monta a resposta
 * padrão (ou o objeto único quando `single`). Compartilhado pelas rotas de
 * consulta via query string e via corpo estruturado.
 */
export async function runSelectQuery(
  c: Context<AppEnv>,
  db: AppDatabase,
  options: SelectQueryOptions,
): Promise<Response> {
  const { table, selectClause, whereConditions, orderClause, limit, offset, expandParam, single } =
    options

  const queryChunks = [sql.raw(`SELECT ${selectClause} FROM \`${table}\``)]
  const countChunks = [sql.raw(`SELECT COUNT(*) as total FROM \`${table}\``)]

  if (whereConditions.length > 0) {
    const whereJoined = sql.join(whereConditions, sql.raw(' AND '))
    queryChunks.push(sql.raw(' WHERE '), whereJoined)
    countChunks.push(sql.raw(' WHERE '), whereJoined)
  }

  if (orderClause) {
    queryChunks.push(orderClause)
  }

  queryChunks.push(sql` LIMIT ${limit} OFFSET ${offset}`)

  try {
    const finalSql = sql.join(queryChunks, sql.raw(''))
    const finalCountSql = sql.join(countChunks, sql.raw(''))

    const rawRows: any[] = await db.all(finalSql)

    // Página incompleta a partir do início: o total é o próprio tamanho do resultado.
    // Evita um segundo SELECT COUNT(*) (dobro de leitura) na maioria das consultas.
    let total: any
    if (offset === 0 && rawRows.length < limit) {
      total = rawRows.length
    } else {
      const countResult: any = await db.all(finalCountSql)
      total = countResult?.[0]?.total ?? rawRows.length
    }

    const rows = await expandRelations(db, table, rawRows, expandParam, c)

    if (single === true) {
      if (rows.length === 0) {
        return c.json(
          {
            success: false,
            error: { code: 'NOT_FOUND', message: 'JSON object requested, multiple (or no) rows returned' },
          },
          404,
        )
      }
      if (rows.length > 1) {
        return c.json(
          {
            success: false,
            error: { code: 'MULTIPLE_ROWS', message: 'JSON object requested, multiple rows returned' },
          },
          406,
        )
      }
      return c.json({ success: true, data: rows[0] })
    }

    return c.json({
      success: true,
      data: rows,
      meta: {
        total: Number(total),
        limit,
        offset,
        hasMore: offset + rows.length < Number(total),
      },
    })
  } catch (err: any) {
    return c.json(
      {
        success: false,
        error: {
          code: 'DB_QUERY_ERROR',
          message: await publicErrorMessage(err, 'Falha ao processar a requisição no banco de dados.'),
        },
      },
      500,
    )
  }
}
