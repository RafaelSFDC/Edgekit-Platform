import { Hono } from 'hono'
import type { Context } from 'hono'
import { count, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { setCookie, deleteCookie, getCookie } from 'hono/cookie'
import type { AppEnv } from '../../types'
import { getDb } from '../../db'
import { isUniqueConstraintError } from '../../db/constraint-errors'
import { ekAdmins, ekAdminSessions } from '../../db/schema'
import { getBindings } from '../../env'
import { requireAdmin } from '../../auth/middleware'
import {
  hashPassword,
  verifyPasswordAtCurrentCost,
  burnPasswordVerificationTime,
  passwordHashNeedsRehash,
  createAdminSession,
  revokeAdminSession,
  claimInitialAdmin,
  ADMIN_COOKIE_NAME,
  HOST_ADMIN_COOKIE_NAME,
} from '../../auth/admin-auth'
import { ensureDefaultKeys, validateApiKey } from '../../auth/keys'
import { timingSafeEqualString } from '../../auth/timing'
import { recordAudit } from '../../auth/audit'
import { AdminSetupSchema, AdminLoginSchema, AdminMemberCreateSchema } from '../../schemas'
import { invalidateTableColumnsCache } from '../../data/access'
import { isProductionEnvironment } from '../../errors'

export const authRoutes = new Hono<AppEnv>()

const ADMIN_SESSION_MAX_AGE = 60 * 60 * 24 * 7 // 7 dias

/**
 * Grava apenas UM cookie de sessão administrativa:
 * - Em HTTPS (fora de localhost): `__Host-...` com Secure, Path=/ e sem Domain;
 * - Em HTTP/localhost: o cookie simples, sem Secure.
 * Nunca ambos: o cookie sem prefixo anularia a garantia do `__Host-` (que impede
 * subdomínios de sobrescrever o cookie).
 */
function setAdminSessionCookie(c: Context<AppEnv>, token: string): void {
  const url = new URL(c.req.url)
  const hostname = url.hostname.toLowerCase()
  const isLocalhost =
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
  // Atrás de proxy TLS o Worker vê http:// mesmo servindo https ao cliente.
  const isHttps = url.protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https'

  if (!isLocalhost && isHttps) {
    // Remove o cookie legado sem prefixo (se existir) para não sombrear o __Host-.
    if (getCookie(c, ADMIN_COOKIE_NAME)) {
      deleteCookie(c, ADMIN_COOKIE_NAME, { path: '/' })
    }
    setCookie(c, HOST_ADMIN_COOKIE_NAME, token, {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: ADMIN_SESSION_MAX_AGE,
    })
    return
  }

  // Em HTTP/localhost remove um eventual __Host- antigo (o middleware o prefere).
  if (getCookie(c, HOST_ADMIN_COOKIE_NAME)) {
    deleteCookie(c, HOST_ADMIN_COOKIE_NAME, { path: '/', secure: true })
  }
  setCookie(c, ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
    maxAge: ADMIN_SESSION_MAX_AGE,
  })
}

// Checagem de status inicial do setup (Acesso livre)
authRoutes.get('/setup-status', async (c) => {
  const db = await getDb()
  try {
    const adminCount = await db
      .select({ count: count() })
      .from(ekAdmins)
      .get()

    const isComplete = (adminCount?.count ?? 0) > 0
    return c.json({
      success: true,
      data: {
        isSetupComplete: isComplete,
        adminCount: adminCount?.count ?? 0,
      },
    })
  } catch (err: any) {
    // Não mascara banco indisponível como "não configurado" (evita setup acidental)
    console.error('[Admin] Falha ao consultar status de setup:', err)
    return c.json(
      {
        success: false,
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Não foi possível consultar o estado do banco de dados.',
        },
      },
      500,
    )
  }
})

