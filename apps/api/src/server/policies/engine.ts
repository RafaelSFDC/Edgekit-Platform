import { sql, type SQL } from 'drizzle-orm'
import type { AppVariables } from '../types'
import type { ekTablePolicies } from '../db/schema'
import { buildInClause } from '../data/in-clause'

export type TablePolicyRecord = typeof ekTablePolicies.$inferSelect

export type PolicyRuleType =
  | 'disabled'
  | 'service_only'
  | 'public'
  | 'authenticated'
  | 'owner'
  | 'org_member'
  | 'custom_sql'

export type CrudAction = 'select' | 'insert' | 'update' | 'delete'

export interface DeclarativeCondition {
  field: string
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'in' | 'is_null' | 'is_not_null'
  value?: any
}

export interface DeclarativeRule {
  type?: 'declarative'
  operator?: 'and' | 'or'
  conditions: DeclarativeCondition[]
}

/** Regra declarativa já resolvida (tokens @auth.* substituídos). */
export interface DeclarativeCheck {
  conditions: DeclarativeCondition[]
  operator: 'and' | 'or'
}

export interface PolicyEvaluationResult {
  allowed: boolean
  bypass?: boolean
  whereCondition?: SQL
  injectValues?: Record<string, any>
  ownerColumn?: string
  /**
   * WITH CHECK: condições que a linha NOVA precisa satisfazer em INSERT/UPDATE.
   * `whereCondition` (USING) valida a linha existente; `check` valida os valores
   * que serão gravados. Sem isso, uma regra custom_sql de insert/update só
   * restringiria a linha antiga (ou nada, no insert).
   */
  check?: DeclarativeCheck
  error?: string
}

const SAFE_IDENTIFIER = /^[a-zA-Z0-9_]+$/

const VALID_CONDITION_OPS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'in',
  'is_null',
  'is_not_null',
])

/** Substitui os tokens @auth.* pelos valores da sessão atual. */
function resolveAuthToken(value: any, context: AppVariables): any {
  if (value === '@auth.id') return context.user?.id || ''
  if (value === '@auth.role') return context.user?.role || context.role || 'anon'
  if (value === '@auth.org_id') {
    return (
      context.session?.activeOrganizationId ||
      context.user?.activeOrganizationId ||
      context.user?.organizationId ||
      ''
    )
  }
  return value
}

/**
 * Valida a forma das condições e resolve os tokens @auth.* uma única vez.
 * Qualquer condição inválida invalida a regra inteira (fail closed): descartá-la
 * silenciosamente enfraqueceria um AND e ampliaria o acesso.
 */
export function resolveDeclarativeConditions(
  conditions: DeclarativeCondition[],
  context: AppVariables,
): DeclarativeCondition[] | null {
  if (!Array.isArray(conditions) || conditions.length === 0) return null

  const resolved: DeclarativeCondition[] = []
  for (const cond of conditions) {
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return null
    if (typeof cond.field !== 'string' || !SAFE_IDENTIFIER.test(cond.field)) return null
    if (!VALID_CONDITION_OPS.has(cond.op)) return null
    resolved.push({ ...cond, value: resolveAuthToken(cond.value, context) })
  }
  return resolved
}

function findOverride(
  overrides: Record<string, any> | undefined,
  field: string,
): { has: boolean; value?: any } {
  if (!overrides) return { has: false }
  // Identificadores no SQLite são case-insensitive: "Title" e "title" são a
  // mesma coluna. Sem isso, um SET com caixa diferente escaparia do check.
  if (Object.prototype.hasOwnProperty.call(overrides, field)) {
    return { has: true, value: overrides[field] }
  }
  // Identificadores no SQLite são case-insensitive: qualquer variação de caixa
  // do nome da coluna deve ser reconhecida como o mesmo campo.
  const target = field.toLowerCase()
  for (const key of Object.keys(overrides)) {
    if (key.toLowerCase() === target) {
      return { has: true, value: overrides[key] }
    }
  }
  return { has: false }
}

/**
 * Compila condições já resolvidas em SQL parametrizado.
 * `overrides` (opcional) substitui a referência à coluna pelo valor que será
 * gravado nela — é assim que o WITH CHECK de UPDATE valida os novos valores.
 */
