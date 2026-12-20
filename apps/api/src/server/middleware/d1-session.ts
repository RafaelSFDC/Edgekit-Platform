import type { MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AppEnv } from '../types'
import { getBindings } from '../env'
import { resolveD1SessionMode, runWithD1Session } from '../db/d1-session'

export const D1_BOOKMARK_COOKIE = 'ek_d1_bookmark'

/**
 * Estado do transporte de sessão por isolate. Uma sessão D1 pode pendurar para
 * sempre quando a requisição interna que roteia para réplicas é bloqueada
 * (ex.: flag global_fetch_strictly_public) sem devolver erro. Nesse caso,
 * latcheamos o isolate como "broken" e seguimos no binding direto.
 */
const SESSION_GUARD_KEY = Symbol.for('edgekit:d1-session-guard')
const SESSION_HANG_TIMEOUT_MS = 5_000

interface SessionGuardState {
  state: 'unknown' | 'healthy' | 'broken'
}

function getSessionGuard(): SessionGuardState {
  const globals = globalThis as Record<symbol, unknown>
  let guard = globals[SESSION_GUARD_KEY] as SessionGuardState | undefined
  if (!guard) {
    guard = { state: 'unknown' }
    globals[SESSION_GUARD_KEY] = guard
  }
  return guard
}

/** Verifica (uma vez por isolate) se o transporte de sessão responde. */
async function isSessionTransportHealthy(session: any): Promise<boolean> {
  const guard = getSessionGuard()
  if (guard.state === 'broken') return false
  if (guard.state === 'healthy') return true

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SESSION_HANG_TIMEOUT_MS)
    })
    const probe = Promise.resolve(session.prepare('SELECT 1').first()).then(() => 'ok' as const)
    const outcome = await Promise.race([probe, timeout])
    if (outcome === 'timeout') {
      // Só um timeout latcheia "broken" e nunca sobrescreve um latch concorrente.
      if (guard.state === 'unknown') guard.state = 'broken'
      console.error('[D1 Session] Transporte de sessão pendurado; usando o binding direto neste isolate.')
      return false
    }
    // Um probe concorrente pode ter latcheado "broken" enquanto este esperava.
    if ((guard.state as string) === 'broken') return false
    if (guard.state === 'unknown') guard.state = 'healthy'
    return true
  } catch {
    // Um erro não prova que o transporte está saudável: não latcheia e tenta de
    // novo no próximo request (fail-closed para ESTE request).
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Abre uma sessão D1 por request (quando o binding suporta), propaga a constraint
 * via AsyncLocalStorage para getDb() e devolve o bookmark ao cliente identificado.
 * Sem suporte (dev local/SQLite) ou com transporte pendurado, apenas segue adiante.
 */
export function d1SessionMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const bindings = await getBindings()
    const d1 = bindings.DB as any

    if (!d1?.withSession) {
      await next()
      return
    }

    const bookmark = getCookie(c, D1_BOOKMARK_COOKIE)
    const mode = resolveD1SessionMode(c.req.method, bookmark)
    const session = d1.withSession(mode)

    if (!(await isSessionTransportHealthy(session))) {
      await next()
      return
    }

    await runWithD1Session(
      { db: session, getBookmark: () => session.getBookmark?.() },
      async () => {
        await next()
      },
    )

    const isIdentified = Boolean(c.get('admin') || c.get('user') || c.get('apiKey'))
    const newBookmark = session.getBookmark?.()

    if (isIdentified && newBookmark) {
      setCookie(c, D1_BOOKMARK_COOKIE, newBookmark, {
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        secure: new URL(c.req.url).protocol === 'https:',
      })
    }
  }
}
