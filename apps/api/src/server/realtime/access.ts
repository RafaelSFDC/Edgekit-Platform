/**
 * Autorização de canais realtime.
 *
 * Canais arbitrários continuam abertos a qualquer chamador autenticado (é o uso
 * normal do produto: salas de chat, colaboração). Dois namespaces são privados
 * por convenção e nunca devem ser acessíveis por terceiros:
 *
 * - `user:<id>`  → somente o próprio usuário (ou admin/service_role)
 * - `org:<id>`   → somente quem tem essa organização ativa na sessão
 *
 * Canais de sistema (`_ek_*`) e de CDC (`db:*`) continuam restritos a admins.
 * A mesma função é usada pelo Worker (handshake, broadcast, presença) e pelo
 * Durable Object (subscribe/broadcast), para que a regra não divirja.
 */
export interface ChannelIdentity {
  userId?: string
  userName?: string
  isAdmin?: boolean
  activeOrganizationId?: string
}

export interface ChannelAccessDecision {
  allowed: boolean
  code?: string
  message?: string
}

const USER_CHANNEL_PREFIX = 'user:'
const ORG_CHANNEL_PREFIX = 'org:'

/** Parâmetros de identidade que o Durable Object lê no handshake. */
const IDENTITY_QUERY_PARAMS = ['userId', 'userName', 'isAdmin', 'activeOrganizationId'] as const

/**
 * Escreve a identidade VERIFICADA no handshake do Durable Object, descartando
 * qualquer valor enviado pelo cliente. Sem isso, um usuário sem organização
 * poderia conectar com `?activeOrganizationId=org_vitima` e passar na
 * autorização de canais `org:<id>`.
 */
export function applyRealtimeIdentityParams(target: URL, identity: ChannelIdentity): void {
  for (const key of IDENTITY_QUERY_PARAMS) {
    target.searchParams.delete(key)
  }
  target.searchParams.set('isAdmin', identity.isAdmin ? 'true' : 'false')
  if (identity.activeOrganizationId) {
    target.searchParams.set('activeOrganizationId', identity.activeOrganizationId)
  }
}

export function authorizeChannelAccess(
  channel: string,
  identity: ChannelIdentity,
): ChannelAccessDecision {
  const clean = channel.trim()
  if (!clean) {
    return { allowed: false, code: 'INVALID_CHANNEL', message: 'Canal inválido.' }
  }

  if (clean.startsWith('_ek_') || clean.startsWith('db:')) {
    return identity.isAdmin
      ? { allowed: true }
      : {
          allowed: false,
          code: 'FORBIDDEN_CHANNEL',
          message:
            'Acesso a canais internos do sistema (_ek_*) ou CDC (db:*) é restrito a administradores e service_role.',
        }
  }

  if (clean.startsWith(USER_CHANNEL_PREFIX)) {
    const target = clean.slice(USER_CHANNEL_PREFIX.length)
    if (identity.isAdmin) return { allowed: true }
    if (!target || !identity.userId || identity.userId !== target) {
      return {
        allowed: false,
        code: 'FORBIDDEN_CHANNEL',
        message: 'Canais pessoais (user:<id>) são restritos ao próprio usuário.',
      }
    }
    return { allowed: true }
  }

  if (clean.startsWith(ORG_CHANNEL_PREFIX)) {
    const target = clean.slice(ORG_CHANNEL_PREFIX.length)
    if (identity.isAdmin) return { allowed: true }
    if (!target || !identity.activeOrganizationId || identity.activeOrganizationId !== target) {
      return {
        allowed: false,
        code: 'FORBIDDEN_CHANNEL',
        message: 'Canais de organização (org:<id>) são restritos à organização ativa da sessão.',
      }
    }
    return { allowed: true }
  }

  return { allowed: true }
}
