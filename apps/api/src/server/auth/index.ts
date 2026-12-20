import { betterAuth } from 'better-auth'
import { APIError } from 'better-auth/api'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { bearer, jwt, admin, organization, twoFactor, magicLink, emailOTP } from 'better-auth/plugins'
import { passkey } from '@better-auth/passkey'
import { getDatabaseRuntime, schema } from '../db'
import { getBindings } from '../env'
import type { AppBindings } from '../env'
import { isProductionEnvironment } from '../errors'
import { ensureDefaultKeys } from './keys'
import { getAuthSecret } from './secrets'

interface AuthEmail {
  to: string
  subject: string
  text: string
}

/**
 * Remetente de e-mail dos fluxos de auth (magic link e OTP).
 * Só existe quando há um binding `SEND_EMAIL` (Cloudflare Email Workers) e um
 * `EMAIL_FROM` verificado. Sem isso os plugins não são registrados: é melhor a
 * rota não existir do que vazar o link/OTP em logs (Workers Logs é 100% amostrado).
 */
function createAuthEmailSender(bindings: AppBindings): ((message: AuthEmail) => Promise<void>) | null {
  const binding = bindings.SEND_EMAIL
  const from = bindings.EMAIL_FROM?.trim()
  if (!binding || !from) return null
  return async ({ to, subject, text }) => {
    await binding.send({ from, to, subject, text })
  }
}

// A instância do Better Auth fica presa ao db (e à sessão D1) que recebeu no adapter.
// Em produção o db é por request, então o cache também é: WeakMap evita reutilizar
// uma sessão antiga entre requests e libera as instâncias antigas automaticamente.
const authCache = new WeakMap<object, any>()
let defaultKeysPromise: Promise<void> | null = null

function ensureDefaultKeysOnce(db: Parameters<typeof ensureDefaultKeys>[0]) {
  if (!defaultKeysPromise) {
    defaultKeysPromise = ensureDefaultKeys(db).catch((error) => {
      defaultKeysPromise = null
      throw error
    })
  }
  return defaultKeysPromise
}

export async function getAuth() {
  const runtime = await getDatabaseRuntime()

  const cachedAuth = authCache.get(runtime.db as object)
  if (cachedAuth) {
    return cachedAuth
  }

  const bindings = await getBindings()
  const baseUrl = bindings.APP_URL || 'http://localhost:3000'
  const secret = await getAuthSecret()
  const sendAuthEmail = createAuthEmailSender(bindings)

  // Origens de dev só valem quando a instância realmente roda em localhost.
  // Em produção com APP_URL pública, aceitar localhost permitiria CSRF/callbacks
  // a partir de uma página local do navegador do operador.
  const LOCAL_DEV_ORIGINS = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ]
  // Normaliza para origin: APP_URL pode ter barra final ou caminho, e a
  // comparação do Better Auth é feita contra o header Origin (sem path).
  let baseOrigin = baseUrl
  let baseUrlIsLoopback = true
  try {
    const parsed = new URL(baseUrl)
    baseOrigin = parsed.origin
    baseUrlIsLoopback = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(
      parsed.hostname,
    )
  } catch {
    // URL inválida: não bloqueia dev; o deploy:check exige uma APP_URL válida.
    baseUrlIsLoopback = true
  }
  const trustedOrigins = [
    ...(baseUrlIsLoopback || !isProductionEnvironment(bindings.ENVIRONMENT)
      ? LOCAL_DEV_ORIGINS
      : []),
    baseOrigin,
  ]

  // Garante as chaves de API essenciais no banco de forma segura (uma vez por isolate)
  await ensureDefaultKeysOnce(runtime.db)

  const auth = betterAuth({
    secret,
    baseURL: baseUrl,
    basePath: '/api/v1/auth',
    database: drizzleAdapter(runtime.db, {
      provider: runtime.provider,
      schema: {
        user: schema.users,
        session: schema.sessions,
        account: schema.accounts,
        verification: schema.verifications,
        organization: schema.organizations,
        member: schema.members,
        invitation: schema.invitations,
        twoFactor: schema.twoFactors,
        passkey: schema.passkeys,
        jwks: schema.jwks,
      },
    }),
    plugins: [
      bearer(),
      jwt(),
      passkey(),
      admin(),
      organization(),
      twoFactor({
        issuer: 'Edgekit Platform',
      }),
      ...(sendAuthEmail
        ? [
            magicLink({
              sendMagicLink: async ({ email, url }) => {
                await sendAuthEmail({
                  to: email,
                  subject: 'Seu link de acesso',
                  text: `Use este link para entrar: ${url}`,
                })
              },
            }),
            emailOTP({
              sendVerificationOTP: async ({ email, otp, type }) => {
                await sendAuthEmail({
                  to: email,
                  subject: 'Seu código de verificação',
                  text: `Seu código (${type}): ${otp}`,
                })
              },
            }),
          ]
        : []),
    ],
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 7200, // 2 horas de cache em cookie assinado para reduzir leituras no D1
      },
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
    },
    socialProviders: {
      ...(bindings.GOOGLE_CLIENT_ID && bindings.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: bindings.GOOGLE_CLIENT_ID as string,
              clientSecret: bindings.GOOGLE_CLIENT_SECRET as string,
            },
          }
        : {}),
      ...(bindings.GITHUB_CLIENT_ID && bindings.GITHUB_CLIENT_SECRET
        ? {
            github: {
              clientId: bindings.GITHUB_CLIENT_ID as string,
              clientSecret: bindings.GITHUB_CLIENT_SECRET as string,
            },
          }
        : {}),
    },
    trustedOrigins,
  })

  authCache.set(runtime.db as object, auth)

  return auth
}

export async function getSessionFromHeaders(headers: HeadersInit) {
  // Falha de configuração (secret ausente, adapter quebrado) deve estourar:
  // engolir e devolver null rebaixaria todo mundo para "anônimo" silenciosamente.
  const auth = await getAuth()
  try {
    return await auth.api.getSession({ headers })
  } catch (error) {
    // Credencial inválida/expirada é 4xx do Better Auth: equivale a "sem sessão".
    if (
      error instanceof APIError &&
      typeof error.statusCode === 'number' &&
      error.statusCode < 500
    ) {
      return null
    }
    console.error('[Auth] Falha ao resolver a sessão:', error)
    throw error
  }
}
