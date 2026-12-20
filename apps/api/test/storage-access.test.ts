import { describe, it, expect } from 'vitest'
import {
  canCreateObject,
  canListBucket,
  canReadBucket,
  canReadObject,
  canWriteBucket,
  canWriteObject,
  normalizeStorageRule,
  resolveBucketConfig,
  UNREGISTERED_BUCKET_CONFIG,
  type BucketConfig,
  type StorageCaller,
} from '../src/server/storage/access'

const anon: StorageCaller = { isPrivileged: false, isAuthenticated: false, userId: null }
const userA: StorageCaller = { isPrivileged: false, isAuthenticated: true, userId: 'user-a' }
const userB: StorageCaller = { isPrivileged: false, isAuthenticated: true, userId: 'user-b' }
const service: StorageCaller = { isPrivileged: true, isAuthenticated: true, userId: null }

function config(overrides: Partial<BucketConfig>): BucketConfig {
  return { isPublic: false, readRule: 'authenticated', writeRule: 'authenticated', ...overrides }
}

describe('Storage Access Rules', () => {
  it('buckets não registrados falham fechados (service_only)', () => {
    expect(resolveBucketConfig(null)).toEqual(UNREGISTERED_BUCKET_CONFIG)
    expect(UNREGISTERED_BUCKET_CONFIG.readRule).toBe('service_only')
    expect(UNREGISTERED_BUCKET_CONFIG.writeRule).toBe('service_only')
    expect(canReadBucket(resolveBucketConfig(undefined), anon)).toBe(false)
    expect(canReadBucket(resolveBucketConfig(undefined), userA)).toBe(false)
    expect(canReadBucket(resolveBucketConfig(undefined), service)).toBe(true)
  })

  it('regra desconhecida ou vazia falha fechada como service_only', () => {
    expect(normalizeStorageRule('weird_rule', 'authenticated')).toBe('service_only')
    expect(normalizeStorageRule('', 'authenticated')).toBe('service_only')
    expect(normalizeStorageRule(undefined, 'authenticated')).toBe('authenticated')
    const cfg = config({ readRule: 'weird_rule' as any })
    expect(canReadBucket(cfg, userA)).toBe(false)
    expect(canReadBucket(cfg, service)).toBe(true)
  })

  it('readRule public permite anônimo', () => {
    const cfg = config({ readRule: 'public' })
    expect(canReadBucket(cfg, anon)).toBe(true)
    expect(canReadObject(cfg, { userId: 'user-a' }, anon)).toBe(true)
  })

  it('readRule authenticated exige identidade autenticada', () => {
    const cfg = config({ readRule: 'authenticated' })
    expect(canReadBucket(cfg, anon)).toBe(false)
    expect(canReadBucket(cfg, userA)).toBe(true)
  })

  it('readRule owner exige que o recurso pertença ao chamador', () => {
    const cfg = config({ readRule: 'owner' })
    expect(canReadObject(cfg, { userId: 'user-a' }, userA)).toBe(true)
    expect(canReadObject(cfg, { userId: 'user-a' }, userB)).toBe(false)
    expect(canReadObject(cfg, { userId: null }, userA)).toBe(false)
    expect(canReadObject(cfg, { userId: 'user-a' }, anon)).toBe(false)
    expect(canReadObject(cfg, { userId: 'user-a' }, service)).toBe(true)
  })

  it('writeRule owner exige posse para sobrescrever/excluir, mas service_role ignora', () => {
    const cfg = config({ writeRule: 'owner' })
    expect(canWriteObject(cfg, { userId: 'user-a' }, userA)).toBe(true)
    expect(canWriteObject(cfg, { userId: 'user-a' }, userB)).toBe(false)
    expect(canWriteObject(cfg, { userId: 'user-a' }, service)).toBe(true)
  })

  it('owner read permite listagem autenticada e criação de objeto próprio', () => {
    const cfg = config({ readRule: 'owner', writeRule: 'owner' })
    expect(canListBucket(cfg, anon)).toBe(false)
    expect(canListBucket(cfg, userA)).toBe(true)
    expect(canCreateObject(cfg, anon)).toBe(false)
    expect(canCreateObject(cfg, userA)).toBe(true)
    expect(canCreateObject(cfg, service)).toBe(true)
  })

  it('writeRule service_only bloqueia usuários comuns', () => {
    const cfg = config({ writeRule: 'service_only' })
    expect(canWriteBucket(cfg, userA)).toBe(false)
    expect(canWriteBucket(cfg, anon)).toBe(false)
    expect(canWriteBucket(cfg, service)).toBe(true)
  })
})
