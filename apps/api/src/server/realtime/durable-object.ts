import { DurableObject } from 'cloudflare:workers'
import { authorizeChannelAccess } from './access'

export interface RealtimeMessage {
  id: string
  channel: string
  event: string
  payload: any
  timestamp: number
  userId?: string
  userName?: string
}

export interface WebSocketAttachment {
  userId: string
  userName: string
  channels: string[]
  connectedAt: number
  isAdmin?: boolean
  activeOrganizationId?: string
  msgWindowStart?: number
  msgCount?: number
}

const MESSAGE_RATE_WINDOW_MS = 60_000
const MESSAGE_RATE_LIMIT = 240
/** Buffer máximo por socket antes de considerá-lo consumidor lento (1 MiB). */
const MAX_BUFFERED_BYTES = 1024 * 1024

/**
 * Hub Realtime Durable Object multiplexado com WebSocket Hibernation API.
 * Mantém presença e estado de canais através de ws.serializeAttachment() e ws.deserializeAttachment(),
 * garantindo custo zero de CPU/RAM ocioso na Cloudflare sem perda de estado ao acordar da hibernação.
 */
export class RealtimeDurableObject extends DurableObject {
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    // 1. Handshake de WebSocket
    if (request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair()
      const [client, server] = [pair[0], pair[1]]

      const userId = url.searchParams.get('userId') || `anon_${crypto.randomUUID().slice(0, 8)}`
      const userName = url.searchParams.get('userName') || 'Anônimo'
      const isAdmin = url.searchParams.get('isAdmin') === 'true'
      const activeOrganizationId = url.searchParams.get('activeOrganizationId') || undefined
      const initialChannel = url.searchParams.get('channel')

      const initialChannels: string[] = []
      if (initialChannel && initialChannel.trim()) {
        const clean = initialChannel.trim()
        const decision = authorizeChannelAccess(clean, { userId, isAdmin, activeOrganizationId })
        if (decision.allowed) {
          initialChannels.push(clean)
        }
      }

      // Preservação de presença em hibernação: uso obrigatório de serializeAttachment
      const attachment: WebSocketAttachment = {
        userId,
        userName,
        channels: initialChannels,
        connectedAt: Date.now(),
        isAdmin,
        activeOrganizationId,
      }

      // Aceita WebSocket no contexto de hibernação da Cloudflare.
      // Sem tags: elas são imutáveis após o accept e não refletem subscribe/unsubscribe,
      // então o attachment é a única fonte de verdade dos canais.
      this.ctx.acceptWebSocket(server)
      ;(server as any).serializeAttachment(attachment)

      // Notifica entrada do usuário no canal inicial aceito, se houver
      if (initialChannels.length > 0) {
        this.broadcast(initialChannels[0], {
          id: crypto.randomUUID(),
          channel: initialChannels[0],
          event: 'presence.join',
          payload: { userId, userName },
          timestamp: Date.now(),
        })
      }

      return new Response(null, { status: 101, webSocket: client })
    }

    // 2. Endpoint HTTP interno para broadcast disparado pelo backend (ex: CDC e Webhooks)
    if (request.method === 'POST' && url.pathname.endsWith('/broadcast')) {
      let body: RealtimeMessage
      try {
        body = (await request.json()) as RealtimeMessage
      } catch {
        return Response.json({ success: false, error: 'INVALID_JSON' }, { status: 400 })
      }
      if (!body || typeof body.channel !== 'string' || !body.channel.trim()) {
        return Response.json({ success: false, error: 'INVALID_CHANNEL' }, { status: 400 })
      }
      const delivered = this.broadcast(body.channel, body)
      return Response.json({ success: true, delivered })
    }

    // 3. Endpoint HTTP para consultar presença em um canal ou geral
    if (request.method === 'GET' && url.pathname.endsWith('/presence')) {
      const filterChannel = url.searchParams.get('channel')
      const users: Array<{ userId: string; userName: string; connectedAt: number }> = []

      // Recupera conexões hibernadas sem depender de Map em memória RAM
      for (const ws of this.ctx.getWebSockets()) {
        try {
          const session = (ws as any).deserializeAttachment() as WebSocketAttachment | null
          if (session) {
            if (!filterChannel || session.channels.includes(filterChannel)) {
              users.push({
                userId: session.userId,
                userName: session.userName,
                connectedAt: session.connectedAt,
              })
            }
          }
        } catch {
          // Ignora conexão inválida
        }
      }

      return Response.json({
        success: true,
        channel: filterChannel || 'all',
        count: users.length,
        users,
      })
    }

    return new Response('Not found', { status: 404 })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      // Recupera o estado hibernado da conexão
      const session: WebSocketAttachment = (ws as any).deserializeAttachment() || {
        userId: 'anon',
        userName: 'Anônimo',
        channels: [],
        connectedAt: Date.now(),
      }

      // Rate limit por conexão (janela fixa), persistido no attachment.
      // Conta antes do parse: mensagens malformadas também consomem cota.
      const now = Date.now()
      if (!session.msgWindowStart || now - session.msgWindowStart >= MESSAGE_RATE_WINDOW_MS) {
        session.msgWindowStart = now
        session.msgCount = 0
      }
      session.msgCount = (session.msgCount || 0) + 1
      ;(ws as any).serializeAttachment(session)

      if (session.msgCount > MESSAGE_RATE_LIMIT) {
        ws.send(
          JSON.stringify({
            error: 'RATE_LIMITED',
            message: 'Limite de mensagens por conexão excedido. Aguarde a próxima janela.',
          }),
        )
        return
      }

