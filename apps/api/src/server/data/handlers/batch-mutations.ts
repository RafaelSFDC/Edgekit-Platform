import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import { ApiError } from '../../errors'
import {
  compileDeclarativeCheck,
  evaluateDeclarativeRecord,
  type CrudAction,
} from '../../policies/engine'
import { BatchMutationsSchema } from '../../schemas'
import {
  columnIssue,
  getTableColumns,
  normalizeRecordKeys,
  policyAwareError,
  resolveTableAccessWithEngine,
  sanitizeIdentifier,
} from '../access'
import { broadcastDatabaseEvent } from '../cdc'
import { executeBatchQueries } from '../sql-exec'

// Mutações Atômicas Transacionais em Lote (Batch API com db.batch e Anti-Hijack Guardrail)
export async function batchMutationsHandler(c: Context<AppEnv>) {
  const runtime = await getDatabaseRuntime()
  const db = runtime.db

  const rawBody = await c.req.json().catch(() => ({}))
  const parsed = BatchMutationsSchema.safeParse(
    rawBody.operations || rawBody.mutations ? { operations: rawBody.operations || rawBody.mutations } : rawBody,
  )

  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_BATCH_INPUT',
          message: parsed.error.errors[0]?.message || 'Informe a lista de operações no campo "operations".',
        },
      },
      400,
    )
  }

  const operations = parsed.data.operations

  try {
    const queries: SQL[] = []
    const opsMeta: Array<{ type: 'insert' | 'update' | 'delete'; table: string }> = []

    for (const op of operations) {
      const table = sanitizeIdentifier(op.table)
      const action = op.type.toLowerCase() as CrudAction
      const access = await resolveTableAccessWithEngine(db, table, c, action)
      const isPlatformAdmin = Boolean(access.bypass)
      const validCols = await getTableColumns(db, table)

      if (action === 'insert') {
        const normalized = normalizeRecordKeys(op.data ?? {})
        if (!normalized.ok) {
          throw new ApiError(
            `A coluna "${normalized.duplicate}" foi enviada mais de uma vez (variações de caixa).`,
            400,
            'DUPLICATE_COLUMN',
          )
        }
        const record = { ...normalized.record }
        if (access.injectValues) {
          Object.assign(record, access.injectValues)
        }
        if (!record.id) {
          record.id = crypto.randomUUID()
        }
        // {} com dono injetado continua válido; só o id não é registro útil.
        if (Object.keys(record).every((k) => k === 'id')) {
          throw new ApiError('Registro vazio para inserção em lote.', 400, 'EMPTY_RECORD')
        }
        const keys = Object.keys(record)
        for (const k of keys) {
          sanitizeIdentifier(k)
          const issue = columnIssue(validCols, k, table, { column: `Coluna "${k}" não existe na tabela "${table}".` })
          if (issue) {
            return c.json({ success: false, error: issue }, 400)
          }
        }
        // WITH CHECK: a linha nova precisa satisfazer a política.
        if (access.check) {
          const verdict = evaluateDeclarativeRecord(access.check, record)
          if (!verdict.ok) {
            throw new ApiError(
              `Acesso negado na tabela "${table}": ${verdict.message}`,
              403,
              'FORBIDDEN',
            )
          }
        }
        const columnsSql = sql.raw(keys.map((k) => `\`${k}\``).join(', '))
        const valuesSql = sql.join(
          keys.map((k) => sql`${record[k]}`),
          sql.raw(', '),
        )
        queries.push(
          sql`INSERT INTO ${sql.raw(`\`${table}\``)} (${columnsSql}) VALUES (${valuesSql}) RETURNING *`,
        )
        opsMeta.push({ type: 'insert', table })
      } else if (action === 'update') {
        const normalized = normalizeRecordKeys(op.data ?? {})
        if (!normalized.ok) {
          throw new ApiError(
            `A coluna "${normalized.duplicate}" foi enviada mais de uma vez (variações de caixa).`,
            400,
            'DUPLICATE_COLUMN',
          )
        }
        const id = op.id || normalized.record.id
        if (!id) {
          throw new ApiError('ID é obrigatório para operações de update em lote.', 400, 'INVALID_INPUT')
        }
        const data = { ...normalized.record }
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
          throw new ApiError('Nenhum campo para atualizar na operação em lote.', 400, 'EMPTY_RECORD')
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
        const whereConditions = [sql`\`id\` = ${id}`]
        if (access.whereCondition) {
          whereConditions.push(access.whereCondition)
        }
        // WITH CHECK: valida os novos valores gravados pelo update em lote.
        if (access.check) {
          const checkCondition = compileDeclarativeCheck(access.check, data)
          if (!checkCondition) {
            throw new ApiError(
              `Acesso negado: a política de update da tabela "${table}" não pôde ser validada.`,
              403,
              'FORBIDDEN',
            )
          }
          whereConditions.push(checkCondition)
        }
        const whereClause = sql.join(whereConditions, sql.raw(' AND '))
        queries.push(
          sql`UPDATE ${sql.raw(`\`${table}\``)} SET ${setClauses} WHERE ${whereClause} RETURNING *`,
        )
        opsMeta.push({ type: 'update', table })
      } else if (action === 'delete') {
        const id = op.id
        if (!id) {
          throw new ApiError('ID é obrigatório para operações de delete em lote.', 400, 'INVALID_INPUT')
        }
        const whereConditions = [sql`\`id\` = ${id}`]
        if (access.whereCondition) {
          whereConditions.push(access.whereCondition)
        }
        const whereClause = sql.join(whereConditions, sql.raw(' AND '))
        queries.push(sql`DELETE FROM ${sql.raw(`\`${table}\``)} WHERE ${whereClause} RETURNING *`)
        opsMeta.push({ type: 'delete', table })
      }
    }

    const rawResults = await executeBatchQueries(db, queries)

    // Emissão CDC apenas para operações que realmente afetaram uma linha
    const denied: number[] = []
    for (let i = 0; i < opsMeta.length; i++) {
      const meta = opsMeta[i]
      const resRow = rawResults[i]?.[0]
      if (!resRow) {
        // update/delete sem linha casada: id inexistente ou barrado pela política.
        // A resposta precisa expor isso, senão parece que tudo foi aplicado.
        denied.push(i)
        continue
      }
      await broadcastDatabaseEvent(c, meta.table, meta.type.toUpperCase() as any, resRow)
    }

    return c.json(
      {
        success: true,
        data: rawResults.map((r) => (Array.isArray(r) ? r[0] : r)),
        count: operations.length,
        ...(denied.length > 0 ? { denied } : {}),
      },
      200,
    )
  } catch (err: any) {
    return policyAwareError(c, err, 'BATCH_ERROR')
  }
}
