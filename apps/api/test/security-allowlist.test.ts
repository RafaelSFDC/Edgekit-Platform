import { describe, it, expect } from 'vitest'
import { isIpAllowed, isOriginAllowed, normalizeOrigin } from '../src/server/auth/security'
import { timingSafeEqualString } from '../src/server/auth/timing'

describe('Allowlists exatas (CORS/IP)', () => {
  it('normaliza origens descartando path e barra final', () => {
    expect(normalizeOrigin('https://app.example.com/path?x=1')).toBe('https://app.example.com')
    expect(normalizeOrigin('http://localhost:5173/')).toBe('http://localhost:5173')
    expect(normalizeOrigin('não-é-url')).toBeNull()
  })

  it('origem só casa exatamente (sem bypass por sufixo/prefixo)', () => {
    const allowed = ['https://app.example.com']
    expect(isOriginAllowed('https://app.example.com', allowed)).toBe(true)
    expect(isOriginAllowed('https://app.example.com/', allowed)).toBe(true)
    expect(isOriginAllowed('https://app.example.com.attacker.net', allowed)).toBe(false)
    expect(isOriginAllowed('https://attacker.net/app.example.com', allowed)).toBe(false)
    expect(isOriginAllowed('http://app.example.com', allowed)).toBe(false)
  })

  it('aceita wildcard apenas quando explícito', () => {
    expect(isOriginAllowed('https://anything.example', ['*'])).toBe(true)
    expect(isOriginAllowed('https://anything.example', [])).toBe(false)
  })

  it('IP exige match exato ou CIDR explícito', () => {
    expect(isIpAllowed('10.0.0.1', ['10.0.0.1'])).toBe(true)
    expect(isIpAllowed('10.0.0.10', ['10.0.0.1'])).toBe(false)
    expect(isIpAllowed('10.0.0.123', ['10.0.0.'])).toBe(false)
    expect(isIpAllowed('10.1.2.3', ['10.0.0.0/8'])).toBe(true)
    expect(isIpAllowed('11.0.0.1', ['10.0.0.0/8'])).toBe(false)
    expect(isIpAllowed('192.168.1.9', ['192.168.1.0/24'])).toBe(true)
    expect(isIpAllowed('192.168.2.9', ['192.168.1.0/24'])).toBe(false)
    expect(isIpAllowed('203.0.113.7', ['*'])).toBe(true)
    expect(isIpAllowed('203.0.113.7', ['10.0.0.0/999'])).toBe(false)
    expect(isIpAllowed('203.0.113.7', ['10.0.0.0/'])).toBe(false)
  })
})

describe('timingSafeEqualString', () => {
  it('compara igualdade sem curto-circuito por conteúdo', () => {
    expect(timingSafeEqualString('abc123', 'abc123')).toBe(true)
    expect(timingSafeEqualString('abc123', 'abc124')).toBe(false)
    expect(timingSafeEqualString('abc', 'abc123')).toBe(false)
    expect(timingSafeEqualString('', '')).toBe(true)
  })
})