// Setup do 1º acesso (Criação do Proprietário/Owner)
authRoutes.post('/setup', async (c) => {
  const db = await getDb()
  const bindings = await getBindings()

  // Se já existir qualquer admin registrado, bloqueia permanentemente (Previne C2 Setup Takeover)
  const existingAdmins = await db
    .select({ count: count() })
    .from(ekAdmins)
    .get()

  if ((existingAdmins?.count ?? 0) > 0) {
    return c.json(
      {
        success: false,
        error: {
          code: 'SETUP_ALREADY_COMPLETED',
          message: 'O setup inicial já foi concluído. Esta instância já possui um proprietário registrado.',
        },
      },
      403,
    )
  }

  const body = await c.req.json().catch(() => ({}))
  const parsed = AdminSetupSchema.safeParse(body)
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: parsed.error.errors[0]?.message || 'Dados inválidos para o setup.',
        },
      },
      400,
    )
  }

  const { name, email, password, setupToken } = parsed.data
  const isProd = isProductionEnvironment(bindings.ENVIRONMENT)

  // Se SETUP_TOKEN estiver definido nas variáveis de ambiente, exige sua validação estrita
  if (bindings.SETUP_TOKEN && bindings.SETUP_TOKEN.trim()) {
    if (!setupToken || !timingSafeEqualString(setupToken.trim(), bindings.SETUP_TOKEN.trim())) {
      return c.json(
        {
          success: false,
          error: {
            code: 'INVALID_SETUP_TOKEN',
            message: 'O SETUP_TOKEN informado é inválido. Consulte suas variáveis de ambiente na Cloudflare.',
          },
        },
        401,
      )
    }
  } else if (isProd) {
    return c.json(
      {
        success: false,
        error: {
          code: 'SETUP_TOKEN_REQUIRED',
          message: 'SETUP_TOKEN é obrigatório em ambiente de produção para provisionamento.',
        },
      },
      403,
    )
  }

  try {
    const passwordHash = await hashPassword(password)
    const adminId = nanoid()
    const now = new Date()

    // 1. Reivindica o primeiro admin de forma atômica (INSERT ... WHERE NOT EXISTS).
    // Duas requisições concorrentes não conseguem mais criar dois owners.
    const claimed = await claimInitialAdmin(db, {
      id: adminId,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      password: passwordHash,
      createdAt: now,
    })

    if (!claimed) {
      return c.json(
        {
          success: false,
          error: {
            code: 'SETUP_ALREADY_COMPLETED',
            message: 'O setup inicial já foi concluído. Esta instância já possui um proprietário registrado.',
          },
        },
        403,
      )
    }

    // 2. Cria a sessão inicial do Admin e define cookie HttpOnly seguro.
    // A partir daqui o setup já está concluído: falhas de sessão/chaves/auditoria
    // são logadas, mas não transformam um setup bem-sucedido em erro 500.
    try {
      const sessionMeta = {
        ipAddress: c.req.header('cf-connecting-ip') || c.req.header('x-real-ip') || '127.0.0.1',
        userAgent: c.req.header('user-agent'),
      }
      const { token: sessionToken } = await createAdminSession(db, adminId, sessionMeta)

      setAdminSessionCookie(c, sessionToken)
    } catch (sessionErr) {
      console.error('[Admin] Setup concluído, mas falhou ao criar a sessão inicial:', sessionErr)
    }

    // 3. Garante as chaves de API iniciais no banco
    try {
      await ensureDefaultKeys(db)
    } catch (keysErr) {
      console.error('[Admin] Setup concluído, mas falhou ao gerar as chaves iniciais:', keysErr)
    }

    try {
      await recordAudit(c, {
        action: 'admin.setup',
        entity: 'admin',
        entityId: adminId,
        details: { email: email.trim().toLowerCase() },
        actor: { type: 'admin', id: adminId },
      })
    } catch (auditErr) {
      console.error('[Admin] Setup concluído, mas falhou ao registrar auditoria:', auditErr)
    }

    return c.json(
      {
        success: true,
        message: 'Proprietário configurado com sucesso!',
        data: {
          admin: {
            id: adminId,
            name: name.trim(),
            email: email.trim().toLowerCase(),
            role: 'owner',
          },
        },
      },
      201,
    )
  } catch (err: any) {
    console.error('[Admin] Falha no setup inicial:', err)
    return c.json(
      { success: false, error: { code: 'SETUP_FAILED', message: 'Falha ao concluir o setup inicial.' } },
      500,
    )
  }
})

