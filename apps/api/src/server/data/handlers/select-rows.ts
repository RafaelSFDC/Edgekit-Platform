import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../../types'
import { getDatabaseRuntime } from '../../db'
import { SAFE_IDENTIFIER } from '../../schemas'
import {
  columnIssue,
  getTableColumns,
  policyAwareError,
  resolveTableAccessWithEngine,
  sanitizeIdentifier,
} from '../access'
import { runSelectQuery } from '../sql-exec'
import { buildInClause } from '../in-clause'
import type { PolicyEvaluationResult } from '../../policies/engine'

// REST Data API: Consulta dinâmica com filtros avançados, Policy Engine e Expansão de Relações
export async function selectRowsHandler(c: Context<AppEnv>) {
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

  const query = c.req.query()
  // Cada termo de filtro vira parâmetro no statement; o D1 limita a 100.
  const MAX_FILTER_TERMS = 40
  const selectParam = query['select'] || '*'
  const expandParam = query['expand']
  let limitParam = Math.min(Math.max(Number(query['limit']) || 50, 1), 500)
  let offsetParam = Math.max(Number(query['offset']) || 0, 0)
  const orderParam = query['order']

  if (query['range']) {
    const [rFrom, rTo] = query['range'].split('-').map(Number)
    if (!isNaN(rFrom) && !isNaN(rTo)) {
      limitParam = Math.min(Math.max(rTo - rFrom + 1, 1), 500)
      offsetParam = Math.max(rFrom, 0)
    }
  }

  let selectClause = '*'
  if (selectParam !== '*') {
    const cols = selectParam.split(',').map((s) => s.trim()).filter(Boolean)
    if (cols.length === 0) {
      return c.json({ success: false, error: { code: 'INVALID_SELECT', message: 'Parâmetro select vazio.' } }, 400)
    }
    if (expandParam) {
      const expandList = Array.isArray(expandParam)
        ? expandParam
        : String(expandParam).split(',').map((s) => s.trim()).filter(Boolean)
      for (const exp of expandList) {
        const fromCol = exp.split(':')[0]
        if (SAFE_IDENTIFIER.test(fromCol) && !cols.includes(fromCol)) {
          cols.push(fromCol)
        }
      }
    }
    for (const col of cols) {
      const issue = columnIssue(validColumns, col, table, {
        identifier: `Coluna inválida: "${col}".`,
      })
      if (issue) {
        return c.json({ success: false, error: issue }, 400)
      }
    }
    selectClause = cols.map((col) => `\`${col}\``).join(', ')
  }

  const whereConditions: SQL[] = []

  // Injeta condição compilada pela Policy Engine (ex: owner = userId, org = orgId)
  if (policyResult.whereCondition) {
    whereConditions.push(policyResult.whereCondition)
  }

  const reservedParams = new Set(['select', 'limit', 'offset', 'order', 'apikey', 'expand', 'single', 'range', 'or'])

  for (const [key, value] of Object.entries(query)) {
    if (reservedParams.has(key) || value === undefined || value === '') continue

    const issue = columnIssue(validColumns, key, table)
    if (issue) {
      return c.json({ success: false, error: issue }, 400)
    }

    const colIdentifier = sql.raw(`\`${key}\``)

    if (value.startsWith('eq:')) {
      whereConditions.push(sql`${colIdentifier} = ${value.slice(3)}`)
    } else if (value.startsWith('neq:')) {
      whereConditions.push(sql`${colIdentifier} != ${value.slice(4)}`)
    } else if (value.startsWith('gt:')) {
      whereConditions.push(sql`${colIdentifier} > ${value.slice(3)}`)
    } else if (value.startsWith('gte:')) {
      whereConditions.push(sql`${colIdentifier} >= ${value.slice(4)}`)
    } else if (value.startsWith('lt:')) {
      whereConditions.push(sql`${colIdentifier} < ${value.slice(3)}`)
    } else if (value.startsWith('lte:')) {
      whereConditions.push(sql`${colIdentifier} <= ${value.slice(4)}`)
    } else if (value.startsWith('like:')) {
      whereConditions.push(sql`${colIdentifier} LIKE ${value.slice(5)}`)
    } else if (value.startsWith('ilike:')) {
      whereConditions.push(sql`LOWER(${colIdentifier}) LIKE LOWER(${value.slice(6)})`)
    } else if (value.startsWith('in:')) {
      const items = value.slice(3).split(',').map((s) => s.trim())
      const inClause = buildInClause(colIdentifier, items)
      if (inClause) whereConditions.push(inClause)
    } else if (value.startsWith('not_in:')) {
      const items = value.slice(7).split(',').map((s) => s.trim())
      const notInClause = buildInClause(colIdentifier, items, { negate: true })
      if (notInClause) whereConditions.push(notInClause)
    } else if (value.startsWith('is:')) {
      const isVal = value.slice(3).toLowerCase()
      if (isVal === 'null') {
        whereConditions.push(sql`${colIdentifier} IS NULL`)
      } else if (isVal === 'not_null' || isVal === 'not.null') {
        whereConditions.push(sql`${colIdentifier} IS NOT NULL`)
      } else if (isVal === 'true') {
        whereConditions.push(sql`${colIdentifier} = 1`)
      } else if (isVal === 'false') {
        whereConditions.push(sql`${colIdentifier} = 0`)
      } else {
        whereConditions.push(sql`${colIdentifier} = ${value.slice(3)}`)
      }
    } else if (value.startsWith('between:')) {
      const [bMin, bMax] = value.slice(8).split(',')
      whereConditions.push(sql`${colIdentifier} BETWEEN ${bMin} AND ${bMax}`)
    } else if (value.startsWith('contains:')) {
      const cVal = value.slice(9)
      whereConditions.push(sql`${colIdentifier} LIKE ${`%${cVal}%`}`)
    } else if (value.startsWith('contained_by:') || value.startsWith('containedBy:')) {
      const cVal = value.startsWith('contained_by:') ? value.slice(13) : value.slice(12)
      whereConditions.push(sql`${colIdentifier} LIKE ${`%${cVal}%`}`)
    } else if (value.startsWith('overlaps:')) {
      const oItems = value.slice(9).split(',').map((s) => s.trim()).filter(Boolean)
      if (oItems.length > MAX_FILTER_TERMS) {
        return c.json(
          {
            success: false,
            error: {
              code: 'TOO_MANY_FILTER_TERMS',
              message: `O filtro overlaps aceita no máximo ${MAX_FILTER_TERMS} valores.`,
            },
          },
          400,
        )
      }
      if (oItems.length > 0) {
        const oConds = oItems.map((item) => sql`${colIdentifier} LIKE ${`%${item}%`}`)
        whereConditions.push(sql`(${sql.join(oConds, sql.raw(' OR '))})`)
      }
    } else if (value.startsWith('not:')) {
      const notRest = value.slice(4)
      const colonIdx = notRest.indexOf(':')
      if (colonIdx > 0) {
        const subOp = notRest.slice(0, colonIdx)
        const subVal = notRest.slice(colonIdx + 1)
        if (subOp === 'eq') whereConditions.push(sql`${colIdentifier} != ${subVal}`)
        else if (subOp === 'like') whereConditions.push(sql`${colIdentifier} NOT LIKE ${subVal}`)
        else if (subOp === 'ilike') whereConditions.push(sql`LOWER(${colIdentifier}) NOT LIKE LOWER(${subVal})`)
        else whereConditions.push(sql`NOT (${colIdentifier} = ${subVal})`)
      }
    } else {
      whereConditions.push(sql`${colIdentifier} = ${value}`)
    }
  }

  if (query['or']) {
    const parts = query['or'].split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > MAX_FILTER_TERMS) {
      return c.json(
        {
          success: false,
          error: {
            code: 'TOO_MANY_FILTER_TERMS',
            message: `O filtro or aceita no máximo ${MAX_FILTER_TERMS} condições.`,
          },
        },
        400,
      )
    }
    const orConditions: SQL[] = []
    for (const p of parts) {
      const dotParts = p.split('.')
      if (dotParts.length >= 3) {
        const [f, o, ...vParts] = dotParts
        const v = vParts.join('.')
        if (SAFE_IDENTIFIER.test(f) && (validColumns.size === 0 || validColumns.has(f.toLowerCase()))) {
          const fCol = sql.raw(`\`${f}\``)
          if (o === 'eq') orConditions.push(sql`${fCol} = ${v}`)
          else if (o === 'neq') orConditions.push(sql`${fCol} != ${v}`)
          else if (o === 'gt') orConditions.push(sql`${fCol} > ${v}`)
          else if (o === 'gte') orConditions.push(sql`${fCol} >= ${v}`)
          else if (o === 'lt') orConditions.push(sql`${fCol} < ${v}`)
          else if (o === 'lte') orConditions.push(sql`${fCol} <= ${v}`)
          else if (o === 'like') orConditions.push(sql`${fCol} LIKE ${v}`)
          else if (o === 'ilike') orConditions.push(sql`LOWER(${fCol}) LIKE LOWER(${v})`)
        }
      }
    }
    if (orConditions.length > 0) {
      whereConditions.push(sql`(${sql.join(orConditions, sql.raw(' OR '))})`)
    }
  }

  let orderClause: SQL | undefined
  if (orderParam) {
    const [orderCol, orderDir] = orderParam.split('.')
    const issue = columnIssue(validColumns, orderCol, table, {
      identifier: `Identificador de coluna inválido na ordenação: "${orderCol}".`,
      column: `A coluna de ordenação "${orderCol}" não existe na tabela "${table}".`,
    })
    if (issue) {
      return c.json({ success: false, error: issue }, 400)
    }
    const dir = (orderDir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC'
    orderClause = sql.raw(` ORDER BY \`${orderCol}\` ${dir}`)
  }

  return runSelectQuery(c, db, {
    table,
    selectClause,
    whereConditions,
    orderClause,
    limit: limitParam,
    offset: offsetParam,
    expandParam,
    single: query['single'] === 'true',
  })
}
