import { sql, type SQL } from 'drizzle-orm'
import { getDb, type AppDatabase } from '../db'
import {
  ekAdminSessions,
  ekAuditLogs,
  ekRateLimits,
  ekWebhookDeliveries,
  sessions,
  verifications,
} from '../db/schema'

/**
 * Política de retenção dos dados operacionais. Auditoria e entregas de webhook
 * crescem para sempre sem poda; rate limits e sessões expiradas são descartáveis.
 */
export interface RetentionPolicy {
  /** Dias de retenção de _ek_audit_logs (0 desativa a poda). */
  auditLogDays: number
  /** Dias de retenção de _ek_webhook_deliveries (0 desativa a poda). */
  webhookDeliveryDays: number
  /** Horas de retenção de janelas de _ek_rate_limits (0 desativa a poda). */
  rateLimitHours: number
}

export const DEFAULT_RETENTION: Readonly<RetentionPolicy> = Object.freeze({
  auditLogDays: 90,
  webhookDeliveryDays: 30,
  rateLimitHours: 24,
})

/** Lote por DELETE: limita tempo/CPU por execução do Cron em backlogs grandes. */
const PRUNE_BATCH_SIZE = 500
/** Teto de lotes por categoria por execução; o restante fica para o próximo cron. */
const PRUNE_MAX_BATCHES = 200

export interface RetentionResult {
  auditLogs: number
  webhookDeliveries: number
  rateLimits: number
  expiredAdminSessions: number
  expiredSessions: number
  expiredVerifications: number
}

/** D1 devolve meta.changes; better-sqlite3 devolve changes. */
function affectedRows(result: any): number {
  return Number(result?.meta?.changes ?? result?.changes ?? 0)
}

/**
 * Executa o mesmo DELETE limitado até esgotar as linhas ou atingir o teto de
 * lotes. Cada lote é uma transação própria: progresso é preservado mesmo se a
 * execução for interrompida.
 */
async function pruneBatched(db: AppDatabase, statement: SQL): Promise<number> {
  let total = 0
  for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch++) {
    const changes = affectedRows(await db.run(statement))
    total += changes
    if (changes < PRUNE_BATCH_SIZE) break
  }
  return total
}

/**
 * Remove dados operacionais expirados. Idempotente e seguro para rodar em
 * paralelo (DELETEs condicionais por data). Retorna as contagens removidas.
 */
export async function pruneExpiredData(
  policy: RetentionPolicy = DEFAULT_RETENTION,
  now: Date = new Date(),
): Promise<RetentionResult> {
  const db = await getDb()
  const result: RetentionResult = {
    auditLogs: 0,
    webhookDeliveries: 0,
    rateLimits: 0,
    expiredAdminSessions: 0,
    expiredSessions: 0,
    expiredVerifications: 0,
  }

  const dayMs = 24 * 60 * 60 * 1000
  // Statements crus não carregam os encoders de coluna: datas viram epoch numérico
  // (segundos nas colunas timestamp do Drizzle; milissegundos em window_start).
  const cutoffSeconds = (date: Date) => Math.floor(date.getTime() / 1000)
  const nowSeconds = cutoffSeconds(now)

  if (policy.auditLogDays > 0) {
    const cutoff = new Date(now.getTime() - policy.auditLogDays * dayMs)
    if (!Number.isFinite(cutoff.getTime())) return result
    result.auditLogs = await pruneBatched(
      db,
      sql`DELETE FROM ${ekAuditLogs} WHERE rowid IN (
        SELECT rowid FROM ${ekAuditLogs} WHERE ${ekAuditLogs.createdAt} < ${cutoffSeconds(cutoff)} LIMIT ${PRUNE_BATCH_SIZE}
      )`,
    )
  }

  if (policy.webhookDeliveryDays > 0) {
    const cutoff = new Date(now.getTime() - policy.webhookDeliveryDays * dayMs)
    result.webhookDeliveries = await pruneBatched(
      db,
      sql`DELETE FROM ${ekWebhookDeliveries} WHERE rowid IN (
        SELECT rowid FROM ${ekWebhookDeliveries} WHERE ${ekWebhookDeliveries.createdAt} < ${cutoffSeconds(cutoff)} LIMIT ${PRUNE_BATCH_SIZE}
      )`,
    )
  }

  if (policy.rateLimitHours > 0) {
    // window_start é epoch em milissegundos (não um timestamp do Drizzle)
    const cutoffMs = now.getTime() - policy.rateLimitHours * 60 * 60 * 1000
    if (!Number.isFinite(cutoffMs)) return result
    result.rateLimits = await pruneBatched(
      db,
      sql`DELETE FROM ${ekRateLimits} WHERE key IN (
        SELECT key FROM ${ekRateLimits} WHERE ${ekRateLimits.windowStart} < ${cutoffMs} LIMIT ${PRUNE_BATCH_SIZE}
      )`,
    )
  }

  result.expiredAdminSessions = await pruneBatched(
    db,
    sql`DELETE FROM ${ekAdminSessions} WHERE rowid IN (
      SELECT rowid FROM ${ekAdminSessions} WHERE ${ekAdminSessions.expiresAt} < ${nowSeconds} LIMIT ${PRUNE_BATCH_SIZE}
    )`,
  )
  result.expiredSessions = await pruneBatched(
    db,
    sql`DELETE FROM ${sessions} WHERE rowid IN (
      SELECT rowid FROM ${sessions} WHERE ${sessions.expiresAt} < ${nowSeconds} LIMIT ${PRUNE_BATCH_SIZE}
    )`,
  )
  result.expiredVerifications = await pruneBatched(
    db,
    sql`DELETE FROM ${verifications} WHERE rowid IN (
      SELECT rowid FROM ${verifications} WHERE ${verifications.expiresAt} < ${nowSeconds} LIMIT ${PRUNE_BATCH_SIZE}
    )`,
  )

  return result
}
