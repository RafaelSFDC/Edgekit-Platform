import { getBindings } from './env'

/** Erro de API com status HTTP conhecido e mensagem segura para o cliente. */
export class ApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status = 400, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/**
 * Negação intencional de acesso (autenticação/autorização/política de linhas).
 * Tipada para que a resposta pública não dependa de comparar mensagens.
 */
export class PolicyDeniedError extends ApiError {
  constructor(message: string, status: 401 | 403 = 403) {
    super(message, status, status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN')
    this.name = 'PolicyDeniedError'
  }
}

/** Erros de política são intencionais e podem ser devolvidos ao cliente. */
export function isPolicyError(error: unknown): error is PolicyDeniedError {
  return error instanceof PolicyDeniedError
}

/**
 * Ambientes em que detalhes internos podem aparecer na resposta.
 * Allowlist explícita: qualquer valor desconhecido (incluindo ausente) é tratado
 * como produção, para um controle de segurança falhar fechado.
 */
export function isNonProductionEnvironment(environment: string | undefined): boolean {
  const value = (environment || '').toLowerCase()
  return value === 'development' || value === 'test' || value === 'local'
}

/**
 * Inverso fail-closed de {@link isNonProductionEnvironment}: qualquer ambiente
 * desconhecido ou ausente é tratado como produção, para que um deploy que
 * esqueça `ENVIRONMENT` nunca caia em segredos/comportamentos de desenvolvimento.
 */
export function isProductionEnvironment(environment: string | undefined): boolean {
  return !isNonProductionEnvironment(environment)
}

/**
 * Mensagem segura para o cliente: negações de política continuam explícitas;
 * detalhes internos (SQL, caminhos, stack) só aparecem fora de produção.
 */
export async function publicErrorMessage(
  error: unknown,
  fallback: string,
  context?: string,
): Promise<string> {
  if (error instanceof ApiError) {
    return error.message
  }

  console.error(`[API]${context ? ` ${context}:` : ''}`, error)

  const bindings = await getBindings()
  if (isNonProductionEnvironment(bindings.ENVIRONMENT) && error instanceof Error && error.message) {
    return error.message
  }

  return fallback
}
