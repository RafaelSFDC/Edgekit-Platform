import { Hono, type Context } from 'hono'
import type { AppEnv } from '../types'
import { getBindings, type AppBindings } from '../env'
import { requireAdmin, requireAuth } from '../auth/middleware'
import { isNonProductionEnvironment } from '../errors'
import {
  listLocalFunctions,
  getLocalFunction,
  type FunctionAccess,
  type FunctionBinding,
} from '../../../../../functions/index'

export const functionsRoutes = new Hono<AppEnv>()

/** Mesma hierarquia de identidade usada pelo restante da API. */
function checkFunctionAccess(c: Context<AppEnv>, access: FunctionAccess): Response | null {
  if (access === 'public') return null

  const apiKey = c.get('apiKey')
  const isAdmin = Boolean(c.get('admin')) || apiKey?.type === 'service_role'
  const isAuthenticated = isAdmin || Boolean(c.get('user'))

  if (!isAuthenticated) {
    return c.json(
      {
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Autenticação necessária para acessar este recurso.' },
      },
      401,
    )
  }

  if (access === 'admin' && !isAdmin) {
    return c.json(
      {
        success: false,
        error: { code: 'FORBIDDEN', message: 'Função restrita a administradores da plataforma ou service_role_key.' },
      },
      403,
    )
  }

  return null
}

const FUNCTION_ENV_PASSTHROUGH = ['ENVIRONMENT', 'APP_NAME', 'APP_VERSION', 'APP_URL'] as const

/**
 * Entrega ao handler apenas o que ele declarou: valores públicos e os bindings
 * privilegiados listados em meta.bindings. Segredos nunca são repassados.
 */
export function buildFunctionEnv(bindings: AppBindings, allowed: FunctionBinding[] = []): Record<string, unknown> {
  const env: Record<string, unknown> = {}
  for (const key of FUNCTION_ENV_PASSTHROUGH) {
    if (bindings[key] !== undefined) env[key] = bindings[key]
  }
  if (allowed.includes('db')) env.DB = bindings.DB
  if (allowed.includes('storage')) env.STORAGE_BUCKET = bindings.STORAGE_BUCKET
  if (allowed.includes('realtime')) env.REALTIME = bindings.REALTIME
  return env
}

// 1. Lista de funções locais registradas na instância (Seção 11.1 e 15.7)
functionsRoutes.get('/', requireAuth(), async (c) => {
  const functions = listLocalFunctions()
  return c.json({
    success: true,
    data: functions,
  })
})

functionsRoutes.get('/list', requireAuth(), async (c) => {
  const functions = listLocalFunctions()
  return c.json({
    success: true,
    data: functions,
  })
})

// 2. Status e capacidades de funções (opt-in via ENABLE_FUNCTIONS)
functionsRoutes.get('/status', requireAuth(), async (c) => {
  const bindings = await getBindings()
  const isDynamicEnabled = bindings.ENABLE_FUNCTIONS === 'true'
  const localFunctions = listLocalFunctions()

  return c.json({
    success: true,
    data: {
      functionsEnabled: isDynamicEnabled,
      localFunctionsCount: localFunctions.length,
      localFunctions: localFunctions.map((f) => f.name),
      runtime: 'Cloudflare Workers (Edgekit Local Functions)',
      notice: !isDynamicEnabled
        ? 'Edge Functions estão desabilitadas por padrão no plano Free. Para habilitar em planos pagos da Cloudflare, defina ENABLE_FUNCTIONS=true no wrangler.jsonc.'
        : undefined,
    },
  })
})