// Login Administrativo do Painel (Email + Senha dos membros de _ek_admins ou Chave de Serviço)
authRoutes.post('/login', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const db = await getDb()

  // 1. Caso A: Login com Chave Secreta (Service Role Key)
  const passkey =
    body.passkey ||
    body.secret ||
    body.key ||
    c.req.header('x-app-secret') ||
    c.req.header('x-api-key') ||
    c.req.header('apikey')

  if (passkey && typeof passkey === 'string' && passkey.trim()) {
    const cleanKey = passkey.trim()
    const validated = await validateApiKey(db, cleanKey)

    if (!validated || validated.type !== 'service_role') {
      await recordAudit(c, {
        action: 'admin.login.failed',
        entity: 'admin',
        details: { method: 'service_key' },
      })
      return c.json(
        {
          success: false,
          authenticated: false,
          error: {
            code: 'INVALID_CREDENTIALS',
            message: 'Chave de acesso inválida ou sem privilégios de service_role.',
          },
        },
        401,
      )
    }

    await invalidateTableColumnsCache()

    await recordAudit(c, {
      action: 'admin.login',
      entity: 'admin',
      entityId: validated.id,
      details: { method: 'service_key' },
      actor: { type: 'service', id: validated.id },
    })

    return c.json({
      success: true,
      authenticated: true,
      role: 'service_role',
      key: {
        name: validated.name,
        type: validated.type,
      },
    })
  }

  // 2. Caso B: Login com E-mail e Senha de Membro da Plataforma (_ek_admins)
  const parsed = AdminLoginSchema.safeParse(body)
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: parsed.error.errors[0]?.message || 'Informe e-mail e senha de administrador válidos ou uma chave service_role.',
        },
      },
      400,
    )
  }

  const { email, password } = parsed.data
  const admin = await db.select().from(ekAdmins).where(eq(ekAdmins.email, email)).get()

  if (!admin) {
    // Mesmo custo de PBKDF2 de uma verificação real para não revelar por timing
    // se o e-mail existe.
    await burnPasswordVerificationTime(password)
    await recordAudit(c, {
      action: 'admin.login.failed',
      entity: 'admin',
      details: { email, reason: 'unknown_email' },
    })
    return c.json(
      { success: false, error: { message: 'Credenciais de administrador inválidas.' } },
      401,
    )
  }

  const isValidPassword = await verifyPasswordAtCurrentCost(password, admin.password)
  if (!isValidPassword) {
    await recordAudit(c, {
      action: 'admin.login.failed',
      entity: 'admin',
      entityId: admin.id,
      details: { email, reason: 'invalid_password' },
    })
    return c.json(
      { success: false, error: { message: 'Credenciais de administrador inválidas.' } },
      401,
    )
  }

  // Upgrade transparente do custo do hash em logins bem-sucedidos (best-effort:
  // uma falha de escrita não pode impedir um login com credenciais válidas)
  if (passwordHashNeedsRehash(admin.password)) {
    try {
      const upgraded = await hashPassword(password)
      await db
        .update(ekAdmins)
        .set({ password: upgraded, updatedAt: new Date() })
        .where(eq(ekAdmins.id, admin.id))
    } catch (err) {
      console.error('[AdminAuth] Falha ao regravar hash de senha:', err)
    }
  }

  // Cria nova sessão administrativa
  const sessionMeta = {
    ipAddress: c.req.header('cf-connecting-ip') || c.req.header('x-real-ip') || '127.0.0.1',
    userAgent: c.req.header('user-agent'),
  }
  const { token: sessionToken } = await createAdminSession(db, admin.id, sessionMeta)

  setAdminSessionCookie(c, sessionToken)

  await recordAudit(c, {
    action: 'admin.login',
    entity: 'admin',
    entityId: admin.id,
    actor: { type: 'admin', id: admin.id },
  })

  return c.json({
    success: true,
    authenticated: true,
    data: {
      admin: {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
      },
    },
  })
})

// Logout Administrativo
authRoutes.post('/logout', async (c) => {
  const db = await getDb()
  const hostToken = getCookie(c, HOST_ADMIN_COOKIE_NAME)
  const plainToken = getCookie(c, ADMIN_COOKIE_NAME)

  await recordAudit(c, {
    action: 'admin.logout',
    entity: 'admin',
    entityId: c.get('admin')?.id ?? null,
  })

  // Revoga todas as sessões presentes: um deploy antigo pode ter deixado os dois cookies.
  for (const token of new Set([hostToken, plainToken].filter((value): value is string => Boolean(value)))) {
    await revokeAdminSession(db, token)
  }
  deleteCookie(c, ADMIN_COOKIE_NAME, { path: '/' })
  // __Host- exige Secure também na remoção, senão o navegador ignora o Set-Cookie.
  deleteCookie(c, HOST_ADMIN_COOKIE_NAME, { path: '/', secure: true })
  return c.json({ success: true, message: 'Sessão administrativa encerrada com sucesso.' })
})

// Perfil do Administrador Conectado
authRoutes.get('/me', requireAdmin(), (c) => {
  const admin = c.get('admin')
  const apiKey = c.get('apiKey')
  return c.json({
    success: true,
    data: {
      admin: admin || null,
      apiKey: apiKey ? { name: apiKey.name, type: apiKey.type } : null,
    },
  })
})

