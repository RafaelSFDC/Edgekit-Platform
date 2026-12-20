import { describe, it, expect } from 'vitest'
import { SENSITIVE_COLUMNS, stripSensitiveColumns } from '../src/server/data/relations'

describe('stripSensitiveColumns', () => {
  it('remove colunas sensíveis para chamadores não privilegiados', () => {
    const rows = [{ id: 1, password: 'x', token: 't', title: 'ok' }]
    expect(stripSensitiveColumns(rows, false)).toEqual([{ id: 1, title: 'ok' }])
  })

  it('preserva as colunas para chamadores privilegiados', () => {
    const rows = [{ id: 1, password: 'x' }]
    expect(stripSensitiveColumns(rows, true)).toEqual([{ id: 1, password: 'x' }])
  })

  it('remove todos os nomes declarados em SENSITIVE_COLUMNS', () => {
    const row: Record<string, unknown> = { keep: 1 }
    for (const name of SENSITIVE_COLUMNS) row[name] = 'secret'
    expect(stripSensitiveColumns([row], false)).toEqual([{ keep: 1 }])
  })

  it('é case-insensitive: SQLite preserva a caixa declarada da coluna', () => {
    const rows = [{ id: 1, Token: 't', PASSWORD: 'p', Secret: 's', title: 'ok' }]
    expect(stripSensitiveColumns(rows, false)).toEqual([{ id: 1, title: 'ok' }])
  })
})
