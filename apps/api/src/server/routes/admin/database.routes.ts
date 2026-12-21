import { Hono } from 'hono'
import { count, eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { AppEnv } from '../../types'
import { getDb } from '../../db'
import { getBindings } from '../../env'
import { ekTablePolicies, ekStorageObjects, users } from '../../db/schema'
import { requireAdminRole } from '../../auth/middleware'
import { recordAudit } from '../../auth/audit'
import { hashToken } from '../../auth/admin-auth'
import { invalidateTableColumnsCache, invalidateTablePoliciesCache } from '../../data/access'
import { publicErrorMessage } from '../../errors'

export const databaseRoutes = new Hono<AppEnv>()

const SAFE_NAME = /^[a-zA-Z0-9_]+$/
const ALLOWED_SQL_TYPES = new Set(['TEXT', 'INTEGER', 'REAL', 'BLOB', 'JSON'])
const PROTECTED_SYSTEM_TABLES = new Set([
  '_ek_admins',
  '_ek_admin_sessions',
  '_ek_admin_invites',
  '_ek_api_keys',
  '_ek_table_policies',
  '_ek_storage_buckets',
  '_ek_storage_objects',
  '_ek_webhooks',
  '_ek_audit_logs',
  '_ek_settings',
  '_ek_migrations',
  'drizzle_migrations',
  'sqlite_master',
  'sqlite_sequence',
  // Estatísticas do ANALYZE: com SQLITE_ENABLE_STAT4 guardam amostras de chaves de índice.
  'sqlite_stat1',
  'sqlite_stat3',
  'sqlite_stat4',
  // Better Auth core tables: derrubá-las inutiliza a autenticação da plataforma
  'users',
  'user',
  'sessions',
  'session',
  'accounts',
  'account',
  'verifications',
  'verification',
  'organizations',
  'organization',
  'members',
  'member',
  'invitations',
  'invitation',
  'two_factors',
  'twofactor',
  'passkeys',
  'passkey',
  'jwks',
])

const SAFE_DEFAULT_VALUE =
  /^(?:-?\d+(?:\.\d+)?|NULL|TRUE|FALSE|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|'(?:[^']|'')*')$/i

function validateDefaultValue(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  const raw = String(value).trim()
  if (!SAFE_DEFAULT_VALUE.test(raw)) {
    return `Valor DEFAULT inválido: "${raw}". Use número, string entre aspas simples, NULL, TRUE/FALSE ou CURRENT_TIMESTAMP.`
  }
  return null
}

const ALLOWED_READ_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'FOREIGN_KEY_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'DATABASE_LIST',
])

// Tabelas de metadados de schema: legíveis, mas nunca mutáveis.
const SCHEMA_ONLY_TABLES = new Set(['sqlite_master', 'sqlite_schema', 'sqlite_sequence'])

const MUTATION_KEYWORDS = new Set([
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'INSERT',
  'REPLACE',
  'CREATE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'TRUNCATE',
])

interface SqlToken {
  type: 'word' | 'identifier' | 'string' | 'punct'
  value: string
}

/**
 * Tokenizador SQL mínimo, quote-aware: separa strings ('...'), identificadores
 * ("...", `...`, [...]) e remove comentários (-- e /* *\/) respeitando o contexto.
 * Um comentário dentro de string literal NÃO é tratado como comentário.
 */
