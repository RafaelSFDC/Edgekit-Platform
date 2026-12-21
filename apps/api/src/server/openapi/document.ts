import { z } from 'zod'
import {
  AdminLoginSchema,
  AdminMemberCreateSchema,
  AdminSetupSchema,
  BatchMutationsSchema,
  CreateBucketSchema,
  CreateWebhookSchema,
  StructuredQuerySchema,
  TablePolicyUpdateSchema,
  UpdateBucketSchema,
  UpdateWebhookSchema,
} from '../schemas'
import { zodToJsonSchema } from './zod-to-json-schema'

/**
 * Documento OpenAPI 3.1 gerado a partir de um registro declarativo de rotas.
 *
 * A fonte de verdade dos corpos é a mesma dos handlers (schemas Zod em
 * `schemas/index.ts`): documentar de novo à mão garantia divergência. Ao
 * adicionar uma rota, registre-a em `ROUTE_SPECS` com o schema real.
 */
export interface OpenApiRouteSpec {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete'
  /** Caminho no formato Hono (`:param`, `*`). */
  path: string
  summary: string
  tag: string
  /** Rota aberta (sem credencial). Padrão: protegida. */
  public?: boolean
  query?: z.ZodObject<any>
  body?: z.ZodTypeAny
  bodyDescription?: string
  bodyContentType?: string
  responses?: Record<string, { description: string; schema?: z.ZodTypeAny }>
}

const ErrorEnvelope = z.object({
  success: z.literal(false),
  error: z.object({
    code: z.string().optional(),
    message: z.string(),
  }),
})

const SuccessEnvelope = z.object({
  success: z.literal(true),
  data: z.any(),
})

const DEFAULT_SECURITY = [{ apiKey: [] }, { adminSession: [] }, { bearer: [] }]

const RECORD_OR_LIST = z.union([
  z.record(z.any()).describe('Registro a inserir'),
  z.array(z.record(z.any())).max(100).describe('Lote de até 100 registros'),
])

