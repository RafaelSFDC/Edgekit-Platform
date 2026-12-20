import type { Context, MiddlewareHandler } from 'hono'
import { sql } from 'drizzle-orm'
import type { AppEnv } from '../types'
import { getDb } from '../db'
import { ekRateLimits } from '../db/schema'
import { getClientIp } from '../auth/security'

export interface RateLimitOptions {
  /** Nome do limiter; compõe a chave junto com a identidade. */
  name: string
  /** Máximo de requisições por janela. */
  limit: number
  /** Tamanho da janela em segundos. */
  windowSeconds: number
  /**
   * Comportamento quando o armazenamento do limiter falha:
   * - 'open' (padrão): segue a requisição (defense-in-depth).
   * - 'closed': responde 503 (rotas de brute-force como login/setup).
   */
  onError?: 'open' | 'closed'
  /**
   * Dimensão de identidade:
   * - 'auto' (padrão): admin > usuário > chave não-anon > IP. Os limiters rodam
   *   ANTES do contexto de identidade (proteção contra credencial forjada), então
   *   na prática 'auto' resolve para IP; identidade por usuário/chave só existiria
   *   se um limiter fosse registrado depois do `authContextMiddleware`.
   * - 'ip': sempre por IP (login/setup, onde sessões são baratas de criar).
   */
  identity?: 'auto' | 'ip'
}

/** Janela máxima retida antes da limpeza oportunista. */
const RETENTION_MS = 24 * 60 * 60 * 1000

/**
 * Identidade do chamador para rate limiting: admin > usuário > chave de API
 * (somente chaves privileged; a anon key é pública e compartilhada) > IP.
 */
function getRateLimitIdentity(c: Context<AppEnv>, mode: 'auto' | 'ip'): string {
  if (mode === 'ip') return `ip:${getClientIp(c)}`

  const admin = c.get('admin')
  if (admin) return `admin:${admin.id}`

  const user = c.get('user')
  if (user) return `user:${user.id}`

  const apiKey = c.get('apiKey')
  if (apiKey && apiKey.type !== 'anon') return `key:${apiKey.id}`

  return `ip:${getClientIp(c)}`
}

/**
 * Rate limiting por janela fixa, persistido em D1/SQLite (uma linha por chave).
 * O incremento é um único UPSERT atômico com RETURNING; instâncias concorrentes
 * não se sobrescrevem. A limpeza remove janelas antigas (retenção global de 24h).
 */
export function rateLimit(options: RateLimitOptions): MiddlewareHandler<AppEnv> {
  const windowMs = Math.max(1, options.windowSeconds) * 1000

  return async (c, next) => {
    const windowStart = Math.floor(Date.now() / windowMs) * windowMs
    const key = `${options.name}:${getRateLimitIdentity(c, options.identity ?? 'auto')}`

    let count: number | null = null
    try {
      const db = await getDb()

      const upserted = await db
        .insert(ekRateLimits)
        .values({ key, windowStart, count: 1 })
        .onConflictDoUpdate({
          target: ekRateLimits.key,
          set: {
            count: sql`CASE WHEN ${ekRateLimits.windowStart} = ${windowStart} THEN ${ekRateLimits.count} + 1 ELSE 1 END`,
            windowStart: sql`${windowStart}`,
          },
          // Depois do primeiro 429 a linha para de ser escrita: tráfego bloqueado
          // não deve consumir o recurso escasso (writes do D1).
          where: sql`${ekRateLimits.windowStart} <> ${windowStart} OR ${ekRateLimits.count} <= ${options.limit}`,
        })
        .returning({ count: ekRateLimits.count })

      count = upserted[0]?.count ?? null

      if (count === null) {
        // Fallback para runtimes sem RETURNING (o incremento já é atômico)
        const row = await db
          .select({ count: ekRateLimits.count })
          .from(ekRateLimits)
          .where(sql`${ekRateLimits.key} = ${key}`)
          .get()
        count = row?.count ?? null
      }

      // Limpeza oportunista de janelas antigas (baixa frequência, retenção global)
      if (Math.random() < 0.01) {
        try {
          await db
            .delete(ekRateLimits)
            .where(sql`${ekRateLimits.windowStart} < ${Date.now() - RETENTION_MS}`)
        } catch {
          // Limpeza é best-effort
        }
      }
    } catch (err) {
      console.error('[RateLimit] Falha ao contabilizar requisição:', err)
      if (options.onError === 'closed') {
        return c.json(
          {
            success: false,
            error: {
              code: 'RATE_LIMIT_UNAVAILABLE',
              message: 'Proteção contra abuso temporariamente indisponível. Tente novamente.',
            },
          },
          503,
        )
      }
      await next()
      return
    }

    // Sem contagem confiável, não bloqueia em rotas fail-open
    if (count !== null && count > options.limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - Date.now()) / 1000))
      c.header('Retry-After', String(retryAfterSeconds))
      return c.json(
        {
          success: false,
          error: {
            code: 'RATE_LIMITED',
            message: `Muitas requisições. Tente novamente em ${retryAfterSeconds}s.`,
          },
        },
        429,
      )
    }

    await next()
  }
}
