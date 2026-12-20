process.env.ENVIRONMENT = 'production'

import { describe, it, expect } from 'vitest'
import { publicErrorMessage, PolicyDeniedError, ApiError } from '../src/server/errors'

describe('publicErrorMessage', () => {
  it('esconde detalhes internos em produção', async () => {
    const message = await publicErrorMessage(
      new Error('SQLITE_ERROR: no such table: _ek_admins'),
      'Falha ao processar a requisição.',
    )
    expect(message).toBe('Falha ao processar a requisição.')
  })

  it('preserva negações de política e erros de validação da API', async () => {
    expect(
      await publicErrorMessage(new PolicyDeniedError('Acesso negado: tabela protegida.'), 'Falha.'),
    ).toBe('Acesso negado: tabela protegida.')

    expect(
      await publicErrorMessage(new ApiError('Identificador inválido: "x y"', 400), 'Falha.'),
    ).toBe('Identificador inválido: "x y"')
  })
})
