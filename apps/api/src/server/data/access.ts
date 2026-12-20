import type { Context } from 'hono'
import { eq, sql } from 'drizzle-orm'
import type { AppEnv } from '../types'
import type { AppDatabase } from '../db'
import { ekTablePolicies } from '../db/schema'
import { publicErrorMessage, PolicyDeniedError, ApiError } from '../errors'
import { evaluateTablePolicy, type PolicyEvaluationResult, type CrudAction } from '../policies/engine'
import { SAFE_IDENTIFIER } from '../schemas'
import { EpochCache } from '../cache/epoch-cache'
import { createCacheApiBackend } from '../cache/persistent-cache'
import { bumpCacheEpoch, readCacheEpoch } from '../cache/cache-epoch'

/** Tabelas do Better Auth e de infraestrutura que nunca são servidas pela Data API pública. */
export const SYSTEM_TABLES = new Set([
  'users',
  'sessions',
  'accounts',
  'verifications',
  'organizations',
  'members',
  'invitations',
  'two_factors',
  'passkeys',
  'jwks',
  'sqlite_master',
  'sqlite_sequence',
  'drizzle_migrations',
  '_ek_migrations',
  '__d1_migrations',
])

const tableColumnsCache = new EpochCache({
  namespace: 'table_columns',
  defaultTtlMs: 60000,
  epochTtlMs: 5000,
  backend: createCacheApiBackend(),
  readEpoch: () => readCacheEpoch('table_columns'),
})

const tablePoliciesCache = new EpochCache({
  namespace: 'table_policies',
  defaultTtlMs: 15000,
  epochTtlMs: 1000,
  backend: createCacheApiBackend(),
  readEpoch: () => readCacheEpoch('table_policies'),
})

export async function getTableColumns(db: AppDatabase, table: string): Promise<Set<string>> {
  try {
    // O L2 serializa em JSON: Set viraria {} na volta. Cacheamos um array e
    // reconstruímos o Set a cada chamada.
    const columns = await tableColumnsCache.get(table, async () => {
      const rawInfo: any[] = await db.all(sql.raw(`PRAGMA table_info(\`${table}\`)`))
      const names: string[] = []
      if (Array.isArray(rawInfo)) {
        for (const col of rawInfo) {
          if (col && typeof col.name === 'string') {
            names.push(col.name.toLowerCase())
          }
        }
      }
      return names
    })
    // Entrada inesperada no L2 (formato antigo/corrompido) não pode virar Set vazio
    // silencioso, que desligaria as validações de coluna: trata como miss.
    if (!Array.isArray(columns)) {
      tableColumnsCache.invalidate(table)
      return new Set<string>()
    }
    return new Set(columns)
  } catch {
    return new Set<string>()
  }
}

export async function invalidateTableColumnsCache(table?: string) {
  tableColumnsCache.invalidate(table)
  try {
    await bumpCacheEpoch('table_columns')
  } catch (err) {
    console.warn('[Cache] Falha ao invalidar epoch de colunas:', err)
  }
}

/** Invalida o cache de políticas (localmente e nos demais isolates via epoch). */
export async function invalidateTablePoliciesCache(table?: string) {
  tablePoliciesCache.invalidate(table)
  try {
    await bumpCacheEpoch('table_policies')
  } catch (err) {
    console.warn('[Cache] Falha ao invalidar epoch de políticas:', err)
  }
}

export function sanitizeIdentifier(name: string): string {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new ApiError(`Identificador inválido: "${name}"`, 400, 'INVALID_IDENTIFIER')
  }
  return name
}

export interface ColumnIssue {
  code: 'INVALID_IDENTIFIER' | 'INVALID_COLUMN'
  message: string
}

/**
 * Guarda única para nomes de coluna vindos do cliente: identificador seguro e,
 * quando a introspecção da tabela retornou colunas, existência real. Retorna
 * null quando a coluna é aceitável.
 */
export function columnIssue(
  validColumns: Set<string>,
  name: string,
  table: string,
  labels?: { identifier?: string; column?: string },
): ColumnIssue | null {
  if (!SAFE_IDENTIFIER.test(name)) {
    return {
      code: 'INVALID_IDENTIFIER',
      message: labels?.identifier ?? `Identificador de coluna inválido: "${name}".`,
    }
  }
  if (validColumns.size > 0 && !validColumns.has(name.toLowerCase())) {
    return {
      code: 'INVALID_COLUMN',
      message: labels?.column ?? `A coluna "${name}" não existe na tabela "${table}".`,
    }
  }
  return null
}

