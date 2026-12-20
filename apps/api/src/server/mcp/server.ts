import type { Context } from 'hono'
import { McpServer } from '@modelcontextprotocol/server'
// zod v4 apenas no MCP: o SDK oficial exige StandardSchemaWithJSON (só o zod 4
// implementa `~standard.jsonSchema`). O resto da API continua no zod 3.
import { z } from 'zod4'
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { AppEnv } from '../types'
import { getDb, type AppDatabase } from '../db'
import { ekStorageBuckets, ekStorageObjects, ekTablePolicies, users } from '../db/schema'
import { columnIssue, sanitizeIdentifier } from '../data/access'
import { recordAudit } from '../auth/audit'

export interface McpCaller {
  role: string
  canWrite: boolean
  context: Context<AppEnv>
}

/**
 * Modelo de acesso do MCP (mais restrito que o painel):
 * - leitura: tabelas de negócio + tabelas do Better Auth sem material de
 *   credencial; TODA tabela interna `_ek_*` é bloqueada (segredos de webhook,
 *   chaves, sessões, políticas, configurações, auditoria...);
 * - escrita: apenas tabelas de negócio - nunca `_ek_*` nem tabelas do auth.
 */
const READ_BLOCKED_TABLES = new Set([
  'accounts',
  'sessions',
  'verifications',
  'two_factors',
  'passkeys',
  'jwks',
])

const WRITE_BLOCKED_TABLES = new Set([
  'users',
  'organizations',
  'members',
  'invitations',
])

function isPlatformTable(name: string): boolean {
  const lower = name.toLowerCase()
  // sqlite_schema é alias de sqlite_master; bloqueia toda a família sqlite_*
  return lower.startsWith('_ek_') || lower.startsWith('sqlite_')
}

function assertReadableTable(name: string): void {
  if (isPlatformTable(name) || READ_BLOCKED_TABLES.has(name.toLowerCase())) {
    throw new ToolError(
      `A tabela "${name}" é interna da plataforma ou contém credenciais/sessões e não é acessível via MCP.`,
    )
  }
}

function assertWritableTable(name: string): void {
  assertReadableTable(name)
  if (WRITE_BLOCKED_TABLES.has(name.toLowerCase())) {
    throw new ToolError(`A tabela "${name}" é gerenciada pelo auth: use o painel administrativo.`)
  }
}

const FILTER_OPERATORS = [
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
] as const

class ToolError extends Error {}

function ok(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] }
}

function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true }
}

/** Executa uma ferramenta convertendo erros esperados em resultado isError. */
function runTool<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return ok(await fn(args))
    } catch (err) {
      if (err instanceof ToolError) return fail(err.message)
      console.error('[MCP] Falha ao executar ferramenta:', err)
      return fail('Erro interno ao executar a ferramenta.')
    }
  }
}

interface DynamicTable {
  /** Nomes em minúsculas (validação case-insensitive). */
  columns: Set<string>
  /** minúsculas → nome real da coluna no schema. */
  realNames: Map<string, string>
  table: any
}

/**
 * Monta um objeto de tabela Drizzle a partir da introspecção real. Assim as
 * queries continuam usando o renderizador de identificadores do Drizzle (sem
 * SQL cru interpolado) mesmo com tabela/colunas escolhidas pelo cliente.
 */
async function loadTable(db: AppDatabase, name: string, mode: 'read' | 'write'): Promise<DynamicTable> {
  try {
    sanitizeIdentifier(name)
  } catch {
    throw new ToolError(`Nome de tabela inválido: "${name}".`)
  }
  if (mode === 'write') assertWritableTable(name)
  else assertReadableTable(name)

  // pragma_table_info aceita parâmetro: sem SQL cru interpolado
  const info: any[] = await db.all(sql`SELECT name FROM pragma_table_info(${name})`)
  if (!info || info.length === 0) {
    throw new ToolError(`Tabela "${name}" não existe.`)
  }

  const realNames = new Map(info.map((row) => [String(row.name).toLowerCase(), String(row.name)]))
  const table = sqliteTable(
    name,
    Object.fromEntries([...realNames.values()].map((column) => [column, text(column)])),
  )
  return { columns: new Set(realNames.keys()), realNames, table }
}