// Listar membros da equipe
authRoutes.get('/members', requireAdmin(), async (c) => {
  const db = await getDb()
  const members = await db
    .select({
      id: ekAdmins.id,
      name: ekAdmins.name,
      email: ekAdmins.email,
      role: ekAdmins.role,
      createdAt: ekAdmins.createdAt,
      updatedAt: ekAdmins.updatedAt,
    })
    .from(ekAdmins)
    .all()

  return c.json({ success: true, data: members })
})

// Cadastrar novo membro da equipe
authRoutes.post('/members', requireAdmin(), async (c) => {
  const caller = c.get('admin')
  // Apenas 'owner' ou 'admin' podem convidar novos membros
  if (caller && caller.role !== 'owner' && caller.role !== 'admin') {
    return c.json(
      { success: false, error: { message: 'Apenas proprietários ou administradores podem adicionar membros.' } },
      403,
    )
  }

  const parsed = AdminMemberCreateSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_MEMBER_INPUT',
          message: parsed.error.errors[0]?.message || 'Dados do membro inválidos.',
        },
      },
      400,
    )
  }

  const { name, email, password, role } = parsed.data
  const db = await getDb()
  const existing = await db.select().from(ekAdmins).where(eq(ekAdmins.email, email)).get()
  if (existing) {
    return c.json(
      { success: false, error: { message: 'Já existe um membro cadastrado com este e-mail.' } },
      400,
    )
  }

  const assignedRole = role ?? 'developer'

  const passwordHash = await hashPassword(password)
  const id = nanoid()
  const now = new Date()

  try {
    await db.insert(ekAdmins).values({
      id,
      name,
      email,
      password: passwordHash,
      role: assignedRole,
      createdAt: now,
      updatedAt: now,
    })
  } catch (error) {
    // Corrida entre a checagem e o insert: e-mail é único em _ek_admins.
    // Outras falhas (D1 indisponível, etc.) não podem virar 409.
    if (!isUniqueConstraintError(error)) throw error
    return c.json(
      { success: false, error: { code: 'CONFLICT', message: 'Já existe um membro cadastrado com este e-mail.' } },
      409,
    )
  }

  return c.json(
    {
      success: true,
      message: 'Membro adicionado com sucesso!',
      data: { id, name, email, role: assignedRole },
    },
    201,
  )
})

// Alterar papel de um membro da equipe
authRoutes.patch('/members/:id', requireAdmin(), async (c) => {
  const caller = c.get('admin')
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({}))
  const newRole = body.role

  if (caller && caller.role !== 'owner') {
    return c.json(
      { success: false, error: { message: 'Apenas o proprietário pode alterar funções de membros.' } },
      403,
    )
  }

  const allowedRoles = ['admin', 'developer', 'viewer']
  if (!allowedRoles.includes(newRole)) {
    return c.json({ success: false, error: { message: 'Função de membro inválida.' } }, 400)
  }

  const db = await getDb()
  const target = await db.select().from(ekAdmins).where(eq(ekAdmins.id, id)).get()
  if (!target) {
    return c.json({ success: false, error: { message: 'Membro não encontrado.' } }, 404)
  }

  if (target.role === 'owner') {
    return c.json(
      { success: false, error: { message: 'A função do proprietário não pode ser rebaixada.' } },
      400,
    )
  }

  await db.update(ekAdmins).set({ role: newRole, updatedAt: new Date() }).where(eq(ekAdmins.id, id))
  return c.json({ success: true, message: `Função atualizada para ${newRole}.` })
})

// Remover membro da equipe
authRoutes.delete('/members/:id', requireAdmin(), async (c) => {
  const caller = c.get('admin')
  const id = c.req.param('id')

  if (caller && caller.role !== 'owner') {
    return c.json(
      { success: false, error: { message: 'Apenas o proprietário pode remover membros da equipe.' } },
      403,
    )
  }

  const db = await getDb()
  const target = await db.select().from(ekAdmins).where(eq(ekAdmins.id, id)).get()
  if (!target) {
    return c.json({ success: false, error: { message: 'Membro não encontrado.' } }, 404)
  }

  if (target.role === 'owner') {
    return c.json(
      { success: false, error: { message: 'O proprietário da instalação não pode ser removido.' } },
      400,
    )
  }

  await db.delete(ekAdminSessions).where(eq(ekAdminSessions.adminId, id)).catch(() => {})
  await db.delete(ekAdmins).where(eq(ekAdmins.id, id))
  return c.json({ success: true, message: 'Membro removido da equipe com sucesso.' })
})
