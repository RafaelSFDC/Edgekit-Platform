import type { Context } from 'hono'
import type { AppEnv } from '../types'
import { getBindings } from '../env'
import { dispatchWebhooks } from '../realtime/webhooks'

/** Emite um evento de mudança de dados para realtime (Durable Object) e webhooks. */
export async function broadcastDatabaseEvent(
  c: Context<AppEnv>,
  table: string,
  event: 'INSERT' | 'UPDATE' | 'DELETE',
  data: any,
) {
  try {
    const bindings = await getBindings()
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

    // 1. Emissão para Durable Object WebSocket
    if (bindings.REALTIME) {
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
    }

    // 2. Disparo de Webhooks HTTP com assinatura HMAC-SHA256
    await dispatchWebhooks(`db:${table}:${event.toLowerCase()}`, data, {
      executionCtx: c.executionCtx,
      table,
    })
  } catch (err) {
    console.warn('[Realtime CDC / Webhook Warning]:', err)
  }
}