function tokenizeSql(query: string): SqlToken[] {
  const tokens: SqlToken[] = []
  const n = query.length
  let i = 0

  while (i < n) {
    const ch = query[i]

    if (/\s/.test(ch)) {
      i++
      continue
    }

    if (ch === '-' && query[i + 1] === '-') {
      const newline = query.indexOf('\n', i)
      i = newline === -1 ? n : newline + 1
      continue
    }

    if (ch === '/' && query[i + 1] === '*') {
      const end = query.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }

    if (ch === "'") {
      let j = i + 1
      while (j < n) {
        if (query[j] === "'") {
          if (query[j + 1] === "'") {
            j += 2
            continue
          }
          break
        }
        j++
      }
      tokens.push({ type: 'string', value: query.slice(i, Math.min(j + 1, n)) })
      i = j + 1
      continue
    }

    if (ch === '"' || ch === '`') {
      const quote = ch
      let j = i + 1
      while (j < n) {
        if (query[j] === quote) {
          if (query[j + 1] === quote) {
            j += 2
            continue
          }
          break
        }
        j++
      }
      tokens.push({ type: 'identifier', value: query.slice(i + 1, j) })
      i = j + 1
      continue
    }

    if (ch === '[') {
      const end = query.indexOf(']', i + 1)
      const stop = end === -1 ? n : end
      tokens.push({ type: 'identifier', value: query.slice(i + 1, stop) })
      i = stop + 1
      continue
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i
      while (j < n && /[A-Za-z0-9_$]/.test(query[j])) j++
      tokens.push({ type: 'word', value: query.slice(i, j) })
      i = j
      continue
    }

    tokens.push({ type: 'punct', value: ch })
    i++
  }

  return tokens
}

/** Nome normalizado de um token: strings têm as aspas simples externas removidas. */
function normalizedTokenName(token: SqlToken): string {
  if (token.type === 'string') {
    return token.value
      .replace(/^'/, '')
      .replace(/'$/, '')
      .replace(/''/g, "'")
      .toUpperCase()
  }
  return token.value.toUpperCase()
}

/** Nome de tabela protegido: interno `_ek_*` ou tabela de auth/sistema. */
function isProtectedTableName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.startsWith('_ek_') || PROTECTED_SYSTEM_TABLES.has(lower)
}

/**
 * Procura menções a tabelas protegidas em QUALQUER posição do statement.
 *
 * Deliberadamente conservador (fail-closed): o SQLite aceita nomes de tabela
 * entre aspas simples e dentro de parênteses (`FROM (users)`, `FROM 'users'`,
 * `UPDATE OR IGNORE 'users'`), então uma checagem posicional é fácil de burlar.
 * Aqui qualquer token (palavra, identificador ou string) que coincida com uma
 * tabela protegida bloqueia o statement. A única exceção é um alias declarado
 * com `AS`, que nunca referencia uma tabela.
 */
function collectProtectedMentions(tokens: SqlToken[]): string[] {
  const mentions: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.type === 'punct') continue
    const previous = tokens[i - 1]
    if (previous?.type === 'word' && previous.value.toUpperCase() === 'AS') continue
    const name = normalizedTokenName(token)
    if (isProtectedTableName(name)) mentions.push(name)
  }
  return mentions
}

function mapSqliteTypeToTs(type: string): string {
  const t = (type || 'TEXT').toUpperCase()
  if (t.includes('INT')) return 'number'
  if (t.includes('REAL') || t.includes('FLOAT') || t.includes('DOUB')) return 'number'
  if (t.includes('BOOL')) return 'boolean'
  if (t.includes('BLOB')) return 'Uint8Array'
  if (t.includes('JSON')) return 'any'
  return 'string'
}

