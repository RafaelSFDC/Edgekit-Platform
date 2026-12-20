import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { AppEnv } from '../../types'
import { getDb } from '../../db'
import { ekTablePolicies } from '../../db/schema'
import { requireAdminRole } from '../../auth/middleware'
import { invalidateTablePoliciesCache } from '../../data/access'
import { TablePolicyUpdateSchema, DeclarativeRuleSchema } from '../../schemas'

export const policiesRoutes = new Hono<AppEnv>()

const SAFE_NAME = /^[a-zA-Z0-9_]+$/

// Obter Política de Acesso da Tabela
policiesRoutes.get('/tables/:name/policy', requireAdminRole('viewer'), async (c) => {
  const tableName = c.req.param('name').trim()
  const db = await getDb()
  const policy = await db.select().from(ekTablePolicies).where(eq(ekTablePolicies.tableName, tableName)).get()

  if (policy) {
    return c.json({
      success: true,
      data: {
        tableName,
        rlsEnabled: Boolean(policy.rlsEnabled),
        selectRule: policy.selectRule,
        insertRule: policy.insertRule,
        updateRule: policy.updateRule,
        deleteRule: policy.deleteRule,
        ownerColumn: policy.ownerColumn,
        customRule: policy.customRule,
      },
    })
  }

  return c.json({
    success: true,
    data: {
      tableName,
      rlsEnabled: true,
      selectRule: 'disabled',
      insertRule: 'disabled',
      updateRule: 'disabled',
      deleteRule: 'disabled',
      ownerColumn: 'user_id',
    },
  })
})

// Atualizar Política de Acesso da Tabela
policiesRoutes.put('/tables/:name/policy', requireAdminRole('admin'), async (c) => {
  const tableName = c.req.param('name').trim()
  if (!SAFE_NAME.test(tableName)) {
    return c.json({ success: false, error: { message: 'Nome de tabela inválido.' } }, 400)
  }

  const body = await c.req.json().catch(() => ({}))
  const parsed = TablePolicyUpdateSchema.safeParse(body)
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: parsed.error.errors[0]?.message || 'Parâmetros de política inválidos.',
        },
      },
      400,
    )
  }

  const data = parsed.data

  const rlsEnabled = data.rlsEnabled !== undefined ? data.rlsEnabled : true
  const selectRule = data.selectRule || 'disabled'
  const insertRule = data.insertRule || 'disabled'
  const updateRule = data.updateRule || 'disabled'
  const deleteRule = data.deleteRule || 'disabled'
  const ownerColumn = (data.ownerColumn || 'user_id').trim()

  const now = new Date()
  const db = await getDb()

  const existing = await db.select().from(ekTablePolicies).where(eq(ekTablePolicies.tableName, tableName)).get()

  // customRule omitido preserva o valor existente; enviado vazio/null limpa.
  const customRule = data.customRule !== undefined ? data.customRule || null : existing?.customRule || null
  const usesCustomSql = [selectRule, insertRule, updateRule, deleteRule].includes('custom_sql')

  if (usesCustomSql || (data.customRule !== undefined && data.customRule)) {
    if (!customRule) {
      return c.json(
        {
          success: false,
          error: {
            code: 'INVALID_CUSTOM_RULE',
            message: 'A regra custom_sql exige uma regra declarativa JSON (use o construtor de condições).',
          },
        },
        400,
      )
    }

    let parsedRule: unknown
    try {
      parsedRule = JSON.parse(customRule)
    } catch {
      return c.json(
        {
          success: false,
          error: {
            code: 'INVALID_CUSTOM_RULE',
            message: 'A regra customizada deve ser um JSON declarativo (use o construtor de condições).',
          },
        },
        400,
      )
    }

    const ruleCheck = DeclarativeRuleSchema.safeParse(parsedRule)
    if (!ruleCheck.success) {
      return c.json(
        {
          success: false,
          error: {
            code: 'INVALID_CUSTOM_RULE',
            message:
              ruleCheck.error.errors[0]?.message || 'Regra declarativa inválida: verifique campos e operadores.',
          },
        },
        400,
      )
    }
  }

  if (existing) {
    await db
      .update(ekTablePolicies)
      .set({
        rlsEnabled,
        selectRule,
        insertRule,
        updateRule,
        deleteRule,
        ownerColumn,
        customRule,
        updatedAt: now,
      })
      .where(eq(ekTablePolicies.tableName, tableName))
  } else {
    await db.insert(ekTablePolicies).values({
      id: nanoid(),
      tableName,
      rlsEnabled,
      selectRule,
      insertRule,
      updateRule,
      deleteRule,
      ownerColumn,
      customRule,
      createdAt: now,
      updatedAt: now,
    })
  }

  await invalidateTablePoliciesCache(tableName)

  return c.json({
    success: true,
    data: {
      tableName,
      rlsEnabled,
      selectRule,
      insertRule,
      updateRule,
      deleteRule,
      ownerColumn,
      customRule,
    },
  })
})
