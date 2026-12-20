/**
 * Diferencia violação de unicidade de outras falhas do D1/SQLite.
 *
 * Um `catch` que sempre responde 409 "já existe" esconde indisponibilidade do
 * banco e outras violações de constraint atrás de uma mensagem errada.
 */
export function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /unique constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(message)
}
