import hello, { meta as helloMeta } from './hello/index'
import healthCheck, { meta as healthCheckMeta } from './health-check/index'

export type FunctionAccess = 'public' | 'authenticated' | 'admin'

/**
 * Recursos privilegiados que uma função pode declarar em `meta.bindings`.
 * Nada além do que estiver declarado é entregue ao handler.
 */
export type FunctionBinding = 'db' | 'storage' | 'realtime'

export interface LocalEdgeFunction {
  meta: {
    name: string
    description: string
    methods: string[]
    endpoint: string
    /** Nível de acesso exigido. Padrão: 'authenticated'. */
    access?: FunctionAccess
    /** Bindings privilegiados liberados para o handler. Padrão: nenhum. */
    bindings?: FunctionBinding[]
  }
  handler: {
    fetch: (request: Request, env: any, ctx: any) => Promise<Response> | Response
  }
}

export const localFunctionsRegistry: Record<string, LocalEdgeFunction> = {
  hello: {
    meta: helloMeta,
    handler: hello,
  },
  'health-check': {
    meta: healthCheckMeta,
    handler: healthCheck,
  },
}

export function listLocalFunctions() {
  return Object.values(localFunctionsRegistry).map((fn) => fn.meta)
}

export function getLocalFunction(name: string) {
  return Object.hasOwn(localFunctionsRegistry, name) ? localFunctionsRegistry[name] : null
}
