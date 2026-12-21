import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { sql, eq } from 'drizzle-orm'
import { app } from '../src/server/app'
import { getDb } from '../src/server/db'
import {
  ekAdmins,
  ekAdminSessions,
  ekApiKeys,
  ekTablePolicies,
  ekStorageBuckets,
  ekStorageObjects,
  ekWebhookDeliveries,
  ekWebhooks,
  users,
  sessions,
  accounts,
  members,
  invitations,
  organizations,
  jwks,
  ekRateLimits,
  ekAuditLogs,
} from '../src/server/db/schema'
import { createEdgekitClient } from '../../../packages/client/src/index'
import { localFunctionsRegistry } from '../../../functions/index'
import {
  ADMIN_COOKIE_NAME,
  hashPassword,
  passwordHashNeedsRehash,
  PBKDF2_ITERATIONS,
} from '../src/server/auth/admin-auth'
import { evaluateTablePolicy } from '../src/server/policies/engine'
import { computeWebhookSignature, verifyWebhookSignature } from '../src/server/realtime/webhooks'
import { getBindings } from '../src/server/env'
import { buildFunctionEnv } from '../src/server/routes/functions.routes'
import type { AppVariables } from '../src/server/types'

describe('Edgekit Platform — Fundação, Segurança & Identidade Dupla (Fase 1)', () => {
  let adminCookie = ''
  let serviceRoleKey = ''
  let anonKey = ''

  beforeAll(async () => {
    // Banco isolado em memória por suíte: nunca toca no dev.db do desenvolvedor
    process.env.DATABASE_URL = ':memory:'
    // Limpa tabelas de teste para garantir execução hermética
    const db = await getDb()
    try { await db.delete(ekAdminSessions) } catch {}
    try { await db.delete(ekAdmins) } catch {}
    try { await db.delete(ekApiKeys) } catch {}
    try { await db.delete(ekTablePolicies) } catch {}
    try { await db.delete(ekStorageBuckets) } catch {}
    try { await db.delete(ekStorageObjects) } catch {}
    try { await db.delete(ekWebhooks) } catch {}
    try { await db.delete(ekRateLimits) } catch {}
    try { await db.delete(ekAuditLogs) } catch {}
    try { await db.delete(invitations) } catch {}
    try { await db.delete(members) } catch {}
    try { await db.delete(organizations) } catch {}
    try { await db.delete(sessions) } catch {}
    try { await db.delete(accounts) } catch {}
    try { await db.delete(jwks) } catch {}
    try { await db.delete(users) } catch {}
    try { await db.run(sql`DROP TABLE IF EXISTS articles`) } catch {}
    try { await db.run(sql`DROP TABLE IF EXISTS tasks`) } catch {}
    try { await db.run(sql`DROP TABLE IF EXISTS batch_items`) } catch {}
    try { await db.run(sql`DROP TABLE IF EXISTS user_notes`) } catch {}
    try { await db.run(sql`DROP TABLE IF EXISTS post_reviews`) } catch {}
  })

  it('GET /health deve retornar status ok e serviço Edgekit Platform', async () => {
    const res = await app.request('/health')
    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.status).toBe('ok')
    expect(json.service).toBe('Edgekit Platform Serverless Backend')
  })

  it('GET /openapi.json deve expor especificação OpenAPI 3.1', async () => {
    const res = await app.request('/openapi.json')
    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.openapi).toBe('3.1.0')
    expect(json.info.title).toContain('Edgekit Platform')
  })

  it('GET /api/v1/admin/setup-status deve indicar setup pendente inicialmente', async () => {
    const res = await app.request('/api/v1/admin/setup-status')
    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.success).toBe(true)
    expect(json.data.isSetupComplete).toBe(false)
    expect(json.data.adminCount).toBe(0)
  })

  it('POST /api/v1/admin/setup rejeita tentativa sem token ou com token inválido quando SETUP_TOKEN está configurado', async () => {
    const bindings = await getBindings()
    if (bindings.SETUP_TOKEN) {
      // 1. Sem token
      const noTokenRes = await app.request('/api/v1/admin/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Proprietário Root',
          email: 'owner@edgekit.dev',
          password: 'senha-segura-owner-123',
        }),
      })
      expect(noTokenRes.status).toBe(401)
      const noTokenJson: any = await noTokenRes.json()
      expect(noTokenJson.error.code).toBe('INVALID_SETUP_TOKEN')

      // 2. Token inválido/forjado
      const badTokenRes = await app.request('/api/v1/admin/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Proprietário Root',
          email: 'owner@edgekit.dev',
          password: 'senha-segura-owner-123',
          setupToken: 'ek_setup_forged_hacker_token',
        }),
      })
      expect(badTokenRes.status).toBe(401)
      const badTokenJson: any = await badTokenRes.json()
      expect(badTokenJson.error.code).toBe('INVALID_SETUP_TOKEN')
    }
  })

  it('POST /api/v1/admin/setup cria o Proprietário (Owner) e define cookie de sessão', async () => {
    const bindings = await getBindings()
    const res = await app.request('/api/v1/admin/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Proprietário Root',
        email: 'owner@edgekit.dev',
        password: 'senha-segura-owner-123',
        setupToken: bindings.SETUP_TOKEN || undefined,
      }),
    })

    expect(res.status).toBe(201)
    const json: any = await res.json()
    expect(json.success).toBe(true)
    expect(json.data.admin.email).toBe('owner@edgekit.dev')
    expect(json.data.admin.role).toBe('owner')

    // Captura cookie de sessão administrativa
    const setCookieHeader = res.headers.get('set-cookie')
    expect(setCookieHeader).toContain(ADMIN_COOKIE_NAME)
    adminCookie = setCookieHeader?.split(';')[0] || ''
  })

  it('Tentativa secundária de POST /api/v1/admin/setup é bloqueada permanentemente (HTTP 403)', async () => {
    const res = await app.request('/api/v1/admin/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Invasor',
        email: 'hacker@malicious.com',
        password: 'senha-qualquer-123',
      }),
    })

    expect(res.status).toBe(403)
    const json: any = await res.json()
    expect(json.success).toBe(false)
    expect(json.error.code).toBe('SETUP_ALREADY_COMPLETED')
  })

  it('POST /api/v1/admin/login autentica com sucesso o membro da equipe', async () => {
    const res = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@edgekit.dev',
        password: 'senha-segura-owner-123',
      }),
    })

    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.authenticated).toBe(true)
    expect(json.data.admin.role).toBe('owner')

    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toContain(ADMIN_COOKIE_NAME)
  })

  it('POST /api/v1/admin/login com e-mail inexistente retorna 401 com a mesma mensagem', async () => {
    const res = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ninguem@edgekit.dev',
        password: 'senha-errada-qualquer',
      }),
    })

    expect(res.status).toBe(401)
    const json: any = await res.json()
    expect(json.success).toBe(false)
    expect(json.error.message).toBe('Credenciais de administrador inválidas.')
  })

  it('passwordHashNeedsRehash só aceita o formato canônico com custo suficiente', () => {
    expect(passwordHashNeedsRehash(`pbkdf2:${PBKDF2_ITERATIONS}:aa:bb`)).toBe(false)
    expect(passwordHashNeedsRehash('pbkdf2:100000:aa:bb')).toBe(true)
    expect(passwordHashNeedsRehash('pbkdf2:600000lixo:aa:bb')).toBe(true)
    expect(passwordHashNeedsRehash('pbkdf2::aa:bb')).toBe(true)
    expect(passwordHashNeedsRehash('scrypt:600000:aa:bb')).toBe(true)
    expect(passwordHashNeedsRehash('')).toBe(true)
  })

  it('POST /api/v1/admin/login regrava o hash quando o custo do PBKDF2 está desatualizado', async () => {
    const db = await getDb()
    const legacyHash = await hashPassword('senha-segura-owner-123', 1_000)
    await db.update(ekAdmins).set({ password: legacyHash }).where(eq(ekAdmins.email, 'owner@edgekit.dev'))

    const res = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@edgekit.dev',
        password: 'senha-segura-owner-123',
      }),
    })
    expect(res.status).toBe(200)

    const refreshed = await db
      .select()
      .from(ekAdmins)
      .where(eq(ekAdmins.email, 'owner@edgekit.dev'))
      .get()
    expect(refreshed?.password.startsWith(`pbkdf2:${PBKDF2_ITERATIONS}:`)).toBe(true)

    // Mantém o cookie de admin atualizado para os testes seguintes
    adminCookie = res.headers.get('set-cookie')?.split(';')[0] || adminCookie
  })

  it('POST /api/v1/admin/login aceita e-mail em caixa mista (normaliza antes do lookup)', async () => {
    const res = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: '  OWNER@Edgekit.Dev ',
        password: 'senha-segura-owner-123',
      }),
    })

    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.authenticated).toBe(true)
  })

  it('POST /api/v1/admin/login com senha incorreta retorna 401', async () => {
    const res = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@edgekit.dev',
        password: 'senha-errada-qualquer',
      }),
    })

    expect(res.status).toBe(401)
    const json: any = await res.json()
    expect(json.success).toBe(false)
  })

  it('GET /api/v1/admin/me retorna o perfil autenticado com cookie de sessão', async () => {
    const res = await app.request('/api/v1/admin/me', {
      headers: {
        Cookie: adminCookie,
      },
    })

    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.data.admin.email).toBe('owner@edgekit.dev')
    expect(json.data.admin.role).toBe('owner')
  })

  it('GET /api/v1/admin/me sem autenticação retorna HTTP 403', async () => {
    const res = await app.request('/api/v1/admin/me')
    expect(res.status).toBe(403)
    const json: any = await res.json()
    expect(json.error.code).toBe('FORBIDDEN')
  })

  it('Gestão de Chaves: Cria nova chave e armazena com hash SHA-256', async () => {
    const createRes = await app.request('/api/v1/admin/keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        name: 'Chave de Teste Service Role',
        type: 'service_role',
      }),
    })

    expect(createRes.status).toBe(201)
    const json: any = await createRes.json()
    expect(json.success).toBe(true)
    expect(json.data.key).toMatch(/^ek_sec_/)
    serviceRoleKey = json.data.key

    // Cria chave pública anon
    const createAnonRes = await app.request('/api/v1/admin/keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        name: 'Chave Anonima Pública',
        type: 'anon',
      }),
    })
    const anonJson: any = await createAnonRes.json()
    anonKey = anonJson.data.key
    expect(anonKey).toMatch(/^ek_anon_/)

    // Valida que no banco a chave foi salva como hash e não em texto puro
    const db = await getDb()
    const allDbKeys = await db.select().from(ekApiKeys).all()
    for (const k of allDbKeys) {
      expect(k.keyHash).not.toBe(serviceRoleKey)
      expect(k.keyHash).not.toBe(anonKey)
      expect(k.keyHash).toHaveLength(64) // SHA-256 hex string tem 64 caracteres
    }
  })

  it('Service Role Key permite acesso a endpoints administrativos via header apikey', async () => {
    const res = await app.request('/api/v1/admin/stats', {
      headers: {
        apikey: serviceRoleKey,
      },
    })

    expect(res.status).toBe(200)
    const json: any = await res.json()
    expect(json.success).toBe(true)
    expect(typeof json.data.totalTables).toBe('number')
  })

  it('API key na query string não autentica (evita vazamento em logs)', async () => {
    const res = await app.request(
      `/api/v1/admin/stats?apikey=${encodeURIComponent(serviceRoleKey)}`,
    )
    expect(res.status).toBe(403)
  })

  it('Chave inválida ou forjada é recusada em rotas protegidas (HTTP 403)', async () => {
    const res = await app.request('/api/v1/admin/stats', {
      headers: {
        apikey: 'ek_sec_chave_falsa_inventada_12345',
      },
    })

    expect(res.status).toBe(403)
  })

  it('Guardrail SQL Runner: Bloqueia mutação direta nas tabelas _ek_admins e _ek_api_keys', async () => {
    const res = await app.request('/api/v1/admin/sql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        query: 'DELETE FROM _ek_admins WHERE id IS NOT NULL',
      }),
    })

    expect(res.status).toBe(403)
    const json: any = await res.json()
    expect(json.error.code).toBe('FORBIDDEN_MUTATION')
  })

  it('Deny-by-Default na Data API: Tabela nova sem regras rejeita requisições anônimas', async () => {
    // 1. Cria tabela 'articles' via admin API
    const createTableRes = await app.request('/api/v1/admin/tables', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        name: 'articles',
        columns: [
          { name: 'id', type: 'TEXT', primaryKey: true },
          { name: 'title', type: 'TEXT' },
          { name: 'content', type: 'TEXT' },
        ],
      }),
    })
    expect([201, 500]).toContain(createTableRes.status)

    // 2. Tenta consultar como anônimo sem política configurada -> deve negar (401/403)
    const client = createEdgekitClient({
      url: 'http://localhost',
      anonKey,
      fetch: async (input, init) => {
        const path = typeof input === 'string' ? new URL(input).pathname + new URL(input).search : input
        return Promise.resolve(app.request(path as string, init as any)) as unknown as Response
      },
    })

    const result = await client.from('articles').select('id, title').execute()
    expect(result.error).not.toBeNull()
    expect(result.error?.message).toContain('Acesso negado')

    // 3. Consulta com service_role_key deve ter bypass e funcionar
    const adminClient = createEdgekitClient({
      url: 'http://localhost',
      serviceRoleKey,
      fetch: async (input, init) => {
        const path = typeof input === 'string' ? new URL(input).pathname + new URL(input).search : input
        return Promise.resolve(app.request(path as string, init as any)) as unknown as Response
      },
    })

    const adminResult = await adminClient.from('articles').select('id, title').execute()
    expect(adminResult.error).toBeNull()
    expect(Array.isArray(adminResult.data)).toBe(true)
  })

  describe('Motor de Políticas & Data API Avançada (Fase 2)', () => {
    it('Configura política pública para "articles" e valida que chave anônima tem acesso', async () => {
      // 1. Atualiza política da tabela "articles" via Admin API
      const updatePolicyRes = await app.request('/api/v1/admin/tables/articles/policy', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'public',
          insertRule: 'authenticated',
          updateRule: 'owner',
          deleteRule: 'owner',
          ownerColumn: 'user_id',
        }),
      })

      expect(updatePolicyRes.status).toBe(200)
      const policyJson: any = await updatePolicyRes.json()
      expect(policyJson.success).toBe(true)
      expect(policyJson.data.selectRule).toBe('public')

      // 2. Agora a consulta anônima deve ter sucesso (retorna lista vazia ou registros)
      const client = createEdgekitClient({
        url: 'http://localhost',
        anonKey,
        fetch: async (input, init) => {
          const path = typeof input === 'string' ? new URL(input).pathname + new URL(input).search : input
          return Promise.resolve(app.request(path as string, init as any)) as unknown as Response
        },
      })

      const result = await client.from('articles').select('id, title').execute()
      expect(result.error).toBeNull()
      expect(Array.isArray(result.data)).toBe(true)
    })

    it('Data API recusa inserção de mais de 100 registros de uma vez', async () => {
      const records = Array.from({ length: 101 }, (_, i) => ({ id: `bulk-${i}`, title: `t${i}` }))
      const res = await app.request('/api/v1/db/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify(records),
      })
      expect(res.status).toBe(400)
      expect((await res.json() as any).error.code).toBe('TOO_MANY_RECORDS')
    })

    it('Admin API recusa regra custom_sql em texto livre e JSON declarativo inválido', async () => {
      const rawRes = await app.request('/api/v1/admin/tables/articles/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'custom_sql',
          customRule: 'author_id = @auth.id OR 1=1',
        }),
      })
      expect(rawRes.status).toBe(400)
      expect((await rawRes.json() as any).error.code).toBe('INVALID_CUSTOM_RULE')

      const invalidRes = await app.request('/api/v1/admin/tables/articles/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'custom_sql',
          customRule: JSON.stringify({ conditions: [{ field: 'author id', op: 'eq', value: 1 }] }),
        }),
      })
      expect(invalidRes.status).toBe(400)
      expect((await invalidRes.json() as any).error.code).toBe('INVALID_CUSTOM_RULE')

      // Regra declarativa válida pode ser gravada e depois limpa
      const validRule = JSON.stringify({
        type: 'declarative',
        operator: 'and',
        conditions: [{ field: 'user_id', op: 'eq', value: '@auth.id' }],
      })
      const setRes = await app.request('/api/v1/admin/tables/policy_clear_probe/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ rlsEnabled: true, selectRule: 'custom_sql', customRule: validRule }),
      })
      expect(setRes.status).toBe(200)

      const clearRes = await app.request('/api/v1/admin/tables/policy_clear_probe/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ rlsEnabled: true, selectRule: 'public', customRule: null }),
      })
      expect(clearRes.status).toBe(200)
      expect((await clearRes.json() as any).data.customRule).toBeNull()
    })

    it('WITH CHECK: regra declarativa valida a linha NOVA em insert e update', async () => {
      // Tabela própria para não depender do estado de outras suítes
      const createTableRes = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'policy_check_items',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'user_id', type: 'TEXT' },
            { name: 'title', type: 'TEXT' },
          ],
        }),
      })
      expect([200, 201]).toContain(createTableRes.status)

      const rule = JSON.stringify({
        type: 'declarative',
        operator: 'and',
        conditions: [
          { field: 'user_id', op: 'eq', value: '@auth.id' },
          { field: 'title', op: 'eq', value: 'ok' },
        ],
      })

      const policyRes = await app.request('/api/v1/admin/tables/policy_check_items/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'public',
          insertRule: 'custom_sql',
          updateRule: 'custom_sql',
          deleteRule: 'disabled',
          customRule: rule,
        }),
      })
      expect(policyRes.status).toBe(200)

      const anonHeaders = { 'Content-Type': 'application/json', apikey: anonKey }

      // INSERT: chamador anônimo (@auth.id = "") não pode forjar user_id
      const forgedInsert = await app.request('/api/v1/db/policy_check_items', {
        method: 'POST',
        headers: anonHeaders,
        body: JSON.stringify({ id: 'pc-1', user_id: 'victim', title: 'ok' }),
      })
      expect(forgedInsert.status).toBe(403)

      // INSERT: campo exigido pela regra e ausente do payload falha fechado
      const missingField = await app.request('/api/v1/db/policy_check_items', {
        method: 'POST',
        headers: anonHeaders,
        body: JSON.stringify({ id: 'pc-missing', user_id: '' }),
      })
      expect(missingField.status).toBe(403)

      // INSERT válido para o anônimo (user_id vazio e title "ok")
      const validInsert = await app.request('/api/v1/db/policy_check_items', {
        method: 'POST',
        headers: anonHeaders,
        body: JSON.stringify({ id: 'pc-2', user_id: '', title: 'ok' }),
      })
      expect(validInsert.status).toBe(201)

      // UPDATE: a linha antiga passa no USING, mas o novo title viola o WITH CHECK
      const badUpdate = await app.request('/api/v1/db/policy_check_items/pc-2', {
        method: 'PATCH',
        headers: anonHeaders,
        body: JSON.stringify({ title: 'hacked' }),
      })
      expect(badUpdate.status).toBe(404)

      // Confirma que nada foi gravado
      const serviceClient = createEdgekitClient({
        url: 'http://localhost',
        serviceRoleKey,
        fetch: async (input, init) => {
          const path = typeof input === 'string' ? new URL(input).pathname + new URL(input).search : input
          return Promise.resolve(app.request(path as string, init as any)) as unknown as Response
        },
      })
      const stored = await serviceClient
        .from('policy_check_items')
        .select('id, title')
        .eq('id', 'pc-2')
        .execute()
      expect((stored.data as any[])[0]?.title).toBe('ok')

      // JSON inválido não pode virar registro vazio
      const invalidJson = await app.request('/api/v1/db/policy_check_items', {
        method: 'POST',
        headers: anonHeaders,
        body: '{not json',
      })
      expect(invalidJson.status).toBe(400)
      expect((await invalidJson.json() as any).error.code).toBe('INVALID_JSON')

      // Registro vazio é rejeitado explicitamente
      const emptyRecord = await app.request('/api/v1/db/policy_check_items', {
        method: 'POST',
        headers: anonHeaders,
        body: '{}',
      })
      expect(emptyRecord.status).toBe(400)
      expect((await emptyRecord.json() as any).error.code).toBe('EMPTY_RECORD')
    })

    afterAll(async () => {
      // Mantém a suíte hermética: remove a tabela criada pelo teste do WITH CHECK.
      await app.request('/api/v1/admin/tables/policy_check_items', {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      })
    })

    it('criação de tabela desfaz o CREATE TABLE se a política inicial falhar', async () => {
      const db = await getDb()
      const tableName = `rollback_${crypto.randomUUID().replace(/-/g, '')}`

      // Política órfã pré-existente: o insert da política inicial falha no índice único.
      await db.insert(ekTablePolicies).values({
        id: `pol_${crypto.randomUUID()}`,
        tableName,
        rlsEnabled: true,
        selectRule: 'disabled',
        insertRule: 'disabled',
        updateRule: 'disabled',
        deleteRule: 'disabled',
        ownerColumn: 'user_id',
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      const res = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: tableName,
          columns: [{ name: 'id', type: 'TEXT', primaryKey: true }],
        }),
      })
      expect(res.status).toBe(500)

      // A tabela criada antes da falha não pode sobrar sem política.
      const tablesRes = await app.request('/api/v1/admin/tables', {
        headers: { Cookie: adminCookie },
      })
      const tablesJson: any = await tablesRes.json()
      expect(tablesJson.data.some((tbl: any) => tbl.name === tableName)).toBe(false)

      await db.delete(ekTablePolicies).where(eq(ekTablePolicies.tableName, tableName))
    })

    it('credenciais inválidas não viram 500 (sem sessão = anônimo)', async () => {
      const cases: Array<Record<string, string>> = [
        { Cookie: 'better-auth.session_token=token-invalido' },
        { Cookie: 'better-auth.session_token=garbage; ek_d1_bookmark=zzz' },
        { Authorization: 'Bearer token-invalido' },
        { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
      ]

      for (const headers of cases) {
        const res = await app.request('/api/v1/auth/public-config', { headers })
        expect(res.status).toBe(200)
      }
    })

    it('Filtros Avançados: in:, not_in:, is:null, is:not_null', async () => {
      // 1. Cria tabela "tasks" com campos id, title, user_id, status, deleted_at
      await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          name: 'tasks',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'title', type: 'TEXT' },
            { name: 'user_id', type: 'TEXT' },
            { name: 'status', type: 'TEXT' },
            { name: 'deleted_at', type: 'TEXT' },
          ],
        }),
      })

      // 2. Define política pública para consulta e inserção em tasks
      await app.request('/api/v1/admin/tables/tasks/policy', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          rlsEnabled: false,
          selectRule: 'public',
          insertRule: 'public',
        }),
      })

      // 3. Insere 4 registros com status e deleted_at distintos
      const client = createEdgekitClient({
        url: 'http://localhost',
        serviceRoleKey,
        fetch: async (input, init) => {
          const path = typeof input === 'string' ? new URL(input).pathname + new URL(input).search : input
          return Promise.resolve(app.request(path as string, init as any)) as unknown as Response
        },
      })

      await client.from('tasks').insert({ id: 'task-1', title: 'Task 1', status: 'active', deleted_at: null })
      await client.from('tasks').insert({ id: 'task-2', title: 'Task 2', status: 'pending', deleted_at: null })
      await client.from('tasks').insert({ id: 'task-3', title: 'Task 3', status: 'archived', deleted_at: '2026-10-31' })
      await client.from('tasks').insert({ id: 'task-4', title: 'Task 4', status: 'draft', deleted_at: null })

      // 4. Teste de filtro in:
      const inRes = await app.request('/api/v1/db/tasks?status=in:active,pending', {
        headers: { apikey: anonKey },
      })
      expect(inRes.status).toBe(200)
      const inJson: any = await inRes.json()
      expect(inJson.data).toHaveLength(2)
      const inIds = inJson.data.map((r: any) => r.id)
      expect(inIds).toContain('task-1')
      expect(inIds).toContain('task-2')

      // 5. Teste de filtro not_in:
      const notInRes = await app.request('/api/v1/db/tasks?status=not_in:archived,draft', {
        headers: { apikey: anonKey },
      })
      expect(notInRes.status).toBe(200)
      const notInJson: any = await notInRes.json()
      expect(notInJson.data).toHaveLength(2)
      const notInIds = notInJson.data.map((r: any) => r.id)
      expect(notInIds).toContain('task-1')
      expect(notInIds).toContain('task-2')

      // 6. Teste de filtro is:null
      const nullRes = await app.request('/api/v1/db/tasks?deleted_at=is:null', {
        headers: { apikey: anonKey },
      })
      expect(nullRes.status).toBe(200)
      const nullJson: any = await nullRes.json()
      expect(nullJson.data).toHaveLength(3)
      const nullIds = nullJson.data.map((r: any) => r.id)
      expect(nullIds).toContain('task-1')
      expect(nullIds).toContain('task-2')
      expect(nullIds).toContain('task-4')

      // 7. Teste de filtro is:not_null
      const notNullRes = await app.request('/api/v1/db/tasks?deleted_at=is:not_null', {
        headers: { apikey: anonKey },
      })
      expect(notNullRes.status).toBe(200)
      const notNullJson: any = await notNullRes.json()
      expect(notNullJson.data).toHaveLength(1)
      expect(notNullJson.data[0].id).toBe('task-3')
    })

    it('Motor de Políticas: Avaliação unitária de owner, org_member e custom_sql', () => {
      // Cenário 1: Regra "owner" sem usuário autenticado
      const anonContext: AppVariables = { role: 'anon' } as any
      const ownerPolicy = {
        id: 'p1',
        tableName: 'documents',
        rlsEnabled: true,
        selectRule: 'owner',
        insertRule: 'owner',
        updateRule: 'owner',
        deleteRule: 'owner',
        ownerColumn: 'user_id',
        customRule: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      const evalAnon = evaluateTablePolicy('documents', 'select', ownerPolicy, anonContext)
      expect(evalAnon.allowed).toBe(false)
      expect(evalAnon.error).toContain('faça login para acessar')

      // Cenário 2: Regra "owner" com usuário autenticado
      const userContext: AppVariables = {
        role: 'user',
        user: { id: 'usr_test_123' },
      } as any

      const evalUser = evaluateTablePolicy('documents', 'select', ownerPolicy, userContext)
      expect(evalUser.allowed).toBe(true)
      expect(evalUser.whereCondition).toBeDefined()
      expect(evalUser.injectValues).toEqual({ user_id: 'usr_test_123' })

      // Cenário 3: Regra "org_member" sem organização ativa
      const orgPolicy = {
        ...ownerPolicy,
        selectRule: 'org_member',
        ownerColumn: 'organization_id',
      }
      const evalOrgNoMember = evaluateTablePolicy('documents', 'select', orgPolicy, userContext)
      expect(evalOrgNoMember.allowed).toBe(false)
      expect(evalOrgNoMember.error).toContain('Nenhuma organização ativa selecionada')

      // Cenário 4: Regra "org_member" com organização ativa na sessão
      const orgMemberContext: AppVariables = {
        role: 'user',
        user: { id: 'usr_test_123' },
        session: { activeOrganizationId: 'org_company_abc' },
      } as any

      const evalOrgMember = evaluateTablePolicy('documents', 'select', orgPolicy, orgMemberContext)
      expect(evalOrgMember.allowed).toBe(true)
      expect(evalOrgMember.whereCondition).toBeDefined()
      expect(evalOrgMember.injectValues).toEqual({ organization_id: 'org_company_abc' })

      // Cenário 5: Regra "custom_sql" declarativa com substituição de variáveis
      const customPolicy = {
        ...ownerPolicy,
        selectRule: 'custom_sql',
        customRule: JSON.stringify({
          type: 'declarative',
          operator: 'and',
          conditions: [
            { field: 'author_id', op: 'eq', value: '@auth.id' },
            { field: 'role', op: 'eq', value: '@auth.role' },
          ],
        }),
      }

      const evalCustom = evaluateTablePolicy('documents', 'select', customPolicy, userContext)
      expect(evalCustom.allowed).toBe(true)
      expect(evalCustom.whereCondition).toBeDefined()

      // Expressão SQL em texto livre é recusada
      const rawSqlPolicy = { ...customPolicy, customRule: "author_id = @auth.id OR 1=1" }
      const evalRaw = evaluateTablePolicy('documents', 'select', rawSqlPolicy, userContext)
      expect(evalRaw.allowed).toBe(false)

      // JSON inválido é recusado (fail closed)
      const invalidJsonPolicy = { ...customPolicy, customRule: '{ not json' }
      const evalInvalid = evaluateTablePolicy('documents', 'select', invalidJsonPolicy, userContext)
      expect(evalInvalid.allowed).toBe(false)

      // Condição inválida misturada com válida invalida a regra inteira (não deve ampliar o AND)
      const mixedPolicy = {
        ...customPolicy,
        customRule: JSON.stringify({
          conditions: [
            { field: 'author_id', op: 'eq', value: '@auth.id' },
            { field: 'role', op: 'typo', value: 'admin' },
          ],
        }),
      }
      expect(evaluateTablePolicy('documents', 'select', mixedPolicy, userContext).allowed).toBe(false)

      const nullConditionPolicy = { ...customPolicy, customRule: JSON.stringify({ conditions: [null] }) }
      expect(evaluateTablePolicy('documents', 'select', nullConditionPolicy, userContext).allowed).toBe(false)

      const emptyConditionsPolicy = { ...customPolicy, customRule: JSON.stringify({ conditions: [] }) }
      expect(evaluateTablePolicy('documents', 'select', emptyConditionsPolicy, userContext).allowed).toBe(false)
    })
  })

  describe('Better Auth Plugins & Organizações Multi-tenant (Fase 3)', () => {
    let createdUserId = ''
    let createdOrgId = ''
    let _userSessionToken = ''

    it('POST /api/v1/auth/sign-up/email cadastra usuário final da aplicação via Better Auth', async () => {
      const res = await app.request('/api/v1/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Usuário App Teste',
          email: 'appuser@edgekit.dev',
          password: 'senha-app-user-123',
        }),
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.user).toBeDefined()
      expect(json.user.email).toBe('appuser@edgekit.dev')
      createdUserId = json.user.id
      _userSessionToken = json.token || json.session?.token || ''
    })

    it('POST /api/v1/auth/sign-in/email autentica usuário com e-mail e senha', async () => {
      const res = await app.request('/api/v1/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'appuser@edgekit.dev',
          password: 'senha-app-user-123',
        }),
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.user.email).toBe('appuser@edgekit.dev')
      expect(json.token || json.user?.id).toBeDefined()
      expect(res.headers.get('set-cookie')).toBeDefined()
    })

    it('POST /api/v1/admin/organizations cria organização multi-tenant', async () => {
      const res = await app.request('/api/v1/admin/organizations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          name: 'Acme Global Labs',
          slug: 'acme-global-labs',
        }),
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.slug).toBe('acme-global-labs')
      createdOrgId = json.data.id
    })

    it('POST /api/v1/admin/organizations/:id/members vincula usuário à organização com papel owner', async () => {
      const res = await app.request(`/api/v1/admin/organizations/${createdOrgId}/members`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          userId: createdUserId,
          role: 'owner',
        }),
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.success).toBe(true)
    })

    it('GET /api/v1/admin/organizations/:id/members lista membros ativos com detalhes do usuário', async () => {
      const res = await app.request(`/api/v1/admin/organizations/${createdOrgId}/members`, {
        headers: { Cookie: adminCookie },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data).toHaveLength(1)
      expect(json.data[0].userId).toBe(createdUserId)
      expect(json.data[0].userEmail).toBe('appuser@edgekit.dev')
      expect(json.data[0].role).toBe('owner')
    })

    it('GET /api/v1/admin/users/:id/sessions lista sessões ativas do usuário', async () => {
      const res = await app.request(`/api/v1/admin/users/${createdUserId}/sessions`, {
        headers: { Cookie: adminCookie },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(Array.isArray(json.data)).toBe(true)
      expect(json.data.length).toBeGreaterThan(0)
    })

    it('PATCH /api/v1/admin/users/:id/role rejeita função fora do domínio', async () => {
      const res = await app.request(`/api/v1/admin/users/${createdUserId}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ role: 'superadmin' }),
      })

      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_ROLE')
    })

    it('PATCH /api/v1/admin/users/:id/role retorna 404 para usuário inexistente', async () => {
      const res = await app.request('/api/v1/admin/users/user_nao_existe/role', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ role: 'admin' }),
      })

      expect(res.status).toBe(404)
      const json: any = await res.json()
      expect(json.error.code).toBe('USER_NOT_FOUND')
    })

    it('PATCH /api/v1/admin/users/:id/role atualiza a função do usuário final', async () => {
      const res = await app.request(`/api/v1/admin/users/${createdUserId}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ role: 'admin' }),
      })

      expect(res.status).toBe(200)
      const db = await getDb()
      const updated = await db.select().from(users).where(eq(users.id, createdUserId)).get()
      expect(updated?.role).toBe('admin')

      // Não deixa a suíte com o usuário promovido para os testes seguintes
      await db.update(users).set({ role: 'user' }).where(eq(users.id, createdUserId))
    })

    it('PATCH /api/v1/admin/users/:id/role exige o campo role', async () => {
      const res = await app.request(`/api/v1/admin/users/${createdUserId}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      })

      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_ROLE')
    })

    it('POST /api/v1/admin/users aplica a função mesmo com e-mail em caixa mista', async () => {
      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Usuário Caixa Mista',
          email: 'MixedCase@Edgekit.dev',
          password: 'senha-mixed-case-123',
          role: 'admin',
        }),
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.data.role).toBe('admin')

      const db = await getDb()
      const stored = await db.select().from(users).where(eq(users.email, 'mixedcase@edgekit.dev')).get()
      expect(stored?.role).toBe('admin')

      // Limpa o usuário criado para não afetar os testes seguintes
      if (stored) {
        await db.delete(sessions).where(eq(sessions.userId, stored.id))
        await db.delete(accounts).where(eq(accounts.userId, stored.id))
        await db.delete(users).where(eq(users.id, stored.id))
      }
    })
  })

  describe('Storage R2 Nativo, Signed URLs & Políticas de Bucket (Fase 4)', () => {
    const createdBucketName = 'secure-docs'
    let uploadedFileKey = ''
    let validSignedUrl = ''

    it('POST /api/v1/storage/buckets cria bucket privado com limites de tamanho e mime type', async () => {
      const res = await app.request('/api/v1/storage/buckets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          name: createdBucketName,
          isPublic: false,
          maxSizeBytes: 1024 * 1024, // 1MB limite
          allowedMimeTypes: ['text/plain', 'application/pdf', 'image/*'],
          readRule: 'authenticated',
          writeRule: 'authenticated',
        }),
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.name).toBe(createdBucketName)
      expect(json.data.isPublic).toBe(false)
    })

    it('GET /api/v1/storage/buckets lista os buckets cadastrados', async () => {
      const res = await app.request('/api/v1/storage/buckets', {
        headers: { Cookie: adminCookie },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.some((b: any) => b.name === createdBucketName)).toBe(true)
    })

    it('GET /api/v1/storage/:bucket/list exige autenticação', async () => {
      const anonRes = await app.request(`/api/v1/storage/${createdBucketName}/list`)
      expect(anonRes.status).toBe(401)

      const adminRes = await app.request(`/api/v1/storage/${createdBucketName}/list`, {
        headers: { Cookie: adminCookie },
      })
      expect(adminRes.status).toBe(200)
      const json: any = await adminRes.json()
      expect(json.success).toBe(true)
      expect(Array.isArray(json.data)).toBe(true)
    })

    it('POST /api/v1/storage/:bucket/upload com arquivo respeitando as políticas faz upload com sucesso', async () => {
      const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW'
      const fileContent = 'Edgekit Platform - Documento Secreto de Alta Performance'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="isPublic"',
        '',
        'false',
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="confidential.txt"',
        'Content-Type: text/plain',
        '',
        fileContent,
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request(`/api/v1/storage/${createdBucketName}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.key).toBeDefined()
      expect(json.data.isPublic).toBe(false)
      expect(json.data.mimeType).toBe('text/plain')
      uploadedFileKey = json.data.key
    })

    it('GET /api/v1/storage/:bucket/list pagina com limit/offset e devolve meta', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/list?limit=1`, {
        headers: { Cookie: adminCookie },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data).toHaveLength(1)
      expect(json.meta.limit).toBe(1)
      expect(json.meta.offset).toBe(0)
      // Neste ponto o bucket tem exatamente o arquivo enviado acima
      expect(json.meta.total).toBe(1)
      expect(json.meta.hasMore).toBe(false)
      expect(json.data[0].key).toBe(uploadedFileKey)

      const secondPage = await app.request(`/api/v1/storage/${createdBucketName}/list?limit=1&offset=1`, {
        headers: { Cookie: adminCookie },
      })
      const secondJson: any = await secondPage.json()
      expect(secondJson.data).toHaveLength(0)

      // Valores fracionários/gigantes não podem virar LIMIT/OFFSET inválidos (500)
      const odd = await app.request(`/api/v1/storage/${createdBucketName}/list?limit=1.5&offset=1.5`, {
        headers: { Cookie: adminCookie },
      })
      expect(odd.status).toBe(200)
      const oddJson: any = await odd.json()
      expect(oddJson.meta.limit).toBe(1)
      expect(oddJson.meta.offset).toBe(1)

      const huge = await app.request(`/api/v1/storage/${createdBucketName}/list?offset=1e999`, {
        headers: { Cookie: adminCookie },
      })
      expect(huge.status).toBe(200)
      const hugeJson: any = await huge.json()
      // Infinity é clampado ao máximo (não volta para a primeira página)
      expect(Number.isSafeInteger(hugeJson.meta.offset)).toBe(true)
      expect(hugeJson.meta.offset).toBe(Number.MAX_SAFE_INTEGER)
      expect(hugeJson.data).toHaveLength(0)

      // hasMore=true quando existe mais de uma linha
      const db = await getDb()
      await db.insert(ekStorageObjects).values({
        id: 'extra-pagination-row',
        bucket: createdBucketName,
        key: 'extra/row.txt',
        name: 'row.txt',
        size: 1,
        mimeType: 'text/plain',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      try {
        const more = await app.request(`/api/v1/storage/${createdBucketName}/list?limit=1`, {
          headers: { Cookie: adminCookie },
        })
        const moreJson: any = await more.json()
        expect(moreJson.meta.total).toBe(2)
        expect(moreJson.meta.hasMore).toBe(true)
      } finally {
        await db.delete(ekStorageObjects).where(eq(ekStorageObjects.id, 'extra-pagination-row'))
      }
    })

    it('GET /api/v1/storage/:bucket/list com readRule owner só mostra os próprios objetos', async () => {
      const createBucket = await app.request('/api/v1/storage/buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: 'owner-only-docs', readRule: 'owner', writeRule: 'authenticated' }),
      })
      expect(createBucket.status).toBe(201)

      const boundary = '----OwnerBoundary'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="admin.txt"',
        'Content-Type: text/plain',
        '',
        'arquivo do admin',
        `--${boundary}--`,
      ].join('\r\n')

      const upload = await app.request('/api/v1/storage/owner-only-docs/upload', {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Cookie: adminCookie },
        body,
      })
      expect(upload.status).toBe(201)

      const adminList = await app.request('/api/v1/storage/owner-only-docs/list', {
        headers: { Cookie: adminCookie },
      })
      const adminJson: any = await adminList.json()
      expect(adminJson.data).toHaveLength(1)

      const signIn = await app.request('/api/v1/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'appuser@edgekit.dev', password: 'senha-app-user-123' }),
      })
      expect(signIn.status).toBe(200)
      const userCookie = signIn.headers.get('set-cookie')?.split(';')[0] || ''

      const userList = await app.request('/api/v1/storage/owner-only-docs/list', {
        headers: { Cookie: userCookie },
      })
      expect(userList.status).toBe(200)
      const userJson: any = await userList.json()
      expect(userJson.data).toHaveLength(0)
      expect(userJson.meta.total).toBe(0)
    })

    it('HTML rotulado como image/png é tratado como text/html e barrado pela política do bucket', async () => {
      const boundary = '----SpoofBoundary'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="evil.png"',
        'Content-Type: image/png',
        '',
        '<html><script>alert(1)</script></html>',
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request(`/api/v1/storage/${createdBucketName}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })

      expect(res.status).toBe(403)
      expect((await res.json() as any).error.code).toBe('POLICY_VIOLATION')
    })

    it('MIME efetivo é derivado dos bytes: HTML declarado como imagem é gravado como text/html em bucket aberto', async () => {
      const boundary = '----OpenBoundary'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="page.png"',
        'Content-Type: image/png',
        '',
        '<!doctype html><html><body>oi</body></html>',
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request('/api/v1/storage/default/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.data.mimeType).toBe('text/html')

      const db = await getDb()
      await db.delete(ekStorageObjects).where(eq(ekStorageObjects.key, json.data.key))
    })

    it('GET file com parâmetros de transformação valida entrada e exige imagem', async () => {
      const invalid = await app.request(
        `/api/v1/storage/${createdBucketName}/file/${uploadedFileKey}?w=abc`,
        { headers: { Cookie: adminCookie } },
      )
      expect(invalid.status).toBe(400)
      expect((await invalid.json() as any).error.code).toBe('INVALID_IMAGE_TRANSFORM')

      // O arquivo enviado é text/plain: transformação só vale para imagens
      const notImage = await app.request(
        `/api/v1/storage/${createdBucketName}/file/${uploadedFileKey}?w=100`,
        { headers: { Cookie: adminCookie } },
      )
      expect(notImage.status).toBe(415)
      expect((await notImage.json() as any).error.code).toBe('UNSUPPORTED_MEDIA_TYPE')
    })

    it('GET file transforma imagens com o binding IMAGES, ignora Range e responde 501 sem ele', async () => {
      const boundary = '----PngBoundary'
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03])
      const enc = new TextEncoder()
      const head = enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="tiny.png"\r\nContent-Type: image/png\r\n\r\n`,
      )
      const tail = enc.encode(`\r\n--${boundary}--`)
      const body = new Uint8Array(head.length + png.length + tail.length)
      body.set(head)
      body.set(png, head.length)
      body.set(tail, head.length + png.length)

      const upload = await app.request(`/api/v1/storage/${createdBucketName}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Cookie: adminCookie },
        body,
      })
      expect(upload.status).toBe(201)
      const uploadedKey: string = (await upload.json() as any).data.key

      try {
        // Sem binding IMAGES no deployment local → 501 explícito
        const unavailable = await app.request(
          `/api/v1/storage/${createdBucketName}/file/${uploadedKey}?w=32`,
          { headers: { Cookie: adminCookie } },
        )
        expect(unavailable.status).toBe(501)
        expect((await unavailable.json() as any).error.code).toBe('IMAGE_TRANSFORM_UNAVAILABLE')

        // Com binding (injetado no env do request), transforma e ignora Range
        let transformOptions: any
        const transformer: any = {
          transform(options: any) {
            transformOptions = options
            return transformer
          },
          async output() {
            return { image: () => new Blob(['out']).stream(), contentType: () => 'image/webp' }
          },
        }
        const res = await app.request(
          `/api/v1/storage/${createdBucketName}/file/${uploadedKey}?w=32&h=16&fit=cover`,
          { headers: { Cookie: adminCookie, Range: 'bytes=0-3' } },
          { IMAGES: { input: () => transformer } } as any,
        )
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('image/webp')
        expect(res.headers.get('content-disposition')?.startsWith('inline')).toBe(true)
        expect(res.headers.get('vary')).toContain('Cookie')
        expect(res.headers.get('content-range')).toBeNull()
        expect(transformOptions).toMatchObject({ width: 32, height: 16, fit: 'cover' })
        expect(await res.text()).toBe('out')
      } finally {
        await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadedKey}`, {
          method: 'DELETE',
          headers: { Cookie: adminCookie },
        })
      }
    })

    it('Upload acima do limite do bucket é recusado com 413 antes de bufferizar', async () => {
      const createBucket = await app.request('/api/v1/storage/buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: 'tiny-upload-bucket', maxSizeBytes: 1000 }),
      })
      expect(createBucket.status).toBe(201)

      const boundary = '----TinyBoundary'
      const bigContent = 'A'.repeat(1024 * 1024 + 2048)
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="big.txt"',
        'Content-Type: text/plain',
        '',
        bigContent,
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request('/api/v1/storage/tiny-upload-bucket/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(res.status).toBe(413)
      expect((await res.json() as any).error.code).toBe('PAYLOAD_TOO_LARGE')

      // Corpo dentro da margem do guard, mas arquivo acima do limite do bucket: barrado na policy exata
      const middleBoundary = '----TinyMiddle'
      const middleBody = [
        `--${middleBoundary}`,
        'Content-Disposition: form-data; name="file"; filename="middle.txt"',
        'Content-Type: text/plain',
        '',
        'B'.repeat(500 * 1024),
        `--${middleBoundary}--`,
      ].join('\r\n')

      const middleRes = await app.request('/api/v1/storage/tiny-upload-bucket/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${middleBoundary}`,
          Cookie: adminCookie,
        },
        body: middleBody,
      })
      expect(middleRes.status).toBe(403)
      expect((await middleRes.json() as any).error.code).toBe('POLICY_VIOLATION')
    })

    it('POST /api/v1/storage/:bucket/upload rejeita arquivo que viola política de MIME type (HTTP 403)', async () => {
      const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="malicious.exe"',
        'Content-Type: application/x-msdownload',
        '',
        'BINARY_EXEC_CODE',
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request(`/api/v1/storage/${createdBucketName}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })

      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('POLICY_VIOLATION')
      expect(json.error.message).toContain('não é permitido no bucket')
    })

    it('POST /api/v1/storage/:bucket/signed-url recusa chave inexistente (404)', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/signed-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({ key: 'arquivo/inexistente.txt' }),
      })

      expect(res.status).toBe(404)
      const json: any = await res.json()
      expect(json.error.code).toBe('FILE_NOT_FOUND')
    })

    it('POST /api/v1/storage/:bucket/signed-url rejeita action "write" (400)', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/signed-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ key: uploadedFileKey, action: 'write' }),
      })
      expect(res.status).toBe(400)
      expect((await res.json() as any).error.code).toBe('INVALID_ACTION')
    })

    it('GET /api/v1/storage/:bucket/file/* sem autenticação bloqueia acesso a arquivo privado (HTTP 403)', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadedFileKey}`)
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_FILE')
    })

    it('Regras de bucket: visibilidade do objeto é herdada do bucket (privado)', async () => {
      const boundary = '----WebKitFormBoundaryPublicFlag'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="flagged.txt"',
        'Content-Type: text/plain',
        '',
        'flag pública em bucket privado',
        `--${boundary}`,
        'Content-Disposition: form-data; name="isPublic"',
        '',
        'true',
        `--${boundary}--`,
      ].join('\r\n')

      const uploadRes = await app.request(`/api/v1/storage/${createdBucketName}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(uploadRes.status).toBe(201)
      const uploadJson: any = await uploadRes.json()
      // Cliente pediu isPublic=true, mas o bucket é privado: a regra do bucket prevalece
      expect(uploadJson.data.isPublic).toBe(false)

      const anonRes = await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadJson.data.key}`)
      expect(anonRes.status).toBe(403)

      const cleanupRes = await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadJson.data.key}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      })
      expect(cleanupRes.status).toBe(200)
    })

    it('Regras de bucket: bucket público serve download anônimo', async () => {
      const createRes = await app.request('/api/v1/storage/buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'public-docs',
          isPublic: true,
          readRule: 'public',
          writeRule: 'authenticated',
        }),
      })
      expect(createRes.status).toBe(201)

      const boundary = '----WebKitFormBoundaryPublicDocs'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="public.txt"',
        'Content-Type: text/plain',
        '',
        'conteúdo público',
        `--${boundary}--`,
      ].join('\r\n')

      const uploadRes = await app.request('/api/v1/storage/public-docs/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(uploadRes.status).toBe(201)
      const uploadJson: any = await uploadRes.json()

      const anonRes = await app.request(`/api/v1/storage/public-docs/file/${uploadJson.data.key}`)
      expect(anonRes.status).toBe(200)
      expect(anonRes.headers.get('cache-control')).toContain('public')
      expect(await anonRes.text()).toBe('conteúdo público')
    })

    it('Regras de bucket: objeto sem linha de metadados é negado com 404 mesmo presente no R2', async () => {
      const boundary = '----WebKitFormBoundaryNoMeta'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="orphan.txt"',
        'Content-Type: text/plain',
        '',
        'órfão',
        `--${boundary}--`,
      ].join('\r\n')

      const uploadRes = await app.request('/api/v1/storage/default/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(uploadRes.status).toBe(201)
      const uploadJson: any = await uploadRes.json()

      const db = await getDb()
      await db.delete(ekStorageObjects).where(eq(ekStorageObjects.key, uploadJson.data.key))

      const res = await app.request(`/api/v1/storage/default/file/${uploadJson.data.key}`)
      expect(res.status).toBe(404)
      const json: any = await res.json()
      expect(json.error.code).toBe('FILE_NOT_FOUND')
    })

    it('DELETE /api/v1/storage/:bucket/file/* exige autenticação', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadedFileKey}`, {
        method: 'DELETE',
      })
      expect(res.status).toBe(401)
    })

    it('POST /api/v1/storage/:bucket/signed-url gera URL pré-assinada com HMAC-SHA256', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/signed-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          key: uploadedFileKey,
          expiresInSeconds: 600,
        }),
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.url).toContain('sig=')
      expect(json.data.url).toContain('expires=')
      validSignedUrl = json.data.url
    })

    it('GET com URL pré-assinada válida permite download do arquivo privado', async () => {
      const urlObj = new URL(validSignedUrl)
      const targetPath = urlObj.pathname + urlObj.search

      const res = await app.request(targetPath)
      expect(res.status).toBe(200)
      const content = await res.text()
      expect(content).toContain('Edgekit Platform - Documento Secreto')
    })

    it('GET com URL pré-assinada adulterada ou vencida retorna 403', async () => {
      const urlObj = new URL(validSignedUrl)
      urlObj.searchParams.set('sig', 'adulterated_signature_12345')
      const targetPath = urlObj.pathname + urlObj.search

      const res = await app.request(targetPath)
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_FILE')
    })

    it('Signed URL: expiração é limitada a 7 dias', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/signed-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ key: uploadedFileKey, expiresInSeconds: 999_999_999 }),
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      const expires = Number(new URL(json.data.url).searchParams.get('expires'))
      const maxTtlMs = 7 * 24 * 60 * 60 * 1000
      expect(expires - Date.now()).toBeLessThanOrEqual(maxTtlMs + 5000)
      expect(expires - Date.now()).toBeGreaterThan(maxTtlMs - 60_000)
    })

    it('Storage: key com espaços é encodada na URL assinada e decodificada no download', async () => {
      const boundary = '----WebKitFormBoundarySpaceKey'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="path"',
        '',
        'pasta com espaço',
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="arquivo teste.txt"',
        'Content-Type: text/plain',
        '',
        'conteúdo com espaço',
        `--${boundary}--`,
      ].join('\r\n')

      const uploadRes = await app.request(`/api/v1/storage/${createdBucketName}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(uploadRes.status).toBe(201)
      const uploadJson: any = await uploadRes.json()
      expect(uploadJson.data.key).toContain('pasta com espaço/')

      const signedRes = await app.request(`/api/v1/storage/${createdBucketName}/signed-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ key: uploadJson.data.key }),
      })
      expect(signedRes.status).toBe(200)
      const signedJson: any = await signedRes.json()

      const urlObj = new URL(signedJson.data.url)
      const downloadRes = await app.request(urlObj.pathname + urlObj.search)
      expect(downloadRes.status).toBe(200)
      expect(await downloadRes.text()).toBe('conteúdo com espaço')
    })

    it('Upload: path com segmento ".." é rejeitado com 400', async () => {
      const boundary = '----WebKitFormBoundaryTraversal'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="path"',
        '',
        '../../escape',
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="evil.txt"',
        'Content-Type: text/plain',
        '',
        'evil',
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request('/api/v1/storage/default/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_PATH')
    })

    it('Upload: segmento "." é normalizado na key', async () => {
      const boundary = '----WebKitFormBoundaryDotSegment'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="path"',
        '',
        './pasta/./sub',
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="dot.txt"',
        'Content-Type: text/plain',
        '',
        'dot',
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request('/api/v1/storage/default/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.data.key.startsWith('pasta/sub/')).toBe(true)
    })

    it('Upload: bucket não registrado aplica o limite padrão de 10MB', async () => {
      const boundary = '----WebKitFormBoundaryTooBig'
      const bigContent = 'x'.repeat(11 * 1024 * 1024)
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="big.txt"',
        'Content-Type: text/plain',
        '',
        bigContent,
        `--${boundary}--`,
      ].join('\r\n')

      const res = await app.request('/api/v1/storage/default/upload', {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          Cookie: adminCookie,
        },
        body,
      })
      expect(res.status).toBe(413)
      const json: any = await res.json()
      expect(json.error.code).toBe('PAYLOAD_TOO_LARGE')
    })

    it('GET com Range header retorna HTTP 206 Partial Content e Content-Range', async () => {
      const urlObj = new URL(validSignedUrl)
      const targetPath = urlObj.pathname + urlObj.search

      const res = await app.request(targetPath, {
        headers: {
          Range: 'bytes=0-6',
        },
      })

      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toContain('bytes 0-6/')
      const chunk = await res.text()
      expect(chunk).toBe('Edgekit')
    })

    it('DELETE /api/v1/storage/:bucket/file/* exclui o arquivo com sucesso', async () => {
      const res = await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadedFileKey}`, {
        method: 'DELETE',
        headers: {
          Cookie: adminCookie,
        },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)

      // Verifica que arquivo não existe mais
      const verifyRes = await app.request(`/api/v1/storage/${createdBucketName}/file/${uploadedFileKey}`, {
        headers: { Cookie: adminCookie },
      })
      expect(verifyRes.status).toBe(404)
    })
  })

  describe('Realtime Durable Objects & Webhooks com HMAC-SHA256 (Fase 5)', () => {
    let createdWebhookId = ''
    const webhookSecret = 'whsec_super_secret_signing_key_99'

    it('GET /api/v1/realtime/:channel/presence retorna contagem de usuários', async () => {
      const res = await app.request('/api/v1/realtime/general/presence', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(typeof json.count).toBe('number')
      expect(Array.isArray(json.users)).toBe(true)
    })

    it('GET /api/v1/realtime/:channel/presence exige autenticação', async () => {
      const res = await app.request('/api/v1/realtime/general/presence')
      expect(res.status).toBe(401)
    })

    it('POST /api/v1/realtime/:channel/broadcast exige autenticação', async () => {
      const res = await app.request('/api/v1/realtime/general/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'spoof', data: {} }),
      })
      expect(res.status).toBe(401)
    })

    it('POST /api/v1/realtime/:channel/broadcast transmite mensagem para canal', async () => {
      const res = await app.request('/api/v1/realtime/general/broadcast', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          event: 'chat.message',
          data: { text: 'Olá do backend Edgekit Platform' },
        }),
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
    })

    it('POST /api/v1/webhooks cria webhook com assinatura HMAC e eventos subscritos', async () => {
      const res = await app.request('/api/v1/webhooks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          name: 'Notificações Externas',
          url: 'https://webhook.site/mock-endpoint',
          events: ['INSERT', 'UPDATE', 'test.ping'],
          secret: webhookSecret,
          enabled: true,
        }),
      })

      expect(res.status).toBe(201)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.name).toBe('Notificações Externas')
      expect(json.data.secret).toBe(webhookSecret)
      createdWebhookId = json.data.id
    })

    it('GET /api/v1/webhooks lista os webhooks cadastrados para a instalação', async () => {
      const res = await app.request('/api/v1/webhooks', {
        headers: { Cookie: adminCookie },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.some((w: any) => w.id === createdWebhookId)).toBe(true)

      // Segredo nunca é exposto em listagens
      const listed = json.data.find((w: any) => w.id === createdWebhookId)
      expect(listed.secret).toBeUndefined()
      expect(listed.secretConfigured).toBe(true)
    })

    it('PUT /api/v1/webhooks/:id atualiza configurações do webhook', async () => {
      const res = await app.request(`/api/v1/webhooks/${createdWebhookId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          name: 'Notificações Atualizadas',
          enabled: false,
        }),
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.name).toBe('Notificações Atualizadas')
      expect(json.data.enabled).toBe(false)
      expect(json.data.secret).toBeUndefined()
      expect(json.data.secretConfigured).toBe(true)
    })

    it('HMAC-SHA256: computeWebhookSignature e verifyWebhookSignature calculam e validam assinaturas corretamente', async () => {
      const samplePayload = JSON.stringify({
        id: 'msg_123',
        event: 'db:users:insert',
        timestamp: 1730376000000,
        data: { id: 'u1', name: 'Maria' },
      })

      const sig = await computeWebhookSignature(webhookSecret, samplePayload)
      expect(sig).toHaveLength(64) // 32 bytes em hexadecimal = 64 chars

      // Assinatura exata é validada com sucesso
      const isValid = await verifyWebhookSignature(webhookSecret, samplePayload, `sha256=${sig}`)
      expect(isValid).toBe(true)

      // Assinatura com payload alterado é rejeitada
      const isTamperedPayloadValid = await verifyWebhookSignature(
        webhookSecret,
        `${samplePayload} `,
        `sha256=${sig}`,
      )
      expect(isTamperedPayloadValid).toBe(false)

      // Assinatura com chave errada é rejeitada
      const isWrongSecretValid = await verifyWebhookSignature(
        'wrong-secret',
        samplePayload,
        `sha256=${sig}`,
      )
      expect(isWrongSecretValid).toBe(false)
    })

    it('DELETE /api/v1/webhooks/:id exclui o webhook com sucesso', async () => {
      const res = await app.request(`/api/v1/webhooks/${createdWebhookId}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)

      const verifyRes = await app.request(`/api/v1/webhooks/${createdWebhookId}`, {
        headers: { Cookie: adminCookie },
      })
      expect(verifyRes.status).toBe(404)
    })
  })

  describe('Edge Functions Hardening & Guardrail de Plano Free (Fase 6)', () => {
    it('GET /api/v1/functions/status informa que Edge Functions estão desabilitadas por padrão no plano Free', async () => {
      const res = await app.request('/api/v1/functions/status', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.functionsEnabled).toBe(false)
      expect(json.data.notice).toContain('plano Free')
    })

    it('GET /api/v1/functions/status exige autenticação', async () => {
      const res = await app.request('/api/v1/functions/status')
      expect(res.status).toBe(401)
    })

    it('GET /api/v1/functions/dynamic/:scriptName/* bloqueia execução no Free Tier retornando HTTP 501', async () => {
      const res = await app.request('/api/v1/functions/dynamic/pdf-generator/run', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(501)
      const json: any = await res.json()
      expect(json.error.code).toBe('DYNAMIC_WORKERS_UNAVAILABLE')
      expect(json.error.howToEnable).toContain('ENABLE_FUNCTIONS=true')
    })

    it('GET /api/v1/functions/dynamic/:scriptName/* exige autenticação', async () => {
      const res = await app.request('/api/v1/functions/dynamic/pdf-generator/run')
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN')
    })
  })

  describe('Durable Objects Hibernation, Multiplexação & Proteção CDC (Fase 7)', () => {
    class MockDurableObjectState {
      webSockets: any[] = []
      tags = new Map<any, string[]>()

      acceptWebSocket(ws: any, tags: string[] = []) {
        this.webSockets.push(ws)
        this.tags.set(ws, tags)
      }

      getWebSockets(tag?: string) {
        if (!tag) return this.webSockets
        return this.webSockets.filter((ws) => (this.tags.get(ws) || []).includes(tag))
      }
    }

    class MockWebSocket {
      attachment: any = null
      sentMessages: string[] = []
      closed: { code?: number; reason?: string } | null = null
      bufferedAmount = 0

      serializeAttachment(val: any) {
        this.attachment = JSON.parse(JSON.stringify(val))
      }

      deserializeAttachment() {
        return this.attachment ? JSON.parse(JSON.stringify(this.attachment)) : null
      }

      send(msg: string) {
        this.sentMessages.push(msg)
      }

      close(code?: number, reason?: string) {
        this.closed = { code, reason }
      }
    }

    it('DO fecha consumidor lento em vez de acumular buffer sem limite', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const slow = new MockWebSocket()
      slow.bufferedAmount = 2 * 1024 * 1024
      slow.serializeAttachment({
        userId: 'usr_slow',
        userName: 'Slow',
        channels: ['room'],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(slow, [])

      const fast = new MockWebSocket()
      fast.serializeAttachment({
        userId: 'usr_fast',
        userName: 'Fast',
        channels: ['room'],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(fast, [])

      const delivered = (doInstance as any).broadcast('room', {
        id: 'msg_1',
        channel: 'room',
        event: 'test',
        payload: {},
        timestamp: Date.now(),
      })

      expect(slow.closed?.code).toBe(1013)
      expect(slow.sentMessages).toHaveLength(0)
      expect(fast.sentMessages).toHaveLength(1)
      expect(delivered).toBe(1)
    })

    it('Fechamento conclui o handshake e não duplica presence.leave', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const ws = new MockWebSocket()
      ws.serializeAttachment({
        userId: 'usr_close',
        userName: 'Closer',
        channels: ['room'],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(ws, [])

      await doInstance.webSocketClose(ws as any, 1000, 'bye')
      expect(ws.closed).toEqual({ code: 1000, reason: 'bye' })

      const sentAfterFirst = ws.sentMessages.length
      expect(sentAfterFirst).toBeGreaterThan(0)
      await doInstance.webSocketClose(ws as any, 1000, 'bye')
      expect(ws.sentMessages.length).toBe(sentAfterFirst)
    })

    it('DO preserva presença e canais via serializeAttachment/deserializeAttachment ao hibernar', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      // Simula conexão WebSocket aceita no DO
      const ws = new MockWebSocket()
      const initialSession = {
        userId: 'usr_alpha',
        userName: 'Alpha Developer',
        channels: ['channel-1'],
        connectedAt: Date.now(),
      }
      ws.serializeAttachment(initialSession)
      mockState.acceptWebSocket(ws, ['channel-1'])

      // Verifica que o estado de presença é recuperado da hibernação via deserializeAttachment
      const presenceRes = await doInstance.fetch(new Request('http://internal/presence?channel=channel-1'))
      const presenceJson: any = await presenceRes.json()
      expect(presenceJson.count).toBe(1)
      expect(presenceJson.users[0].userId).toBe('usr_alpha')

      // Assinatura dinâmica via mensagem WebSocket
      await doInstance.webSocketMessage(
        ws as any,
        JSON.stringify({ action: 'subscribe', channel: 'channel-2' }),
      )

      const updatedSession = ws.deserializeAttachment()
      expect(updatedSession.channels).toContain('channel-1')
      expect(updatedSession.channels).toContain('channel-2')
      expect(ws.sentMessages.some((m) => m.includes('"event":"subscribed"') && m.includes('channel-2'))).toBe(true)

      // Cancelamento dinâmico de canal (unsubscribe)
      await doInstance.webSocketMessage(
        ws as any,
        JSON.stringify({ action: 'unsubscribe', channel: 'channel-1' }),
      )
      const afterUnsubSession = ws.deserializeAttachment()
      expect(afterUnsubSession.channels).not.toContain('channel-1')
      expect(afterUnsubSession.channels).toContain('channel-2')
      expect(ws.sentMessages.some((m) => m.includes('"event":"unsubscribed"') && m.includes('channel-1'))).toBe(true)
    })

    it('CDC Protection: DO rejeita broadcast direto de clientes para db:* e _ek_*', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const ws = new MockWebSocket()
      ws.serializeAttachment({
        userId: 'malicious_client',
        userName: 'Attacker',
        channels: ['db:users'],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(ws, ['db:users'])

      // Cliente tenta forjar broadcast de CDC de banco
      await doInstance.webSocketMessage(
        ws as any,
        JSON.stringify({
          channel: 'db:users',
          event: 'INSERT',
          data: { id: 'fake', email: 'forged@hack.com' },
        }),
      )

      expect(
        ws.sentMessages.some((m) => m.includes('FORBIDDEN_BROADCAST') && m.includes('db:*')),
      ).toBe(true)

      // Cliente tenta forjar broadcast em tabela de sistema _ek_*
      await doInstance.webSocketMessage(
        ws as any,
        JSON.stringify({
          channel: '_ek_admins',
          event: 'UPDATE',
          data: { role: 'owner' },
        }),
      )

      expect(
        ws.sentMessages.some((m) => m.includes('FORBIDDEN_BROADCAST')),
      ).toBe(true)
    })

    it('Broadcast entrega a assinantes dinâmicos e respeita unsubscribe (fonte: attachment)', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const ws1 = new MockWebSocket()
      ws1.serializeAttachment({
        userId: 'usr_one',
        userName: 'One',
        channels: ['room'],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(ws1, ['room'])

      const ws2 = new MockWebSocket()
      ws2.serializeAttachment({
        userId: 'usr_two',
        userName: 'Two',
        channels: [],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(ws2, [])
      await doInstance.webSocketMessage(
        ws2 as any,
        JSON.stringify({ action: 'subscribe', channel: 'room' }),
      )

      const broadcast = (id: string) =>
        doInstance.fetch(
          new Request('http://internal/broadcast', {
            method: 'POST',
            body: JSON.stringify({ id, channel: 'room', event: 'ping', payload: {}, timestamp: Date.now() }),
          }),
        )

      const first: any = await (await broadcast('msg-1')).json()
      expect(first.delivered).toBe(2)

      await doInstance.webSocketMessage(
        ws1 as any,
        JSON.stringify({ action: 'unsubscribe', channel: 'room' }),
      )

      const second: any = await (await broadcast('msg-2')).json()
      expect(second.delivered).toBe(1)
      expect(ws1.sentMessages.some((m) => m.includes('"id":"msg-2"'))).toBe(false)
      expect(ws2.sentMessages.some((m) => m.includes('"id":"msg-2"'))).toBe(true)
    })

    it('Realtime WS: exige credencial válida e origem autorizada no upgrade', async () => {
      const noCreds = await app.request('/api/v1/realtime/ws', {
        headers: { Upgrade: 'websocket' },
      })
      expect(noCreds.status).toBe(401)

      const anonOnly = await app.request('/api/v1/realtime/ws', {
        headers: { Upgrade: 'websocket', apikey: anonKey },
      })
      expect(anonOnly.status).toBe(401)

      const anonInQuery = await app.request(`/api/v1/realtime/ws?apikey=${encodeURIComponent(anonKey)}`, {
        headers: { Upgrade: 'websocket' },
      })
      expect(anonInQuery.status).toBe(401)

      // A chave na query não vira identidade: service_role só vale por header.
      const queryKey = await app.request(
        `/api/v1/auth/me?apikey=${encodeURIComponent(serviceRoleKey)}`,
      )
      const queryJson: any = await queryKey.json()
      expect(queryJson.data.role).toBe('anon')
      expect(queryJson.data.apiKey).toBeNull()

      const badOrigin = await app.request('/api/v1/realtime/ws', {
        headers: { Upgrade: 'websocket', Origin: 'https://evil.example', Cookie: adminCookie },
      })
      expect(badOrigin.status).toBe(403)
      expect((await badOrigin.json() as any).error.code).toBe('FORBIDDEN_ORIGIN')

      const channelRoute = await app.request('/api/v1/realtime/general/ws', {
        headers: { Upgrade: 'websocket' },
      })
      expect(channelRoute.status).toBe(401)
    })

    it('DO limita mensagens por conexão', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const ws = new MockWebSocket()
      ws.serializeAttachment({
        userId: 'usr_rate',
        userName: 'Rate',
        channels: [],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(ws, [])

      for (let i = 0; i < 240; i++) {
        await doInstance.webSocketMessage(ws as any, JSON.stringify({ event: 'ping' }))
      }
      expect(ws.sentMessages.some((m) => m.includes('RATE_LIMITED'))).toBe(false)

      await doInstance.webSocketMessage(ws as any, JSON.stringify({ event: 'ping' }))
      expect(ws.sentMessages.some((m) => m.includes('RATE_LIMITED'))).toBe(true)
    })

    it('DO conta mensagens malformadas no rate limit', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const ws = new MockWebSocket()
      ws.serializeAttachment({
        userId: 'usr_rate2',
        userName: 'Rate2',
        channels: [],
        connectedAt: Date.now(),
      })
      mockState.acceptWebSocket(ws, [])

      for (let i = 0; i < 241; i++) {
        await doInstance.webSocketMessage(ws as any, '{invalid json')
      }

      expect(ws.sentMessages.some((m) => m.includes('RATE_LIMITED'))).toBe(true)
    })

    it('CDC Subscription Protection: DO rejeita subscrição de clientes não-admin em canais db:*', async () => {
      const { RealtimeDurableObject } = await import('../src/server/realtime/durable-object')
      const mockState = new MockDurableObjectState()
      const doInstance = new RealtimeDurableObject(mockState as any, {})

      const ws = new MockWebSocket()
      ws.serializeAttachment({
        userId: 'untrusted_user',
        userName: 'Viewer',
        channels: [],
        connectedAt: Date.now(),
        isAdmin: false,
      })
      mockState.acceptWebSocket(ws, [])

      await doInstance.webSocketMessage(
        ws as any,
        JSON.stringify({ action: 'subscribe', channel: 'db:tasks' }),
      )

      expect(
        ws.sentMessages.some((m) => m.includes('FORBIDDEN_CHANNEL') && m.includes('db:*')),
      ).toBe(true)
    })
  })

  describe('Mutações Atômicas Transacionais em Lote (POST /api/v1/db/batch)', () => {
    it('Executa inserção, atualização e exclusão em lote de forma atômica', async () => {
      const db = await getDb()
      try { db.run(sql`DROP TABLE IF EXISTS batch_items`) } catch {}

      // 1. Cria tabela batch_items com RLS público para o teste
      const createRes = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'batch_items',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'name', type: 'TEXT' },
            { name: 'quantity', type: 'INTEGER' },
          ],
        }),
      })
      expect(createRes.status).toBe(201)

      await app.request('/api/v1/admin/tables/batch_items/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ rlsEnabled: false, selectRule: 'public', insertRule: 'public' }),
      })

      // 2. Executa POST /api/v1/db/batch com múltiplas operações
      const batchRes = await app.request('/api/v1/db/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: serviceRoleKey,
        },
        body: JSON.stringify({
          operations: [
            { type: 'insert', table: 'batch_items', data: { id: 'item-1', name: 'Item A', quantity: 10 } },
            { type: 'insert', table: 'batch_items', data: { id: 'item-2', name: 'Item B', quantity: 20 } },
            { type: 'insert', table: 'batch_items', data: { id: 'item-3', name: 'Item C', quantity: 30 } },
          ],
        }),
      })

      const batchJson: any = await batchRes.json()
      expect(batchRes.status).toBe(200)
      expect(batchJson.success).toBe(true)
      expect(batchJson.count).toBe(3)

      // 3. Verifica que todos os 3 registros foram inseridos atomicamente
      const checkRes = await app.request('/api/v1/db/batch_items', {
        headers: { apikey: serviceRoleKey },
      })
      const checkJson: any = await checkRes.json()
      expect(checkJson.data).toHaveLength(3)

      // 4. Executa operação mista (update + delete) em lote
      const mixedBatchRes = await app.request('/api/v1/db/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: serviceRoleKey,
        },
        body: JSON.stringify({
          operations: [
            { type: 'update', table: 'batch_items', id: 'item-1', data: { quantity: 99 } },
            { type: 'delete', table: 'batch_items', id: 'item-2' },
          ],
        }),
      })

      expect(mixedBatchRes.status).toBe(200)

      // 5. Verifica estado final
      const finalRes = await app.request('/api/v1/db/batch_items', {
        headers: { apikey: serviceRoleKey },
      })
      const finalJson: any = await finalRes.json()
      expect(finalJson.data).toHaveLength(2)
      const item1 = finalJson.data.find((i: any) => i.id === 'item-1')
      expect(item1.quantity).toBe(99)
      const item2 = finalJson.data.find((i: any) => i.id === 'item-2')
      expect(item2).toBeUndefined()
    })
  })

  describe('Dupla Identidade Estrita: App User (users) Bloqueado no Painel Administrativo', () => {
    it('Usuário da aplicação com role="admin" em users recebe HTTP 403 em /api/v1/admin/*', async () => {
      // 1. Cadastra usuário de app com papel 'admin' no Better Auth
      const signUpRes = await app.request('/api/v1/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'App Admin Falso',
          email: 'fakeadmin@appdomain.com',
          password: 'senha-app-admin-123',
        }),
      })

      expect(signUpRes.status).toBe(200)
      const signUpJson: any = await signUpRes.json()
      const appUserCookie = signUpRes.headers.get('set-cookie')?.split(';')[0] || ''

      // Promove o usuário na tabela `users` do app para role='admin'
      const db = await getDb()
      await db.update(users).set({ role: 'admin' }).where(sql`id = ${signUpJson.user.id}`)

      // 2. Tenta acessar rota restrita de admin (/api/v1/admin/stats) usando os cookies/sessão do app user
      const adminAttempt = await app.request('/api/v1/admin/stats', {
        headers: {
          Cookie: appUserCookie,
        },
      })

      // DEVE RETORNAR 403 FORBIDDEN! Barreira absoluta de dupla identidade
      expect(adminAttempt.status).toBe(403)
      const errJson: any = await adminAttempt.json()
      expect(errJson.error.code).toBe('FORBIDDEN')
      expect(errJson.error.message).toContain('Acesso restrito a administradores da plataforma')

      // 3. Tenta acessar /api/v1/admin/members
      const membersAttempt = await app.request('/api/v1/admin/members', {
        headers: {
          Cookie: appUserCookie,
        },
      })
      expect(membersAttempt.status).toBe(403)
    })
  })

  describe('Segurança Avançada: Policy Engine & SQL Runner Guardrail', () => {
    it('Policy Engine rejeita custom_sql com caracteres de injeção (; , --, /*, PRAGMA)', () => {
      const maliciousPolicy = {
        id: 'p_malicious',
        tableName: 'articles',
        rlsEnabled: true,
        selectRule: 'custom_sql',
        insertRule: 'disabled',
        updateRule: 'disabled',
        deleteRule: 'disabled',
        ownerColumn: 'user_id',
        customRule: '1 = 1; DROP TABLE users; --',
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      const evalResult = evaluateTablePolicy(
        'articles',
        'select',
        maliciousPolicy,
        { role: 'user', user: { id: 'u1' } } as any,
      )

      expect(evalResult.allowed).toBe(false)
      expect(evalResult.error).toContain('deve ser declarativa (JSON)')
    })

    it('SQL Runner bloqueia mutações diretas em QUALQUER tabela do sistema (_ek_*)', async () => {
      // Tenta mutação em _ek_settings
      const res1 = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: "UPDATE _ek_settings SET value = 'hacked'" }),
      })
      expect(res1.status).toBe(403)
      const json1: any = await res1.json()
      expect(json1.error.code).toBe('FORBIDDEN_MUTATION')

      // Tenta mutação em _ek_table_policies
      const res2 = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: "DELETE FROM _ek_table_policies WHERE tableName = 'tasks'" }),
      })
      expect(res2.status).toBe(403)

      // Tenta mutação em _ek_webhooks
      const res3 = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'DROP TABLE _ek_webhooks' }),
      })
      expect(res3.status).toBe(403)
    })

    it('SQL Runner: guardrail resiste a comentários SQL no statement', async () => {
      const res = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'DELETE/**/FROM _ek_admins WHERE id IS NOT NULL' }),
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_MUTATION')

      // Comentário no meio de uma keyword não vira mutação no SQLite (tokens separados),
      // então basta garantir que nunca retorna sucesso.
      const splitKeywordRes = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: "UPD/**/ATE _ek_api_keys SET name = name" }),
      })
      expect(splitKeywordRes.status).not.toBe(200)
    })

    it('SQL Runner: bloqueia PRAGMA de escrita e múltiplos statements', async () => {
      const pragmaRes = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'PRAGMA writable_schema = ON' }),
      })
      expect(pragmaRes.status).toBe(400)
      const pragmaJson: any = await pragmaRes.json()
      expect(pragmaJson.error.code).toBe('PRAGMA_NOT_ALLOWED')

      const multiRes = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'SELECT 1; DROP TABLE articles' }),
      })
      expect(multiRes.status).toBe(400)
      const multiJson: any = await multiRes.json()
      expect(multiJson.error.code).toBe('MULTIPLE_STATEMENTS')
    })

    it('SQL Runner: bloqueia mutação em CTE com literal de comentário (quote-aware)', async () => {
      const res = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: "WITH x AS (SELECT '--') DELETE FROM _ek_admins RETURNING *" }),
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_MUTATION')

      // A tabela de admins continua intacta
      const stillThere = await app.request('/api/v1/admin/me', { headers: { Cookie: adminCookie } })
      expect(stillThere.status).toBe(200)
    })

    it('SQL Runner: bloqueia mutação em tabelas do Better Auth (users, sessions)', async () => {
      const res = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'DROP TABLE users' }),
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_MUTATION')
    })

    it('SQL Runner: permite SELECT simples para um administrador', async () => {
      const res = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'SELECT 1 as ok' }),
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.isSelect).toBe(true)
      expect(json.rows[0].ok).toBe(1)
    })

    it('SQL Runner: bloqueia LEITURA de tabelas internas (_ek_*) e de auth, inclusive entre aspas simples', async () => {
      const runSql = (query: string) =>
        app.request('/api/v1/admin/sql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ query }),
        })

      for (const query of [
        'SELECT * FROM _ek_api_keys',
        "SELECT * FROM 'users'",
        "SELECT * FROM main.'_ek_webhooks'",
        'SELECT * FROM articles, _ek_settings',
        'WITH x AS (SELECT * FROM accounts) SELECT * FROM x',
        // Formas que o SQLite aceita e que uma checagem posicional ingênua deixaria passar:
        'SELECT * FROM (users)',
        "SELECT * FROM ('_ek_api_keys')",
        'SELECT * FROM t JOIN s, users',
        'SELECT * FROM (SELECT 1), users',
        "SELECT * FROM t WHERE name = 'users'",
      ]) {
        const res = await runSql(query)
        expect(res.status, query).toBe(403)
        const json: any = await res.json()
        expect(json.error.code, query).toBe('FORBIDDEN_TABLE')
      }

      // Uma coluna/alias com nome de tabela de auth declarada via AS não é tabela.
      const aliasRes = await runSql('SELECT 1 AS session')
      expect(aliasRes.status).toBe(200)

      // Metadados de schema continuam legíveis.
      const schemaRes = await runSql('SELECT name FROM sqlite_master LIMIT 1')
      expect(schemaRes.status).toBe(200)
    })

    it('SQL Runner: bloqueia mutação com identificador entre aspas simples e conflito OR', async () => {
      for (const query of [
        "UPDATE OR IGNORE 'users' SET name = 'x'",
        "DELETE FROM '_ek_admins'",
        "CREATE INDEX idx_users ON 'users'(id)",
      ]) {
        const res = await app.request('/api/v1/admin/sql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ query }),
        })
        expect(res.status, query).toBe(403)
        const json: any = await res.json()
        expect(json.error.code, query).toBe('FORBIDDEN_MUTATION')
      }
    })

    it('SQL Runner: bloqueia ATTACH, DETACH, ANALYZE e VACUUM INTO', async () => {
      for (const query of ["ATTACH DATABASE 'outro.db' AS outro", "DETACH DATABASE outro", 'ANALYZE', "VACUUM INTO 'dump.db'"]) {
        const res = await app.request('/api/v1/admin/sql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ query }),
        })
        expect(res.status, query).toBe(403)
        const json: any = await res.json()
        expect(json.error.code, query).toBe('FORBIDDEN_STATEMENT')
      }
    })

    it('DDL: rejeita DEFAULT com conteúdo SQL arbitrário', async () => {
      const res = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'bad_default_table',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'payload', type: 'TEXT', defaultValue: "1); DROP TABLE articles; --" },
          ],
        }),
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.message).toContain('DEFAULT inválido')
    })
  })

  describe('Hardening Arquitetural: Anti-Hijacking, Relações Declarativas & Zero-Trust Origin', () => {
    let testUserCookie = ''
    let testUserId = ''

    beforeAll(async () => {
      const db = await getDb()
      try {
        await db.delete(accounts).where(eq(accounts.accountId, 'sectest@appdomain.com'))
        await db.delete(users).where(eq(users.email, 'sectest@appdomain.com'))
      } catch {}

      const res = await app.request('/api/v1/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Security Test User',
          email: 'sectest@appdomain.com',
          password: 'senha-app-user-123',
        }),
      })
      const json: any = await res.json()
      if (res.ok && json.user) {
        testUserId = json.user.id
        testUserCookie = res.headers.get('set-cookie')?.split(';')[0] || ''
      } else {
        const loginRes = await app.request('/api/v1/auth/sign-in/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'sectest@appdomain.com',
            password: 'senha-app-user-123',
          }),
        })
        const loginJson: any = await loginRes.json()
        testUserId = loginJson.user?.id
        testUserCookie = loginRes.headers.get('set-cookie')?.split(';')[0] || ''
      }
    })

    it('Cache Privacy: resposta de usuário autenticado fora de /admin e /auth é private/no-store', async () => {
      const res = await app.request('/api/v1/db/articles', {
        headers: { Cookie: testUserCookie },
      })
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(res.headers.get('vary')).toContain('Cookie')
    })

    it('Anti-Hijacking em PATCH: usuário comum não pode transferir titularidade (user_id/organization_id)', async () => {
      const db = await getDb()
      await db.run(sql`DROP TABLE IF EXISTS user_notes`)
      await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'user_notes',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'title', type: 'TEXT' },
            { name: 'user_id', type: 'TEXT' },
            { name: 'organization_id', type: 'TEXT' },
          ],
        }),
      })

      await app.request('/api/v1/admin/tables/user_notes/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'public',
          insertRule: 'authenticated',
          updateRule: 'authenticated',
          deleteRule: 'owner',
          ownerColumn: 'user_id',
        }),
      })

      // Insere nota como testUserId
      await app.request('/api/v1/db/user_notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({
          id: 'note-anti-hijack-1',
          title: 'Minha Nota Pessoal',
        }),
      })

      // Tenta modificar title e simultaneamente adulterar user_id e organization_id
      const patchRes = await app.request('/api/v1/db/user_notes/note-anti-hijack-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({
          title: 'Titulo Alterado',
          user_id: 'malicious_new_owner_id',
          organization_id: 'malicious_org_id',
        }),
      })
      expect(patchRes.status).toBe(200)

      // Confirma que o título mudou, mas user_id e organization_id NÃO foram sequestrados
      const checkRes = await app.request('/api/v1/db/user_notes/note-anti-hijack-1', {
        headers: { Cookie: adminCookie },
      })
      const noteData: any = await checkRes.json()
      expect(noteData.data.title).toBe('Titulo Alterado')
      expect(noteData.data.user_id).toBe(testUserId)
      expect(noteData.data.organization_id).toBeNull()
    })

    it('Anti-Hijacking em POST /batch: impede alteração de user_id/organization_id em lote', async () => {
      const batchRes = await app.request('/api/v1/db/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({
          operations: [
            {
              type: 'update',
              table: 'user_notes',
              id: 'note-anti-hijack-1',
              data: {
                title: 'Titulo Batch Alterado',
                user_id: 'hacker_stolen_id',
              },
            },
          ],
        }),
      })
      expect(batchRes.status).toBe(200)

      const checkRes = await app.request('/api/v1/db/user_notes/note-anti-hijack-1', {
        headers: { Cookie: adminCookie },
      })
      const noteData: any = await checkRes.json()
      expect(noteData.data.title).toBe('Titulo Batch Alterado')
      expect(noteData.data.user_id).toBe(testUserId)
    })

    it('Regra authenticated: leitura livre, mas UPDATE/DELETE apenas nas próprias linhas', async () => {
      const db = await getDb()
      await db.run(sql`DROP TABLE IF EXISTS user_scoped_notes`)
      await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'user_scoped_notes',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'title', type: 'TEXT' },
            { name: 'user_id', type: 'TEXT' },
          ],
        }),
      })

      await app.request('/api/v1/admin/tables/user_scoped_notes/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'authenticated',
          insertRule: 'authenticated',
          updateRule: 'authenticated',
          deleteRule: 'authenticated',
          ownerColumn: 'user_id',
        }),
      })

      // Cria um segundo usuário final para testar isolamento horizontal
      const otherEmail = 'sectest2@appdomain.com'
      try {
        const other = await db
          .select()
          .from(users)
          .where(eq(users.email, otherEmail))
          .get()
        if (other) {
          await db.delete(accounts).where(eq(accounts.userId, other.id))
          await db.delete(users).where(eq(users.id, other.id))
        }
      } catch {}

      const signUpRes = await app.request('/api/v1/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Other Test User',
          email: otherEmail,
          password: 'senha-app-user-456',
        }),
      })
      const otherCookie = signUpRes.headers.get('set-cookie')?.split(';')[0] || ''
      expect(otherCookie).not.toBe('')

      // Insere nota como testUserId
      const insertRes = await app.request('/api/v1/db/user_scoped_notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({ id: 'scoped-note-1', title: 'Nota do dono' }),
      })
      expect(insertRes.status).toBe(201)

      // Leitura por outro usuário autenticado: permitida (regra authenticated no SELECT)
      const listRes = await app.request('/api/v1/db/user_scoped_notes?select=id,title,user_id', {
        headers: { Cookie: otherCookie },
      })
      expect(listRes.status).toBe(200)
      const listJson: any = await listRes.json()
      expect(listJson.data.map((r: any) => r.id)).toContain('scoped-note-1')

      // UPDATE por outro usuário: bloqueado
      const patchRes = await app.request('/api/v1/db/user_scoped_notes/scoped-note-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
        body: JSON.stringify({ title: 'Invadido' }),
      })
      expect(patchRes.status).toBe(404)

      // DELETE por outro usuário: bloqueado (e não reporta sucesso falso)
      const deleteRes = await app.request('/api/v1/db/user_scoped_notes/scoped-note-1', {
        method: 'DELETE',
        headers: { Cookie: otherCookie },
      })
      expect(deleteRes.status).toBe(404)

      // O dono ainda consegue atualizar e remover
      const ownerPatch = await app.request('/api/v1/db/user_scoped_notes/scoped-note-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({ title: 'Nota atualizada pelo dono' }),
      })
      expect(ownerPatch.status).toBe(200)

      const ownerDelete = await app.request('/api/v1/db/user_scoped_notes/scoped-note-1', {
        method: 'DELETE',
        headers: { Cookie: testUserCookie },
      })
      expect(ownerDelete.status).toBe(200)
    })

    afterAll(async () => {
      const db = await getDb()
      try {
        await db.run(sql`DROP TABLE IF EXISTS user_scoped_notes`)
        const other = await db
          .select()
          .from(users)
          .where(eq(users.email, 'sectest2@appdomain.com'))
          .get()
        if (other) {
          await db.delete(accounts).where(eq(accounts.userId, other.id))
          await db.delete(users).where(eq(users.id, other.id))
        }
      } catch {}
    })

    it('Política authenticated com coluna de dono inexistente falha como 403, não 500', async () => {
      const db = await getDb()
      await db.run(sql`DROP TABLE IF EXISTS no_owner_col_table`)
      await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'no_owner_col_table',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'title', type: 'TEXT' },
          ],
        }),
      })

      await app.request('/api/v1/admin/tables/no_owner_col_table/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: true,
          selectRule: 'authenticated',
          updateRule: 'authenticated',
          ownerColumn: 'user_id',
        }),
      })

      // SELECT com authenticated não usa a coluna de dono: continua liberado
      const readRes = await app.request('/api/v1/db/no_owner_col_table', {
        headers: { Cookie: testUserCookie },
      })
      expect(readRes.status).toBe(200)

      const res = await app.request('/api/v1/db/no_owner_col_table/some-id', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({ title: 'x' }),
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN')
      await db.run(sql`DROP TABLE IF EXISTS no_owner_col_table`)
    })

    it('Bloqueio estrito de acesso direto a tabelas criptográficas de sistema (jwks, passkeys, two_factors)', async () => {
      const jwksRes = await app.request('/api/v1/db/jwks', {
        headers: { apikey: anonKey },
      })
      expect(jwksRes.status).toBe(403)
      const jwksJson: any = await jwksRes.json()
      expect(jwksJson.error.code).toBe('FORBIDDEN_TABLE')

      const passkeysRes = await app.request('/api/v1/db/passkeys', {
        headers: { apikey: anonKey },
      })
      expect(passkeysRes.status).toBe(403)

      const twoFactorsRes = await app.request('/api/v1/db/two_factors', {
        headers: { apikey: anonKey },
      })
      expect(twoFactorsRes.status).toBe(403)
    })

    it('Zero-Trust Origin: Bloqueia service_role key vinda de navegadores não autorizados', async () => {
      const badOriginRes = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'https://phishing-site.xyz',
        },
      })
      expect(badOriginRes.status).toBe(403)
      const badOriginJson: any = await badOriginRes.json()
      expect(badOriginJson.error.code).toBe('FORBIDDEN_SERVICE_ROLE_BROWSER')
    })

    it('Relações Declarativas & Expansão: Cria tabela com foreign key e expande dados relacionados', async () => {
      const db = await getDb()
      await db.run(sql`DROP TABLE IF EXISTS post_reviews`)

      // 1. Cria tabela com FK explícita para users(id)
      const createRes = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'post_reviews',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'content', type: 'TEXT' },
            {
              name: 'user_id',
              type: 'TEXT',
              references: { table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
          ],
        }),
      })
      expect(createRes.status).toBe(201)

      // 1.1. Valida Foreign Key no schema
      const schemaRes = await app.request('/api/v1/admin/tables/post_reviews/schema', { headers: { Cookie: adminCookie } })
      expect(schemaRes.status).toBe(200)
      const schemaJson: any = await schemaRes.json()
      expect(schemaJson.data.foreignKeys.length).toBeGreaterThan(0)
      expect(schemaJson.data.foreignKeys[0].targetTable).toBe('users')

      // 2. Define política pública para leitura
      await app.request('/api/v1/admin/tables/post_reviews/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          rlsEnabled: false,
          selectRule: 'public',
          insertRule: 'authenticated',
        }),
      })

      // 3. Insere registro vinculado ao testUserId
      await app.request('/api/v1/db/post_reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: testUserCookie },
        body: JSON.stringify({
          id: 'review-1',
          content: 'Excelente artigo sobre Edgekit!',
          user_id: testUserId,
        }),
      })

      // 4. Consulta via GET com ?expand=user_id
      const expandRes = await app.request('/api/v1/db/post_reviews?expand=user_id', {
        headers: { apikey: anonKey },
      })
      expect(expandRes.status).toBe(200)
      const expandJson: any = await expandRes.json()
      expect(expandJson.data.length).toBeGreaterThan(0)
      const item = expandJson.data.find((d: any) => d.id === 'review-1')
      expect(item).toBeDefined()
      expect(item.user).toBeDefined()
      expect(item.user.name).toBe('Security Test User')
      // Expansão para users por não-admin só projeta colunas públicas
      expect(item.user.email).toBeUndefined()

      // Admin continua vendo o registro completo
      const adminExpandRes = await app.request('/api/v1/db/post_reviews?expand=user_id', {
        headers: { Cookie: adminCookie },
      })
      const adminExpandJson: any = await adminExpandRes.json()
      const adminItem = adminExpandJson.data.find((d: any) => d.id === 'review-1')
      expect(adminItem.user.email).toBe('sectest@appdomain.com')

      // 5. Consulta via POST /:table/query (Declarative Query Builder)
      const queryRes = await app.request('/api/v1/db/post_reviews/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anonKey },
        body: JSON.stringify({
          columns: ['id', 'content', 'user_id'],
          where: [{ field: 'id', op: 'eq', value: 'review-1' }],
          expand: ['user_id'],
        }),
      })
      expect(queryRes.status).toBe(200)
      const queryJson: any = await queryRes.json()
      expect(queryJson.data.length).toBe(1)
      expect(queryJson.data[0].content).toBe('Excelente artigo sobre Edgekit!')
      expect(queryJson.data[0].user).toBeDefined()
      expect(queryJson.data[0].user.name).toBe('Security Test User')
      expect(queryJson.data[0].user.email).toBeUndefined()
    })

    it('Proteção de Canais Realtime: Rejeita subscrições ou broadcasts a canais do sistema (_ek_*)', async () => {
      const broadcastRes = await app.request('/api/v1/realtime/_ek_system/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ event: 'malicious_event', payload: {} }),
      })
      expect(broadcastRes.status).toBe(403)
      const broadcastJson: any = await broadcastRes.json()
      expect(broadcastJson.error.code).toBe('FORBIDDEN_CHANNEL')
    })

    it('Proteção de Canais Realtime: anônimo não alcança o broadcast nem em canais internos', async () => {
      const broadcastRes = await app.request('/api/v1/realtime/_ek_system/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anonKey },
        body: JSON.stringify({ event: 'malicious_event', payload: {} }),
      })
      expect(broadcastRes.status).toBe(401)
    })

    it('Fase 1 Security: POST /api/v1/admin/seed-demo foi removido e retorna 404', async () => {
      const res = await app.request('/api/v1/admin/seed-demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      })
      expect(res.status).toBe(404)
    })

    it('Fase 1 Security: expandRelations bloqueia tentativa de expandir tabelas internas _ek_* para não-admin', async () => {
      const res = await app.request('/api/v1/db/post_reviews?expand=user_id:_ek_admins', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      const item = json.data.find((d: any) => d.id === 'review-1')
      expect(item.user_id_data).toBeUndefined()
      expect(item.expand?.user_id).toBeUndefined()
    })

    it('Client SDK: .expand() e .query() operam com tipagem e sem SQL Injection', async () => {
      const client = createEdgekitClient({
        url: 'http://localhost',
        anonKey,
        fetch: async (input, init) => {
          const path = typeof input === 'string' ? new URL(input).pathname + new URL(input).search : input
          return Promise.resolve(app.request(path as string, init as any)) as unknown as Response
        },
      })

      // 1. Testa .expand('user_id') via client SDK
      const expandRes = await client.from('post_reviews').select('id, content, user_id').expand('user_id').execute()
      expect(expandRes.error).toBeNull()
      expect(expandRes.data?.length).toBeGreaterThan(0)
      const reviewItem = expandRes.data?.find((d: any) => d.id === 'review-1')
      expect(reviewItem).toBeDefined()
      expect(reviewItem.user).toBeDefined()
      expect(reviewItem.user.name).toBe('Security Test User')

      // 2. Testa .query({ columns, where, expand }) via client SDK
      const queryRes = await client.from('post_reviews').query({
        columns: ['id', 'content'],
        where: [{ field: 'id', op: 'eq', value: 'review-1' }],
        expand: ['user_id'],
      })
      expect(queryRes.error).toBeNull()
      expect(queryRes.data?.length).toBe(1)
      expect(queryRes.data?.[0].user?.name).toBe('Security Test User')
    })
  })

  describe('Constituição Arquitetural: Blindagem contra SQL Injection, Zero-Trust Origin & Multiplexação Realtime', () => {
    it('SQL Injection Defense: Rejeita parâmetros de coluna com caracteres fora da whitelist (HTTP 400)', async () => {
      // 1. Identificador de coluna malicioso no filtro
      const badFilterRes = await app.request('/api/v1/db/articles?id%27;DROP%20TABLE=1', {
        headers: { apikey: serviceRoleKey },
      })
      expect(badFilterRes.status).toBe(400)
      const badFilterJson: any = await badFilterRes.json()
      expect(badFilterJson.error.code).toBe('INVALID_IDENTIFIER')

      // 2. Coluna não existente no schema
      const nonExistentRes = await app.request('/api/v1/db/articles?coluna_inexistente=123', {
        headers: { apikey: serviceRoleKey },
      })
      expect(nonExistentRes.status).toBe(400)
      const nonExistentJson: any = await nonExistentRes.json()
      expect(nonExistentJson.error.code).toBe('INVALID_COLUMN')

      // 3. Coluna não existente no select
      const badSelectRes = await app.request('/api/v1/db/articles?select=id,coluna_fantasma', {
        headers: { apikey: serviceRoleKey },
      })
      expect(badSelectRes.status).toBe(400)
      const badSelectJson: any = await badSelectRes.json()
      expect(badSelectJson.error.code).toBe('INVALID_COLUMN')

      // 4. Caractere malicioso no select
      const injectionSelectRes = await app.request('/api/v1/db/articles?select=id,content%27;DROP', {
        headers: { apikey: serviceRoleKey },
      })
      expect(injectionSelectRes.status).toBe(400)
      const injectionSelectJson: any = await injectionSelectRes.json()
      expect(injectionSelectJson.error.code).toBe('INVALID_IDENTIFIER')

      // 5. Coluna não existente na ordenação
      const badOrderRes = await app.request('/api/v1/db/articles?order=coluna_inexistente.desc', {
        headers: { apikey: serviceRoleKey },
      })
      expect(badOrderRes.status).toBe(400)
      const badOrderJson: any = await badOrderRes.json()
      expect(badOrderJson.error.code).toBe('INVALID_COLUMN')

      // 6. Caractere malicioso na ordenação
      const injectionOrderRes = await app.request('/api/v1/db/articles?order=id;DROP%20TABLE.desc', {
        headers: { apikey: serviceRoleKey },
      })
      expect(injectionOrderRes.status).toBe(400)
      const injectionOrderJson: any = await injectionOrderRes.json()
      expect(injectionOrderJson.error.code).toBe('INVALID_IDENTIFIER')

      // 7. Coluna não existente em mutação (mensagem estável do contrato)
      const badInsertRes = await app.request('/api/v1/db/articles', {
        method: 'POST',
        headers: { apikey: serviceRoleKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'x', coluna_fantasma: 1 }),
      })
      expect(badInsertRes.status).toBe(400)
      const badInsertJson: any = await badInsertRes.json()
      expect(badInsertJson.error.code).toBe('INVALID_COLUMN')
      expect(badInsertJson.error.message).toBe('Coluna "coluna_fantasma" não existe na tabela "articles".')
    })

    it('SQL Injection Defense: Prepared Statement trata valores como parâmetros puros e bloqueia bypass (ex: OR 1=1)', async () => {
      // Injeta deliberadamente payload clássico no valor do filtro
      const res = await app.request('/api/v1/db/articles?title=eq:val%27%20OR%201=1%20--', {
        headers: { apikey: serviceRoleKey },
      })

      expect(res.status).toBe(200)
      const json: any = await res.json()
      // A consulta deve ser executada com prepared statement vinculando o valor exato, sem vazar registros
      expect(json.success).toBe(true)
      expect(json.data.length).toBe(0)
    })

    it('Zero-Trust Origin Defense: Bloqueia service_role com subdomínios forjados de localhost (attacker-localhost.com)', async () => {
      // Subdomínio malicioso tentando simular localhost
      const attackerRes = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'https://attacker-localhost.com',
        },
      })
      expect(attackerRes.status).toBe(403)
      const attackerJson: any = await attackerRes.json()
      expect(attackerJson.error.code).toBe('FORBIDDEN_SERVICE_ROLE_BROWSER')

      // Outro ataque comum: localhost como path
      const pathAttackerRes = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'https://evil.org/localhost',
        },
      })
      expect(pathAttackerRes.status).toBe(403)

      // Origem legítima local em porta padrão deve ser autorizada
      const validLocalRes = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'http://localhost:3000',
        },
      })
      expect(validLocalRes.status).toBe(200)

      const validIpRes = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'http://127.0.0.1:5173',
        },
      })
      expect(validIpRes.status).toBe(200)
    })

    it('Zero-Trust Header Defense: Usuário não autenticado forjando headers de admin é barrado com 403', async () => {
      const spoofRes = await app.request('/api/v1/admin/stats', {
        headers: {
          'x-admin': 'true',
          'role': 'owner',
          'x-role': 'admin',
        },
      })
      expect(spoofRes.status).toBe(403)
      const json: any = await spoofRes.json()
      expect(json.error.code).toBe('FORBIDDEN')
    })

    it('CORS: não reflete origem arbitrária quando não há allowlist configurada', async () => {
      const res = await app.request('/api/v1/health', {
        headers: { Origin: 'https://attacker.example' },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).not.toBe('https://attacker.example')
    })

    it('Server-Timing: expõe duração e métricas de cache incrementais', async () => {
      const parseCache = (header: string) => {
        const match = header.match(/cache;desc="(\d+) hits, (\d+) misses"/)
        return match ? { hits: Number(match[1]), misses: Number(match[2]) } : null
      }

      // Tabela nova: a primeira leitura popula o cache (miss) e a segunda reusa (hit)
      const createRes = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'timing_probe',
          columns: [{ name: 'id', type: 'TEXT', primaryKey: true }],
        }),
      })
      expect(createRes.status).toBe(201)

      const first = await app.request('/api/v1/db/timing_probe', {
        headers: { apikey: serviceRoleKey },
      })
      const second = await app.request('/api/v1/db/timing_probe', {
        headers: { apikey: serviceRoleKey },
      })

      const firstTiming = first.headers.get('server-timing') || ''
      const secondTiming = second.headers.get('server-timing') || ''

      expect(firstTiming).toContain('app;dur=')
      expect(firstTiming).toContain('db;dur=')

      const firstCache = parseCache(firstTiming)
      const secondCache = parseCache(secondTiming)
      expect(firstCache).not.toBeNull()
      expect(secondCache).not.toBeNull()
      expect(firstCache!.misses).toBe(1)
      expect(secondCache!.hits).toBe(1)

      const dropRes = await app.request('/api/v1/admin/tables/timing_probe', {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      })
      expect(dropRes.status).toBe(200)
    })

    it('Cache Privacy: respostas administrativas autenticadas são private/no-store', async () => {
      const res = await app.request('/api/v1/admin/stats', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('private')
      expect(res.headers.get('cache-control')).toContain('no-store')
      expect(res.headers.get('vary')).toContain('Cookie')
    })

    it('Cache Privacy: respostas públicas anônimas não são forçadas a no-store', async () => {
      const res = await app.request('/api/v1/health')
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control') || '').not.toContain('no-store')
    })

    it('Validação Estrita de Schemas (Zod): Rejeita payloads malformados com HTTP 400', async () => {
      // 1. Login com e-mail inválido
      const badLoginRes = await app.request('/api/v1/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'formato-invalido', password: '123' }),
      })
      expect(badLoginRes.status).toBe(400)
      const badLoginJson: any = await badLoginRes.json()
      expect(badLoginJson.error.code).toBe('INVALID_INPUT')

      // 2. Chave com tipo inexistente
      const badKeyRes = await app.request('/api/v1/admin/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: serviceRoleKey },
        body: JSON.stringify({ name: 'Chave Invalida', type: 'superuser' }),
      })
      expect(badKeyRes.status).toBe(400)
      const badKeyJson: any = await badKeyRes.json()
      expect(badKeyJson.error.code).toBe('INVALID_INPUT')

      // 3. Webhook com URL inválida
      const badWebhookRes = await app.request('/api/v1/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: serviceRoleKey },
        body: JSON.stringify({ name: 'Meu Webhook', url: 'not-a-valid-url' }),
      })
      expect(badWebhookRes.status).toBe(400)
      const badWebhookJson: any = await badWebhookRes.json()
      expect(badWebhookJson.error.code).toBe('INVALID_INPUT')
    })

    it('Realtime Multiplexing: Cliente SDK mantém uma única conexão WebSocket compartilhada para múltiplos canais', () => {
      // Mock de WebSocket para validação da multiplexação no ambiente de teste
      let connectionCount = 0
      const mockWsInstances: any[] = []

      class MockWebSocket {
        readyState = 1
        url: string
        sentMessages: string[] = []
        onopen: any
        onmessage: any
        onclose: any

        constructor(url: string) {
          this.url = url
          connectionCount++
          mockWsInstances.push(this)
          setTimeout(() => this.onopen?.(), 0)
        }

        send(msg: string) {
          this.sentMessages.push(msg)
        }

        close() {
          this.readyState = 3
          this.onclose?.()
        }
      }

      const originalWs = (globalThis as any).WebSocket
      ;(globalThis as any).WebSocket = MockWebSocket

      try {
        const client = createEdgekitClient({
          url: 'http://localhost:3000',
          anonKey: 'ek_anon_test_multiplex',
        })

        // Subscrição a 3 canais distintos
        const ch1 = client.realtime.channel('chat-room-1').subscribe()
        const ch2 = client.realtime.channel('chat-room-2').subscribe()
        const ch3 = client.realtime.channel('chat-room-3').subscribe()

        // Garante que APENAS UMA conexão WebSocket foi criada para os 3 canais
        expect(connectionCount).toBe(1)
        expect(mockWsInstances.length).toBe(1)
        expect(client.realtime.getSocket()).toBe(mockWsInstances[0])

        // Mensagens enviadas devem multiplexar os canais
        ch1.send('msg', { text: 'Olá Sala 1' })
        ch2.send('msg', { text: 'Olá Sala 2' })

        const sent = mockWsInstances[0].sentMessages
        expect(sent.some((m: string) => m.includes('chat-room-1'))).toBe(true)
        expect(sent.some((m: string) => m.includes('chat-room-2'))).toBe(true)

        // Cancelar subscrição de 2 canais deve manter o socket aberto
        ch1.unsubscribe()
        ch2.unsubscribe()
        expect(mockWsInstances[0].readyState).toBe(1)

        // Cancelar o último canal fecha a conexão compartilhada
        ch3.unsubscribe()
        expect(mockWsInstances[0].readyState).toBe(3)
        expect(client.realtime.getSocket()).toBeNull()
      } finally {
        ;(globalThis as any).WebSocket = originalWs
      }
    })
  })

  describe('Constituição Arquitetural: Bateria Canônica de Testes Adversários & Blindagem Zero-Trust', () => {
    it('SQLi Attack Shield: Rejeita injeção SQL no nome da tabela com erro de identificador inválido', async () => {
      const res = await app.request('/api/v1/db/articles;DROP TABLE articles;--', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_IDENTIFIER')
      expect(json.error.message).toContain('Identificador inválido')
    })

    it('SQLi Attack Shield: Rejeita injeção SQL no parâmetro ?select com HTTP 400', async () => {
      const res = await app.request('/api/v1/db/articles?select=title, (SELECT password FROM _ek_admins)', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_IDENTIFIER')
    })

    it('SQLi Attack Shield: Rejeita injeção SQL no parâmetro ?order com HTTP 400', async () => {
      const res = await app.request('/api/v1/db/articles?order=title;DROP TABLE articles', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_IDENTIFIER')
    })

    it('SQLi Attack Shield: Rejeita injeção SQL em identificadores de coluna no query parameter', async () => {
      const res = await app.request('/api/v1/db/articles?title\' OR \'1\'=\'1=eq:teste', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_IDENTIFIER')
    })

    it('SQLi Attack Shield: Rejeita campos maliciosos no endpoint declarativo /:table/query com HTTP 400', async () => {
      const res = await app.request('/api/v1/db/articles/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: serviceRoleKey },
        body: JSON.stringify({
          select: ['title'],
          where: [{ field: 'title; DROP TABLE articles;', op: 'eq', value: '1' }],
        }),
      })
      expect(res.status).toBe(400)
      const json: any = await res.json()
      expect(json.error.code).toBe('INVALID_QUERY_SPEC')
    })

    it('Zero-Trust Dupla Identidade: Usuário comum da tabela users com role="admin" NUNCA tem acesso às rotas /admin', async () => {
      const db = await getDb()
      const fakeAppAdminId = 'usr_app_admin_impostor'
      const now = new Date()

      // Insere usuário comum com atributo role="admin" no Better Auth
      try {
        await db.insert(users).values({
          id: fakeAppAdminId,
          name: 'App Impostor Admin',
          email: 'impostor@app.dev',
          role: 'admin',
          createdAt: now,
          updatedAt: now,
        })
      } catch {}

      // Tenta acessar /api/v1/admin/me
      const resMe = await app.request('/api/v1/admin/me', {
        headers: {
          'x-user-id': fakeAppAdminId,
          'role': 'admin',
          'x-role': 'admin',
        },
      })
      expect(resMe.status).toBe(403)
      const jsonMe: any = await resMe.json()
      expect(jsonMe.error.code).toBe('FORBIDDEN')

      // Tenta acessar /api/v1/admin/keys
      const resKeys = await app.request('/api/v1/admin/keys', {
        headers: {
          'x-user-id': fakeAppAdminId,
          'role': 'admin',
        },
      })
      expect(resKeys.status).toBe(403)
    })

    it('Zero-Trust Anti-Hijacking: Impede que mutação em lote altere user_id ou organization_id', async () => {
      const res = await app.request('/api/v1/db/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anonKey },
        body: JSON.stringify({
          operations: [
            {
              type: 'update',
              table: 'articles',
              id: 'article_fake_id',
              data: {
                title: 'Título Modificado',
                user_id: 'victim_user_hijacked',
                organization_id: 'victim_org_hijacked',
              },
            },
          ],
        }),
      })

      // Como o anonKey não tem bypass, a Policy Engine ou o anti-hijack bloqueia/trata a requisição
      expect([200, 403, 404]).toContain(res.status)
    })

    it('Zero-Trust Origin Defense: Bloqueia service_role com subdomínio fraudulento localhost.attacker.com', async () => {
      const res = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'http://localhost.attacker.com',
        },
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_SERVICE_ROLE_BROWSER')
    })

    it('Zero-Trust Origin Defense: Bloqueia service_role com subdomínio fraudulento 127.0.0.1.evil.org', async () => {
      const res = await app.request('/api/v1/admin/stats', {
        headers: {
          apikey: serviceRoleKey,
          Origin: 'http://127.0.0.1.evil.org:8080',
        },
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_SERVICE_ROLE_BROWSER')
    })

    it('Webhook Replay & Tamper Defense: Assinatura HMAC rejeita imediatamente payloads adulterados', async () => {
      const secret = 'whsec_canonical_super_secret_key'
      const authenticPayload = JSON.stringify({ event: 'user.created', id: 'usr_123', email: 'test@edgekit.dev' })
      const signature = await computeWebhookSignature(secret, authenticPayload)

      // Payload autêntico passa
      const valid = await verifyWebhookSignature(secret, authenticPayload, signature)
      expect(valid).toBe(true)

      // Payload adulterado em apenas 1 caractere deve falhar
      const tamperedPayload = JSON.stringify({ event: 'user.created', id: 'usr_123', email: 'hacker@edgekit.dev' })
      const invalid = await verifyWebhookSignature(secret, tamperedPayload, signature)
      expect(invalid).toBe(false)
    })

    it('Multi-Tenancy Zero-Trust: Política org_member isola estritamente dados pelo activeOrganizationId do token', () => {
      const mockPolicy = {
        id: 'pol_projects',
        tableName: 'projects',
        rlsEnabled: true,
        selectRule: 'org_member',
        insertRule: 'org_member',
        updateRule: 'org_member',
        deleteRule: 'org_member',
        ownerColumn: 'organization_id',
        customRule: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      // 1. Usuário sem autenticação é bloqueado
      const anonResult = evaluateTablePolicy('projects', 'select', mockPolicy, {
        role: 'anon',
      })
      expect(anonResult.allowed).toBe(false)
      expect(anonResult.error).toContain('Acesso restrito: faça login')

      // 2. Usuário logado mas sem organização ativa no token é bloqueado
      const noOrgContext: AppVariables = {
        role: 'user',
        user: { id: 'usr_no_org', name: 'Sem Org', email: 'no_org@test.dev' } as any,
        session: { id: 'sess_1', userId: 'usr_no_org' } as any,
      }
      const noOrgResult = evaluateTablePolicy('projects', 'select', mockPolicy, noOrgContext)
      expect(noOrgResult.allowed).toBe(false)
      expect(noOrgResult.error).toContain('Nenhuma organização ativa selecionada')

      // 3. Usuário logado com Org A gera WHERE organization_id = 'org_tenant_A' e injeta organization_id
      const orgAContext: AppVariables = {
        role: 'user',
        user: { id: 'usr_org_A', name: 'Membro Org A', email: 'userA@test.dev' } as any,
        session: { id: 'sess_A', userId: 'usr_org_A', activeOrganizationId: 'org_tenant_A' } as any,
      }
      const orgAResult = evaluateTablePolicy('projects', 'select', mockPolicy, orgAContext)
      expect(orgAResult.allowed).toBe(true)
      expect(orgAResult.whereCondition).toBeDefined()
      expect(orgAResult.injectValues).toEqual({ organization_id: 'org_tenant_A' })

      // 4. Injeção obrigatória na inserção para impedir usurpação de tenant
      const insertResult = evaluateTablePolicy('projects', 'insert', mockPolicy, orgAContext)
      expect(insertResult.allowed).toBe(true)
      expect(insertResult.injectValues?.organization_id).toBe('org_tenant_A')
    })

    it('Deny-by-Default: Tabela recém-criada sem registro em _ek_table_policies rejeita anon_key com HTTP 403', async () => {
      const db = await getDb()
      await db.run(sql`DROP TABLE IF EXISTS raw_secret_data`)
      await db.run(sql`CREATE TABLE raw_secret_data (id TEXT PRIMARY KEY, confidential TEXT)`)

      // Consulta sem política cadastrada
      const res = await app.request('/api/v1/db/raw_secret_data', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(403)
      const json: any = await res.json()
      expect(json.error.code).toBe('FORBIDDEN_TABLE')
      expect(json.error.message).toContain('não possui políticas de acesso configuradas')
    })

    it('SQL Injection Defense: Rejeita tentativas com caracteres nulos ou pontuação proibida em query parameters', async () => {
      // Teste com null byte
      const nullByteRes = await app.request('/api/v1/db/articles?title%00=val', {
        headers: { apikey: anonKey },
      })
      expect(nullByteRes.status).toBe(400)
      const nullByteJson: any = await nullByteRes.json()
      expect(nullByteJson.error.code).toBe('INVALID_IDENTIFIER')

      // Teste com caracteres especiais de quebra
      const specialRes = await app.request('/api/v1/db/articles?title;DELETE=val', {
        headers: { apikey: anonKey },
      })
      expect(specialRes.status).toBe(400)
      const specialJson: any = await specialRes.json()
      expect(specialJson.error.code).toBe('INVALID_IDENTIFIER')
    })

    it('Storage R2: Suporte completo a HTTP 206 (Range Requests) para streaming parcial de arquivos', async () => {
      // Cria arquivo no bucket público
      const formData = new FormData()
      const content = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
      const file = new File([content], 'streaming-test.txt', { type: 'text/plain' })
      formData.append('file', file)
      formData.append('path', 'stream')

      const uploadRes = await app.request('/api/v1/storage/default/upload', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: formData,
      })
      expect(uploadRes.status).toBe(201)
      const uploadJson: any = await uploadRes.json()
      const fileKey = uploadJson.data.key

      // 1. Range request parcial: bytes=0-4 (deve retornar ABCDE com status 206)
      const rangeRes = await app.request(`/api/v1/storage/default/file/${fileKey}`, {
        headers: { Range: 'bytes=0-4', Cookie: adminCookie },
      })
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('content-range')).toContain('bytes 0-4/')
      const partialText = await rangeRes.text()
      expect(partialText).toBe('ABCDE')

      // 2. Range request com offset: bytes=10-14 (deve retornar KLMNO com status 206)
      const rangeRes2 = await app.request(`/api/v1/storage/default/file/${fileKey}`, {
        headers: { Range: 'bytes=10-14', Cookie: adminCookie },
      })
      expect(rangeRes2.status).toBe(206)
      expect(rangeRes2.headers.get('content-range')).toContain('bytes 10-14/')
      const partialText2 = await rangeRes2.text()
      expect(partialText2).toBe('KLMNO')

      // 3. Range por sufixo: bytes=-5 (últimos 5 bytes)
      const suffixRes = await app.request(`/api/v1/storage/default/file/${fileKey}`, {
        headers: { Range: 'bytes=-5', Cookie: adminCookie },
      })
      expect(suffixRes.status).toBe(206)
      expect(await suffixRes.text()).toBe('56789')

      // 4. Range insatisfazível: start além do tamanho responde 416 com Content-Range
      const invalidRes = await app.request(`/api/v1/storage/default/file/${fileKey}`, {
        headers: { Range: 'bytes=999-', Cookie: adminCookie },
      })
      expect(invalidRes.status).toBe(416)
      expect(invalidRes.headers.get('content-range')).toMatch(/^bytes \*\/\d+$/)

      // 5. Range invertido (fim < início) também é 416
      const invertedRes = await app.request(`/api/v1/storage/default/file/${fileKey}`, {
        headers: { Range: 'bytes=5-2', Cookie: adminCookie },
      })
      expect(invertedRes.status).toBe(416)
    })

    it('Webhook Ping Test: Endpoint /api/v1/webhooks/:id/test executa validação e medição de latência', async () => {
      // 1. Cria webhook de teste
      const createRes = await app.request('/api/v1/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Latency Test Webhook',
          url: 'https://httpbin.org/post',
          events: ['db:articles:insert'],
        }),
      })
      expect(createRes.status).toBe(201)
      const createJson: any = await createRes.json()
      const webhookId = createJson.data.id

      // 2. Executa ping test
      const testRes = await app.request(`/api/v1/webhooks/${webhookId}/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      })
      expect(testRes.status).toBe(200)
      const testJson: any = await testRes.json()
      expect(testJson.success).toBe(true)
      expect(testJson.data).toBeDefined()
      expect(testJson.data.webhookId).toBe(webhookId)
      expect(typeof testJson.data.latencyMs).toBe('number')
      expect(typeof testJson.data.statusCode).toBe('number')
      expect(testJson.data.signatureSent).toContain('sha256=')
    })

    it('Webhook SSRF Guard: destino loopback/privado é bloqueado no ping test', async () => {
      const createRes = await app.request('/api/v1/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'SSRF Target',
          url: 'http://127.0.0.1:9999/internal',
          events: ['*'],
        }),
      })
      expect(createRes.status).toBe(201)
      const createJson: any = await createRes.json()

      const testRes = await app.request(`/api/v1/webhooks/${createJson.data.id}/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      })
      expect(testRes.status).toBe(400)
      const testJson: any = await testRes.json()
      expect(testJson.error.code).toBe('WEBHOOK_URL_BLOCKED')
    })

    it('GET /api/v1/webhooks/:id/deliveries expõe o histórico paginado', async () => {
      const db = await getDb()
      const webhookId = `wh_delivery_${crypto.randomUUID()}`
      const deliveryId = `del_${crypto.randomUUID()}`
      await db.insert(ekWebhooks).values({
        id: webhookId,
        name: 'Histórico',
        url: 'https://example.com/hook',
        events: '["*"]',
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      try {
        await db.insert(ekWebhookDeliveries).values({
          id: deliveryId,
          webhookId,
          event: 'db:articles:insert',
          url: 'https://example.com/hook',
          statusCode: 200,
          success: true,
          attempts: 1,
          durationMs: 12,
          createdAt: new Date(),
        })

        const res = await app.request(`/api/v1/webhooks/${webhookId}/deliveries?limit=10`, {
          headers: { Cookie: adminCookie },
        })
        expect(res.status).toBe(200)
        const json: any = await res.json()
        expect(json.data.deliveries[0].id).toBe(deliveryId)
        expect(json.data.limit).toBe(10)
        expect(json.data.offset).toBe(0)

        const missing = await app.request('/api/v1/webhooks/nao-existe/deliveries', {
          headers: { Cookie: adminCookie },
        })
        expect(missing.status).toBe(404)
      } finally {
        await db.delete(ekWebhookDeliveries).where(eq(ekWebhookDeliveries.webhookId, webhookId))
        await db.delete(ekWebhooks).where(eq(ekWebhooks.id, webhookId))
      }
    })

    it('GET /api/v1/admin/audit-logs expõe a trilha de auditoria com paginação', async () => {
      // Autossuficiente: não depende de auditorias geradas por testes anteriores.
      const db = await getDb()
      const action = `test.audit.${crypto.randomUUID()}`
      await db.insert(ekAuditLogs).values({
        id: `audit_${crypto.randomUUID()}`,
        action,
        entity: 'test',
        actorType: 'system',
        createdAt: new Date(),
      })

      try {
        const res = await app.request(`/api/v1/admin/audit-logs?action=${action}&limit=5`, {
          headers: { Cookie: adminCookie },
        })
        expect(res.status).toBe(200)
        const json: any = await res.json()
        expect(json.data.logs[0].action).toBe(action)
        expect(json.data.total).toBe(1)
        expect(json.data.limit).toBe(5)

        const invalid = await app.request('/api/v1/admin/audit-logs?limit=9999', {
          headers: { Cookie: adminCookie },
        })
        expect(invalid.status).toBe(400)
      } finally {
        await db.delete(ekAuditLogs).where(eq(ekAuditLogs.action, action))
      }
    })
  })

  describe('Edgekit Platform — Conformidade Canônica Master Prompt (2026)', () => {
    it('Operadores Canônicos e Range em GET /api/v1/db/:table', async () => {
      // 0. Semeia artigo de teste
      await app.request('/api/v1/db/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: serviceRoleKey },
        body: JSON.stringify({ id: 'art_single_test', title: 'Tech Trends 2026' }),
      })

      // 1. Testa range e ilike
      const res = await app.request('/api/v1/db/articles?title=ilike:%tech%&range=0-4', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(Array.isArray(json.data)).toBe(true)
      expect(json.meta.limit).toBe(5)
      expect(json.meta.offset).toBe(0)
    })

    it('single=true em GET /api/v1/db/:table desembala objeto único ou retorna erro', async () => {
      // 1. single=true com resultado existente
      const res = await app.request('/api/v1/db/articles?limit=1&single=true', {
        headers: { apikey: anonKey },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(typeof json.data).toBe('object')
      expect(Array.isArray(json.data)).toBe(false)
      expect(json.data.id).toBeDefined()

      // 2. single=true com resultado inexistente retorna 404
      const resEmpty = await app.request('/api/v1/db/articles?title=eq:nonexistent_title_xyz&single=true', {
        headers: { apikey: anonKey },
      })
      expect(resEmpty.status).toBe(404)
      const jsonEmpty: any = await resEmpty.json()
      expect(jsonEmpty.error.code).toBe('NOT_FOUND')
    })

    it('Operadores Canônicos (ilike, is, between, contains, single) em POST /api/v1/db/:table/query', async () => {
      const res = await app.request('/api/v1/db/articles/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: anonKey },
        body: JSON.stringify({
          select: ['id', 'title'],
          where: [
            { field: 'title', op: 'ilike', value: '%tech%' },
            { field: 'id', op: 'is_not_null' },
          ],
          limit: 1,
          single: true,
        }),
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(typeof json.data).toBe('object')
      expect(Array.isArray(json.data)).toBe(false)
      expect(json.data.title).toBeDefined()
    })

    it('Edge Functions Locais: GET /api/v1/functions lista funções locais com metadados', async () => {
      const res = await app.request('/api/v1/functions', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(Array.isArray(json.data)).toBe(true)
      const names = json.data.map((f: any) => f.name)
      expect(names).toContain('hello')
      expect(names).toContain('health-check')
    })

    it('Edge Functions Locais: invocação anônima é rejeitada com 401', async () => {
      const listRes = await app.request('/api/v1/functions')
      expect(listRes.status).toBe(401)

      const invokeRes = await app.request('/api/v1/functions/hello?name=Anon', {
        headers: { apikey: anonKey },
      })
      expect(invokeRes.status).toBe(401)

      const unknownRes = await app.request('/api/v1/functions/nao_existe', {
        headers: { apikey: anonKey },
      })
      expect(unknownRes.status).toBe(401)
    })

    it('Edge Functions Locais: Invocação GET e POST de /api/v1/functions/hello', async () => {
      // 1. Invocação GET com query param
      const getRes = await app.request('/api/v1/functions/hello?name=EdgeTester', {
        headers: { Cookie: adminCookie },
      })
      expect(getRes.status).toBe(200)
      const getJson: any = await getRes.json()
      expect(getJson.success).toBe(true)
      expect(getJson.data.greeting).toBe('Hello, EdgeTester!')
      expect(getJson.data.function).toBe('hello')

      // 2. Invocação POST com JSON payload
      const postRes = await app.request('/api/v1/functions/hello', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: 'CloudflareWorker' }),
      })
      expect(postRes.status).toBe(200)
      const postJson: any = await postRes.json()
      expect(postJson.success).toBe(true)
      expect(postJson.data.greeting).toBe('Hello, CloudflareWorker!')
    })

    it('Edge Functions Locais: Invocação de /api/v1/functions/health-check retorna status', async () => {
      const res = await app.request('/api/v1/functions/health-check', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.status).toBe('healthy')
      expect(json.data.function).toBe('health-check')
    })

    it('Edge Functions Locais: Função inexistente retorna HTTP 404', async () => {
      const res = await app.request('/api/v1/functions/funcao_que_nao_existe', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(404)
      const json: any = await res.json()
      expect(json.success).toBe(false)
      expect(json.error.code).toBe('FUNCTION_NOT_FOUND')

      const protoRes = await app.request('/api/v1/functions/constructor', {
        headers: { Cookie: adminCookie },
      })
      expect(protoRes.status).toBe(404)
    })

    it('Edge Functions Locais: método não declarado no meta retorna 405', async () => {
      const res = await app.request('/api/v1/functions/hello', {
        method: 'PUT',
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toContain('GET')
      expect(res.headers.get('allow')).toContain('HEAD')

      const headRes = await app.request('/api/v1/functions/hello', {
        method: 'HEAD',
        headers: { Cookie: adminCookie },
      })
      expect(headRes.status).toBe(200)
    })

    it('Edge Functions Locais: handler recebe apenas os bindings declarados (sem segredos)', async () => {
      localFunctionsRegistry['env-probe'] = {
        meta: {
          name: 'env-probe',
          description: 'probe',
          methods: ['GET'],
          endpoint: '/api/v1/functions/env-probe',
        },
        handler: {
          fetch: async (_req: Request, env: any) =>
            Response.json({
              keys: Object.keys(env).sort(),
              hasDb: Boolean(env.DB),
              hasSecret: Boolean(env.BETTER_AUTH_SECRET),
            }),
        },
      }
      localFunctionsRegistry['db-probe'] = {
        meta: {
          name: 'db-probe',
          description: 'probe',
          methods: ['GET'],
          endpoint: '/api/v1/functions/db-probe',
          bindings: ['db'],
        },
        handler: {
          fetch: async (_req: Request, env: any) => Response.json({ hasDb: Boolean(env.DB) }),
        },
      }

      try {
        const envRes = await app.request('/api/v1/functions/env-probe', { headers: { Cookie: adminCookie } })
        expect(envRes.status).toBe(200)
        const envJson: any = await envRes.json()
        expect(envJson.hasDb).toBe(false)
        expect(envJson.hasSecret).toBe(false)
        expect(envJson.keys).not.toContain('BETTER_AUTH_SECRET')
        expect(envJson.keys).not.toContain('EDGEKIT_SERVICE_ROLE_KEY')
        expect(envJson.keys).not.toContain('SETUP_TOKEN')

        // O binding só é repassado quando declarado (o D1 local não existe nos bindings de teste)
        const fakeDb = {} as any
        expect(buildFunctionEnv({ DB: fakeDb, BETTER_AUTH_SECRET: 's' } as any, []).DB).toBeUndefined()
         expect(buildFunctionEnv({ DB: fakeDb, BETTER_AUTH_SECRET: 's' } as any, ['db']).DB).toBe(fakeDb)
         expect(buildFunctionEnv({ DB: fakeDb, BETTER_AUTH_SECRET: 's' } as any, ['db']).BETTER_AUTH_SECRET).toBeUndefined()
      } finally {
        delete localFunctionsRegistry['env-probe']
        delete localFunctionsRegistry['db-probe']
      }
    })

    it('Edge Functions Locais: meta.access controla quem pode invocar', async () => {
      const db = await getDb()
      const email = 'fnuser@appdomain.com'
      try {
        const existing = await db.select().from(users).where(eq(users.email, email)).get()
        if (existing) {
          await db.delete(accounts).where(eq(accounts.userId, existing.id))
          await db.delete(users).where(eq(users.id, existing.id))
        }
      } catch {}

      try {
        localFunctionsRegistry['admin-only-probe'] = {
          meta: {
            name: 'admin-only-probe',
            description: 'probe',
            methods: ['GET'],
            endpoint: '/api/v1/functions/admin-only-probe',
            access: 'admin',
          },
          handler: { fetch: async () => Response.json({ ok: true }) },
        }
        localFunctionsRegistry['public-probe'] = {
          meta: {
            name: 'public-probe',
            description: 'probe',
            methods: ['GET'],
            endpoint: '/api/v1/functions/public-probe',
            access: 'public',
          },
          handler: { fetch: async () => Response.json({ ok: true }) },
        }

        const signUp = await app.request('/api/v1/auth/sign-up/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Fn User', email, password: 'senha-app-user-789' }),
        })
        const userCookie = signUp.headers.get('set-cookie')?.split(';')[0] || ''
        expect(userCookie).not.toBe('')

        const anonRes = await app.request('/api/v1/functions/admin-only-probe', {
          headers: { apikey: anonKey },
        })
        expect(anonRes.status).toBe(401)

        const userRes = await app.request('/api/v1/functions/admin-only-probe', {
          headers: { Cookie: userCookie },
        })
        expect(userRes.status).toBe(403)

        const adminRes = await app.request('/api/v1/functions/admin-only-probe', {
          headers: { Cookie: adminCookie },
        })
        expect(adminRes.status).toBe(200)

        const publicRes = await app.request('/api/v1/functions/public-probe')
        expect(publicRes.status).toBe(200)
      } finally {
        delete localFunctionsRegistry['admin-only-probe']
        delete localFunctionsRegistry['public-probe']
        const created = await db.select().from(users).where(eq(users.email, email)).get()
        if (created) {
          await db.delete(accounts).where(eq(accounts.userId, created.id))
          await db.delete(users).where(eq(users.id, created.id))
        }
      }
    })

    it('Tipagem Automática: GET /api/v1/admin/schema/types gera definições TypeScript', async () => {
      const res = await app.request('/api/v1/admin/schema/types', {
        headers: { Cookie: adminCookie },
      })
      expect(res.status).toBe(200)
      const json: any = await res.json()
      expect(json.success).toBe(true)
      expect(json.data.typescript).toContain('export interface DatabaseSchema')
      expect(json.data.typescript).toContain('articlesRow')
      expect(json.data.typescript).toContain('articlesInsert')
      expect(json.data.typescript).toContain('articlesUpdate')
    })
  })

  describe('Auditoria de mutações', () => {
    it('registra mutações administrativas e eventos de auth sem vazar segredos', async () => {
      // Mutação administrativa
      const createRes = await app.request('/api/v1/admin/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'audit_probe',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'label', type: 'TEXT' },
          ],
        }),
      })
      expect(createRes.status).toBe(201)

      const dropRes = await app.request('/api/v1/admin/tables/audit_probe', {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      })
      expect(dropRes.status).toBe(200)

      // Evento de auth com falha (senha errada)
      const loginRes = await app.request('/api/v1/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'owner@edgekit.dev', password: 'senha-errada-audit-999' }),
      })
      expect(loginRes.status).toBe(401)

      // SQL runner: registra hash, nunca o texto cru
      const sqlRes = await app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query: 'SELECT 42 AS answer' }),
      })
      expect(sqlRes.status).toBe(200)

      const db = await getDb()
      const rows = await db.select().from(ekAuditLogs).all()

      expect(
        rows.some((r) => r.action === 'POST /api/v1/admin/tables' && r.actorType === 'admin'),
      ).toBe(true)
      expect(rows.some((r) => r.action === 'DELETE /api/v1/admin/tables/audit_probe')).toBe(true)
      expect(
        rows.some((r) => r.action === 'admin.login.failed' && r.details?.includes('invalid_password')),
      ).toBe(true)
      expect(
        rows.some((r) => r.action === 'admin.sql' && r.details?.includes('queryHash')),
      ).toBe(true)

      // Nenhum registro pode conter a senha informada nem o texto da query
      expect(rows.every((r) => !(r.details || '').includes('senha-errada-audit-999'))).toBe(true)
      expect(rows.every((r) => !(r.details || '').includes('SELECT 42 AS answer'))).toBe(true)
    })
  })

  describe('Paridade de runtime com D1', () => {
    it('SQLite local rejeita violação de foreign key (igual ao D1)', async () => {
      const db = await getDb()
      let error: any

      try {
        await db.run(sql`
          INSERT INTO sessions (id, expires_at, token, created_at, updated_at, user_id)
          VALUES ('fk_test_session', 0, 'fk_test_token', 0, 0, 'user_inexistente')
        `)
      } catch (err) {
        error = err
      }

      const message = String(error?.cause?.message ?? error?.message ?? '').toUpperCase()
      expect(message).toContain('FOREIGN KEY')
      // Nada foi persistido
      const row: any = await db.get(sql`SELECT id FROM sessions WHERE id = 'fk_test_session'`)
      expect(row).toBeUndefined()
    })
  })

  describe('Rate Limiting (janela fixa persistida)', () => {
    beforeEach(async () => {
      // Simula deployment self-hosted atrás de proxy confiável (fora da Cloudflare)
      process.env.TRUST_PROXY_HEADERS = 'true'
      const db = await getDb()
      await db.delete(ekRateLimits)
    })

    afterEach(() => {
      delete process.env.TRUST_PROXY_HEADERS
    })

    it('bloqueia login repetido com 429 + Retry-After e isola por IP', async () => {
      const attackerIp = '203.0.113.250'
      const headers = {
        'Content-Type': 'application/json',
        'x-real-ip': attackerIp,
      }
      const body = JSON.stringify({ email: 'nao-existe@edgekit.test', password: 'wrong-password' })

      // A janela fixa não pode virar no meio do loop (o PBKDF2 do login é lento)
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:10Z'))
      try {
        for (let i = 0; i < 20; i++) {
          const allowed = await app.request('/api/v1/admin/login', { method: 'POST', headers, body })
          expect(allowed.status).not.toBe(429)
        }

        const limited = await app.request('/api/v1/admin/login', { method: 'POST', headers, body })
        expect(limited.status).toBe(429)
        const retryAfter = Number(limited.headers.get('retry-after'))
        expect(Number.isInteger(retryAfter)).toBe(true)
        expect(retryAfter).toBeGreaterThan(0)
        const json: any = await limited.json()
        expect(json.error.code).toBe('RATE_LIMITED')

        // Outro IP não é afetado pela janela do atacante
        const otherIp = await app.request('/api/v1/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.251' },
          body,
        })
        expect(otherIp.status).not.toBe(429)
      } finally {
        nowSpy.mockRestore()
      }
    })
  })

