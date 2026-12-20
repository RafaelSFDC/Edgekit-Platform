import { sql, type SQL } from 'drizzle-orm'

/**
 * D1 limita o número de parâmetros vinculados por statement (100). Usamos 90
 * para manter margem quando a mesma query já tem outros parâmetros (id, policy).
 */
export const MAX_IN_PARAMS = 90

/**
 * Monta `col IN (...)` (ou `NOT IN`) sem nunca estourar o limite de parâmetros
 * do D1.
 *
 * Listas pequenas viram parâmetros individuais (caminho comum). Listas maiores
 * são passadas como UM único parâmetro JSON e expandidas no banco com
 * `json_each`, o que mantém a contagem de parâmetros constante. Note que
 * apenas quebrar em vários `IN (...) OR ...` não resolveria: o limite do D1 é
 * por statement, não por expressão.
 */
export function buildInClause(
  column: SQL,
  values: readonly unknown[],
  options?: { negate?: boolean },
): SQL | null {
  if (values.length === 0) return null

  const negate = options?.negate === true

  if (values.length <= MAX_IN_PARAMS) {
    const list = sql.join(
      values.map((value) => sql`${value}`),
      sql.raw(', '),
    )
    return negate ? sql`${column} NOT IN (${list})` : sql`${column} IN (${list})`
  }

  const jsonValues = JSON.stringify(values)
  return negate
    ? sql`${column} NOT IN (SELECT value FROM json_each(${jsonValues}))`
    : sql`${column} IN (SELECT value FROM json_each(${jsonValues}))`
}
