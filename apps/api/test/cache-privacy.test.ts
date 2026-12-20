import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { setCookie } from 'hono/cookie'
import type { AppEnv } from '../src/server/types'
import { cachePrivacyMiddleware } from '../src/server/middleware/cache-privacy'

function buildApp(options: { authenticated?: boolean } = {}) {
  const testApp = new Hono<AppEnv>()

  testApp.use('*', async (c, next) => {
    if (options.authenticated) {
      c.set('user', {
        id: 'user-1',
        name: 'User',
        email: 'user@edgekit.test',
        emailVerified: true,
      })
    }
    await next()
  })
  testApp.use('*', cachePrivacyMiddleware())

  testApp.get('/public', (c) => c.json({ ok: true }))
  testApp.get('/public-text', (c) => c.text('hello'))
  testApp.get('/cookie', (c) => {
    setCookie(c, 'session', 'abc')
    return c.json({ ok: true })
  })
  testApp.get('/cdn', (c) => {
    c.header('CDN-Cache-Control', 'max-age=60')
    c.header('Surrogate-Control', 'max-age=60')
    c.header('Vary', 'Accept-Encoding')
    return c.json({ ok: true })
  })
  // Response.redirect() tem headers imutáveis (guard "immutable"), como respostas de subrequest.
  testApp.get('/redirect', () => Response.redirect('http://localhost/public', 302))

  return testApp
}

describe('cachePrivacyMiddleware', () => {
  it('mantém respostas públicas anônimas intactas', async () => {
    const res = await buildApp().request('/public')
    expect(res.headers.get('cache-control')).toBeNull()
  })

  it('força private/no-store em resposta autenticada, mesmo não-JSON', async () => {
    const jsonRes = await buildApp({ authenticated: true }).request('/public')
    expect(jsonRes.headers.get('cache-control')).toBe('private, no-store')

    const textRes = await buildApp({ authenticated: true }).request('/public-text')
    expect(textRes.headers.get('cache-control')).toBe('private, no-store')
  })

  it('força private/no-store quando a resposta define cookie', async () => {
    const res = await buildApp().request('/cookie')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toContain('Cookie')
  })

  it('remove headers de cache compartilhado e preserva Vary existente', async () => {
    const res = await buildApp({ authenticated: true }).request('/cdn')
    expect(res.headers.get('cdn-cache-control')).toBeNull()
    expect(res.headers.get('surrogate-control')).toBeNull()
    const vary = res.headers.get('vary') || ''
    expect(vary).toContain('Accept-Encoding')
    expect(vary).toContain('Cookie')
  })

  it('não quebra respostas com headers imutáveis (redirect)', async () => {
    const res = await buildApp({ authenticated: true }).request('/redirect')
    expect(res.status).toBe(302)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })
})
