import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { bearer, jwt, admin, organization, twoFactor, magicLink, emailOTP } from 'better-auth/plugins'
import { passkey } from '@better-auth/passkey'
import { getDatabaseRuntime, schema } from '../db'
import { getBindings } from '../env'
import { ensureDefaultKeys } from './keys'
import { getAuthSecret } from './secrets'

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
      magicLink({
        sendMagicLink: async ({ email, url }) => {
          console.log(`[Edgekit Auth MagicLink] Sent to ${email}: ${url}`)
        },
      }),
      emailOTP({
        sendVerificationOTP: async ({ email, otp, type }) => {
          console.log(`[Edgekit Auth EmailOTP] Sent to ${email} (type: ${type}): ${otp}`)
        },
      }),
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
    socialProviders:
      bindings.GOOGLE_CLIENT_ID && bindings.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: bindings.GOOGLE_CLIENT_ID as string,
              clientSecret: bindings.GOOGLE_CLIENT_SECRET as string,
            },
          }
        : {},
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
