import type { Context } from 'hono'
import type { AppEnv } from '../types'
import { getDb } from '../db'
import { getBindings } from '../env'
import { ekSettings } from '../db/schema'
import { EpochCache } from '../cache/epoch-cache'
import { createCacheApiBackend } from '../cache/persistent-cache'
import { bumpCacheEpoch, readCacheEpoch } from '../cache/cache-epoch'

export interface SecurityConfig {
  allowedOrigins: string[]
  allowedIps: string[]
  blockExternalLocalhost: boolean
}

const securityConfigCache = new EpochCache({
  namespace: 'security_config',
  defaultTtlMs: 5000,
  epochTtlMs: 1000,
  backend: createCacheApiBackend(),
  readEpoch: () => readCacheEpoch('security_config'),
})

const LOCAL_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i

export function isLocalhostOrigin(origin: string): boolean {
  if (!origin) return false
  return LOCAL_ORIGIN_REGEX.test(origin.trim())
}

/** Normaliza uma origem (scheme://host:port) descartando paths e barras finais. */
export function normalizeOrigin(origin: string): string | null {
  try {
    return new URL(origin.trim()).origin
  } catch {
    return null
  }
}

/**
 * Allowlist de origens com comparação exata: 'https://app.exemplo.com' NÃO autoriza
 * 'https://app.exemplo.com.atacante.net'. Use '*' apenas de forma explícita.
 */
export function isOriginAllowed(origin: string, allowedOrigins: string[]): boolean {
  const normalized = normalizeOrigin(origin)
  if (!normalized) return false

  return allowedOrigins.some((allowed) => {
    const entry = String(allowed).trim()
    if (!entry) return false
    if (entry === '*') return true
    return normalizeOrigin(entry) === normalized
  })
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null
    value = (value << 8) + octet
  }
  return value >>> 0
}

function isIpv4InCidr(ip: string, cidr: string): boolean {
  const [range, bitsRaw] = cidr.split('/')
  if (!bitsRaw || !/^\d+$/.test(bitsRaw)) return false
  const bits = Number(bitsRaw)
  const ipInt = ipv4ToInt(ip)
  const rangeInt = ipv4ToInt(range)

  if (ipInt === null || rangeInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return false
  }
  if (bits === 0) return true

  const mask = (0xffffffff << (32 - bits)) >>> 0
  return (ipInt & mask) === (rangeInt & mask)
}

/**
 * Allowlist de IPs com comparação exata ou CIDR IPv4 explícito (ex: 10.0.0.0/8).
 * Prefixos parciais ('10.0.0.1' autorizando '10.0.0.10') são rejeitados.
 */
export function isIpAllowed(clientIp: string, allowedIps: string[]): boolean {
  const ip = clientIp.trim()
  return allowedIps.some((entry) => {
    const allowed = String(entry).trim()
    if (!allowed) return false
    if (allowed === '*') return true
    if (allowed.includes('/')) return isIpv4InCidr(ip, allowed)
    return allowed === ip
  })
}

export function getClientIp(c: Context<AppEnv>): string {
  // Em Cloudflare o objeto Request.cf é injetado pelo runtime (não é header),
  // então só nele confiamos em cf-connecting-ip.
  const cfProperties = (c.req.raw as any)?.cf
  if (cfProperties) {
    const cfIp = c.req.header('cf-connecting-ip')
    if (cfIp) return cfIp.trim()
  }

  // Fora da Cloudflare, headers de proxy só valem quando o operador declara
  // (TRUST_PROXY_HEADERS=true); caso contrário seriam spoofáveis pelo cliente.
  const trustProxyHeaders =
    typeof process !== 'undefined' && process.env?.TRUST_PROXY_HEADERS === 'true'

  if (trustProxyHeaders) {
    const realIp = c.req.header('x-real-ip')
    if (realIp) return realIp.trim()

    const forwarded = c.req.header('x-forwarded-for')
    if (forwarded) {
      const parts = forwarded.split(',')
      return parts[0].trim()
    }
  }

  return '127.0.0.1'
}

export function isLoopbackIp(ip: string): boolean {
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === 'localhost' ||
    ip.startsWith('127.') ||
    ip === '0.0.0.0'
  )
}

