import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '../src/server/types'
import { requireAdminRole, type AdminRole } from '../src/server/auth/middleware'

function buildApp(options: {
  role?: AdminRole | null
  serviceKey?: boolean
  minimum: AdminRole
}) {
  const testApp = new Hono<AppEnv>()

  testApp.use('*', async (c, next) => {
    if (options.role) {
      c.set('admin', {
        id: 'adm_1',
        name: 'Admin',
        email: 'admin@edgekit.test',
        role: options.role,
      })
    }
    if (options.serviceKey) {
      c.set('apiKey', {
        id: 'key_1',
        name: 'service',
        keyPrefix: 'ek_sec_1234',
        type: 'service_role',
        role: 'service_role',
      } as any)
    }
    await next()
  })

  testApp.use('*', requireAdminRole(options.minimum))
  testApp.get('/', (c) => c.json({ ok: true }))

  return testApp
}

describe('requireAdminRole (hierarquia owner > admin > developer > viewer)', () => {
  it('rejeita requisição sem admin nem service key (403)', async () => {
    const res = await buildApp({ minimum: 'viewer' }).request('/')
    expect(res.status).toBe(403)
    const json: any = await res.json()
    expect(json.error.code).toBe('FORBIDDEN')
  })

  it('viewer não acessa rotas de developer nem de admin', async () => {
    expect((await buildApp({ role: 'viewer', minimum: 'viewer' }).request('/')).status).toBe(200)
    expect((await buildApp({ role: 'viewer', minimum: 'developer' }).request('/')).status).toBe(403)
    expect((await buildApp({ role: 'viewer', minimum: 'admin' }).request('/')).status).toBe(403)
    expect((await buildApp({ role: 'viewer', minimum: 'owner' }).request('/')).status).toBe(403)
  })

  it('developer acessa developer mas não admin/owner', async () => {
    expect((await buildApp({ role: 'developer', minimum: 'developer' }).request('/')).status).toBe(200)
    expect((await buildApp({ role: 'developer', minimum: 'admin' }).request('/')).status).toBe(403)
  })

  it('admin acessa admin mas não owner', async () => {
    expect((await buildApp({ role: 'admin', minimum: 'admin' }).request('/')).status).toBe(200)
    expect((await buildApp({ role: 'admin', minimum: 'owner' }).request('/')).status).toBe(403)
  })

  it('owner acessa qualquer nível', async () => {
    for (const minimum of ['viewer', 'developer', 'admin', 'owner'] as AdminRole[]) {
      expect((await buildApp({ role: 'owner', minimum }).request('/')).status).toBe(200)
    }
  })

  it('service_role key tem bypass total', async () => {
    expect((await buildApp({ serviceKey: true, minimum: 'owner' }).request('/')).status).toBe(200)
  })

  it('papel desconhecido falha fechado', async () => {
    const res = await buildApp({ role: 'superuser' as AdminRole, minimum: 'viewer' }).request('/')
    expect(res.status).toBe(403)
  })
})
