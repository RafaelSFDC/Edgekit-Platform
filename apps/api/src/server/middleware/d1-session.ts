import type { MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AppEnv } from '../types'
import { getBindings } from '../env'
import { resolveD1SessionMode, runWithD1Session } from '../db/d1-session'

export const D1_BOOKMARK_COOKIE = 'ek_d1_bookmark'

/**
 * Abre uma sessão D1 por request (quando o binding suporta), propaga a constraint
 * via AsyncLocalStorage para getDb() e devolve o bookmark ao cliente identificado.
 * Sem suporte (dev local/SQLite), apenas segue adiante.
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