async function loadSecurityConfig(): Promise<SecurityConfig> {
  return securityConfigCache.get('config', async () => {
    const db = await getDb()
    const settings = await db.select().from(ekSettings).all()
    const settingsMap = new Map(settings.map((s) => [s.key, s.value]))

    const allowedOriginsRaw = settingsMap.get('security_allowed_origins') || '[]'
    const allowedIpsRaw = settingsMap.get('security_allowed_ips') || '[]'
    const blockExternalLocalhostRaw = settingsMap.get('security_block_external_localhost') || 'true'

    return {
      allowedOrigins: JSON.parse(allowedOriginsRaw),
      allowedIps: JSON.parse(allowedIpsRaw),
      blockExternalLocalhost: blockExternalLocalhostRaw === 'true',
    }
  })
}

/**
 * Configuração para o enforcement de cada requisição: em falha de leitura usa
 * os defaults restritivos (fail-safe) para não derrubar o tráfego.
 */
export async function getSecurityConfig(): Promise<SecurityConfig> {
  try {
    return await loadSecurityConfig()
  } catch {
    return {
      allowedOrigins: [],
      allowedIps: [],
      blockExternalLocalhost: true,
    }
  }
}

/**
 * Configuração para o painel administrativo: propaga a falha de leitura para a
 * UI não exibir defaults como se fossem a configuração real (e depois salvá-los por cima).
 */
export async function getSecurityConfigStrict(): Promise<SecurityConfig> {
  return loadSecurityConfig()
}

export async function invalidateSecurityConfigCache() {
  // Invalida imediatamente neste isolate (inclusive o L2 da chave 'config') e
  // propaga o epoch para os demais.
  securityConfigCache.invalidate('config')
  try {
    await bumpCacheEpoch('security_config')
  } catch (err) {
    console.warn('[Cache] Falha ao invalidar epoch de segurança:', err)
  }
}

export async function checkIpAccess(c: Context<AppEnv>): Promise<{ allowed: boolean; reason?: string }> {
  const config = await getSecurityConfig()
  const clientIp = getClientIp(c)

  // Se não há whitelist de IPs definida, acesso aberto
  if (!config.allowedIps || config.allowedIps.length === 0) {
    return { allowed: true }
  }

  // Com allowlist configurada, loopback não é auto-autorizado: o operador precisa
  // declarar 127.0.0.1 explicitamente (ou configurar TRUST_PROXY_HEADERS).
  const isAllowed = isIpAllowed(clientIp, config.allowedIps)

  if (!isAllowed) {
    return {
      allowed: false,
      reason: `Acesso bloqueado: o IP ${clientIp} não está autorizado a acessar esta instância.`,
    }
  }

  return { allowed: true }
}

export async function resolveCorsOrigin(origin: string, c: Context<AppEnv>): Promise<string | null> {
  if (!origin) return '*'

  const normalizedOrigin = normalizeOrigin(origin)
  if (!normalizedOrigin) return null

  // Requisições same-origin são sempre permitidas
  try {
    if (new URL(c.req.url).origin === normalizedOrigin) return origin
  } catch {
    // URL inválida: segue para a allowlist
  }

  const config = await getSecurityConfig()
  const clientIp = getClientIp(c)

  // Proteção de localhost: se a origem declarada é localhost/127.0.0.1
  const isLocalOrigin = isLocalhostOrigin(origin)

  if (isLocalOrigin && config.blockExternalLocalhost) {
    // Se a requisição chega de uma máquina remota (não loopback), bloqueia
    if (!isLoopbackIp(clientIp)) {
      return null
    }
  }

  // Origens confiáveis básicas (dev local + URL pública da própria instância)
  const bindings = await getBindings()
  const defaultOrigins = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    bindings.APP_URL,
  ].filter((value): value is string => Boolean(value))

  if (
    isOriginAllowed(origin, defaultOrigins) ||
    (isLocalOrigin && isLoopbackIp(clientIp) && (!config.allowedOrigins || config.allowedOrigins.length === 0))
  ) {
    return origin
  }

  // Lista de origens configurada pelo operador (comparação exata, '*' explícito)
  if (config.allowedOrigins && config.allowedOrigins.length > 0) {
    return isOriginAllowed(origin, config.allowedOrigins) ? origin : null
  }

  // Sem allowlist configurada: fechado por padrão (não reflete origens arbitrárias)
  return null
}