function compileResolvedConditions(
  conditions: DeclarativeCondition[],
  operator: 'and' | 'or',
  overrides?: Record<string, any>,
): SQL | null {
  const clauses: SQL[] = []

  for (const cond of conditions) {
    const override = findOverride(overrides, cond.field)
    const col = override.has ? sql`${override.value}` : sql.raw(`\`${cond.field}\``)
    const val = cond.value

    switch (cond.op) {
      case 'eq':
        clauses.push(sql`${col} = ${val}`)
        break
      case 'neq':
        clauses.push(sql`${col} != ${val}`)
        break
      case 'gt':
        clauses.push(sql`${col} > ${val}`)
        break
      case 'gte':
        clauses.push(sql`${col} >= ${val}`)
        break
      case 'lt':
        clauses.push(sql`${col} < ${val}`)
        break
      case 'lte':
        clauses.push(sql`${col} <= ${val}`)
        break
      case 'like':
        clauses.push(sql`${col} LIKE ${val}`)
        break
      case 'in': {
        const items = Array.isArray(val) ? val : String(val).split(',').map((s) => s.trim())
        // Lista vazia dentro de um AND não pode simplesmente desaparecer: isso
        // transformaria "tenant = X AND role IN ()" em "tenant = X" (fail-open).
        if (items.length === 0) {
          clauses.push(sql.raw('1 = 0'))
          break
        }
        const inClause = buildInClause(col, items)
        if (inClause) clauses.push(inClause)
        break
      }
      case 'is_null':
        clauses.push(sql`${col} IS NULL`)
        break
      case 'is_not_null':
        clauses.push(sql`${col} IS NOT NULL`)
        break
    }
  }

  if (clauses.length === 0) return null
  const glue = operator === 'or' ? sql.raw(' OR ') : sql.raw(' AND ')
  return sql`(${sql.join(clauses, glue)})`
}

/**
 * Compila condições declarativas estruturadas em SQL parametrizado seguro.
 * Qualquer condição inválida invalida a regra inteira (fail closed).
 */
export function compileDeclarativeConditions(
  conditions: DeclarativeCondition[],
  operator: 'and' | 'or',
  context: AppVariables,
): SQL | null {
  const resolved = resolveDeclarativeConditions(conditions, context)
  if (!resolved) return null
  return compileResolvedConditions(resolved, operator)
}

/**
 * WITH CHECK para UPDATE: compila a condição com os valores que a operação vai
 * gravar (`newValues`) no lugar das colunas correspondentes. Colunas que não
 * serão alteradas continuam referenciando a linha existente.
 */
export function compileDeclarativeCheck(
  check: DeclarativeCheck,
  newValues?: Record<string, any>,
): SQL | null {
  return compileResolvedConditions(check.conditions, check.operator, newValues)
}

function comparable(value: unknown): string | number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return value
  if (typeof value === 'object' && value !== null) return JSON.stringify(value) ?? ''
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value)
  }
  return String(value)
}

function likeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = escaped.replace(/%/g, '.*').replace(/_/g, '.')
  return new RegExp(`^${body}$`, 'i')
}

/**
 * Avalia uma regra declarativa contra um registro em memória (WITH CHECK de
 * INSERT, onde a linha nova é conhecida antes do SQL). Espelha a semântica do
 * compilador SQL, inclusive a lógica de três valores do SQL: qualquer
 * comparação (exceto IS NULL / IS NOT NULL) envolvendo NULL não é verdadeira.
 * Campo ausente do payload impede a verificação e a regra falha fechada: o
 * valor real pode vir de um DEFAULT do banco, que não é visível aqui.
 */
