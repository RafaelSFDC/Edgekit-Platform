import type { Context } from 'hono'
import { sql, type SQL } from 'drizzle-orm'
import type { AppEnv } from '../types'
import type { AppDatabase } from '../db'
import { SAFE_IDENTIFIER } from '../schemas'
import { resolveTableAccessWithEngine } from './access'
import { buildInClause } from './in-clause'

/** Colunas que nunca são devolvidas para chamadores não-admin em relações expandidas. */
export const SENSITIVE_COLUMNS = new Set([
  'password',
  'key_hash',
  'keyHash',
  'secret',
  'backup_codes',
  'backupCodes',
  'private_key',
  'privateKey',
  'token',
  'impersonated_by',
])

/** Versão em minúsculas: SQLite preserva a caixa declarada da coluna. */
const SENSITIVE_COLUMNS_LOWER = new Set(Array.from(SENSITIVE_COLUMNS, (name) => name.toLowerCase()))

/** Chamador é admin da plataforma ou service_role (pode ver material sensível). */
export function isPlatformAdmin(c?: Context<AppEnv>): boolean {
  return Boolean(
    c?.get('admin') ||
      c?.get('apiKey')?.type === 'service_role' ||
      c?.get('role') === 'service_role',
  )
}

/** Remove colunas sensíveis das linhas para chamadores não privilegiados. */
export function stripSensitiveColumns<T extends Record<string, any>>(rows: T[], privileged: boolean): T[] {
  if (privileged) return rows
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (SENSITIVE_COLUMNS_LOWER.has(key.toLowerCase())) {
        delete row[key]
      }
    }
  }
  return rows
}

/**
 * Expande relacionamentos de forma declarativa e parametrizada (PocketBase / Supabase style)
 * Blindado com RLS (resolveTableAccessWithEngine), bloqueio de _ek_* para não-admin e sanitização de colunas restritas.
 */
export async function expandRelations(
  db: AppDatabase,
  table: string,
  rows: any[],
  expandParam?: string | string[],
  c?: Context<AppEnv>,
): Promise<any[]> {
  if (!rows || rows.length === 0 || !expandParam) return rows
  // `table` vem da URL e é usada em PRAGMA (que não aceita parâmetros)
  if (!SAFE_IDENTIFIER.test(table)) return rows

  const requested = Array.isArray(expandParam)
    ? expandParam
    : String(expandParam).split(',').map((s) => s.trim()).filter(Boolean)

  if (requested.length === 0) return rows

  const isAdminCaller = isPlatformAdmin(c)

  let fkList: Array<{ table: string; from: string; to: string }> = []
  try {
    const rawFks: any = await db.all(sql.raw(`PRAGMA foreign_key_list(\`${table}\`)`))
    if (Array.isArray(rawFks)) {
      fkList = rawFks.map((fk: any) => ({
        table: fk.table,
        from: fk.from,
        to: fk.to || 'id',
      }))
    }
  } catch {}

  for (const exp of requested) {
    const [fromCol, explicitTarget] = exp.split(':')
    if (!SAFE_IDENTIFIER.test(fromCol)) continue

    const knownFk = fkList.find((f) => f.from.toLowerCase() === fromCol.toLowerCase())
    let targetTable = explicitTarget || knownFk?.table
    const targetCol = knownFk?.to || 'id'
    if (!SAFE_IDENTIFIER.test(targetCol)) continue

    if (!targetTable) {
      if (fromCol.toLowerCase().endsWith('_id')) {
        const base = fromCol.slice(0, -3)
        targetTable = base.endsWith('s') ? base : `${base}s`
      } else {
        targetTable = fromCol
      }
    }

    if (!SAFE_IDENTIFIER.test(targetTable)) continue

    const lowerTarget = targetTable.toLowerCase()

    // 1. Bloqueio absoluto de tabelas de infraestrutura (_ek_*) e tabelas confidenciais de auth para não-admin
    if (
      lowerTarget.startsWith('_ek_') ||
      lowerTarget === 'accounts' ||
      lowerTarget === 'sessions' ||
      lowerTarget === 'verifications' ||
      lowerTarget === 'two_factors' ||
      lowerTarget === 'passkeys' ||
      lowerTarget === 'jwks'
    ) {
      if (!isAdminCaller) {
        continue // Bloqueio total contra vazamento de dados internos
      }
    }

    // 2. Para tabelas customizadas de negócio (não-sistema), valida políticas via Policy Engine
    let targetWhereCondition: SQL | undefined = undefined
    if (c && !isAdminCaller && lowerTarget !== 'users') {
      try {
        const targetAccess = await resolveTableAccessWithEngine(db, targetTable, c, 'select')
        if (!targetAccess.allowed) continue
        targetWhereCondition = targetAccess.whereCondition
      } catch {
        continue // Acesso negado pela política da tabela alvo
      }
    }

    const ids = Array.from(new Set(rows.map((r) => r[fromCol]).filter(Boolean)))
    if (ids.length === 0) continue

    // A tabela users não passa pelo Policy Engine (é infraestrutura de auth), então
    // para não-admin só projetamos colunas públicas.
    const projection =
      lowerTarget === 'users' && !isAdminCaller
        ? sql`\`id\`, \`name\`, \`image\``
        : sql.raw('*')

    try {
      const whereConditions: SQL[] = []
      const idClause = buildInClause(sql.raw(`\`${targetCol}\``), ids)
      if (!idClause) continue
      whereConditions.push(idClause)
      if (targetWhereCondition) {
        whereConditions.push(targetWhereCondition)
      }

      const relQuery = sql`SELECT ${projection} FROM ${sql.raw(`\`${targetTable}\``)} WHERE ${sql.join(whereConditions, sql.raw(' AND '))}`
      const relRows: any[] = await db.all(relQuery)
      const lookup = new Map<any, any>()
      // Sanitização rigorosa de colunas restritas para chamadas não-admin
      stripSensitiveColumns(relRows, isAdminCaller)
      for (const r of relRows) {
        lookup.set(String(r[targetCol]), r)
      }

      const propName = fromCol.endsWith('_id') ? fromCol.slice(0, -3) : `${fromCol}_data`
      for (const row of rows) {
        const foreignVal = row[fromCol]
        const matched = foreignVal ? lookup.get(String(foreignVal)) || null : null
        row.expand = row.expand || {}
        row.expand[fromCol] = matched
        row[propName] = matched
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // A tabela alvo vem de heurística (coluna *_id): "não existe" é esperado
      // para colunas que não são FK. Qualquer outro erro não pode ser engolido.
      if (/no such table|no such column/i.test(message)) {
        console.warn(`[Relations] Relação "${fromCol}" ignorada na tabela "${table}": ${message}`)
        continue
      }
      console.error(`[Relations] Falha ao expandir "${fromCol}" da tabela "${table}":`, err)
      throw err
    }
  }

  return rows
}