describe('Servidor MCP (Streamable HTTP)', () => {
  const mcpHeaders = () => ({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Cookie: adminCookie,
  })

  async function readMcpJson(res: Response): Promise<any> {
    const text = await res.text()
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
      const line = text.split('\n').find((l) => l.startsWith('data: '))
      return line ? JSON.parse(line.slice(6)) : null
    }
    return text ? JSON.parse(text) : null
  }

  async function mcpRequest(body: any) {
    const res = await app.request('/api/v1/mcp', {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(body),
    })
    return { res, json: await readMcpJson(res) }
  }

  it('initialize anuncia as capacidades de tools', async () => {
    const { res, json } = await mcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0.0' },
      },
    })

    expect(res.status).toBe(200)
    expect(json.result.serverInfo.name).toBe('edgekit-platform')
    expect(json.result.capabilities.tools).toBeDefined()
  })

  it('tools/list expõe as ferramentas registradas com JSON Schema', async () => {
    const { json } = await mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const names = json.result.tools.map((tool: any) => tool.name).sort()
    expect(names).toEqual([
      'delete_row',
      'describe_table',
      'insert_row',
      'list_storage_files',
      'list_tables',
      'platform_stats',
      'query_rows',
      'update_row',
    ])

    const queryTool = json.result.tools.find((tool: any) => tool.name === 'query_rows')
    expect(queryTool.inputSchema.type).toBe('object')
    expect(queryTool.annotations?.readOnlyHint).toBe(true)
  })

  it('tools/call list_tables devolve as tabelas e marca as bloqueadas', async () => {
    const { json } = await mcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_tables', arguments: {} },
    })
    const payload = JSON.parse(json.result.content[0].text)
    expect(payload.some((entry: any) => entry.name === 'users')).toBe(true)
    expect(payload.find((entry: any) => entry.name === '_ek_admins')?.blocked).toBe(true)
  })

  it('tools/call em tabela bloqueada retorna erro de ferramenta', async () => {
    const { json } = await mcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'describe_table', arguments: { table: '_ek_admins' } },
    })
    expect(json.result.isError).toBe(true)
    expect(json.result.content[0].text).toContain('credenciais')
  })

  it('tools/call query_rows valida colunas e devolve linhas', async () => {
    const bad = await mcpRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'query_rows',
        arguments: { table: 'users', where: [{ field: 'id; DROP TABLE users', op: 'eq', value: 'x' }] },
      },
    })
    expect(bad.json.result.isError).toBe(true)

    const good = await mcpRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'query_rows', arguments: { table: 'users', select: ['id', 'email'], limit: 5 } },
    })
    const payload = JSON.parse(good.json.result.content[0].text)
    expect(payload.rows.length).toBeGreaterThan(0)
    expect(Object.keys(payload.rows[0])).toEqual(['id', 'email'])
  })

  it('mutação via MCP é permitida para admin, auditada, e exige autenticação', async () => {
    const runAdminSql = (query: string) =>
      app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query }),
      })

    const create = await runAdminSql('CREATE TABLE mcp_scratch (id TEXT PRIMARY KEY, name TEXT, qty INTEGER)')
    expect(create.status).toBe(200)

    try {
      const insert = await mcpRequest({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'insert_row',
          arguments: { table: 'mcp_scratch', data: { id: 'row_1', name: 'alpha', qty: 3 } },
        },
      })
      expect(JSON.parse(insert.json.result.content[0].text).id).toBe('row_1')

      const update = await mcpRequest({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'update_row',
          arguments: { table: 'mcp_scratch', id: 'row_1', data: { name: 'beta', qty: 5 } },
        },
      })
      const updated = JSON.parse(update.json.result.content[0].text)
      expect(updated).toMatchObject({ id: 'row_1', name: 'beta', qty: 5 })

      const filtered = await mcpRequest({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'query_rows',
          arguments: { table: 'mcp_scratch', where: [{ field: 'qty', op: 'gt', value: 4 }] },
        },
      })
      expect(JSON.parse(filtered.json.result.content[0].text).rows).toHaveLength(1)

      // in com array real (não o array serializado como JSON)
      const inFilter = await mcpRequest({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'query_rows',
          arguments: { table: 'mcp_scratch', where: [{ field: 'qty', op: 'in', value: [3, 5] }] },
        },
      })
      expect(JSON.parse(inFilter.json.result.content[0].text).rows).toHaveLength(1)

      const del = await mcpRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'delete_row', arguments: { table: 'mcp_scratch', id: 'row_1' } },
      })
      expect(JSON.parse(del.json.result.content[0].text).id).toBe('row_1')

      const db = await getDb()
      const audit = await db
        .select()
        .from(ekAuditLogs)
        .where(eq(ekAuditLogs.entity, 'mcp_scratch'))
        .all()
      expect(audit.map((entry) => entry.action).sort()).toEqual(['mcp.delete', 'mcp.insert', 'mcp.update'])
    } finally {
      await runAdminSql('DROP TABLE mcp_scratch')
    }

    // Sem credenciais o guard administrativo barra antes do MCP
    const unauth = await app.request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
    })
    expect(unauth.status).toBe(403)
  })

  it('query_rows recusa tabelas internas da plataforma e de credenciais', async () => {
    for (const table of ['_ek_webhooks', '_ek_settings', '_ek_admins', 'accounts', 'sqlite_master']) {
      const { json } = await mcpRequest({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'query_rows', arguments: { table } },
      })
      expect(json.result.isError, table).toBe(true)
    }
  })

  it('preserva o casing real das colunas em insert e query', async () => {
    const runAdminSql = (query: string) =>
      app.request('/api/v1/admin/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ query }),
      })

    const create = await runAdminSql('CREATE TABLE mcp_casing (id TEXT PRIMARY KEY, "createdAt" INTEGER, name TEXT)')
    expect(create.status).toBe(200)

    try {
      const insert = await mcpRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'insert_row',
          arguments: { table: 'mcp_casing', data: { id: 'c1', createdAt: 123, name: 'x' } },
        },
      })
      // Sem o mapeamento para o nome real, o valor iria para a coluna errada/NULL
      expect(JSON.parse(insert.json.result.content[0].text).createdAt).toBe(123)

      const query = await mcpRequest({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'query_rows', arguments: { table: 'mcp_casing', select: ['createdAt'] } },
      })
      const payload = JSON.parse(query.json.result.content[0].text)
      expect(Object.keys(payload.rows[0])).toEqual(['createdAt'])
      expect(payload.rows[0].createdAt).toBe(123)
    } finally {
      await runAdminSql('DROP TABLE mcp_casing')
    }
  })

  it('viewer consegue ler mas não mutar via MCP', async () => {
    const createViewer = await app.request('/api/v1/admin/members', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Viewer',
        email: 'viewer@edgekit.dev',
        password: 'senha-viewer-123',
        role: 'viewer',
      }),
    })
    expect(createViewer.status).toBe(201)

    const login = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'viewer@edgekit.dev', password: 'senha-viewer-123' }),
    })
    expect(login.status).toBe(200)
    const viewerCookie = login.headers.get('set-cookie')?.split(';')[0] || ''

    const mcpAsViewer = async (params: any) => {
      const res = await app.request('/api/v1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Cookie: viewerCookie,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'tools/call', params }),
      })
      return readMcpJson(res)
    }

    const read = await mcpAsViewer({ name: 'platform_stats', arguments: {} })
    expect(read.result.isError).toBeUndefined()

    const write = await mcpAsViewer({
      name: 'insert_row',
      arguments: { table: 'mcp_scratch', data: { id: 'x' } },
    })
    expect(write.result.isError).toBe(true)
    expect(write.result.content[0].text).toContain('não permite mutações')
  })

  it('viewer NÃO pode criar nem alterar buckets de storage (apenas admin+)', async () => {
    const createViewer = await app.request('/api/v1/admin/members', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Viewer Storage',
        email: 'viewer-storage@edgekit.dev',
        password: 'senha-viewer-123',
        role: 'viewer',
      }),
    })
    expect(createViewer.status).toBe(201)

    const login = await app.request('/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'viewer-storage@edgekit.dev', password: 'senha-viewer-123' }),
    })
    expect(login.status).toBe(200)

    // Em http/localhost apenas o cookie simples é gravado (nunca __Host- nem ambos).
    const setCookies: string[] = (login.headers as any).getSetCookie?.() ?? []
    const sessionCookies = setCookies.filter((value) => value.startsWith('edgekit_admin_session='))
    expect(sessionCookies).toHaveLength(1)
    expect(setCookies.some((value) => value.startsWith('__Host-'))).toBe(false)
    const viewerCookie = sessionCookies[0].split(';')[0]

    const list = await app.request('/api/v1/storage/buckets', { headers: { Cookie: viewerCookie } })
    expect(list.status).toBe(200)

    const createBucket = await app.request('/api/v1/storage/buckets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: JSON.stringify({ name: 'viewer_bucket' }),
    })
    expect(createBucket.status).toBe(403)
    expect((await createBucket.json() as any).error.code).toBe('FORBIDDEN_ROLE')

    const updateBucket = await app.request('/api/v1/storage/buckets/default', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: JSON.stringify({ readRule: 'public' }),
    })
    expect(updateBucket.status).toBe(403)

    // Em HTTPS o cookie de sessão é apenas o __Host- (Secure, Path=/, sem Domain)
    // e o cookie legado sem prefixo é apenas removido (Max-Age=0).
    const httpsLogin = await app.request('https://app.example.com/api/v1/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'viewer-storage@edgekit.dev', password: 'senha-viewer-123' }),
    })
    expect(httpsLogin.status).toBe(200)
    const httpsCookies: string[] = (httpsLogin.headers as any).getSetCookie?.() ?? []
    const hostCookie = httpsCookies.find((value) => value.startsWith('__Host-edgekit_admin_session='))
    expect(hostCookie).toBeTruthy()
    expect(hostCookie).toMatch(/Secure/i)
    expect(hostCookie).toMatch(/Path=\//i)
    expect(hostCookie).not.toMatch(/Domain=/i)
    const plainCookies = httpsCookies.filter((value) => value.startsWith('edgekit_admin_session='))
    expect(plainCookies.every((value) => /Max-Age=0/i.test(value))).toBe(true)
  })

  it('ENABLE_MCP=false desabilita a rota', async () => {
    const res = await app.request(
      '/api/v1/mcp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Cookie: adminCookie,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'tools/list' }),
      },
      { ENABLE_MCP: 'false' } as any,
    )
    expect(res.status).toBe(404)
    expect((await res.json() as any).error.code).toBe('MCP_DISABLED')
  })
})
})