export function evaluateDeclarativeRecord(
  check: DeclarativeCheck,
  record: Record<string, any>,
): { ok: true } | { ok: false; message: string } {
  const results: boolean[] = []

  // Chaves em caixa baixa: o SQLite trata "Title" e "title" como a mesma coluna.
  const lowerRecord: Record<string, any> = {}
  for (const [key, value] of Object.entries(record)) {
    lowerRecord[key.toLowerCase()] = value
  }

  for (const cond of check.conditions) {
    const field = cond.field.toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(lowerRecord, field)) {
      return {
        ok: false,
        message: `a política exige o campo "${cond.field}", que não foi informado na operação.`,
      }
    }

    const value = lowerRecord[field]
    const expected = cond.value
    let passed = false

    if (cond.op === 'is_null') {
      passed = value === null || value === undefined
    } else if (cond.op === 'is_not_null') {
      passed = value !== null && value !== undefined
    } else if (value === null || value === undefined) {
      // Comparação com NULL no SQL nunca é verdadeira.
      passed = false
    } else if (cond.op === 'in') {
      const items = Array.isArray(expected)
        ? expected
        : String(expected ?? '').split(',').map((s) => s.trim())
      passed = items.some(
        (item) => item !== null && item !== undefined && comparable(item) === comparable(value),
      )
    } else if (expected === null || expected === undefined) {
      passed = false
    } else {
      switch (cond.op) {
        case 'eq':
          passed = comparable(value) === comparable(expected)
          break
        case 'neq':
          passed = comparable(value) !== comparable(expected)
          break
        case 'gt':
          passed = comparable(value) > comparable(expected)
          break
        case 'gte':
          passed = comparable(value) >= comparable(expected)
          break
        case 'lt':
          passed = comparable(value) < comparable(expected)
          break
        case 'lte':
          passed = comparable(value) <= comparable(expected)
          break
        case 'like':
          passed = likeToRegExp(String(expected)).test(String(value))
          break
      }
    }

    results.push(passed)
  }

  const ok = check.operator === 'or' ? results.some(Boolean) : results.every(Boolean)
  if (ok) return { ok: true }
  return {
    ok: false,
    message: 'os valores informados não satisfazem a política de acesso da tabela.',
  }
}

/**
 * Avalia as políticas de acesso de uma tabela com base na ação e no contexto de autenticação.
 * Adota a filosofia DENY-BY-DEFAULT: tabelas sem regras configuradas são bloqueadas para clientes públicos.
 */
