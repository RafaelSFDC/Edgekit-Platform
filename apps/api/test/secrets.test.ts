import { describe, it, expect } from 'vitest'
import { resolveAuthSecret, MIN_AUTH_SECRET_LENGTH } from '../src/server/auth/secrets'

describe('resolveAuthSecret', () => {
  it('rejeita segredo ausente em produção', () => {
    expect(() => resolveAuthSecret({ ENVIRONMENT: 'production' })).toThrow(/BETTER_AUTH_SECRET is not configured/)
  })

  it('rejeita segredo curto em produção', () => {
    expect(() =>
      resolveAuthSecret({ ENVIRONMENT: 'production', BETTER_AUTH_SECRET: 'short-secret' }),
    ).toThrow(new RegExp(`at least ${MIN_AUTH_SECRET_LENGTH} characters`))
  })

  it('rejeita segredo composto apenas por espaços em produção', () => {
    expect(() =>
      resolveAuthSecret({ ENVIRONMENT: 'production', BETTER_AUTH_SECRET: '   ' }),
    ).toThrow(/BETTER_AUTH_SECRET is not configured/)
  })

  it('aceita segredo forte em produção', () => {
    const secret = 'a'.repeat(MIN_AUTH_SECRET_LENGTH)
    expect(resolveAuthSecret({ ENVIRONMENT: 'production', BETTER_AUTH_SECRET: secret })).toBe(secret)
  })

  it('mantém fallback de desenvolvimento fora de produção', () => {
    expect(resolveAuthSecret({ ENVIRONMENT: 'development' })).toContain('dev-edgekit')
    expect(resolveAuthSecret({})).toContain('dev-edgekit')
  })
})
