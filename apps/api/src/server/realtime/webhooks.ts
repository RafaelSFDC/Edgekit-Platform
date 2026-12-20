import { eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { getDb } from '../db'
import { ekWebhookDeliveries, ekWebhooks } from '../db/schema'
import { timingSafeEqualString } from '../auth/timing'
import { EgressBlockedError, safeFetch } from '../security/egress'

export interface WebhookPayload<T = any> {
  id: string
  event: string
  timestamp: number
  data: T
}

/**
 * Calcula assinatura HMAC-SHA256 para autenticação segura de webhooks
 */
export async function computeWebhookSignature(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(payload))
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Valida assinatura HMAC-SHA256 recebida no webhook
 */
export async function verifyWebhookSignature(
  secret: string,
  payload: string,
  expectedSignature: string,
): Promise<boolean> {
  const cleanSig = expectedSignature.startsWith('sha256=')
    ? expectedSignature.slice(7)
    : expectedSignature
  const computed = await computeWebhookSignature(secret, payload)
  return timingSafeEqualString(computed, cleanSig)
}

/**
 * Casa um evento emitido (`db:<table>:<event>`) com a lista assinada no webhook.
 * Formas aceitas (case-insensitive): `*`, `db:<table>:<event>`, `<table>.<event>`,
 * `<table>.*` e `<EVENT>` (qualquer tabela).
 */
export function webhookMatchesEvent(
  subscribed: string[],
  event: string,
  table?: string,
): boolean {
  if (!Array.isArray(subscribed) || subscribed.length === 0) return false

  const normalized = subscribed
    .map((entry) => String(entry).trim().toLowerCase())
    .filter(Boolean)

  if (normalized.includes('*')) return true

  const eventLower = event.trim().toLowerCase()
  const parts = eventLower.split(':')
  const eventTable = (table || (parts[0] === 'db' ? parts[1] : '')).toLowerCase()
  const eventAction = parts[parts.length - 1]

  return normalized.some((entry) => {
    if (entry === eventLower) return true
    if (entry === eventAction) return true
    if (eventTable && entry === `${eventTable}.${eventAction}`) return true
    if (eventTable && entry === `${eventTable}.*`) return true
    return false
  })
}

/** Carrega uma vez os webhooks ativos (reutilizável em lotes de eventos). */
export async function loadActiveWebhooks() {
  const db = await getDb()
  return db
    .select()
    .from(ekWebhooks)
    .where(eq(ekWebhooks.enabled, true))
    .all()
}

/**
 * Despacha eventos para os webhooks ativos correspondentes.
 * Entrega com egress seguro (SSRF-safe), retries (5xx/429/erro de rede) quando
 * há executionCtx e registra cada entrega em _ek_webhook_deliveries.
 */
export async function dispatchWebhooks(
  event: string,
  data: any,
  options?: {
    executionCtx?: { waitUntil: (p: Promise<any>) => void }
    table?: string
    /** Lista já carregada (evita uma varredura por evento em lotes). */
    activeWebhooks?: Awaited<ReturnType<typeof loadActiveWebhooks>>
  },
): Promise<Array<{ webhookId: string; success: boolean; statusCode?: number; error?: string }>> {
  try {
    const db = await getDb()
    const activeWebhooks = options?.activeWebhooks ?? (await loadActiveWebhooks())

    if (activeWebhooks.length === 0) return []

    const eventId = nanoid()
    const timestamp = Date.now()
    const payloadObject: WebhookPayload = {
      id: eventId,
      event,
      timestamp,
      data,
    }
    const payloadString = JSON.stringify(payloadObject)

    // Retries só em background (waitUntil); síncrono mantém uma única tentativa.
    const retryDelaysMs = options?.executionCtx?.waitUntil ? [250, 750] : []

    const deliveryPromises = activeWebhooks.map(async (wh) => {
      const startedAt = Date.now()
      let attempts = 0
      let statusCode: number | undefined
      let lastError: string | undefined
      let matched = false

      try {
        const parsedEvents: string[] = JSON.parse(wh.events || '["*"]')
        matched = webhookMatchesEvent(parsedEvents, event, options?.table)
      } catch {
        matched = false
      }

      if (!matched) {
        return { webhookId: wh.id, success: false, error: 'Event not matched' }
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'Edgekit-Platform-Webhooks/1.0',
        'X-Edgekit-Event': event,
        'X-Edgekit-Delivery-Id': eventId,
        'X-Edgekit-Timestamp': String(timestamp),
      }

      if (wh.secret) {
        const signature = await computeWebhookSignature(wh.secret, payloadString)
        headers['X-Edgekit-Signature'] = `sha256=${signature}`
      }

      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        attempts++
        try {
          const res = await safeFetch(wh.url, {
            method: 'POST',
            headers,
            body: payloadString,
            timeoutMs: 6000,
            maxResponseBytes: 0,
          })

          statusCode = res.status
          if (res.ok) {
            lastError = undefined
            break
          }

          lastError = `HTTP ${res.status}: ${res.statusText}`
          // 4xx (exceto 429) não são retentáveis
          if (res.status < 500 && res.status !== 429) break
        } catch (err: any) {
          statusCode = undefined
          lastError =
            err instanceof EgressBlockedError
              ? `Bloqueado: ${err.message}`
              : err.message || 'Falha de conexão com destino'

          if (err instanceof EgressBlockedError) break
        }

        if (attempt < retryDelaysMs.length) {
          await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]))
        }
      }

      const durationMs = Date.now() - startedAt

      try {
        await db.insert(ekWebhookDeliveries).values({
          id: nanoid(),
          webhookId: wh.id,
          event,
          deliveryId: eventId,
          url: wh.url,
          statusCode: statusCode ?? null,
          success: !lastError && statusCode !== undefined && statusCode < 400,
          attempts,
          durationMs,
          error: lastError ?? null,
          createdAt: new Date(),
        })
      } catch (logError) {
        console.warn('[Webhook] Falha ao registrar entrega:', logError)
      }

      return { webhookId: wh.id, success: !lastError, statusCode, error: lastError }
    })

    if (options?.executionCtx?.waitUntil) {
      options.executionCtx.waitUntil(Promise.allSettled(deliveryPromises))
      return []
    }

    return await Promise.all(deliveryPromises)
  } catch (err) {
    console.warn('[dispatchWebhooks Error]:', err)
    return []
  }
}