export function evaluateTablePolicy(
  tableName: string,
  action: CrudAction,
  policy: TablePolicyRecord | null | undefined,
  context: AppVariables,
): PolicyEvaluationResult {
  // CRÍTICO: Somente Administradores da Plataforma (sessão HttpOnly em _ek_admins)
  // ou chamadas de backend com service_role_key têm bypass total.
  // Usuários finais do app (mesmo com role='admin' na tabela users) NUNCA recebem bypass!
  const isPlatformAdmin =
    Boolean(context.admin) ||
    context.apiKey?.type === 'service_role' ||
    context.role === 'service_role'

  if (isPlatformAdmin) {
    return { allowed: true, bypass: true }
  }

  // Se a tabela não possui nenhum registro de política configurado: BLOQUEIO TOTAL (Deny-by-default)
  if (!policy) {
    return {
      allowed: false,
      error: `Acesso negado: a tabela "${tableName}" não possui políticas de acesso configuradas.`,
    }
  }

  // Se o RLS estiver explicitamente desabilitado pelo desenvolvedor
  if (!policy.rlsEnabled) {
    if (action !== 'select' && !context.user && context.role === 'anon') {
      return {
        allowed: false,
        error: `Autenticação necessária para operações de ${action} na tabela "${tableName}".`,
      }
    }
    return { allowed: true }
  }

  const rawOwnerCol = (policy.ownerColumn || 'user_id').trim()
  const ownerColumn = SAFE_IDENTIFIER.test(rawOwnerCol) ? rawOwnerCol : 'user_id'
  const safeOwnerCol = sql.raw(`\`${ownerColumn}\``)

  let rule: string
  if (action === 'select') rule = policy.selectRule || 'disabled'
  else if (action === 'insert') rule = policy.insertRule || 'disabled'
  else if (action === 'update') rule = policy.updateRule || 'disabled'
  else rule = policy.deleteRule || 'disabled'

  // 1. Regra Desabilitada / Apenas Backend
  if (rule === 'disabled' || rule === 'service_only') {
    return {
      allowed: false,
      error: `Acesso negado: operações de ${action} estão desabilitadas na tabela "${tableName}".`,
    }
  }

  // 2. Regra Pública
  if (rule === 'public') {
    return {
      allowed: true,
      injectValues: context.user?.id ? { [ownerColumn]: context.user.id } : undefined,
    }
  }

  // 3. Regra para Qualquer Usuário Autenticado
  // Leitura libera todas as linhas; mutações ficam limitadas às linhas do próprio chamador.
  // Sem isso, `authenticated` em UPDATE/DELETE permitiria que qualquer usuário logado
  // alterasse ou apagasse registros de terceiros apenas conhecendo o id.
  if (rule === 'authenticated') {
    if (!context.user) {
      return {
        allowed: false,
        error: `Acesso restrito: autenticação necessária para ${action} na tabela "${tableName}".`,
      }
    }
    if (action === 'update' || action === 'delete') {
      return {
        allowed: true,
        whereCondition: sql`${safeOwnerCol} = ${context.user.id}`,
        injectValues: { [ownerColumn]: context.user.id },
        ownerColumn,
      }
    }
    return {
      allowed: true,
      injectValues: { [ownerColumn]: context.user.id },
      ownerColumn,
    }
  }

  // 4. Regra de Dono (Owner)
  if (rule === 'owner') {
    if (!context.user?.id) {
      return {
        allowed: false,
        error: `Acesso restrito: faça login para acessar seus próprios registros na tabela "${tableName}".`,
      }
    }

    const userId = context.user.id
    return {
      allowed: true,
      whereCondition: sql`${safeOwnerCol} = ${userId}`,
      injectValues: { [ownerColumn]: userId },
      ownerColumn,
    }
  }

  // 5. Regra de Membro da Organização (Better Auth Organizations)
  if (rule === 'org_member') {
    if (!context.user?.id) {
      return {
        allowed: false,
        error: `Acesso restrito: faça login para acessar os registros da sua organização na tabela "${tableName}".`,
      }
    }

    // Identificador da organização vem exclusivamente da sessão ativa verificada
    const activeOrgId =
      context.session?.activeOrganizationId ||
      context.user.activeOrganizationId ||
      context.user.organizationId

    if (!activeOrgId) {
      return {
        allowed: false,
        error: `Nenhuma organização ativa selecionada na sessão atual para acessar "${tableName}".`,
      }
    }

    const orgColumn = ownerColumn !== 'user_id' ? ownerColumn : 'organization_id'
    const safeOrgCol = sql.raw(`\`${orgColumn}\``)

    return {
      allowed: true,
      whereCondition: sql`${safeOrgCol} = ${activeOrgId}`,
      injectValues: { [orgColumn]: activeOrgId },
      ownerColumn: orgColumn,
    }
  }

  // 6. Regra Customizada Declarativa (JSON seguro)
  // Expressões SQL em texto livre foram desativadas: só o construtor declarativo
  // é aceito, e todo valor é parametrizado pelo Drizzle.
  if (rule === 'custom_sql') {
    const rawExpression = (policy.customRule || '').trim()

    if (!rawExpression.startsWith('{')) {
      return {
        allowed: false,
        error: `Acesso negado: a regra custom_sql da tabela "${tableName}" deve ser declarativa (JSON). Expressões SQL em texto livre não são aceitas.`,
      }
    }

    let parsedRule: DeclarativeRule
    try {
      parsedRule = JSON.parse(rawExpression)
    } catch {
      return {
        allowed: false,
        error: `Acesso negado: a regra custom_sql da tabela "${tableName}" contém JSON inválido.`,
      }
    }

    const operator = parsedRule?.operator === 'or' ? 'or' : 'and'
    const resolvedConditions = resolveDeclarativeConditions(parsedRule?.conditions, context)
    const compiled = resolvedConditions
      ? compileResolvedConditions(resolvedConditions, operator)
      : null

    if (!compiled || !resolvedConditions) {
      return {
        allowed: false,
        error: `Acesso negado: a regra custom_sql da tabela "${tableName}" não possui condições válidas.`,
      }
    }

    return {
      allowed: true,
      whereCondition: compiled,
      // WITH CHECK: em insert/update a linha gravada também precisa satisfazer
      // as condições (USING valida apenas a linha existente).
      check: { conditions: resolvedConditions, operator },
    }
  }

  return {
    allowed: false,
    error: `Regra de acesso desconhecida ou não suportada: "${rule}".`,
  }
}
