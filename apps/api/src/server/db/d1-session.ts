import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Contexto por request da D1 Sessions API.
 * Em D1 (com réplicas), uma sessão permite read-your-writes: o bookmark retornado
 * por uma escrita pode ser enviado de volta e usado em leituras posteriores.
 */
export interface D1SessionLike {
  db: any
  getBookmark: () => string | null | undefined
}

const sessionStorage = new AsyncLocalStorage<D1SessionLike>()

export function runWithD1Session<T>(session: D1SessionLike, fn: () => T): T {
  return sessionStorage.run(session, fn)
}

export function getD1Session(): D1SessionLike | undefined {
  return sessionStorage.getStore()
}

/** Formato opaco esperado de um bookmark D1 (hex separado por hífens). */
const BOOKMARK_PATTERN = /^[0-9a-f]{1,16}(-[0-9a-f]{1,16}){1,7}$/i

/**
 * Escolhe a constraint da sessão por request:
 * - Mutações: 'first-primary' (nunca escreve em réplica).
 * - Leituras com bookmark do cliente: o próprio bookmark (consistência).
 * - Leituras anônimas/sem bookmark: 'first-unconstrained' (réplica mais próxima).
 */
export function resolveD1SessionMode(method: string, bookmark?: string | null): string {
  const normalized = method.toUpperCase()
  const isRead = normalized === 'GET' || normalized === 'HEAD' || normalized === 'OPTIONS'

  if (!isRead) return 'first-primary'
  if (bookmark && BOOKMARK_PATTERN.test(bookmark)) return bookmark
  return 'first-unconstrained'
}
