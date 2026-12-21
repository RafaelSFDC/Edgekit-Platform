import { Hono } from 'hono'
import { desc, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { AppEnv } from '../types'
import { getDb } from '../db'
import { ekWebhookDeliveries, ekWebhooks } from '../db/schema'
import { requireAdminRole } from '../auth/middleware'
import { computeWebhookSignature, type WebhookPayload } from '../realtime/webhooks'
import { EgressBlockedError, safeFetch } from '../security/egress'
import { CreateWebhookSchema, UpdateWebhookSchema } from '../schemas'
import { publicErrorMessage } from '../errors'

export const webhookRoutes = new Hono<AppEnv>()

/** Nunca devolve o segredo do webhook nas leituras (só o flag de configuração). */
function redactWebhookSecret<T extends { secret?: string | null }>(webhook: T) {
  const { secret, ...rest } = webhook
  return { ...rest, secretConfigured: Boolean(secret) }
}

// Todos os endpoints de webhook exigem permissão administrativa / service role
webhookRoutes.use('*', requireAdminRole('developer'))

// 1. Listar webhooks cadastrados
webhookRoutes.get('/', async (c) => {
  const db = await getDb()
  const webhooks = await db.select().from(ekWebhooks).all()
  return c.json({ success: true, data: webhooks.map(redactWebhookSecret) })
})

// 2. Criar novo webhook
webhookRoutes.post('/', requireAdminRole('admin'), async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const parsed = CreateWebhookSchema.safeParse(body)
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: parsed.error.errors[0]?.message || 'Dados inválidos para criação do webhook.',
        },
      },
      400,
    )
  }

  const { name, url, events, secret, enabled } = parsed.data
  const db = await getDb()
  const now = new Date()
  const id = nanoid()
  const generatedSecret = secret || `whsec_${nanoid(24)}`

  const newWebhook = {
    id,
    name,
    url,
    events: JSON.stringify(events && events.length > 0 ? events : ['*']),
    secret: generatedSecret,
    enabled: enabled !== undefined ? enabled : true,
    createdAt: now,
    updatedAt: now,
  }

  await db.insert(ekWebhooks).values(newWebhook)
  // O segredo é exibido apenas uma vez, na criação (como as API keys).
  return c.json({ success: true, data: newWebhook }, 201)
})

// 3. Obter webhook por ID
webhookRoutes.get('/:id', async (c) => {
  const id = c.req.param('id')
  const db = await getDb()
  const webhook = await db.select().from(ekWebhooks).where(eq(ekWebhooks.id, id)).get()

  if (!webhook) {
    return c.json({ success: false, error: { message: 'Webhook não encontrado.' } }, 404)
  }

  return c.json({ success: true, data: redactWebhookSecret(webhook) })
})

// 3b. Histórico de entregas do webhook (antes só existia gravação)
webhookRoutes.get('/:id/deliveries', async (c) => {
  const id = c.req.param('id')
  // Number() aceita frações e Infinity: normaliza antes de usar no SQL.
  const rawLimit = Number(c.req.query('limit'))
  const rawOffset = Number(c.req.query('offset'))
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0

  const db = await getDb()
  const webhook = await db.select({ id: ekWebhooks.id }).from(ekWebhooks).where(eq(ekWebhooks.id, id)).get()
  if (!webhook) {
    return c.json({ success: false, error: { message: 'Webhook não encontrado.' } }, 404)
  }

  const deliveries = await db
    .select()
    .from(ekWebhookDeliveries)
    .where(eq(ekWebhookDeliveries.webhookId, id))
    .orderBy(desc(ekWebhookDeliveries.createdAt), desc(ekWebhookDeliveries.id))
    .limit(limit)
    .offset(offset)
    .all()

  return c.json({ success: true, data: { deliveries, limit, offset } })
})