// Estatísticas e Painel
databaseRoutes.get('/stats', requireAdminRole('viewer'), async (c) => {
  const db = await getDb()

  let filesCount = 0
  try {
    const filesCountRes = await db.select({ count: count() }).from(ekStorageObjects).get()
    filesCount = filesCountRes?.count ?? 0
  } catch {}

  const usersCountRes = await db.select({ count: count() }).from(users).get()

  // Lista tabelas de usuário (ocultando tabelas internas da plataforma e do SQLite)
  const tablesRes: any[] = await db.all(
    sql`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_ek_%' AND name NOT LIKE 'drizzle_%'`,
  )

  // Plano real do deployment: o painel mostra isso em vez de defaults inventados.
  const bindings = await getBindings()
  const tier = String(bindings.CLOUDFLARE_PLAN || '').toLowerCase() === 'paid' ? 'Paid' : 'Free Tier'
  const dynamicWorkersEnabled = String(bindings.ENABLE_DYNAMIC_WORKERS || '').toLowerCase() === 'true'

  return c.json({
    success: true,
    data: {
      totalUsers: usersCountRes?.count ?? 0,
      totalFiles: filesCount,
      totalTables: tablesRes.length,
      plan: {
        name: tier,
        tier,
        features: {
          d1Database: { enabled: true, tier, details: '' },
          r2Storage: { enabled: true, tier, details: '' },
          realtimeDurableObjects: { enabled: true, tier, details: '' },
          dynamicWorkers: {
            enabled: dynamicWorkersEnabled,
            tier,
            upgradeNotice: dynamicWorkersEnabled ? undefined : 'Requer plano pago e ENABLE_DYNAMIC_WORKERS=true.',
          },
        },
      },
    },
  })
})

// Listar tabelas disponíveis para o desenvolvedor
databaseRoutes.get('/tables', requireAdminRole('viewer'), async (c) => {
  const db = await getDb()
  const rows: any = await db.all(
    sql`SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_ek_%' AND name NOT LIKE 'drizzle_%' ORDER BY name ASC`,
  )

  const tablesWithCounts = await Promise.all(
    rows.map(async (r: any) => {
      try {
        const countRes: any = await db.all(sql.raw(`SELECT COUNT(*) as c FROM \`${r.name}\``))
        return {
          name: r.name,
          sql: r.sql,
          rowCount: countRes?.[0]?.c ?? 0,
        }
      } catch {
        return { name: r.name, sql: r.sql, rowCount: 0 }
      }
    }),
  )

  return c.json({ success: true, data: tablesWithCounts })
})

// Gerador de tipos TypeScript a partir do schema (Seção 16.1)
databaseRoutes.get('/schema/types', requireAdminRole('viewer'), async (c) => {
  const db = await getDb()
  const rows: any[] = await db.all(
    sql`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_ek_%' AND name NOT LIKE 'drizzle_%' ORDER BY name ASC`,
  )

  let output = `/**\n * Edgekit Platform — Tipagens TypeScript Geradas Automaticamente (Seção 16.1)\n * Gerado em: ${new Date().toISOString()}\n */\n\n`
  output += `export interface DatabaseSchema {\n`
  for (const { name } of rows) {
    output += `  ${name}: {\n`
    output += `    Row: ${name}Row\n`
    output += `    Insert: ${name}Insert\n`
    output += `    Update: ${name}Update\n`
    output += `  }\n`
  }
  output += `}\n\n`

  for (const { name } of rows) {
    const columns: any[] = await db.all(sql.raw(`PRAGMA table_info(\`${name}\`)`))
    output += `export interface ${name}Row {\n`
    for (const col of columns) {
      const tsType = mapSqliteTypeToTs(col.type)
      const nullable = col.notnull === 0 ? ' | null' : ''
      output += `  ${col.name}: ${tsType}${nullable}\n`
    }
    output += `}\n\n`

    output += `export interface ${name}Insert {\n`
    for (const col of columns) {
      const tsType = mapSqliteTypeToTs(col.type)
      const optional = col.pk === 1 || col.dflt_value !== null || col.notnull === 0 ? '?' : ''
      const nullable = col.notnull === 0 ? ' | null' : ''
      output += `  ${col.name}${optional}: ${tsType}${nullable}\n`
    }
    output += `}\n\n`

    output += `export interface ${name}Update {\n`
    for (const col of columns) {
      const tsType = mapSqliteTypeToTs(col.type)
      output += `  ${col.name}?: ${tsType} | null\n`
    }
    output += `}\n\n`
  }

  return c.json({ success: true, data: { typescript: output } })
})

