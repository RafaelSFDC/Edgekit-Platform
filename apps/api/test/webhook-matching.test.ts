import { describe, it, expect } from 'vitest'
import { webhookMatchesEvent } from '../src/server/realtime/webhooks'

describe('webhookMatchesEvent', () => {
  it('casa o formato canônico emitido pela Data API', () => {
    expect(webhookMatchesEvent(['db:articles:insert'], 'db:articles:insert', 'articles')).toBe(true)
    expect(webhookMatchesEvent(['db:articles:insert'], 'db:articles:update', 'articles')).toBe(false)
  })

  it('casa eventos simples usados pelo dashboard, sem diferenciar maiúsculas', () => {
    expect(webhookMatchesEvent(['INSERT', 'UPDATE', 'DELETE'], 'db:orders:insert', 'orders')).toBe(true)
    expect(webhookMatchesEvent(['insert'], 'db:orders:insert', 'orders')).toBe(true)
    expect(webhookMatchesEvent(['INSERT'], 'db:orders:delete', 'orders')).toBe(false)
  })

  it('casa tabela.evento e tabela.*', () => {
    expect(webhookMatchesEvent(['orders.update'], 'db:orders:update', 'orders')).toBe(true)
    expect(webhookMatchesEvent(['orders.*'], 'db:orders:delete', 'orders')).toBe(true)
    expect(webhookMatchesEvent(['orders.*'], 'db:articles:delete', 'articles')).toBe(false)
  })

  it('casa * e ignora lista vazia', () => {
    expect(webhookMatchesEvent(['*'], 'storage:upload')).toBe(true)
    expect(webhookMatchesEvent([], 'db:orders:insert', 'orders')).toBe(false)
  })

  it('não casa quando a tabela não bate', () => {
    expect(webhookMatchesEvent(['orders.insert'], 'db:articles:insert', 'articles')).toBe(false)
    expect(webhookMatchesEvent(['orders'], 'db:orders:insert', 'orders')).toBe(false)
  })

  it('normaliza maiúsculas do evento emitido e aceita tabela omitida', () => {
    expect(webhookMatchesEvent(['insert'], 'db:Orders:INSERT', 'Orders')).toBe(true)
    expect(webhookMatchesEvent(['db:orders:insert'], 'db:orders:insert')).toBe(true)
    expect(webhookMatchesEvent(['orders.update'], 'db:orders:update')).toBe(true)
  })

  it('lida com tabela chamada "db" sem confundir o parser', () => {
    expect(webhookMatchesEvent(['db.insert'], 'db:db:insert', 'db')).toBe(true)
    expect(webhookMatchesEvent(['insert'], 'db:db:insert', 'db')).toBe(true)
  })

  it('ignora entradas vazias e espaços', () => {
    expect(webhookMatchesEvent(['', '  INSERT  '], 'db:orders:insert', 'orders')).toBe(true)
  })
})
