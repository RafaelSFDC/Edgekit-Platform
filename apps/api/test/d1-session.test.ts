import { describe, it, expect } from 'vitest'
import { resolveD1SessionMode } from '../src/server/db/d1-session'

describe('D1 Sessions API', () => {
  it('mutações sempre vão para o primário', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(resolveD1SessionMode(method)).toBe('first-primary')
    }
  })

  it('leituras usam o bookmark do cliente quando presente', () => {
    const bookmark = '0000000a-0000000c-0000000e'
    expect(resolveD1SessionMode('GET', bookmark)).toBe(bookmark)
    expect(resolveD1SessionMode('HEAD', bookmark)).toBe(bookmark)
  })

  it('leituras sem bookmark usam a réplica mais próxima', () => {
    expect(resolveD1SessionMode('GET')).toBe('first-unconstrained')
    expect(resolveD1SessionMode('GET', null)).toBe('first-unconstrained')
    expect(resolveD1SessionMode('GET', '')).toBe('first-unconstrained')
  })

  it('bookmark com formato inválido é ignorado', () => {
    expect(resolveD1SessionMode('GET', "'; DROP TABLE x; --")).toBe('first-unconstrained')
    expect(resolveD1SessionMode('GET', 'bookmark com espaço')).toBe('first-unconstrained')
    expect(resolveD1SessionMode('GET', '-')).toBe('first-unconstrained')
    expect(resolveD1SessionMode('GET', 'abc')).toBe('first-unconstrained')
  })
})