// Criar nova tabela visualmente
databaseRoutes.post('/tables', requireAdminRole('developer'), async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const tableName = (body.name || '').trim()

  if (!SAFE_NAME.test(tableName)) {
    return c.json({ success: false, error: { message: `Nome de tabela inválido: "${tableName}"` } }, 400)
  }

  if (tableName.startsWith('_ek_') || PROTECTED_SYSTEM_TABLES.has(tableName.toLowerCase())) {
    return c.json({ success: false, error: { message: `O nome "${tableName}" é reservado pela plataforma.` } }, 400)
  }

  const columns = Array.isArray(body.columns) ? body.columns : []
  if (columns.length === 0) {
    return c.json({ success: false, error: { message: 'A tabela deve conter ao menos uma coluna.' } }, 400)
  }

  const colDefinitions: string[] = []
  const fkConstraints: string[] = []
  let hasPrimaryKey = false

  for (const col of columns) {
    const colName = (col.name || '').trim()
    const colType = (col.type || 'TEXT').toUpperCase()

    if (!SAFE_NAME.test(colName)) {
      return c.json({ success: false, error: { message: `Nome de coluna inválido: "${colName}"` } }, 400)
    }

    if (!ALLOWED_SQL_TYPES.has(colType)) {
      return c.json({ success: false, error: { message: `Tipo de dado SQL não suportado: "${colType}"` } }, 400)
    }

    const typeKeyword = colType === 'JSON' ? 'TEXT' : colType
    let def = `\`${colName}\` ${typeKeyword}`

    if (col.primaryKey) {
      def += ' PRIMARY KEY'
      hasPrimaryKey = true
    }
    if (col.notNull) {
      def += ' NOT NULL'
    }
    if (col.unique) {
      def += ' UNIQUE'
    }
    if (col.defaultValue !== undefined && col.defaultValue !== '') {
      const defaultError = validateDefaultValue(col.defaultValue)
      if (defaultError) {
        return c.json({ success: false, error: { message: defaultError } }, 400)
      }
      def += ` DEFAULT ${col.defaultValue}`
    }

    colDefinitions.push(def)

    const rel = col.relation || col.references
    if (rel && typeof rel === 'object') {
      const targetTable = (rel.targetTable || rel.table || '').trim()
      const targetCol = (rel.targetColumn || rel.column || 'id').trim()
      const onDelete = (rel.onDelete || 'CASCADE').toUpperCase()
      const validActions = new Set(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'])
      const safeAction = validActions.has(onDelete) ? onDelete : 'CASCADE'

      if (SAFE_NAME.test(targetTable) && SAFE_NAME.test(targetCol)) {
        fkConstraints.push(
          `FOREIGN KEY (\`${colName}\`) REFERENCES \`${targetTable}\`(\`${targetCol}\`) ON DELETE ${safeAction}`,
        )
      }
    }
  }

  if (!hasPrimaryKey) {
    colDefinitions.unshift('`id` TEXT PRIMARY KEY NOT NULL')
  }

  const allDefinitions = [...colDefinitions, ...fkConstraints]
  const createTableSql = `CREATE TABLE \`${tableName}\` (\n  ${allDefinitions.join(',\n  ')}\n);`
  const db = await getDb()
  let tableCreated = false

  try {
    await db.run(sql.raw(createTableSql))
    tableCreated = true

    // Inicializa com política fechada por padrão (Deny-by-Default)
    const detectedOwner =
      columns.find((col: any) =>
        ['user_id', 'userid', 'author_id', 'owner_id', 'created_by'].includes((col.name || '').toLowerCase()),
      )?.name || 'user_id'

    const now = new Date()
    await db.insert(ekTablePolicies).values({
      id: nanoid(),
      tableName,
      rlsEnabled: true,
      selectRule: 'disabled',
      insertRule: 'disabled',
      updateRule: 'disabled',
      deleteRule: 'disabled',
      ownerColumn: detectedOwner,
      createdAt: now,
      updatedAt: now,
    })

    await invalidateTableColumnsCache(tableName)
    await invalidateTablePoliciesCache(tableName)

    return c.json(
      {
        success: true,
        message: `Tabela "${tableName}" criada com sucesso!`,
        sql: createTableSql,
      },
      201,
    )
  } catch (err: any) {
    // Compensação: se a tabela foi criada mas a política inicial falhou, não
    // deixa uma tabela órfã (sem policy, invisível para o usuário) para trás.
    if (tableCreated) {
      try {
        await db.run(sql`DROP TABLE IF EXISTS ${sql.identifier(tableName)}`)
        // Remove também a política: se o insert chegou a commitar mas a resposta
        // falhou, a linha órfã bloquearia toda recriação futura do mesmo nome.
        await db.delete(ekTablePolicies).where(eq(ekTablePolicies.tableName, tableName))
      } catch (dropError) {
        console.error('[Database] Falha ao desfazer criação de tabela:', dropError)
      }
    }
    return c.json({ success: false, error: { message: await publicErrorMessage(err, 'Falha ao criar tabela.') } }, 500)
  }
})

