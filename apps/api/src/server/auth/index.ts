import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { bearer, jwt, admin, organization, twoFactor, magicLink, emailOTP } from 'better-auth/plugins'
import { passkey } from '@better-auth/passkey'
import { getDatabaseRuntime, schema } from '../db'
import { getBindings } from '../env'
import type { AppBindings } from '../env'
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
    trustedOrigins: [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://localhost:5173',
      baseUrl,
    ],
  })

  authCache.set(runtime.db as object, auth)

  return auth
}

export async function getSessionFromHeaders(headers: HeadersInit) {
  try {
    const auth = await getAuth()
    return await auth.api.getSession({ headers })
  } catch {
    return null
  }
}
