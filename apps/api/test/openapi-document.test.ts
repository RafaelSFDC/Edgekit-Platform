import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { buildOpenApiDocument } from '../src/server/openapi/document'
import { zodToJsonSchema } from '../src/server/openapi/zod-to-json-schema'

describe('OpenAPI gerado a partir do contrato Zod', () => {
  const doc = buildOpenApiDocument()

  it('é um documento OpenAPI 3.1 com info e security schemes', () => {
    expect(doc.openapi).toBe('3.1.0')
    expect(doc.info.title).toContain('Edgekit Platform')
    expect(doc.components.securitySchemes.apiKey).toMatchObject({
      in: 'header',
      name: 'apikey',
    })
  })

  it('converte :param e * para path templates do OpenAPI', () => {
    expect(doc.paths['/api/v1/db/{table}']).toBeDefined()
    expect(doc.paths['/api/v1/storage/{bucket}/file/{path}']).toBeDefined()
  })

  it('reaproveita os mesmos schemas Zod dos handlers no requestBody', () => {
    const operation = doc.paths['/api/v1/db/{table}/query'].post
    const schema = operation.requestBody.content['application/json'].schema
    expect(schema.type).toBe('object')
    expect(schema.properties.where.type).toBe('array')
    expect(schema.properties.limit.maximum).toBe(500)
  })

  it('rotas públicas não exigem credencial e as demais exigem', () => {
    expect(doc.paths['/api/v1/admin/login'].post.security).toEqual([])
    expect(doc.paths['/api/v1/admin/me'].get.security.length).toBeGreaterThan(0)
  })

  it('não contém valores indefinidos ou NaN (documento serializável)', () => {
    expect(() => assertNoInvalidValues(doc)).not.toThrow()
  })
})

/** Percorre o documento inteiro: JSON.stringify esconderia undefined e NaN. */
function assertNoInvalidValues(value: unknown, path = '$'): void {
  if (value === undefined || (typeof value === 'number' && Number.isNaN(value))) {
    throw new Error(`Valor inválido em ${path}`)
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoInvalidValues(item, `${path}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assertNoInvalidValues(child, `${path}.${key}`)
    }
  }
}

describe('zodToJsonSchema', () => {
  it('converte objetos, opcionais, enums, números, arrays e unions', () => {
    const schema = z.object({
      name: z.string().min(2).max(10),
      role: z.enum(['a', 'b']).optional(),
      count: z.number().int().min(1),
      tags: z.array(z.string()).max(3),
      value: z.union([z.string(), z.number()]),
    })

    const json = zodToJsonSchema(schema)
    expect(json.type).toBe('object')
    expect(json.required).toEqual(['name', 'count', 'tags', 'value'])
    expect(json.properties.name).toMatchObject({ type: 'string', minLength: 2, maxLength: 10 })
    expect(json.properties.role).toMatchObject({ type: 'string', enum: ['a', 'b'] })
    expect(json.properties.count).toMatchObject({ type: 'integer', minimum: 1 })
    expect(json.properties.tags).toMatchObject({ type: 'array', maxItems: 3 })
    expect(json.properties.value.anyOf).toHaveLength(2)
  })

  it('degrada tipos desconhecidos para schema vazio em vez de quebrar', () => {
    expect(zodToJsonSchema(z.any())).toEqual({})
    expect(zodToJsonSchema(z.string().nullable())).toHaveProperty('anyOf')
  })
})
