import type { Context } from 'hono'
import type { AppEnv } from '../types'
import { getBindings } from '../env'
import { dispatchWebhooks, loadActiveWebhooks } from '../realtime/webhooks'

/** Emite um evento de mudança de dados para realtime (Durable Object) e webhooks. */
export async function broadcastDatabaseEvent(
  c: Context<AppEnv>,
  table: string,
  event: 'INSERT' | 'UPDATE' | 'DELETE',
  data: any,
) {
  await broadcastDatabaseEvents(c, table, event, [data])
}

/**
 * Versão em lote: carrega os webhooks ativos UMA vez e emite um evento por item.
 * Evita N varreduras da tabela de webhooks em inserções múltiplas.
 */
export async function broadcastDatabaseEvents(
  c: Context<AppEnv>,
  table: string,
  event: 'INSERT' | 'UPDATE' | 'DELETE',
  items: any[],
) {
  if (items.length === 0) return

  // 1. Realtime primeiro e isolado: uma falha de webhook não pode suprimir o WebSocket.
  try {
    const bindings = await getBindings()

    for (const data of items) {
      try {
        const message = {
          id: crypto.randomUUID(),
          channel: `db:${table}`,
          event,
          payload: {
            table,
            event,
            data,
            timestamp: Date.now(),
          },
          timestamp: Date.now(),
        }

        if (!bindings.REALTIME) continue

        const stub = bindings.REALTIME.getByName('realtime_hub')
        const broadcastReq = new Request('http://internal/broadcast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(message),
        })

        if (c.executionCtx?.waitUntil) {
          c.executionCtx.waitUntil((stub as any).fetch(broadcastReq))
        } else {
          await (stub as any).fetch(broadcastReq).catch(() => {})
        }
      } catch (itemErr) {
        console.warn('[Realtime CDC Warning]:', itemErr)
      }
    }
  } catch (err) {
    console.warn('[Realtime CDC Warning]:', err)
  }

  // 2. Webhooks HTTP com assinatura HMAC-SHA256, carregados UMA vez por lote.
  try {
    const activeWebhooks = await loadActiveWebhooks().catch(() => undefined)
    for (const data of items) {
      await dispatchWebhooks(`db:${table}:${event.toLowerCase()}`, data, {
        executionCtx: c.executionCtx,
        table,
        ...(activeWebhooks ? { activeWebhooks } : {}),
      })
    }
  } catch (err) {
    console.warn('[Webhook Warning]:', err)
  }
}
