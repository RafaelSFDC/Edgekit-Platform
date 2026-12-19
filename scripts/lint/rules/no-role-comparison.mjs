/**
 * `edgekit/no-role-comparison`: keeps role-level checks out of route code.
 *
 * Authorization decisions belong in the auth modules (`requireAdmin`,
 * `requireAuth`) or the policy engine. Routes that compare roles inline drift
 * apart and silently grant access when a role is renamed or re-scoped.
 *
 * Files that already compared roles when the rule landed are allowed their
 * current count. Counts may only go down: holding more than the allowed count
 * reports every comparison, holding fewer asks for the count to be lowered.
 */

import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Directory allowed to reason about roles directly. */
const AUTH_PREFIX = 'apps/api/src/server/auth/'

const EXISTING_ROLE_COMPARISONS = new Map([
  ['apps/api/src/server/routes/realtime.routes.ts', 1],
  ['apps/api/src/server/routes/db.routes.ts', 1],
  ['apps/api/src/server/routes/auth.routes.ts', 1],
  ['apps/api/src/server/policies/engine.ts', 2],
  ['apps/api/src/server/routes/admin/auth.routes.ts', 6],
  ['apps/api/src/server/routes/admin/users.routes.ts', 1],
])

const COMPARISON_OPERATORS = new Set(['==', '===', '!=', '!==', '<', '<=', '>', '>='])
const ROLE_NAME = /^role$|Role$|^role[A-Z]|RoleLevel/
const TS_WRAPPERS = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
  'ChainExpression',
])

function unwrap(node) {
  let current = node
  while (current && TS_WRAPPERS.has(current.type)) current = current.expression
  return current
}

function propertyName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal') return String(node.property.value)
  return undefined
}

/** Whether `node` reads a role by name: `role`, `user.role`, `ROLE_ADMIN`, `Role.OWNER`. */
function isRoleLevel(node) {
  const target = unwrap(node)
  if (!target) return false
  if (target.type === 'LogicalExpression') {
    return isRoleLevel(target.left) || isRoleLevel(target.right)
  }
  if (target.type === 'ConditionalExpression') {
    return isRoleLevel(target.consequent) || isRoleLevel(target.alternate)
  }
  if (target.type === 'Identifier') return ROLE_NAME.test(target.name)
  if (target.type === 'MemberExpression') {
    const name = propertyName(target)
    return name !== undefined && ROLE_NAME.test(name)
  }
  return false
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Check access with requireAdmin()/requireAuth() or a policy instead of comparing roles inline',
    },
    messages: {
      comparison:
        'Do not compare roles outside apps/api/src/server/auth/. Use requireAdmin(), requireAuth() or a table policy.',
      stale:
        'This file now holds {{found}} role comparisons. Lower its count in scripts/lint/rules/no-role-comparison.mjs from {{allowed}} to {{found}}.',
    },
    schema: [
      {
        type: 'object',
        properties: {
          // Replaces the built-in allow-list. Used by the rule's tests.
          existing: { type: 'object', additionalProperties: { type: 'integer' } },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const file = relative(REPO_ROOT, context.filename).replaceAll('\\', '/')
    if (file.startsWith(AUTH_PREFIX)) return {}

    const existing = context.options[0]?.existing
    const allowed = existing ? (existing[file] ?? 0) : (EXISTING_ROLE_COMPARISONS.get(file) ?? 0)
    const found = []

    return {
      BinaryExpression(node) {
        if (!COMPARISON_OPERATORS.has(node.operator)) return
        if (isRoleLevel(node.left) || isRoleLevel(node.right)) {
          found.push({ node, messageId: 'comparison' })
        }
      },
      'Program:exit'(node) {
        if (found.length > allowed) {
          for (const report of found) context.report(report)
        } else if (found.length < allowed) {
          context.report({
            node,
            messageId: 'stale',
            data: { found: String(found.length), allowed: String(allowed) },
          })
        }
      },
    }
  },
}