// Obter esquema e relacionamentos de uma tabela (Declarativo)
databaseRoutes.get('/tables/:name/schema', requireAdminRole('viewer'), async (c) => {
  const tableName = c.req.param('name').trim()
  if (!SAFE_NAME.test(tableName)) {
    return c.json({ success: false, error: { message: 'Nome de tabela inválido.' } }, 400)
  }

  const db = await getDb()
  try {
    const columns: any[] = await db.all(sql.raw(`PRAGMA table_info(\`${tableName}\`)`))
    const foreignKeys: any[] = await db.all(sql.raw(`PRAGMA foreign_key_list(\`${tableName}\`)`))

    return c.json({
      success: true,
      data: {
        tableName,
        columns: columns.map((col) => ({
          cid: col.cid,
          name: col.name,
          type: col.type,
          notNull: Boolean(col.notnull),
          defaultValue: col.dflt_value,
          primaryKey: Boolean(col.pk),
        })),
        foreignKeys: foreignKeys.map((fk) => ({
          id: fk.id,
          targetTable: fk.table,
          fromColumn: fk.from,
          toColumn: fk.to,
          onUpdate: fk.on_update,
          onDelete: fk.on_delete,
        })),
      },
    })
  } catch (err: any) {
    return c.json({ success: false, error: { message: await publicErrorMessage(err, 'Falha ao processar a operação no banco de dados.') } }, 500)
  }
})

// Excluir tabela
databaseRoutes.delete('/tables/:name', requireAdminRole('developer'), async (c) => {
  const tableName = c.req.param('name').trim()

  if (!SAFE_NAME.test(tableName)) {
    return c.json({ success: false, error: { message: 'Nome de tabela inválido.' } }, 400)
  }

  if (tableName.startsWith('_ek_') || PROTECTED_SYSTEM_TABLES.has(tableName.toLowerCase())) {
    return c.json({ success: false, error: { message: 'Tabelas do sistema não podem ser excluídas.' } }, 403)
  }

  const db = await getDb()
  try {
    await db.run(sql.raw(`DROP TABLE \`${tableName}\``))
    await db.delete(ekTablePolicies).where(eq(ekTablePolicies.tableName, tableName)).catch(() => {})
    await invalidateTableColumnsCache(tableName)
    await invalidateTablePoliciesCache(tableName)
    return c.json({ success: true, message: `Tabela "${tableName}" excluída com sucesso.` })
  } catch (err: any) {
    return c.json({ success: false, error: { message: await publicErrorMessage(err, 'Falha ao processar a operação no banco de dados.') } }, 500)
  }
})