const ROUTE_SPECS: OpenApiRouteSpec[] = [
  // Sistema
  { method: 'get', path: '/health', summary: 'Health check do Worker', tag: 'Sistema', public: true },
  { method: 'get', path: '/api/v1/health', summary: 'Health check da API v1', tag: 'Sistema', public: true },

  // Auth do usuário final (Better Auth)
  { method: 'get', path: '/api/v1/auth/me', summary: 'Sessão e dados do usuário autenticado', tag: 'Auth' },
  { method: 'get', path: '/api/v1/auth/public-config', summary: 'Configuração pública (providers OAuth, anon key)', tag: 'Auth', public: true },

  // Data API
  {
    method: 'get',
    path: '/api/v1/db/:table',
    summary: 'Listar registros com filtros dinâmicos, ordenação e expansão de relações',
    tag: 'Database',
    query: z.object({
      select: z.string().optional(),
      expand: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
      order: z.string().optional(),
      range: z.string().optional(),
      single: z.boolean().optional(),
      or: z.string().optional(),
    }),
  },
  {
    method: 'post',
    path: '/api/v1/db/:table',
    summary: 'Inserir registro(s) (máx. 100)',
    tag: 'Database',
    body: RECORD_OR_LIST,
  },
  {
    method: 'post',
    path: '/api/v1/db/:table/query',
    summary: 'Consulta declarativa estruturada (sem SQL no cliente)',
    tag: 'Database',
    body: StructuredQuerySchema,
  },
  {
    method: 'post',
    path: '/api/v1/db/batch',
    summary: 'Mutações atômicas em lote (insert/update/delete)',
    tag: 'Database',
    body: BatchMutationsSchema,
  },
  { method: 'get', path: '/api/v1/db/:table/:id', summary: 'Obter registro por ID', tag: 'Database' },
  {
    method: 'patch',
    path: '/api/v1/db/:table/:id',
    summary: 'Atualizar registro por ID',
    tag: 'Database',
    body: z.record(z.any()),
  },
  { method: 'delete', path: '/api/v1/db/:table/:id', summary: 'Excluir registro por ID', tag: 'Database' },

  // Storage
  { method: 'get', path: '/api/v1/storage/buckets', summary: 'Listar buckets de storage', tag: 'Storage' },
  {
    method: 'post',
    path: '/api/v1/storage/buckets',
    summary: 'Criar bucket (regras de leitura/escrita, MIME e tamanho máximo)',
    tag: 'Storage',
    body: CreateBucketSchema,
  },
  {
    method: 'put',
    path: '/api/v1/storage/buckets/:name',
    summary: 'Atualizar configuração do bucket',
    tag: 'Storage',
    body: UpdateBucketSchema,
  },
  {
    method: 'post',
    path: '/api/v1/storage/:bucket/upload',
    summary: 'Enviar arquivo (multipart/form-data)',
    tag: 'Storage',
    bodyContentType: 'multipart/form-data',
  },
  { method: 'get', path: '/api/v1/storage/:bucket/list', summary: 'Listar arquivos do bucket', tag: 'Storage' },
  { method: 'post', path: '/api/v1/storage/:bucket/signed-url', summary: 'Gerar URL assinada temporária', tag: 'Storage' },
  { method: 'get', path: '/api/v1/storage/:bucket/file/*', summary: 'Baixar/streaming de arquivo (Range, URL assinada, transformação de imagem)', tag: 'Storage', public: true },
  { method: 'delete', path: '/api/v1/storage/:bucket/file/*', summary: 'Excluir arquivo', tag: 'Storage' },

  // Realtime
  { method: 'get', path: '/api/v1/realtime/ws', summary: 'WebSocket multiplexado (subscribe/broadcast/presença)', tag: 'Realtime' },
  { method: 'get', path: '/api/v1/realtime/:channel/ws', summary: 'WebSocket com canal inicial', tag: 'Realtime' },
  { method: 'post', path: '/api/v1/realtime/:channel/broadcast', summary: 'Broadcast HTTP em um canal', tag: 'Realtime' },
  { method: 'get', path: '/api/v1/realtime/:channel/presence', summary: 'Usuários presentes no canal', tag: 'Realtime' },

  // Webhooks
  { method: 'get', path: '/api/v1/webhooks', summary: 'Listar webhooks (segredo sempre redigido)', tag: 'Webhooks' },
  { method: 'post', path: '/api/v1/webhooks', summary: 'Criar webhook', tag: 'Webhooks', body: CreateWebhookSchema },
  { method: 'put', path: '/api/v1/webhooks/:id', summary: 'Atualizar webhook', tag: 'Webhooks', body: UpdateWebhookSchema },
  { method: 'get', path: '/api/v1/webhooks/:id/deliveries', summary: 'Histórico de entregas do webhook (paginado)', tag: 'Webhooks' },
  { method: 'delete', path: '/api/v1/webhooks/:id', summary: 'Excluir webhook', tag: 'Webhooks' },
  { method: 'post', path: '/api/v1/webhooks/:id/test', summary: 'Disparar ping assinado (HMAC) e medir latência', tag: 'Webhooks' },

  // Admin
  { method: 'get', path: '/api/v1/admin/setup-status', summary: 'Status do setup inicial', tag: 'Admin', public: true },
  { method: 'post', path: '/api/v1/admin/setup', summary: 'Criar o Proprietário (owner)', tag: 'Admin', public: true, body: AdminSetupSchema },
  { method: 'post', path: '/api/v1/admin/login', summary: 'Login administrativo (cookie HttpOnly)', tag: 'Admin', public: true, body: AdminLoginSchema },
  { method: 'post', path: '/api/v1/admin/logout', summary: 'Encerrar sessão administrativa', tag: 'Admin', public: true },
  { method: 'get', path: '/api/v1/admin/me', summary: 'Administrador autenticado', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/stats', summary: 'Métricas do projeto', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/tables', summary: 'Listar tabelas', tag: 'Admin' },
  { method: 'post', path: '/api/v1/admin/tables', summary: 'Criar tabela', tag: 'Admin' },
  { method: 'delete', path: '/api/v1/admin/tables/:name', summary: 'Excluir tabela', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/tables/:name/schema', summary: 'Introspecção da tabela', tag: 'Admin' },
  { method: 'post', path: '/api/v1/admin/tables/:name/columns', summary: 'Adicionar coluna', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/tables/:name/policy', summary: 'Ler política de acesso da tabela', tag: 'Admin' },
  { method: 'put', path: '/api/v1/admin/tables/:name/policy', summary: 'Definir política de acesso (RLS)', tag: 'Admin', body: TablePolicyUpdateSchema },
  { method: 'post', path: '/api/v1/admin/sql', summary: 'SQL Runner administrativo (guardrails aplicados)', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/keys', summary: 'Listar chaves de API', tag: 'Admin' },
  { method: 'post', path: '/api/v1/admin/keys', summary: 'Criar chave de API', tag: 'Admin' },
  { method: 'delete', path: '/api/v1/admin/keys/:id', summary: 'Revogar chave de API', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/settings/security', summary: 'Ler CORS/IP allowlist', tag: 'Admin' },
  { method: 'put', path: '/api/v1/admin/settings/security', summary: 'Atualizar CORS/IP allowlist', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/audit-logs', summary: 'Trilha de auditoria (paginada, filtrável)', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/members', summary: 'Listar equipe administrativa', tag: 'Admin' },
  { method: 'post', path: '/api/v1/admin/members', summary: 'Adicionar membro da equipe', tag: 'Admin', body: AdminMemberCreateSchema },
  { method: 'patch', path: '/api/v1/admin/members/:id', summary: 'Alterar papel do membro', tag: 'Admin' },
  { method: 'delete', path: '/api/v1/admin/members/:id', summary: 'Remover membro', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/users/:id/sessions', summary: 'Sessões de um usuário final', tag: 'Admin' },
  { method: 'delete', path: '/api/v1/admin/sessions/:id', summary: 'Revogar sessão de usuário', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/organizations', summary: 'Listar organizações', tag: 'Admin' },
  { method: 'post', path: '/api/v1/admin/organizations', summary: 'Criar organização', tag: 'Admin' },
  { method: 'get', path: '/api/v1/admin/organizations/:id/members', summary: 'Membros da organização', tag: 'Admin' },
  { method: 'post', path: '/api/v1/admin/organizations/:id/members', summary: 'Adicionar membro à organização', tag: 'Admin' },
  { method: 'delete', path: '/api/v1/admin/organizations/:id/members/:userId', summary: 'Remover membro da organização', tag: 'Admin' },

  // Funções e MCP
  { method: 'get', path: '/api/v1/functions/status', summary: 'Status e capacidades das Edge Functions', tag: 'Functions' },
  { method: 'post', path: '/api/v1/mcp', summary: 'Servidor MCP (Streamable HTTP)', tag: 'MCP' },
]

function toOpenApiPath(path: string): { path: string; params: string[] } {
  const params: string[] = []
  const converted = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        const name = segment.slice(1)
        params.push(name)
        return `{${name}}`
      }
      if (segment === '*') {
        params.push('path')
        return '{path}'
      }
      return segment
    })
    .join('/')
  return { path: converted, params }
}

function jsonContent(schema: z.ZodTypeAny) {
  return { 'application/json': { schema: zodToJsonSchema(schema) } }
}

function buildOperation(spec: OpenApiRouteSpec) {
  const { params } = toOpenApiPath(spec.path)

  const parameters: any[] = params.map((name) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }))

  if (spec.query) {
    const shape = spec.query.shape as Record<string, z.ZodTypeAny>
    for (const [name, field] of Object.entries(shape)) {
      const isOptional = field instanceof z.ZodOptional || field instanceof z.ZodDefault
      parameters.push({
        name,
        in: 'query',
        required: !isOptional,
        schema: zodToJsonSchema(field),
      })
    }
  }

  const responses: Record<string, any> = { ...spec.responses }
  if (!responses['200']) {
    responses['200'] = { description: 'Sucesso' }
  }
  responses.default = {
    description: 'Erro',
    content: jsonContent(ErrorEnvelope),
  }

  const operation: Record<string, any> = {
    summary: spec.summary,
    tags: [spec.tag],
    responses,
    security: spec.public ? [] : DEFAULT_SECURITY,
  }

  if (parameters.length > 0) {
    operation.parameters = parameters
  }

  if (spec.body || spec.bodyContentType) {
    operation.requestBody = {
      required: true,
      ...(spec.bodyDescription ? { description: spec.bodyDescription } : {}),
      content: spec.body
        ? jsonContent(spec.body)
        : { [spec.bodyContentType as string]: { schema: { type: 'string', format: 'binary' } } },
    }
  }

  return operation
}

export function buildOpenApiDocument() {
  const paths: Record<string, Record<string, any>> = {}

  for (const spec of ROUTE_SPECS) {
    const { path } = toOpenApiPath(spec.path)
    paths[path] = paths[path] ?? {}
    paths[path][spec.method] = buildOperation(spec)
  }

  const tags = Array.from(new Set(ROUTE_SPECS.map((spec) => spec.tag)))

  return {
    openapi: '3.1.0',
    info: {
      title: 'Edgekit Platform - Cloudflare Serverless Backend API',
      version: '1.0.0',
      description:
        'Open-Source Self-Hosted Backend-as-a-Service na Cloudflare com Auth, D1 Database, R2 Storage e Realtime Durable Objects. Documento gerado a partir dos schemas Zod dos handlers.',
    },
    tags: tags.map((name) => ({ name })),
    components: {
      securitySchemes: {
        apiKey: { type: 'apiKey', in: 'header', name: 'apikey' },
        adminSession: {
          type: 'apiKey',
          in: 'cookie',
          name: '__Host-edgekit_admin_session',
        },
        bearer: { type: 'http', scheme: 'bearer' },
      },
      schemas: {
        ErrorEnvelope: zodToJsonSchema(ErrorEnvelope),
        SuccessEnvelope: zodToJsonSchema(SuccessEnvelope),
      },
    },
    paths,
  }
}