/** Valida a coluna e devolve o nome REAL (preservando o casing do schema). */
function resolveColumn(dynamic: DynamicTable, input: string, table: string): string {
  const issue = columnIssue(dynamic.columns, input, table)
  if (issue) throw new ToolError(issue.message)
  return dynamic.realNames.get(input.toLowerCase())!
}

/**
 * Converte valores JSON do agente no que o SQLite aceita: booleanos viram 0/1,
 * objetos/arrays viram JSON textual e undefined é descartado.
 */
function normalizeValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array)) {
    return JSON.stringify(value)
  }
  return value
}

function normalizeRecord(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, normalizeValue(value)]),
  )
}

function buildCondition(column: any, op: (typeof FILTER_OPERATORS)[number], value: unknown): SQL {
  if (op === 'is_null') return isNull(column)
  if (op === 'is_not_null') return isNotNull(column)

  if (op === 'in') {
    if (value === undefined) throw new ToolError('O filtro "in" exige um valor.')
    // Normaliza cada item (nunca o array inteiro, que viraria JSON)
    const items = (Array.isArray(value) ? value : [value]).map(normalizeValue)
    if (items.length === 0) throw new ToolError('O filtro "in" precisa de ao menos um valor.')
    return inArray(column, items)
  }

  if (value === undefined) {
    throw new ToolError(`O filtro "${op}" exige um valor.`)
  }
  const normalized = normalizeValue(value)

  switch (op) {
    case 'neq':
      return ne(column, normalized)
    case 'gt':
      return gt(column, normalized)
    case 'gte':
      return gte(column, normalized)
    case 'lt':
      return lt(column, normalized)
    case 'lte':
      return lte(column, normalized)
    case 'like':
      return like(column, normalized === null ? '' : String(normalized as string | number | boolean))
    case 'eq':
    default:
      return eq(column, normalized)
  }
}

function requireWrite(caller: McpCaller) {
  if (!caller.canWrite) {
    throw new ToolError(
      'Sua função não permite mutações via MCP (requer service_role ou admin developer+).',
    )
  }
}

const tableArg = z.string().min(1).max(128).describe('Nome da tabela')

const whereArg = z
  .array(
    z.object({
      field: z.string().min(1),
      op: z.enum(FILTER_OPERATORS).optional().describe('Operador (padrão: eq)'),
      value: z.unknown().optional(),
    }),
  )
  .max(20)
  .optional()

