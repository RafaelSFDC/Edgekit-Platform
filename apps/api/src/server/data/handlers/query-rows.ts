import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import { SAFE_IDENTIFIER, StructuredQuerySchema } from '../../schemas'
import {
  columnIssue,
  getTableColumns,
  policyAwareError,
  resolveTableAccessWithEngine,
  sanitizeIdentifier,
} from '../access'
import { runSelectQuery } from '../sql-exec'
import type { PolicyEvaluationResult } from '../../policies/engine'

// Endpoint Declarativo Estruturado de Consulta (Zero-Raw SQL no Frontend)
export async function queryRowsHandler(c: Context<AppEnv>) {
  const table = c.req.param('table') ?? ''
  sanitizeIdentifier(table)
  const runtime = await getDatabaseRuntime()
  const db = runtime.db

  const validColumns = await getTableColumns(db, table)

  let policyResult: PolicyEvaluationResult
  try {
    policyResult = await resolveTableAccessWithEngine(db, table, c, 'select')
  } catch (err: any) {
    return policyAwareError(c, err, 'DB_QUERY_ERROR', 'FORBIDDEN_TABLE')
  }

  const rawBody = await c.req.json().catch(() => ({}))
  const parsed = StructuredQuerySchema.safeParse(rawBody)
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_QUERY_SPEC',
          message: parsed.error.errors[0]?.message || 'Estrutura de consulta declarativa inválida.',
        },
      },
      400,
    )
  }

  const body = parsed.data
  const rawSelect = body.select || body.columns
  const selectArr: string[] = Array.isArray(rawSelect)
    ? rawSelect
    : (typeof rawSelect === 'string' && rawSelect !== '*'
      ? rawSelect.split(',').map((s) => s.trim()).filter(Boolean)
      : [])
  const whereArr = body.where || []
  const expandParam = body.expand
  const limitParam = Math.min(Math.max(Number(body.limit) || 50, 1), 500)
  const offsetParam = Math.max(Number(body.offset) || 0, 0)
  const orderByArr = body.orderBy || []

  let selectClause = '*'
  if (selectArr.length > 0) {
    if (expandParam) {
      const expandList = Array.isArray(expandParam)
        ? expandParam
        : (typeof expandParam === 'string' ? expandParam.split(',').map((s) => s.trim()).filter(Boolean) : [])
      for (const exp of expandList) {
        const fromCol = exp.split(':')[0]
        if (SAFE_IDENTIFIER.test(fromCol) && !selectArr.includes(fromCol)) {
          selectArr.push(fromCol)
        }
      }
    }
    for (const col of selectArr) {
      const issue = columnIssue(validColumns, col, table, {
        identifier: `Coluna inválida: "${col}".`,
      })
      if (issue) {
        return c.json({ success: false, error: issue }, 400)
      }
    }
    selectClause = selectArr.map((col) => `\`${col}\``).join(', ')
  }

  const whereConditions: SQL[] = []
  if (policyResult.whereCondition) {
    whereConditions.push(policyResult.whereCondition)
  }

  for (const item of whereArr) {
    if (!item.field) {
      return c.json(
        { success: false, error: { code: 'INVALID_IDENTIFIER', message: `Campo de filtro inválido: "${item.field}".` } },
        400,
      )
    }
    const issue = columnIssue(validColumns, item.field, table, {
      identifier: `Campo de filtro inválido: "${item.field}".`,
      column: `A coluna de filtro "${item.field}" não existe na tabela "${table}".`,
    })
    if (issue) {
      return c.json({ success: false, error: issue }, 400)
    }

    const colIdentifier = sql.raw(`\`${item.field}\``)
    const op = (item.op || 'eq').toLowerCase()
    const val = item.value

    switch (op) {
      case 'eq':
        whereConditions.push(sql`${colIdentifier} = ${val}`)
        break
      case 'neq':
        whereConditions.push(sql`${colIdentifier} != ${val}`)
        break
      case 'gt':
        whereConditions.push(sql`${colIdentifier} > ${val}`)
        break
      case 'gte':
        whereConditions.push(sql`${colIdentifier} >= ${val}`)
        break
      case 'lt':
        whereConditions.push(sql`${colIdentifier} < ${val}`)
        break
      case 'lte':
        whereConditions.push(sql`${colIdentifier} <= ${val}`)
        break
      case 'like':
        whereConditions.push(sql`${colIdentifier} LIKE ${val}`)
        break
      case 'ilike':
        whereConditions.push(sql`LOWER(${colIdentifier}) LIKE LOWER(${val})`)
        break
      case 'in': {
        const items = Array.isArray(val) ? val : [val]
        if (items.length > 0) {
          whereConditions.push(sql`${colIdentifier} IN (${sql.join(items.map((i) => sql`${i}`), sql.raw(', '))})`)
        }
        break
      }
      case 'not_in': {
        const items = Array.isArray(val) ? val : [val]
        if (items.length > 0) {
          whereConditions.push(sql`${colIdentifier} NOT IN (${sql.join(items.map((i) => sql`${i}`), sql.raw(', '))})`)
        }
        break
      }
      case 'is':
        if (val === null || val === 'null') {
          whereConditions.push(sql`${colIdentifier} IS NULL`)
        } else if (val === true || val === 'true') {
          whereConditions.push(sql`${colIdentifier} = 1`)
        } else if (val === false || val === 'false') {
          whereConditions.push(sql`${colIdentifier} = 0`)
        } else {
          whereConditions.push(sql`${colIdentifier} = ${val}`)
        }
        break
      case 'is_null':
        whereConditions.push(sql`${colIdentifier} IS NULL`)
        break
      case 'is_not_null':
        whereConditions.push(sql`${colIdentifier} IS NOT NULL`)
        break
      case 'between': {
        const [bMin, bMax] = Array.isArray(val) ? val : String(val).split(',')
        whereConditions.push(sql`${colIdentifier} BETWEEN ${bMin} AND ${bMax}`)
        break
      }
      case 'contains': {
        const cVal = Array.isArray(val) ? val.join(',') : String(val ?? '')
        whereConditions.push(sql`${colIdentifier} LIKE ${`%${cVal}%`}`)
        break
      }
      case 'containedby':
      case 'contained_by': {
        const cVal = Array.isArray(val) ? val.join(',') : String(val ?? '')
        whereConditions.push(sql`${colIdentifier} LIKE ${`%${cVal}%`}`)
        break
      }
      case 'overlaps': {
        const oItems = Array.isArray(val) ? val : String(val).split(',').map((s) => s.trim()).filter(Boolean)
        if (oItems.length > 0) {
          const oConds = oItems.map((item) => sql`${colIdentifier} LIKE ${`%${item}%`}`)
          whereConditions.push(sql`(${sql.join(oConds, sql.raw(' OR '))})`)
        }
        break
      }
      case 'not':
        whereConditions.push(sql`NOT (${colIdentifier} = ${val})`)
        break
      default:
        whereConditions.push(sql`${colIdentifier} = ${val}`)
        break
    }
  }

  let orderClause: SQL | undefined
  if (orderByArr.length > 0) {
    for (const o of orderByArr) {
      const issue = columnIssue(validColumns, o.field, table, {
        identifier: `Campo de ordenação inválido: "${o.field}".`,
        column: `A coluna de ordenação "${o.field}" não existe na tabela "${table}".`,
      })
      if (issue) {
        return c.json({ success: false, error: issue }, 400)
      }
    }
    const orderSqlParts = orderByArr.map((o) => {
      const dir = (o.direction || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC'
      return sql.raw(`\`${o.field}\` ${dir}`)
    })
    orderClause = sql` ORDER BY ${sql.join(orderSqlParts, sql.raw(', '))}`
  }

  return runSelectQuery(c, db, {
    table,
    selectClause,
    whereConditions,
    orderClause,
    limit: limitParam,
    offset: offsetParam,
    expandParam,
    single: body.single === true || c.req.query('single') === 'true',
  })
}
