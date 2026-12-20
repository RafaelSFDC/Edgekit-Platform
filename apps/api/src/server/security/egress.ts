/**
 * Egress seguro para chamadas HTTP de saída (webhooks).
 *
 * Inspirado no hostFetch do EmDash: valida cada hop (inclusive redirects),
 * recusa destinos em redes privadas/loopback/link-local/metadata, remove
 * credenciais da URL, limita o corpo lido e aplica deadline.
 *
 * Limitação conhecida: não é possível resolver DNS dentro do runtime, então um
 * hostname público que resolva para 127.0.0.1 (rebinding) não é detectado aqui.
 */

export class EgressBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EgressBlockedError'
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
])

const DEFAULT_TIMEOUT_MS = 6000
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024
const MAX_REDIRECTS = 3

function parseIpv4(host: string): number | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = (value << 8) + octet
  }
  return value >>> 0
}

function isBlockedIpv4(value: number): boolean {
  const inRange = (base: number, bits: number) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (value & mask) === (base & mask)
  }

  return (
    inRange(0x00000000, 8) || // 0.0.0.0/8
    inRange(0x0a000000, 8) || // 10.0.0.0/8
    inRange(0x64400000, 10) || // 100.64.0.0/10 (CGNAT)
    inRange(0x7f000000, 8) || // loopback
    inRange(0xa9fe0000, 16) || // link-local / metadata
    inRange(0xac100000, 12) || // 172.16.0.0/12
    inRange(0xc0a80000, 16) || // 192.168.0.0/16
    inRange(0xc6120000, 15) || // 198.18.0.0/15
    inRange(0xe0000000, 4) || // multicast
    inRange(0xf0000000, 4) // reserved
  )
}

function parseIpv6(host: string): number[] | null {
  const input = host.toLowerCase()
  if (!/^[0-9a-f:]+$/.test(input)) return null

  const doubleColon = input.indexOf('::')
  const headPart = doubleColon === -1 ? input : input.slice(0, doubleColon)
  const tailPart = doubleColon === -1 ? '' : input.slice(doubleColon + 2)
  const head = headPart ? headPart.split(':') : []
  const tail = tailPart ? tailPart.split(':') : []

  if (doubleColon === -1 && head.length !== 8) return null
  if (doubleColon !== -1 && head.length + tail.length > 7) return null

  const groups = [
    ...head,
    ...Array.from({ length: 8 - head.length - tail.length }, () => '0'),
    ...tail,
  ]
  if (groups.length !== 8) return null

  const bytes: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    const value = parseInt(group, 16)
    bytes.push((value >> 8) & 0xff, value & 0xff)
  }
  return bytes
}

/** Extrai o IPv4 embutido (mapped/translated/compatible/NAT64) dos 16 bytes, se houver. */
function extractEmbeddedIpv4(bytes: number[]): number | null {
  const zeroPrefix = (length: number) => bytes.slice(0, length).every((byte) => byte === 0)
  const ipv4 =
    (((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0)

  // ::/96 (IPv4-compatible)
  if (zeroPrefix(12)) return ipv4
  // ::ffff:0:0/96 (IPv4-mapped)
  if (zeroPrefix(10) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (zeroPrefix(8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) {
    return ipv4
  }
  // 64:ff9b::/96 (NAT64)
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.slice(4, 12).every((byte) => byte === 0)
  ) {
    return ipv4
  }
  return null
}

function isBlockedIpv6(host: string): boolean {
  const bytes = parseIpv6(host)
  if (!bytes) return true // fail closed

  if (bytes.every((byte) => byte === 0)) return true // ::
  if ((bytes[0] & 0xfe) === 0xfc) return true // fc00::/7 (unique local)
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true // fe80::/10 (link-local)
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true // fec0::/10 (site-local)
  if (bytes[0] === 0xff) return true // ff00::/8 (multicast)

  const embedded = extractEmbeddedIpv4(bytes)
  if (embedded !== null && isBlockedIpv4(embedded)) return true

  return false
}

export function isBlockedEgressHostname(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')

  if (!host) return true
  if (BLOCKED_HOSTNAMES.has(host)) return true
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }

  const ipv4 = parseIpv4(host)
  if (ipv4 !== null) return isBlockedIpv4(ipv4)

  if (host.includes(':')) return isBlockedIpv6(host)

  return false
}

/**
 * Valida uma URL de egresso e devolve o objeto URL. Lança EgressBlockedError
 * para protocolos não-HTTP, credenciais embutidas ou destinos privados.
 * O parser WHATWG já normaliza formas numéricas de IPv4 (ex: 2130706433 → 127.0.0.1).
 */
export function assertEgressUrlAllowed(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new EgressBlockedError('URL inválida.')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressBlockedError('Apenas URLs http(s) são permitidas.')
  }
  if (url.username || url.password) {
    throw new EgressBlockedError('URLs com credenciais embutidas não são permitidas.')
  }
  if (isBlockedEgressHostname(url.hostname)) {
    throw new EgressBlockedError(
      'Destino bloqueado: endereços locais, privados ou de metadata não são permitidos.',
    )
  }

  return url
}

export interface SafeFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  maxResponseBytes?: number
}

export interface SafeFetchResult {
  status: number
  ok: boolean
  statusText: string
  finalUrl: string
  bodyText: string
  truncated: boolean
}

async function readCapped(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body || maxBytes <= 0) {
    try {
      await res.body?.cancel()
    } catch {
      // corpo opcional
    }
    return { text: '', truncated: Boolean(res.body) }
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue

    const remaining = maxBytes - total
    if (value.byteLength > remaining) {
      chunks.push(value.slice(0, remaining))
      total += remaining
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }

    chunks.push(value)
    total += value.byteLength
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return { text: new TextDecoder().decode(merged), truncated }
}

/**
 * fetch com validação de destino em cada hop. Redirects só são seguidos quando
 * permanecem no mesmo host/protocolo (evita reenviar payload a outro destino).
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs

  let current = assertEgressUrlAllowed(rawUrl)
  const initialOrigin = current.origin

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new Error('Tempo limite de entrega excedido.')
    }

    const res = await fetch(current.toString(), {
      method: options.method ?? 'POST',
      headers: options.headers,
      body: options.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(remainingMs),
    })

    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      const next = new URL(location, current)
      const validated = assertEgressUrlAllowed(next.toString())
      if (validated.origin !== initialOrigin) {
        // Não segue redirect cross-origin: devolve o 3xx como resultado final
        const { text, truncated } = await readCapped(res, maxResponseBytes)
        return {
          status: res.status,
          ok: false,
          statusText: res.statusText,
          finalUrl: current.toString(),
          bodyText: text,
          truncated,
        }
      }
      try {
        await res.body?.cancel()
      } catch {
        // corpo do redirect é descartado
      }
      current = validated
      continue
    }

    const { text, truncated } = await readCapped(res, maxResponseBytes)
    return {
      status: res.status,
      ok: res.ok,
      statusText: res.statusText,
      finalUrl: current.toString(),
      bodyText: text,
      truncated,
    }
  }

  throw new Error('Número máximo de redirects excedido.')
}