export function createEdgekitMcpServer(caller: McpCaller): McpServer {
  const server = new McpServer({ name: 'edgekit-platform', version: '1.0.0' })

  server.registerTool(
    'list_tables',
    {
      title: 'Listar tabelas',
      description:
        'Lista as tabelas do banco D1/SQLite com a indicação de tabela de plataforma e de tabela bloqueada para o MCP.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    runTool(async () => {
      const db = await getDb()
      const rows: any[] = await db.all(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      return rows.map((row) => {
        const name = String(row.name)
        return {
          name,
          platform: isPlatformTable(name),
          blocked: isPlatformTable(name) || READ_BLOCKED_TABLES.has(name.toLowerCase()),
          authManaged: WRITE_BLOCKED_TABLES.has(name.toLowerCase()),
        }
      })
    }),
  )

  server.registerTool(
    'describe_table',
    {
      title: 'Descrever tabela',
      description: 'Retorna as colunas, o CREATE TABLE original e a política de acesso registrada.',
      inputSchema: z.object({ table: tableArg }),
      annotations: { readOnlyHint: true },
    },
    runTool(async ({ table }: { table: string }) => {
      const db = await getDb()
      const { realNames } = await loadTable(db, table, 'read')
      const createRow: any = await db.get(
        sql`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${table}`,
      )
      const policy = await db
        .select()
        .from(ekTablePolicies)
        .where(eq(ekTablePolicies.tableName, table))
        .get()
      return {
        table,
        columns: [...realNames.values()],
        createStatement: createRow?.sql ?? null,
        policy: policy ?? null,
      }
    }),
  )

  server.registerTool(
    'query_rows',
    {
      title: 'Consultar registros',
      description:
        'Consulta linhas de uma tabela com seleção de colunas, filtros, ordenação e paginação (máx. 200 linhas).',
      inputSchema: z.object({
        table: tableArg,
        select: z.array(z.string()).max(50).optional().describe('Colunas a retornar (padrão: todas)'),
        where: whereArg,
        orderBy: z
          .array(z.object({ field: z.string(), direction: z.enum(['asc', 'desc']).optional() }))
          .max(10)
          .optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    runTool(async ({ table, select, where, orderBy, limit, offset }: {
      table: string
      select?: string[]
      where?: Array<{ field: string; op?: (typeof FILTER_OPERATORS)[number]; value?: unknown }>
      orderBy?: Array<{ field: string; direction?: 'asc' | 'desc' }>
      limit?: number
      offset?: number
    }) => {
      const db = await getDb()
      const dynamic = await loadTable(db, table, 'read')
      const dynamicTable = dynamic.table

      const selected = (select?.length ? select : [...dynamic.realNames.values()]).map((column) =>
        resolveColumn(dynamic, column, table),
      )
      const selection = Object.fromEntries(selected.map((column) => [column, dynamicTable[column]]))

      const conditions = (where ?? []).map((filter) => {
        const column = resolveColumn(dynamic, filter.field, table)
        return buildCondition(dynamicTable[column], filter.op ?? 'eq', filter.value)
      })

      const orders = (orderBy ?? []).map((order) => {
        const column = resolveColumn(dynamic, order.field, table)
        return order.direction === 'desc' ? desc(dynamicTable[column]) : asc(dynamicTable[column])
      })

      let query: any = db.select(selection).from(dynamicTable)
      if (conditions.length > 0) query = query.where(and(...conditions))
      if (orders.length > 0) query = query.orderBy(...orders)
      query = query.limit(limit ?? 50).offset(offset ?? 0)

      const rows = await query
      return { rows, count: rows.length }
    }),
  )

  server.registerTool(
    'insert_row',
    {
      title: 'Inserir registro',
      description: 'Insere uma linha em uma tabela e retorna o registro criado. Requer permissão de escrita.',
      inputSchema: z.object({
        table: tableArg,
        data: z.record(z.string(), z.unknown()).describe('Coluna → valor'),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    runTool(async ({ table, data }: { table: string; data: Record<string, unknown> }) => {
      requireWrite(caller)
      const db = await getDb()
      const dynamic = await loadTable(db, table, 'write')
      const record = Object.fromEntries(
        Object.entries(normalizeRecord(data)).map(([column, value]) => [
          resolveColumn(dynamic, column, table),
          value,
        ]),
      )

      const inserted = (await db.insert(dynamic.table).values(record).returning()) as any[]
      const row = inserted[0]
      await recordAudit(caller.context, {
        action: 'mcp.insert',
        entity: table,
        entityId: row?.id ?? null,
        details: { tool: 'insert_row', columns: Object.keys(data) },
      })
      return row
    }),
  )

  server.registerTool(
    'update_row',
    {
      title: 'Atualizar registro',
      description: 'Atualiza uma linha por id e retorna o registro atualizado. Requer permissão de escrita.',
      inputSchema: z.object({
        table: tableArg,
        id: z.string().min(1),
        data: z.record(z.string(), z.unknown()).describe('Coluna → novo valor'),
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    runTool(async ({ table, id, data }: { table: string; id: string; data: Record<string, unknown> }) => {
      requireWrite(caller)
      const db = await getDb()
      const dynamic = await loadTable(db, table, 'write')
      const idColumn = dynamic.realNames.get('id')
      if (!idColumn) throw new ToolError(`A tabela "${table}" não tem coluna id.`)
      if (Object.keys(data).length === 0) throw new ToolError('Informe ao menos uma coluna para atualizar.')

      const changes = Object.fromEntries(
        Object.entries(normalizeRecord(data)).map(([column, value]) => {
          if (column.toLowerCase() === 'id') throw new ToolError('A coluna id não pode ser alterada.')
          return [resolveColumn(dynamic, column, table), value]
        }),
      )

      const updated = (await db
        .update(dynamic.table)
        .set(changes)
        .where(eq(dynamic.table[idColumn], id))
        .returning()) as any[]
      if (updated.length === 0) throw new ToolError(`Registro "${id}" não encontrado em "${table}".`)

      await recordAudit(caller.context, {
        action: 'mcp.update',
        entity: table,
        entityId: id,
        details: { tool: 'update_row', columns: Object.keys(data) },
      })
      return updated[0]
    }),
  )

  server.registerTool(
    'delete_row',
    {
      title: 'Excluir registro',
      description: 'Exclui uma linha por id e retorna o registro removido. Requer permissão de escrita.',
      inputSchema: z.object({
        table: tableArg,
        id: z.string().min(1),
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    runTool(async ({ table, id }: { table: string; id: string }) => {
      requireWrite(caller)
      const db = await getDb()
      const dynamic = await loadTable(db, table, 'write')
      const idColumn = dynamic.realNames.get('id')
      if (!idColumn) throw new ToolError(`A tabela "${table}" não tem coluna id.`)

      const deleted = (await db
        .delete(dynamic.table)
        .where(eq(dynamic.table[idColumn], id))
        .returning()) as any[]
      if (deleted.length === 0) throw new ToolError(`Registro "${id}" não encontrado em "${table}".`)

      await recordAudit(caller.context, {
        action: 'mcp.delete',
        entity: table,
        entityId: id,
        details: { tool: 'delete_row' },
      })
      return deleted[0]
    }),
  )

  server.registerTool(
    'platform_stats',
    {
      title: 'Estatísticas da plataforma',
      description: 'Contagens de usuários, buckets, arquivos e tabelas do deployment.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    runTool(async () => {
      const db = await getDb()
      const usersCount = await db.select({ total: count() }).from(users).get()
      const bucketsCount = await db.select({ total: count() }).from(ekStorageBuckets).get()
      const filesCount = await db.select({ total: count() }).from(ekStorageObjects).get()
      const tables: any[] = await db.all(
        sql`SELECT COUNT(*) as total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      )
      return {
        users: Number(usersCount?.total ?? 0),
        buckets: Number(bucketsCount?.total ?? 0),
        files: Number(filesCount?.total ?? 0),
        tables: Number(tables?.[0]?.total ?? 0),
      }
    }),
  )

  server.registerTool(
    'list_storage_files',
    {
      title: 'Listar arquivos do storage',
      description: 'Lista metadados (sem conteúdo) dos arquivos registrados no storage do deployment, com paginação.',
      inputSchema: z.object({
        bucket: z.string().min(1).max(64).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    runTool(async ({ bucket, limit, offset }: { bucket?: string; limit?: number; offset?: number }) => {
      const db = await getDb()
      const where = bucket ? eq(ekStorageObjects.bucket, bucket) : undefined
      const rows = await db
        .select({
          key: ekStorageObjects.key,
          bucket: ekStorageObjects.bucket,
          size: ekStorageObjects.size,
          mimeType: ekStorageObjects.mimeType,
          isPublic: ekStorageObjects.isPublic,
          createdAt: ekStorageObjects.createdAt,
        })
        .from(ekStorageObjects)
        .where(where)
        .orderBy(desc(ekStorageObjects.createdAt))
        .limit(limit ?? 50)
        .offset(offset ?? 0)
      return rows
    }),
  )

  return server
}