      const text = typeof message === 'string' ? message : new TextDecoder().decode(message)
      const parsed = JSON.parse(text)
      const action = parsed.action || parsed.type

      // A) Assinatura dinâmica de canal
      if (action === 'subscribe') {
        const channelToSub = parsed.channel
        if (channelToSub && typeof channelToSub === 'string') {
          const cleanChannel = channelToSub.trim()
          const decision = authorizeChannelAccess(cleanChannel, {
            userId: session.userId,
            isAdmin: session.isAdmin,
            activeOrganizationId: session.activeOrganizationId,
          })
          if (!decision.allowed) {
            ws.send(
              JSON.stringify({
                error: decision.code ?? 'FORBIDDEN_CHANNEL',
                message: decision.message ?? 'Canal não autorizado.',
                channel: cleanChannel,
              }),
            )
            return
          }

          if (!session.channels.includes(cleanChannel)) {
            session.channels.push(cleanChannel)
            ;(ws as any).serializeAttachment(session)

            // Emite notificação de presença
            this.broadcast(cleanChannel, {
              id: crypto.randomUUID(),
              channel: cleanChannel,
              event: 'presence.join',
              payload: { userId: session.userId, userName: session.userName },
              timestamp: Date.now(),
            })
          }

          ws.send(
            JSON.stringify({
              event: 'subscribed',
              channel: cleanChannel,
              timestamp: Date.now(),
            }),
          )
        }
        return
      }

      // B) Cancelamento de assinatura dinâmica de canal
      if (action === 'unsubscribe') {
        const channelToUnsub = parsed.channel
        if (channelToUnsub && typeof channelToUnsub === 'string') {
          const cleanChannel = channelToUnsub.trim()
          session.channels = session.channels.filter((c) => c !== cleanChannel)
          ;(ws as any).serializeAttachment(session)

          this.broadcast(cleanChannel, {
            id: crypto.randomUUID(),
            channel: cleanChannel,
            event: 'presence.leave',
            payload: { userId: session.userId, userName: session.userName },
            timestamp: Date.now(),
          })

          ws.send(
            JSON.stringify({
              event: 'unsubscribed',
              channel: cleanChannel,
              timestamp: Date.now(),
            }),
          )
        }
        return
      }

      // C) Broadcast de mensagem pelo cliente
      const targetChannel = parsed.channel || session.channels[0]
      if (!targetChannel) {
        return
      }

      // PROTEÇÃO DE CDC: Clientes são bloqueados de injetar eventos em canais db:* e _ek_*
      if (targetChannel.startsWith('db:') || targetChannel.startsWith('_ek_')) {
        ws.send(
          JSON.stringify({
            error: 'FORBIDDEN_BROADCAST',
            message:
              'Broadcast direto em canais CDC de banco de dados (db:*) é proibido para clientes.',
            channel: targetChannel,
          }),
        )
        return
      }

      if (parsed.event) {
        // Canais privados (user:/org:) não podem receber broadcast de terceiros,
        // mesmo que o cliente tente publicar sem se inscrever.
        const broadcastDecision = authorizeChannelAccess(targetChannel, {
          userId: session.userId,
          isAdmin: session.isAdmin,
          activeOrganizationId: session.activeOrganizationId,
        })
        if (!broadcastDecision.allowed) {
          ws.send(
            JSON.stringify({
              error: broadcastDecision.code ?? 'FORBIDDEN_BROADCAST',
              message: broadcastDecision.message ?? 'Canal não autorizado.',
              channel: targetChannel,
            }),
          )
          return
        }

        this.broadcast(targetChannel, {
          id: crypto.randomUUID(),
          channel: targetChannel,
          event: parsed.event,
          payload: parsed.data ?? parsed.payload ?? {},
          timestamp: Date.now(),
          userId: session.userId,
          userName: session.userName,
        })
      }
    } catch {
      // Ignora mensagens mal formatadas
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    this.notifyLeave(ws)
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        ws.close(code, reason)
      } else {
        ws.close()
      }
    } catch {
      // Socket já encerrado
    }
  }

  async webSocketError(_ws: WebSocket, error: any) {
    // webSocketError não implica desconexão: o fechamento é tratado em webSocketClose.
    console.warn('[Realtime] Erro de WebSocket:', error)
  }

  private leftSockets = new WeakSet<WebSocket>()

  private notifyLeave(ws: WebSocket) {
    if (this.leftSockets.has(ws)) return
    this.leftSockets.add(ws)
    try {
      const session = (ws as any).deserializeAttachment() as WebSocketAttachment | null
      if (session && session.channels && session.channels.length > 0) {
        for (const channel of session.channels) {
          this.broadcast(channel, {
            id: crypto.randomUUID(),
            channel,
            event: 'presence.leave',
            payload: { userId: session.userId, userName: session.userName },
            timestamp: Date.now(),
          })
        }
      }
    } catch {
      // Ignora erro no fechamento
    }
  }

  private broadcast(channel: string, message: RealtimeMessage): number {
    const payload = JSON.stringify(message)
    let delivered = 0

    // O attachment é a fonte de verdade: reflita subscribe/unsubscribe e sobrevive à hibernação.
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const session = (ws as any).deserializeAttachment() as WebSocketAttachment | null
        if (session && session.channels && session.channels.includes(channel)) {
          // Backpressure: um consumidor lento não pode acumular buffer sem limite no DO.
          if (((ws as any).bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) {
            try {
              ws.close(1013, 'Slow consumer')
            } catch {
              // Conexão já encerrada
            }
            continue
          }
          ws.send(payload)
          delivered++
        }
      } catch {
        // Conexão perdida
      }
    }

    return delivered
  }
}