// 4. Atualizar webhook
webhookRoutes.put('/:id', requireAdminRole('admin'), async (c) => {
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({}))
  const parsed = UpdateWebhookSchema.safeParse(body)
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: parsed.error.errors[0]?.message || 'Dados inválidos para atualização do webhook.',
        },
      },
      400,
    )
  }

  const db = await getDb()
  const existing = await db.select().from(ekWebhooks).where(eq(ekWebhooks.id, id)).get()
  if (!existing) {
    return c.json({ success: false, error: { message: 'Webhook não encontrado.' } }, 404)
  }

  const data = parsed.data
  const updated = {
    name: data.name ?? existing.name,
    url: data.url ?? existing.url,
    events: data.events ? JSON.stringify(data.events) : existing.events,
    secret: data.secret !== undefined ? data.secret : existing.secret,
    enabled: data.enabled !== undefined ? data.enabled : existing.enabled,
    updatedAt: new Date(),
  }

  await db.update(ekWebhooks).set(updated).where(eq(ekWebhooks.id, id))
  return c.json({ success: true, data: redactWebhookSecret({ ...existing, ...updated }) })
})

// 5. Excluir webhook
webhookRoutes.delete('/:id', requireAdminRole('admin'), async (c) => {
  const id = c.req.param('id')
  const db = await getDb()

  await db.delete(ekWebhooks).where(eq(ekWebhooks.id, id))
  // Sem FK/cascade: o histórico ficaria inacessível (endpoint responde 404).
  await db.delete(ekWebhookDeliveries).where(eq(ekWebhookDeliveries.webhookId, id))
  return c.json({ success: true, message: 'Webhook excluído com sucesso.' })
})

// 6. Testar disparo do webhook (Ping Test)
webhookRoutes.post('/:id/test', requireAdminRole('admin'), async (c) => {
  const id = c.req.param('id')
  const db = await getDb()
  const webhook = await db.select().from(ekWebhooks).where(eq(ekWebhooks.id, id)).get()

  if (!webhook) {
    return c.json({ success: false, error: { message: 'Webhook não encontrado.' } }, 404)
  }

  const eventId = nanoid()
  const timestamp = Date.now()
  const testPayload: WebhookPayload = {
    id: eventId,
    event: 'test.ping',
    timestamp,
    data: {
      message: 'Ping de teste emitido pelo Edgekit Platform',
      webhookId: webhook.id,
      webhookName: webhook.name,
    },
  }

  const payloadString = JSON.stringify(testPayload)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Edgekit-Platform-Webhooks/1.0',
    'X-Edgekit-Event': 'test.ping',
    'X-Edgekit-Delivery-Id': eventId,
    'X-Edgekit-Timestamp': String(timestamp),
  }

  if (webhook.secret) {
    const signature = await computeWebhookSignature(webhook.secret, payloadString)
    headers['X-Edgekit-Signature'] = `sha256=${signature}`
  }

  const startTime = Date.now()
  try {
    const res = await safeFetch(webhook.url, {
      method: 'POST',
      headers,
      body: payloadString,
      timeoutMs: 8000,
      maxResponseBytes: 4096,
    })

    const latencyMs = Date.now() - startTime

    return c.json({
      success: res.ok,
      data: {
        webhookId: webhook.id,
        statusCode: res.status,
        statusText: res.statusText,
        latencyMs,
        responseSnippet: res.bodyText.slice(0, 300),
        signatureSent: headers['X-Edgekit-Signature'] || null,
      },
    })
  } catch (err: any) {
    const latencyMs = Date.now() - startTime
    if (err instanceof EgressBlockedError) {
      return c.json(
        {
          success: false,
          error: {
            code: 'WEBHOOK_URL_BLOCKED',
            message: err.message,
            latencyMs,
          },
        },
        400,
      )
    }
    return c.json(
      {
        success: false,
        error: {
          code: 'WEBHOOK_DELIVERY_FAILED',
          message: await publicErrorMessage(err, 'Falha ao conectar com o endpoint do webhook.'),
          latencyMs,
        },
      },
      502,
    )
  }
})
