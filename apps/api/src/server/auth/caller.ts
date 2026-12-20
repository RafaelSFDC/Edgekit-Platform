import type { Context } from 'hono'
import type { AppEnv } from '../types'

/**
 * Identidade do chamador derivada apenas do contexto de autenticação já resolvido
 * (cookie de admin, chave de API ou sessão Better Auth). Centralizada em auth/ para
 * que nenhuma rota compare roles inline.
 */
export interface RequestCaller {
  isPrivileged: boolean
  isAuthenticated: boolean
  userId: string | null
}

export function getRequestCaller(c: Context<AppEnv>): RequestCaller {
  const admin = c.get('admin')
  const user = c.get('user')
  const role = c.get('role')

  return {
    isPrivileged: Boolean(admin) || role === 'service_role',
    isAuthenticated: Boolean(admin) || Boolean(user) || role === 'service_role',
    userId: user?.id ?? admin?.id ?? null,
  }
}
