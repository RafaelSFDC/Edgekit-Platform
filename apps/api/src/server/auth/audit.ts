import type { Context, MiddlewareHandler } from 'hono'
import { nanoid } from 'nanoid'
import type { AppEnv } from '../types'
import { getDb } from '../db'
import { ekAuditLogs } from '../db/schema'
import { getClientIp } from './security'

export interface AuditEvent {
  action: string
  entity: string
  entityId?: string | null
  details?: unknown
  /** Sobrescreve o ator derivado do contexto (ex: setup/login antes de haver admin no contexto). */
  actor?: { type: 'admin' | 'user' | 'service' | 'system'; id?: string | null }
}

/** Rotas com eventos de auth registrados explicitamente (evita duplicação no middleware). */
const EXPLICIT_PATHS = new Set([
  '/api/v1/admin/login',
  '/api/v1/admin/logout',
  '/api/v1/admin/setup',
  '/api/v1/admin/sql',
])

/**
 * Registra um evento em _ek_audit_logs. Best-effort: falhas de auditoria nunca
 * derrubam a requisição, apenas são logadas.
 */
export async function recordAudit(c: Context<AppEnv>, event: AuditEvent): Promise<void> {
  try {
    const db = await getDb()
    const admin = c.get('admin')
    const user = c.get('user')
    const apiKey = c.get('apiKey')

    let actorType: 'admin' | 'user' | 'service' | 'system' = 'system'
    let actorId: string | null = null

    if (event.actor) {
      actorType = event.actor.type
      actorId = event.actor.id ?? null
    } else if (admin) {
      actorType = 'admin'
      actorId = admin.id
    } else if (apiKey?.type === 'service_role') {
      actorType = 'service'
      actorId = apiKey.id
    } else if (user) {
      actorType = 'user'
      actorId = user.id
    }

    await db.insert(ekAuditLogs).values({
      id: nanoid(),
      action: event.action,
      entity: event.entity,
      entityId: event.entityId ?? null,
      actorType,
      actorId,
      details: event.details === undefined ? null : JSON.stringify(event.details),
      ipAddress: getClientIp(c),
      createdAt: new Date(),
    })
  } catch (err) {
    console.error('[Audit] Falha ao registrar evento:', err)
  }
}

/**
 * Middleware que audita mutações (POST/PUT/PATCH/DELETE) nas rotas onde é montado.
 * Requisições anônimas malsucedidas não geram ruído; tentativas de atores
 * autenticados (mesmo negadas) são registradas.
 */
export function auditMutations(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next()

    const method = c.req.method
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
    if (EXPLICIT_PATHS.has(c.req.path)) return

    const status = c.res.status
    // Apenas identidades reais contam como ator: a anon key é pública.
    const hasActor = Boolean(
      c.get('admin') || c.get('user') || c.get('apiKey')?.type === 'service_role',
    )
    if (status >= 400 && !hasActor) return

    await recordAudit(c, {
      action: `${method} ${c.req.path}`,
      entity: 'http',
      details: { status },
    })
  }
}
