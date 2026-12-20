import type { RequestCaller } from '../auth/caller'

/**
 * Regras de acesso a buckets de storage.
 * A regra do bucket é a fonte de verdade; o flag `isPublic` do objeto não concede acesso.
 * Valores desconhecidos falham fechados (tratados como service_only).
 */
export type StorageRule = 'public' | 'authenticated' | 'owner' | 'service_only'

export interface BucketConfig {
  isPublic: boolean
  readRule: StorageRule
  writeRule: StorageRule
}

export interface StorageObjectSubject {
  userId?: string | null
}

export type StorageCaller = RequestCaller

// Deny-by-default: um bucket não registrado não é acessível por usuários comuns.
// O operador precisa registrar o bucket (e definir readRule/writeRule) para abri-lo.
export const UNREGISTERED_BUCKET_CONFIG: BucketConfig = {
  isPublic: false,
  readRule: 'service_only',
  writeRule: 'service_only',
}

const KNOWN_RULES: StorageRule[] = ['public', 'authenticated', 'owner', 'service_only']

export function normalizeStorageRule(rule: string | null | undefined, fallback: StorageRule): StorageRule {
  if (rule === undefined || rule === null) {
    return fallback
  }
  if ((KNOWN_RULES as string[]).includes(rule)) {
    return rule as StorageRule
  }
  return 'service_only'
}

export function resolveBucketConfig(bucket: {
  isPublic?: boolean | null
  readRule?: string | null
  writeRule?: string | null
} | null | undefined): BucketConfig {
  if (!bucket) {
    return UNREGISTERED_BUCKET_CONFIG
  }

  return {
    isPublic: Boolean(bucket.isPublic),
    // Deny-by-default também para regras nulas: o operador precisa escolher explicitamente.
    readRule: normalizeStorageRule(bucket.readRule, 'service_only'),
    writeRule: normalizeStorageRule(bucket.writeRule, 'service_only'),
  }
}

function evaluateRule(
  rule: StorageRule,
  caller: StorageCaller,
  resourceOwnerId?: string | null,
): boolean {
  if (caller.isPrivileged) {
    return true
  }

  switch (rule) {
    case 'public':
      return true
    case 'authenticated':
      return caller.isAuthenticated
    case 'owner':
      return (
        caller.isAuthenticated &&
        Boolean(caller.userId) &&
        Boolean(resourceOwnerId) &&
        caller.userId === resourceOwnerId
      )
    case 'service_only':
    default:
      return false
  }
}

export function canReadBucket(config: BucketConfig, caller: StorageCaller): boolean {
  return evaluateRule(config.readRule, caller)
}

export function canWriteBucket(config: BucketConfig, caller: StorageCaller): boolean {
  return evaluateRule(config.writeRule, caller)
}

/**
 * Listagem: com regra owner um usuário autenticado pode listar, mas só vê os próprios
 * objetos (o filtro por userId é aplicado pela rota).
 */
export function canListBucket(config: BucketConfig, caller: StorageCaller): boolean {
  if (config.readRule === 'owner') {
    return caller.isPrivileged || caller.isAuthenticated
  }
  return evaluateRule(config.readRule, caller)
}

/**
 * Criação de objeto: com regra owner o chamador autenticado se torna o dono do novo
 * objeto, então não há posse pré-existente a exigir.
 */
export function canCreateObject(config: BucketConfig, caller: StorageCaller): boolean {
  if (config.writeRule === 'owner') {
    return caller.isPrivileged || caller.isAuthenticated
  }
  return evaluateRule(config.writeRule, caller)
}

export function canReadObject(
  config: BucketConfig,
  object: StorageObjectSubject,
  caller: StorageCaller,
): boolean {
  return evaluateRule(config.readRule, caller, object.userId)
}

export function canWriteObject(
  config: BucketConfig,
  object: StorageObjectSubject,
  caller: StorageCaller,
): boolean {
  return evaluateRule(config.writeRule, caller, object.userId)
}
