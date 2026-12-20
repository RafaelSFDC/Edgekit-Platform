import type { AppBindings } from '../env'
import { getBindings } from '../env'
import { isProductionEnvironment } from '../errors'

const DEV_AUTH_SECRET = 'dev-edgekit-platform-secret-change-in-production'
export const MIN_AUTH_SECRET_LENGTH = 32

type SecretBindings = Pick<AppBindings, 'BETTER_AUTH_SECRET' | 'ENVIRONMENT'>

/**
 * Resolve o segredo de assinatura consumido pelo Better Auth e pelas URLs de storage.
 * Em produção a ausência de um segredo forte é um erro fatal: nunca cair em literal público.
 */
export function resolveAuthSecret(bindings: SecretBindings): string {
  // Fail-closed: ambiente ausente ou desconhecido conta como produção.
  const isProduction = isProductionEnvironment(bindings.ENVIRONMENT)
  const secret = bindings.BETTER_AUTH_SECRET?.trim()

  if (!secret) {
    if (isProduction) {
      throw new Error(
        'BETTER_AUTH_SECRET is not configured. Run `wrangler secret put BETTER_AUTH_SECRET` with a random value of at least ' +
          `${MIN_AUTH_SECRET_LENGTH} characters before deploying to production.`,
      )
    }
    return DEV_AUTH_SECRET
  }

  if (isProduction && secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters in production (received ${secret.length}).`,
    )
  }

  return secret
}

export async function getAuthSecret(): Promise<string> {
  const bindings = await getBindings()
  return resolveAuthSecret(bindings)
}
