import { z } from 'zod'

/**
 * Conversor mínimo de Zod (v3) para JSON Schema compatível com OpenAPI 3.1.
 *
 * Cobre apenas os construtos usados pelos contratos da API. Qualquer schema
 * desconhecido degrada para `{}` (qualquer valor) em vez de quebrar a geração:
 * a documentação nunca pode derrubar a rota /openapi.json.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, any> {
  if (schema instanceof z.ZodOptional) {
    return zodToJsonSchema(schema.unwrap())
  }

  if (schema instanceof z.ZodNullable) {
    return { anyOf: [zodToJsonSchema(schema.unwrap()), { type: 'null' }] }
  }

  if (schema instanceof z.ZodDefault) {
    const inner = zodToJsonSchema(schema._def.innerType)
    return { ...inner, default: schema._def.defaultValue() }
  }

  if (schema instanceof z.ZodEffects) {
    // .refine()/.transform(): documenta a forma de entrada
    return zodToJsonSchema(schema._def.schema)
  }

  if (schema instanceof z.ZodString) {
    const result: Record<string, any> = { type: 'string' }
    for (const check of schema._def.checks) {
      if (check.kind === 'min') result.minLength = check.value
      else if (check.kind === 'max') result.maxLength = check.value
      else if (check.kind === 'length') {
        result.minLength = check.value
        result.maxLength = check.value
      } else if (check.kind === 'email') result.format = 'email'
      else if (check.kind === 'url') result.format = 'uri'
      else if (check.kind === 'datetime') result.format = 'date-time'
      else if (check.kind === 'uuid') result.format = 'uuid'
      else if (check.kind === 'regex') result.pattern = check.regex.source
    }
    return result
  }

  if (schema instanceof z.ZodNumber) {
    const result: Record<string, any> = { type: 'number' }
    for (const check of schema._def.checks) {
      if (check.kind === 'int') result.type = 'integer'
      else if (check.kind === 'min') result.minimum = check.value
      else if (check.kind === 'max') result.maximum = check.value
    }
    return result
  }

  if (schema instanceof z.ZodBoolean) return { type: 'boolean' }

  if (schema instanceof z.ZodEnum) {
    return { type: 'string', enum: [...schema.options] }
  }

  if (schema instanceof z.ZodNativeEnum) {
    return { enum: Object.values(schema.enum).filter((v) => typeof v === 'string' || typeof v === 'number') }
  }

  if (schema instanceof z.ZodLiteral) {
    return { const: schema.value }
  }

  if (schema instanceof z.ZodArray) {
    const result: Record<string, any> = {
      type: 'array',
      items: zodToJsonSchema(schema.element),
    }
    const min = schema._def.minLength?.value
    const max = schema._def.maxLength?.value
    if (typeof min === 'number') result.minItems = min
    if (typeof max === 'number') result.maxItems = max
    return result
  }

  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>
    const properties: Record<string, any> = {}
    const required: string[] = []
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = zodToJsonSchema(value)
      const isOptional =
        value instanceof z.ZodOptional || value instanceof z.ZodDefault
      if (!isOptional) required.push(key)
    }
    const result: Record<string, any> = { type: 'object', properties }
    if (required.length > 0) result.required = required
    return result
  }

  if (schema instanceof z.ZodRecord) {
    return { type: 'object', additionalProperties: zodToJsonSchema(schema.valueSchema) }
  }

  if (schema instanceof z.ZodUnion) {
    return { anyOf: schema.options.map((option: z.ZodTypeAny) => zodToJsonSchema(option)) }
  }

  if (schema instanceof z.ZodDiscriminatedUnion) {
    // options é array (v3) ou Map (algumas versões): values() cobre ambos.
    const options = Array.from(schema.options.values()) as z.ZodTypeAny[]
    return { anyOf: options.map((option) => zodToJsonSchema(option)) }
  }

  if (schema instanceof z.ZodTuple) {
    return {
      type: 'array',
      prefixItems: schema.items.map((item: z.ZodTypeAny) => zodToJsonSchema(item)),
      minItems: schema.items.length,
      maxItems: schema.items.length,
    }
  }

  if (schema instanceof z.ZodNull) return { type: 'null' }

  // z.any(), z.unknown(), z.never() e futuros tipos: sem restrição declarada.
  return {}
}