// 3. Execução de Dynamic Worker (Opt-in com ENABLE_FUNCTIONS=true, restrito a admin/service_role)
functionsRoutes.all('/dynamic/:scriptName/*', requireAdmin(), async (c) => {
  const scriptName = c.req.param('scriptName')
  const bindings = await getBindings()

  const isEnabled = bindings.ENABLE_FUNCTIONS === 'true'
  const dispatcher = (bindings as any).DISPATCHER || (bindings as any).LOADER

  if (!isEnabled || !dispatcher) {
    return c.json(
      {
        success: false,
        error: {
          code: 'DYNAMIC_WORKERS_UNAVAILABLE',
          message:
            'Dynamic Workers requerem o plano Cloudflare Workers Paid. Funções locais sob functions/ estão ativas.',
          howToEnable:
            'Para habilitar Workers dinâmicos na Cloudflare, defina ENABLE_FUNCTIONS=true no wrangler.jsonc.',
        },
      },
      501,
    )
  }

  try {
    const worker = dispatcher.get(scriptName)
    const subResponse = await worker.fetch(c.req.raw)
    return subResponse
  } catch (err: any) {
    console.error(`[Edge Functions] Falha no Dynamic Worker "${scriptName}":`, err)
    const bindings = await getBindings()
    const exposeDetails = isNonProductionEnvironment(bindings.ENVIRONMENT)
    return c.json(
      {
        success: false,
        error: {
          code: 'DYNAMIC_WORKER_EXECUTION_ERROR',
          message: exposeDetails
            ? `Falha ao executar a Edge Function "${scriptName}": ${err.message}`
            : `Falha ao executar a Edge Function "${scriptName}".`,
        },
      },
      500,
    )
  }
})

// 4. Execução de Função Local padrão (Seção 11.1)
async function executeLocalFunction(c: Context<AppEnv>) {
  const functionName = c.req.param('functionName') ?? ''
  const localFn = getLocalFunction(functionName)

  // A checagem de acesso vem antes do 404 para não revelar a lista de funções a anônimos.
  const denied = checkFunctionAccess(c, localFn?.meta.access ?? 'authenticated')
  if (denied) return denied

  if (!localFn) {
    return c.json(
      {
        success: false,
        error: {
          code: 'FUNCTION_NOT_FOUND',
          message: `Função local "${functionName}" não encontrada no diretório functions/.`,
          availableFunctions: listLocalFunctions().map((f) => f.name),
        },
      },
      404,
    )
  }

  const allowedMethods = (localFn.meta.methods ?? []).map((method) => method.toUpperCase())
  const effectiveMethod = c.req.method === 'HEAD' ? 'GET' : c.req.method
  if (allowedMethods.length > 0 && !allowedMethods.includes(effectiveMethod)) {
    const allow = allowedMethods.includes('GET') ? [...allowedMethods, 'HEAD'] : allowedMethods
    c.header('Allow', allow.join(', '))
    return c.json(
      {
        success: false,
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: `Método ${c.req.method} não permitido para a função "${functionName}".`,
        },
      },
      405,
    )
  }

  const bindings = await getBindings()

  try {
    const reqUrl = c.req.url
      ? c.req.url.startsWith('http')
        ? c.req.url
        : `http://localhost${c.req.url}`
      : 'http://localhost'

    let requestBody: any = undefined
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      try {
        requestBody = await c.req.raw.clone().text()
      } catch {
        requestBody = undefined
      }
    }

    const request = new Request(reqUrl, {
      method: c.req.method,
      headers: c.req.raw?.headers || c.req.header(),
      body: requestBody,
    })

    let executionCtx: any = undefined
    try {
      executionCtx = c.executionCtx
    } catch {
      executionCtx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
      }
    }

    const functionEnv = buildFunctionEnv(bindings, localFn.meta.bindings)
    const response = await localFn.handler.fetch(request, functionEnv, executionCtx)
    return response
  } catch (err: any) {
    console.error(`[Edge Functions] Erro na função local "${functionName}":`, err)
    const exposeDetails = isNonProductionEnvironment(bindings.ENVIRONMENT)
    return c.json(
      {
        success: false,
        error: {
          code: 'FUNCTION_EXECUTION_ERROR',
          message: exposeDetails
            ? `Erro ao executar a função "${functionName}": ${err.message}`
            : `Erro ao executar a função "${functionName}".`,
        },
      },
      500,
    )
  }
}

functionsRoutes.all('/:functionName', executeLocalFunction)
functionsRoutes.all('/:functionName/*', executeLocalFunction)