/**
 * Normaliza as chaves do payload para caixa baixa e rejeita colisões.
 *
 * O SQLite é case-insensitive para identificadores: `User_ID`, `user_id` e
 * `USER_ID` são a MESMA coluna. Guardrails que comparam nomes exatos
 * (anti-hijack, WITH CHECK, `id`) seriam contornados com variação de caixa, e
 * `{"id": 1, "ID": 2}` geraria um SET ambíguo. Normalizar uma vez na borda
 * elimina a classe inteira.
 */
export function normalizeRecordKeys(
  record: Record<string, any>,
): { ok: true; record: Record<string, any> } | { ok: false; duplicate: string } {
  const normalized: Record<string, any> = {}
  for (const [key, value] of Object.entries(record)) {
    const lower = key.toLowerCase()
    if (Object.prototype.hasOwnProperty.call(normalized, lower)) {
      return { ok: false, duplicate: key }
    }
    normalized[lower] = value
  }
  return { ok: true, record: normalized }
}

export async function resolveTableAccessWithEngine(
  db: AppDatabase,
  table: string,
  c: Context<AppEnv>,
  action: CrudAction,
): Promise<PolicyEvaluationResult> {
  sanitizeIdentifier(table)

  const lowerTable = table.toLowerCase()
  const role = c.get('role')
  const apiKey = c.get('apiKey')
  const isPlatformAdmin =
    Boolean(c.get('admin')) ||
    apiKey?.type === 'service_role' ||
    role === 'service_role'

  // Tabelas de infraestrutura interna (_ek_*) e Better Auth só podem ser lidas via service_role ou admin do painel
  if (lowerTable.startsWith('_ek_') || SYSTEM_TABLES.has(lowerTable)) {
    if (!isPlatformAdmin) {
      throw new PolicyDeniedError(
        `Acesso negado: a tabela "${table}" pertence à infraestrutura da plataforma e não pode ser acessada pela Data API pública.`,
      )
    }
    return { allowed: true, bypass: true }
  }

  if (isPlatformAdmin) {
    return { allowed: true, bypass: true }
  }

  let policy: any = null
  try {
    policy = await tablePoliciesCache.get(table, async () => {
      const row = await db
        .select()
        .from(ekTablePolicies)
        .where(eq(ekTablePolicies.tableName, table))
        .get()
      return row ?? null
    })
  } catch {
    policy = null
  }

  const result = evaluateTablePolicy(table, action, policy, c.var)
  if (!result.allowed) {
    const message = result.error || `Acesso negado na tabela "${table}".`
    const status: 401 | 403 = message.startsWith('Autenticação necessária') ? 401 : 403
    throw new PolicyDeniedError(message, status)
  }

  // Política mal configurada (coluna de dono inexistente) deve falhar como acesso negado,
  // não como erro interno de SQL no meio da query. Só vale quando a coluna é realmente usada:
  // SELECT com `authenticated` não filtra por dono.
  if (result.ownerColumn && (result.whereCondition || action === 'insert')) {
    const columns = await getTableColumns(db, table)
    if (columns.size > 0 && !columns.has(result.ownerColumn.toLowerCase())) {
      throw new PolicyDeniedError(
        `Acesso negado: a coluna de dono "${result.ownerColumn}" configurada na política não existe na tabela "${table}".`,
      )
    }
  }

  return result
}

/**
 * Resposta padronizada para erros de rota: negações de política preservam a mensagem
 * e o status; falhas internas viram um código específico com 500 e mensagem sanitizada.
 */
export async function policyAwareError(
  c: Context<AppEnv>,
  err: unknown,
  fallbackCode: string,
  forbiddenCode = 'FORBIDDEN',
) {
  const apiError = err instanceof ApiError ? err : null
  const status = apiError?.status ?? 500
  const code =
    err instanceof PolicyDeniedError
      ? status === 401
        ? 'UNAUTHORIZED'
        : forbiddenCode
      : (apiError?.code ?? fallbackCode)

  return c.json(
    {
      success: false,
      error: {
        code,
        message: await publicErrorMessage(err, 'Falha ao processar a requisição no banco de dados.'),
      },
    },
    status as any,
  )
}
