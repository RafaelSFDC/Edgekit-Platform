import { app } from './server/app'
import { RealtimeDurableObject } from './server/realtime/durable-object'
import {
  DEFAULT_RETENTION,
  pruneExpiredData,
  type RetentionPolicy,
} from './server/maintenance/retention'
import type { AppBindings } from './server/env'

export { RealtimeDurableObject }

/** Número não negativo de uma var de ambiente, com fallback. */
function retentionNumber(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Permite ajustar a retenção sem deploy de código:
 * AUDIT_LOG_RETENTION_DAYS, WEBHOOK_DELIVERY_RETENTION_DAYS, RATE_LIMIT_RETENTION_HOURS.
 */
function retentionPolicyFromEnv(env: AppBindings): RetentionPolicy {
  return {
    auditLogDays: retentionNumber(env.AUDIT_LOG_RETENTION_DAYS, DEFAULT_RETENTION.auditLogDays),
    webhookDeliveryDays: retentionNumber(
      env.WEBHOOK_DELIVERY_RETENTION_DAYS,
      DEFAULT_RETENTION.webhookDeliveryDays,
    ),
    rateLimitHours: retentionNumber(env.RATE_LIMIT_RETENTION_HOURS, DEFAULT_RETENTION.rateLimitHours),
  }
}

export default {
  /**
   * Cron Trigger (ver `triggers.crons` em wrangler.jsonc): poda dados
   * operacionais expirados (auditoria, entregas de webhook, rate limits,
   * sessões e verificações vencidas).
   */
  async scheduled(
    _controller: ScheduledController,
    env: AppBindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      pruneExpiredData(retentionPolicyFromEnv(env))
        .then((result) => console.log('[Retention] Poda concluída:', result))
        .catch((err) => console.error('[Retention] Falha na poda:', err)),
    )
  },

  async fetch(
    request: Request,
    env: AppBindings,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url)

    // 1. Rotas de API, Documentação e WebSocket vão diretamente para o Hono
    if (
      url.pathname.startsWith('/api') ||
      url.pathname.startsWith('/docs') ||
      url.pathname === '/openapi.json' ||
      url.pathname === '/health'
    ) {
      return app.fetch(request, env as any, ctx)
    }

    // 2. Em produção na Cloudflare com Static Assets: entrega a SPA do Admin Dashboard
    if (env.ASSETS) {
      const assetResponse = await (env.ASSETS as any).fetch(request as any)
      if (assetResponse.status !== 404) {
        return assetResponse as any
      }
      // Se não encontrou o arquivo exato (ex: rota /admin/database da SPA), serve o index.html da SPA
      const indexRequest = new Request(new URL('/index.html', request.url), request as any)
      return (env.ASSETS as any).fetch(indexRequest) as any
    }

    // 3. Fallback: processa pelo Hono
    return app.fetch(request, env as any, ctx) as any
  },
}
