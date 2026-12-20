import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { prettyJSON } from 'hono/pretty-json'
import { secureHeaders } from 'hono/secure-headers'
import type { AppEnv } from './types'
import { checkIpAccess, resolveCorsOrigin } from './auth/security'
import { ApiError, publicErrorMessage } from './errors'
import { authContextMiddleware } from './auth/middleware'
import { d1SessionMiddleware } from './middleware/d1-session'
import { cachePrivacyMiddleware } from './middleware/cache-privacy'
import { serverTimingMiddleware } from './middleware/server-timing'
import { rateLimit } from './middleware/rate-limit'
import { auditMutations } from './auth/audit'
import { authRoutes } from './routes/auth.routes'
import { dbRoutes } from './routes/db.routes'
import { storageRoutes } from './routes/storage.routes'
import { realtimeRoutes } from './routes/realtime.routes'
import { functionsRoutes } from './routes/functions.routes'
import { adminRoutes } from './routes/admin.routes'
import { mcpRoutes } from './routes/mcp.routes'
import { webhookRoutes } from './routes/webhook.routes'
import { buildOpenApiDocument } from './openapi/document'

export const app = new Hono<AppEnv>()

// 1. Middlewares Globais
// Log apenas de método/path/status/duração: a query string pode carregar segredos
// (ex.: `sig` de URL assinada) e Workers Logs é amostrado em 100%.
app.use('*', async (c, next) => {
  const startedAt = Date.now()
  await next()
  console.log(`${c.req.method} ${new URL(c.req.url).pathname} ${c.res.status} ${Date.now() - startedAt}ms`)
})
app.use('*', secureHeaders())
app.use('*', prettyJSON())
app.use(
  '*',
  cors({
    origin: async (origin, c) => (await resolveCorsOrigin(origin, c)) || '',
    allowHeaders: ['Content-Type', 'Authorization', 'apikey', 'x-api-key', 'X-Requested-With', 'x-app-secret'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Content-Length', 'X-Edgekit-Version', 'set-auth-token', 'Retry-After', 'Server-Timing'],
    credentials: true,
  }),
)

// 2. Proteção de Acesso por IP & Contexto de Autenticação para a API
app.use('/api/*', async (c, next) => {
  const ipCheck = await checkIpAccess(c)
  if (!ipCheck.allowed) {
    return c.json(
      {
        success: false,
        error: { code: 'FORBIDDEN_IP', message: ipCheck.reason || 'Acesso bloqueado por restrição de IP.' },
      },
      403,
    )
  }
  await next()
})
app.use('/api/*', serverTimingMiddleware())

// Rate limiting ANTES do contexto de identidade: cookie/chave forjados não chegam
// ao lookup no D1 (hash + índice) antes de serem contabilizados. Sem identidade
// resolvida, a dimensão 'auto' usa o IP do chamador.
app.use('/api/v1/admin/login', rateLimit({ name: 'admin-login', limit: 20, windowSeconds: 60, onError: 'closed', identity: 'ip' }))
app.use('/api/v1/admin/setup', rateLimit({ name: 'admin-setup', limit: 10, windowSeconds: 60, onError: 'closed', identity: 'ip' }))
app.use('/api/v1/auth/*', rateLimit({ name: 'auth', limit: 120, windowSeconds: 60 }))
app.use('/api/v1/db/*', rateLimit({ name: 'data-api', limit: 300, windowSeconds: 60 }))
app.use('/api/v1/functions/*', rateLimit({ name: 'functions', limit: 120, windowSeconds: 60 }))
app.use('/api/v1/realtime/*', rateLimit({ name: 'realtime', limit: 120, windowSeconds: 60 }))
app.use('/api/v1/storage/:bucket/upload', rateLimit({ name: 'storage-upload', limit: 60, windowSeconds: 60 }))
app.use('/api/v1/storage/:bucket/signed-url', rateLimit({ name: 'storage-signed-url', limit: 60, windowSeconds: 60 }))
// Downloads públicos/assinados e transformação de imagem também consomem CPU:
// sem limite, um bucket público vira amplificador de trabalho.
app.use('/api/v1/storage/:bucket/file/*', rateLimit({ name: 'storage-download', limit: 300, windowSeconds: 60 }))
app.use('/api/v1/webhooks/:id/test', rateLimit({ name: 'webhook-test', limit: 30, windowSeconds: 60 }))
app.use('/api/v1/mcp', rateLimit({ name: 'mcp', limit: 120, windowSeconds: 60 }))

app.use('/api/*', authContextMiddleware())

// A sessão D1 abre depois do rate limiter: o contador grava no primary e não pode
// fixar a sessão de leitura (read replication) do request no primary.
app.use('/api/*', d1SessionMiddleware())

// Auditoria de mutações administrativas (após identidade)
app.use('/api/v1/admin/*', auditMutations())
app.use('/api/v1/webhooks/*', auditMutations())
app.use('/api/v1/storage/*', auditMutations())

app.use('*', cachePrivacyMiddleware())

// 3. Health Checks
app.get('/health', (c) =>
  c.json({
    status: 'ok',
    service: 'Edgekit Platform Serverless Backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  }),
)
app.get('/api/v1/health', (c) =>
  c.json({
    status: 'ok',
    service: 'Edgekit Platform Serverless Backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  }),
)

// 4. OpenAPI Specification & Documentação Interativa via Scalar
// Documento gerado do registro declarativo em openapi/document.ts, reaproveitando
// os mesmos schemas Zod dos handlers (sem documentação duplicada à mão).
app.get('/openapi.json', (c) => c.json(buildOpenApiDocument()))

app.get('/docs', (c) => {
  return c.html(`
<!doctype html>
<html>
  <head>
    <title>Edgekit Platform API Reference</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23f97316' stroke-width='2'><path d='M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6'/></svg>" />
    <style>
      body { margin: 0; background: #09090b; }
    </style>
  </head>
  <body>
    <script id="api-reference" data-url="/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>
  `)
})

// 5. Montagem dos Módulos da API
app.route('/api/v1/auth', authRoutes)
app.route('/api/v1/db', dbRoutes)
app.route('/api/v1/storage', storageRoutes)
app.route('/api/v1/realtime', realtimeRoutes)
app.route('/api/v1/webhooks', webhookRoutes)
app.route('/api/v1/functions', functionsRoutes)
app.route('/api/v1/admin', adminRoutes)
app.route('/api/v1/mcp', mcpRoutes)

// 6. Tratamento de Erros e Rotas Não Encontradas
app.notFound((c) => {
  return c.json(
    {
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: `Rota não encontrada: ${c.req.method} ${c.req.path}`,
      },
    },
    404,
  )
})

app.onError(async (err, c) => {
  // Erros de domínio já carregam status/código públicos (ex.: ApiError de validação)
  if (err instanceof ApiError) {
    return c.json(
      { success: false, error: { code: err.code ?? 'BAD_REQUEST', message: err.message } },
      err.status as any,
    )
  }

  const safeMessage = await publicErrorMessage(err, 'Erro inesperado no servidor.', 'Erro não tratado')
  return c.json(
    {
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: safeMessage,
      },
    },
    500,
  )
})
