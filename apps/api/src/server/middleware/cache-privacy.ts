import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../types'
import { getRequestCaller } from '../auth/caller'

const PRIVATE_PATH_PREFIXES = ['/api/v1/admin', '/api/v1/auth']

/** Headers que permitem a caches compartilhados (CDN) guardar a resposta. */
const SHARED_CACHE_HEADERS = [
  'CDN-Cache-Control',
  'Cloudflare-CDN-Cache-Control',
  'Surrogate-Control',
]

/**
 * Política de cache central "só aperta": respostas que dependem de identidade,
 * carregam cookies ou vêm de rotas administrativas/de autenticação nunca podem
 * ser cacheadas por CDN. Respostas públicas (ex: download de bucket público)
 * mantêm o Cache-Control definido pela rota.
 *
 * A resposta é clonada antes de mutar os headers: respostas de subrequest
 * (Durable Objects, fetch de funções) têm headers imutáveis.
 */
export function cachePrivacyMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next()

    // Upgrades de WebSocket (101) não possuem corpo e não devem ser clonados.
    if (c.res.status === 101) {
      return
    }

    const path = c.req.path
    const isPrivatePath = PRIVATE_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))
    const hasSetCookie = c.res.headers.has('Set-Cookie')
    const isAuthenticated = getRequestCaller(c).isAuthenticated

    if (!isPrivatePath && !hasSetCookie && !isAuthenticated) {
      return
    }

    // Usa a API do Context (c.header) em vez de mutar c.res.headers: ela clona
    // respostas com headers imutáveis (subrequests/DO) e evita o merge que o
    // setter c.res faz com os headers antigos.
    const varyParts = new Set(['Cookie', 'Authorization', 'apikey'])
    const existingVary = c.res.headers.get('Vary')
    if (existingVary) {
      for (const part of existingVary.split(',')) {
        if (part.trim()) varyParts.add(part.trim())
      }
    }

    for (const header of SHARED_CACHE_HEADERS) {
      c.header(header, undefined)
    }
    c.header('Cache-Control', 'private, no-store')
    c.header('Vary', Array.from(varyParts).join(', '))
  }
}
