import { describe, it, expect } from 'vitest'
import { BatchMutationsSchema, DeclarativeRuleSchema } from '../src/server/schemas'

describe('limites e validação de schemas da API', () => {
  it('limita o lote a 100 operações', () => {
    const op = { type: 'insert', table: 't', data: { id: '1' } } as const
    expect(
      BatchMutationsSchema.safeParse({ operations: Array.from({ length: 100 }, () => op) }).success,
    ).toBe(true)
    expect(
      BatchMutationsSchema.safeParse({ operations: Array.from({ length: 101 }, () => op) }).success,
    ).toBe(false)
  })

  it('valida regras declarativas de política', () => {
    expect(
      DeclarativeRuleSchema.safeParse({
        conditions: [{ field: 'user_id', op: 'eq', value: '@auth.id' }],
      }).success,
    ).toBe(true)
    expect(
      DeclarativeRuleSchema.safeParse({ conditions: [{ field: 'bad field', op: 'eq' }] }).success,
    ).toBe(false)
    expect(
      DeclarativeRuleSchema.safeParse({ conditions: [{ field: 'x', op: 'unknown' }] }).success,
    ).toBe(false)
    expect(DeclarativeRuleSchema.safeParse({ conditions: [] }).success).toBe(false)
  })
})
