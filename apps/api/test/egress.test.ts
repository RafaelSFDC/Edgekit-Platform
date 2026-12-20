import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  assertEgressUrlAllowed,
  EgressBlockedError,
  isBlockedEgressHostname,
  safeFetch,
} from '../src/server/security/egress'

describe('Egress guard (SSRF)', () => {
  it('bloqueia loopback, redes privadas, link-local e metadata', () => {
    const blockedUrls = [
      'http://127.0.0.1/x',
      'http://localhost:3000/hook',
      'http://sub.localhost/hook',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
      'http://10.0.0.1/',
      'http://192.168.1.10/',
      'http://172.16.0.1/',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://2130706433/', // normalizado pelo parser para 127.0.0.1
      'http://0x7f000001/',
      'http://metadata.google.internal/',
      // IPv4 embutido em IPv6 (serializado em hex pelo parser WHATWG)
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[::127.0.0.1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[ff02::1]/',
    ]

    for (const url of blockedUrls) {
      expect(() => assertEgressUrlAllowed(url)).toThrow(EgressBlockedError)
    }
  })

  it('bloqueia protocolos não-HTTP e credenciais embutidas', () => {
    expect(() => assertEgressUrlAllowed('file:///etc/passwd')).toThrow(EgressBlockedError)
    expect(() => assertEgressUrlAllowed('ftp://example.com/')).toThrow(EgressBlockedError)
    expect(() => assertEgressUrlAllowed('https://user:pass@example.com/')).toThrow(EgressBlockedError)
    expect(() => assertEgressUrlAllowed('nao-e-url')).toThrow(EgressBlockedError)
  })

  it('permite hosts públicos', () => {
    expect(assertEgressUrlAllowed('https://example.com/hook').hostname).toBe('example.com')
    expect(assertEgressUrlAllowed('http://8.8.8.8/').hostname).toBe('8.8.8.8')
    expect(isBlockedEgressHostname('example.com')).toBe(false)
    expect(isBlockedEgressHostname('localhost.attacker.com')).toBe(false)
  })
})

describe('safeFetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('não segue redirect para host bloqueado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal' } }),
      ),
    )

    await expect(safeFetch('https://example.com/hook')).rejects.toThrow(EgressBlockedError)
  })

  it('não segue redirect cross-origin: devolve o 3xx como resultado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('', { status: 302, headers: { location: 'https://other.example/x' } }),
      ),
    )

    const res = await safeFetch('https://example.com/hook')
    expect(res.status).toBe(302)
    expect(res.ok).toBe(false)
  })

  it('segue redirect same-origin e aplica o cap de resposta', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: any) => {
        calls.push(String(input))
        if (calls.length === 1) {
          return new Response(null, { status: 307, headers: { location: '/next' } })
        }
        return new Response('x'.repeat(100), { status: 200 })
      }),
    )

    const res = await safeFetch('https://example.com/hook', { maxResponseBytes: 10 })
    expect(calls).toEqual(['https://example.com/hook', 'https://example.com/next'])
    expect(res.status).toBe(200)
    expect(res.bodyText.length).toBe(10)
    expect(res.truncated).toBe(true)
  })
})