// Adicionar coluna a tabela existente
databaseRoutes.post('/tables/:name/columns', requireAdminRole('developer'), async (c) => {
  const tableName = c.req.param('name').trim()
  const body = await c.req.json().catch(() => ({}))
  const colName = (body.name || '').trim()
  const colType = (body.type || 'TEXT').toUpperCase()

  if (!SAFE_NAME.test(tableName) || !SAFE_NAME.test(colName)) {
    return c.json({ success: false, error: { message: 'Identificadores inválidos.' } }, 400)
  }

  if (tableName.startsWith('_ek_') || PROTECTED_SYSTEM_TABLES.has(tableName.toLowerCase())) {
    return c.json({ success: false, error: { message: 'Tabelas do sistema não podem ser alteradas.' } }, 403)
  }

  if (!ALLOWED_SQL_TYPES.has(colType)) {
    return c.json({ success: false, error: { message: `Tipo de dado SQL inválido: "${colType}"` } }, 400)
  }

  const typeKeyword = colType === 'JSON' ? 'TEXT' : colType
  let alterSql = `ALTER TABLE \`${tableName}\` ADD COLUMN \`${colName}\` ${typeKeyword}`
  if (body.defaultValue !== undefined && body.defaultValue !== '') {
    const defaultError = validateDefaultValue(body.defaultValue)
    if (defaultError) {
      return c.json({ success: false, error: { message: defaultError } }, 400)
    }
    alterSql += ` DEFAULT ${body.defaultValue}`
  }

  const db = await getDb()
  try {
    await db.run(sql.raw(alterSql))
    await invalidateTableColumnsCache(tableName)
    return c.json({ success: true, message: `Coluna "${colName}" adicionada à tabela "${tableName}".` })
  } catch (err: any) {
    return c.json({ success: false, error: { message: await publicErrorMessage(err, 'Falha ao processar a operação no banco de dados.') } }, 500)
  }
})

// SQL Runner Seguro (com Guardrail contra mutação em tabelas de autenticação/chaves)
databaseRoutes.post('/sql', requireAdminRole('admin'), async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const rawQuery = (body.query || '').trim()

  if (!rawQuery) {
    return c.json({ success: false, error: { message: 'Query SQL vazia.' } }, 400)
  }

  // Normaliza via tokenizador quote-aware: strings não confundem comentários nem keywords.
  const tokens = tokenizeSql(rawQuery)
  // Inclui strings e parênteses: o SQLite aceita FROM 'tabela' e FROM (tabela).
  const protectedMentions = collectProtectedMentions(tokens)
  const codeTokens = tokens.filter((token) => token.type !== 'string')
  const plainWords = codeTokens
    .filter((token) => token.type === 'word')
    .map((token) => token.value.toUpperCase())
  const referencedNames = codeTokens
    .filter((token) => token.type === 'word' || token.type === 'identifier')
    .map((token) => token.value.toUpperCase())

  const firstKeyword = plainWords[0] ?? ''

  // Auditoria do SQL runner: registra tipo de statement e hash (nunca o texto cru,
  // que pode conter segredos), com o status final.
  const auditSql = async (status: number) => {
    await recordAudit(c, {
      action: 'admin.sql',
      entity: 'database',
      details: {
        statement: firstKeyword || 'UNKNOWN',
        queryHash: await hashToken(rawQuery),
        queryLength: rawQuery.length,
        status,
      },
    })
  }

  // Múltiplos statements: apenas um ';' final opcional é permitido.
  const semicolonIndexes = codeTokens
    .map((token, index) => (token.type === 'punct' && token.value === ';' ? index : -1))
    .filter((index) => index >= 0)
  const onlyTrailingSemicolon =
    semicolonIndexes.length === 0 ||
    (semicolonIndexes.length === 1 && semicolonIndexes[0] === codeTokens.length - 1)

  if (!onlyTrailingSemicolon) {
    await auditSql(400)
    return c.json(
      {
        success: false,
        error: {
          code: 'MULTIPLE_STATEMENTS',
          message: 'Apenas um statement SQL por execução é permitido.',
        },
      },
      400,
    )
  }

  if (firstKeyword === 'PRAGMA') {
    const pragmaTarget = plainWords[1] ?? ''
    if (!ALLOWED_READ_PRAGMAS.has(pragmaTarget)) {
      await auditSql(400)
      return c.json(
        {
          success: false,
          error: {
            code: 'PRAGMA_NOT_ALLOWED',
            message: `PRAGMA "${pragmaTarget}" não é permitido. Use /admin/tables e /admin/tables/:name/schema para inspecionar o schema.`,
          },
        },
        400,
      )
    }
  }

  // Guardrail de Segurança: Bloqueia mutações em tabelas _ek_*/sqlite_* ou do Better Auth
  const hasMutationKeyword = plainWords.some((word) => MUTATION_KEYWORDS.has(word))

  if (hasMutationKeyword) {
    const hitsProtectedTable =
      protectedMentions.length > 0 ||
      referencedNames.some(
        (name) =>
          name.startsWith('_EK_') ||
          name.startsWith('SQLITE_') ||
          PROTECTED_SYSTEM_TABLES.has(name.toLowerCase()),
      )

    if (hitsProtectedTable) {
      await auditSql(403)
      return c.json(
        {
          success: false,
          error: {
            code: 'FORBIDDEN_MUTATION',
            message:
              'Mutações diretas em tabelas do sistema (_ek_*), do SQLite ou de autenticação são bloqueadas pelo guardrail de segurança.',
          },
        },
        403,
      )
    }
  }

  // ATTACH/DETACH abrem bancos/arquivos fora do escopo do D1 e VACUUM INTO grava
  // um arquivo arbitrário no disco: sem uso legítimo no SQL Runner.
  if (
    firstKeyword === 'ATTACH' ||
    firstKeyword === 'DETACH' ||
    // ANALYZE popularia sqlite_stat* com amostras de chaves de índice de tabelas protegidas.
    firstKeyword === 'ANALYZE' ||
    (firstKeyword === 'VACUUM' &&
      tokens.some((token) => normalizedTokenName(token) === 'INTO'))
  ) {
    await auditSql(403)
    return c.json(
      {
        success: false,
        error: {
          code: 'FORBIDDEN_STATEMENT',
          message: 'ATTACH, DETACH, ANALYZE e VACUUM INTO não são permitidos pelo SQL Runner.',
        },
      },
      403,
    )
  }

  const isReadOnly =
    firstKeyword === 'SELECT' ||
    firstKeyword === 'EXPLAIN' ||
    firstKeyword === 'PRAGMA' ||
    (firstKeyword === 'WITH' && !hasMutationKeyword)

  // Leituras de tabelas internas (_ek_*) ou de autenticação também são bloqueadas:
  // elas expõem segredos de webhook, hashes de senha e de chaves de API. Métricas e
  // CRUD dessas entidades já têm endpoints dedicados no painel. service_role de
  // backend continua liberado. Metadados de schema (sqlite_master) seguem legíveis.
  const isServiceRole = c.get('apiKey')?.type === 'service_role'
  const readsProtectedTable = protectedMentions.some(
    (name) => !SCHEMA_ONLY_TABLES.has(name.toLowerCase()),
  )
  if (!isServiceRole && readsProtectedTable) {
    await auditSql(403)
    return c.json(
      {
        success: false,
        error: {
          code: 'FORBIDDEN_TABLE',
          message:
            'O SQL Runner não expõe tabelas internas (_ek_*) nem de autenticação. Use os endpoints dedicados do painel.',
        },
      },
      403,
    )
  }

  const db = await getDb()
  try {
    if (isReadOnly) {
      const results = await db.all(sql.raw(rawQuery))
      await auditSql(200)
      return c.json({ success: true, isSelect: true, rows: results, rowCount: results.length })
    } else {
      const result = await db.run(sql.raw(rawQuery))
      await auditSql(200)
      return c.json({ success: true, isSelect: false, result })
    }
  } catch (err: any) {
    await auditSql(500)
    return c.json({ success: false, error: { message: await publicErrorMessage(err, 'Falha ao processar a operação no banco de dados.') } }, 500)
  }
})
